import { describe, expect, it } from "vitest";
import { extractParagraphs, hashText, segmentChapter, splitSentences } from "./segmenter";

describe("splitSentences", () => {
  it("splits on ./!/? followed by whitespace and a capital letter", () => {
    expect(splitSentences("Call me Ishmael. Some years ago. I thought I would sail.")).toEqual([
      "Call me Ishmael.",
      "Some years ago.",
      "I thought I would sail.",
    ]);
  });

  it("does not split on an abbreviation", () => {
    expect(splitSentences("Dr. Smith arrived late.")).toEqual(["Dr. Smith arrived late."]);
  });

  it("does not split on a single-letter initial", () => {
    expect(splitSentences("J. K. Rowling wrote it. She is famous.")).toEqual([
      "J. K. Rowling wrote it.",
      "She is famous.",
    ]);
  });

  it("does not split on a decimal number", () => {
    expect(splitSentences("Pi is about 3.14 to two places.")).toEqual(["Pi is about 3.14 to two places."]);
  });

  it("does not split an ellipsis", () => {
    expect(splitSentences("Well... I'm not sure. Let's see.")).toEqual(["Well... I'm not sure.", "Let's see."]);
  });

  it("does not split on punctuation followed by a lowercase continuation", () => {
    expect(splitSentences('"Stop!" and ran down the hall.')).toEqual(['"Stop!" and ran down the hall.']);
  });

  it("splits on a line-break sentinel (verse lines in one block)", () => {
    expect(splitSentences("row row row your boat\u0000gently down the stream")).toEqual([
      "row row row your boat",
      "gently down the stream",
    ]);
  });

  it("returns nothing for empty input", () => {
    expect(splitSentences("")).toEqual([]);
  });
});

describe("hashText", () => {
  it("is stable for the same text", () => {
    expect(hashText("Call me Ishmael.")).toBe(hashText("Call me Ishmael."));
  });

  it("ignores incidental whitespace differences", () => {
    expect(hashText("Call  me   Ishmael.")).toBe(hashText("Call me Ishmael."));
    expect(hashText("  Call me Ishmael.  ")).toBe(hashText("Call me Ishmael."));
  });

  it("differs when the text actually differs", () => {
    expect(hashText("Call me Ishmael.")).not.toBe(hashText("Call me Spood."));
  });
});

describe("extractParagraphs / segmentChapter", () => {
  function el(tag: string, text: string): HTMLElement {
    const e = document.createElement(tag);
    e.textContent = text;
    return e;
  }

  it("collects block-level paragraphs in document order, skipping empty ones", () => {
    const root = document.createElement("div");
    root.append(el("p", "First paragraph."), el("p", "  "), el("h2", "A Heading"), el("p", "Second paragraph."));
    expect(extractParagraphs(root)).toEqual(["First paragraph.", "A Heading", "Second paragraph."]);
  });

  it("numbers paragraphs and sentences from 1, each hashed", () => {
    const root = document.createElement("div");
    root.append(el("p", "Call me Ishmael. I thought I would sail."), el("p", "The next paragraph."));

    const segmented = segmentChapter(root);
    expect(segmented.map((p) => p.index)).toEqual([1, 2]);
    expect(segmented[0].sentences.map((s) => [s.index, s.text])).toEqual([
      [1, "Call me Ishmael."],
      [2, "I thought I would sail."],
    ]);
    expect(segmented[0].hash).toBe(hashText(segmented[0].text));
    expect(segmented[0].sentences[0].hash).toBe(hashText("Call me Ishmael."));
  });

  it("doesn't double-count a block nested inside another block", () => {
    const root = document.createElement("div");
    const blockquote = document.createElement("blockquote");
    blockquote.append(el("p", "Quoted text."));
    root.append(blockquote);
    expect(extractParagraphs(root)).toEqual(["Quoted text."]);
  });
});
