// Browser-only companion to segmenter.ts: maps the same paragraph/sentence
// boundaries onto real DOM elements, tagged with ref/hash data attributes, so
// hovering a sentence or a paragraph's margin can be detected and reported.
// Never used by the segmenter itself, and never needs to run in Node/tests.
//
// Mutates the rendered content: wraps each sentence in its own
// <span data-bookmod-sentence-ref/hash>, and tags each paragraph's own block
// element with data-bookmod-paragraph-ref/hash directly. Real elements are
// needed (rather than just Ranges computed over existing text) so a plain
// mousemove handler can find them via closest() — see +page.svelte. This used
// to matter for a second reason too: chapters render directly into our own
// document now, not into an epub.js iframe (see docs/architecture.md — JS
// event dispatch into that iframe never worked in this webview, regardless of
// GPU compositing settings, which is why epub.js's Rendition/iframe rendering
// was dropped in favor of injecting chapter content straight into this
// document). Keeping real hoverable elements was the right call independent
// of that, since the mod system will want addressable per-sentence nodes
// eventually anyway.

import { getTextRuns, hashText, splitSentenceSpans, type MinimalNode } from "./segmenter";

export const SENTENCE_REF_ATTR = "data-bookmod-sentence-ref";
export const SENTENCE_HASH_ATTR = "data-bookmod-sentence-hash";
export const PARAGRAPH_REF_ATTR = "data-bookmod-paragraph-ref";
export const PARAGRAPH_HASH_ATTR = "data-bookmod-paragraph-hash";

export interface LocatedSentence {
  ref: string;
  hash: string;
  element: Element;
}

export interface LocatedParagraph {
  ref: string;
  hash: string;
  element: Element;
  sentences: LocatedSentence[];
}

// One flat (TOC-level) chapter's starting point within a rendered spine
// file's DOM — several flat chapters can share one file (see flattenToc in
// chapterLoader.ts), each starting at its own anchor id except the first,
// which starts at the file's own beginning (anchorId undefined). Must be in
// ascending document order, matching the book's own playOrder.
export interface ChapterBoundary {
  chapterIndex: number;
  anchorId?: string;
}

const ELEMENT_NODE = 1;
const BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "li", "pre"]);

function collectBlockElements(node: Node, out: Element[]): void {
  for (let i = 0; i < node.childNodes.length; i++) {
    const child = node.childNodes[i];
    if (child.nodeType !== ELEMENT_NODE) continue;
    const el = child as Element;
    const tag = el.tagName.toLowerCase();
    if (BLOCK_TAGS.has(tag)) {
      out.push(el);
      continue;
    }
    collectBlockElements(el, out);
  }
}

/**
 * Build a Range spanning [start, end) of the concatenated run text for `block`,
 * by walking the same text runs segmenter.ts would (getTextRuns), accumulating
 * offsets until the target range is found. A <br> run has no backing text node
 * (`run.node === null`) and contributes exactly one character of offset with
 * nothing to point a Range at — since every span segmenter.ts actually
 * produces starts and ends inside real text (never exactly on a <br>'s own
 * single-character slot), every boundary here always resolves onto a real
 * text run's start or end.
 */
function buildRange(block: Element, start: number, end: number): Range | null {
  const runs = getTextRuns(block as unknown as MinimalNode);

  let startPoint: { node: Node; offset: number } | null = null;
  let endPoint: { node: Node; offset: number } | null = null;
  let offset = 0;

  for (const run of runs) {
    const runStart = offset;
    const runEnd = offset + run.text.length;

    if (run.node) {
      if (startPoint === null && start >= runStart && start < runEnd) {
        startPoint = { node: run.node as unknown as Node, offset: start - runStart };
      }
      if (end > runStart && end <= runEnd) {
        endPoint = { node: run.node as unknown as Node, offset: end - runStart };
      }
    }

    offset = runEnd;
  }

  if (!startPoint || !endPoint) return null;

  const range = block.ownerDocument.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  return range;
}

interface ResolvedBoundary {
  chapterIndex: number;
  anchorEl: Element | null;
}

function resolveBoundaries(root: Element, boundaries: ChapterBoundary[]): ResolvedBoundary[] {
  return boundaries.map((b) => ({
    chapterIndex: b.chapterIndex,
    anchorEl: b.anchorId ? root.querySelector(`#${CSS.escape(b.anchorId)}`) : null,
  }));
}

/**
 * Which flat chapter `block` actually falls under, given a spine file's
 * boundaries in ascending document order — the last boundary whose anchor
 * precedes (or contains) `block`. A boundary with no anchor (always the
 * first in the file, if present) applies unconditionally once reached, since
 * "starts at the file's own beginning" has no element to compare positions
 * against.
 */
