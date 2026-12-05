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
  + epub.js frontend is plain web code and can run as a tab in an already-stable
  regular browser instead of inside Tauri/WebKitGTK, with native packaging revisited
  later. Full native rewrite (no browser engine at all, e.g. GTK4 direct) is the last
  resort — it loses epub.js and its CFI model, which is the one piece of this
  architecture worth preserving.

## Frontend framework: Svelte (TypeScript)

Compiles away at build time — no virtual DOM, no shipped framework runtime — which
keeps the bundle small and matches Tauri's lightweight-by-default philosophy. Chosen
over Vue/React mainly for lower conceptual overhead.

## EPUB rendering: epub.js, not hand-rolled

An EPUB is a zip of XHTML + CSS + an OPF manifest/spine + a NAV/NCX table of contents.
Rather than hand-rolling pagination/reflow in Rust or custom JS, the frontend uses
epub.js inside the webview:

- Pagination, reflow across font sizes, embedded fonts, images, RTL/vertical text are
  already handled — these are deep, fiddly problems not worth re-solving.
- epub.js addresses locations in a book via **CFIs (Canonical Fragment Identifiers)**,
  e.g. `epubcfi(/6/14!/4/2/14/1:0)` — stable addresses into the book's DOM that survive
  reflow/font changes.

**Why CFIs matter beyond v1:** a future mod format needs to anchor instructions
("replace this paragraph") at a granularity that survives reflow and (ideally) minor
edition differences. CFIs are exactly that granularity. Building the reader's position
tracking on CFIs now means the mod anchor system later reuses existing infrastructure
instead of requiring a redesign.

Rust reads the file bytes off disk and hands them to the frontend; epub.js does all
parsing/rendering/pagination/TOC/location-tracking from there.

## Data model (v1)

- **Library index**: `{id, title, author, cover, filePath, lastPosition (CFI),
  importedAt}` per book. Stored locally (JSON file or SQLite via
  `tauri-plugin-sql` in the app-data-dir) — decision deferred until the library view
  is built, since v1 will likely only have a handful of entries and either is fine.
- **Book files**: referenced by path, not copied into app storage. These are the
  user's own files; no hosting/duplication concern. Need to handle the
  moved/deleted-file case gracefully (re-prompt to relocate) when it comes up.
- **Reading position**: stored as a CFI, not a page number. Page numbers aren't
  stable across font-size changes; CFIs are, and it's the same addressing scheme the
  mod system will need later.

## v1 components

1. **Importer** — file dialog → parse EPUB metadata (title/author/cover) → add to
   library index.
2. **Library view** — grid of imported books with covers, click to open.
3. **Reader view** — epub.js-rendered content, chapter/TOC navigation, pagination,
   persists last CFI position.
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
