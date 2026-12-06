// Loads one chapter's content for direct injection into our own document —
// no iframe, no epub.js Rendition. See docs/architecture.md: JS event dispatch
// into an epub.js-managed iframe doesn't work at all in this Tauri/WebKitGTK
// setup (confirmed across mousemove, click, and keydown, independent of GPU
// compositing settings), which is a hard blocker for the in-place editing and
// custom interactivity the mod system needs. epub.js's Book/Spine/Section
// classes still do the parsing (zip, OPF manifest, spine order, asset URL
// resolution) — that part has nothing to do with the broken piece and is kept.
// Only the rendering/pagination layer (Rendition) is replaced.
//
// The book's own CSS is dropped deliberately, not by oversight: our own
// typography applies instead. Scripts are always stripped — without an iframe
// sandbox there's no isolation boundary, so letting a book's embedded script
// run in the app's own document would be a real risk, not just noise.

import type Book from "epubjs/types/book";
import type { NavItem } from "epubjs/types/navigation";

export interface LoadedChapter {
  index: number;
  href: string;
  bodyHtml: string;
}

// Tags the outermost wrapper of a standalone image (a cover/titlepage/full-
// page illustration with no other meaningful content alongside it) so the
// reader's CSS can target it directly with break-inside: avoid. Doing this at
// parse time, independent of any book-specific wrapper class name, matters
// because CSS break-inside: avoid set only on the <img>/<svg> itself doesn't
// reliably stop WebKitGTK from still fragmenting its *ancestor* div across a
// column boundary — getBoundingClientRect() on a fragmented element reports
// the union of all its fragments, which is how the cover's wrapper div was
// observed spanning almost the full two-page scrollWidth even though the
// image itself was never meant to split.
export const FIGURE_ATTR = "data-bookmod-figure";

function isOnlyMeaningfulChild(parent: Element, child: Element): boolean {
  for (const node of parent.childNodes) {
    if (node === child) continue;
    if (node.nodeType === Node.ELEMENT_NODE) return false;
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) return false;
  }
  return true;
}

function markStandaloneFigures(doc: Document): void {
  const body = doc.body;
  if (!body) return;
  for (const media of doc.querySelectorAll("img, svg")) {
    let wrapper: Element = media;
    while (
      wrapper.parentElement &&
      wrapper.parentElement !== body &&
      isOnlyMeaningfulChild(wrapper.parentElement, wrapper)
    ) {
      wrapper = wrapper.parentElement;
    }
    wrapper.setAttribute(FIGURE_ATTR, "");
  }
}

// The book's own CSS is otherwise dropped entirely (see file header), but
// break-before/break-after/break-inside (and the older page-break-* spelling)
// are a real exception worth honoring: they're how an EPUB author marks
// "this is genuinely a new page" — a title page ending, a chapter starting,
// a table of contents beginning — which plain height-based pagination has no
// other way to know. This pulls *only* those declarations out, translated
// onto the matching elements as inline styles (so they survive the innerHTML
// round-trip into the reader's own document), and nothing else about the
// book's styling is applied.
const BREAK_PROPS = [
  ["break-before", "page-break-before"],
  ["break-after", "page-break-after"],
  ["break-inside", "page-break-inside"],
] as const;

// Our pagination is CSS multicol, not CSS Paged Media — "always"/"page"/
// "left"/"right" all mean the same thing in that context (start a fresh
// column), and only "avoid" is distinct. Anything NOT in this whitelist
// (notably the CSS-wide keywords "inherit"/"initial"/"unset"/"revert") is
// treated as a no-op rather than guessed at — critical because a rule using
// the `all` shorthand (`all: inherit`, common in EPUB boilerplate CSS to
// reset inherited styling) expands to set break-before/break-after/
// break-inside on every matched element too, and getPropertyValue reports
// that as "inherit" — naively mapping any non-avoid/non-auto string to a
// forced break treated that as "start a new page here" on every element the
// `all` rule touched, which is how a handful of CSS reset rules turned into
// nearly every paragraph getting its own page.
const FORCED_BREAK_VALUES = new Set(["always", "page", "left", "right", "recto", "verso", "column"]);
function normalizeBreakValue(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  if (v === "avoid") return "avoid";
  if (FORCED_BREAK_VALUES.has(v)) return "column";
  return undefined;
}

async function collectCssText(parsed: Document): Promise<string> {
  const chunks: string[] = [];
  for (const styleEl of parsed.querySelectorAll("style")) {
    if (styleEl.textContent) chunks.push(styleEl.textContent);
  }
  for (const link of parsed.querySelectorAll('link[rel="stylesheet"]')) {
    const href = link.getAttribute("href");
    if (!href) continue;
    try {
      const res = await fetch(href);
      chunks.push(await res.text());
    } catch {
      // Stylesheet not fetchable (e.g. a relative href epub.js didn't
      // resolve to a usable URL) — just skip it, this is a best-effort
      // enhancement, not something a chapter should fail to load over.
    }
  }
  return chunks.join("\n");
}

