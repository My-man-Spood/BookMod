<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { fly } from "svelte/transition";
  import { cubicOut } from "svelte/easing";
  import { open, confirm } from "@tauri-apps/plugin-dialog";
  import { readFile } from "@tauri-apps/plugin-fs";
  import ePub from "epubjs";
  import type Book from "epubjs/types/book";
  import type Rendition from "epubjs/types/rendition";
  import type { NavItem } from "epubjs/types/navigation";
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
    THEME_RULES,
    DEFAULT_SETTINGS,
    type ReaderSettings,
    type ThemeName,
  } from "$lib/settings";

  let viewerEl: HTMLDivElement;
  let book: Book | undefined;
  let rendition: Rendition | undefined;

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
  let progress = $state<{ page: number; total: number; percentage?: number } | undefined>(
    undefined,
  );

  onMount(async () => {
    books = await listBooks();
    settings = await loadSettings();
    window.addEventListener("keydown", handleKeydown);
  });

  function applyTheme() {
    if (!rendition) return;
    for (const [name, rules] of Object.entries(THEME_RULES)) {
      rendition.themes.register(name, rules);
    }
    rendition.themes.select(settings.theme);
    rendition.themes.fontSize(`${settings.fontSize}%`);
  }

  function setTheme(theme: ThemeName) {
    settings = { ...settings, theme };
    void saveSettings(settings);
    rendition?.themes.select(theme);
  }

  function setFontSize(delta: number) {
    const fontSize = Math.min(200, Math.max(70, settings.fontSize + delta));
    settings = { ...settings, fontSize };
    void saveSettings(settings);
    rendition?.themes.fontSize(`${fontSize}%`);
  }

  async function renderBook(bytes: Uint8Array, startCfi?: string) {
    rendition?.destroy();
    book?.destroy();

    book = ePub(bytes.buffer as ArrayBuffer);
    await book.ready;

    const metadata = await book.loaded.metadata;
    title = metadata.title ?? "";
    author = metadata.creator ?? "";

    const navigation = await book.loaded.navigation;
    toc = navigation.toc;

    view = "reader";
    await tick();

    rendition = book.renderTo(viewerEl, {
      width: "100%",
      height: "100%",
    });
    rendition.on("displayerror", (err: unknown) => {
      error = `displayerror: ${err instanceof Error ? err.message : JSON.stringify(err)}`;
    });
    rendition.on(
      "relocated",
      (location: {
        start: { cfi: string; percentage?: number; displayed: { page: number; total: number } };
      }) => {
        if (currentBook) {
          void updateBook(currentBook.id, { lastCfi: location.start.cfi });
        }
        progress = {
          page: location.start.displayed.page,
          total: location.start.displayed.total,
          percentage: location.start.percentage,
        };
      },
    );
    rendition.on("keydown", handleKeydown);
    applyTheme();
    await rendition.display(startCfi);

    // Locations need the whole book parsed once, so the book-wide percentage
    // only becomes available a moment after the first page is displayed —
    // re-report the current position once it's ready to pick it up.
    void book.locations.generate(1024).then(() => {
      rendition?.reportLocation();
    });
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
      await renderBook(bytes);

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
      await renderBook(bytes, entry.lastCfi);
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
    rendition?.destroy();
    book?.destroy();
    rendition = undefined;
    book = undefined;
    currentBook = undefined;
    toc = [];
    showToc = false;
    showSettings = false;
    progress = undefined;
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
    rendition?.next();
  }

  function prev() {
    rendition?.prev();
  }

  function goToTocItem(href: string) {
    rendition?.display(href);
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
    rendition?.destroy();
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
      <button class:active={showSettings} onclick={() => (showSettings = !showSettings)}>
        Aa
      </button>
    </header>

    {#if error}
      <p class="error">{error}</p>
    {/if}
  {/if}

  <div class="reader-body" class:hidden={view !== "reader"}>
    <div class="viewer" bind:this={viewerEl}></div>

    {#if view === "reader"}
      <button class="edge-nav edge-nav-prev" onclick={prev} aria-label="Previous page">
        &larr;
      </button>
      <button class="edge-nav edge-nav-next" onclick={next} aria-label="Next page">
        &rarr;
      </button>
    {/if}

    {#if view === "reader" && progress}
      <div class="progress-bar">
        <div class="progress-track">
          <div class="progress-fill" style:width={`${(progress.percentage ?? 0) * 100}%`}></div>
        </div>
        <span class="progress-label">
          Page {progress.page} of {progress.total}
          {#if progress.percentage !== undefined}
            &middot; {Math.round(progress.percentage * 100)}%
          {/if}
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

  .viewer {
    width: 100%;
    height: 100%;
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
</style>
