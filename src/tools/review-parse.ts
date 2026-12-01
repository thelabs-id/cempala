// src/tools/review-parse.ts
//
// Reading a reviewer's reply: the findings and verdict the review tool asks
// for (review.ts). Kept apart from review.ts so check_task can parse a
// finished review without importing dispatch.

export type Severity = "P0" | "P1" | "P2";

export interface ReviewFinding {
  severity: Severity;
  file: string | null;
  line: number | null;
  title: string;
  detail: string;
}

export interface ParsedReview {
  verdict: "approved" | "not_approved";
  summary: string;
  findings: ReviewFinding[];
  /** False when the verdict is "approved" despite a P0 or P1 finding. */
  consistent: boolean;
}

/** The lines that open and close the reviewer's answer (see buildPrompt in review.ts). */
export const reviewBegin = (nonce: string) => `BEGIN-REVIEW-${nonce}`;
export const reviewEnd = (nonce: string) => `END-REVIEW-${nonce}`;

/**
 * The answer's marker value, from the prompt the reviewer was given: the
 * LAST one in it, since the answer-format section ends the prompt and comes
 * after everything taken from the repository.
 */
export function reviewNonce(prompt: string): string | null {
  // Only inside the generated footer: the section after the LAST
  // "## Answer format" heading. A marker-looking line elsewhere (an older
  // review's focus text quoting one, say) does not make it a marked review.
  const at = prompt.lastIndexOf("\n## Answer format\n");
  if (at < 0) return null;
  const all = [...prompt.slice(at).matchAll(/^BEGIN-REVIEW-([0-9a-f]{16})$/gm)];
  return all.length ? all[all.length - 1]![1]! : null;
}

/**
 * A finished review's verdict, read from the reviewer's reply against the
 * prompt it was given. A prompt with answer markers (every review this
 * build starts) is read by them alone; one without (an older review) by
 * the terminal JSON block.
 */
export function reviewFromResult(text: string | null, prompt: string | null = null): { review: ParsedReview | null; review_error?: string } {
  if (!text) return { review: null, review_error: "the reviewer returned no text" };
  const nonce = prompt ? reviewNonce(prompt) : null;
  const p = parseReview(text, nonce);
  return "error" in p ? { review: null, review_error: p.error } : { review: p.review };
}


/**
 * The answer between the marker lines, which must END the reply: the last
 * non-empty line is the end marker, and the nearest begin marker above it
 * opens the answer. A fence the reviewer wrapped it in is allowed.
 */
