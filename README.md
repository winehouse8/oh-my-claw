# oh-my-claw

> First version of an **OpenClaw plugin** that hooks `agent_end`, runs an
> agentic LLM critic, and re-tasks the original session via
> `subagent.run` when the completion fails the judge checklist.

This is the **plugin** answer to "openclaw-bot은 검토 없이 그대로 전달한다"
— it is NOT a bridge-daemon if-statement layer. It registers as a normal
OpenClaw plugin via `definePluginEntry` and calls only documented
plugin-SDK surfaces.

---

## Why this exists

The previous iteration's `OpenclawCritic` lived inside our `bridge-daemon`
process and judged completions with regex/keyword rules. That was fast to
build but had three structural gaps that this plugin closes:

1. **No LLM call** — regex can't read intent, only text shape.
2. **Out of OpenClaw's orchestration graph** — bridge-daemon is
   adjacent to OpenClaw, not part of it. Plugin code runs inside the
   gateway process and gets first-class access to `runEmbeddedAgent` and
   `subagent.run`.
3. **Bridge-only scope** — the plugin works for any agent run that
   triggers `agent_end`, not just the Discord channel our bridge owns.

---

## Architecture (v0.2 — actually suppresses the user-facing reply on FAIL)

The lifecycle in OpenClaw 2026.4.12: `agent_end` is **fire-and-forget**
(`dist/pi-embedded-runner-CefZK1Pt.js:6234` — `.catch(...)` only, no await),
but `message_sending` IS awaited (`dist/deliver-CClC7J0O.js:780-825`,
`applyMessageSendingHook` returns `{cancelled: true}` to the deliver loop
at line 802 when the plugin returns `{cancel: true}`).

So the plugin uses **two hooks in tandem**:

```
agent (Claude Code via ACP) emits stop
        │
        ▼
gateway fires agent_end (fire-and-forget) AND continues to delivery
        │                                            │
        ▼                                            ▼
oh-my-claw                                  gateway: deliverOutboundPayloads
  api.on("agent_end", ...)                    awaits applyMessageSendingHook
   capture-only:                                    │
   contexts.set(channelId, {                        ▼
     sessionKey, messages, attempt, ...      api.on("message_sending", ...)
   })                                          critic gate:
   NO awaits before set —                       lookup contexts.get(channelId)
   sync portion lands first                     if absent → return undefined (let through)
                                                if not absent →
                                                  lazy-await runCritic(entry)
                                                  ┌──────────────────────────┐
                                                  │ runEmbeddedAgent({       │
                                                  │   extraSystemPrompt:     │
                                                  │     CRITIC_SYSTEM_PROMPT │
                                                  │   prompt: buildCritic..  │
                                                  │   disableTools: true     │
                                                  │ })                       │
                                                  └──────────────────────────┘
                                                  parseVerdict(...)
                                                    │
                                                    ├─ PASS → return undefined
                                                    │         (user sees original reply)
                                                    │         retryState.clear()
                                                    │         contexts.delete()
                                                    │
                                                    ├─ SKIP → return undefined
                                                    │         (parse error / critic LLM error)
                                                    │
                                                    └─ FAIL →
                                                        if !entry.retasked:
                                                          retryState.bump()
                                                          fire-and-forget subagent.run({
                                                            sessionKey,
                                                            message: fixupPrompt,
                                                            deliver: false,
                                                            idempotencyKey: ...,
                                                          })
                                                        return { cancel: true }
                                                        // ↑ THIS suppresses the original
                                                        //   outbound — user sees nothing.
                                                        //   Next agent_end re-enters
                                                        //   with attempt+1.
```

**Why two hooks**: `agent_end` is the only place we get the raw `messages`
+ `sessionKey` + `runId`, but it can't suppress because the gateway doesn't
wait on it. `message_sending` IS awaited and CAN suppress, but its ctx
doesn't carry sessionKey. We bridge the two via a per-channel `contexts`
map populated synchronously in `agent_end`.

**Why the lazy critic**: a single agent reply can produce multiple outbound
payloads (text + media). We run the critic ONCE per agent_end and reuse the
verdict for every subsequent message_sending of the same run via a cached
Promise — no double-fire of the LLM call.

---

## Files

