export interface UnifiedDiffOptions {
  fromLabel?: string;
  toLabel?: string;
  context?: number;
}

type EditKind = " " | "-" | "+";

interface Edit {
  kind: EditKind;
  line: string;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function editScript(a: string[], b: string[]): Edit[] {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  // LCS lengths; bodies are small enough for a dense table, and this stays dependency-free.
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      edits.push({ kind: " ", line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      edits.push({ kind: "-", line: a[i] });
      i += 1;
    } else {
      edits.push({ kind: "+", line: b[j] });
      j += 1;
    }
  }
  while (i < n) edits.push({ kind: "-", line: a[i++] });
  while (j < m) edits.push({ kind: "+", line: b[j++] });
  return edits;
}

function emitHunk(edits: Edit[], start: number, end: number): string[] {
  let oldBefore = 0;
  let newBefore = 0;
  for (let index = 0; index < start; index += 1) {
    if (edits[index].kind !== "+") oldBefore += 1;
    if (edits[index].kind !== "-") newBefore += 1;
  }
  let oldCount = 0;
  let newCount = 0;
  for (let index = start; index < end; index += 1) {
    if (edits[index].kind !== "+") oldCount += 1;
    if (edits[index].kind !== "-") newCount += 1;
  }
  const oldStart = oldCount === 0 ? oldBefore : oldBefore + 1;
  const newStart = newCount === 0 ? newBefore : newBefore + 1;
  const lines = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`];
  for (let index = start; index < end; index += 1) {
    lines.push(`${edits[index].kind}${edits[index].line}`);
  }
  return lines;
}

/** Line-based unified diff with 3 lines of context by default; hand-rolled, no dependency. */
export function unifiedDiff(before: string, after: string, options: UnifiedDiffOptions = {}): string {
  if (before === after) return "";
  const context = options.context ?? 3;
  const edits = editScript(splitLines(before), splitLines(after));
  const changed: number[] = [];
  for (let index = 0; index < edits.length; index += 1) {
    if (edits[index].kind !== " ") changed.push(index);
  }
  if (changed.length === 0) return "";
  const lines = [`--- ${options.fromLabel ?? "a"}`, `+++ ${options.toLabel ?? "b"}`];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(edits.length, changed[0] + context + 1);
  for (let i = 1; i < changed.length; i += 1) {
    const nextStart = Math.max(0, changed[i] - context);
    const nextEnd = Math.min(edits.length, changed[i] + context + 1);
    if (nextStart <= end) {
      end = Math.max(end, nextEnd);
    } else {
      lines.push(...emitHunk(edits, start, end));
      start = nextStart;
      end = nextEnd;
    }
  }
  lines.push(...emitHunk(edits, start, end));
  return lines.join("\n");
}