function markedJson(text: string, nonce: string): string | null {
  const lines = text.trimEnd().split(/\r?\n/);
  // A fence around the whole block (markers included) closes after the end
  // marker: skip closing fence lines, and blank lines between them.
  let last = lines.length - 1;
  while (last >= 0 && (/^\s*(```|~~~)\s*$/.test(lines[last]!) || lines[last]!.trim() === "")) last--;
  if (last < 0 || lines[last]!.trim() !== reviewEnd(nonce)) return null;
  let start = -1;
  for (let i = last - 1; i >= 0; i--) if (lines[i]!.trim() === reviewBegin(nonce)) { start = i; break; }
  if (start < 0) return null;
  const body = lines.slice(start + 1, last).filter((l) => !/^\s*(```|~~~)\w*\s*$/.test(l)).join("\n").trim();
  return body || null;
}

/**
 * The JSON that ENDS the reply — the prompt asks for exactly that — and
 * nothing earlier: a reviewer quoting a block from the change, or showing a
 * diff in a fence of its own, must not have that read as its verdict.
 * Either a fenced block whose closing fence is the reply's last line (its
 * opening fence is the nearest fence line above), or a bare object that the
 * reply's last lines form.
 */
function terminalJson(text: string): string | null {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length === 0) return null;
  // Fences tracked from the top, as Markdown reads them: a fence opens with
  // three or more backticks or tildes, and only a bare line of the SAME
  // character, at least as long, closes it. So a "```json" line inside a
  // quoted diff, or a ``` block inside a ~~~ quotation, is quoted content,
  // not the start of an answer.
  let open: { at: number; ch: string; len: number; lang: string } | null = null;
  let lastClosed: { from: number; to: number; lang: string } | null = null;
  lines.forEach((line, i) => {
    // Up to three SPACES of indent; four, or a tab, is an indented code
    // block in Markdown — quoted text, whatever fences it contains.
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return;
    const fence = m[1]!;
    const rest = m[2]!.trim();
    if (open === null) {
      open = { at: i, ch: fence[0]!, len: fence.length, lang: rest.toLowerCase() };
      return;
    }
    if (fence[0] === open.ch && fence.length >= open.len && rest === "") {
      lastClosed = { from: open.at, to: i, lang: open.lang };
      open = null;
    }
  });
  const last = lines.length - 1;
  if (open !== null) return null; // the reply ends inside a fence
  const closed = lastClosed as { from: number; to: number; lang: string } | null;
  if (closed && closed.to === last) {
    return closed.lang === "" || closed.lang === "json" ? lines.slice(closed.from + 1, last).join("\n") : null;
  }
  // A bare object: the shortest run of final lines that starts with "{" and
  // parses — all of them after the last fence, so none inside one.
  if (!lines[last]!.trimEnd().endsWith("}")) return null;
  const floor = closed ? closed.to + 1 : 0;
  // Not indented four or more: Markdown reads that as a code block, i.e. a
  // quotation, whose closing brace is indented too.
  if (/^(?: {4}|\t)/.test(lines[last]!)) return null;
  for (let i = last; i >= floor; i--) {
    if (!/^ {0,3}\{/.test(lines[i]!)) continue;
    const candidate = lines.slice(i).join("\n").trim();
    try { JSON.parse(candidate); return candidate; } catch { /* a longer run, then */ }
  }
  return null;
}

/**
 * The review in a reviewer's reply (see terminalJson), validated against
 * the shape the prompt asked for.
 */
export function parseReview(text: string, nonce: string | null = null): { review: ParsedReview } | { error: string } {
  const raw = nonce ? markedJson(text, nonce) : terminalJson(text);
  if (raw === null) {
    return { error: nonce ? `the reply does not end with the answer between ${reviewBegin(nonce)} and ${reviewEnd(nonce)}` : "the reply does not end with a JSON block" };
  }
  let v: unknown;
  try { v = JSON.parse(raw); } catch (e) { return { error: `the JSON block does not parse: ${(e as Error).message}` }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "the JSON block is not an object" };
  const o = v as Record<string, unknown>;
  const verdict = typeof o.verdict === "string" ? o.verdict.trim().toLowerCase().replace(/[\s-]+/g, "_") : null;
  if (verdict !== "approved" && verdict !== "not_approved") return { error: `verdict must be "approved" or "not_approved" (got ${JSON.stringify(o.verdict)})` };
  if (!Array.isArray(o.findings)) return { error: "findings must be an array" };
  const findings: ReviewFinding[] = [];
  for (const [i, f] of o.findings.entries()) {
    if (!f || typeof f !== "object") return { error: `finding ${i} is not an object` };
    const x = f as Record<string, unknown>;
    const sev = typeof x.severity === "string" ? x.severity.trim().toUpperCase() : "";
    if (sev !== "P0" && sev !== "P1" && sev !== "P2") return { error: `finding ${i} has severity ${JSON.stringify(x.severity)}; expected P0, P1 or P2` };
    const n = typeof x.line === "number" ? x.line : typeof x.line === "string" && /^\d+$/.test(x.line) ? Number(x.line) : NaN;
    const line = Number.isSafeInteger(n) && n > 0 ? n : null;
    findings.push({
      severity: sev,
      file: typeof x.file === "string" && x.file ? x.file : null,
      line,
      title: typeof x.title === "string" ? x.title : "",
      detail: typeof x.detail === "string" ? x.detail : "",
    });
  }
  const rank = { P0: 0, P1: 1, P2: 2 } as const;
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const blocking = findings.some((f) => f.severity !== "P2");
  return {
    review: {
      verdict, summary: typeof o.summary === "string" ? o.summary : "", findings,
      consistent: !(verdict === "approved" && blocking),
    },
  };
}
