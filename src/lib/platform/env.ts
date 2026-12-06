// Whether this code is running inside the real Tauri webview. `vite dev`
// serves the exact same SvelteKit app standalone in a plain browser too
// (see package.json's "dev" script — it's what `tauri dev` itself runs
// under the hood), which is deliberately kept working: it lets ordinary
// browser automation drive the app for development/testing without needing
// a WebDriver setup for the real WebKitGTK webview. Everything that calls a
// Tauri plugin (fs, dialog, store) branches on this and falls back to a
// browser-only dev stand-in — see the other files in this folder.
export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
