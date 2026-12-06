import { defineConfig } from "vitest/config";

// Kept separate from vite.config.js deliberately — that file is tuned for
// Tauri dev/build (fixed port, ignored watch paths, clearScreen:false) and
// none of that has any bearing on unit tests, so there's no reason to tangle
// the two configs together.
export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
  },
});
