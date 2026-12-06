// Mod application engine: resolve a change's ref against the currently
// located (ref/hash-tagged) chapter content, verify its hash against the
// pristine original, and splice/substitute the DOM accordingly. See
// docs/modding.md for the full anchor/format design this implements.
//
// Deliberately conservative about what it supports in this first pass:
// delete, replace, and insert at the sentence/paragraph level, all within an
// *existing* chapter. Inserting a whole new chapter (a ref whose own
// chapter component carries a "+k" suffix) has no page/TOC/navigation entry
// to render into yet — that's a materially bigger feature, reported as
// "unsupported" here rather than silently ignored.

import type { LocatedParagraph } from "./locate";

// Tags any sentence-level span whose displayed text was replaced or
// inserted by a mod — not deletions (nothing left to tag) and not a brand
// new paragraph's own wrapper element (its content spans are what actually
// get highlighted, at sentence granularity, same as the reader's existing
// sentence-hover shape — see docs/modding.md's note on reusing that visual
// language for "this is a mod-applied change, not original text").
export const CHANGED_ATTR = "data-bookmod-changed";

// Each alias carries its own replacement (not one shared replacement for
// the whole character) — "Ron" -> "Sam" and "Won-Won" -> "Sammy Sam" are
// independent pairs, not two spellings of the same substitution.
export interface CharacterAlias {
  original: string;
  replacement: string;
}

export interface BookModCharacter {
  id: string;
  // First entry is conventionally the character's full name — not a
  // separate field, so there's exactly one place aliases live, no risk of
  // the "name" field and aliases[0] drifting apart.
  aliases: CharacterAlias[];
  // Disambiguation escape hatch for aliases that collide across characters
  // (e.g. a bare "Barty Crouch" matching both Sr. and Jr.) — see
  // docs/modding.md. Each entry is `${sentenceRef}:${aliasOriginal}`,
  // excluding every match of that alias within that one sentence from this
  // character's rename, rather than attempting real disambiguation.
  excludedRefs?: string[];
}

export interface BookModChange {
  ref: string;
  hash?: string;
  content: string | null;
}

export interface BookModTarget {
  title?: string;
  author?: string;
  identifier?: string;
}

export interface BookModMeta {
  id: string;
  name: string;
  author?: string;
  version?: string;
  description?: string;
}

export interface BookMod {
  schema: string;
  splitter: string;
  meta: BookModMeta;
  target?: BookModTarget;
  requires?: { id: string; version: string } | null;
  characters?: BookModCharacter[];
  changes: BookModChange[];
}

export type ApplyStatus = "applied" | "hash-mismatch" | "not-found" | "unsupported";

export interface ApplyResult {
  modId: string;
  ref: string;
  status: ApplyStatus;
  detail?: string;
}

interface RefComponent {
  base: number;
  // Present => "a new unit after existing `base`, slot `insertSlot`" (the
  // "+k" insertion rule — see docs/modding.md).
  insertSlot?: number;
}

interface ParsedRef {
  chapter: RefComponent;
  paragraph?: RefComponent;
  sentence?: RefComponent;
}

function parseComponent(s: string): RefComponent | null {
  const m = /^(\d+)(?:\+(\d+))?$/.exec(s);
  if (!m) return null;
  return { base: Number(m[1]), insertSlot: m[2] !== undefined ? Number(m[2]) : undefined };
}

export function parseRef(ref: string): ParsedRef | null {
  const parts = ref.split(":");
  if (parts.length < 1 || parts.length > 3) return null;
  const chapter = parseComponent(parts[0]);
  if (!chapter) return null;
  const parsed: ParsedRef = { chapter };
  if (parts.length >= 2) {
    const paragraph = parseComponent(parts[1]);
    if (!paragraph) return null;
    parsed.paragraph = paragraph;
  }
  if (parts.length >= 3) {
    const sentence = parseComponent(parts[2]);
    if (!sentence) return null;
    parsed.sentence = sentence;
  }
  return parsed;
}

function componentKey(base: number, insertSlot?: number): string {
  return insertSlot === undefined ? `${base}` : `${base}+${insertSlot}`;
}

function compareComponent(a: RefComponent, b: RefComponent): number {
  if (a.base !== b.base) return a.base - b.base;
  return (a.insertSlot ?? -1) - (b.insertSlot ?? -1);
}

