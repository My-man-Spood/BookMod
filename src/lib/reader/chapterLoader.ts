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
