// Drop-in replacement for @tauri-apps/plugin-dialog's open/save/confirm —
// real Tauri calls inside the app, a browser-only dev stand-in otherwise
// (see env.ts). There's no real OS file picker or native dialog to fall
// back to in a plain browser, so the dev versions return a fixed, seeded
// path instead of prompting — see static/dev/ for what's actually there.
// Good enough to drive the app's own flows end-to-end for development; not
// a way to pick an arbitrary real file from a browser session.

import { isTauri } from "./env";

export interface DialogFilter {
  name: string;
  extensions: string[];
}

export interface OpenOptions {
  multiple?: boolean;
  filters?: DialogFilter[];
}

export interface SaveOptions {
  title?: string;
  defaultPath?: string;
  filters?: DialogFilter[];
}

export interface ConfirmOptions {
  title?: string;
  kind?: "info" | "warning" | "error";
  okLabel?: string;
  cancelLabel?: string;
}

export async function open(options: OpenOptions): Promise<string | null> {
  if (isTauri) {
    const { open: tauriOpen } = await import("@tauri-apps/plugin-dialog");
    return tauriOpen(options);
  }
  const extensions = options.filters?.flatMap((f) => f.extensions) ?? [];
  if (extensions.includes("epub")) return "/dev/moby-dick-test.epub";
  if (extensions.includes("bookmod") || extensions.includes("json")) return "/dev/seed-mod.bookmod";
  return null;
}

let devSaveCounter = 0;

export async function save(options: SaveOptions): Promise<string | null> {
  if (isTauri) {
    const { save: tauriSave } = await import("@tauri-apps/plugin-dialog");
    return tauriSave(options);
  }
  devSaveCounter++;
  const name = options.defaultPath?.split(/[/\\]/).pop() ?? `dev-mod-${devSaveCounter}.bookmod`;
  return `/dev/saved/${name}`;
}

export async function confirm(message: string, options?: ConfirmOptions): Promise<boolean> {
  if (isTauri) {
    const { confirm: tauriConfirm } = await import("@tauri-apps/plugin-dialog");
    return tauriConfirm(message, options);
  }
  // No real dialog exists in the browser to block on — auto-confirm so a
  // driven/scripted session never gets stuck waiting on a prompt it has no
  // way to answer.
  return true;
}
