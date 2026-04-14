// Pure: parse the critic LLM's reply text into a structured verdict.
//
// v0.3 — agentic critic outputs MANY lines of multi-turn reasoning + tool
// calls before the final verdict. The verdict (PASS or FAIL header) appears
// near the END of the output, not the beginning. We scan from the bottom up
// for the first line that starts with PASS or FAIL after stripping leading
// whitespace and markdown decoration.
//
// Expected agentic format (per CRITIC_SYSTEM_PROMPT):
//   ...multi-line reasoning, tool calls, observations...
//
//   FAIL
//   reasons:
//     - C2: read lib/foo.mjs 결과 ...
//   fixup: |
//     ...
//
// Or:
//   ...reasoning...
//
//   PASS
//
// Backward-compat with v0.2 single-line format also still works because the
// scan-from-end strategy handles both cases.
//
// Fail-safe contract preserved: if neither PASS nor FAIL is found anywhere,
// we return SKIP. A broken critic must NOT suppress the agent's reply.

export const PASS = "PASS";
export const FAIL = "FAIL";
export const SKIP = "SKIP";

/**
 * @param {string} rawText  LLM critic response (e.g. judgeResult.meta.finalAssistantVisibleText)
 * @returns {{verdict: "PASS"|"FAIL"|"SKIP", reasons: string[], fixupPrompt: string|null, raw: string}}
 */
export function parseVerdict(rawText) {
  const raw = (rawText || "").trim();
  if (!raw) {
    return { verdict: SKIP, reasons: ["empty-critic-response"], fixupPrompt: null, raw };
  }

  // Scan from the bottom up for the first line whose content (after stripping
  // leading whitespace and common markdown decoration like `**`, `#`) starts
  // with PASS or FAIL. Agentic critic outputs many lines of reasoning before
  // the verdict, so the verdict is at the END.
  const lines = raw.split("\n");
  let verdictLineIdx = -1;
  let verdictWord = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i].replace(/^[\s*#>`-]+/, "").trim().toUpperCase();
    if (cleaned.startsWith("PASS")) {
      verdictLineIdx = i;
      verdictWord = PASS;
      break;
    }
    if (cleaned.startsWith("FAIL")) {
      verdictLineIdx = i;
      verdictWord = FAIL;
      break;
    }
  }

  if (verdictWord === null) {
    return {
      verdict: SKIP,
      reasons: [`unparseable-no-verdict:${raw.slice(-60).replace(/\n/g, " ")}`],
      fixupPrompt: null,
      raw,
    };
  }
  if (verdictWord === PASS) {
    return { verdict: PASS, reasons: [], fixupPrompt: null, raw };
  }

  // FAIL — extract reasons + fixup from the text AFTER the FAIL line.
  // (reasons/fixup blocks appear below the FAIL header per CRITIC_SYSTEM_PROMPT.)
  const tail = lines.slice(verdictLineIdx).join("\n");
  const reasons = extractReasons(tail);
  const fixupPrompt = extractFixup(tail);

  return {
    verdict: FAIL,
    reasons: reasons.length > 0 ? reasons : ["fail-without-explicit-reasons"],
    fixupPrompt: fixupPrompt || buildDefaultFixupFromReasons(reasons),
    raw,
  };
}

function extractReasons(raw) {
  // Look for a section starting with "reasons:" and grab the bullet list.
  const lines = raw.split("\n");
  const out = [];
  let inReasons = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inReasons) {
      if (/^reasons\s*:/i.test(trimmed)) {
        inReasons = true;
      }
      continue;
    }
    // End the reasons block when we hit another header or blank-then-header
    if (/^[a-z_]+\s*:/i.test(trimmed) && !/^[-•]/.test(trimmed)) {
      break;
    }
    if (/^[-•*]\s+/.test(trimmed)) {
      out.push(trimmed.replace(/^[-•*]\s+/, ""));
    }
  }
  // Fallback: any line starting with "C1:"/"C2:" etc., regardless of section
  if (out.length === 0) {
    for (const line of lines) {
      const m = line.trim().match(/^(?:[-•*]\s+)?(C\d+\s*[:·-].+)$/);
      if (m) out.push(m[1]);
    }
  }
  return out;
}

function extractFixup(raw) {
  // Grab text after "fixup:" or "재지시:" header. Multi-line block, stops at end of input.
  const idx = raw.search(/(?:^|\n)\s*(?:fixup|재지시)\s*:/i);
  if (idx === -1) return null;
  // Slice from after the matched line
  const afterHeader = raw.slice(idx);
  const headerEnd = afterHeader.indexOf("\n");
  if (headerEnd === -1) return null;
  const body = afterHeader.slice(headerEnd + 1).trim();
  // If the body starts with "|" (yaml literal block marker) skip it
  return body.replace(/^\|\s*\n?/, "").trim() || null;
}

function buildDefaultFixupFromReasons(reasons) {
  if (!reasons || reasons.length === 0) {
    return "[openclaw critic] 응답이 충분치 않습니다. 증거(파일 경로, 커맨드 출력, 테스트 결과)를 포함해서 다시 작업해주세요.";
  }
  return (
    "[openclaw critic] 다음 항목이 미달입니다:\n" +
    reasons.map((r) => `  - ${r}`).join("\n") +
    "\n각 항목에 대해 증거(파일/커맨드/테스트)를 포함해 다시 작업하세요."
  );
}
