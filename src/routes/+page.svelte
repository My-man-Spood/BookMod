<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { fly } from "svelte/transition";
  import { cubicOut } from "svelte/easing";
  import { open, save, confirm } from "$lib/platform/dialog";
  import { readFile, writeTextFile } from "$lib/platform/fs";
  import ePub from "epubjs";
  import type Book from "epubjs/types/book";
  import type { NavItem } from "epubjs/types/navigation";
  import { loadChapter, getChapterLengths, flattenToc, type FlatChapter } from "$lib/reader/chapterLoader";
  import {
    locateChapter,
    SENTENCE_REF_ATTR,
    SENTENCE_HASH_ATTR,
    PARAGRAPH_REF_ATTR,
    PARAGRAPH_HASH_ATTR,
    type ChapterBoundary,
    type LocatedParagraph,
  } from "$lib/mod/locate";
  import {
    applyMods,
    CHANGED_ATTR,
    type BookMod,
    type BookModChange,
    type BookModCharacter,
    type ApplyResult,
  } from "$lib/mod/apply";
  import { reconcileParagraphEdit, type OriginalSentence } from "$lib/mod/reconcile";
  import { applyCharacterRenames, revertRenameDisplay, RENAME_ATTR, RENAME_ORIGINAL_ATTR, RENAME_CHAR_ATTR } from "$lib/mod/rename";
  import { scanBookForAliases, type AliasAppearance } from "$lib/mod/bookIndex";
  import CharacterPanel from "$lib/CharacterPanel.svelte";
  import {
    listBooks,
    addBook,
    updateBook,
    removeBook,
    blobUrlToDataUrl,
    type BookEntry,
    type StoredMod,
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
  // Right-side panel for managing a draft mod's characters (author mode
  // only — see CharacterPanel.svelte). Same show/hide + scrim pattern as
  // showToc/showSettings, just anchored to the opposite edge.
  let showCharacters = $state(false);
  // Set when opening the panel via the rename tooltip's "Open in
  // Characters" link — tells CharacterPanel which character to jump
  // straight into the detail view for, instead of showing the list.
  let characterPanelTarget = $state<string | undefined>(undefined);
  let missingBook = $state<BookEntry | undefined>(undefined);
  // The book shown in the library's details panel — set by clicking a tile,
  // distinct from currentBook (the one actually open for reading). Clicking
  // a tile no longer opens it directly; "Read" in the details panel does.
  let selectedBook = $state<BookEntry | undefined>(undefined);
  // The book's own table-of-contents granularity, not the spine's — see
  // flattenToc in chapterLoader.ts. "Chapter" everywhere below (progress
  // bar, navigation, currentChapterIndex) means an index into this list, not
  // a spine index: several of these can share one underlying spine file.
  let flatChapters = $state<FlatChapter[]>([]);
  let currentChapterIndex = $state(0);
  let totalChapters = $state(0);
  // Which spine file is actually loaded into contentEl right now — tracked
  // separately from currentChapterIndex because several flat chapters can
  // share one spine file: navigating between them doesn't need (and
  // shouldn't force) a reload. See goToChapter.
  let currentSpineIndex = $state(-1);
  // Each chapter's rendered text length, in characters — fetched once per
  // book (see openBookForReading), used only to weight the progress bar's
  // per-chapter segment widths. Empty until that fetch resolves; segments
  // fall back to equal width via segmentFlexGrow below until then.
  let chapterLengths = $state<number[]>([]);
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

  // How full chapterIndex's own segment of the progress bar should be: fully
  // lit for a chapter already read past, empty for one not reached yet, and
  // for the current chapter specifically, its own page-fraction — the one
  // segment that visibly moves as you turn pages, same as the old single
  // bar used to.
  function segmentFill(chapterIndex: number): number {
    if (chapterIndex < currentChapterIndex) return 1;
    if (chapterIndex > currentChapterIndex) return 0;
    return (currentPageInChapter + 1) / totalPagesInChapter;
  }

  // A segment's relative width — proportional to its chapter's own text
  // length (relative to the book's longest chapter), with a floor so a very
  // short chapter (a half-page interlude, front/back matter) never shrinks
  // to an invisible sliver next to a 40-page one. Falls back to equal
  // weight for every chapter until chapterLengths has loaded.
  const MIN_SEGMENT_WEIGHT_FRACTION = 0.15;
  function segmentFlexGrow(chapterIndex: number): number {
    const length = chapterLengths[chapterIndex];
    if (length === undefined || chapterLengths.length === 0) return 1;
    const maxLength = Math.max(...chapterLengths, 1);
    return Math.max(length / maxLength, MIN_SEGMENT_WEIGHT_FRACTION);
  }

  // "chapter": a single bar for just the current chapter's own progress
  // (the default) — page X of this chapter's own page count. "book": one
  // segment per chapter, showing the whole book's completion at a glance,
  // with an estimated overall page/percent in the label — the segmented
  // shape is what actually represents "book progress" visually (each
  // segment is a chapter's own fill, read together as one bar), so that's
  // the pairing that reads correctly, even though it's the one with more
  // moving parts. Click the bar or its label to switch.
  let progressView = $state<"chapter" | "book">("chapter");
  function toggleProgressView() {
    progressView = progressView === "chapter" ? "book" : "chapter";
  }

  // Overall book progress, weighted by each chapter's own text length (the
  // same weighting segmentFlexGrow uses for segment widths) rather than
  // just currentChapterIndex / totalChapters — otherwise a handful of pages
  // into a 400-page chapter would count the same as finishing a 2-page one.
  // Falls back to 0 until chapterLengths has loaded.
  let overallProgress = $derived.by(() => {
    if (chapterLengths.length === 0) return 0;
    const totalLength = chapterLengths.reduce((a, b) => a + b, 0);
    if (totalLength === 0) return 0;
    let readLength = 0;
    for (let i = 0; i < chapterLengths.length; i++) {
      readLength += chapterLengths[i] * segmentFill(i);
    }
    return readLength / totalLength;
  });

  // An estimated "page X of Y" across the whole book, for the book view's
  // label — there's no real overall page count available (pagination is
  // per-chapter and font-size-dependent, never computed for every chapter
  // up front), so this scales the current chapter's own known
  // pages-per-character density across the book's total character count.
  // An estimate, not an exact count — consistent with overallProgress itself
  // already being a text-length-based approximation, not a true page count.
  let overallPageEstimate = $derived.by(() => {
    const currentLength = chapterLengths[currentChapterIndex];
    if (!currentLength) return undefined;
    const totalLength = chapterLengths.reduce((a, b) => a + b, 0);
    if (totalLength === 0) return undefined;
    const pagesPerChar = totalPagesInChapter / currentLength;
    const totalPages = Math.max(1, Math.round(totalLength * pagesPerChar));
    const currentPage = Math.max(1, Math.round(overallProgress * totalPages));
    return { currentPage, totalPages };
  });
  // Whether sentence/paragraph hover highlights show at all — originally
  // framed as a "debug" toggle, but it's really a mod-visualization tool:
  // seeing exactly where sentence/paragraph boundaries fall, which doubles
  // as how author mode's click-to-edit (see enterEditMode below) finds what
  // was clicked.
  let showModViz = $state(false);
  let hoverInfo = $state<{ kind: "sentence" | "paragraph"; ref: string; hash: string } | undefined>(
    undefined,
  );
  // The actual hovered element, alongside hoverInfo's ref/hash strings —
  // needed by enterEditMode to position the edit overlay and read/replace
  // its real text, not just report its identity.
  let hoveredElement = $state<Element | undefined>(undefined);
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

  // Hover tooltip over a renamed character's name (see applyCharacterRenames)
  // — works regardless of showModViz/authorMode, since it's informational
  // for any reader, not an authoring tool. Tracked separately from
  // hoverInfo/hoverPathD above (the sentence/paragraph author-mode hover),
  // which is gated on showModViz and serves a different purpose.
  let renameTooltip = $state<
    { original: string; replacement: string; charId: string; rect: Rect } | undefined
  >(undefined);

  // Loaded mods, applied in this order on every chapter (re)load — see
  // applyActiveMods and $lib/mod/apply.ts. Session-only for this first
  // pass: nothing persists a book's active mod list yet.
  let activeMods = $state<BookMod[]>([]);
  let modStatus = $state("");

  // Author mode: the reader view, plus a draft .bookmod being built live
  // (see docs/modding.md's "deferred" authoring-tooling note — this is that
  // tooling's first real slice). draftMod/draftModPath exist only while
  // authorMode is true; the file itself is created immediately on disk when
  // the mod is first created (createMod), not deferred to an explicit save
  // — editMod just reopens it from disk when the pencil button is clicked.
  let authorMode = $state(false);
  let draftMod = $state<BookMod | undefined>(undefined);
  let draftModPath = $state<string | undefined>(undefined);

  // In-place sentence/paragraph editing (author mode only) — clicking a
  // mod-viz highlight (see processContentHover/showModViz) makes the real
  // element itself contenteditable, in place, rather than overlaying a
  // separately-positioned textarea on top of it. A rectangular overlay
  // can't reproduce a sentence's own ragged, line-wrapped shape — its
  // later lines start at the column's left edge, not wherever the
  // sentence's own text happens to begin on the line before it — which
  // was visibly shifting text sideways on click. contenteditable has no
  // such mismatch: it's the same element, laid out the same way, the
  // whole time. See enterEditMode/cancelEdit/confirmEdit.
  let editingKind = $state<"sentence" | "paragraph" | undefined>(undefined);
  let editingRef = $state("");
  let editingHash = $state("");
  let editingElement = $state<Element | undefined>(undefined);
  let editingOriginalText = $state("");
  // A structural snapshot for reverting (cancelEdit) — restoring via
  // innerHTML instead of textContent, because textContent collapses to one
  // plain text node and so would destroy any sentence <span>s (and their
  // own data-bookmod-changed tags from an earlier edit) nested inside
  // whatever's being reverted, wiping out unrelated orange highlights that
  // happened to live in the same paragraph. Not reactive — nothing in the
  // template reads it.
  let editingOriginalHTML = "";
  // Only used to float the Delete/Cancel toolbar near the text — never to
  // position an overlay over it, so taking just the first line's own rect
  // (not a merged bounding box) is fine here.
  let editingRect = $state<Rect | undefined>(undefined);
  // Snapshot of the paragraph's own sentence list (ref/hash/current text),
  // for reconcileParagraphEdit to diff a paragraph rewrite against — see
  // confirmEdit. Empty/unused when editing a sentence.
  let editingOriginalSentences: OriginalSentence[] = [];

  // The last full chapter load's located (ref/hash-tagged) paragraphs — see
  // goToChapter. Kept around so enterEditMode can look up a paragraph's own
  // sentence list without re-running locateChapter, which would just read
  // the same tags back anyway (see locateChapter's "already wrapped" path).
  let currentLocated: LocatedParagraph[] = [];

  // Every active mod's characters, flattened — renaming always applies
  // (unlike structural changes, it's never shown/hidden by Mod View; only
  // its visual cue is — see goToChapter/applyCharacterRenames below), so
  // there's no per-mod distinction worth keeping past this point.
  let activeCharacters = $derived(activeMods.flatMap((m) => m.characters ?? []));

  function applyActiveMods(located: Parameters<typeof applyMods>[1]) {
    if (activeMods.length === 0) {
      modStatus = "";
      return;
    }
    const results = applyMods(activeMods, located);
    const applied = results.filter((r) => r.status === "applied").length;
    // "not-found" is expected, silent noise here: most of a mod's changes
    // target chapters other than whichever one just (re)loaded, since this
    // runs on every chapter load, not just the ones a given mod touches.
    // Only a hash mismatch or an op this engine can't do yet are genuine
    // problems worth surfacing.
    const problems = results.filter((r) => r.status === "hash-mismatch" || r.status === "unsupported");
    if (applied === 0 && problems.length === 0) {
      modStatus =
        activeMods.length === 1 ? "Mod loaded — no changes for this chapter" : `${activeMods.length} mods loaded — no changes for this chapter`;
      return;
    }
    modStatus =
      problems.length === 0
        ? `${applied} mod change${applied === 1 ? "" : "s"} applied`
        : `${applied} applied, ${problems.length} problem${problems.length === 1 ? "" : "s"} (${problems
            .map((r) => `${r.ref}: ${r.status}${r.detail ? ` — ${r.detail}` : ""}`)
            .join("; ")})`;
  }

  // Adds { path, name } to entry.mods (library.ts's BookEntry.mods) if it's
  // not there already, persists it, and refreshes books/selectedBook so the
  // details panel reflects it immediately — the common tail of loadModFile
  // (picking an existing file) and createMod (just having written a new
  // one).
  async function attachModToBook(entry: BookEntry, path: string, name: string) {
    const existing = entry.mods ?? [];
    if (existing.some((m) => m.path === path)) return;
    const mods = [...existing, { path, name }];
    await updateBook(entry.id, { mods });
    books = await listBooks();
    selectedBook = books.find((b) => b.id === entry.id) ?? selectedBook;
  }

  // "Load Mod": attaches an existing .bookmod file someone else wrote (or
  // one authored elsewhere) to this book's list — loaded automatically on
  // every future "Read" via openBookForReading/loadStoredMods. See
  // createMod for starting a brand new one instead.
  async function loadModFile(entry: BookEntry) {
    const path = await open({
      multiple: false,
      filters: [{ name: "BookMod", extensions: ["bookmod", "json"] }],
    });
    if (!path) return;

    try {
      const bytes = await readFile(path);
      const mod = JSON.parse(new TextDecoder().decode(bytes)) as BookMod;
      if (!mod.meta?.id || !Array.isArray(mod.changes)) {
        error = "That file doesn't look like a valid .bookmod (missing meta.id or changes).";
        return;
      }
      await attachModToBook(entry, path, mod.meta.name || mod.meta.id);
    } catch (e) {
      error = `Failed to load mod: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  async function removeModFromBook(entry: BookEntry, path: string) {
    const mods = (entry.mods ?? []).filter((m) => m.path !== path);
    await updateBook(entry.id, { mods });
    books = await listBooks();
    selectedBook = books.find((b) => b.id === entry.id) ?? selectedBook;
  }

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
    // A Range over the element's own content, not el.getClientRects() itself:
    // for a paragraph, which is block-level, Element.getClientRects()
    // collapses to a single rect for the whole block rather than one per
    // visual line — a Range reflects the actual text layout instead, so it
    // still yields one rect per line regardless of whether el is a block
    // (paragraph) or inline (sentence span). See mergeSameLineRects below for
    // a separate WebKitGTK quirk this surfaces on paragraphs specifically.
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
    return mergeSameLineRects(rects);
  }

  // This WebKitGTK build's Range.getClientRects() reports a separate
  // fragment every time the range crosses a sibling element boundary, even
  // when both fragments sit on the exact same visual line — confirmed via a
  // paragraph hover screenshot showing one disconnected box per sentence,
  // gaps and all, despite the sentences themselves wrapping and flowing
  // together normally on screen. A single sentence's own Range never crosses
  // an element boundary (just text inside one span), which is why sentence
  // hover never showed this — it only surfaces once a Range spans several
  // sibling spans, i.e. paragraph hover. Rects already share the same
  // (line-height-expanded) top/height when they're really on one line, so
  // grouping by vertical overlap and widening to the group's full horizontal
  // extent recombines them.
  function mergeSameLineRects(rects: Rect[]): Rect[] {
    const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left);
    const merged: Rect[] = [];
    for (const r of sorted) {
      const centerY = r.top + r.height / 2;
      const last = merged[merged.length - 1];
      if (last && centerY >= last.top && centerY <= last.top + last.height) {
        const right = Math.max(last.left + last.width, r.left + r.width);
        last.left = Math.min(last.left, r.left);
        last.width = right - last.left;
      } else {
        merged.push({ ...r });
      }
    }
    return merged;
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
    if (!contentEl || !viewerFrameEl) return;
    const colors = THEME_COLORS[settings.theme];
    // --chapter-bg goes on viewerFrameEl (not contentEl): .viewer-frame is
    // what actually paints the background now — see its CSS rule for why.
    // contentEl is still inside viewerFrameEl, so it inherits this var fine
    // for anything else that might read it.
    viewerFrameEl.style.setProperty("--chapter-bg", colors.background);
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

  // Mod-visualization overlay (showModViz): highlights whatever sentence/
  // paragraph the cursor is over and shows its ref+hash in the status bar —
  // originally built to validate the segmenter against real rendered
  // content, but it's also exactly how author mode knows what a click
  // landed on (see enterEditMode). locateChapter (src/lib/mod/locate.ts)
  // wraps each
  // sentence in its own <span data-bookmod-sentence-ref/hash> and tags each
  // paragraph's own block element with data-bookmod-paragraph-ref/hash — those
  // are real elements in our own document now (not inside an epub.js iframe,
  // see docs/architecture.md), so a plain mousemove listener and CSS classes are
  // all this needs. No polling, no Range/rect math: that was all working around
  // JS event dispatch not reaching iframe content, which no longer applies now
  // that chapters render directly into this document.
  const HOVER_CORNER_RADIUS = 6;

  // Collapses a stack of per-line rects down to one rect spanning their full
  // extent — their widest line's left/right edges, not the page's — and the
  // full vertical range from the first line's top to the last line's bottom.
  // Used for paragraph hover specifically, so its box reads as a block at a
  // glance, distinct from sentence hover's staircase shape (which still
  // follows each line's own ragged edge).
  function boundingRect(rects: Rect[]): Rect[] {
    if (rects.length === 0) return [];
    const left = Math.min(...rects.map((r) => r.left));
    const right = Math.max(...rects.map((r) => r.left + r.width));
    const top = Math.min(...rects.map((r) => r.top));
    const bottom = Math.max(...rects.map((r) => r.top + r.height));
    return [{ left, width: right - left, top, height: bottom - top }];
  }

  function setHover(kind: "sentence" | "paragraph", el: Element) {
    const refAttr = kind === "sentence" ? SENTENCE_REF_ATTR : PARAGRAPH_REF_ATTR;
    const hashAttr = kind === "sentence" ? SENTENCE_HASH_ATTR : PARAGRAPH_HASH_ATTR;
    hoverInfo = { kind, ref: el.getAttribute(refAttr)!, hash: el.getAttribute(hashAttr)! };
    hoverKind = kind;
    hoveredElement = el;
    const rects = lineRects(el);
    const shapeRects = kind === "paragraph" ? boundingRect(rects) : rects;
    hoverPathD = roundedPolygonPath(staircasePoints(shapeRects), HOVER_CORNER_RADIUS);
  }

  function clearHover() {
    hoverInfo = undefined;
    hoverKind = undefined;
    hoverPathD = "";
    hoveredElement = undefined;
  }

  // Persistent (not hover-driven) highlight over every sentence a mod has
  // touched — a replacement or an insertion — on the *current page only*,
  // same shape language as sentence hover (see setHover) but always
  // visible, in its own color, so a modded reader can tell at a glance which
  // lines aren't the book's own original text. Debug-mode-only for now (see
  // updateChangedHighlights) — this is still a tool for verifying the apply
  // engine works, not a finished reading-mode feature. Recomputed on every
  // page turn (see goToPageInChapter) since lineRects only returns rects
  // that fall on whatever page is currently showing.
  let changedPathD = $state("");

  function updateChangedHighlights() {
    if (!showModViz || !contentEl) {
      changedPathD = "";
      return;
    }
    const paths: string[] = [];
    for (const el of contentEl.querySelectorAll(`[${CHANGED_ATTR}]`)) {
      // Editing an already-modded sentence gets its own red "editing"
      // outline (see enterEditMode) — skip it here so it doesn't also keep
      // its orange "changed" one stacked underneath at the same time.
      if (el === editingElement) continue;
      const rects = lineRects(el);
      if (rects.length === 0) continue;
      paths.push(roundedPolygonPath(staircasePoints(rects), HOVER_CORNER_RADIUS));
    }
    changedPathD = paths.join(" ");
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
      if (pendingMouseEvent) {
        processContentHover(pendingMouseEvent);
        processRenameHover(pendingMouseEvent);
      }
    });
  }

  // The rename tooltip (see renameTooltip above) is independent of
  // showModViz/authorMode — it's useful to any reader wondering why a name
  // changed, not just while authoring — so it's a separate check from
  // processContentHover's showModViz-gated sentence/paragraph hover, run on
  // the same rAF-scheduled mousemove rather than a second listener.
  // The tooltip floats *above* the renamed word's own line (see the
  // .rename-tooltip CSS), so reaching its "Open in Characters" link means
  // moving the mouse through a dead zone that's still over the viewer-frame
  // but over neither the span nor the tooltip. Clearing renameTooltip the
  // instant the span is left (as processContentHover does for its own
  // sentence/paragraph hover) would remove the tooltip — and the link with
  // it — before the cursor ever gets there. A short grace delay, canceled
  // by either re-entering the span or actually reaching the tooltip (see
  // its onmouseenter in the template), covers that transit without the
  // tooltip ever being stuck open indefinitely once truly left (see
  // onmouseleave there too, which clears it immediately).
  let tooltipClearTimer: ReturnType<typeof setTimeout> | undefined;

  function processRenameHover(e: MouseEvent) {
    if (editingRef) return;
    const target = e.target as Element | null;
    const span = target?.closest(`[${RENAME_ATTR}]`);
    if (!span) {
      if (!tooltipClearTimer) {
        tooltipClearTimer = setTimeout(() => {
          renameTooltip = undefined;
          tooltipClearTimer = undefined;
        }, 400);
      }
      return;
    }
    if (tooltipClearTimer) {
      clearTimeout(tooltipClearTimer);
      tooltipClearTimer = undefined;
    }
    const rects = lineRects(span);
    if (rects.length === 0) {
      renameTooltip = undefined;
      return;
    }
    renameTooltip = {
      original: span.getAttribute(RENAME_ORIGINAL_ATTR) ?? "",
      replacement: span.textContent ?? "",
      charId: span.getAttribute(RENAME_CHAR_ATTR) ?? "",
      rect: rects[0],
    };
  }

  function processContentHover(e: MouseEvent) {
    // Frozen on whatever was being edited when editing started (see
    // enterEditMode/endEditMode) — the highlight is meant to stay put on the
    // thing actually being edited, not jump to wherever the mouse passes
    // next (e.g. over the floating toolbar).
    if (editingRef) return;
    if (!showModViz || !contentEl || !viewerFrameEl) return;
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
    // Every paragraph in the whole chapter is checked here, not just the
    // current page's — translateX only shifts X, so an earlier (or later)
    // page's paragraph can easily share this exact Y range off-screen, and
    // since it's checked in document order, it would win over the actual
    // on-screen one every time it comes first. Confirmed as the cause of
    // paragraph hover being reliable on page 1 (nothing precedes it to
    // wrongly match first) but increasingly broken on page 2+ (more
    // off-screen candidates ahead of the real one in document order). An X
    // bounds check, exactly like lineRects' cross-page filtering, is needed
    // here too.
    for (const candidate of contentEl.querySelectorAll(`[${PARAGRAPH_REF_ATTR}]`)) {
      for (const rect of candidate.getClientRects()) {
        const centerX = rect.left + rect.width / 2;
        if (centerX < viewerRect.left || centerX > viewerRect.right) continue;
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
    // Not an immediate clear: the tooltip (position: fixed, higher
    // z-index) visually overlaps part of viewer-frame despite being its
    // sibling in the DOM, not a descendant — so moving the mouse onto the
    // tooltip itself fires *this* mouseleave too (viewer-frame is no
    // longer the topmost thing under the cursor, even though the cursor
    // never left its geometric bounds). Clearing renameTooltip here
    // unconditionally defeated processRenameHover's own grace timer
    // entirely, closing the tooltip the instant the mouse reached for its
    // "Open in Characters" link. Starting the same grace timer here
    // instead gives the tooltip's onmouseenter a chance to cancel it.
    if (!tooltipClearTimer) {
      tooltipClearTimer = setTimeout(() => {
        renameTooltip = undefined;
        tooltipClearTimer = undefined;
      }, 400);
    }
  }

  function handleContentClick(e: MouseEvent) {
    // While already editing, a click just repositions the caret — contenteditable
    // handles that natively; re-running enterEditMode on it would stomp
    // editingOriginalText with whatever's been typed so far.
    if (editingElement) return;
    if (!authorMode || !showModViz || !hoverInfo || !hoveredElement) return;
    enterEditMode(hoverInfo.kind, hoveredElement, e.clientX, e.clientY);
  }

  function normalizeDisplayText(text: string): string {
    return text.replace(/\s+/g, " ").trim();
  }

  function enterEditMode(kind: "sentence" | "paragraph", el: Element, clickX?: number, clickY?: number) {
    const refAttr = kind === "sentence" ? SENTENCE_REF_ATTR : PARAGRAPH_REF_ATTR;
    const hashAttr = kind === "sentence" ? SENTENCE_HASH_ATTR : PARAGRAPH_HASH_ATTR;
    const ref = el.getAttribute(refAttr);
    const hash = el.getAttribute(hashAttr);
    if (!ref || !hash) return;

    editingKind = kind;
    editingRef = ref;
    editingHash = hash;
    editingElement = el;
    // Snapshot the "as seen" HTML (for cancelEdit's revert) *before*
    // un-renaming — cancelling should bring back whatever was actually on
    // screen, renamed names included. Un-rename happens on the live
    // element right after, so everything read below (editingOriginalText,
    // editingOriginalSentences) reflects the real underlying name, never
    // the substitution — editing always operates on true original text,
    // never on a display-time rename (see applyCharacterRenames/
    // revertRenameDisplay in $lib/mod/rename.ts).
    editingOriginalHTML = el.innerHTML;
    revertRenameDisplay(el);
    editingOriginalText = normalizeDisplayText(el.textContent ?? "");
    editingOriginalSentences =
      kind === "paragraph"
        ? (currentLocated.find((p) => p.ref === ref)?.sentences.map((s) => ({
            ref: s.ref,
            hash: s.hash,
            text: normalizeDisplayText(s.element.textContent ?? ""),
          })) ?? [])
        : [];
    updateEditingToolbarRect();
    // Drops el's own orange "changed" outline (if it already had one from a
    // prior edit) now that editingElement excludes it there too — otherwise
    // it'd stack with the red "editing" outline below.
    updateChangedHighlights();
    // hoverPathD/hoverKind are left exactly as they were (see the
    // editingRef freeze in processContentHover) — the highlight around
    // what's being edited is meant to stay put, not disappear.

    const htmlEl = el as HTMLElement;
    htmlEl.contentEditable = "true";
    htmlEl.spellcheck = false;
    htmlEl.addEventListener("blur", handleEditBlur);
    htmlEl.addEventListener("keydown", handleEditKeydown);
    htmlEl.addEventListener("input", handleEditInput);

    // No tick() needed here — htmlEl is a real, already-rendered DOM node
    // (not something Svelte still has to mount), so toggling
    // contentEditable and focusing it can both happen synchronously.
    htmlEl.focus();
    // Places the caret exactly where the click landed (like a word
    // processor) instead of wherever contenteditable's focus() default
    // would put it. caretRangeFromPoint is WebKit's own API — this is a
    // WebKitGTK webview — so it's reliably available here even though
    // it's non-standard elsewhere.
    if (clickX !== undefined && clickY !== undefined) {
      const doc = htmlEl.ownerDocument as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };
      const range = doc.caretRangeFromPoint?.(clickX, clickY);
      if (range) {
        const sel = doc.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    }
  }

  // Positions the floating Delete/Cancel toolbar just above the edited
  // text's own first line, using that line's own rect directly (not
  // boundingRect's merged box, which would snap to the column's left edge
  // for any text wrapping past one line) — called again on every input so
  // the toolbar tracks a paragraph that grows/shrinks across lines as it's
  // edited.
  function updateEditingToolbarRect() {
    if (!editingElement) {
      editingRect = undefined;
      return;
    }
    editingRect = lineRects(editingElement)[0];
  }

  function handleEditInput() {
    updateEditingToolbarRect();
    // The outline (hoverPathD) was frozen in place at the shape it had when
    // editing started (see processContentHover's editingRef guard) — without
    // this it stays at that stale size/position as the text reflows while
    // typing, drifting away from the text it's supposed to be outlining.
    if (editingKind && editingElement) setHover(editingKind, editingElement);
  }

  function endEditMode() {
    if (editingElement) {
      const htmlEl = editingElement as HTMLElement;
      // Listeners removed *before* turning contentEditable off: toggling it
      // off while still focused can fire a real, synchronous blur right on
      // this next line — with handleEditBlur still attached, that blur
      // re-entered confirmEdit on every call to endEditMode, cancelEdit's
      // included. Harmless when editingOriginalHTML and editingOriginalText
      // described the same text (confirmEdit's next === original check
      // caught it) — but cancelEdit restores editingOriginalHTML, which can
      // carry a renamed character's display text (see enterEditMode), while
      // editingOriginalText is always the true original — so this
      // self-triggered confirmEdit found a real difference and silently
      // saved the renamed text as a brand new sentence replacement right
      // after the user hit Escape to cancel.
      htmlEl.removeEventListener("blur", handleEditBlur);
      htmlEl.removeEventListener("keydown", handleEditKeydown);
      htmlEl.removeEventListener("input", handleEditInput);
      htmlEl.contentEditable = "false";
    }
    editingKind = undefined;
    editingRef = "";
    editingHash = "";
    editingElement = undefined;
    editingOriginalText = "";
    editingOriginalHTML = "";
    editingRect = undefined;
    // The frozen highlight (see processContentHover) only needs an explicit
    // clear on the cancel path — a successful edit reloads the chapter
    // wholesale right after this, which clears it as part of that anyway.
    // The next real mousemove re-establishes it fresh regardless.
    clearHover();
    // Restores the element's own orange "changed" outline, now that
    // editingElement no longer excludes it — matters on the cancel path,
    // where the element can still carry data-bookmod-changed from an
    // earlier edit; a successful confirm reloads the chapter right after
    // this anyway, which recomputes it fresh regardless.
    updateChangedHighlights();
  }

  function cancelEdit() {
    // Editing the real element directly means an abandoned edit has to be
    // reverted explicitly — there's no separate overlay copy that can just
    // be thrown away, the on-screen text *is* the live DOM content. Restored
    // via innerHTML, not textContent: textContent would collapse the
    // element down to one plain text node, destroying any sentence <span>s
    // (and their own data-bookmod-changed tags from an earlier edit) nested
    // inside it.
    if (editingElement) editingElement.innerHTML = editingOriginalHTML;
    endEditMode();
  }

  function handleEditBlur() {
    void confirmEdit();
  }

  // Shared tail of every draft-mod mutation (sentence/paragraph edits below,
  // and CharacterPanel's add/edit/delete via saveCharacters): update
  // draftMod, propagate into activeMods, write to disk, then force a fresh
  // chapter re-render so the change (structural or a rename) shows
  // immediately.
  async function persistDraftMod(updatedMod: BookMod) {
    if (!draftModPath) return;
    draftMod = updatedMod;
    // Matched by meta.id, not by object identity (`===`): draftMod and
    // activeMods are both $state, and Svelte 5's reactivity proxies objects
    // as they're assigned into a $state container — draftMod's own proxy
    // and the (separately proxied) copy of the same mod living inside
    // activeMods are not guaranteed to be reference-equal even though they
    // started life as the same object. A `===` match here silently found
    // nothing, so activeMods never actually picked up the edit — the next
    // chapter reload re-applied the *old* mod, which looked like the edit
    // had reverted even though it both typed and saved correctly.
    activeMods = activeMods.map((m) => (m.meta.id === updatedMod.meta.id ? updatedMod : m));

    try {
      await writeTextFile(draftModPath, JSON.stringify(updatedMod, null, 2));
    } catch (e) {
      modStatus = `Failed to save mod: ${e instanceof Error ? e.message : String(e)}`;
    }

    // Forces a fresh re-apply of activeMods (and character renames) against
    // the current chapter so the change shows immediately.
    currentSpineIndex = -1;
    await goToChapter(currentChapterIndex);
  }

  async function saveCharacters(characters: BookModCharacter[]) {
    if (!draftMod) return;
    await persistDraftMod({ ...draftMod, characters });
  }

  async function scanCharacterAppearances(character: BookModCharacter): Promise<AliasAppearance[]> {
    if (!book) return [];
    const aliases = character.aliases.map((a) => a.original).filter(Boolean);
    return scanBookForAliases(book, flatChapters, aliases);
  }

  // Navigates to an appearance's chapter and page, then briefly flashes the
  // same sentence-hover outline setHover already draws for author mode —
  // reused as-is rather than building a second highlight mechanism, since
  // setHover itself doesn't require showModViz (only its *callers*, like
  // processContentHover, gate on that).
  async function jumpToAppearance(appearance: AliasAppearance) {
    await goToChapter(appearance.chapterIndex);
    const sentenceEl = currentLocated
      .flatMap((p) => p.sentences)
      .find((s) => s.ref === appearance.ref)?.element;
    if (!sentenceEl) return;
    goToPageInChapter(pageIndexForElement(sentenceEl) ?? currentPageInChapter);
    setHover("sentence", sentenceEl);
  }

  async function confirmEdit() {
    if (!editingKind || !editingRef || !draftMod || !draftModPath || !editingElement) {
      endEditMode();
      return;
    }
    const original = editingOriginalText;
    const next = normalizeDisplayText(editingElement.textContent ?? "");
    if (next === original) {
      endEditMode();
      return;
    }

    let newChanges: BookModChange[];
    if (editingKind === "paragraph" && next.length > 0) {
      // A whole-paragraph *rewrite* has to come in as discrete sentence-
      // level ops (a paragraph-level ref only supports whole-paragraph
      // deletion — see apply.ts) — reconcileParagraphEdit diffs the
      // paragraph's own sentence list against the rewritten text to work
      // out which sentences actually changed.
      newChanges = reconcileParagraphEdit(editingOriginalSentences, next);
      if (newChanges.length === 0) {
        // The diff found nothing to express as a change (e.g. the only
        // difference was something reconcileParagraphEdit can't anchor,
        // like text inserted before the very first sentence) — nothing to
        // save, same as the next === original case above.
        endEditMode();
        return;
      }
    } else {
      // Sentence edit, or a whole-paragraph deletion (content: null) —
      // both are already a single ref/content pair, no reconciliation
      // needed.
      newChanges = [{ ref: editingRef, hash: editingHash, content: next.length > 0 ? next : null }];
    }

    const touchedRefs = new Set(newChanges.map((c) => c.ref));
    const changes = draftMod.changes.filter((c) => !touchedRefs.has(c.ref));
    changes.push(...newChanges);
    const updatedMod: BookMod = { ...draftMod, changes };

    // Ends editing (and un-freezes hover tracking — see processContentHover)
    // synchronously, before any await below runs — otherwise a click landing
    // while the save/reload is still in flight would see the stale frozen
    // hoverInfo/hoveredElement from the edit that just finished and
    // immediately re-enter edit mode on it.
    endEditMode();
    await persistDraftMod(updatedMod);
  }

  function handleEditKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEdit();
    } else if (e.key === "Enter" && !e.shiftKey) {
      // Confirms for both sentence and paragraph edits — a plain line break
      // inside a paragraph would really mean "split this into a new
      // paragraph" (a "+k" paragraph insert), not a soft wrap within it, so
      // there's no sense in which Enter should just insert text here.
      e.preventDefault();
      (editingElement as HTMLElement)?.blur();
    }
    // Shift+Enter: left as the browser's default line-break insertion for
    // now — earmarked as the future trigger for that actual paragraph
    // split, not yet built.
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
    updateChangedHighlights();
  }

  // Which page (within the currently loaded spine file) a flat chapter's own
  // anchor element falls on — found by comparing its rendered position
  // against contentEl's own, not by resetting any transform first: whatever
  // transform contentEl currently carries (left over from whichever page was
  // showing before) shifts both rects by the exact same amount, so the
  // difference between them stays correct regardless. Returns undefined for
  // a chapter with no anchor (its own entry pointed at the start of a spine
  // file, not partway into one) — page 0 is already correct for that case.
  function pageIndexForAnchor(anchorId: string | undefined): number | undefined {
    if (!anchorId || !contentEl) return undefined;
    let el: Element | null;
    try {
      el = contentEl.querySelector(`#${CSS.escape(anchorId)}`);
    } catch {
      return undefined;
    }
    if (!el) return undefined;
    return pageIndexForElement(el);
  }

  // Same geometry trick as pageIndexForAnchor (comparing a rendered
  // element's position against contentEl's own, regardless of whatever
  // transform contentEl currently carries — see goToPageInChapter), just
  // generalized to any element rather than one found by anchor id. Used by
  // jumpToAppearance to land on whichever page a found sentence is on.
  function pageIndexForElement(el: Element): number | undefined {
    if (!contentEl) return undefined;
    const contentRect = contentEl.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    return Math.max(0, Math.floor((elRect.left - contentRect.left) / pageStep()));
  }

  // "Last page of this chapter" for backward (prev()) navigation across a
  // chapter boundary — turning a page backward should land on the last page
  // of whatever came before, not jump all the way back to its first page.
  // When another flat chapter follows this one in the same spine file, that
  // means the page just before *its* anchor, not the whole file's last page
  // (several chapters can share one file — the file's own last page is only
  // the right answer for whichever chapter is actually last in it).
  function lastPageForFlatChapter(flatIndex: number, totalPages: number): number {
    const entry = flatChapters[flatIndex];
    const next = flatChapters[flatIndex + 1];
    if (entry && next && next.spineIndex === entry.spineIndex) {
      const nextPage = pageIndexForAnchor(next.anchorId);
      if (nextPage !== undefined) return Math.max(0, nextPage - 1);
    }
    return Math.max(0, totalPages - 1);
  }

  async function goToChapter(index: number, opts?: { toLastPage?: boolean }) {
    if (!book || !contentEl) return;
    const clamped = Math.max(0, Math.min(totalChapters - 1, index));
    const entry = flatChapters[clamped];
    if (!entry) return;

    // Several flat chapters can share one spine file (see flattenToc) — if
    // the one we're already showing is it, there's real content to jump
    // within already, no reload/re-wrap/re-paginate needed at all.
    if (entry.spineIndex === currentSpineIndex) {
      currentChapterIndex = clamped;
      clearHover();
      const targetPage = opts?.toLastPage
        ? lastPageForFlatChapter(clamped, totalPagesInChapter)
        : (pageIndexForAnchor(entry.anchorId) ?? 0);
      goToPageInChapter(targetPage);
      if (currentBook) {
        void updateBook(currentBook.id, { lastChapterIndex: clamped });
      }
      return;
    }

    const chapter = await loadChapter(book, entry.spineIndex);
    contentEl.innerHTML = chapter.bodyHtml;
    currentChapterIndex = clamped;
    currentSpineIndex = entry.spineIndex;
    applyTheme();
    // Both overlays' rects are plain viewport coordinates, not tied to any
    // element that gets wiped by the innerHTML replacement above — without
    // this, a stale highlight could keep floating over the new chapter's
    // content until the next mousemove/page-turn happens to update it.
    clearHover();
    changedPathD = "";

    // Column layout needs a layout pass before clientWidth/scrollWidth are
    // meaningful — tick() flushes Svelte's own updates, but the actual CSS
    // column reflow happens on the browser's own next frame.
    await tick();
    await new Promise((resolve) => requestAnimationFrame(resolve));

    const boundaries: ChapterBoundary[] = flatChapters
      .map((c, i) => ({ chapterIndex: i, spineIndex: c.spineIndex, anchorId: c.anchorId }))
      .filter((c) => c.spineIndex === entry.spineIndex);
    const located = locateChapter(contentEl, boundaries);
    currentLocated = located;
    const sentenceCount = located.reduce((n, p) => n + p.sentences.length, 0);
    const chapterCounts = new Map<string, number>();
    for (const p of located) {
      const ch = p.ref.split(":")[0];
      chapterCounts.set(ch, (chapterCounts.get(ch) ?? 0) + 1);
    }
    const breakdown = Array.from(chapterCounts.entries())
      .map(([ch, n]) => `${ch}:${n}p`)
      .join(" ");
    debugDiag = `chapter ${clamped}: ${located.length} paragraphs, ${sentenceCount} sentences located [${breakdown}]`;

    applyActiveMods(located);
    // After structural changes, not before: a replaced/inserted sentence's
    // new text should get renamed too, same as original text would.
    applyCharacterRenames(contentEl, activeCharacters);

    const total = paginateChapter();
    const targetPage = opts?.toLastPage
      ? lastPageForFlatChapter(clamped, total)
      : (pageIndexForAnchor(entry.anchorId) ?? 0);
    goToPageInChapter(targetPage);

    if (currentBook) {
      void updateBook(currentBook.id, { lastChapterIndex: clamped });
    }
  }

  // Reads each stored mod's file fresh off disk (same reference-not-embed
  // approach as the book's own filePath) and sets activeMods from them.
  // Entries that fail to read/parse are skipped rather than blocking the
  // rest of the book's mods, or the book itself, from loading.
  async function loadStoredMods(mods: StoredMod[]): Promise<void> {
    const loaded: BookMod[] = [];
    for (const stored of mods) {
      try {
        const bytes = await readFile(stored.path);
        const mod = JSON.parse(new TextDecoder().decode(bytes)) as BookMod;
        if (mod.meta?.id && Array.isArray(mod.changes)) loaded.push(mod);
      } catch {
        // Skip a mod file that's gone missing or no longer parses — the
        // book should still open with whatever mods did load.
      }
    }
    activeMods = loaded;
  }

  async function openBookForReading(
    bytes: Uint8Array,
    startChapter?: number,
    mods?: StoredMod[],
    extraMods?: BookMod[],
  ) {
    book?.destroy();
    activeMods = [];
    modStatus = "";
    if (mods && mods.length > 0) await loadStoredMods(mods);
    // Already-in-memory mods (currently just a draft being authored — see
    // createMod/editMod) layered on top of whatever the book's own saved
    // mod list loaded above, rather than replacing it.
    if (extraMods && extraMods.length > 0) activeMods = [...activeMods, ...extraMods];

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
    flatChapters = flattenToc(navigation.toc, book);
    totalChapters = flatChapters.length;
    currentSpineIndex = -1;
    chapterLengths = [];
    // Fire-and-forget: the progress bar just falls back to equal-width
    // segments (see segmentFlexGrow) until this resolves, rather than
    // blocking the reader opening on measuring every chapter up front.
    void getChapterLengths(book, flatChapters).then((lengths) => {
      chapterLengths = lengths;
    });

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
      await openBookForReading(bytes, entry.lastChapterIndex, entry.mods);
    } catch {
      error = `Couldn't open "${entry.title}" — the file may have been moved or deleted:\n${entry.filePath}`;
      missingBook = entry;
    } finally {
      loading = false;
    }
  }

  // "Create Mod": prompts for a save location up front (the filename chosen
  // there becomes the mod's id/name — no separate naming step) and writes
  // an empty .bookmod immediately, so a real file exists on disk before a
  // single change has been made. Stays on the library page — it lands in
  // the book's mod list (same as loadModFile's result) rather than jumping
  // straight into authoring it; see editMod for actually opening it to edit.
  async function createMod(entry: BookEntry) {
    error = "";
    const slug =
      entry.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "mod";
    const path = await save({
      title: "Save new mod as",
      defaultPath: `${slug}.bookmod`,
      filters: [{ name: "BookMod", extensions: ["bookmod"] }],
    });
    if (!path) return;

    const fileName = (path.split(/[/\\]/).pop() ?? "mod").replace(/\.bookmod$/i, "");
    const mod: BookMod = {
      schema: "1.0",
      splitter: "1.0",
      meta: { id: fileName, name: fileName },
      target: { title: entry.title, author: entry.author || undefined },
      changes: [],
    };

    try {
      await writeTextFile(path, JSON.stringify(mod, null, 2));
    } catch (e) {
      error = `Failed to create mod file: ${e instanceof Error ? e.message : String(e)}`;
      return;
    }

    await attachModToBook(entry, path, mod.meta.name);
  }

  // The mod list's pencil/edit button: opens `entry` in author mode with
  // `stored` as the actively-editable draft. The book's *other* saved mods
  // (if any) still load normally via loadStoredMods, same as "Read" — only
  // `stored` itself is excluded from that pass and loaded as the draft
  // instead, so it isn't read from disk twice into two separate copies.
  async function editMod(entry: BookEntry, stored: StoredMod) {
    error = "";
    let mod: BookMod;
    try {
      const bytes = await readFile(stored.path);
      mod = JSON.parse(new TextDecoder().decode(bytes)) as BookMod;
      if (!mod.meta?.id || !Array.isArray(mod.changes)) {
        error = "That mod file doesn't look valid anymore — missing meta.id or changes.";
        return;
      }
    } catch (e) {
      error = `Failed to open mod file: ${e instanceof Error ? e.message : String(e)}`;
      return;
    }

    draftMod = mod;
    draftModPath = stored.path;
    authorMode = true;
    showModViz = true;

    missingBook = undefined;
    loading = true;
    try {
      const bytes = await readFile(entry.filePath);
      currentBook = entry;
      const otherMods = (entry.mods ?? []).filter((m) => m.path !== stored.path);
      await openBookForReading(bytes, entry.lastChapterIndex, otherMods, [mod]);
    } catch {
      error = `Couldn't open "${entry.title}" — the file may have been moved or deleted:\n${entry.filePath}`;
      missingBook = entry;
      authorMode = false;
      draftMod = undefined;
      draftModPath = undefined;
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
    const returningToId = currentBook?.id;
    cancelEdit();
    // Nothing to attach here anymore — a mod being authored is already in
    // entry.mods by construction (createMod adds it there before editMod
    // ever opens it), and every edit was already persisted to disk as it
    // was made (see confirmEdit).
    authorMode = false;
    draftMod = undefined;
    draftModPath = undefined;

    book?.destroy();
    book = undefined;
    currentBook = undefined;
    toc = [];
    flatChapters = [];
    showToc = false;
    showSettings = false;
    totalChapters = 0;
    currentSpineIndex = -1;
    chapterLengths = [];
    currentChapterIndex = 0;
    view = "library";
    books = await listBooks();
    // Keep the details panel open on the book just read, refreshed from the
    // reloaded list (lastChapterIndex, or anything changed via the details
    // panel's own mod list while reading, may be stale on the old reference).
    if (returningToId) selectedBook = books.find((b) => b.id === returningToId) ?? selectedBook;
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
    if (selectedBook?.id === entry.id) selectedBook = undefined;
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
    const flatIndex = flatChapters.findIndex((c) => c.href === href);
    if (flatIndex >= 0) void goToChapter(flatIndex);
    showToc = false;
  }

  function closeOverlays() {
    showToc = false;
    showSettings = false;
    showCharacters = false;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (view !== "reader") return;
    // Actively editing (see enterEditMode) — arrow keys move the text
    // cursor, not the page; handleEditKeydown (bound directly on the
    // edited element) owns Escape/Enter for that case instead.
    if (editingElement) return;
    if (e.key === "Escape") {
      if (showToc || showSettings || showCharacters) closeOverlays();
      return;
    }
    if (showToc || showSettings || showCharacters) return;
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
      <button data-testid="import-book" onclick={importBook} disabled={loading}>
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

    <div class="library-body">
      <div class="library-grid">
        {#each books as entry (entry.id)}
          <div class="book-tile">
            <button
              class="tile-open"
              class:selected={selectedBook?.id === entry.id}
              data-testid="book-tile"
              onclick={() => (selectedBook = selectedBook?.id === entry.id ? undefined : entry)}
            >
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

      {#if selectedBook}
        <div class="book-details">
          <button class="details-close" onclick={() => (selectedBook = undefined)} aria-label="Close details">
            &times;
          </button>
          {#if selectedBook.coverDataUrl}
            <img src={selectedBook.coverDataUrl} alt={selectedBook.title} class="details-cover" />
          {:else}
            <div class="details-cover placeholder">{selectedBook.title}</div>
          {/if}
          <h2 class="details-title">{selectedBook.title}</h2>
          {#if selectedBook.author}
            <p class="details-author">{selectedBook.author}</p>
          {/if}
          <button class="details-read" data-testid="read-book" onclick={() => openEntry(selectedBook!)} disabled={loading}>
            {loading ? "Opening..." : "Read"}
          </button>

          <div class="details-mods">
            <div class="details-mods-header">
              <span>Mods</span>
              <div class="details-mods-actions">
                <button data-testid="load-mod" onclick={() => loadModFile(selectedBook!)}>Load Mod</button>
                <button data-testid="create-mod" onclick={() => createMod(selectedBook!)}>Create Mod</button>
              </div>
            </div>
            {#if selectedBook.mods && selectedBook.mods.length > 0}
              <ul class="mod-list">
                {#each selectedBook.mods as mod (mod.path)}
                  <li>
                    <span class="mod-name" data-testid="mod-list-name">{mod.name}</span>
                    <button
                      class="mod-edit"
                      data-testid="mod-list-edit"
                      onclick={() => editMod(selectedBook!, mod)}
                      aria-label={`Edit ${mod.name}`}
                      disabled={loading}
                    >
                      &#9998;
                    </button>
                    <button
                      class="mod-remove"
                      data-testid="mod-list-remove"
                      onclick={() => removeModFromBook(selectedBook!, mod.path)}
                      aria-label={`Remove ${mod.name}`}
                    >
                      &times;
                    </button>
                  </li>
                {/each}
              </ul>
            {:else}
              <p class="mod-empty">No mods added yet.</p>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  {:else}
    <header>
      <button data-testid="back-to-library" onclick={backToLibrary}>&larr; Library</button>
      <button
        class:active={showToc}
        onclick={() => (showToc = !showToc)}
        disabled={toc.length === 0}
      >
        Contents
      </button>
      <span class="meta">{title}{author ? ` — ${author}` : ""}</span>
      {#if authorMode}
        <span class="author-badge">Authoring: {draftMod?.meta.name}</span>
      {/if}
      <button
        class:active={showModViz}
        data-testid="mod-view-toggle"
        onclick={() => {
          showModViz = !showModViz;
          updateChangedHighlights();
        }}
      >
        Mod View
      </button>
      <button class:active={showSettings} onclick={() => (showSettings = !showSettings)}>
        Aa
      </button>
      {#if authorMode}
        <button
          class:active={showCharacters}
          data-testid="characters-toggle"
          onclick={() => (showCharacters = !showCharacters)}
        >
          Characters
        </button>
      {/if}
    </header>

    {#if error}
      <p class="error">{error}</p>
    {/if}
  {/if}

  <div class="reader-body" class:hidden={view !== "reader"}>
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- Mouse-hover-driven by nature (same as the existing mousemove/
         mouseleave handlers above): what a click edits depends entirely on
         which sentence/paragraph the mouse was already hovering (showModViz/
         processContentHover), so there's no independent keyboard equivalent
         to wire up here — a keyboard user would have no way to pick a
         target in the first place. -->
    <div
      class="viewer-frame"
      role="document"
      data-testid="viewer-frame"
      bind:this={viewerFrameEl}
      onmousemove={handleContentMouseMove}
      onmouseleave={handleContentMouseLeave}
      onclick={handleContentClick}
    >
      <div
        class="viewer"
        class:mod-viz={showModViz}
        data-testid="viewer-content"
        bind:this={contentEl}
      ></div>
    </div>

    {#if changedPathD}
      <svg class="hover-overlay">
        <path d={changedPathD} class="changed" />
      </svg>
    {/if}

    {#if hoverPathD}
      <svg class="hover-overlay">
        <path
          d={hoverPathD}
          class:sentence={hoverKind === "sentence"}
          class:paragraph={hoverKind === "paragraph"}
          class:editing={!!editingElement}
        />
      </svg>
    {/if}

    {#if renameTooltip}
      <div
        class="rename-tooltip"
        role="tooltip"
        style:top={`${renameTooltip.rect.top - 8}px`}
        style:left={`${renameTooltip.rect.left}px`}
        onmouseenter={() => {
          if (tooltipClearTimer) {
            clearTimeout(tooltipClearTimer);
            tooltipClearTimer = undefined;
          }
        }}
        onmouseleave={() => (renameTooltip = undefined)}
      >
        <span class="rename-tooltip-label">{renameTooltip.original} &rarr; {renameTooltip.replacement}</span>
        {#if authorMode}
          <button
            class="rename-tooltip-link"
            onmousedown={(e) => e.preventDefault()}
            onclick={() => {
              characterPanelTarget = renameTooltip?.charId;
              showCharacters = true;
              renameTooltip = undefined;
            }}
          >
            Open in Characters
          </button>
        {/if}
      </div>
    {/if}

    {#if editingRect}
      <div
        class="edit-toolbar"
        style:top={`${editingRect.top - 36}px`}
        style:left={`${editingRect.left}px`}
      >
        <button
          onmousedown={(e) => e.preventDefault()}
          onclick={() => {
            if (editingElement) editingElement.textContent = "";
            void confirmEdit();
          }}
        >
          Delete
        </button>
        <button onmousedown={(e) => e.preventDefault()} onclick={cancelEdit}>Cancel</button>
      </div>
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
      <button
        class="progress-bar"
        onclick={toggleProgressView}
        aria-label={progressView === "chapter" ? "Show overall book progress" : "Show per-chapter progress"}
      >
        {#if progressView === "chapter"}
          <div class="progress-track progress-track-single">
            <div class="progress-fill" style:width={`${segmentFill(currentChapterIndex) * 100}%`}></div>
          </div>
        {:else}
          <div class="progress-track">
            {#each Array.from({ length: progress.totalChapters }) as _, i (i)}
              <div
                class="progress-segment"
                class:current={i === currentChapterIndex}
                style:flex-grow={segmentFlexGrow(i)}
              >
                <div class="progress-fill" style:width={`${segmentFill(i) * 100}%`}></div>
              </div>
            {/each}
          </div>
        {/if}
        <span class="progress-label">
          {#if progressView === "chapter"}
            Chapter {progress.chapter} of {progress.totalChapters}
            &middot; page {progress.page} of {progress.totalPages}
          {:else}
            Chapter {progress.chapter} of {progress.totalChapters}
            {#if overallPageEstimate}
              &middot; page {overallPageEstimate.currentPage} of {overallPageEstimate.totalPages}
            {/if}
            &middot; {Math.round(overallProgress * 100)}%
          {/if}
        </span>
      </button>
    {/if}

    {#if showToc || showSettings || showCharacters}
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

    {#if showCharacters && draftMod}
      <div
        class="characters-panel"
        transition:fly={{ x: 280, duration: 160, easing: cubicOut }}
      >
        <CharacterPanel
          characters={draftMod.characters ?? []}
          openCharacterId={characterPanelTarget}
          onSave={saveCharacters}
          onClose={() => {
            showCharacters = false;
            characterPanelTarget = undefined;
          }}
          onScanAppearances={scanCharacterAppearances}
          onJumpTo={jumpToAppearance}
        />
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
      {#if modStatus}
        <span class="debug-mod-status">{modStatus}</span>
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

  .author-badge {
    flex-shrink: 0;
    font-size: var(--text-sm);
    font-weight: 600;
    color: #f97316;
    border: 1px solid #f97316;
    border-radius: var(--radius-sm);
    padding: var(--space-1) var(--space-2);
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

  .library-body {
    flex: 1;
    min-height: 0;
    display: flex;
  }

  .library-grid {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-wrap: wrap;
    align-content: start;
    gap: var(--space-5);
    padding: var(--space-5);
  }

  .tile-open.selected .cover {
    box-shadow:
      0 0 0 2px var(--color-accent),
      var(--shadow-panel);
  }

  .book-details {
    position: relative;
    flex-shrink: 0;
    width: 260px;
    overflow-y: auto;
    padding: var(--space-5);
    border-left: 1px solid var(--color-border);
    background: var(--color-surface);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-2);
  }

  .details-close {
    position: absolute;
    top: var(--space-3);
    right: var(--space-3);
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    line-height: 1;
    font-size: 1rem;
    border-radius: 50%;
  }

  .details-cover {
    width: 160px;
    height: 230px;
    object-fit: cover;
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-panel);
    background: var(--color-surface-raised);
  }

  .details-cover.placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-2);
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    text-align: center;
  }

  .details-title {
    font-size: var(--text-base);
    text-align: center;
    margin: var(--space-2) 0 0;
  }

  .details-author {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    text-align: center;
    margin: 0;
  }

  .details-read {
    width: 100%;
    margin-top: var(--space-2);
    font-weight: 600;
  }

  .details-mods {
    width: 100%;
    margin-top: var(--space-4);
    padding-top: var(--space-4);
    border-top: 1px solid var(--color-border);
  }

  .details-mods-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    margin-bottom: var(--space-2);
  }

  .details-mods-header span {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
  }

  .details-mods-actions {
    display: flex;
    gap: var(--space-1);
  }

  .details-mods-actions button {
    font-size: var(--text-sm);
    padding: var(--space-1) var(--space-2);
  }

  .mod-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .mod-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--color-surface-raised);
  }

  .mod-name {
    flex: 1;
    min-width: 0;
    font-size: var(--text-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mod-edit,
  .mod-remove {
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    line-height: 1;
    font-size: 0.7rem;
    border-radius: 50%;
  }

  .mod-edit:hover {
    border-color: var(--color-accent);
    color: var(--color-accent-text);
  }

  .mod-remove:hover {
    border-color: var(--color-error);
    color: var(--color-error);
  }

  .mod-empty {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    margin: 0;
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
     the whole bug rather than trying to out-guess it.
     Deliberately no will-change: transform on .viewer below, despite it
     being transformed on every page turn — adding it forced pages other
     than the first into a GPU compositing path that rendered washed-out and
     nearly unreadable (text and background both darkened toward each
     other). This app already runs with WEBKIT_DISABLE_COMPOSITING_MODE=1
     (see docs/architecture.md) because this WebKitGTK build's GPU
     compositing is unreliable; will-change is a hint toward exactly the
     kind of layer promotion that setting is there to avoid. */
  .viewer-frame {
    width: 100%;
    height: 100%;
    overflow: hidden;
    box-sizing: border-box;
    position: relative;
    /* Background lives here, not on .viewer: .viewer is what gets
       translateX'd to turn pages, and this WebKitGTK build only paints a
       multicol element's own background-color within its first generated
       column when that element's overflow is visible (needed so transform
       can reveal the later columns at all — see .viewer below) — later
       pages showed through to whatever was behind the app instead of the
       chapter's theme, confirmed via screenshots in two different themes.
       .viewer-frame never transforms and is exactly the size of one page,
       so painting the theme background here instead sidesteps the bug
       entirely: it's always there, full size, regardless of which page
       .viewer's content is currently scrolled to. */
    background: var(--chapter-bg, var(--color-bg));
  }

  .viewer {
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    /* No background here — see .viewer-frame below for why it lives there
       instead. */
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
    color: var(--chapter-color, var(--color-text));
    font-size: var(--chapter-font-size, 100%);
    line-height: 1.6;
  }

  /* An actively-edited sentence/paragraph (see enterEditMode) is made
     contenteditable in place — this strips the browser's own focus ring
     and caret-color override so it reads as plain text, not a form field. */
  .viewer :global([contenteditable="true"]) {
    outline: none;
    caret-color: currentColor;
  }

  /* A renamed character's name (see applyCharacterRenames) always shows the
     replacement, in every view — this cue (what actually marks it as a
     substitution rather than the character's real name) only shows with
     Mod View on, same gating as the orange "changed" sentence highlight. */
  .viewer.mod-viz :global([data-bookmod-renamed]) {
    font-weight: 600;
    color: var(--color-accent-text);
    text-decoration: underline dotted var(--color-accent);
    text-underline-offset: 2px;
    cursor: help;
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

  /* Actively editing (see enterEditMode) — overrides sentence/paragraph's
     own fill/stroke above: no background wash once you're in the text, a
     red outline instead, so "hovering" and "modifying" read as visually
     distinct states. */
  .hover-overlay path.editing {
    fill: none;
    stroke: #ef4444;
    stroke-width: 1.5;
  }

  .hover-overlay path.changed {
    fill: rgba(249, 115, 22, 0.3);
    stroke: #f97316;
    stroke-width: 1.5;
  }

  /* Floats above the edited text (which is now contenteditable in place —
     see enterEditMode) to offer Delete/Cancel without any chrome around
     the text itself. */
  .edit-toolbar {
    position: fixed;
    display: flex;
    gap: var(--space-2);
  }

  .edit-toolbar button {
    font-size: var(--text-sm);
    padding: var(--space-1) var(--space-2);
    box-shadow: var(--shadow-panel);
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
    /* This is a <button> now (clicking anywhere on it, bar or label, toggles
       the view — not just the bar itself), reset back to a plain layout
       box: all: unset first, then the actual layout re-stated after it, so
       those specific properties win back over the reset for this one rule. */
    all: unset;
    cursor: pointer;
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-2) 0 var(--space-1);
  }

  .progress-track {
    display: flex;
    align-items: center;
    width: min(320px, 60%);
    height: 2px;
    gap: 2px;
  }

  .progress-track-single {
    /* No height override here: .progress-track's own base rule already
       gives it a definite 2px (not a percentage), which .progress-segment's
       height: 100% can resolve against directly in segmented mode. Setting
       height: 100% here instead had nothing definite to resolve against
       (the button/flex container around it has auto height, not a fixed
       one), collapsing this track to zero height — an invisible bar. */
    border-radius: var(--radius-sm);
    background: var(--color-border);
    overflow: hidden;
  }

  .progress-segment {
    flex: 1 1 0;
    min-width: 1px;
    height: 100%;
    border-radius: var(--radius-sm);
    background: var(--color-border);
    overflow: hidden;
    /* The current chapter's segment is the only one that isn't simply fully
       lit or fully dark — taller so it's easy to spot which one is
       "in progress" among a long row of otherwise-identical segments. */
    transition: height var(--duration-base) var(--ease-snappy);
  }

  .progress-segment.current {
    height: 4px;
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

  /* Same overlay-panel pattern as .toc-panel, anchored to the opposite
     edge: never reflows the content, slides in from the right instead of
     the left. */
  .characters-panel {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: 320px;
    z-index: 20;
    overflow-y: auto;
    padding: var(--space-4);
    background: var(--color-surface);
    box-shadow: var(--shadow-panel);
  }

  /* Floats entirely above the renamed word's own line (translateY -100%,
     not overlapping it) and is left normally interactive — moving the
     mouse up into it to click "Open in Characters" just stops the
     viewer-frame's own mousemove from firing while over it (a sibling
     element, not a descendant), which leaves renameTooltip exactly as it
     was rather than clearing it, so it doesn't vanish on approach. */
  .rename-tooltip {
    position: fixed;
    transform: translateY(-100%);
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--color-surface);
    box-shadow: var(--shadow-panel);
    font-size: var(--text-sm);
    white-space: nowrap;
    z-index: 30;
  }

  .rename-tooltip-label {
    color: var(--color-text);
  }

  .rename-tooltip-link {
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-sm);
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

  .debug-mod-status {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-accent-text);
    font-size: 0.8em;
  }
</style>
