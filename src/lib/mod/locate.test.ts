import { describe, expect, it } from "vitest";
import {
  locateChapter,
  PARAGRAPH_REF_ATTR,
  SENTENCE_REF_ATTR,
  type ChapterBoundary,
} from "./locate";

function freshRoot(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

describe("locateChapter — single chapter", () => {
  it("numbers paragraphs and sentences from 1 and tags both with ref/hash", () => {
    const root = freshRoot("<p>Call me Ishmael. I thought I would sail.</p><p>The next paragraph.</p>");
    const located = locateChapter(root, [{ chapterIndex: 0 }]);

    expect(located.map((p) => p.ref)).toEqual(["0:1", "0:2"]);
    expect(located[0].sentences.map((s) => s.ref)).toEqual(["0:1:1", "0:1:2"]);
    expect(root.querySelectorAll(`[${PARAGRAPH_REF_ATTR}]`)).toHaveLength(2);
    expect(root.querySelectorAll(`[${SENTENCE_REF_ATTR}]`)).toHaveLength(3);
  });

  it("skips empty paragraphs entirely, without leaving a gap in numbering", () => {
    const root = freshRoot("<p>First.</p><p>   </p><p>Second.</p>");
    const located = locateChapter(root, [{ chapterIndex: 0 }]);
    expect(located.map((p) => p.ref)).toEqual(["0:1", "0:2"]);
  });
});

describe("locateChapter — multiple flat chapters sharing one spine file", () => {
  it("resets paragraph numbering at each chapter boundary", () => {
    const root = freshRoot(
      '<h2 id="ch1">Chapter One</h2><p>First chapter, first paragraph.</p>' +
        '<h2 id="ch2">Chapter Two</h2><p>Second chapter, first paragraph.</p><p>Second chapter, second paragraph.</p>',
    );
    const boundaries: ChapterBoundary[] = [
      { chapterIndex: 5 },
      { chapterIndex: 6, anchorId: "ch2" },
    ];
    const located = locateChapter(root, boundaries);

    // The <h2> itself is a block too (BLOCK_TAGS includes h2), so it's
    // paragraph 1 of its own chapter, same as a real heading would be.
    expect(located.map((p) => p.ref)).toEqual(["5:1", "5:2", "6:1", "6:2", "6:3"]);
  });
});

describe("locateChapter — re-entrant on the same root", () => {
  it("reads back the same tags on a second call instead of double-wrapping", () => {
    const root = freshRoot("<p>Call me Ishmael.</p>");
    const first = locateChapter(root, [{ chapterIndex: 0 }]);
    const second = locateChapter(root, [{ chapterIndex: 0 }]);

    expect(second).toEqual(first);
    // Not re-wrapped: still exactly one sentence span, not nested spans.
    expect(root.querySelectorAll(`[${SENTENCE_REF_ATTR}]`)).toHaveLength(1);
  });

  it("re-wraps fresh content after the root's innerHTML is replaced", () => {
    // Regression test for a real bug: an earlier version marked "already
    // wrapped" with an attribute set on `root` itself, which survives
    // `root.innerHTML = ...` (that only replaces children, never root's own
    // attributes) — so every chapter after the first wrongly took the
    // "already wrapped" shortcut and silently returned nothing for its own,
    // not-yet-tagged content. See locateChapter's own comment for the
    // history; this test just pins the current, correct behavior.
    const root = freshRoot("<p>Chapter five text.</p>");
    locateChapter(root, [{ chapterIndex: 4 }]);

    root.innerHTML = "<p>Chapter six text.</p>";
    const located = locateChapter(root, [{ chapterIndex: 5 }]);

    expect(located).toHaveLength(1);
    expect(located[0].ref).toBe("5:1");
    expect(located[0].element.textContent).toBe("Chapter six text.");
  });
});
