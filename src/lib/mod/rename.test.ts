import { describe, expect, it } from "vitest";
import {
  applyCharacterRenames,
  excludeKey,
  findAliasOffsets,
  revertRenameDisplay,
  RENAME_ATTR,
  RENAME_ORIGINAL_ATTR,
  RENAME_CHAR_ATTR,
} from "./rename";
import { SENTENCE_REF_ATTR } from "./locate";
import type { BookModCharacter } from "./apply";

// Returns the *container*, not the sentence span itself — applyCharacterRenames
// finds sentences via contentEl.querySelectorAll(...), which only searches
// descendants, same as its real caller (the chapter container, never the
// sentence span itself).
function buildSentence(ref: string, text: string): { container: HTMLElement; sentence: HTMLElement } {
  const container = document.createElement("div");
  const span = document.createElement("span");
  span.setAttribute(SENTENCE_REF_ATTR, ref);
  span.textContent = text;
  container.append(span);
  document.body.append(container);
  return { container, sentence: span };
}

const ron: BookModCharacter = {
  id: "ron",
  aliases: [
    { original: "Ron Weasley", replacement: "Sam Forester" },
    { original: "Ron", replacement: "Sam" },
    { original: "Won-Won", replacement: "Sammy Sam" },
  ],
};

describe("findAliasOffsets", () => {
  it("finds a word-boundary match", () => {
    expect(findAliasOffsets("Call me Ishmael.", "Ishmael")).toEqual([8]);
  });

  it("does not match inside a longer word", () => {
    expect(findAliasOffsets("Ronald wandered the patron's hall.", "Ron")).toEqual([]);
  });

  it("finds multiple occurrences", () => {
    expect(findAliasOffsets("Ron said Ron would go.", "Ron")).toEqual([0, 9]);
  });

  it("matches at string start/end with no adjacent word chars", () => {
    expect(findAliasOffsets("Ron.", "Ron")).toEqual([0]);
  });
});

describe("applyCharacterRenames", () => {
  it("replaces the longer alias instead of the shorter one it contains", () => {
    const { container } = buildSentence("5:2:1", "Ron Weasley walked in.");
    applyCharacterRenames(container, [ron]);
    const span = container.querySelector(`[${RENAME_ATTR}]`);
    expect(span?.textContent).toBe("Sam Forester");
    expect(span?.getAttribute(RENAME_ORIGINAL_ATTR)).toBe("Ron Weasley");
    expect(container.textContent).toBe("Sam Forester walked in.");
  });

  it("replaces a bare alias not part of a longer match", () => {
    const { container } = buildSentence("5:2:1", "Ron walked in.");
    applyCharacterRenames(container, [ron]);
    expect(container.textContent).toBe("Sam walked in.");
    const span = container.querySelector(`[${RENAME_ATTR}]`);
    expect(span?.getAttribute(RENAME_CHAR_ATTR)).toBe("ron");
  });

  it("replaces every alias occurring in the same sentence", () => {
    const { container } = buildSentence("5:2:1", "Ron looked at Won-Won and Ron Weasley.");
    applyCharacterRenames(container, [ron]);
    expect(container.textContent).toBe("Sam looked at Sammy Sam and Sam Forester.");
    expect(container.querySelectorAll(`[${RENAME_ATTR}]`)).toHaveLength(3);
  });

  it("does nothing when no character has any aliases", () => {
    const { container } = buildSentence("5:2:1", "Ron walked in.");
    applyCharacterRenames(container, [{ id: "ron", aliases: [] }]);
    expect(container.textContent).toBe("Ron walked in.");
  });

  it("skips a match whose sentence ref is in excludedRefs", () => {
    const { container } = buildSentence("5:2:1", "Ron walked in.");
    const excluded: BookModCharacter = { ...ron, excludedRefs: [excludeKey("5:2:1", "Ron")] };
    applyCharacterRenames(container, [excluded]);
    expect(container.textContent).toBe("Ron walked in.");
  });

  it("does not rename a different sentence's excluded ref", () => {
    const { container } = buildSentence("5:2:2", "Ron walked in.");
    const excluded: BookModCharacter = { ...ron, excludedRefs: [excludeKey("5:2:1", "Ron")] };
    applyCharacterRenames(container, [excluded]);
    expect(container.textContent).toBe("Sam walked in.");
  });
});

describe("revertRenameDisplay", () => {
  it("unwraps a renamed span back to its original text", () => {
    const { container } = buildSentence("5:2:1", "Ron Weasley walked in.");
    applyCharacterRenames(container, [ron]);
    expect(container.textContent).toBe("Sam Forester walked in.");

    revertRenameDisplay(container);
    expect(container.textContent).toBe("Ron Weasley walked in.");
    expect(container.querySelector(`[${RENAME_ATTR}]`)).toBeNull();
  });

  it("is a no-op on an element with no renamed spans", () => {
    const { container } = buildSentence("5:2:1", "Plain text.");
    revertRenameDisplay(container);
    expect(container.textContent).toBe("Plain text.");
  });
});
