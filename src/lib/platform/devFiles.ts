// Browser-mode (see env.ts) stand-in for a real filesystem: anything
// "written" during a dev session (a newly-created or edited .bookmod) lives
// here, in memory, mirrored to localStorage so it survives a page reload.
// Never used inside the real Tauri app.

const LOCAL_STORAGE_PREFIX = "bookmod-dev-file:";
const memory = new Map<string, string>();

export function devWrite(path: string, content: string): void {
  memory.set(path, content);
  try {
    localStorage.setItem(`${LOCAL_STORAGE_PREFIX}${path}`, content);
  } catch {
    // Storage full or unavailable — the in-memory copy still serves the
    // rest of this session, it just won't survive a reload.
  }
}

export function devReadText(path: string): string | undefined {
  const cached = memory.get(path);
  if (cached !== undefined) return cached;
  try {
    const raw = localStorage.getItem(`${LOCAL_STORAGE_PREFIX}${path}`);
    if (raw !== null) {
      memory.set(path, raw);
      return raw;
    }
  } catch {
    // ignore — falls through to "not found", same as never having written it
  }
  return undefined;
}
