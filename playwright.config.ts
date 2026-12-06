import { defineConfig } from "@playwright/test";

// Drives the same `vite dev` server `tauri dev` itself runs under the hood
// (see package.json's "dev" script) — a plain browser connecting to it sees
// isTauri() as false (see src/lib/platform/env.ts), so every Tauri plugin
// call (fs, dialog, store) falls back to the browser-only dev stand-ins in
// src/lib/platform/, seeded from static/dev/. That's most of the app:
// pagination, hover, click-to-edit, highlighting are all plain DOM/CSS/JS
// with no Tauri dependency. What this can't reach is anything specific to
// the real WebKitGTK webview (GPU compositing quirks, contenteditable
// behavior differences) — those still need manual verification in the real
// Tauri window.
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  use: {
    baseURL: "http://127.0.0.1:1420",
  },
  webServer: {
    command: "npm run dev",
    url: "http://127.0.0.1:1420",
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