// Whether `el` is the very first element in `parsedBody`'s content, in
// document order (ignoring text/comment nodes) — walks up checking for any
// preceding sibling at each level, since "first" has to account for being
// nested inside a wrapper div, not just being the first child directly.
function isFirstElementInBody(parsedBody: Element, el: Element): boolean {
  let node: Element | null = el;
  while (node && node !== parsedBody) {
    if (node.previousElementSibling) return false;
    node = node.parentElement;
  }
  return true;
}

function applyBreakHints(parsedBody: Element, cssText: string): void {
  if (!cssText.trim()) return;
  const styleEl = document.createElement("style");
  // media="not all" + disabled guarantee this is parsed but never actually
  // rendered/applied in the app's own document — it only exists so we can
  // read its rules back out via the real CSS parser (CSSOM), which handles
  // arbitrary selector syntax far more reliably than hand-rolled parsing.
  styleEl.media = "not all";
  styleEl.textContent = cssText;
  document.head.appendChild(styleEl);
  try {
    const rules = styleEl.sheet?.cssRules;
    if (!rules) return;
    for (const rule of rules) {
      if (!(rule instanceof CSSStyleRule)) continue;
      const hints: Record<string, string> = {};
      for (const [modern, legacy] of BREAK_PROPS) {
        const value = rule.style.getPropertyValue(modern) || rule.style.getPropertyValue(legacy);
        const normalized = value ? normalizeBreakValue(value) : undefined;
        if (normalized) hints[modern] = normalized;
      }
      if (Object.keys(hints).length === 0) continue;
      let matches: NodeListOf<Element>;
      try {
        matches = parsedBody.querySelectorAll(rule.selectorText);
      } catch {
        continue; // selector epub.js's reserialization made unparseable here
      }
      for (const el of matches) {
        const htmlEl = el as HTMLElement;
        // A chapter heading having break-before: always in the book's own
        // CSS is extremely common (the standard way an EPUB marks "start
        // this chapter on a fresh page") and completely correct in a
        // continuous-flow reader. But here, each chapter already renders
        // into its own fresh, empty container (see loadChapter/+page.svelte)
        // — there's nothing before this element for *this* break to be
        // separating it from, so honoring it just inserts one genuinely
        // empty page before the chapter's real content ever appears.
        const skipBreakBefore = isFirstElementInBody(parsedBody, el);
        for (const [prop, value] of Object.entries(hints)) {
          if (prop === "break-before" && skipBreakBefore) continue;
          htmlEl.style.setProperty(prop, value);
          if (prop !== "break-inside") {
            htmlEl.style.setProperty(`-webkit-column-${prop}`, value === "avoid" ? "avoid" : "always");
          } else {
            htmlEl.style.setProperty("-webkit-column-break-inside", value);
          }
        }
      }
    }
  } finally {
    styleEl.remove();
  }
}

export async function loadChapter(book: Book, index: number): Promise<LoadedChapter> {
  const section = book.spine.get(index);
  if (!section) {
    throw new Error(`No chapter at spine index ${index}`);
  }

  // section.render() returns a fully-resolved XHTML string: epub.js's own
  // internal hooks (replaceBase, substituteResources, ...) have already fixed
  // up relative asset URLs and image sources. By this point named entities
  // (&nbsp; etc.) are already resolved to real characters too, since this is
  // re-serialized output from an already-parsed document, not the raw file —
  // parsing it again here as text/html is just the lenient, DTD-independent
  // way to pull the body back out.
  const xhtml: string = await section.render(book.load.bind(book));
  const parsed = new DOMParser().parseFromString(xhtml, "text/html");
  parsed.querySelectorAll("script").forEach((el) => el.remove());
  // Inline event-handler attributes (onclick, onload, ...) would otherwise
  // still fire once inserted into a live document — innerHTML only blocks
  // <script> execution, not these.
  for (const el of parsed.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      if (attr.name.startsWith("on")) el.removeAttribute(attr.name);
    }
  }
  // An <svg> root's own width/height XML attributes (common in
  // ebookmaker/Gutenberg-style cover wrappers:
  // <svg width="100%" height="100%"><image .../></svg>) are needed, per spec,
  // to lose to any CSS width/height/max-height we set on .svg in the reader —
  // but WebKitGTK here doesn't reliably honor that override. Stripping them
  // at the source removes the ambiguity entirely: with no competing
  // attribute, our CSS is the only thing left controlling the box, so a tall
  // cover image actually gets capped to one page's height instead of
  // overflowing into a second, near-empty page.
  for (const svg of parsed.querySelectorAll("svg")) {
    svg.removeAttribute("width");
    svg.removeAttribute("height");
  }
  markStandaloneFigures(parsed);
  if (parsed.body) {
    const cssText = await collectCssText(parsed);
    applyBreakHints(parsed.body, cssText);
  }

  return {
    index,
    href: section.href,
    bodyHtml: parsed.body?.innerHTML ?? "",
  };
}

