import { Store } from "@tauri-apps/plugin-store";

export type ThemeName = "light" | "dark" | "sepia";

export interface ReaderSettings {
  fontSize: number; // percent, e.g. 100
  theme: ThemeName;
}

export const DEFAULT_SETTINGS: ReaderSettings = { fontSize: 100, theme: "light" };

// Selectors are scoped to the theme's own class because epub.js injects each
// theme's rules into its own permanently-appended <style> tag (never removed,
// only ever added to) and simply toggles a class on <body> to switch between
// them. Unscoped selectors (e.g. bare "body") would all stay live at once, so
// whichever theme's <style> tag was inserted last in the DOM always wins the
// cascade — which is why switching back off a previously-unused theme would
// silently fail to take effect.
export const THEME_RULES: Record<ThemeName, Record<string, Record<string, string>>> = {
  light: {
    "body.light": { background: "#ffffff", color: "#111111" },
  },
  dark: {
    "body.dark": { background: "#1e1e1e", color: "#dddddd" },
    "body.dark a": { color: "#8ab4f8" },
  },
  sepia: {
    "body.sepia": { background: "#f4ecd8", color: "#5b4636" },
    "body.sepia a": { color: "#5b4636" },
  },
};

const STORE_PATH = "settings.json";
const SETTINGS_KEY = "reader";

let storePromise: Promise<Store> | undefined;

function getStore(): Promise<Store> {
  if (!storePromise) {
    storePromise = Store.load(STORE_PATH);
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
