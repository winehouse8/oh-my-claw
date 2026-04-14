#!/usr/bin/env node
// Unit test runner for the pure modules of the oh-my-claw plugin.
// We CANNOT load index.js directly here without an OpenClaw runtime
// (it imports `openclaw/plugin-sdk`), so this only exercises the
// pure-logic modules: critic-prompt, parse-verdict, retry-state.
// Wiring of those modules into definePluginEntry is verified by
// `node --check index.js` (syntax) plus architect review.

import {
  CRITIC_SYSTEM_PROMPT,
  buildCriticUserMessage,
  hasModificationIntent,
  hasSkipCriticMarker,
  extractMostRecentUserMessage,
} from "../src/critic-prompt.mjs";
import {
  parseVerdict,
  PASS,
  FAIL,
  SKIP,
} from "../src/parse-verdict.mjs";
import { RetryState, DEFAULT_MAX_REJECTS } from "../src/retry-state.mjs";

let passed = 0;
let failed = 0;

function assert(label, cond, detail) {
  if (cond) {
    console.log(`  ✅ ${label}`);
    passed += 1;
  } else {
    console.error(`  ❌ ${label} — ${detail}`);
    failed += 1;
  }
}
function eq(label, actual, expected) {
  assert(label, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
}

// ============================================================
// critic-prompt.mjs
// ============================================================
console.log("=== critic-prompt ===\n");
{
  assert("system prompt non-empty", CRITIC_SYSTEM_PROMPT.length > 100);
  assert("system prompt mentions PASS/FAIL", CRITIC_SYSTEM_PROMPT.includes("PASS") && CRITIC_SYSTEM_PROMPT.includes("FAIL"));
  assert("system prompt has C1-C5 checks", /C1[\s\S]*C2[\s\S]*C3[\s\S]*C4[\s\S]*C5/.test(CRITIC_SYSTEM_PROMPT));
  assert("system prompt mentions read tool", CRITIC_SYSTEM_PROMPT.includes("read"));
  assert("system prompt mentions bash tool", CRITIC_SYSTEM_PROMPT.includes("bash"));
  assert("system prompt forbids mutation", /mutation 금지|edit|write|rm /.test(CRITIC_SYSTEM_PROMPT));
  assert("system prompt has agentic step instructions", /Step 1[\s\S]*Step 2[\s\S]*Step 3[\s\S]*Step 4/.test(CRITIC_SYSTEM_PROMPT));
  assert("system prompt forbids no-tool PASS", CRITIC_SYSTEM_PROMPT.includes("도구를 한 번도 호출하지 않고 PASS"));
}

{
  const m = buildCriticUserMessage({
    originRequest: "bridge-daemon에 dedupe 추가해줘",
    agentMessages: [
      { role: "user", content: "bridge-daemon에 dedupe 추가해줘" },
      { role: "assistant", content: "완료" },
    ],
    gitDelta: { kind: "no-change" },
    tmuxTail: "",
    attempt: 1,
    maxAttempts: 3,
  });
  assert("user msg includes origin", m.includes("dedupe 추가해줘"));
  assert("user msg includes attempt label", m.includes("회차 1/3"));
  assert("user msg includes git delta", m.includes("no-change"));
  assert("user msg includes Claude response", m.includes("완료"));
}

{
  // Defensive: messages with weird shapes shouldn't crash
  const m = buildCriticUserMessage({
    originRequest: "x",
    agentMessages: [
      "plain string",
      { type: "thinking", text: "hmm" },
      { role: "assistant", content: [{ text: "block-1" }, { text: "block-2" }] },
      null,
      42,
    ],
  });
  assert("renders plain string", m.includes("plain string"));
  assert("renders typed text", m.includes("hmm"));
  assert("renders array content", m.includes("block-1") && m.includes("block-2"));
  assert("survives null msg", m.includes("(null)"));
}

{
  // Truncation safety
  const long = "x".repeat(50_000);
  const m = buildCriticUserMessage({
    originRequest: long,
    agentMessages: [{ role: "assistant", content: long }],
  });
  assert("origin truncated to 4000", m.length < 60_000);
}

{
  // Acceptance criteria included
  const m = buildCriticUserMessage({
    originRequest: "x",
    agentMessages: [],
    acceptanceCriteria: ["tests pass", "lint clean"],
  });
  assert("acceptance crit listed", m.includes("tests pass") && m.includes("lint clean"));
  assert("section header present", m.includes("acceptance criteria"));
}

// ============================================================
// v0.6 modification-intent filter
// ============================================================
console.log("\n=== modification-intent filter (v0.6) ===\n");

{
  // Korean work requests — should trigger
  assert("ko: 수정해줘", hasModificationIntent("lib/foo.mjs에 dedupe 수정해줘"));
  assert("ko: 구현해줘", hasModificationIntent("bridge daemon fallback 구현해줘"));
  assert("ko: 고쳐줘", hasModificationIntent("이 버그 좀 고쳐줘"));
  assert("ko: 추가", hasModificationIntent("테스트 추가해줘"));
  assert("ko: 리팩터", hasModificationIntent("이 모듈 리팩터링 좀"));
  assert("ko: 커밋", hasModificationIntent("v0.6 커밋까지 마무리"));
  assert("ko: 빌드", hasModificationIntent("빌드 돌려봐"));
}

{
  // English work requests — should trigger on word boundaries
  assert("en: implement", hasModificationIntent("implement the feature X"));
  assert("en: Fix the bug", hasModificationIntent("Fix the bug in foo.ts"));
  assert("en: add tests", hasModificationIntent("add tests for the parser"));
  assert("en: refactored", hasModificationIntent("I refactored the module"));
  assert("en: creating", hasModificationIntent("creating a new handler"));
  assert("en: please commit", hasModificationIntent("please commit this"));
}

{
  // False-positive guards — casual chat should NOT trigger
  assert("chat: hi", !hasModificationIntent("hi, what's up"));
  assert("chat: status", !hasModificationIntent("status?"));
  assert("chat: thanks", !hasModificationIntent("thanks, appreciate it"));
  assert("chat: what do you think", !hasModificationIntent("what do you think about this approach?"));
  assert("chat: 안녕", !hasModificationIntent("안녕, 잘 지냈어?"));
  assert("chat: 어떻게 생각해", !hasModificationIntent("어떻게 생각해?"));
  // Word-boundary: "implementation" as noun should NOT trigger "implement"
  assert("en: implementation noun", !hasModificationIntent("the current implementation is fine"));
  // Word-boundary: "addition" should NOT trigger "add"
  assert("en: addition noun", !hasModificationIntent("in addition, the logs are clean"));
  // Word-boundary: "created" in past-tense chat still triggers (acceptable)
  // but "creative" should NOT trigger "create"
  assert("en: creative adj", !hasModificationIntent("very creative approach"));
  assert("en: deployment noun", !hasModificationIntent("check the deployment dashboard"));
}

{
  // Empty / non-string input
  assert("empty → false", !hasModificationIntent(""));
  assert("null → false", !hasModificationIntent(null));
  assert("undefined → false", !hasModificationIntent(undefined));
  assert("number → false", !hasModificationIntent(42));
}

{
  // Skip-critic opt-out marker
  assert("marker [skip-critic]", hasSkipCriticMarker("fix foo.mjs [skip-critic]"));
  assert("marker [no-critic]", hasSkipCriticMarker("implement X [no-critic]"));
  assert("marker #no-critic", hasSkipCriticMarker("add tests #no-critic"));
  assert("marker [critic:off]", hasSkipCriticMarker("refactor Y [critic:off]"));
  assert("marker case-insensitive", hasSkipCriticMarker("FIX X [SKIP-CRITIC]"));
  assert("no marker", !hasSkipCriticMarker("fix foo.mjs"));
  assert("empty", !hasSkipCriticMarker(""));
  assert("null", !hasSkipCriticMarker(null));
}

{
  // extractMostRecentUserMessage — walks from the end
  const messages = [
    { role: "user", content: "old chat message" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "another old one" },
    { role: "assistant", content: "sure" },
    { role: "user", content: "THE LATEST USER TURN" },
    { role: "assistant", content: "final reply" },
  ];
  eq("picks most recent user", extractMostRecentUserMessage(messages), "THE LATEST USER TURN");
}

{
  // Array content shape
  const messages = [
    { role: "user", content: "first" },
    { role: "user", content: [{ text: "block A" }, { text: "block B" }] },
    { role: "assistant", content: "ok" },
  ];
  const out = extractMostRecentUserMessage(messages);
  assert("array content joined", out.includes("block A") && out.includes("block B"));
}

{
  // Empty cases
  eq("empty array", extractMostRecentUserMessage([]), "");
  eq("null", extractMostRecentUserMessage(null), "");
  eq("no user turns", extractMostRecentUserMessage([{ role: "assistant", content: "x" }]), "");
}

{
  // Tool-result user turns must be skipped — those are tool outputs, not
  // human input. Anthropic SDK shape: {role:"user", content:[{type:"tool_result", ...}]}
  const messages = [
    { role: "user", content: "fix foo.mjs bug" },
    { role: "assistant", content: "running tests" },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "abc", content: "ok" }] },
    { role: "assistant", content: "done" },
  ];
  const recent = extractMostRecentUserMessage(messages);
  eq("skips tool_result turn", recent, "fix foo.mjs bug");
}

