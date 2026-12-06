import { loadStore, type SimpleStore } from "./platform/store";

export type ThemeName = "light" | "dark" | "sepia";

export interface ReaderSettings {
  fontSize: number; // percent, e.g. 100
  theme: ThemeName;
}

export const DEFAULT_SETTINGS: ReaderSettings = { fontSize: 100, theme: "light" };

// Applied directly as CSS variables on the chapter content container (see
// +page.svelte) — there's no epub.js Themes manager anymore, content renders
// straight into our own document rather than an iframe.
export const THEME_COLORS: Record<ThemeName, { background: string; color: string; link: string }> = {
  light: { background: "#ffffff", color: "#111111", link: "#1a56db" },
  dark: { background: "#1e1e1e", color: "#dddddd", link: "#8ab4f8" },
  sepia: { background: "#f4ecd8", color: "#5b4636", link: "#5b4636" },
};

const STORE_PATH = "settings.json";
const SETTINGS_KEY = "reader";

let storePromise: Promise<SimpleStore> | undefined;

function getStore(): Promise<SimpleStore> {
  if (!storePromise) {
    storePromise = loadStore(STORE_PATH);
  }
  return storePromise;
}

export async function loadSettings(): Promise<ReaderSettings> {
  const store = await getStore();
  const saved = await store.get<ReaderSettings>(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...saved };
}

export async function saveSettings(settings: ReaderSettings): Promise<void> {
  const store = await getStore();
  await store.set(SETTINGS_KEY, settings);
}
