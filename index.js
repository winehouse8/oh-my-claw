// oh-my-claw — OpenClaw plugin: agentic LLM critic on agent_end + reply_dispatch.
//
// v0.4 — actually fires on live Discord/ACP sessions.
//
// v0.3.1 post-restart live verification found the prior two-hook design
// (agent_end + message_sending) fires agent_end correctly but message_sending
// was never observed in the gateway log. Investigation of the installed
// gateway source revealed why: Claude Code ACP sessions do not dispatch
// through the generic `deliverOutboundPayloads` path. They go through
// `dispatch-lUjTuuga.js:482-490` which fires `reply_dispatch` (a claiming
// hook), NOT `message_sending`.
//
// Ground truth from the installed source:
//
//   dist/dispatch-lUjTuuga.js:482
//     if (hookRunner?.hasHooks("reply_dispatch")) {
//       const replyDispatchResult = await hookRunner.runReplyDispatch(
//         { ctx, runId, sessionKey, inboundAudio, sendPolicy, ... },
//         { cfg, dispatcher, abortSignal, onReplyStart, recordProcessed, markIdle }
//       );
//       if (replyDispatchResult?.handled) return {
//         queuedFinal: replyDispatchResult.queuedFinal,
//         counts: replyDispatchResult.counts
//       };
//     }
//
// Returning `{ handled: true, queuedFinal: false, counts: {tool:0,block:0,final:0} }`
// from a plugin reply_dispatch handler short-circuits the dispatch flow —
// the agent's reply is NEVER sent to the user.
//
// Event shape (dist/plugin-sdk/src/plugins/hook-types.d.ts:110-120):
//   PluginHookReplyDispatchEvent = {
//     ctx: FinalizedMsgContext,
//     runId?: string,
//     sessionKey?: string,
//     sendPolicy: "allow" | "deny",
//     ...
//   }
//   → the reply CONTENT is NOT in the event; it's in the `dispatcher` inside
//   the hook's ctx arg. We therefore keep the two-hook capture-and-gate
//   pattern: `agent_end` (fire-and-forget) captures `messages[]`, and
//   `reply_dispatch` (awaited) consumes the captured messages for critic
//   judgment. Keying on sessionKey this time (present in BOTH events), not
//   channelId (which was "discord" for all sessions and broke correlation).
//
// What this means for a critic plugin:
//
//   - We **cannot** do the critic work inside `agent_end` and expect the
//     gateway to wait on us — it won't. The agent's reply will ship while
//     our LLM call is mid-flight.
//   - We **must** do the critic work inside `message_sending` because that
//     IS the awaited gate. Returning `{cancel: true}` actually suppresses
//     the outbound message before it leaves the gateway.
//
// So the design is two hooks that communicate via a per-channel context map:
//
//   agent_end (synchronous portion only):
//     - Capture {messages, sessionKey, runId, channelId, attempt} into
//       contexts.set(channelId, ...). NO awaits before the store, NO LLM
//       calls — we only need the materials in place before delivery starts.
//
//   message_sending (fully async, awaited):
//     - ctx_entry = contexts.get(ctx.channelId)
//     - if no entry / expired → return undefined (let through, not ours)
//     - lazy-run the critic on first message_sending for this entry; cache
//       the verdict on the entry so subsequent message_sendings of the same
//       run reuse it
//     - if verdict is FAIL: fire-and-forget a `subagent.run` re-task with
//       the fixup prompt, then return `{cancel: true}` → original reply
//       NEVER reaches the user
//     - if verdict is PASS / SKIP: return undefined → original reply ships
//
// Documented APIs used:
//   - definePluginEntry                              plugin-sdk/plugin-entry.d.ts:8-34
//   - api.on(hookName, handler)                       plugins/types.d.ts:1654
//     (the typed plugin hook surface — registers against PluginHookHandlerMap)
//   - PluginHookHandlerMap.agent_end                  plugins/hook-types.d.ts:382
//   - PluginHookHandlerMap.message_sending            plugins/hook-types.d.ts:390
//   - PluginHookMessageSendingResult { cancel?, content? }  hook-message.types.d.ts
//   - api.runtime.config.loadConfig                  runtime/types-core.d.ts:33
//   - api.runtime.agent.resolveAgentWorkspaceDir     runtime/types-core.d.ts:42
//   - api.runtime.agent.runEmbeddedAgent             runtime/types-core.d.ts:51
//   - api.runtime.subagent.run / waitForRun          runtime/types.d.ts:42-46
//   - api.logger / api.pluginConfig                  plugins/types.d.ts
//
// Real-world `api.on("message_sending", async (event, ctx) => ... return {cancel:true})`
// production usage: dist/extensions/thread-ownership/index.js:46-86 — same pattern,
// confirms async + cancel works end-to-end.

