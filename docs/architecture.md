# BookMod Architecture

## Goal

BookMod is an EPUB reader that will eventually support "mod files" — user-authored,
non-destructive diff/patch instructions that alter the text of a book the reader
already owns. The program never hosts or distributes books or mods; only the reader
and the (future) mod-apply engine are distributed. See project rationale for the legal
reasoning (mods carry no verbatim copyrighted text, same posture as a `.patch` file).

**v1 scope is the reader only.** No mod engine, no authoring UI. The reasoning: the
reader's content-addressing model determines how painless modding is later, so it's
worth getting right before building anything on top of it.

## Shell: Tauri

- Rust backend: file dialogs, reading raw `.epub` bytes off disk, local library
  metadata persistence (app-data-dir), OS integration.
- Frontend: all rendering and reading UI, running in the OS webview.
- Platform note: on Linux this is WebKitGTK (confirmed via `cargo check` pulling in
  `webkit2gtk`). This was the one platform risk worth smoke-testing immediately
  rather than discovering later — confirmed working via `tauri dev` (verified with a
  screenshot of the running window).
- **Linux/Wayland GPU instability (important):** on this dev machine (Hyprland/Wayland),
  WebKitGTK's GPU-accelerated rendering actively destabilized the GPU in real time —
  not just a crash-on-launch, but live graphics corruption affecting other running
  apps (a game running on a separate monitor). This machine already has known GPU/driver
  flakiness independent of BookMod. The first fix tried
  (`WEBKIT_DISABLE_DMABUF_RENDERER=1`, forcing WebKitGTK's older rendering path) only
  resolved a `Failed to create GBM buffer ... Invalid argument` crash on launch — it
  did not stop the GPU instability. Adding `WEBKIT_DISABLE_COMPOSITING_MODE=1`, which
  forces WebKitGTK into fully software-rendered compositing (no GPU use by the webview
  at all), confirmed stable. Both are baked into the `tauri` script in `package.json`.
  **If this surfaces again** (new machine, driver update, or this workaround stops
  being enough), the next step is dropping the embedded webview entirely — the Svelte
  frontend is plain web code and can run as a tab in an already-stable regular browser
  instead of inside Tauri/WebKitGTK, with native packaging revisited later. Full native
  rewrite (no browser engine at all, e.g. GTK4 direct) is the last resort.
- **iframe event dispatch is broken in this webview — architecturally load-bearing,
  not a workaround (important):** while building the dev debug overlay (hover-to-
  inspect segmenter output), discovered that JS event dispatch into an epub.js-managed
  iframe's content document does not work at all here — confirmed across mousemove,
  click, and even epub.js's own internal keydown-forwarding (the same mechanism
  page-turning depended on), using multiple independent attachment methods. Confirmed
  via an isolated test (git stash to the last-committed baseline) that this isn't a
  regression from any BookMod code. Confirmed via a direct test (relaunching with
  `WEBKIT_DISABLE_COMPOSITING_MODE` removed, keeping only the DMABUF fix) that it is
  *not* caused by the GPU-stability workaround above either — event dispatch stayed
  broken with compositing re-enabled. Native engine behavior that doesn't route through
  JS dispatch (text selection, the `:hover` pseudo-class) kept working throughout. This
  is a hard blocker for the planned mod system, which needs real in-place interactivity
  (editable text, custom decorations, click-driven UI) — no amount of polling native
  state substitutes for actual keystroke/click handling. Resolution: **dropped epub.js's
  `Rendition`/iframe rendering entirely** — see below.

## Frontend framework: Svelte (TypeScript)

Compiles away at build time — no virtual DOM, no shipped framework runtime — which
keeps the bundle small and matches Tauri's lightweight-by-default philosophy. Chosen
over Vue/React mainly for lower conceptual overhead.

## EPUB rendering: epub.js for parsing only, custom rendering (no iframe)

An EPUB is a zip of XHTML + CSS + an OPF manifest/spine + a NAV/NCX table of contents.
epub.js's `Book`/`Spine`/`Section` classes handle all of that parsing — zip extraction,
OPF manifest, spine order, NCX/NAV table of contents, and (via `Section.render()`)
asset URL resolution (relative image/CSS paths rewritten to usable URLs) — and that
part is kept; it has nothing to do with the broken piece.

**epub.js's `Rendition` (the iframe-per-section renderer) is not used at all**, because
of the iframe event-dispatch dead end above. Instead, `src/lib/reader/chapterLoader.ts`
calls `section.render(book.load.bind(book))` to get a fully-resolved XHTML string, then
the reader (`src/routes/+page.svelte`) parses that and injects the chapter's body
content directly into a container in the app's own document — no iframe boundary, so
real `mousemove`/`click`/keydown event listeners work normally throughout.