function chapterIndexForBlock(block: Element, resolved: ResolvedBoundary[]): number {
  let current = resolved[0]?.chapterIndex ?? 0;
  for (const entry of resolved) {
    if (!entry.anchorEl) {
      current = entry.chapterIndex;
      continue;
    }
    const position = entry.anchorEl.compareDocumentPosition(block);
    // compareDocumentPosition's flags describe the *argument*'s (block's)
    // position relative to the object it's called on (anchorEl) — so
    // CONTAINED_BY here (not CONTAINS) is the one meaning "block is inside
    // anchorEl", for an anchor id placed on a container wrapping several
    // blocks rather than on a single heading element.
    const anchorPrecedesBlock =
      entry.anchorEl === block ||
      (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ||
      (position & Node.DOCUMENT_POSITION_CONTAINED_BY) !== 0;
    if (anchorPrecedesBlock) current = entry.chapterIndex;
  }
  return current;
}

/**
 * If this chapter's content was already wrapped by a previous call on this
 * same root element, read the existing tags back out instead of wrapping
 * again (wrapping twice would nest spans inside spans pointlessly).
 */
function readExisting(root: Element): LocatedParagraph[] {
  const located: LocatedParagraph[] = [];
  const blocks = root.querySelectorAll(`[${PARAGRAPH_REF_ATTR}]`);
  for (const block of blocks) {
    const ref = block.getAttribute(PARAGRAPH_REF_ATTR);
    const hash = block.getAttribute(PARAGRAPH_HASH_ATTR);
    if (!ref || !hash) continue;
    const sentenceEls = block.querySelectorAll(`[${SENTENCE_REF_ATTR}]`);
    const sentences: LocatedSentence[] = [];
    for (const el of sentenceEls) {
      const sRef = el.getAttribute(SENTENCE_REF_ATTR);
      const sHash = el.getAttribute(SENTENCE_HASH_ATTR);
      if (!sRef || !sHash) continue;
      sentences.push({ ref: sRef, hash: sHash, element: el });
    }
    located.push({ ref, hash, element: block, sentences });
  }
  return located;
}

// Takes the chapter's actual content container (not the whole document) —
// it's what gets replaced wholesale on every chapter change
// (contentEl.innerHTML = ... in +page.svelte). "Already wrapped" is
// detected by directly checking for a tagged element inside root, not by a
// marker attribute set on root itself: an attribute on root survives
// root.innerHTML = ... (that only replaces *children*, never root's own
// attributes), so a marker there stays set forever after the first chapter
// — every later chapter then took the "already wrapped" shortcut and read
// back nothing from its own fresh, not-yet-wrapped content. That was tried
// twice (once marking document.body, once marking root directly) and both
// have the identical flaw: the marked element's own attributes are never
// what gets replaced. Checking for real tagged content side-steps the whole
// class of bug — it's automatically false on fresh content and true once
// this function has actually run on it.
export function locateChapter(root: Element, boundaries: ChapterBoundary[]): LocatedParagraph[] {
  if (root.querySelector(`[${PARAGRAPH_REF_ATTR}]`)) {
    return readExisting(root);
  }

  const resolved = resolveBoundaries(root, boundaries);
  const blocks: Element[] = [];
  collectBlockElements(root, blocks);

  const located: LocatedParagraph[] = [];
  let pIndex = 0;
  // Paragraph numbering is per-chapter (see docs/modding.md), so it has to
  // reset back to 1 at the first block of each new flat chapter, not keep
  // counting up across a whole shared spine file.
  let activeChapterIndex: number | undefined;

  for (const block of blocks) {
    const runs = getTextRuns(block as unknown as MinimalNode);
    const raw = runs.map((r) => r.text).join("");
    const plainText = raw.replaceAll("\u0000", " ").replace(/\s+/g, " ").trim();
    if (!plainText.length) continue;

    const chapterIndex = chapterIndexForBlock(block, resolved);
    if (chapterIndex !== activeChapterIndex) {
      activeChapterIndex = chapterIndex;
      pIndex = 0;
    }
    pIndex += 1;
    const paragraphRef = `${chapterIndex}:${pIndex}`;
    const paragraphHash = hashText(plainText);
    block.setAttribute(PARAGRAPH_REF_ATTR, paragraphRef);
    block.setAttribute(PARAGRAPH_HASH_ATTR, paragraphHash);

    const sentences: LocatedSentence[] = [];
    const spans = splitSentenceSpans(raw);
    // Wrap in reverse order: each wrap splits/mutates text nodes within the
    // block, but DOM Ranges are "live" and spec'd to auto-adjust their
    // boundary points when a text node they point into gets split — so
    // earlier (not-yet-wrapped) ranges, built up front from the pristine DOM,
    // stay valid regardless of wrap order. Reverse order is just belt-and-
    // suspenders: it means any range not yet wrapped always ends before the
    // mutation point, never after it.
    const ranges = spans.map((span) => buildRange(block, span.start, span.end));
    for (let sIdx = spans.length - 1; sIdx >= 0; sIdx--) {
      const range = ranges[sIdx];
      const span = spans[sIdx];
      if (!range) continue;
      const sentenceRef = `${paragraphRef}:${sIdx + 1}`;
      const sentenceHash = hashText(span.text);
      const wrapper = block.ownerDocument.createElement("span");
      wrapper.setAttribute(SENTENCE_REF_ATTR, sentenceRef);
      wrapper.setAttribute(SENTENCE_HASH_ATTR, sentenceHash);
      try {
        range.surroundContents(wrapper);
      } catch {
        // Sentence boundary falls asymmetrically inside an inline element
        // (e.g. <em>) surroundContents can't wrap around — leave this
        // sentence unwrapped; it still gets paragraph-level hover via the
        // block's own tag, just not its own sentence-level target.
        continue;
      }
      sentences.unshift({ ref: sentenceRef, hash: sentenceHash, element: wrapper });
    }

    located.push({
      ref: paragraphRef,
      hash: paragraphHash,
      element: block,
      sentences,
    });
  }

  return located;
}
