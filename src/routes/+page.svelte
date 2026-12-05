<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { fly } from "svelte/transition";
  import { cubicOut } from "svelte/easing";
  import { open, confirm } from "@tauri-apps/plugin-dialog";
  import { readFile } from "@tauri-apps/plugin-fs";
  import ePub from "epubjs";
  import type Book from "epubjs/types/book";
  import type { NavItem } from "epubjs/types/navigation";
  import { loadChapter } from "$lib/reader/chapterLoader";
  import {
    locateChapter,
    SENTENCE_REF_ATTR,
    SENTENCE_HASH_ATTR,
    PARAGRAPH_REF_ATTR,
    PARAGRAPH_HASH_ATTR,
  } from "$lib/mod/locate";
  import {
    listBooks,
    addBook,
    updateBook,
    removeBook,
    blobUrlToDataUrl,
    type BookEntry,
  } from "$lib/library";
  import TocList from "$lib/TocList.svelte";
  import {
    loadSettings,
    saveSettings,
    THEME_COLORS,
    DEFAULT_SETTINGS,
    type ReaderSettings,
    type ThemeName,
  } from "$lib/settings";

  // Pagination via CSS multi-column layout, same technique epub.js itself
  // uses (now applied directly to our own container instead of an iframe):
  // column-width is set to the container's own content-box width, so each
  // column is exactly one screenful, and "turning a page" is a CSS
  // translateX jumping by one container-width (see goToPageInChapter for why
  // it's a transform and not scrollLeft). column-gap is set to double the margin
  // so the visual gap between pages matches the margin at the outer edges —
  // the margin's two contributions (container's own padding, half of the
  // gap on each side) always sum to exactly one container-width per page
  // regardless of the margin's value, which is what keeps page-to-page
  // stepping distance simply equal to contentEl.clientWidth.
  // Must stay comfortably bigger than .edge-nav's own width (72px, below) —
  // the edge-nav buttons sit at the outer edge and physically intercept
  // mousemove before it ever reaches .viewer's own handler, so if the margin
  // were no wider than the buttons, there'd be no uncovered strip left for
  // paragraph-side hover to ever detect.
  const PAGE_MARGIN_PX = 120;

  let contentEl: HTMLDivElement;
  // The fixed, never-transformed clipping frame around contentEl — distinct
  // from it because contentEl itself gets translateX'd to turn pages (see
  // goToPageInChapter), which also shifts what contentEl.getBoundingClientRect()
  // reports; anything that needs "where is the visible viewport, on screen,
  // right now" (hover geometry, page-boundary filtering) must measure against
  // this element instead, not contentEl.
  let viewerFrameEl: HTMLDivElement;
  let book: Book | undefined;

  let view = $state<"library" | "reader">("library");
  let books = $state<BookEntry[]>([]);
  let currentBook = $state<BookEntry | undefined>(undefined);

  let title = $state("");
  let author = $state("");
  let error = $state("");
  let loading = $state(false);
  let toc = $state<NavItem[]>([]);
  let showToc = $state(false);
  let settings = $state<ReaderSettings>(DEFAULT_SETTINGS);
  let showSettings = $state(false);
  let missingBook = $state<BookEntry | undefined>(undefined);
  let currentChapterIndex = $state(0);
  let totalChapters = $state(0);
  let currentPageInChapter = $state(0);
  let totalPagesInChapter = $state(1);
  let progress = $derived(
    totalChapters > 0
      ? {
          chapter: currentChapterIndex + 1,
          totalChapters,
          page: currentPageInChapter + 1,
          totalPages: totalPagesInChapter,
        }
      : undefined,
  );
  let debugMode = $state(false);
  let hoverInfo = $state<{ kind: "sentence" | "paragraph"; ref: string; hash: string } | undefined>(
    undefined,
  );
  // A single connected SVG outline path (viewport coordinates) rather than
  // toggling a CSS class directly on the hovered sentence/paragraph element
  // — mutating style on an element that's a multicol participant made
  // WebKitGTK visibly re-layout the whole paginated column on every
  // mousemove, even though background-color/border-radius are paint-only
  // properties. An overlay never touches the paginated content at all, so
  // there's nothing for that container to re-layout over.
  let hoverPathD = $state("");
  let hoverKind = $state<"sentence" | "paragraph" | undefined>(undefined);
  let debugDiag = $state("");

  interface Rect {
    top: number;
    left: number;
    width: number;
    height: number;
  }

  // getClientRects() gives each line's content box, which is usually
  // shorter than the line's actual line-height (the "leading" space is
  // typically split above/below the glyphs) — stacking those as-is leaves a
  // visible gap between consecutive highlighted lines. Expanding each rect
  // to the full resolved line-height, centered on the same midpoint, makes
  // adjacent lines' rects touch exactly (line boxes are spaced exactly one
  // line-height apart by definition), closing the gap.
  function resolvedLineHeight(el: Element): number {
    const style = getComputedStyle(el);
    const lh = parseFloat(style.lineHeight);
    if (style.lineHeight !== "normal" && !isNaN(lh)) return lh;
    return (parseFloat(style.fontSize) || 16) * 1.2;
  }

  // A little horizontal breathing room so the outline's own border doesn't
  // sit directly on top of (and visually clip) the first/last glyph of a
  // line.
  const HOVER_H_PAD = 2;

  function lineRects(el: Element): Rect[] {
    if (!contentEl || !viewerFrameEl) return [];
    // CSS multicol lays subsequent pages out immediately to the right of the
    // current one, just clipped by .viewer-frame's own overflow:hidden — so a
    // sentence or paragraph that wraps across a page boundary gets a second
    // getClientRects() fragment sitting entirely outside the page actually
    // on screen. Left in, the staircase/outline logic below tried to
    // connect that invisible off-page fragment to the visible one, drawing
    // one huge shape stretching across both pages. Dropping any fragment
    // whose center falls outside the frame's own visible bounds keeps only
    // what's actually on the current page. Bounds come from viewerFrameEl,
    // not contentEl — contentEl itself is the thing that gets translateX'd
    // to turn pages, so its own bounding rect moves with it, while the
    // frame stays put representing the actual visible viewport.
    const bounds = viewerFrameEl.getBoundingClientRect();
    const lineHeight = resolvedLineHeight(el);
    const rects: Rect[] = [];
    // A Range over the element's own content, not el.getClientRects()
    // itself: sentence wrappers are display: inline-block (needed so
    // break-inside: avoid actually applies — see the CSS rule — but an
    // inline-block element is an atomic box from the outside, so
    // Element.getClientRects() on it collapses to a single bounding rect
    // even when its own text wraps across several lines internally. A Range
    // reflects the underlying text layout directly, independent of what
    // element it's wrapped in, so it still yields one rect per actual line.
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    for (const r of range.getClientRects()) {
      const centerX = r.left + r.width / 2;
      const centerY = r.top + r.height / 2;
      if (centerX < bounds.left || centerX > bounds.right || centerY < bounds.top || centerY > bounds.bottom) {
        continue;
      }
      // Only expand short fragments (a sentence's own per-line inline
      // boxes, which are usually shorter than the full line-height since
      // "leading" is split above/below the glyphs) up to a full
      // line-height, to close the gap between stacked lines. A paragraph's
      // own block-level rect, by contrast, already spans its full multi-
      // line height — shrinking that down to one line-height around its
      // center would wrongly clip a whole-paragraph highlight to a single
      // line in the middle.
      const height = Math.max(r.height, lineHeight);
      const top = r.height < lineHeight ? centerY - lineHeight / 2 : r.top;
      rects.push({ left: r.left - HOVER_H_PAD, width: r.width + HOVER_H_PAD * 2, top, height });
    }
    return rects;
  }

  // Traces a "staircase" polygon around a stack of rects (right edge going
  // down, left edge going back up) — the outline of their union, assuming
  // they're already sorted top-to-bottom and each one spans its own line.
  function staircasePoints(rects: Rect[]): { x: number; y: number }[] {
    const sorted = [...rects].sort((a, b) => a.top - b.top);
    const points: { x: number; y: number }[] = [];
    for (const r of sorted) {
      points.push({ x: r.left + r.width, y: r.top });
      points.push({ x: r.left + r.width, y: r.top + r.height });
    }
    for (let i = sorted.length - 1; i >= 0; i--) {
      const r = sorted[i];
      points.push({ x: r.left, y: r.top + r.height });
      points.push({ x: r.left, y: r.top });
    }
    return points;
  }

  // Replaces every sharp corner of a closed polygon with a quadratic-curve
  // fillet: move in by `radius` (clamped to half the shorter adjacent edge,
  // so short "staircase step" edges don't produce overlapping roundings)
  // along each adjacent edge, and bridge the two inset points with a
  // quadratic curve using the original sharp corner as the control point —
  // the standard technique for rounding an arbitrary polygon's corners.
  function roundedPolygonPath(rawPoints: { x: number; y: number }[], radius: number): string {
    const points = rawPoints.filter((p, i) => {
      const prev = rawPoints[(i - 1 + rawPoints.length) % rawPoints.length];
      return Math.abs(p.x - prev.x) > 0.5 || Math.abs(p.y - prev.y) > 0.5;
    });
    const n = points.length;
    if (n < 3) return "";

    let d = "";
    for (let i = 0; i < n; i++) {
      const prev = points[(i - 1 + n) % n];
      const curr = points[i];
      const next = points[(i + 1) % n];

      const toPrev = { x: prev.x - curr.x, y: prev.y - curr.y };
      const toNext = { x: next.x - curr.x, y: next.y - curr.y };
      const distPrev = Math.hypot(toPrev.x, toPrev.y);
      const distNext = Math.hypot(toNext.x, toNext.y);
      const r = Math.min(radius, distPrev / 2, distNext / 2);

      const enter = { x: curr.x + (toPrev.x / distPrev) * r, y: curr.y + (toPrev.y / distPrev) * r };
      const exit = { x: curr.x + (toNext.x / distNext) * r, y: curr.y + (toNext.y / distNext) * r };

      d += (i === 0 ? `M ${enter.x} ${enter.y} ` : `L ${enter.x} ${enter.y} `) + `Q ${curr.x} ${curr.y} ${exit.x} ${exit.y} `;
    }
    return d + "Z";
  }

  function handleResize() {
    if (view !== "reader" || !contentEl) return;
    // Reflow shifts page boundaries, so there's no exact position to
    // preserve — re-clamping the current page index into the new total is
    // the simplest reasonable behavior rather than trying to track exact
    // scroll-fraction across a font-size-dependent relayout.
    const total = paginateChapter();
    goToPageInChapter(Math.min(currentPageInChapter, total - 1));
  }

  onMount(async () => {
    books = await listBooks();
    settings = await loadSettings();
    window.addEventListener("keydown", handleKeydown);
    window.addEventListener("resize", handleResize);
  });

  function applyTheme() {
    if (!contentEl) return;
    const colors = THEME_COLORS[settings.theme];
    contentEl.style.setProperty("--chapter-bg", colors.background);
    contentEl.style.setProperty("--chapter-color", colors.color);
    contentEl.style.setProperty("--chapter-link", colors.link);
    contentEl.style.setProperty("--chapter-font-size", `${settings.fontSize}%`);
  }

  function setTheme(theme: ThemeName) {
    settings = { ...settings, theme };
    void saveSettings(settings);
    applyTheme();
  }

  function setFontSize(delta: number) {
    const fontSize = Math.min(200, Math.max(70, settings.fontSize + delta));
    settings = { ...settings, fontSize };
    void saveSettings(settings);
    applyTheme();
    // Font size changes how much text fits per page, so page boundaries
    // shift — same re-clamping approach as a window resize.
    requestAnimationFrame(() => {
      const total = paginateChapter();
      goToPageInChapter(Math.min(currentPageInChapter, total - 1));
    });
  }

  // Dev debug overlay: validates the segmenter against real rendered content by
  // highlighting whatever sentence/paragraph the cursor is over and showing its
  // ref+hash in the status bar. locateChapter (src/lib/mod/locate.ts) wraps each
  // sentence in its own <span data-bookmod-sentence-ref/hash> and tags each
  // paragraph's own block element with data-bookmod-paragraph-ref/hash — those
  // are real elements in our own document now (not inside an epub.js iframe,
  // see docs/architecture.md), so a plain mousemove listener and CSS classes are
  // all this needs. No polling, no Range/rect math: that was all working around
  // JS event dispatch not reaching iframe content, which no longer applies now
  // that chapters render directly into this document.
  const HOVER_CORNER_RADIUS = 6;

  function setHover(kind: "sentence" | "paragraph", el: Element) {
    const refAttr = kind === "sentence" ? SENTENCE_REF_ATTR : PARAGRAPH_REF_ATTR;
    const hashAttr = kind === "sentence" ? SENTENCE_HASH_ATTR : PARAGRAPH_HASH_ATTR;
    hoverInfo = { kind, ref: el.getAttribute(refAttr)!, hash: el.getAttribute(hashAttr)! };
    hoverKind = kind;
    hoverPathD = roundedPolygonPath(staircasePoints(lineRects(el)), HOVER_CORNER_RADIUS);
  }

  function clearHover() {
    hoverInfo = undefined;
    hoverKind = undefined;
    hoverPathD = "";
  }

  // Line-height gaps between wrapped lines of the same paragraph aren't
  // inside any sentence <span>'s own box (that's just how inline boxes
  // work), even though they're still within the paragraph's own box — so
  // target.closest() alone would gap the highlight out between every line.
  // Snapping to the paragraph's nearest sentence by vertical distance here
  // closes that gap, while a genuine paragraph-to-paragraph gap (which lives
  // in margin space, outside either paragraph's own box) still correctly
  // finds no containing paragraph at all and falls through to clearing the
  // hover — exactly the distinction asked for.
  // Distance from a point to the nearest edge/corner of a rect (0 if the
  // point is already inside it).
  function pointToRectDistance(x: number, y: number, rect: DOMRect): number {
    const dx = Math.max(rect.left - x, 0, x - (rect.left + rect.width));
    const dy = Math.max(rect.top - y, 0, y - (rect.top + rect.height));
    return Math.hypot(dx, dy);
  }

  function nearestSentenceInParagraph(paraEl: Element, clientX: number, clientY: number): Element | null {
    let best: Element | null = null;
    let bestDist = Infinity;
    for (const sentenceEl of paraEl.querySelectorAll(`[${SENTENCE_REF_ATTR}]`)) {
      // Range, not sentenceEl.getClientRects() directly — sentence wrappers
      // are display: inline-block (see the CSS rule), an atomic box from
      // the outside, so the element's own rects collapse to one big
      // bounding box instead of one per actual line.
      const range = sentenceEl.ownerDocument.createRange();
      range.selectNodeContents(sentenceEl);
      for (const rect of range.getClientRects()) {
        // Vertical-only distance picked whichever sentence's line happened
        // to be closest in Y alone, ignoring X — so hovering near the right
        // end of one line, between it and the next, could snap to a
        // different sentence that starts at the far left of the next line
        // just because that line was a hair closer vertically, even though
        // it was much farther away horizontally. Full 2D point-to-rect
        // distance accounts for both.
        const dist = pointToRectDistance(clientX, clientY, rect);
        if (dist < bestDist) {
          bestDist = dist;
          best = sentenceEl;
        }
      }
    }
    return best;
  }

  // Raw mousemove fires far more often than the display can even paint —
  // every pixel of movement, independent of frame rate. Each call below
  // does several getClientRects()/getBoundingClientRect() reads, and each of
  // those forces a synchronous layout if one is pending; running that at raw
  // mousemove frequency (instead of coalesced to "once per frame, with the
  // latest event") is expensive enough on its own to show up as visible
  // jank/stutter, independent of whether anything was actually being
  // mutated — which is why switching to a non-mutating overlay didn't help.
  let pendingMouseEvent: MouseEvent | null = null;
  let mouseMoveScheduled = false;

  function handleContentMouseMove(e: MouseEvent) {
    pendingMouseEvent = e;
    if (mouseMoveScheduled) return;
    mouseMoveScheduled = true;
    requestAnimationFrame(() => {
      mouseMoveScheduled = false;
      if (pendingMouseEvent) processContentHover(pendingMouseEvent);
    });
  }

  function processContentHover(e: MouseEvent) {
    if (!debugMode || !contentEl || !viewerFrameEl) return;
    const target = e.target as Element | null;
    if (!target) return;

    // Paragraph-hover is deliberately restricted to the page's existing
    // left/right margin gutter (empty space already reserved around the
    // text column, not reused from anywhere text actually renders) rather
    // than being a fallback for "anywhere over the paragraph but not a
    // sentence span" — that fallback used to fire in the gaps between
    // wrapped lines too, causing a flicker between green/blue on every small
    // vertical mouse movement within a paragraph. Measured against
    // viewerFrameEl, not contentEl: contentEl is translateX'd to turn pages,
    // so its own bounding rect moves with it instead of representing the
    // actual visible viewport the mouse coordinates are in.
    const viewerRect = viewerFrameEl.getBoundingClientRect();
    const inMargin =
      e.clientX < viewerRect.left + PAGE_MARGIN_PX || e.clientX > viewerRect.right - PAGE_MARGIN_PX;

    if (!inMargin) {
      const sentenceEl = target.closest(`[${SENTENCE_REF_ATTR}]`);
      if (sentenceEl) {
        setHover("sentence", sentenceEl);
        return;
      }
      const paraEl = target.closest(`[${PARAGRAPH_REF_ATTR}]`);
      if (paraEl) {
        const nearest = nearestSentenceInParagraph(paraEl, e.clientX, e.clientY);
        if (nearest) {
          setHover("sentence", nearest);
          return;
        }
      }
      clearHover();
      return;
    }

    // In the margin gutter itself there's no element to target.closest()
    // from (it's blank space beside the text), so find whichever paragraph's
    // own rendered line boxes vertically span this Y position instead.
    // getClientRects() (not getBoundingClientRect()) matters here: a long
    // paragraph can fragment across a page/column boundary, and checking
    // each actual line/fragment box avoids a stale union rect leaking into
    // the wrong page's margin.
    for (const candidate of contentEl.querySelectorAll(`[${PARAGRAPH_REF_ATTR}]`)) {
      for (const rect of candidate.getClientRects()) {
        if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
          setHover("paragraph", candidate);
          return;
        }
      }
    }
    clearHover();
  }

  function handleContentMouseLeave() {
    clearHover();
  }

  function pageStep(): number {
    return contentEl?.clientWidth || 1;
  }

  const BREAK_MARKER_ATTR = "data-bookmod-break-marker";

  function removeBreakMarkers() {
    contentEl?.querySelectorAll(`[${BREAK_MARKER_ATTR}]`).forEach((el) => el.remove());
  }

  // Detects sentences whose rendered fragments land in more than one column
  // — CSS multicol lays columns out side by side, so a sentence straddling a
  // page boundary has some line fragments in column N and the rest in
  // column N+1 — and forces each one to start fresh at the top of the next
  // column by inserting a zero-size, genuinely block-level marker element
  // immediately before it, with break-before set on *that*.
  //
  // This indirection matters: break-before/break-inside only apply to
  // block-level boxes per the fragmentation spec, and a sentence wrapper has
  // to stay a plain inline <span> to wrap normally across several lines —
  // setting break-before directly on it is a silent no-op (tried first).
  // Making the sentence itself display: inline-block so break-before would
  // apply was tried next, but this WebKitGTK build sizes an auto-width
  // inline-block to the *full column width* inside a multicol flow
  // regardless of its actual content — confirmed visually, every sentence
  // rendered on its own line, since nothing that wide can ever share a line
  // with anything else — and neither max-width: 100% nor width: fit-content
  // fixed that sizing bug. A dedicated marker sidesteps inline-block
  // entirely: it's the only thing that's actually block-level, the sentence
  // itself is never touched, so sentences that don't need fixing keep
  // perfectly normal inline flow.
  //
  // Processed in document order in a single forward pass: forcing a break
  // before one sentence only ever shifts content *after* it, never before,
  // and each getClientRects() call below already reflects every marker
  // inserted earlier in the same pass (it forces a fresh layout read) — so a
  // cascading effect, where fixing one sentence pushes a later one into a
  // new split, is naturally picked up without needing a second pass.
  function fixSentencePageSplits() {
    if (!contentEl) return;

    removeBreakMarkers();

    for (const el of contentEl.querySelectorAll(`[${SENTENCE_REF_ATTR}]`)) {
      const rects = Array.from(el.getClientRects());
      if (rects.length < 2) continue;
      // Rects come back in reading order (top-to-bottom within a column,
      // then column-by-column) — within a single column, consecutive line
      // fragments always move strictly downward. A column/page wrap resets
      // back near the top of the next column, so a rect whose top is
      // *above* the previous rect's is the actual signature of a sentence
      // straddling that boundary. An earlier version of this compared raw
      // left position against a fixed column-width grid instead, which fired
      // on almost every multi-line sentence: a line's starting X varies
      // hugely just from normal word-wrap (continuing mid-line from
      // whatever came before it), nothing to do with page boundaries, and
      // that variation is easily larger than half a column's width.
      const straddles = rects.some((r, i) => i > 0 && r.top < rects[i - 1].top - 1);
      if (!straddles) continue;

      const marker = document.createElement("span");
      marker.setAttribute(BREAK_MARKER_ATTR, "");
      marker.style.display = "block";
      marker.style.height = "0";
      marker.style.margin = "0";
      marker.style.padding = "0";
      marker.style.fontSize = "0";
      marker.style.lineHeight = "0";
      marker.style.setProperty("break-before", "column");
      marker.style.setProperty("-webkit-column-break-before", "always");
      el.parentNode?.insertBefore(marker, el);
    }
  }

  // Establishes page metrics for the current container size, fixes any
  // sentence splits that result, then recomputes total pages — fixing
  // splits can only ever use more space (a forced break leaves a gap at the
  // bottom of the previous column), so the page count has to be refreshed
  // after, not just once up front.
  function paginateChapter(): number {
    updatePageMetrics();
    fixSentencePageSplits();
    return updatePageMetrics();
  }

  // Recomputes column-width from the container's current size (must run after
  // layout, since clientWidth/scrollWidth need the DOM actually painted) and
  // reports how many pages the current chapter now spans.
  function updatePageMetrics(): number {
    if (!contentEl) return 1;
    const contentBoxWidth = contentEl.clientWidth - 2 * PAGE_MARGIN_PX;
    contentEl.style.setProperty("--page-width", `${Math.max(contentBoxWidth, 1)}px`);
    contentEl.style.setProperty("--page-margin", `${PAGE_MARGIN_PX}px`);
    // Images need a definite pixel max-height (not a percentage — that only
    // resolves against an ancestor with an explicit height, and an image's
    // immediate parent in book markup is normally auto-height) to actually
    // be capped to one page's height instead of overflowing into the next
    // column whenever the image is naturally taller than a page.
    const styles = getComputedStyle(contentEl);
    const paddingTop = parseFloat(styles.paddingTop) || 0;
    const paddingBottom = parseFloat(styles.paddingBottom) || 0;
    // The extra few pixels of slack matter: this value comes out exactly
    // equal to the column's own available content height (clientHeight minus
    // the same padding), and capping an image to precisely that height, with
    // zero margin, lets sub-pixel layout rounding tip it a fraction of a
    // pixel over — which is enough for the column algorithm to decide it
    // doesn't fit and force a break anyway, despite break-inside: avoid.
    const pageHeight = contentEl.clientHeight - paddingTop - paddingBottom - 4;
    contentEl.style.setProperty("--page-height", `${Math.max(pageHeight, 1)}px`);
    const total = Math.max(1, Math.round(contentEl.scrollWidth / pageStep()));
    totalPagesInChapter = total;
    return total;
  }

  // translateX, not scrollLeft: confirmed via the DevTools console that this
  // WebKitGTK build's scrollWidth for the multicol flow comes out exactly
  // one page-margin short of where the last column's content actually sits.
  // scrollLeft = (total-1)*pageStep() is otherwise correct (verified against
  // every *other* page transition), but gets silently clamped short on the
  // last page by the browser itself, since you can't scroll past its own
  // (wrong) computed max no matter what value is assigned — an invisible
  // trailing spacer, tried first, didn't help either, since it just became
  // the new (still miscounted) last thing in the flow. A CSS transform has
  // no "max scrollable width" to get clamped against, so it sidesteps the
  // bug instead of fighting it.
  function goToPageInChapter(pageIndex: number) {
    if (!contentEl) return;
    const clamped = Math.max(0, Math.min(totalPagesInChapter - 1, pageIndex));
    contentEl.style.transform = `translateX(-${clamped * pageStep()}px)`;
    currentPageInChapter = clamped;
  }

  async function goToChapter(index: number, opts?: { toLastPage?: boolean }) {
    if (!book || !contentEl) return;
    const clamped = Math.max(0, Math.min(totalChapters - 1, index));

    const chapter = await loadChapter(book, clamped);
    contentEl.innerHTML = chapter.bodyHtml;
    currentChapterIndex = clamped;
    applyTheme();
    // The overlay's rects are plain viewport coordinates, not tied to any
    // element that gets wiped by the innerHTML replacement above — without
    // this, a stale highlight could keep floating over the new chapter's
    // content until the next mousemove happens to update it.
    clearHover();

    // Column layout needs a layout pass before clientWidth/scrollWidth are
    // meaningful — tick() flushes Svelte's own updates, but the actual CSS
    // column reflow happens on the browser's own next frame.
    await tick();
    await new Promise((resolve) => requestAnimationFrame(resolve));

    const located = locateChapter(contentEl, clamped);
    const sentenceCount = located.reduce((n, p) => n + p.sentences.length, 0);
    debugDiag = `chapter ${clamped}: ${located.length} paragraphs, ${sentenceCount} sentences located`;

    const total = paginateChapter();
    goToPageInChapter(opts?.toLastPage ? total - 1 : 0);

    if (currentBook) {
      void updateBook(currentBook.id, { lastChapterIndex: clamped });
    }
  }

  async function openBookForReading(bytes: Uint8Array, startChapter?: number) {
    book?.destroy();

    book = ePub(bytes.buffer as ArrayBuffer);
    await book.ready;
    // book.ready resolves once metadata/spine/manifest are parsed, but that's
    // before epub.js finishes generating blob URLs for images (a separate
    // async step, only gated behind book.opened) — rendering a chapter before
    // that finishes leaves <img> src as the original relative path from the
    // EPUB, which the browser can't resolve, showing a broken-image icon.
    await book.opened;

    const metadata = await book.loaded.metadata;
    title = metadata.title ?? "";
    author = metadata.creator ?? "";

    const navigation = await book.loaded.navigation;
    toc = navigation.toc;

    const spineItems = await book.loaded.spine;
    totalChapters = spineItems.length;

    view = "reader";
    await tick();

    await goToChapter(startChapter ?? 0);
  }

  async function importBook() {
    error = "";
    const path = await open({
      multiple: false,
      filters: [{ name: "EPUB", extensions: ["epub"] }],
    });
    if (!path) return;

    loading = true;
    try {
      const bytes = await readFile(path);
      await openBookForReading(bytes);

      let coverDataUrl: string | undefined;
      try {
        const coverUrl = await book!.coverUrl();
        if (coverUrl) coverDataUrl = await blobUrlToDataUrl(coverUrl);
      } catch {
        // no cover available, fall back to placeholder in the grid
      }

      const entry: BookEntry = {
        id: crypto.randomUUID(),
        title,
        author,
        filePath: path,
        coverDataUrl,
        importedAt: new Date().toISOString(),
      };
      await addBook(entry);
      currentBook = entry;
      books = await listBooks();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      view = "library";
    } finally {
      loading = false;
    }
  }

  async function openEntry(entry: BookEntry) {
    error = "";
    missingBook = undefined;
    loading = true;
    try {
      const bytes = await readFile(entry.filePath);
      currentBook = entry;
      await openBookForReading(bytes, entry.lastChapterIndex);
    } catch {
      error = `Couldn't open "${entry.title}" — the file may have been moved or deleted:\n${entry.filePath}`;
      missingBook = entry;
    } finally {
      loading = false;
    }
  }

  async function relocateBook(entry: BookEntry) {
    const path = await open({
      multiple: false,
      filters: [{ name: "EPUB", extensions: ["epub"] }],
    });
    if (!path) return;

    await updateBook(entry.id, { filePath: path });
    books = await listBooks();
    error = "";
    missingBook = undefined;
    await openEntry({ ...entry, filePath: path });
  }

  async function backToLibrary() {
    book?.destroy();
    book = undefined;
    currentBook = undefined;
    toc = [];
    showToc = false;
    showSettings = false;
    totalChapters = 0;
    currentChapterIndex = 0;
    view = "library";
    books = await listBooks();
  }

  async function deleteBook(entry: BookEntry, e: MouseEvent) {
    e.stopPropagation();
    const ok = await confirm(`Remove "${entry.title}" from your library?`, {
      title: "Remove book",
      kind: "warning",
      okLabel: "Remove",
      cancelLabel: "Cancel",
    });
    if (!ok) return;
    await removeBook(entry.id);
    books = await listBooks();
  }

  function next() {
    if (currentPageInChapter < totalPagesInChapter - 1) {
      goToPageInChapter(currentPageInChapter + 1);
    } else if (currentChapterIndex < totalChapters - 1) {
      void goToChapter(currentChapterIndex + 1);
    }
  }

  function prev() {
    if (currentPageInChapter > 0) {
      goToPageInChapter(currentPageInChapter - 1);
    } else if (currentChapterIndex > 0) {
      void goToChapter(currentChapterIndex - 1, { toLastPage: true });
    }
  }

  function goToTocItem(href: string) {
    const section = book?.spine.get(href);
    if (section) void goToChapter(section.index);
    showToc = false;
  }

  function closeOverlays() {
    showToc = false;
    showSettings = false;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (view !== "reader") return;
    if (e.key === "Escape") {
      if (showToc || showSettings) closeOverlays();
      return;
    }
    if (showToc || showSettings) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      next();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      prev();
    }
  }

  onDestroy(() => {
    window.removeEventListener("keydown", handleKeydown);
    window.removeEventListener("resize", handleResize);
    book?.destroy();
  });