function compareParsedRefs(a: ParsedRef, b: ParsedRef): number {
  const chapterCmp = compareComponent(a.chapter, b.chapter);
  if (chapterCmp !== 0) return chapterCmp;
  if (a.paragraph && b.paragraph) {
    const paragraphCmp = compareComponent(a.paragraph, b.paragraph);
    if (paragraphCmp !== 0) return paragraphCmp;
  } else if (a.paragraph || b.paragraph) {
    return a.paragraph ? 1 : -1;
  }
  if (a.sentence && b.sentence) return compareComponent(a.sentence, b.sentence);
  if (a.sentence || b.sentence) return a.sentence ? 1 : -1;
  return 0;
}

function findParagraph(
  located: LocatedParagraph[],
  chapter: number,
  paragraph: number,
): LocatedParagraph | undefined {
  return located.find((p) => p.ref === `${chapter}:${paragraph}`);
}

/**
 * Plain-text content only for this first pass — docs/modding.md's "small
 * safe markup subset" is designed but not built yet, so a mod's content
 * string is always inserted as literal text, never parsed as markup or HTML.
 */
function createInsertedSpan(doc: Document, text: string): HTMLElement {
  const span = doc.createElement("span");
  span.setAttribute(CHANGED_ATTR, "");
  span.textContent = text;
  return span;
}

// Per-mod scratch state threaded through one mod's whole changes list: which
// DOM element a given brand-new paragraph slot (e.g. "3:28+1") materialized
// as, and, within one sentence-insertion gap (e.g. "3:28:6+"), which element
// the *previous* insert into that same gap ended up as — so a second
// sibling insert into the same gap chains after the first instead of both
// landing immediately after the original anchor sentence in reverse order.
interface ModApplyState {
  insertedParagraphs: Map<string, Element>;
  insertedAfterGap: Map<string, Element>;
}

function applyNewParagraphSentence(
  change: BookModChange,
  parsed: ParsedRef,
  located: LocatedParagraph[],
  state: ModApplyState,
): Omit<ApplyResult, "modId"> {
  const paragraph = parsed.paragraph;
  if (!paragraph || paragraph.insertSlot === undefined) {
    return { ref: change.ref, status: "unsupported" };
  }
  if (!parsed.sentence || parsed.sentence.insertSlot !== undefined) {
    return {
      ref: change.ref,
      status: "unsupported",
      detail: "a new paragraph's own sentences need plain (non-\"+k\") indices",
    };
  }
  if (change.content === null) {
    return { ref: change.ref, status: "unsupported", detail: "an inserted sentence needs content" };
  }

  const slotKey = `${parsed.chapter.base}:${componentKey(paragraph.base, paragraph.insertSlot)}`;
  let paragraphEl = state.insertedParagraphs.get(slotKey);
  if (!paragraphEl) {
    const afterParagraph = findParagraph(located, parsed.chapter.base, paragraph.base);
    if (!afterParagraph) return { ref: change.ref, status: "not-found" };
    const doc = afterParagraph.element.ownerDocument;
    paragraphEl = doc.createElement("p");
    paragraphEl.setAttribute("data-bookmod-inserted", "");
    afterParagraph.element.after(paragraphEl);
    state.insertedParagraphs.set(slotKey, paragraphEl);
  }

  // Changes are sorted into ascending ref order before this runs (see
  // applyMods), so appending here, in call order, lands each new sentence
  // in the right place without needing its own position tracking.
  if (paragraphEl.textContent) paragraphEl.append(" ");
  paragraphEl.append(createInsertedSpan(paragraphEl.ownerDocument, change.content));
  return { ref: change.ref, status: "applied" };
}

