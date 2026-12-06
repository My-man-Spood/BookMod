// Character renaming: a display-time overlay, applied fresh on every
// chapter (re)render, never mutating the book's own source text — see
// docs/modding.md's "Character renaming" section. Runs as the final pass
// in goToChapter, after locateChapter has wrapped every sentence in its own
// <span data-bookmod-sentence-ref> and applyMods has spliced in any
// structural changes — renaming operates on top of both, matching against
// whatever text is actually on screen for a given sentence.

import { SENTENCE_REF_ATTR } from "./locate";
import type { BookModCharacter } from "./apply";

export const RENAME_ATTR = "data-bookmod-renamed";
export const RENAME_ORIGINAL_ATTR = "data-bookmod-rename-original";
export const RENAME_CHAR_ATTR = "data-bookmod-rename-char";

export function excludeKey(ref: string, aliasOriginal: string): string {
  return `${ref}:${aliasOriginal}`;
}

interface FlatAlias {
  original: string;
  replacement: string;
  charId: string;
  excludedRefs: Set<string>;
}

function flattenAliases(characters: BookModCharacter[]): FlatAlias[] {
  const flat: FlatAlias[] = [];
  for (const char of characters) {
    const excludedRefs = new Set(char.excludedRefs ?? []);
    for (const alias of char.aliases) {
      if (!alias.original) continue;
      flat.push({ original: alias.original, replacement: alias.replacement, charId: char.id, excludedRefs });
    }
  }
  // Longest-original-first: within one sentence, "Ron Weasley" must be
  // tried (and matched) before the bare "Ron" that's also one of someone's
  // aliases, or the longer name would never get a chance — its own first
  // few characters would already have been consumed by the shorter match.
  return flat.sort((a, b) => b.original.length - a.original.length);
}

const WORD_CHAR = /[A-Za-z0-9']/;

/**
 * Every word-boundary occurrence of `alias` in `text`, as character offsets
 * — exported standalone (no DOM) so it's directly unit-testable, and reused
 * by both the render-time pass below and the whole-book appearance scanner
 * (see bookIndex.ts).
 */
export function findAliasOffsets(text: string, alias: string): number[] {
  if (!alias) return [];
  const offsets: number[] = [];
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(alias, from);
    if (idx === -1) break;
    const before = idx > 0 ? text[idx - 1] : "";
    const after = idx + alias.length < text.length ? text[idx + alias.length] : "";
    if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) {
      offsets.push(idx);
    }
    from = idx + 1;
  }
  return offsets;
}

/**
 * Applies every character's renames within `contentEl`'s sentence spans,
 * wrapping each matched run in a `[data-bookmod-renamed]` span carrying the
 * original text as an attribute (so enterEditMode can show it un-renamed
 * during editing, and the hover tooltip can show "original -> replacement"
 * without re-deriving it). Operates per sentence span, not on the whole
 * chapter's text indiscriminately, so a character's excludedRefs (keyed by
 * sentence ref) can gate individual matches.
 */
export function applyCharacterRenames(contentEl: Element, characters: BookModCharacter[]): void {
  const flat = flattenAliases(characters);
  if (flat.length === 0) return;

  for (const sentenceEl of contentEl.querySelectorAll(`[${SENTENCE_REF_ATTR}]`)) {
    const ref = sentenceEl.getAttribute(SENTENCE_REF_ATTR);
    if (!ref) continue;
    renameWithinSentence(sentenceEl, ref, flat);
  }
}

function renameWithinSentence(sentenceEl: Element, ref: string, flat: FlatAlias[]): void {
  // A fresh TreeWalker per sentence: replacing a matched text node below
  // splices new sibling nodes in, which would otherwise confuse a single
  // walker shared across the whole loop. Collecting text nodes up front
  // (not mutating while walking) avoids that entirely.
  const doc = sentenceEl.ownerDocument;
  const walker = doc.createTreeWalker(sentenceEl, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) textNodes.push(node as Text);

  for (const textNode of textNodes) renameWithinTextNode(textNode, ref, flat);
}

// Finds the first match in `textNode`, wraps it in a rename span, and
// recurses on whatever text comes after it — the tail can itself contain
// further matches (the same alias again, or a different one), and
// recursing on just that new node picks those up without re-scanning
// what's already been replaced.
function renameWithinTextNode(textNode: Text, ref: string, flat: FlatAlias[]): void {
  const text = textNode.textContent ?? "";
  const match = findFirstMatch(text, flat, ref);
  if (!match) return;

  const doc = textNode.ownerDocument!;
  const before = text.slice(0, match.offset);
  const after = text.slice(match.offset + match.alias.original.length);
  const span = doc.createElement("span");
  span.setAttribute(RENAME_ATTR, "");
  span.setAttribute(RENAME_ORIGINAL_ATTR, match.alias.original);
  span.setAttribute(RENAME_CHAR_ATTR, match.alias.charId);
  span.textContent = match.alias.replacement;

  const parent = textNode.parentNode;
  if (!parent) return;
  const afterNode = doc.createTextNode(after);
  parent.replaceChild(afterNode, textNode);
  parent.insertBefore(span, afterNode);
  if (before) parent.insertBefore(doc.createTextNode(before), span);

  renameWithinTextNode(afterNode, ref, flat);
}

function findFirstMatch(
  text: string,
  flat: FlatAlias[],
  ref: string,
): { alias: FlatAlias; offset: number } | undefined {
  let best: { alias: FlatAlias; offset: number } | undefined;
  for (const alias of flat) {
    if (alias.excludedRefs.has(excludeKey(ref, alias.original))) continue;
    const offsets = findAliasOffsets(text, alias.original);
    if (offsets.length === 0) continue;
    if (!best || offsets[0] < best.offset) best = { alias, offset: offsets[0] };
  }
  return best;
}

/**
 * Undoes applyCharacterRenames within `el` (and its descendants) — unwraps
 * every [data-bookmod-renamed] span back into a plain text node holding its
 * original text. Used by enterEditMode so a renamed character shows (and
 * is edited as) their real name while a sentence/paragraph is being typed
 * into, never the substitution.
 */
export function revertRenameDisplay(el: Element): void {
  const doc = el.ownerDocument;
  for (const span of Array.from(el.querySelectorAll(`[${RENAME_ATTR}]`))) {
    const original = span.getAttribute(RENAME_ORIGINAL_ATTR) ?? "";
    span.replaceWith(doc.createTextNode(original));
  }
}