import { randomUUID, createHash } from "node:crypto";
import { join as pathJoin } from "node:path";
// definePluginEntry lives at the `core` subpath, NOT at `openclaw/plugin-sdk` —
// the index export only re-exports `emptyPluginConfigSchema` and a few context-
// engine helpers. Verified against
// /opt/homebrew/lib/node_modules/openclaw/package.json `exports."./plugin-sdk/core"`
// → ./dist/plugin-sdk/core.js, and `node -e 'require("...core").definePluginEntry'`
// returns the function. Real plugins like `llm-task` import it from an internal
// hashed path (`../../plugin-entry-gueb8mn0.js`); the `core` subpath is the
// stable public alias.
import { definePluginEntry } from "openclaw/plugin-sdk/core";
import {
  CRITIC_SYSTEM_PROMPT,
  buildCriticUserMessage,
  hasModificationIntent,
  hasSkipCriticMarker,
  extractMostRecentUserMessage,
} from "./src/critic-prompt.mjs";
import { parseVerdict, PASS, FAIL, SKIP } from "./src/parse-verdict.mjs";
import { RetryState, DEFAULT_MAX_REJECTS } from "./src/retry-state.mjs";

const PLUGIN_ID = "oh-my-claw";
const CONTEXT_TTL_MS = 5 * 60_000;

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "oh-my-claw critic",
  description:
    "Agentic LLM critic that reviews agent_end runs, suppresses the user-facing reply via message_sending {cancel:true} on FAIL, and re-tasks the same session via subagent.run.",

  // configSchema is intentionally OMITTED — the operator-facing config schema
  // lives in `openclaw.plugin.json` (which the loader reads as the source of
  // truth). `buildPluginConfigSchema` requires a Zod schema, and adding zod as
  // a runtime dep just for plugin metadata is unnecessary. Real bundled
  // plugins (e.g. `dist/extensions/llm-task/index.js`) also omit configSchema
  // from `definePluginEntry` and rely solely on the JSON manifest.

  register(api) {
    const cfg = api.pluginConfig ?? {};
    const enabled = cfg.enabled !== false;
    const maxRejects = Number(cfg.maxRejects ?? DEFAULT_MAX_REJECTS);
    const criticTimeoutMs = Number(cfg.criticTimeoutMs ?? 60_000);
    const retaskTimeoutMs = Number(cfg.retaskTimeoutMs ?? 300_000);
    const judgeProvider = typeof cfg.judgeProvider === "string" ? cfg.judgeProvider : undefined;
    const judgeModel = typeof cfg.judgeModel === "string" ? cfg.judgeModel : undefined;
    const sessionAllowlist = typeof cfg.sessionKeyAllowlistRegex === "string"
      ? safeRegex(cfg.sessionKeyAllowlistRegex, api.logger)
      : null;
    const channelAllowlist = typeof cfg.channelIdAllowlistRegex === "string"
      ? safeRegex(cfg.channelIdAllowlistRegex, api.logger)
      : null;

    // Tool access — agentic critic. Default allowlist is read-only ("read"
    // for files, "bash" for git/test/log inspection). Mutating tools
    // ("edit", "write") are EXPLICITLY excluded by the default — the critic
    // must observe, not modify. Operators can override via pluginConfig but
    // we forbid edit/write in code (see filterToolsAllow below).
    const disableCriticTools = cfg.disableCriticTools === true;
    const rawToolsAllow = Array.isArray(cfg.criticToolsAllow) && cfg.criticToolsAllow.length > 0
      ? cfg.criticToolsAllow
      : ["read", "bash"];
    const criticToolsAllow = filterToolsAllow(rawToolsAllow, api.logger);

    if (!enabled) {
      api.logger.warn("[oh-my-claw] disabled via pluginConfig.enabled=false — hooks NOT registered");
      return;
    }

    const retryState = new RetryState({ maxRejects });

    /**
     * Per-channel agent-end context buffer. message_sending pulls from here.
     * @type {Map<string, AgentRunContextEntry>}
     */
    const contexts = new Map();

    api.logger.info(
      `[oh-my-claw] hooks registered (v0.6) — agent_end(capture, user-trigger-gated, intent-filtered) + reply_dispatch(gate, trigger-guarded). maxRejects=${maxRejects} criticTimeoutMs=${criticTimeoutMs} retaskTimeoutMs=${retaskTimeoutMs} provider=${judgeProvider ?? "default"} model=${judgeModel ?? "default"} criticTools=${disableCriticTools ? "DISABLED" : criticToolsAllow.join(",")}`
    );

    // -------------------- agent_end: capture-only --------------------
    // CRITICAL: this handler must NOT await anything before contexts.set().
    // agent_end is fire-and-forget; the gateway proceeds to dispatch before
    // our handler's awaits resolve. Our synchronous portion (the set) must
    // land in the contexts map before reply_dispatch fires so the gate can
    // find us by sessionKey.
    //
    // v0.4: key on sessionKey (not channelId). channelId was "discord" for
    // all live sessions → collisions. sessionKey like
    // `agent:main:discord:channel:1493251633008611348` is unique per run.
    api.on("agent_end", async (event, ctx) => {
      // v0.6 — defensive wrap. Any throw in the filter logic must NOT
      // propagate: the hook is fire-and-forget, but an unhandled throw
      // noises the gateway log and could (in some SDK versions) fail the
      // hook chain. We'd rather silently skip capture than block a reply.
      try {
        const sessionKey = ctx?.sessionKey || "";
        if (!sessionKey) {
          api.logger.debug?.("[oh-my-claw] agent_end without sessionKey — skipping");
          return;
        }
        if (sessionAllowlist && !sessionAllowlist.test(sessionKey)) return;
        const channelId = ctx?.channelId || "";
        if (channelAllowlist && channelId && !channelAllowlist.test(channelId)) return;

        // v0.6 — only gate runs that were actually user-triggered. The
        // gateway fires agent_end for every embedded run including
        // critic's own runs, heartbeat/cron-triggered agents, memory
        // backfills, etc. `ctx.trigger` is the authoritative field.
        // When present and not "user", bail immediately. (We still
        // accept absent trigger for forward-compat with older SDKs.)
        const trigger = typeof ctx?.trigger === "string" ? ctx.trigger : "";
        if (trigger && trigger !== "user") {
          api.logger.debug?.(
            `[oh-my-claw] skip capture — non-user trigger (sessionKey=${sessionKey} trigger=${trigger})`
          );
          return;
        }

        if (event.success === false) {
          api.logger.info(
            `[oh-my-claw] skip — original run failed (sessionKey=${sessionKey} err=${event.error ?? "?"})`
          );
          return;
        }
        const messages = Array.isArray(event.messages) ? event.messages : [];
        if (messages.length === 0) {
          api.logger.debug?.(`[oh-my-claw] skip — empty messages (${sessionKey})`);
          return;
        }

        // v0.6 — modification-intent pre-filter (hardened).
        //
        // Look at the MOST RECENT user turn, not the oldest (persistent
        // Discord sessions accumulate hundreds of turns; the oldest is
        // ancient history). Then check opt-out marker before keyword
        // match so users can bypass the critic on demand.
        const originFull = extractMostRecentUserMessage(messages);

        // Run marker/intent checks on the FULL string — a long prompt
        // with the opt-out marker past offset 4000 must still be respected.
        if (hasSkipCriticMarker(originFull)) {
          api.logger.info(
            `[oh-my-claw] skip capture — opt-out marker (sessionKey=${sessionKey})`
          );
          return;
        }

        const originPeek = originFull.slice(0, 4000);
        if (!hasModificationIntent(originFull)) {
          api.logger.info(
            `[oh-my-claw] skip capture — no modification intent (sessionKey=${sessionKey} originSnippet=${JSON.stringify(originPeek.slice(0, 120))})`
          );
          return;
        }

        const decision = retryState.decide(sessionKey);
        if (decision === "give-up") {
          api.logger.warn(
            `[oh-my-claw] give-up — ${sessionKey} hit maxRejects=${maxRejects}, releasing original reply`
          );
          retryState.clear(sessionKey);
          return;
        }

        // SYNCHRONOUS STORE — must happen before any await. Keyed on
        // sessionKey (present in BOTH agent_end and reply_dispatch events).
        const attempt = retryState.get(sessionKey) + 1;
        contexts.set(sessionKey, {
          sessionKey,
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          workspaceDir: ctx.workspaceDir,
          channelId,
          trigger,
          messages,
          attempt,
          inheritedProvider: typeof ctx.modelProviderId === "string" ? ctx.modelProviderId : null,
          inheritedModel: typeof ctx.modelId === "string" ? ctx.modelId : null,
          capturedAt: Date.now(),
          expireAt: Date.now() + CONTEXT_TTL_MS,
          verdict: null,
          verdictPromise: null,
          retasked: false,
        });
        api.logger.info(
          `[oh-my-claw] agent_end captured (sessionKey=${sessionKey} channelId=${channelId} attempt=${attempt}/${maxRejects} trigger=${trigger || "?"} messages=${messages.length})`
        );
      } catch (e) {
        // Never let a filter bug regress to the "silent openclaw-bot"
        // state. A throw here means we DO NOT capture a context →
        // reply_dispatch will find no entry → reply flows through.
        api.logger.error(
          `[oh-my-claw] agent_end handler threw (safe-skip): ${e?.message || e}`
        );
      }
    });

    // -------------------- reply_dispatch: critic gate (v0.4) --------------------
    // This is the awaited claiming hook that fires for every agent reply
    // dispatch (including Claude Code ACP sessions). Unlike message_sending
    // (which only fires for channels that go through deliverOutboundPayloads),
    // reply_dispatch fires on ACP sessions too.
    //
    // Return shape:
    //   undefined / { handled: false }  → let the normal dispatch proceed
    //   { handled: true, queuedFinal: false, counts: {tool:0,block:0,final:0} }
    //                                    → claim the dispatch, short-circuit the
    //                                       rest of `dispatch-lUjTuuga.js`'s
    //                                       dispatch flow, user sees NOTHING
    api.on("reply_dispatch", async (event, ctx) => {
      const sessionKey = event?.sessionKey || "";
      // DEBUG LINE — fires on every reply_dispatch invocation before filters.
      api.logger.info(
        `[oh-my-claw] reply_dispatch invoked sessionKey=${sessionKey} runId=${(event?.runId || "").slice(0,8)} sendPolicy=${event?.sendPolicy ?? "?"} hasContext=${contexts.has(sessionKey)}`
      );
      if (!sessionKey) return; // can't match without key
      const entry = contexts.get(sessionKey);
      if (!entry) return; // not ours — let through

      // v0.6 — belt-and-suspenders: even though agent_end only captures
      // entries for user-triggered runs, a retask or heartbeat might
      // share the sessionKey during the context TTL (5 min). If this
      // reply_dispatch is not for a user trigger, leave the captured
      // entry in place and let the dispatch proceed — another
      // reply_dispatch for the real user turn will consume it.
      const dispatchTrigger = typeof ctx?.trigger === "string" ? ctx.trigger : "";
      if (dispatchTrigger && dispatchTrigger !== "user") {
        api.logger.debug?.(
          `[oh-my-claw] reply_dispatch non-user trigger (${dispatchTrigger}) — releasing without critic, entry preserved`
        );
        return;
      }

      // If the gateway is already denying this send (policy block), let it through
      // — the user is not going to see it anyway.
      if (event?.sendPolicy === "deny") {
        contexts.delete(sessionKey);
        return;
      }

      // TTL expiry
      if (entry.expireAt < Date.now()) {
        contexts.delete(sessionKey);
        api.logger.debug?.(`[oh-my-claw] context expired for ${sessionKey} — letting through`);
        return;
      }

      // Lazy critic — first message_sending for this run does the LLM call.
      // Subsequent message_sendings (multi-payload outbound) re-use the same
      // verdict. Concurrent message_sendings for the same channel await the
      // same Promise so we don't double-fire the critic. The .catch() here
      // converts a critic crash into a synthetic SKIP verdict so we never
      // emit an unhandled-rejection warning, and so concurrent waiters all
      // see the same "release the reply" outcome.
      if (!entry.verdictPromise) {
        entry.verdictPromise = runCriticOnce({
          api,
          entry,
          maxRejects,
          criticTimeoutMs,
          judgeProvider,
          judgeModel,
          disableCriticTools,
          criticToolsAllow,
        }).catch((e) => {
          api.logger.error(
            `[oh-my-claw] critic crashed for ${entry.sessionKey}: ${e?.message || e} — releasing reply via SKIP`
          );
          return { verdict: SKIP, reasons: [`critic-crashed:${e?.message || e}`], fixupPrompt: null };
        });
      }
      const verdict = await entry.verdictPromise;

      if (!verdict || verdict.verdict === PASS || verdict.verdict === SKIP) {
        // Approved (or critic gave up / skipped) — let the normal dispatch
        // proceed. Delete the context entry since reply_dispatch is
        // single-shot per run (unlike multi-payload message_sending).
        contexts.delete(sessionKey);
        if (verdict?.verdict === PASS) {
          retryState.clear(entry.sessionKey);
          api.logger.info(`[oh-my-claw] PASS — releasing reply for ${entry.sessionKey}`);
        } else {
          api.logger.info(
            `[oh-my-claw] SKIP verdict=${verdict?.verdict ?? "null"} reasons=${JSON.stringify(verdict?.reasons ?? []).slice(0,200)} — releasing reply for ${entry.sessionKey}`
          );
        }
        return; // undefined → dispatch proceeds normally
      }

      // FAIL — claim the dispatch (short-circuit the dispatch fn in
      // dispatch-lUjTuuga.js:482-490). Fire re-task (idempotent per attempt).
      if (!entry.retasked) {
        entry.retasked = true;
        retryState.bump(entry.sessionKey);
        scheduleRetask({
          api,
          entry,
          fixupPrompt: verdict.fixupPrompt,
          retaskTimeoutMs,
          judgeProvider,
          judgeModel,
        });
      }
      api.logger.warn(
        `[oh-my-claw] FAIL → claim reply_dispatch + re-task ${entry.sessionKey} (attempt=${entry.attempt}/${maxRejects})`
      );
      contexts.delete(sessionKey);
      // Claim: { handled: true, queuedFinal: false, counts: {tool:0, block:0, final:0} }
      // Verified against PluginHookReplyDispatchResult at
      // dist/plugin-sdk/src/plugins/hook-types.d.ts:136-140 and consumed at
      // dist/dispatch-lUjTuuga.js:487-490.
      return {
        handled: true,
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
      };
    });
  },
});

