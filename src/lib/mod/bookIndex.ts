// Whole-book alias search, for the Characters panel's "appearances" list —
// see docs/modding.md and the character-panel design discussion. Nothing
// else in the app has ever needed to look past the currently-rendered
// chapter before, so this is new: it renders every chapter's section once
// (headlessly, never attached to the visible document) and reuses the same
// sentence-splitting (locateChapter) the live reader uses, rather than
// re-implementing matching against raw book markup.

import type Book from "epubjs/types/book";
import { loadChapter, type FlatChapter } from "../reader/chapterLoader";
import { locateChapter, type ChapterBoundary } from "./locate";
import { findAliasOffsets } from "./rename";

export interface AliasAppearance {
  ref: string;
  chapterIndex: number;
  original: string;
  // The whole sentence, for display — short enough on its own that this
  // isn't "a large verbatim excerpt" in the sense docs/modding.md's legal
  // posture cares about (that's about what a *mod file* ships, not an
  // ephemeral in-app search result never written anywhere).
  context: string;
  offset: number;
}

/**
 * Scans every chapter for every alias in `aliases`, in reading order.
 * Chapters are grouped by spine file first (several flat chapters can
 * share one, same as goToChapter) so each spine file is only rendered
 * once regardless of how many chapters or aliases it's checked against.
 */
export async function scanBookForAliases(
  book: Book,
  flatChapters: FlatChapter[],
  aliases: string[],
): Promise<AliasAppearance[]> {
  const appearances: AliasAppearance[] = [];
  if (aliases.length === 0) return appearances;

  const spineIndexes = Array.from(new Set(flatChapters.map((c) => c.spineIndex))).sort((a, b) => a - b);

  for (const spineIndex of spineIndexes) {
    const boundaries: ChapterBoundary[] = flatChapters
      .map((c, i) => ({ chapterIndex: i, spineIndex: c.spineIndex, anchorId: c.anchorId }))
      .filter((c) => c.spineIndex === spineIndex);
    if (boundaries.length === 0) continue;

    const chapter = await loadChapter(book, spineIndex);
    const container = document.createElement("div");
    container.innerHTML = chapter.bodyHtml;

    const located = locateChapter(container, boundaries);
    for (const paragraph of located) {
      const chapterIndex = Number(paragraph.ref.split(":")[0]);
      for (const sentence of paragraph.sentences) {
        const text = (sentence.element.textContent ?? "").replace(/\s+/g, " ").trim();
        for (const alias of aliases) {
          for (const offset of findAliasOffsets(text, alias)) {
            appearances.push({ ref: sentence.ref, chapterIndex, original: alias, context: text, offset });
          }
        }
      }
    }
  }

  return appearances;
}