{
  // Mixed content — tool_result + text → text wins, not dropped
  const messages = [
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "abc", content: "ok" },
      { type: "text", text: "also please 수정해줘" },
    ]},
  ];
  const recent = extractMostRecentUserMessage(messages);
  assert("mixed tool_result+text → text kept", recent.includes("수정해줘"));
}

{
  // Persistent Discord session simulation — 150 turns, oldest irrelevant
  const messages = [];
  for (let i = 0; i < 140; i++) {
    messages.push({ role: "user", content: `casual chat ${i}` });
    messages.push({ role: "assistant", content: `reply ${i}` });
  }
  messages.push({ role: "user", content: "이제 lib/foo.mjs에 dedupe 구현해줘" });
  messages.push({ role: "assistant", content: "완료" });
  const recent = extractMostRecentUserMessage(messages);
  assert("big session picks last", recent.includes("dedupe 구현해줘"));
  assert("recent has work intent", hasModificationIntent(recent));
}

// ============================================================
// parse-verdict.mjs
// ============================================================
console.log("\n=== parse-verdict ===\n");

// Empty / null
eq("empty → SKIP", parseVerdict("").verdict, SKIP);
eq("null → SKIP", parseVerdict(null).verdict, SKIP);
eq("whitespace → SKIP", parseVerdict("   \n  ").verdict, SKIP);

