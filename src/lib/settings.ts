import { Store } from "@tauri-apps/plugin-store";

export type ThemeName = "light" | "dark" | "sepia";

export interface ReaderSettings {
  fontSize: number; // percent, e.g. 100
  theme: ThemeName;
}

export const DEFAULT_SETTINGS: ReaderSettings = { fontSize: 100, theme: "light" };

export const THEME_RULES: Record<ThemeName, Record<string, Record<string, string>>> = {
  light: {
    body: { background: "#ffffff", color: "#111111" },
  },
  dark: {
    body: { background: "#1e1e1e", color: "#dddddd" },
    a: { color: "#8ab4f8" },
  },
  sepia: {
    body: { background: "#f4ecd8", color: "#5b4636" },
    a: { color: "#5b4636" },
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
