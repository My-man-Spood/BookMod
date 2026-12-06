// Chapter → paragraph → sentence segmentation for mod anchors (see docs/modding.md).
// Deliberately works against a minimal DOM surface (childNodes/nodeType/tagName/
// textContent) rather than querySelectorAll or other convenience APIs, so the same
// code runs identically against xmldom (used for testing/tooling) and the real
// browser DOM (used inside the Tauri webview) without any behavior difference
// between the two — a mod's refs must mean the same thing regardless of which parser
// produced the document.

export interface MinimalNode {
  nodeType: number;
  tagName?: string;
  textContent?: string | null;
  childNodes?: ArrayLike<MinimalNode>;
}

export interface SegmentedSentence {
  index: number;
  text: string;
  hash: string;
}

export interface SegmentedParagraph {
  index: number;
  text: string;
  hash: string;
  sentences: SegmentedSentence[];
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// Not a real character — used internally to mark a forced sentence split at a
// <br> (common in verse, where lines aren't separate <p> blocks). Stripped out
// before any sentence text is stored, so it never affects what's displayed,
// hashed, or written back — it only ever decides *where* to split.
const LINE_BREAK_SENTINEL = "\u0000";

const BLOCK_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "li",
  "pre",
]);

// A short, known exception list — not meant to be exhaustive. Anything missed just
// causes an over-split, which is a splitter-quality issue to refine later, not a
// correctness hazard (mod anchors are hash-verified against whatever the current
// splitter actually produces).
const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "vs",
  "etc",
  "e.g",
  "i.e",
  "u.s",
  "u.k",
  "mt",
  "ft",
  "co",
  "inc",
  "ltd",
  "no",
  "vol",
  "ch",
  "pp",
  "fig",
  "approx",
  "dept",
  "est",
]);

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Walk a document/element collecting block-level text nodes in document order,
 * skipping empty/decorative ones. Stops descending once it finds a block, so a <p>
 * nested inside a <blockquote> (say) is never counted twice.
 */
function collectBlocks(node: MinimalNode, out: MinimalNode[]): void {
  const children = node.childNodes;
  if (!children) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.nodeType !== ELEMENT_NODE) continue;
    const tag = (child.tagName ?? "").toLowerCase();
    if (BLOCK_TAGS.has(tag)) {
      out.push(child);
      continue;
    }
    collectBlocks(child, out);
  }
}

/**
 * One contiguous span of text contributed by a single leaf: either a real text
 * node (`node` set), or a <br> (`node` null, contributing exactly one
 * LINE_BREAK_SENTINEL character with nothing backing it in the DOM). Exported
 * so DOM-position mapping (src/lib/mod/locate.ts, browser-only — used to turn a
 * character-offset span back into a real DOM Range for highlighting) can walk
 * the exact same leaves, in the exact same order, that produced those offsets
 * in the first place — the two must never be able to drift out of sync.
 */
export interface TextRun {
  node: MinimalNode | null;
  text: string;
}

function collectTextRuns(node: MinimalNode, out: TextRun[]): void {
  const children = node.childNodes;
  if (!children) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.nodeType === TEXT_NODE) {
      out.push({ node: child, text: child.textContent ?? "" });
    } else if (child.nodeType === ELEMENT_NODE) {
      if ((child.tagName ?? "").toLowerCase() === "br") {
        out.push({ node: null, text: LINE_BREAK_SENTINEL });
      } else {
        collectTextRuns(child, out);
      }
    }
  }
}

export function getTextRuns(root: MinimalNode): TextRun[] {
  const runs: TextRun[] = [];
  collectTextRuns(root, runs);
  return runs;
}

/**
 * Like `.textContent`, but a <br> contributes a line-break sentinel instead of
 * nothing, so verse (lines inside one block, not separate <p>s) can still be
 * split at the line — see LINE_BREAK_SENTINEL and splitSentences.
 */
function extractTextWithBreaks(node: MinimalNode): string {
  return getTextRuns(node)
    .map((run) => run.text)
    .join("");
}

export function extractParagraphs(root: MinimalNode): string[] {
  const blocks: MinimalNode[] = [];
  collectBlocks(root, blocks);
  return blocks
    .map((el) => normalizeWhitespace(extractTextWithBreaks(el).replaceAll(LINE_BREAK_SENTINEL, " ")))
    .filter((text) => text.length > 0);
}

function precedingWord(text: string, index: number): string {
  let start = index;
  while (start > 0 && /[A-Za-z.]/.test(text[start - 1])) start--;
  return text.slice(start, index);
}