| Path | Role |
|---|---|
| `package.json` | npm package, `openclaw.extensions: ["./index.js"]`, `compat.pluginApi: ">=2026.4.12"`, `type: "module"` |
| `openclaw.plugin.json` | OpenClaw plugin manifest — `id`, `name`, `description`, `configSchema`. **Required for loader discovery** (parallel to `package.json`; modeled on `dist/extensions/llm-task/openclaw.plugin.json`). |
| `index.js` | `definePluginEntry(...)`, **`api.on("agent_end", (event, ctx) => ...)`** (the typed plugin hook surface — NOT `api.registerHook`, which routes through internal `<type>:<action>` keys and has no `agent_end` event). Calls `runEmbeddedAgent` + `subagent.run`. |
| `src/critic-prompt.mjs` | Pure: `CRITIC_SYSTEM_PROMPT` + `buildCriticUserMessage()` — testable without OpenClaw |
| `src/parse-verdict.mjs` | Pure: `parseVerdict(rawText)` → `{verdict, reasons, fixupPrompt}`. Lenient parser, fail-safe on garbage input |
| `src/retry-state.mjs` | Pure: `RetryState` class — per-session counter, `decide()` returns `"retry"` or `"give-up"` |
| `test/run.mjs` | 51 unit tests for the three pure modules |

---

## Install (when ClawHub publishing is set up)

```bash
openclaw plugins install oh-my-claw
```

Until then, link locally:

```bash
cd /opt/homebrew/lib/node_modules/openclaw/dist/extensions
ln -s /Users/jaewoo/Desktop/Project/research/260413_openclaw_research/oh-my-claw oh-my-claw
# Restart the gateway. The plugin will be discovered via openclaw.extensions
# in package.json.
```

---

## Configuration

Plugin config schema (set in your `openclaw.toml` under
`plugin.oh-my-claw.*`):

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | Master toggle. Set false to no-op the hook entirely. |
| `judgeProvider` | runtime default | Provider for the critic LLM turn. |
| `judgeModel` | runtime default | Model for the critic LLM turn. |
| `maxRejects` | `3` | Re-task ceiling per session before giving up. |
| `criticTimeoutMs` | `60000` | Wall-clock timeout for one critic LLM turn. |
| `retaskTimeoutMs` | `300000` | Wall-clock timeout for waiting on the re-tasked subagent run. **Decoupled from the critic timeout** so slow re-runs don't double-fire. |
| `sessionKeyAllowlistRegex` | unset | If set, only `sessionKey` matching this regex is reviewed (e.g. `^acp:claudecode:.*`). |

---

## Verification

### Unit tests (no OpenClaw runtime needed)

```bash
npm test
# 51 passed · 0 failed
```

Tests cover:
- **critic-prompt**: system prompt shape, user message assembly with weird
  message shapes (string, typed text, array content, null, number),
  truncation safety, acceptance criteria rendering.
- **parse-verdict**: PASS/FAIL/SKIP classification, lenient FAIL parsing
  (markdown bullets, `*` markers, Korean `재지시:` header, fallback C-line
  scan, default fixup synthesis, unparseable → SKIP fail-safe).
- **retry-state**: `bump`/`get`/`clear`/`decide` lifecycle, custom
  `maxRejects`, multi-key independence.

### Static check

```bash
npm run check
# node --check on all .js / .mjs sources, including index.js
```

`index.js` imports `openclaw/plugin-sdk` so it can only be **loaded**
inside an OpenClaw process — but `node --check` validates the syntax
without executing the import. The pure-logic modules are tested
end-to-end with the real implementation via the unit suite.

### Runtime verification (manual, requires live gateway)

1. Symlink the plugin into OpenClaw's extensions directory (see Install).
2. Restart the gateway with `OPENCLAW_LOG_LEVEL=info`.
3. Trigger any agent run via Claude Code that should fail the checklist
   — e.g. ask Claude to "modify foo.mjs" and have it respond with just
   "완료" without touching the file.
4. Watch the gateway logs:
   - `[oh-my-claw] registering agent_end hook (...)` on startup
   - `[oh-my-claw] critic turn START sessionKey=... attempt=1/3`
   - `[oh-my-claw] critic verdict=FAIL ... reasons=[...]`
   - `[oh-my-claw] FAIL → re-task ... (1/3)`
5. Verify the session receives the fixup prompt and Claude does the
   actual work this time around.

---

## Honest limitations (read before deploying)

1. **Critic runs without tools** (`disableTools: true`). The critic
   judges from the agent's reply text only. Future: enable the
   file-read tool so the critic can verify claimed file paths.

2. **In-memory retry counter and contexts map.** Restarting the gateway
   resets all state. In-flight retries become fresh. Acceptable for v0;
   persistent counters require a runtime store.

3. **Per-channel correlation.** `message_sending` hook does NOT receive
   `sessionKey` — only `ctx.channelId`. We correlate `agent_end` →
   `message_sending` by `channelId` with a 5-minute TTL. **If two
   different agents reply on the same channel within the same TTL
   window, the later agent_end overwrites the earlier context** and
   the earlier reply gets the wrong verdict (or no verdict). For our
   bridge-daemon Discord flow with a single Claude Code session per
   channel, this is fine. For concurrent multi-agent channels, a
   FIFO-queue correlation strategy would be needed.