// A navigable unit at the book's own table-of-contents granularity, not the
// spine's — some EPUBs (Gutenberg's especially) pack several chapters into
// one spine XHTML file, with the TOC pointing at anchor ids *inside* it
// rather than giving each chapter its own file (confirmed on Moby-Dick: 28
// spine files, 135 TOC entries). Treating a spine item as "one chapter"
// everywhere, as this reader originally did, undercounts chapters for any
// book structured this way. href keeps the original "file.html#anchor"
// form from the TOC; spineIndex/anchorId are split out of it for direct use.
export interface FlatChapter {
  label: string;
  href: string;
  spineIndex: number;
  anchorId?: string;
}

// Flattens navigation.toc's nested tree into one ordered list, in the same
// depth-first order as the book's own playOrder (confirmed on Moby-Dick's
// toc.ncx: a parent entry like "ETYMOLOGY." and its own nested sub-entry are
// each a distinct navPoint with their own anchor, not just a label/sub-label
// pair — so both need their own place in the list, in that same order).
// Entries whose href doesn't resolve to a real spine item are dropped rather
// than left dangling, since nothing downstream (page lookup, length
// measurement) has anywhere to point them at.
export function flattenToc(items: NavItem[], book: Book): FlatChapter[] {
  const flat: FlatChapter[] = [];
  const walk = (list: NavItem[]) => {
    for (const item of list) {
      const section = book.spine.get(item.href);
      if (section) {
        const hashIndex = item.href.indexOf("#");
        const anchorId = hashIndex >= 0 ? item.href.slice(hashIndex + 1) : undefined;
        flat.push({ label: item.label, href: item.href, spineIndex: section.index, anchorId });
      }
      if (item.subitems && item.subitems.length > 0) walk(item.subitems);
    }
  };
  walk(items);
  return flat;
}

// Cheap, text-length-only measurement of every chapter in the book — used to
// weight the progress bar's per-chapter segment widths by how much a chapter
// actually contains, rather than giving every chapter equal width regardless
// of a 2-page chapter sitting next to a 40-page one. Operates on flat
// chapters (TOC granularity), not spine items: several chapters can share
// one spine file, so each entry's length is the text between its own anchor
// and the next entry's (or the rest of the file, for the last entry in it) —
// a Range spanning that gap, read back as plain text, measures exactly that
// without needing to walk text nodes by hand. Spine files are still only
// rendered once each (grouping by spineIndex) regardless of how many
// chapters share one.
export async function getChapterLengths(book: Book, chapters: FlatChapter[]): Promise<number[]> {
  const bySpine = new Map<number, number[]>();
  chapters.forEach((chapter, i) => {
    const indices = bySpine.get(chapter.spineIndex) ?? [];
    indices.push(i);
    bySpine.set(chapter.spineIndex, indices);
  });

  const lengths = new Array<number>(chapters.length).fill(0);

  // Each spine file measured independently, errors and all: Promise.all
  // would let one file's render() throw (a cover/title page's markup is
  // often the oddest in the whole book — bare <svg>, no real body text)
  // sink every other file's already-successful measurements along with it.
  await Promise.all(
    Array.from(bySpine.entries()).map(async ([spineIndex, chapterIndices]) => {
      try {
        const section = book.spine.get(spineIndex);
        if (!section) return;
        const xhtml: string = await section.render(book.load.bind(book));
        const parsed = new DOMParser().parseFromString(xhtml, "text/html");
        const body = parsed.body;
        if (!body) return;

        // chapterIndices is in ascending flat-chapter order (built by
        // iterating `chapters` in order above), which is also document
        // order — a book's own TOC playOrder has to agree with where its
        // anchors actually sit, or the TOC wouldn't make sense.
        for (let i = 0; i < chapterIndices.length; i++) {
          const chapterIdx = chapterIndices[i];
          const anchorId = chapters[chapterIdx].anchorId;
          const startEl = anchorId ? body.querySelector(`#${CSS.escape(anchorId)}`) : null;

          const range = parsed.createRange();
          if (startEl) {
            range.setStartBefore(startEl);
          } else {
            range.setStart(body, 0);
          }

          const nextAnchorId = chapters[chapterIndices[i + 1]]?.anchorId;
          const endEl = nextAnchorId ? body.querySelector(`#${CSS.escape(nextAnchorId)}`) : null;
          if (endEl) {
            range.setEndBefore(endEl);
          } else {
            range.setEnd(body, body.childNodes.length);
          }

          lengths[chapterIdx] = range.toString().length;
        }
      } catch {
        // Leave this spine file's chapters at their 0 default.
      }
    }),
  );

  return lengths;
}
