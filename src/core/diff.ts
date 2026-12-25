export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface DiffStat {
  additions: number;
  deletions: number;
  diff: string;
}

export function fromHunks(hunks: Hunk[]): DiffStat {
  let additions = 0;
  let deletions = 0;
  const out: string[] = [];
  for (const hunk of hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
      out.push(line);
    }
  }
  return { additions, deletions, diff: out.join("\n") };
}

export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function created(content: string): DiffStat {
  const lines = splitLines(content);
  return { additions: lines.length, deletions: 0, diff: lines.map((line) => `+${line}`).join("\n") };
}

/** Line diff of two snippets. Returns null when they are too large to compare cheaply. */
export function diffSnippets(before: string, after: string): DiffStat | null {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length * b.length > 1_000_000) return null;
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  let additions = 0;
  let deletions = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(` ${a[i++]}`);
      j++;
    } else if (i < a.length && (j >= b.length || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
      out.push(`-${a[i++]}`);
      deletions++;
    } else {
      out.push(`+${b[j++]}`);
      additions++;
    }
  }
  return { additions, deletions, diff: out.join("\n") };
}
