// Drop-in replacement for @tauri-apps/plugin-fs's readFile/writeTextFile —
// real Tauri calls inside the app, a browser-only dev stand-in otherwise
// (see env.ts). The Tauri plugin is imported dynamically, only on the
// branch that actually needs it, so a plain-browser dev session never
// loads code that assumes a Tauri webview exists.

import { isTauri } from "./env";
import { devReadText, devWrite } from "./devFiles";

export async function readFile(path: string): Promise<Uint8Array> {
  if (isTauri) {
    const { readFile: tauriReadFile } = await import("@tauri-apps/plugin-fs");
    return tauriReadFile(path);
  }
  const text = devReadText(path);
  if (text !== undefined) return new TextEncoder().encode(text);
  // Not something written during this dev session — fetch it as a static
  // asset instead. See static/dev/ for the seeded sample EPUB/mod files
  // that dialog.ts's dev open() hands out paths for.
  const res = await fetch(path);
  if (!res.ok) throw new Error(`dev readFile: "${path}" not found (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

export async function writeTextFile(path: string, content: string): Promise<void> {
  if (isTauri) {
    const { writeTextFile: tauriWriteTextFile } = await import("@tauri-apps/plugin-fs");
    return tauriWriteTextFile(path, content);
  }
  devWrite(path, content);
}
