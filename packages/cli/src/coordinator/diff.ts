/**
 * Minimal unified-diff generator (#137).
 *
 * Rule authoring previews must show the REAL change to `.perfgym.yaml` (and to
 * the pack catalog), not a hand-written "here is the tail of the file" snippet.
 * This is a small line-based LCS diff with standard `---`/`+++`/`@@` hunks and
 * configurable context. No new dependency.
 */

export interface UnifiedDiffOptions {
  /** Lines of context around each change (default 3, like git). */
  context?: number;
  fromLabel?: string;
  toLabel?: string;
}

interface DiffOp {
  type: "equal" | "delete" | "insert";
  line: string;
}

function splitLines(text: string): string[] {
  // Normalise line endings: a CRLF config must not diff every single line.
  return text.replace(/\r\n/g, "\n").split("\n");
}

function diffLines(a: readonly string[], b: readonly string[]): DiffOp[] {
  // LCS table. Config/catalog files are small; guard absurd inputs instead of
  // allocating an unbounded matrix.
  const MAX_CELLS = 4_000_000;
  if (a.length * b.length > MAX_CELLS) {
    return [
      ...a.map((line): DiffOp => ({ type: "delete", line })),
      ...b.map((line): DiffOp => ({ type: "insert", line })),
    ];
  }

  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp = new Uint32Array(rows * cols);
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      dp[i * cols + j] =
        a[i - 1] === b[j - 1]
          ? dp[(i - 1) * cols + (j - 1)]! + 1
          : Math.max(dp[(i - 1) * cols + j]!, dp[i * cols + (j - 1)]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      ops.push({ type: "equal", line: a[i - 1]! });
      i -= 1;
      j -= 1;
    } else if (dp[(i - 1) * cols + j]! >= dp[i * cols + (j - 1)]!) {
      ops.push({ type: "delete", line: a[i - 1]! });
      i -= 1;
    } else {
      ops.push({ type: "insert", line: b[j - 1]! });
      j -= 1;
    }
  }
  while (i > 0) {
    ops.push({ type: "delete", line: a[i - 1]! });
    i -= 1;
  }
  while (j > 0) {
    ops.push({ type: "insert", line: b[j - 1]! });
    j -= 1;
  }
  return ops.reverse();
}

function buildHunks(ops: readonly DiffOp[], context: number): DiffOp[][] {
  const changeIndices: number[] = [];
  ops.forEach((op, index) => {
    if (op.type !== "equal") changeIndices.push(index);
  });
  if (changeIndices.length === 0) return [];

  const hunks: DiffOp[][] = [];
  let first = changeIndices[0]!;
  let last = first;
  const flush = (): void => {
    const start = Math.max(0, first - context);
    const end = Math.min(ops.length, last + context + 1);
    hunks.push(ops.slice(start, end));
  };

  for (const index of changeIndices.slice(1)) {
    if (index - last - 1 <= context * 2) {
      last = index;
      continue;
    }
    flush();
    first = index;
    last = index;
  }
  flush();
  return hunks;
}

function hunkHeader(
  ops: readonly DiffOp[],
  hunk: readonly DiffOp[],
): string {
  // Position of the hunk's first op in the old and new files (1-based).
  const offset = ops.indexOf(hunk[0]!);
  const before = ops.slice(0, offset);
  const oldStart = before.filter((op) => op.type !== "insert").length + 1;
  const newStart = before.filter((op) => op.type !== "delete").length + 1;
  const oldCount = hunk.filter((op) => op.type !== "insert").length;
  const newCount = hunk.filter((op) => op.type !== "delete").length;
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

/**
 * Render a unified diff between two texts. Returns "" when they are equal.
 */
export function generateUnifiedDiff(
  oldText: string,
  newText: string,
  options: UnifiedDiffOptions = {},
): string {
  // Normalise line endings FIRST: a CRLF config must not diff every line.
  const normalizedOld = oldText.replace(/\r\n/g, "\n");
  const normalizedNew = newText.replace(/\r\n/g, "\n");
  if (normalizedOld === normalizedNew) return "";
  const context = options.context ?? 3;
  const fromLabel = options.fromLabel ?? "a";
  const toLabel = options.toLabel ?? "b";
  const ops = diffLines(splitLines(normalizedOld), splitLines(normalizedNew));

  const lines: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const hunk of buildHunks(ops, context)) {
    lines.push(hunkHeader(ops, hunk));
    for (const op of hunk) {
      const prefix = op.type === "equal" ? " " : op.type === "delete" ? "-" : "+";
      lines.push(`${prefix}${op.line}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