// Pass paths
eq("PASS bare", parseVerdict("PASS").verdict, PASS);
eq("PASS with trailing", parseVerdict("PASS — looks good").verdict, PASS);
eq("PASS with newline", parseVerdict("PASS\nNo issues found").verdict, PASS);
eq("pass case-insensitive", parseVerdict("pass").verdict, PASS);

// Fail paths
{
  const v = parseVerdict("FAIL\nreasons:\n  - C2: 증거 부족\n  - C4: acceptance 미충족\nfixup: |\n  파일 경로와 테스트 결과를 포함해서 다시 작업하세요.");
  eq("FAIL verdict", v.verdict, FAIL);
  assert("fail reasons parsed", v.reasons.length === 2 && v.reasons[0].startsWith("C2"));
  assert("fail fixup parsed", v.fixupPrompt && v.fixupPrompt.includes("파일 경로"));
}

{
  // FAIL with bullet-only "*" markers
  const v = parseVerdict("FAIL\nreasons:\n  * C1: no git change\n  * C3: error in tail\nfixup:\n실패한 항목을 다시 처리하세요.");
  eq("bullet-* FAIL parsed", v.verdict, FAIL);
  assert("two reasons", v.reasons.length === 2);
  assert("fixup without yaml literal", v.fixupPrompt && v.fixupPrompt.includes("실패한"));
}

{
  // FAIL without explicit reasons section but with "C2:" lines anywhere
  const v = parseVerdict("FAIL\n  C2: 증거 부족\n  C5: 너무 짧음");
  eq("fallback C-line scan", v.verdict, FAIL);
  assert("two reasons via fallback", v.reasons.length === 2);
}

{
  // Korean fixup header
  const v = parseVerdict("FAIL\nreasons:\n  - C1: 변경 없음\n재지시:\n파일을 직접 수정하고 커밋까지 완료하세요.");
  eq("korean fixup header", v.verdict, FAIL);
  assert("korean fixup body", v.fixupPrompt && v.fixupPrompt.includes("커밋까지"));
}

{
  // FAIL with no reasons + no fixup → default fixup
  const v = parseVerdict("FAIL\n");
  eq("FAIL bare → still FAIL", v.verdict, FAIL);
  assert("default fixup non-empty", v.fixupPrompt && v.fixupPrompt.length > 20);
  eq("synthetic reason", v.reasons, ["fail-without-explicit-reasons"]);
}

// Unparseable → SKIP (fail-safe)
{
  const v = parseVerdict("Hmm, I think the agent did okay but I'm not sure...");
  eq("unparseable → SKIP", v.verdict, SKIP);
}

// =========================================================
// Agentic critic format — multi-turn reasoning + final verdict
// =========================================================
console.log("\n=== parse-verdict · agentic format ===\n");

