/**
 * Split a unified diff into review chunks that each fit one bounded model call
 * (T-008). Files are never split: a reviewer that saw only part of a file must
 * not pass it, so a file larger than the chunk budget, or a diff above the
 * size cap, is "too large to review" and the gate stays closed.
 */

export interface ReviewLimits {
  /** Most files a diff may touch and still be reviewed. */
  maxFiles: number;
  /** Most added plus removed lines a diff may have and still be reviewed. */
  maxChangedLines: number;
  /** Most characters of diff in one model call. */
  chunkChars: number;
}

export const DEFAULT_REVIEW_LIMITS: ReviewLimits = { maxFiles: 50, maxChangedLines: 2_000, chunkChars: 60_000 };

export interface DiffFile {
  path: string;
  text: string;
  changedLines: number;
}

export interface DiffChunk {
  index: number;
  files: string[];
  text: string;
}

export type ChunkPlan =
  | { kind: "ok"; chunks: DiffChunk[]; files: number; changedLines: number }
  | { kind: "too_large"; reason: string; files: number; changedLines: number };

/** The file header: everything before the first hunk. `+++`/`---` lines after it are content, not headers. */
function headerOf(section: string): string {
  const hunk = /^@@/m.exec(section);
  return hunk ? section.slice(0, hunk.index) : section;
}

function pathOf(section: string): string {
  const header = headerOf(section);
  const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(header);
  if (plus && plus[1] !== "/dev/null") return plus[1].trim();
  const minus = /^--- (?:a\/)?(.+)$/m.exec(header);
  if (minus && minus[1] !== "/dev/null") return minus[1].trim();
  const git = /^diff --git a\/(\S+) b\/(\S+)/m.exec(header);
  return git ? git[2] : "(unknown)";
}

/**
 * Every added or removed line inside a hunk, including content that itself starts with `++` or `--`.
 * A section with no hunk header (not GitHub's format) counts every +/- line except `+++ `/`--- ` headers.
 */
function changedLinesOf(section: string): number {
  const hasHunks = /^@@/m.test(section);
  let n = 0;
  let inHunk = !hasHunks;
  for (const line of section.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (!hasHunks && (line.startsWith("+++ ") || line.startsWith("--- "))) continue;
    else if (inHunk && (line.startsWith("+") || line.startsWith("-"))) n++;
  }
  return n;
}

/** One entry per file section (`diff --git ...`); a diff without those headers is one section. */
export function splitDiffByFile(diff: string): DiffFile[] {
  const text = diff.replace(/\r\n/g, "\n");
  if (!text.trim()) return [];
  const starts: number[] = [];
  const re = /^diff --git /gm;
  for (let m = re.exec(text); m; m = re.exec(text)) starts.push(m.index);
  const sections = starts.length === 0 ? [text] : starts.map((start, i) => text.slice(start, starts[i + 1] ?? text.length));
  return sections.map((section) => ({ path: pathOf(section), text: section, changedLines: changedLinesOf(section) }));
}

export interface DiffLine {
  text: string;
  /** Set on hunk lines only: which side the line is on and its number there. */
  at?: { side: "added" | "removed" | "context"; line: number };
}

/** Every line of a diff (one or more file sections) with the line number it has in the new file, or the old one if removed. */
export function numberDiffLines(diff: string): DiffLine[] {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  return diff.split("\n").map((text): DiffLine => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
    } else if (text.startsWith("diff --git ")) inHunk = false;
    else if (inHunk && text.startsWith("+")) return { text, at: { side: "added", line: newLine++ } };
    else if (inHunk && text.startsWith("-")) return { text, at: { side: "removed", line: oldLine++ } };
    else if (inHunk && text.startsWith(" ")) {
      oldLine++;
      return { text, at: { side: "context", line: newLine++ } };
    }
    return { text };
  });
}

export function planChunks(diff: string, limits: ReviewLimits = DEFAULT_REVIEW_LIMITS): ChunkPlan {
  const files = splitDiffByFile(diff);
  const changedLines = files.reduce((sum, f) => sum + f.changedLines, 0);
  const size = { files: files.length, changedLines };
  if (files.length === 0) return { kind: "too_large", reason: "The diff is empty, so there is nothing a reviewer can vouch for.", ...size };
  if (files.length > limits.maxFiles) {
    return { kind: "too_large", reason: `The diff touches ${files.length} files; the review limit is ${limits.maxFiles}. Split the pull request or get a human review.`, ...size };
  }
  if (changedLines > limits.maxChangedLines) {
    return { kind: "too_large", reason: `The diff changes ${changedLines} lines; the review limit is ${limits.maxChangedLines}. Split the pull request or get a human review.`, ...size };
  }
  const huge = files.find((f) => f.text.length > limits.chunkChars);
  if (huge) {
    return { kind: "too_large", reason: `\`${huge.path}\` alone is larger than one review call can hold, and a partial review can't pass it. Split the change or get a human review.`, ...size };
  }

  const chunks: DiffChunk[] = [];
  let current: DiffFile[] = [];
  let length = 0;
  const flush = () => {
    if (current.length === 0) return;
    chunks.push({ index: chunks.length, files: current.map((f) => f.path), text: current.map((f) => f.text).join("") });
    current = [];
    length = 0;
  };
  for (const file of files) {
    if (length + file.text.length > limits.chunkChars) flush();
    current.push(file);
    length += file.text.length;
  }
  flush();
  return { kind: "ok", chunks, ...size };
}
