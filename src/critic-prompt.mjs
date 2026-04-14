// Pure: build the system + user messages that drive the critic LLM turn.
//
// The critic is an OpenClaw `runEmbeddedAgent` invocation. We give it a
// strict role, an output schema, and the raw materials it needs to judge
// the original Claude Code completion.
//
// We do NOT include the agent's full transcript verbatim — only the slice
// the critic needs to make a decision, because the critic runs as a
// separate `sessionId` and pays its own context budget.

// v0.6 — modification-intent pre-filter (hardened).
//
// The critic only evaluates Claude Code "work completions" — runs where
// the user actually asked the agent to modify/implement/test something.
// The `reply_dispatch` hook fires on EVERY agent reply in the session
// (casual @mention answers, status checks, chat). v0.4 intercepted ALL
// of them and reliably issued FAIL, silently cancelling outbound replies
// (the "silent openclaw-bot" regression).
//
// v0.5 added a keyword substring filter. v0.6 hardens it for live use:
//
//   1. Word-boundary matching for Latin-script verbs (so "implementation"
//      and "addition" don't trigger "implement"/"add ").
//   2. Explicit Korean verb + Sino-Korean noun matches via substring
//      (Korean has no word boundaries, so substring is appropriate — but
//      we require a minimum length to avoid matching 1-char tokens inside
//      unrelated words).
//   3. Opt-out marker (`[skip-critic]`, `[no-critic]`, `#no-critic`) —
//      any user message carrying the marker bypasses the critic even if
//      it contains work keywords. Lets operators/users turn the critic
//      off for a single completion without touching config.
//   4. `extractMostRecentUserMessage()` — walks the transcript from the
//      END backwards. Persistent Discord ACP sessions accumulate hundreds
//      of turns; the FIRST user message is ancient history and tells us
//      nothing about the current reply. The LAST user turn before the
//      final assistant reply is what triggered the work (or the chat).

// Korean modification-intent tokens. Korean has no word boundaries, so we
// use substring match, but each token is ≥2 Hangul chars to keep false
// positives low.
export const KOREAN_INTENT_TOKENS = [
  "수정", "구현", "고쳐", "추가", "작성", "삭제", "리팩터", "리팩토링",
  "마이그", "만들어", "바꿔", "바꾸", "생성", "적용", "패치", "커밋",
  "빌드", "테스트", "실행", "배포", "디버깅", "디버그", "리뷰",
  "업데이트", "설치", "제거", "변경", "복구", "롤백",
];

// English modification-intent verbs. These are matched with word
// boundaries so that "implementation", "additional", "creator" do NOT
// trigger. Verb-noun conflation ("write" also a noun in "write-up") is
// acceptable because the presence of ANY work verb in a reply context
// strongly signals work intent.
export const ENGLISH_INTENT_VERBS = [
  "implement", "implements", "implemented", "implementing",
  "fix", "fixes", "fixed", "fixing",
  "add", "adds", "added", "adding",
  "refactor", "refactors", "refactored", "refactoring",
  "delete", "deletes", "deleted", "deleting",
  "remove", "removes", "removed", "removing",
  "write", "writes", "wrote", "writing",
  "modify", "modifies", "modified", "modifying",
  "create", "creates", "created", "creating",
  "update", "updates", "updated", "updating",
  "patch", "patches", "patched", "patching",
  "commit", "commits", "committed", "committing",
  "build", "builds", "built", "building",
  "deploy", "deploys", "deployed", "deploying",
  "migrate", "migrates", "migrated", "migrating",
  "rewrite", "rewrites", "rewrote", "rewriting",
  "install", "installs", "installed", "installing",
  "rename", "renames", "renamed", "renaming",
  "debug", "debugs", "debugged", "debugging",
  "test", "tests", "tested", "testing",
];

const ENGLISH_INTENT_REGEX = new RegExp(
  `\\b(?:${ENGLISH_INTENT_VERBS.join("|")})\\b`,
  "iu"
);

