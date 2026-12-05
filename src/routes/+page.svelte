<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { open } from "@tauri-apps/plugin-dialog";
  import { readFile } from "@tauri-apps/plugin-fs";
  import ePub from "epubjs";
  import type Book from "epubjs/types/book";
  import type Rendition from "epubjs/types/rendition";
  import type { NavItem } from "epubjs/types/navigation";
  import {
    listBooks,
    addBook,
    updateBook,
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

  onMount(async () => {
    books = await listBooks();
    settings = await loadSettings();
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
    rendition.on("relocated", (location: { start: { cfi: string } }) => {
      if (currentBook) {
        void updateBook(currentBook.id, { lastCfi: location.start.cfi });
      }
    });
    applyTheme();
    await rendition.display(startCfi);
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
    view = "library";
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

  onDestroy(() => {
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
        <button class="book-tile" onclick={() => openEntry(entry)}>
          {#if entry.coverDataUrl}
            <img src={entry.coverDataUrl} alt={entry.title} class="cover" />
          {:else}
            <div class="cover placeholder">{entry.title}</div>
          {/if}
          <span class="tile-title">{entry.title}</span>
        </button>
      {/each}
      {#if books.length === 0}
        <p class="empty">No books yet — import an EPUB to get started.</p>
      {/if}
    </div>
  {:else}
    <header>
      <button onclick={backToLibrary}>&larr; Library</button>
      <button onclick={() => (showToc = !showToc)} disabled={toc.length === 0}>
        Contents
      </button>
      <span class="meta">{title}{author ? ` — ${author}` : ""}</span>
      <div class="nav">
        <button onclick={prev}>&larr; Prev</button>
        <button onclick={next}>Next &rarr;</button>
        <button onclick={() => (showSettings = !showSettings)}>Aa</button>
      </div>
    </header>

    {#if error}
      <p class="error">{error}</p>
    {/if}

    {#if showSettings}
      <div class="settings-panel">
        <div class="settings-row">
          <span>Font size</span>
          <button onclick={() => setFontSize(-10)}>A-</button>
          <span>{settings.fontSize}%</span>
          <button onclick={() => setFontSize(10)}>A+</button>
        </div>
        <div class="settings-row">
          <span>Theme</span>
          {#each ["light", "dark", "sepia"] as const as t}
            <button
              class:active={settings.theme === t}
              onclick={() => setTheme(t)}
            >
              {t}
            </button>
          {/each}
        </div>
      </div>
    {/if}
  {/if}

  <div class="reader-body" class:hidden={view !== "reader"}>
    {#if showToc}
      <nav class="toc-panel">
        <TocList items={toc} onSelect={goToTocItem} />
      </nav>
    {/if}
    <div class="viewer" bind:this={viewerEl}></div>
  </div>
</main>

<style>
  :global(html, body) {
    margin: 0;
    height: 100%;
  }

  main {
    display: flex;
    flex-direction: column;
    height: 100vh;
    font-family: Inter, Avenir, Helvetica, Arial, sans-serif;
  }

  header {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid #ddd;
  }

  .meta {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #444;
  }

  .nav {
    display: flex;
    gap: 0.5rem;
  }

  .error {
    color: #b00020;
    padding: 0.5rem 1rem;
    white-space: pre-wrap;
  }

  .error-bar {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding-right: 1rem;
  }

  .error-bar .error {
    flex: 1;
  }

  .empty {
    color: #888;
    padding: 1rem;
  }

  .library-grid {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-wrap: wrap;
    align-content: start;
    gap: 1.25rem;
    padding: 1.25rem;
  }

  .book-tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    width: 140px;
    border: none;
    background: none;
    padding: 0;
    cursor: pointer;
    text-align: center;
  }

  .cover {
    width: 140px;
    height: 200px;
    object-fit: cover;
    border-radius: 4px;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
    background: #eee;
  }

  .cover.placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.5rem;
    font-size: 0.85em;
    color: #555;
    background: #e0e0e0;
  }

  .tile-title {
    font-size: 0.85em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    width: 100%;
  }

  .reader-body {
    flex: 1;
    min-height: 0;
    display: flex;
  }

  .reader-body.hidden {
    display: none;
  }

  .toc-panel {
    width: 240px;
    flex-shrink: 0;
    overflow-y: auto;
    padding: 1rem;
    border-right: 1px solid #ddd;
  }

  .settings-panel {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.75rem 1rem;
    border-bottom: 1px solid #ddd;
  }

  .settings-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .settings-row button.active {
    border-color: #396cd8;
    background: #eaf0fe;
  }

  .viewer {
    flex: 1;
    min-height: 0;
  }

  button {
    border-radius: 6px;
    border: 1px solid #ccc;
    padding: 0.5em 1em;
    font-size: 0.95em;
    background: #fff;
    cursor: pointer;
  }

  button:hover {
    border-color: #396cd8;
  }

  button:disabled {
    opacity: 0.6;
    cursor: default;
  }
</style>
