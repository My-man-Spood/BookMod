import { describe, expect, it } from "vitest";
import { reconcileParagraphEdit, type OriginalSentence } from "./reconcile";

const original: OriginalSentence[] = [
  { ref: "5:2:1", hash: "h1", text: "Call me Ishmael." },
  { ref: "5:2:2", hash: "h2", text: "Some years ago, never mind how long precisely." },
  { ref: "5:2:3", hash: "h3", text: "I thought I would sail about a little." },
];

describe("reconcileParagraphEdit", () => {
  it("produces no changes when the rewritten text is identical", () => {
    const text = original.map((s) => s.text).join(" ");
    expect(reconcileParagraphEdit(original, text)).toEqual([]);
  });

  it("replaces only the sentence that actually changed", () => {
    const text = "Call me Ishmael. Some years ago, bored out of my mind. I thought I would sail about a little.";
    expect(reconcileParagraphEdit(original, text)).toEqual([
      { ref: "5:2:2", hash: "h2", content: "Some years ago, bored out of my mind." },
    ]);
  });

  it("deletes a trailing sentence that's simply gone", () => {
    const text = "Call me Ishmael. Some years ago, never mind how long precisely.";
    expect(reconcileParagraphEdit(original, text)).toEqual([{ ref: "5:2:3", hash: "h3", content: null }]);
  });

  it("inserts a new sentence after an existing one", () => {
    const text =
      "Call me Ishmael. This is brand new. Some years ago, never mind how long precisely. I thought I would sail about a little.";
    expect(reconcileParagraphEdit(original, text)).toEqual([{ ref: "5:2:1+1", content: "This is brand new." }]);
  });

  it("chains two consecutive inserts into the same gap", () => {
    const text =
      "Call me Ishmael. Some years ago, never mind how long precisely. First new one. Second new one. I thought I would sail about a little.";
    expect(reconcileParagraphEdit(original, text)).toEqual([
      { ref: "5:2:2+1", content: "First new one." },
      { ref: "5:2:2+2", content: "Second new one." },
    ]);
  });

  it("combines a replace and a delete in one rewrite", () => {
    const text = "Call me Spood. Some years ago, never mind how long precisely.";
    expect(reconcileParagraphEdit(original, text)).toEqual([
      { ref: "5:2:1", hash: "h1", content: "Call me Spood." },
      { ref: "5:2:3", hash: "h3", content: null },
    ]);
  });

  it("anchors an insert before the paragraph's first sentence with 0+k", () => {
    const text =
      "A brand new opener. Call me Ishmael. Some years ago, never mind how long precisely. I thought I would sail about a little.";
    expect(reconcileParagraphEdit(original, text)).toEqual([{ ref: "5:2:0+1", content: "A brand new opener." }]);
  });

  it("chains two consecutive inserts before the first sentence", () => {
    const text =
      "First new. Second new. Call me Ishmael. Some years ago, never mind how long precisely. I thought I would sail about a little.";
    expect(reconcileParagraphEdit(original, text)).toEqual([
      { ref: "5:2:0+1", content: "First new." },
      { ref: "5:2:0+2", content: "Second new." },
    ]);
  });

  it("deletes every sentence when the paragraph is emptied out (handled by the caller, not here)", () => {
    // confirmEdit (+page.svelte) never actually calls this for an emptied
    // paragraph — it takes the whole-paragraph deletion path directly — but
    // the function itself should still behave sanely if it were.
    expect(reconcileParagraphEdit(original, "")).toEqual([
      { ref: "5:2:1", hash: "h1", content: null },
      { ref: "5:2:2", hash: "h2", content: null },
      { ref: "5:2:3", hash: "h3", content: null },
    ]);
  });
});