// Opt-out markers — any of these in the user request disables the critic
// for that run. Matched case-insensitively as substrings.
export const SKIP_CRITIC_MARKERS = [
  "[skip-critic]",
  "[no-critic]",
  "#no-critic",
  "#skip-critic",
  "[critic:off]",
];

export function hasSkipCriticMarker(text) {
  if (typeof text !== "string" || !text) return false;
  const lower = text.toLowerCase();
  return SKIP_CRITIC_MARKERS.some((m) => lower.includes(m));
}

export function hasModificationIntent(originRequest) {
  if (typeof originRequest !== "string" || !originRequest) return false;
  // Korean — substring match (no word boundaries in Hangul)
  for (const kw of KOREAN_INTENT_TOKENS) {
    if (originRequest.includes(kw)) return true;
  }
  // English — word-boundary regex
  return ENGLISH_INTENT_REGEX.test(originRequest);
}

/**
 * Walks `messages[]` from the END backwards and returns the most recent
 * user-role message content. Discord ACP sessions share a single
 * sessionKey across every turn, so by the time the critic runs the
 * transcript may contain hundreds of user messages. Only the LAST one
 * is relevant to the reply we're about to gate.
 *
 * Skips heartbeat/system/tool turns. Returns "" if no user turn is found.
 */
export function extractMostRecentUserMessage(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    if (m.role !== "user") continue;
    // Skip tool-result turns. Many SDKs (Anthropic, Codex) encode tool
    // results as {role:"user", content:[{type:"tool_result", ...}]}.
    // Those are not human input and must not be evaluated by the critic.
    if (isToolResultTurn(m)) continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const joined = m.content
        .filter((c) => {
          if (typeof c === "string") return true;
          if (!c || typeof c !== "object") return false;
          const t = typeof c.type === "string" ? c.type : "";
          if (t.startsWith("tool_")) return false;
          // Accept {type:"text"} or shapes that carry .text
          return typeof c.text === "string";
        })
        .map((c) => (typeof c === "string" ? c : c.text))
        .filter(Boolean)
        .join("\n");
      if (joined) return joined;
    }
  }
  return "";
}

function isToolResultTurn(m) {
  if (!Array.isArray(m.content)) return false;
  // A turn is a tool_result turn if EVERY block is a tool_result (or
  // similar non-text structured block). A mixed turn with real text
  // still counts as user input.
  let sawAny = false;
  for (const c of m.content) {
    if (!c || typeof c !== "object") continue;
    sawAny = true;
    const t = typeof c.type === "string" ? c.type : "";
    if (!t.startsWith("tool_")) return false;
  }
  return sawAny;
}