/**
 * Naive sentence splitter: breaks on `.`/`!`/`?` followed by whitespace or end of
 * string, skipping a short abbreviation list, single-letter initials ("J. K."),
 * decimal numbers, and ellipses. Not meant to be perfect — see docs/modding.md for
 * why this is an acceptable starting point rather than a problem to over-engineer.
 */
export interface SentenceSpan {
  start: number;
  end: number;
  text: string;
}

/**
 * Same splitter as splitSentences, but also returns each sentence's [start, end)
 * offset into the exact (raw, un-normalized) string passed in — needed to map a
 * sentence back onto real DOM text nodes (see src/lib/mod/locate.ts). Operates on
 * raw text deliberately, not normalizeWhitespace(paragraph): collapsing whitespace
 * up front would shift every offset away from the positions that actually exist in
 * the source DOM. normalizeWhitespace is instead applied only to each extracted
 * piece, for the text that gets displayed/hashed/stored.
 */
export function splitSentenceSpans(paragraph: string): SentenceSpan[] {
  const text = paragraph;
  if (!text) return [];

  const spans: SentenceSpan[] = [];
  let start = 0;

  const pushSpan = (rawStart: number, rawEnd: number) => {
    const piece = normalizeWhitespace(text.slice(rawStart, rawEnd));
    if (piece) spans.push({ start: rawStart, end: rawEnd, text: piece });
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (ch === LINE_BREAK_SENTINEL) {
      pushSpan(start, i);
      start = i + 1;
      continue;
    }

    if (ch !== "." && ch !== "!" && ch !== "?") continue;

    if (ch === ".") {
      const prev = text[i - 1];
      const next = text[i + 1];
      // Ellipsis ("...") is never a split point on its own.
      if (next === "." || prev === ".") continue;
      // Decimal number ("3.14").
      if (prev !== undefined && next !== undefined && /[0-9]/.test(prev) && /[0-9]/.test(next)) {
        continue;
      }
      const word = precedingWord(text, i).toLowerCase();
      if (/^[a-z]$/.test(word) || ABBREVIATIONS.has(word)) continue;
    }

    // Skip past any closing quotes/parens trailing the punctuation.
    let end = i + 1;
    while (end < text.length && "\"'”’)".includes(text[end])) end++;

    // Only a split point if whitespace follows, or the string ends here.
    if (end < text.length && !/\s/.test(text[end])) continue;

    // What follows (past that whitespace) has to actually look like a new
    // sentence starting (capital letter, an opening quote, or nothing) —
    // otherwise this was punctuation inside a clause the surrounding sentence
    // continues past, e.g. a quoted exclamation followed by a lowercase
    // dialogue tag ("Stop!" and ran.).
    let afterGapIndex = end;
    while (afterGapIndex < text.length && /\s/.test(text[afterGapIndex])) afterGapIndex++;
    const afterGap = afterGapIndex < text.length ? text[afterGapIndex] : undefined;
    if (afterGap !== undefined && !/[A-Z"'“‘(]/.test(afterGap)) continue;

    pushSpan(start, end);
    start = end;
  }

  pushSpan(start, text.length);

  return spans;
}

export function splitSentences(paragraph: string): string[] {
  return splitSentenceSpans(paragraph).map((span) => span.text);
}

/**
 * FNV-1a 32-bit hash, hex-encoded. Not cryptographic — this only ever needs to
 * detect "did this text change", not resist tampering.
 */
export function hashText(text: string): string {
  const normalized = normalizeWhitespace(text);
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function segmentChapter(root: MinimalNode): SegmentedParagraph[] {
  const blocks: MinimalNode[] = [];
  collectBlocks(root, blocks);

  return blocks
    .map((block) => extractTextWithBreaks(block))
    .filter((raw) => normalizeWhitespace(raw.replaceAll(LINE_BREAK_SENTINEL, " ")).length > 0)
    .map((raw, pIdx) => {
      const text = normalizeWhitespace(raw.replaceAll(LINE_BREAK_SENTINEL, " "));
      return {
        index: pIdx + 1,
        text,
        hash: hashText(text),
        // splitSentences normalizes internally and strips the sentinel itself,
        // so the raw (sentinel-preserving) text is passed through unmodified.
        sentences: splitSentences(raw).map((sentence, sIdx) => ({
          index: sIdx + 1,
          text: sentence,
          hash: hashText(sentence),
        })),
      };
    });
}
