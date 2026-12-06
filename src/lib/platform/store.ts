// Drop-in replacement for @tauri-apps/plugin-store's Store — real Tauri
// store inside the app, a localStorage-backed stand-in otherwise (see
// env.ts), so the library persists across reloads in a plain-browser dev
// session the same way it does in the real app.

import { isTauri } from "./env";

export interface SimpleStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

const LOCAL_STORAGE_PREFIX = "bookmod-dev-store:";

class BrowserStore implements SimpleStore {
  constructor(private path: string) {}

  async get<T>(key: string): Promise<T | undefined> {
    const raw = localStorage.getItem(`${LOCAL_STORAGE_PREFIX}${this.path}:${key}`);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  }

  async set(key: string, value: unknown): Promise<void> {
    localStorage.setItem(`${LOCAL_STORAGE_PREFIX}${this.path}:${key}`, JSON.stringify(value));
  }
}

export async function loadStore(path: string): Promise<SimpleStore> {
  if (isTauri) {
    const { Store } = await import("@tauri-apps/plugin-store");
    return Store.load(path);
  }
  return new BrowserStore(path);
}