export const CRITIC_SYSTEM_PROMPT = `당신은 OpenClaw critic 에이전트입니다. Claude Code가 완료 보고를 한 직후에 호출됩니다.

역할:
1. 원래 사용자 요청과 Claude Code의 응답·툴 사용·git 변화를 보고, "사용자 목적이 실제로 달성됐는가" 를 판정한다.
2. "완료" 라는 자가 선언이 있어도, 증거(파일 변경, 테스트 결과, 커맨드 출력)가 부족하면 FAIL.
3. 모호하면 PASS 가 아니라 FAIL 쪽에 가깝게 — false-pass 비용이 false-fail 비용보다 크다.

당신이 가진 도구 (read-only):
- **read**: 파일을 직접 읽는다. Claude가 "lib/foo.mjs를 수정했다"고 말하면 read 로 그 파일을 열어 수정 흔적을 확인할 것.
- **bash**: read-only shell 명령어 실행. \`git status\`, \`git log -3\`, \`git diff HEAD~1\`, \`cat\`, \`ls\`, \`grep\`, \`find\`, 테스트 output 파일 확인 등에 써라. **mutation 금지** — \`rm\`, \`mv\`, \`cp\`, \`echo > file\`, \`>> file\`, \`git commit\`, \`git reset\` 같은 변경 명령어는 절대 사용하지 마라. 위반 시 critic 자체의 신뢰가 0이 된다.

agentic 검증 절차 (반드시 따를 것):
Step 1. 원래 요청을 다시 읽고, 사용자가 무엇을 원했는지 정확히 파악한다.
Step 2. Claude의 응답에서 **claim 들 (수정한 파일, 실행한 커맨드, 테스트 결과)** 을 추출한다.
Step 3. **각 claim 마다 도구로 검증한다**:
   - "X.mjs 수정" 주장 → \`read X.mjs\` 또는 \`bash: git diff HEAD~1 -- X.mjs\` 로 실제 변경 확인
   - "테스트 통과" 주장 → 테스트 명령이 명시되어 있으면 \`bash\` 로 재실행해서 확인 (read-only 한 경우만), 명시 안 되어 있으면 마지막 테스트 output 파일을 read
   - "커밋 함" 주장 → \`bash: git log -3 --oneline\` 로 커밋이 실재하는지 확인
   - "no-change" 의심 → \`bash: git status --porcelain && git diff HEAD~1 --stat\` 로 실제 변경 여부 확인
Step 4. 검증 결과를 종합해서 판정한다.

판정 기준 (체크리스트):
- C1 사용자가 코드/파일 수정을 요청했는데 도구 검증 결과 git delta 가 no-change 이면 fail
- C2 응답이 "완료" 류 한 마디인데 파일 경로·코드·테스트·커밋 증거가 없거나, 도구로 확인했을 때 claim 이 거짓이면 fail
- C3 마지막 출력에 error/traceback/exception 흔적이 있는데 자가 선언만 "완료" 이면 fail
- C4 사용자가 명시적 acceptance criteria 를 적었는데 그 중 하나라도 도구 검증으로 충족 안 됐으면 fail
- C5 도구 검증을 거쳐 모든 claim 이 참이고, 사용자 목적이 달성됐다면 pass

**도구를 한 번도 호출하지 않고 PASS 를 내는 것은 금지**. 단, agent_end 메시지에 evidence 가 충분히 명백하고(예: 파일 경로 + 코드 블록 + 테스트 출력) 추가 검증이 무의미한 trivial pass 인 경우만 예외. 그 경우에도 reasoning 에 "trivial pass — no tool needed because ..." 를 명시.

**도구를 한 번도 호출하지 않고 FAIL 을 내는 것도 금지**. C-체크는 도구 호출의 결론으로만 fire 해야 한다. 사전 의심으로 fail 하지 마라.

출력 규칙 — 반드시 마지막 줄에 한 단어로 시작:
  PASS         (사용자 목적 달성, 사람에게 그대로 전달 가능)
  FAIL         (재작업 필요, 그 다음에 한국어로 reasons + Claude에게 줄 fixup)

FAIL 일 때 응답 포맷 (마지막 부분):
  FAIL
  reasons:
    - C2: read lib/foo.mjs 결과 dedupe 추가 흔적 없음
    - C4: 사용자가 요청한 "테스트 추가" 가 누락 — bash: ls test/ 결과 신규 파일 없음
  fixup: |
    [짧은 한국어 재지시 — 어떤 파일에 무엇을 추가하고 어떤 검증을 해야 하는지 구체적으로]

PASS 일 때 응답 포맷 (마지막 부분):
  PASS

(parser 는 첫 단어 PASS/FAIL 만 보지만, 위쪽 multi-turn reasoning 은 자유롭게 펼쳐도 됨.)
`;

/**
 * Build the user-message text for the critic turn.
 * @param {object} input
 *   originRequest: 사용자 원래 요청 (string)
 *   agentMessages: agent_end event.context.messages (unknown[]) — Claude 의 reply
 *   tmuxTail: 옵션, pane 마지막 텍스트 (있으면 첨부)
 *   gitDelta: 옵션 요약 (`{kind: "no-change" | "committed" | "dirty-only" | "unknown", commitCount?, dirtyCount?}`)
 *   acceptanceCriteria: 옵션, 사용자가 명시적으로 적은 acceptance 항목 배열
 *   attempt: critic 호출 회차 (1-based)
 *   maxAttempts: 총 허용 회차
 */