async function runCriticOnce({
  api,
  entry,
  maxRejects,
  criticTimeoutMs,
  judgeProvider,
  judgeModel,
  disableCriticTools,
  criticToolsAllow,
}) {
  const { sessionKey, messages, attempt } = entry;
  // v0.6: use the most-recent user turn as the origin request so the
  // critic evaluates against the SAME prompt the filter matched on.
  // Fallback to the legacy first-user extractor only if empty.
  const originRequest = extractMostRecentUserMessage(messages) || extractOriginRequest(messages);
  const userMessage = buildCriticUserMessage({
    originRequest,
    agentMessages: messages,
    gitDelta: null,
    tmuxTail: "",
    acceptanceCriteria: [],
    attempt,
    maxAttempts: maxRejects,
  });

  let workspaceDir;
  try {
    const cfg = api.runtime.config.loadConfig();
    workspaceDir = (typeof entry.workspaceDir === "string" && entry.workspaceDir)
      || api.runtime.agent.resolveAgentWorkspaceDir(cfg)
      || process.cwd();
  } catch (e) {
    api.logger.warn(`[oh-my-claw] runtime helpers threw: ${e?.message || e} — using cwd`);
    workspaceDir = process.cwd();
  }

  const judgeRunId = randomUUID();
  // Keep judgeSessionId ≤ 64 chars — OpenAI/Codex API rejects a
  // prompt_cache_key > 64 chars. The sessionId is used as the cache key
  // downstream. Hash the sessionKey to a stable 16-hex prefix.
  const sessionKeyHash = createHash("sha1").update(sessionKey).digest("hex").slice(0, 16);
  const judgeSessionId = `omc-judge-${sessionKeyHash}-${attempt}`; // ~30 chars
  // v0.4.4: sessionFile path must ALSO use the short form. Previously it
  // used a separate `safeKey` (long, replace-non-alnum) which meant every
  // run reopened the SAME session file on disk. The embedded runner
  // loads the session file's stored message history; if earlier turns
  // were written with a 65-char prompt_cache_key (v0.4.2 era), the new
  // run inherits it and crashes even though our sessionId is short.
  // Fix: key the file name off the same hash so a fresh run = fresh file.
  const sessionFile = pathJoin(workspaceDir, ".oh-my-claw", `${judgeSessionId}.jsonl`);

  // Provider/model resolution priority (v0.4.2):
  //   1. explicit pluginConfig judgeProvider/judgeModel (operator override)
  //   2. parsed from `cfg.agents.defaults.model.primary` — the gateway's
  //      configured default agent model. Verified:
  //        $ openclaw config get agents.defaults.model
  //        → { "primary": "openai-codex/gpt-5.4" }
  //      Split on first `/` into [provider, model]. This is what the
  //      gateway itself uses as its default and is guaranteed to be
  //      authenticated (otherwise normal agent runs would also fail).
  //   3. inherited from ctx.modelProviderId/ctx.modelId (forward-compat
  //      with a future gateway that actually populates these fields;
  //      as of 2026.4.12 the pi-embedded-runner ctx literal at
  //      dist/pi-embedded-runner-CefZK1Pt.js:6239-6247 does NOT pass
  //      them, so this level is a no-op today)
  //   4. undefined (SDK default; likely crashes — last resort)
  let cfgProvider = null;
  let cfgModel = null;
  try {
    const cfgNow = api.runtime.config.loadConfig();
    const primary = cfgNow?.agents?.defaults?.model?.primary;
    if (typeof primary === "string" && primary.includes("/")) {
      const slash = primary.indexOf("/");
      cfgProvider = primary.slice(0, slash);
      cfgModel = primary.slice(slash + 1);
    }
  } catch (e) {
    api.logger.warn(`[oh-my-claw] config.loadConfig failed for provider resolution: ${e?.message || e}`);
  }
  const resolvedProvider = judgeProvider ?? cfgProvider ?? entry.inheritedProvider ?? undefined;
  const resolvedModel = judgeModel ?? cfgModel ?? entry.inheritedModel ?? undefined;

  api.logger.info(
    `[oh-my-claw] critic turn START sessionKey=${sessionKey} attempt=${attempt}/${maxRejects} runId=${judgeRunId.slice(0, 8)} provider=${resolvedProvider ?? "runtime-default"} model=${resolvedModel ?? "runtime-default"}`
  );

  // Tool-enabled agentic critic (v0.3).
  //
  // - `disableTools` is FALSE so the embedded agent inherits the gateway's
  //   built-in tool harness. Confirmed in
  //   `dist/plugin-sdk/src/agents/pi-embedded-runner/run/params.d.ts:79`:
  //   `/** Disable built-in tools for this run (LLM-only mode). */ disableTools?: boolean;`
  //   Default behavior (omit / false) = full tool set.
  // - `toolsAllow` restricts the model to a read-only subset. Confirmed at
  //   `params.d.ts:92`: `/** Optional tool allow-list; when set, only these tools are sent to the model. */ toolsAllow?: string[];`
  //   Default value `["read", "bash"]` is enforced by `filterToolsAllow` to
  //   reject any operator override that includes mutating tools (`edit`,
  //   `write`, etc.).
  // - `disableMessageTool: true` so the critic can't accidentally post
  //   anything to a channel — verdicts are returned as text only.
  // - The critic can opt out of tools entirely via `disableCriticTools: true`
  //   pluginConfig — falls back to v0.2 text-only judgment.
  const judgeResult = await api.runtime.agent.runEmbeddedAgent({
    sessionId: judgeSessionId,
    sessionFile,
    workspaceDir,
    runId: judgeRunId,
    prompt: userMessage,
    extraSystemPrompt: CRITIC_SYSTEM_PROMPT,
    timeoutMs: criticTimeoutMs,
    provider: resolvedProvider,
    model: resolvedModel,
    disableTools: disableCriticTools === true,
    toolsAllow: disableCriticTools === true ? undefined : criticToolsAllow,
    disableMessageTool: true,
    trigger: "manual",
  });

  if (judgeResult?.meta?.error) {
    api.logger.error(
      `[oh-my-claw] critic LLM error (${sessionKey}): ${judgeResult.meta.error.kind}: ${judgeResult.meta.error.message} — releasing original reply`
    );
    return { verdict: SKIP, reasons: ["critic-llm-error"], fixupPrompt: null };
  }

  const verdictText =
    judgeResult?.meta?.finalAssistantVisibleText ??
    (Array.isArray(judgeResult?.payloads) && judgeResult.payloads[0]?.text) ??
    "";

  const parsed = parseVerdict(verdictText);
  api.logger.info(
    `[oh-my-claw] critic verdict=${parsed.verdict} sessionKey=${sessionKey} attempt=${attempt} reasons=${JSON.stringify(parsed.reasons).slice(0, 200)}`
  );
  return parsed;
}

