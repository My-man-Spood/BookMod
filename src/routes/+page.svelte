<script lang="ts">
  import { onDestroy } from "svelte";
  import { open } from "@tauri-apps/plugin-dialog";
  import { readFile } from "@tauri-apps/plugin-fs";
  import ePub from "epubjs";
  import type Book from "epubjs/types/book";
  import type Rendition from "epubjs/types/rendition";

  let viewerEl: HTMLDivElement;
  let book: Book | undefined;
  let rendition: Rendition | undefined;

  let title = $state("");
  let author = $state("");
  let error = $state("");
  let loading = $state(false);
  let hasBook = $state(false);

  async function openBook() {
    error = "";
    const path = await open({
      multiple: false,
      filters: [{ name: "EPUB", extensions: ["epub"] }],
    });
    if (!path) return;

    loading = true;
    try {
      const bytes = await readFile(path);

      rendition?.destroy();
      book?.destroy();

      book = ePub(bytes.buffer);
      await book.ready;

      const metadata = await book.loaded.metadata;
      title = metadata.title ?? "";
      author = metadata.creator ?? "";

      rendition = book.renderTo(viewerEl, {
        width: "100%",
        height: "100%",
      });
      rendition.on("displayerror", (err: unknown) => {
        error = `displayerror: ${err instanceof Error ? err.message : JSON.stringify(err)}`;
      });
      await rendition.display();
      hasBook = true;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      hasBook = false;
    } finally {
      loading = false;
    }
  }

  function next() {
    rendition?.next();
  }

  function prev() {
    rendition?.prev();
  }

  onDestroy(() => {
    rendition?.destroy();
    book?.destroy();
  });
</script>

<main>
  <header>
    <button onclick={openBook} disabled={loading}>
      {loading ? "Opening..." : "Open EPUB"}
    </button>
    {#if hasBook}
      <span class="meta">{title}{author ? ` — ${author}` : ""}</span>
      <div class="nav">
        <button onclick={prev}>&larr; Prev</button>
        <button onclick={next}>Next &rarr;</button>
      </div>
    {/if}
  </header>

  {#if error}
    <p class="error">{error}</p>
  {/if}

  <div class="viewer" bind:this={viewerEl}></div>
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
    padding: 0 1rem;
    white-space: pre-wrap;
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