Consequences of that trade, made deliberately rather than discovered the hard way:

- **The book's own CSS is dropped, not applied** — with one narrow, deliberate
  exception. `chapterLoader.ts` never applies the parsed `<head>`'s `<style>`/`<link>`
  tags as styling; our own typography applies instead (see `THEME_COLORS` in
  `src/lib/settings.ts`, applied as CSS variables on the chapter container). The
  exception: `break-before`/`break-after`/`break-inside` (and the older
  `page-break-*` spelling) are pulled out of the book's stylesheets and re-applied as
  inline styles on the matching elements (`collectCssText`/`applyBreakHints` in
  `chapterLoader.ts`, via a throwaway `<style media="not all">` just to get a real
  CSSOM parse of arbitrary selectors). These are how an EPUB author marks "this is
  genuinely a new page" — a title page ending before a table of contents, a chapter
  starting — which plain height-based pagination has no other way to know, since nothing
  in the markup itself distinguishes a conceptual page boundary from any other sibling
  element. Revisit further CSS support later if specific books' formatting turns out to
  matter beyond this (tables, pull quotes, etc.) — not a priority now, since the mod
  system's interactivity needs come first and in the common case plain text is most of
  what a reader needs anyway.
- **Scripts and inline event-handler attributes are always stripped**
  (`chapterLoader.ts`) — there's no iframe sandbox anymore, so a book's embedded
  `<script>` would otherwise run with full access to the app's own document.
- **Pagination is our own**, not epub.js's CSS-column engine. v1 of this is simplest
  possible: one chapter at a time, continuously scrollable, Prev/Next navigate between
  chapters (not sub-chapter pages). Page-level pagination (and matching single/double
  page layout) is a later refinement, not blocking.
- **CFIs are gone.** They were epub.js/iframe-DOM-specific addresses; with no iframe
  and no `Rendition`, there's nothing for them to address into. The reader's own
  "resume where I left off" position is now just the last-opened chapter index
  (`lastChapterIndex`), not sub-chapter-precise yet. Mod anchors never depended on CFIs
  in the first place — see `modding.md`'s `chapter:paragraph:sentence` scheme, which
  this rendering approach actually fits *better*: `locateChapter`
  (`src/lib/mod/locate.ts`) wraps each sentence in a real, addressable
  `<span data-bookmod-sentence-ref>` directly in the app's own document, exactly the
  kind of real DOM node the future interactive mod UI will need to hang behavior off of
  anyway.

Rust reads the file bytes off disk and hands them to the frontend; epub.js parses the
archive/manifest/spine/navigation, and the frontend renders chapters itself from there.

## Data model (v1)

- **Library index**: `{id, title, author, cover, filePath, lastChapterIndex,
  importedAt}` per book. Stored locally (JSON file via `tauri-plugin-store` in the
  app-data-dir).
- **Book files**: referenced by path, not copied into app storage. These are the
  user's own files; no hosting/duplication concern. Need to handle the
  moved/deleted-file case gracefully (re-prompt to relocate) when it comes up.
- **Reading position**: stored as a chapter index, not a CFI or page number (see
  above) — coarser than the old CFI-based position (resumes at the top of the last
  chapter, not the exact scroll offset within it); fine-grained resume is a later
  refinement once sub-chapter position tracking is worth building.

## v1 components

1. **Importer** — file dialog → parse EPUB metadata (title/author/cover) → add to
   library index.
2. **Library view** — grid of imported books with covers, click to open.
3. **Reader view** — chapter rendered directly into the app's own document (no
   iframe), chapter/TOC navigation, persists last chapter index.
4. **Settings** — font size, theme (light/dark/sepia), margin/line-height.

No mod engine, no authoring UI in this phase.

## Dependency note

The Tauri+Svelte scaffold pins `@sveltejs/kit@^2.65.1` / `@sveltejs/adapter-static@^3.0.10`.
`npm audit` flags these for SvelteKit SSR/server-side CVEs (form actions, remote
functions, prerendered cache-control headers). They don't apply here: the app ships via
`adapter-static` with no server ever running in production, and `vite dev` is used
locally only during development. Bumping to the newer SvelteKit major
(`kit@^3`) breaks the config format the Tauri template expects (`svelte.config.js` is no
longer read; config moves into the `sveltekit()` Vite plugin call) — revisit if/when
upgrading becomes worthwhile, not as a reflexive audit-fix.