function scheduleRetask({ api, entry, fixupPrompt, retaskTimeoutMs, judgeProvider, judgeModel }) {
  if (!fixupPrompt) {
    api.logger.error(`[oh-my-claw] FAIL with no fixup text for ${entry.sessionKey} — skipping re-task`);
    return;
  }
  // Fire-and-forget — don't make message_sending wait on the re-task to
  // start. The next agent_end will re-enter the gate with attempt+1.
  (async () => {
    try {
      api.logger.warn(
        `[oh-my-claw] re-tasking ${entry.sessionKey} (attempt=${entry.attempt})`
      );
      const { runId: rerunId } = await api.runtime.subagent.run({
        sessionKey: entry.sessionKey,
        message: fixupPrompt,
        provider: judgeProvider,
        model: judgeModel,
        deliver: false,
        idempotencyKey: `oh-my-claw-retask:${entry.sessionKey}:${entry.attempt}`,
      });
      // Best-effort wait so we don't fan out further re-tasks before the
      // current one is observed by agent_end. retaskTimeoutMs is decoupled
      // from the critic timeout so slow re-runs don't double-fire.
      await api.runtime.subagent.waitForRun({ runId: rerunId, timeoutMs: retaskTimeoutMs });
    } catch (e) {
      api.logger.error(
        `[oh-my-claw] re-task failed for ${entry.sessionKey}: ${e?.message || e}`
      );
    }
  })().catch(() => {}); // never bubble out
}