function applyChange(
  change: BookModChange,
  parsed: ParsedRef,
  located: LocatedParagraph[],
  state: ModApplyState,
): Omit<ApplyResult, "modId"> {
  if (parsed.chapter.insertSlot !== undefined) {
    return {
      ref: change.ref,
      status: "unsupported",
      detail: "inserting a whole new chapter isn't supported yet",
    };
  }

  if (!parsed.paragraph) {
    return { ref: change.ref, status: "unsupported", detail: "a bare chapter ref carries no change" };
  }

  if (parsed.paragraph.insertSlot !== undefined) {
    return applyNewParagraphSentence(change, parsed, located, state);
  }

  const paragraphEl = findParagraph(located, parsed.chapter.base, parsed.paragraph.base);
  if (!paragraphEl) return { ref: change.ref, status: "not-found" };

  if (!parsed.sentence) {
    // Whole-paragraph ref: valid only for deletion (see docs/modding.md —
    // carrying content here would risk reproducing a whole paragraph of
    // near-verbatim original text alongside the change).
    if (change.content !== null) {
      return { ref: change.ref, status: "unsupported", detail: "a paragraph-level ref only supports deletion" };
    }
    // Missing hash is tolerated (applied unverified) rather than refused —
    // useful for hand-authored test fixtures — but a *mismatched* hash is
    // always refused, per docs/modding.md's "fail loudly" requirement.
    if (change.hash && change.hash !== paragraphEl.hash) {
      return { ref: change.ref, status: "hash-mismatch" };
    }
    paragraphEl.element.remove();
    return { ref: change.ref, status: "applied" };
  }

  if (parsed.sentence.insertSlot !== undefined) {
    if (change.content === null) {
      return { ref: change.ref, status: "unsupported", detail: "an inserted sentence needs content" };
    }
    const gapKey = `${paragraphEl.ref}:${parsed.sentence.base}`;
    const chainedAfter = state.insertedAfterGap.get(gapKey);
    // A second (or later) insert into the same gap always chains after
    // whatever the previous one in this gap became — true regardless of
    // which end of the paragraph the gap is at, which is why this check
    // comes before the base === 0 special case below, not inside it.
    let referenceEl = chainedAfter;
    let placeBefore = false;
    if (!referenceEl) {
      if (parsed.sentence.base === 0) {
        // "0+k": the "N+k means after existing N" rule generalizes down to
        // N=0 meaning "after nothing" — i.e. before the paragraph's own
        // first sentence — even though no sentence is actually numbered 0.
        referenceEl = paragraphEl.sentences[0]?.element;
        placeBefore = true;
      } else {
        referenceEl = paragraphEl.sentences.find((s) => s.ref === `${paragraphEl.ref}:${parsed.sentence!.base}`)
          ?.element;
      }
    }
    if (!referenceEl || !referenceEl.isConnected) return { ref: change.ref, status: "not-found" };

    const doc = referenceEl.ownerDocument;
    const span = createInsertedSpan(doc, change.content);
    if (placeBefore) {
      referenceEl.before(span, doc.createTextNode(" "));
    } else {
      referenceEl.after(doc.createTextNode(" "), span);
    }
    state.insertedAfterGap.set(gapKey, span);
    return { ref: change.ref, status: "applied" };
  }

  const sentenceEl = paragraphEl.sentences.find((s) => s.ref === `${paragraphEl.ref}:${parsed.sentence!.base}`);
  if (!sentenceEl) return { ref: change.ref, status: "not-found" };
  if (change.hash && change.hash !== sentenceEl.hash) {
    return { ref: change.ref, status: "hash-mismatch" };
  }
  if (change.content === null) {
    sentenceEl.element.remove();
  } else {
    sentenceEl.element.textContent = change.content;
    sentenceEl.element.setAttribute(CHANGED_ATTR, "");
  }
  return { ref: change.ref, status: "applied" };
}

/**
 * Applies every mod in `mods`, in order, against `located` — a single
 * spine file's worth of ref/hash-tagged paragraphs/sentences (locateChapter
 * in ./locate), which may span several flat chapters if they share one
 * file. A change whose chapter isn't present in `located` at all simply
 * resolves "not-found" here as a no-op; it takes effect the next time the
 * spine file holding that chapter is the one being loaded.
 *
 * Mods apply sequentially in list order with no collision detection: two
 * sibling mods touching the same ref both get hash-verified against the
 * pristine text independently (each mod's own hash check reads
 * paragraphEl.hash/sentenceEl.hash, which this function never mutates), and
 * whichever is later in `mods` simply overwrites the earlier one's rendered
 * result — "last in the list wins" falls out of this ordering for free,
 * with no special-case code needed.
 */
export function applyMods(mods: BookMod[], located: LocatedParagraph[]): ApplyResult[] {
  const results: ApplyResult[] = [];

  for (const mod of mods) {
    const state: ModApplyState = { insertedParagraphs: new Map(), insertedAfterGap: new Map() };
    const parsedChanges = mod.changes.map((change) => ({ change, parsed: parseRef(change.ref) }));

    const resolvable = parsedChanges.filter(
      (entry): entry is { change: BookModChange; parsed: ParsedRef } => entry.parsed !== null,
    );
    resolvable.sort((a, b) => compareParsedRefs(a.parsed, b.parsed));

    for (const { change, parsed } of resolvable) {
      results.push({ modId: mod.meta.id, ...applyChange(change, parsed, located, state) });
    }
    for (const { change, parsed } of parsedChanges) {
      if (!parsed) results.push({ modId: mod.meta.id, ref: change.ref, status: "unsupported", detail: "malformed ref" });
    }
  }

  return results;
}