4. **First message_sending pays the critic LLM cost.** Latency budget
   per outbound reply: `criticTimeoutMs` (default 60s). Subsequent
   payloads of the same agent reply re-use the cached verdict (no
   double-fire). If the critic is slow, the user perceives the agent
   as slow. Tune `criticTimeoutMs` accordingly.

5. **Critic is observe-only at agent_end.** The plugin captures
   materials in `agent_end` synchronously (no awaits before
   `contexts.set`), so the store happens before delivery starts. If
   any other plugin's `agent_end` handler synchronously throws BEFORE
   our handler runs (registered via `Promise.all` in
   `hook-runner-global-D9t7KsGJ.js:104-122`), our store could miss.
   This is a pathological scenario — `Promise.all` doesn't short-
   circuit on sync throws either, but worth flagging.

6. **Rejection cause is in logs only.** No Discord embed is posted for
   the re-task. Plugins don't own a channel client. To surface to
   users, layer a separate channel-side notifier on top, or extend
   this plugin to register a `chat.inject`-style tool that posts a
   "🛡 critic re-task #N" notice through the gateway.

7. **Live integration not yet exercised.** The two-hook pattern is
   built from documented APIs that are all individually verified
   against production extensions (`memory-lancedb` for `api.on
   ("agent_end")`, `thread-ownership` for `api.on("message_sending",
   async (e, ctx) => return { cancel: true })`), but the COMBINATION
   in this specific plugin has not been exercised against a running
   gateway. First deploy needs `OPENCLAW_LOG_LEVEL=debug` to verify:
   - `[oh-my-claw] agent_end captured` log fires
   - `[oh-my-claw] critic turn START` log fires from inside
     message_sending
   - `[oh-my-claw] FAIL → cancel outbound + re-task` actually
     suppresses the message
   - The next `agent_end` after re-task fires with the new attempt
     count

8. **Concurrent message_sending for the same channelId.** Multiple
   payloads in the same agent reply share the same cached
   `entry.verdictPromise`, so they all await the same critic turn.
   When the verdict is FAIL, all payloads get cancelled. When PASS,
   the FIRST payload's handler deletes the context — subsequent
   payloads find no entry and fall through (let through). This is
   correct behavior but worth understanding.

---

## What this is NOT

- NOT a bridge-daemon module (lives in its own npm package).
- NOT a regex/keyword critic (the judgment is a real LLM turn).
- NOT a `before_tool_call` enforcement layer (we observe at end of run,
  we don't gate individual tool calls).
- NOT a replacement for the previous bridge-daemon `OpenclawCritic`
  (which can be kept as a cheap pre-filter that runs inside the bridge
  before this plugin even gets called — they compose).

---

## Cited APIs

| Surface | File | Lines |
|---|---|---|
| `definePluginEntry` | `dist/plugin-sdk/src/plugin-sdk/plugin-entry.d.ts` | 8–34 |
| `OpenClawPluginApi` (full surface) | `dist/plugin-sdk/src/plugins/types.d.ts` | 1538–1660 |
| **`api.on(hookName, handler)`** (typed plugin hook) | `dist/plugin-sdk/src/plugins/types.d.ts` | 1654 |
| `api.registerHook(events, handler)` (internal; **NOT** what we use) | `dist/plugin-sdk/src/plugins/types.d.ts` | 1557 |
| `PluginHookHandlerMap.agent_end` | `dist/plugin-sdk/src/plugins/hook-types.d.ts` | 382 |
| `PluginHookAgentEndEvent` | `dist/plugin-sdk/src/plugins/hook-types.d.ts` | 63–70 |
| `PluginHookAgentContext` | `dist/plugin-sdk/src/plugins/hook-types.d.ts` | 18–29 |
| `runtime.config.loadConfig` | `dist/plugin-sdk/src/plugins/runtime/types-core.d.ts` | 33 |
| `runtime.agent.resolveAgentWorkspaceDir` | `dist/plugin-sdk/src/plugins/runtime/types-core.d.ts` | 42 |
| `runtime.agent.runEmbeddedAgent` | `dist/plugin-sdk/src/plugins/runtime/types-core.d.ts` | 51 |
| `runtime.subagent.run` / `waitForRun` | `dist/plugin-sdk/src/plugins/runtime/types.d.ts` | 41–48 |
| `buildPluginConfigSchema` | re-exported from `openclaw/plugin-sdk` | — |
| Real-world `api.on("agent_end", ...)` example | `dist/extensions/memory-lancedb/index.js` | 369 |
| `openclaw.plugin.json` manifest example | `dist/extensions/llm-task/openclaw.plugin.json` | — |
