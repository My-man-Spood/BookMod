// Reconciles a free-form paragraph rewrite (author mode's in-place
// contenteditable paragraph editing — see +page.svelte's confirmEdit) into
// discrete sentence-level BookModChange ops, by diffing the paragraph's
// pristine sentence list against the sentences the rewritten text splits
// into. This is the piece explicitly deferred when paragraph editing was
// first built: a paragraph-level ref only supports whole-paragraph deletion
// (see apply.ts), so a rewrite has to come in as per-sentence
// replace/delete/insert ops instead of one big blob.

import { splitSentences } from "./segmenter";
import type { BookModChange } from "./apply";

export interface OriginalSentence {
  ref: string;
  hash: string;
  text: string;
}

type RawOp =
  | { type: "keep"; oldIndex: number; newIndex: number }
  | { type: "delete"; oldIndex: number }
  | { type: "insert"; newIndex: number };

type Op = RawOp | { type: "replace"; oldIndex: number; newIndex: number };

/**
 * Longest-common-subsequence diff between two string arrays (exact value
 * equality) — the classic O(n*m) table. A paragraph runs to at most a few
 * dozen sentences, so the quadratic cost is a non-issue here.
 */
function diffSentences(oldSentences: string[], newSentences: string[]): RawOp[] {
  const n = oldSentences.length;
  const m = newSentences.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        oldSentences[i] === newSentences[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: RawOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldSentences[i] === newSentences[j]) {
      ops.push({ type: "keep", oldIndex: i, newIndex: j });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "delete", oldIndex: i });
      i++;
    } else {
      ops.push({ type: "insert", newIndex: j });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "delete", oldIndex: i });
    i++;
  }
  while (j < m) {
    ops.push({ type: "insert", newIndex: j });
    j++;
  }
  return ops;
}

/**
 * Pairs up adjacent delete/insert runs into "replace" ops wherever the
 * counts line up 1:1, in order — e.g. [delete A, delete B, insert X,
 * insert Y] becomes [replace A->X, replace B->Y]: the natural reading of
 * "these two sentences got rewritten", not "two sentences vanished and two
 * unrelated ones appeared". Any leftover delete/insert past whichever run
 * is shorter stays a plain delete or insert.
 */
function pairReplacements(ops: RawOp[]): Op[] {
  const result: Op[] = [];
  let k = 0;
  while (k < ops.length) {
    const op = ops[k];
    if (op.type !== "delete" && op.type !== "insert") {
      result.push(op);
      k++;
      continue;
    }
    let dEnd = k;
    while (dEnd < ops.length && ops[dEnd].type === "delete") dEnd++;
    let iEnd = dEnd;
    while (iEnd < ops.length && ops[iEnd].type === "insert") iEnd++;
    const deletes = ops.slice(k, dEnd) as Array<{ type: "delete"; oldIndex: number }>;
    const inserts = ops.slice(dEnd, iEnd) as Array<{ type: "insert"; newIndex: number }>;
    const pairs = Math.min(deletes.length, inserts.length);
    for (let p = 0; p < pairs; p++) {
      result.push({ type: "replace", oldIndex: deletes[p].oldIndex, newIndex: inserts[p].newIndex });
    }
    for (let p = pairs; p < deletes.length; p++) result.push(deletes[p]);
    for (let p = pairs; p < inserts.length; p++) result.push(inserts[p]);
    k = iEnd;
  }
  return result;
}

/**
 * `original` is the paragraph's current sentence list (ref/hash/text, in
 * document order) and `newText` is the freely-edited replacement paragraph
 * text. Returns the BookModChange entries that reproduce the edit —
 * sentences the diff finds unchanged contribute no change at all, keeping
 * the mod file minimal.
 */
export function reconcileParagraphEdit(original: OriginalSentence[], newText: string): BookModChange[] {
  const oldTexts = original.map((s) => s.text);
  const newSentences = splitSentences(newText);
  const ops = pairReplacements(diffSentences(oldTexts, newSentences));

  // The paragraph's own ref (e.g. "5:2"), derived from any of its
  // sentences' refs (e.g. "5:2:1") by dropping the sentence component —
  // needed as the anchor for a "0+k" insert before the paragraph's first
  // surviving sentence, same generalization as apply.ts's own base === 0
  // case: "N+k means after existing N" extended down to N=0, "after
  // nothing". Undefined only if the paragraph had no sentences to begin
  // with, in which case there's no anchor to insert against at all.
  const paragraphRef = original[0]?.ref.replace(/:\d+$/, "");

  const changes: BookModChange[] = [];
  // Tracks, for a run of insertions anchored after the same original
  // sentence (or, before anything is kept/replaced/deleted, before the
  // paragraph's very first sentence), which "+k" slot is next — only needs
  // to be unique within this one rewrite's own changes, not globally, so
  // it resets on every keep/replace/delete rather than being threaded
  // through apply.ts's own (separate) gap bookkeeping.
  let lastOriginalRef: string | undefined;
  let insertSlot = 0;

  for (const op of ops) {
    if (op.type === "keep") {
      lastOriginalRef = original[op.oldIndex].ref;
      insertSlot = 0;
      continue;
    }
    if (op.type === "replace") {
      const anchor = original[op.oldIndex];
      changes.push({ ref: anchor.ref, hash: anchor.hash, content: newSentences[op.newIndex] });
      lastOriginalRef = anchor.ref;
      insertSlot = 0;
      continue;
    }
    if (op.type === "delete") {
      const anchor = original[op.oldIndex];
      changes.push({ ref: anchor.ref, hash: anchor.hash, content: null });
      lastOriginalRef = anchor.ref;
      insertSlot = 0;
      continue;
    }
    // insert
    if (!lastOriginalRef) {
      if (!paragraphRef) continue; // no sentence anywhere to derive an anchor from
      insertSlot++;
      changes.push({ ref: `${paragraphRef}:0+${insertSlot}`, content: newSentences[op.newIndex] });
      continue;
    }
    insertSlot++;
    changes.push({ ref: `${lastOriginalRef}+${insertSlot}`, content: newSentences[op.newIndex] });
  }

  return changes;
}