</script>

<main>
  {#if view === "library"}
    <header>
      <button onclick={importBook} disabled={loading}>
        {loading ? "Opening..." : "+ Import EPUB"}
      </button>
    </header>

    {#if error}
      <div class="error-bar">
        <p class="error">{error}</p>
        {#if missingBook}
          <button onclick={() => relocateBook(missingBook!)}>Relocate file…</button>
        {/if}
      </div>
    {/if}

    <div class="library-grid">
      {#each books as entry (entry.id)}
        <div class="book-tile">
          <button class="tile-open" onclick={() => openEntry(entry)}>
            {#if entry.coverDataUrl}
              <img src={entry.coverDataUrl} alt={entry.title} class="cover" />
            {:else}
              <div class="cover placeholder">{entry.title}</div>
            {/if}
            <span class="tile-title">{entry.title}</span>
          </button>
          <button
            class="tile-delete"
            onclick={(e) => deleteBook(entry, e)}
            aria-label={`Remove ${entry.title} from library`}
          >
            &times;
          </button>
        </div>
      {/each}
      {#if books.length === 0}
        <p class="empty">No books yet — import an EPUB to get started.</p>
      {/if}
    </div>
  {:else}
    <header>
      <button onclick={backToLibrary}>&larr; Library</button>
      <button
        class:active={showToc}
        onclick={() => (showToc = !showToc)}
        disabled={toc.length === 0}
      >
        Contents
      </button>
      <span class="meta">{title}{author ? ` — ${author}` : ""}</span>
      <button class:active={debugMode} onclick={() => (debugMode = !debugMode)}>Debug</button>
      <button class:active={showSettings} onclick={() => (showSettings = !showSettings)}>
        Aa
      </button>
    </header>

    {#if error}
      <p class="error">{error}</p>
    {/if}
  {/if}

  <div class="reader-body" class:hidden={view !== "reader"}>
    <div
      class="viewer-frame"
      role="document"
      bind:this={viewerFrameEl}
      onmousemove={handleContentMouseMove}
      onmouseleave={handleContentMouseLeave}
    >
      <div class="viewer" bind:this={contentEl}></div>
    </div>

    {#if hoverPathD}
      <svg class="hover-overlay">
        <path
          d={hoverPathD}
          class:sentence={hoverKind === "sentence"}
          class:paragraph={hoverKind === "paragraph"}
        />
      </svg>
    {/if}

    {#if view === "reader"}
      <button class="edge-nav edge-nav-prev" onclick={prev} aria-label="Previous chapter">
        &larr;
      </button>
      <button class="edge-nav edge-nav-next" onclick={next} aria-label="Next chapter">
        &rarr;
      </button>
    {/if}

    {#if view === "reader" && progress}
      <div class="progress-bar">
        <div class="progress-track">
          <div
            class="progress-fill"
            style:width={`${(progress.page / progress.totalPages) * 100}%`}
          ></div>
        </div>
        <span class="progress-label">
          Chapter {progress.chapter} of {progress.totalChapters}
          &middot; page {progress.page} of {progress.totalPages}
        </span>
      </div>
    {/if}

    {#if showToc || showSettings}
      <button
        class="scrim"
        onclick={closeOverlays}
        aria-label="Close panel"
        transition:fly={{ duration: 120, easing: cubicOut }}
      ></button>
    {/if}

    {#if showToc}
      <nav
        class="toc-panel"
        transition:fly={{ x: -240, duration: 160, easing: cubicOut }}
      >
        <TocList items={toc} onSelect={goToTocItem} />
      </nav>
    {/if}

    {#if showSettings}
      <div
        class="settings-panel"
        transition:fly={{ y: -12, duration: 140, easing: cubicOut }}
      >
        <div class="settings-row">
          <span>Font size</span>
          <button onclick={() => setFontSize(-10)}>A-</button>
          <span class="settings-value">{settings.fontSize}%</span>
          <button onclick={() => setFontSize(10)}>A+</button>
        </div>
        <div class="settings-row">
          <span>Theme</span>
          {#each ["light", "dark", "sepia"] as const as t}
            <button class:active={settings.theme === t} onclick={() => setTheme(t)}>
              {t}
            </button>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  {#if view === "reader"}
    <div class="debug-status">
      {#if hoverInfo}
        <span class="debug-kind" class:sentence={hoverInfo.kind === "sentence"} class:paragraph={hoverInfo.kind === "paragraph"}>
          {hoverInfo.kind}
        </span>
        <span class="debug-ref">ref {hoverInfo.ref}</span>
        <span class="debug-hash">hash {hoverInfo.hash}</span>
      {/if}
      <span class="debug-diag">{debugDiag}</span>
    </div>
  {/if}
</main>

<style>
  :global(html, body) {
    margin: 0;
    height: 100%;
    background: var(--color-bg);
  }

  main {
    display: flex;
    flex-direction: column;
    height: 100vh;
    font-family: var(--font-sans);
    background: var(--color-bg);
    color: var(--color-text);
  }

  header {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: var(--space-3) var(--space-4);
    background: var(--color-surface);
    border-bottom: 1px solid var(--color-border);
  }

  .meta {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .error {
    color: var(--color-error);
    padding: var(--space-2) var(--space-4);
    white-space: pre-wrap;
    font-size: var(--text-sm);
  }

  .error-bar {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding-right: var(--space-4);
    background: var(--color-error-soft);
  }

  .error-bar .error {
    flex: 1;
  }

  .empty {
    color: var(--color-text-muted);
    padding: var(--space-4);
  }

  .library-grid {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-wrap: wrap;
    align-content: start;
    gap: var(--space-5);
    padding: var(--space-5);
  }

  .book-tile {
    position: relative;
    width: 140px;
    transition: transform var(--duration-fast) var(--ease-snappy);
  }

  .book-tile:hover {
    transform: translateY(-4px);
  }

  .tile-open {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    border: none;
    background: none;
    padding: 0;
    cursor: pointer;
    text-align: center;
  }

  .tile-delete {
    position: absolute;
    top: 4px;
    right: 4px;
    z-index: 2;
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    line-height: 1;
    font-size: 1rem;
    border-radius: 50%;
    opacity: 0;
    transition:
      opacity var(--duration-fast) var(--ease-snappy),
      border-color var(--duration-fast) var(--ease-snappy),
      background var(--duration-fast) var(--ease-snappy),
      color var(--duration-fast) var(--ease-snappy);
  }

  .book-tile:hover .tile-delete {
    opacity: 1;
  }

  .tile-delete:hover {
    border-color: var(--color-error);
    background: var(--color-surface-raised);
    color: var(--color-error);
  }

  .cover {
    width: 140px;
    height: 200px;
    object-fit: cover;
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-panel);
    background: var(--color-surface-raised);
    transition: box-shadow var(--duration-fast) var(--ease-snappy);
  }

  .book-tile:hover .cover {
    box-shadow:
      0 12px 28px rgba(0, 0, 0, 0.55),
      0 0 0 1px var(--color-border-strong);
  }

  .cover.placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-2);
    font-size: var(--text-sm);
    color: var(--color-text-muted);
  }

  .tile-title {
    font-size: var(--text-sm);
    color: var(--color-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    width: 100%;
  }

  .reader-body {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .reader-body.hidden {
    display: none;
  }

  /* The outer clipping frame — fixed size, never moves or transforms.
     .viewer (inner) is what actually gets translateX'd to turn pages; see
     goToPageInChapter in the script for why it's a CSS transform and not
     scrollLeft: this WebKitGTK build's scrollWidth for the multicol flow
     came out short by exactly one page-margin's worth (confirmed directly
     via the DevTools console), silently clamping any scrollLeft we tried to
     set on the last page to a position 120px short of where that column's
     content actually is — no amount of padding/spacer trickery on the
     content made scrollWidth account for it correctly. A transform has no
     "max scrollable width" concept to get clamped against, so it sidesteps
     the whole bug rather than trying to out-guess it. */
  .viewer-frame {
    width: 100%;
    height: 100%;
    overflow: hidden;
    box-sizing: border-box;
    position: relative;
  }

  .viewer {
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    will-change: transform;
    /* One column = one page, sized to the container's own content-box width
       (see updatePageMetrics in the script) so "turning a page" is just
       translateX jumping by one container-width. The horizontal padding here
       must equal half of column-gap (--page-margin, set from the same
       PAGE_MARGIN_PX in the script) — that's what makes every page's margins
       come out equal: the container's padding only ever applies once, at the
       very start/end of the whole column flow, but since column-width + gap
       always equals exactly one container-width (one page-step), each
       page ends up framed by the same margin regardless. Extra bottom
       padding (beyond the normal top padding) reserves room so text never
       runs under the progress bar, which overlays the bottom of the frame. */
    padding: var(--space-6) var(--page-margin, 64px) calc(var(--space-6) + 56px);
    column-width: var(--page-width, 100%);
    column-gap: calc(var(--page-margin, 64px) * 2);
    /* Without this, the CSS default (balance) tries to spread content evenly
       across however many columns it thinks it needs — so even a sliver of
       overflow past one page's height (e.g. from a tall cover image) can get
       "balanced" into a second, mostly-empty page instead of just spilling
       into it as normal sequential overflow. */
    column-fill: auto;
    background: var(--chapter-bg, var(--color-bg));
    color: var(--chapter-color, var(--color-text));
    font-size: var(--chapter-font-size, 100%);
    line-height: 1.6;
  }

  .viewer :global(a) {
    color: var(--chapter-link, var(--color-accent));
  }

  /* The wrapper itself (chapterLoader.ts tags a standalone image's outermost
     wrapper with data-bookmod-figure) needs break-inside: avoid too — setting
     it only on the <img>/<svg> below doesn't reliably stop WebKitGTK from
     still fragmenting the *ancestor* div across a column boundary. */
  .viewer :global([data-bookmod-figure]) {
    break-inside: avoid;
    -webkit-column-break-inside: avoid;
  }

  /* display: inline-block is load-bearing, not just for sizing: CSS
     Fragmentation only applies break-inside/break-before to block-level
     boxes — a plain inline <span> silently ignores them, which is why an
     earlier version of this (JS detecting a straddling sentence and setting
     break-before directly on the inline span) never actually did anything.
     inline-block creates a block container internally while still
     participating as inline in the surrounding line, so break-inside: avoid
     genuinely takes effect: if the sentence doesn't fit in the remaining
     column height, the whole box moves to the next column instead of
     splitting. */
  /* Sentence wrappers are deliberately NOT styled here (stay plain inline,
     the default for a <span>) — see fixSentencePageSplits in the script for
     why display: inline-block was tried and reverted: this WebKitGTK build
     sized every inline-block sentence to the full column width regardless
     of its actual content (confirmed visually — every sentence rendered on
     its own line, since nothing that wide can ever share a line with
     anything else), and neither max-width: 100% nor width: fit-content
     fixed that sizing bug. Sentence-level break avoidance is done by
     inserting an actual zero-size block-level marker before a sentence that
     doesn't fit instead (see BREAK_MARKER_ATTR) — a genuinely block-level
     box is squarely within spec for break-before, sidestepping inline-block
     entirely rather than fighting its sizing bug.
     */

  .viewer :global(img),
  .viewer :global(svg) {
    /* Covers a second real-world pattern alongside plain <img>: Project
       Gutenberg/ebookmaker-style covers wrap the image in an <svg> with its
       own width="100%" height="100%" attributes
       (<div class="x-ebookmaker-cover"><svg ...><image .../></svg></div>).
       Those attributes map to CSS width/height at low priority, so our own
       width/height: auto here overrides them — without that override, the
       pinned 100% width combined with a tall/narrow viewBox computes an auto
       height taller than one page, no matter what max-height says. */
    display: block;
    width: auto;
    height: auto;
    max-width: 100%;
    /* Height-capping (max-height below) generally leaves these narrower than
       the full column width, so auto margins center the block horizontally
       instead of sitting flush against the left edge. */
    margin-left: auto;
    margin-right: auto;
    /* Caps height to one page's worth of column space — a definite pixel
       value (--page-height, set in updatePageMetrics) rather than a
       percentage, since percentage heights don't resolve through an
       auto-height parent — so a tall image like a cover page always fits
       whole within a single page instead of overflowing into the next
       column's height. */
    max-height: var(--page-height, 100%);
    /* Without break-inside: avoid, CSS columns treat an image like any other
       box that can be sliced at a column boundary — which is what was
       splitting the cover image across two pages. This tells the column
       layout to push the whole image into the next column instead of
       cutting through the middle of it. */
    break-inside: avoid;
    -webkit-column-break-inside: avoid;
    /* Without this, clicking/dragging on an image starts a native WebKit
       drag-ghost preview (shows as a large blurry copy under the cursor) —
       images are draggable by default and there's no legitimate use for
       dragging book images out of the reader. */
    -webkit-user-drag: none;
    user-select: none;
  }

  /* A single connected outline path, not styling applied to the actual
     sentence/paragraph elements — see hoverPathD in the script for why
     (mutating style on content participating in the multicol layout caused
     WebKitGTK to visibly re-layout the whole page on every mousemove). Plain
     viewport pixel coordinates with no viewBox, so the SVG's own CSS
     width/height define its coordinate space 1:1. */
  .hover-overlay {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    pointer-events: none;
  }

  .hover-overlay path {
    stroke-linejoin: round;
  }

  .hover-overlay path.sentence {
    fill: rgba(34, 197, 94, 0.35);
    stroke: #22c55e;
    stroke-width: 1.5;
  }

  .hover-overlay path.paragraph {
    fill: rgba(59, 130, 246, 0.15);
    stroke: #3b82f6;
    stroke-width: 1.5;
  }

  /* Edge-hover page controls: faint at rest so they don't compete with the
     page, fading up to fully visible on hover rather than popping in/out. */
  .edge-nav {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 72px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 0;
    background: linear-gradient(to var(--edge-fade-dir, right), rgba(0, 0, 0, 0.18), transparent);
    color: var(--color-text);
    font-size: 1.6rem;
    opacity: 0.25;
    cursor: pointer;
    transition: opacity 180ms var(--ease-snappy);
  }

  .edge-nav:hover {
    opacity: 0.95;
  }

  .edge-nav-prev {
    left: 0;
    --edge-fade-dir: right;
  }

  .edge-nav-next {
    right: 0;
    --edge-fade-dir: left;
  }

  .progress-bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-2) 0 var(--space-1);
    pointer-events: none;
  }

  .progress-track {
    width: min(320px, 60%);
    height: 2px;
    border-radius: var(--radius-sm);
    background: var(--color-border);
    overflow: hidden;
  }

  .progress-fill {
    height: 100%;
    background: var(--color-accent);
    transition: width var(--duration-base) var(--ease-snappy);
  }

  .progress-label {
    font-size: var(--text-sm);
    color: var(--color-text-faint);
  }

  /* Overlay panels sit on top of the content instead of pushing it, so the
     text never reflows when a panel opens. */
  .scrim {
    position: absolute;
    inset: 0;
    border: none;
    background: transparent;
    z-index: 10;
    cursor: default;
    padding: 0;
  }

  .toc-panel {
    position: absolute;
    top: 0;
    left: 0;
    bottom: 0;
    width: 240px;
    z-index: 20;
    overflow-y: auto;
    padding: var(--space-4);
    background: var(--color-surface);
    box-shadow: var(--shadow-panel);
  }

  .settings-panel {
    position: absolute;
    top: var(--space-3);
    right: var(--space-4);
    z-index: 20;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-md);
    background: var(--color-surface);
    box-shadow: var(--shadow-panel);
  }

  .settings-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-sm);
  }

  .settings-value {
    color: var(--color-text-muted);
    min-width: 3ch;
    text-align: center;
  }

  button {
    border-radius: var(--radius-sm);
    border: 1px solid var(--color-border);
    padding: 0.5em 1em;
    font-size: var(--text-base);
    background: var(--color-surface-raised);
    color: var(--color-text);
    cursor: pointer;
    transition:
      border-color var(--duration-fast) var(--ease-snappy),
      background var(--duration-fast) var(--ease-snappy),
      color var(--duration-fast) var(--ease-snappy);
  }

  button:hover {
    border-color: var(--color-accent);
  }

  button:disabled {
    opacity: 0.5;
    cursor: default;
  }

  button.active {
    border-color: var(--color-accent);
    background: var(--color-accent-soft);
    color: var(--color-accent-text);
  }

  .debug-status {
    /* Fixed height, not content-driven: this bar's children change (the
       hovered-kind badge + ref + hash appear/disappear) on every hover, and
       since this is a flex child sitting above .viewer, any height change
       here was resizing .viewer's own available height — which fed back
       into the page-height calculation and reflowed the whole column layout
       on every hover. Explicit height + border-box makes this bar's box
       constant regardless of what it's currently showing. */
    height: 2.5rem;
    box-sizing: border-box;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: 0 var(--space-4);
    background: var(--color-surface);
    border-top: 1px solid var(--color-border);
    font-family: monospace;
    font-size: var(--text-sm);
    overflow: hidden;
    white-space: nowrap;
    /* --color-text-faint (used below by .debug-diag, and previously by the
       now-removed .debug-hint) is a dark muted brown — nearly invisible
       against --color-surface's near-black background. --color-text is the
       high-contrast token; this is the base so unstyled children (like
       .debug-ref, which sets no color of its own) inherit something legible
       too. */
    color: var(--color-text);
  }

  .debug-kind {
    padding: 0.1em 0.5em;
    border-radius: var(--radius-sm);
    text-transform: uppercase;
    font-size: 0.75em;
  }

  .debug-kind.sentence {
    background: rgba(34, 197, 94, 0.25);
    color: #22c55e;
  }

  .debug-kind.paragraph {
    background: rgba(59, 130, 246, 0.25);
    color: #3b82f6;
  }

  .debug-hash {
    color: var(--color-text-muted);
  }

  .debug-diag {
    margin-left: auto;
    flex-shrink: 0;
    color: var(--color-text-muted);
    font-size: 0.8em;
  }
</style>
