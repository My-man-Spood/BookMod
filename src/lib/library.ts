import { loadStore, type SimpleStore } from "./platform/store";

// A mod attached to a book in the library — a reference to the .bookmod
// file on disk (re-read each time the book is opened), the same way
// BookEntry.filePath itself references the EPUB rather than embedding it.
export interface StoredMod {
  path: string;
  name: string;
}

export interface BookEntry {
  id: string;
  title: string;
  author: string;
  filePath: string;
  coverDataUrl?: string;
  lastChapterIndex?: number;
  importedAt: string;
  mods?: StoredMod[];
}

const STORE_PATH = "library.json";
const BOOKS_KEY = "books";

let storePromise: Promise<SimpleStore> | undefined;

function getStore(): Promise<SimpleStore> {
  if (!storePromise) {
    storePromise = loadStore(STORE_PATH);
  }
  return storePromise;
}

export async function listBooks(): Promise<BookEntry[]> {
  const store = await getStore();
  return (await store.get<BookEntry[]>(BOOKS_KEY)) ?? [];
}

async function saveBooks(books: BookEntry[]): Promise<void> {
  const store = await getStore();
  await store.set(BOOKS_KEY, books);
}

export async function addBook(entry: BookEntry): Promise<void> {
  const books = await listBooks();
  books.push(entry);
  await saveBooks(books);
}

export async function updateBook(
  id: string,
  patch: Partial<BookEntry>,
): Promise<void> {
  const books = await listBooks();
  const next = books.map((b) => (b.id === id ? { ...b, ...patch } : b));
  await saveBooks(next);
}

export async function removeBook(id: string): Promise<void> {
  const books = await listBooks();
  await saveBooks(books.filter((b) => b.id !== id));
}

export async function blobUrlToDataUrl(blobUrl: string): Promise<string> {
  const res = await fetch(blobUrl);
  const blob = await res.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