function extractOriginRequest(messages) {
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      if (typeof m.content === "string") return m.content;
      if (Array.isArray(m.content)) {
        return m.content
          .map((c) => (typeof c === "string" ? c : c?.text ?? ""))
          .filter(Boolean)
          .join("\n");
      }
    }
  }
  return "";
}

// Reject any operator-supplied criticToolsAllow value that includes a
// mutating tool. The critic must observe, not modify the artifacts it's
// judging — letting it write/edit/exec destructive shell would create a
// trivial self-tampering attack surface ("rewrite the file so my fake
// completion looks real, then PASS").
const FORBIDDEN_CRITIC_TOOLS = new Set([
  "edit",
  "write",
  "fs_write",
  "file_write",
  "patch",
  "exec", // exec is the arbitrary-command tool — equivalent to bash + worse
  // `bash` is allowed but the system prompt forbids mutating shell forms;
  // a stricter operator can drop bash from criticToolsAllow if needed.
]);

function filterToolsAllow(rawList, logger) {
  const out = [];
  for (const t of rawList) {
    if (typeof t !== "string" || !t) continue;
    if (FORBIDDEN_CRITIC_TOOLS.has(t)) {
      logger?.warn?.(
        `[oh-my-claw] criticToolsAllow contained forbidden mutating tool "${t}" — dropped`
      );
      continue;
    }
    out.push(t);
  }
  if (out.length === 0) {
    logger?.warn?.(
      `[oh-my-claw] criticToolsAllow filtered empty — falling back to default ["read","bash"]`
    );
    return ["read", "bash"];
  }
  return out;
}

function safeRegex(pattern, logger) {
  try {
    return new RegExp(pattern);
  } catch (e) {
    logger?.warn?.(
      `[oh-my-claw] invalid regex "${pattern}": ${e?.message || e} — ignoring`
    );
    return null;
  }
}
