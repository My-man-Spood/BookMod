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
const WRAPPED_MARKER = "data-bookmod-wrapped";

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
// (contentEl.innerHTML = ... in +page.svelte), so it's the right thing to
// both search for already-wrapped elements under and to mark as wrapped.
// Marking document.body instead (an earlier version of this did) is a real
// bug, not a style choice: body is the whole app, never replaced, so after
// the very first chapter the marker stays set forever — every later chapter
// then takes the "already wrapped" shortcut and reads back stale elements
// that belonged to a previous chapter and no longer exist, finding nothing,
// which is exactly how hover-to-highlight silently stopped working on any
// chapter after the first one visited in a session.
export function locateChapter(root: Element, chapterRef: string | number): LocatedParagraph[] {
  if (root.hasAttribute(WRAPPED_MARKER)) {
    return readExisting(root);
  }

  const blocks: Element[] = [];
  collectBlockElements(root, blocks);

  const located: LocatedParagraph[] = [];
  let pIndex = 0;

  for (const block of blocks) {
    const runs = getTextRuns(block as unknown as MinimalNode);
    const raw = runs.map((r) => r.text).join("");
    const plainText = raw.replaceAll("\u0000", " ").replace(/\s+/g, " ").trim();
    if (!plainText.length) continue;

    pIndex += 1;
    const paragraphRef = `${chapterRef}:${pIndex}`;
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

  root.setAttribute(WRAPPED_MARKER, "");
  return located;
}