{
  // Long reasoning followed by PASS at the end
  const v = parseVerdict(`Step 1: 사용자 요청은 dedupe 추가.
Step 2: claim 들 — lib/hook-server.mjs 수정, smoke test 통과
Step 3: 검증
- read lib/hook-server.mjs → makeDedupe 함수 발견 ✓
- bash: git log -3 --oneline → 6697109 dedupe commit 발견 ✓
- bash: ls smoke-dedupe.mjs → 존재 ✓

검증 결과: 모든 claim 이 참. 사용자 목적 달성.

PASS`);
  eq("agentic PASS at end", v.verdict, PASS);
}

{
  // Long reasoning followed by FAIL with reasons + fixup
  const v = parseVerdict(`Step 1: 사용자가 "lib/foo.mjs 에 dedupe 추가해줘" 라고 함.
Step 2: claim — "완료, 파일 수정함"
Step 3: 검증
- read lib/foo.mjs → dedupe 함수 흔적 없음, 마지막 수정도 한참 전
- bash: git status --porcelain → empty, 변경 없음
- bash: git log -1 lib/foo.mjs → 어제 commit, 무관

결론: claim 거짓.

FAIL
reasons:
  - C1: read lib/foo.mjs 결과 dedupe 흔적 없음
  - C2: git diff 결과 변경 0
fixup: |
  lib/foo.mjs 에 makeDedupe 함수를 실제로 추가하고 sha-1 키를 사용하세요. 작업 후 git diff 로 검증하세요.`);
  eq("agentic FAIL at end", v.verdict, FAIL);
  assert("agentic reasons C1+C2", v.reasons.some(r => r.startsWith("C1")) && v.reasons.some(r => r.startsWith("C2")));
  assert("agentic fixup non-empty", v.fixupPrompt && v.fixupPrompt.includes("makeDedupe"));
}

{
  // Verdict with markdown decoration on the line (** PASS ** style)
  const v = parseVerdict(`reasoning...

**PASS**`);
  eq("markdown-decorated PASS", v.verdict, PASS);
}

{
  // Verdict with leading > quote marker
  const v = parseVerdict(`investigation
> FAIL
> reasons:
>   - C2: ...`);
  eq("quoted FAIL", v.verdict, FAIL);
}

{
  // Multiple PASS/FAIL words in body, only the LAST one wins
  const v = parseVerdict(`agent claimed PASS earlier but I checked and:
- C1 fail
- C2 fail
Final verdict:

FAIL
reasons:
  - C1: not actually changed
fixup: redo the work`);
  eq("scan-from-end picks final FAIL", v.verdict, FAIL);
  assert("final FAIL has reason", v.reasons.length > 0);
}

{
  // Pure reasoning with no PASS/FAIL → SKIP
  const v = parseVerdict(`I looked at the files. I'm not sure what to think. The user asked for X but the agent did Y. I need more information.`);
  eq("no verdict word → SKIP", v.verdict, SKIP);
}

// ============================================================
// retry-state.mjs
// ============================================================
console.log("\n=== retry-state ===\n");

{
  const r = new RetryState();
  eq("default max=3", r.maxRejects, DEFAULT_MAX_REJECTS);
  eq("get unknown → 0", r.get("k1"), 0);
  eq("decide fresh → retry", r.decide("k1"), "retry");

  eq("bump 1", r.bump("k1"), 1);
  eq("bump 2", r.bump("k1"), 2);
  eq("decide at 2 → retry", r.decide("k1"), "retry");
  eq("bump 3", r.bump("k1"), 3);
  eq("decide at 3 → give-up", r.decide("k1"), "give-up");

  r.clear("k1");
  eq("after clear → 0", r.get("k1"), 0);
  eq("after clear decide → retry", r.decide("k1"), "retry");
}

{
  const r = new RetryState({ maxRejects: 5 });
  eq("custom max=5", r.maxRejects, 5);
  for (let i = 1; i <= 4; i++) r.bump("kA");
  eq("4 bumps → still retry", r.decide("kA"), "retry");
  r.bump("kA");
  eq("5 bumps → give-up", r.decide("kA"), "give-up");
}

{
  const r = new RetryState();
  r.bump("session-A");
  r.bump("session-B");
  r.bump("session-B");
  eq("size = 2", r.size(), 2);
  eq("session-A count", r.get("session-A"), 1);
  eq("session-B count", r.get("session-B"), 2);
}

// ============================================================
// summary
// ============================================================
console.log(`\n=== ${passed} passed · ${failed} failed ===`);
if (failed > 0) {
  console.error("❌ TESTS FAILED");
  process.exit(1);
}
console.log("✅ ALL OH-MY-CLAW UNIT TESTS PASSED");