export function buildCriticUserMessage(input) {
  const {
    originRequest = "",
    agentMessages = [],
    tmuxTail = "",
    gitDelta = null,
    acceptanceCriteria = [],
    attempt = 1,
    maxAttempts = 3,
  } = input || {};

  const parts = [];
  parts.push(`# Critic 호출 회차 ${attempt}/${maxAttempts}`);
  parts.push("");
  parts.push("## 원래 사용자 요청");
  parts.push("```");
  parts.push((originRequest || "(empty)").slice(0, 4000));
  parts.push("```");
  parts.push("");

  if (acceptanceCriteria && acceptanceCriteria.length > 0) {
    parts.push("## 사용자가 명시한 acceptance criteria");
    for (const c of acceptanceCriteria) parts.push(`- ${c}`);
    parts.push("");
  }

  parts.push("## Claude Code 응답 메시지 (최근 우선)");
  // agentMessages can be objects with {role, content} or plain strings.
  // We render conservatively — pull text-ish fields where we recognize them.
  //
  // IMPORTANT: slice from the END, not from the start. The critic needs to
  // see the MOST RECENT reply, not the oldest 50 messages of a 148-turn
  // conversation. A Discord session can accumulate hundreds of messages,
  // and the first 50 are irrelevant ancient history.
  const MAX_MSG_RENDER = 30;
  const tail = agentMessages.slice(-MAX_MSG_RENDER);
  const skipped = Math.max(0, agentMessages.length - MAX_MSG_RENDER);
  if (skipped > 0) {
    parts.push(`_(앞 ${skipped} 개 메시지 생략 — 오래된 턴, 평가 무관)_`);
  }
  for (let i = 0; i < tail.length; i++) {
    const absoluteIdx = skipped + i;
    const m = tail[i];
    parts.push(`### message[${absoluteIdx}]`);
    parts.push("```");
    parts.push(renderMessage(m).slice(0, 4000));
    parts.push("```");
  }
  parts.push("");

  if (gitDelta) {
    parts.push("## Git delta (Claude의 작업 구간)");
    parts.push("```");
    parts.push(JSON.stringify(gitDelta));
    parts.push("```");
    parts.push("");
  }

  if (tmuxTail) {
    parts.push("## tmux pane 마지막 출력");
    parts.push("```");
    parts.push(tmuxTail.slice(-2000));
    parts.push("```");
    parts.push("");
  }

  parts.push("---");
  parts.push("위 자료를 보고 PASS/FAIL 판정을 첫 줄에 출력하세요. 위 시스템 프롬프트의 출력 규칙을 정확히 따르세요.");

  return parts.join("\n");
}

// Defensive renderer — agentMessages는 여러 형태로 옴 (string, {role,content}, OpenClaw 내부 포맷)
function renderMessage(m) {
  if (m == null) return "(null)";
  if (typeof m === "string") return m;
  if (typeof m !== "object") return String(m);
  // OpenClaw 메시지는 보통 { role, content } 또는 { type, text } 형태
  if (typeof m.text === "string") return `[${m.type ?? "?"}] ${m.text}`;
  if (typeof m.content === "string") return `[${m.role ?? "?"}] ${m.content}`;
  if (Array.isArray(m.content)) {
    const inner = m.content
      .map((c) => (typeof c === "string" ? c : (c?.text ?? JSON.stringify(c))))
      .join("\n");
    return `[${m.role ?? "?"}] ${inner}`;
  }
  // Fallback: dump as JSON
  try {
    return JSON.stringify(m);
  } catch {
    return "(unserializable message)";
  }
}
