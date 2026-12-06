import { describe, expect, it } from "vitest";
import { applyMods, CHANGED_ATTR, type BookMod } from "./apply";
import type { LocatedParagraph, LocatedSentence } from "./locate";

// Builds a LocatedParagraph backed by real jsdom elements (appended under
// document.body so isConnected checks in apply.ts behave the same as they
// would against the real reader DOM) — apply.ts calls real Element methods
// (.after/.before/.remove/createElement), so faithfully exercising those
// needs real elements, not hand-rolled stand-ins.
function buildParagraph(ref: string, sentences: Array<{ ref: string; hash: string; text: string }>): LocatedParagraph {
  const p = document.createElement("p");
  document.body.append(p);
  const located: LocatedSentence[] = sentences.map((s, i) => {
    if (i > 0) p.append(" ");
    const span = document.createElement("span");
    span.textContent = s.text;
    p.append(span);
    return { ref: s.ref, hash: s.hash, element: span };
  });
  return { ref, hash: `${ref}-hash`, element: p, sentences: located };
}

function mod(id: string, changes: BookMod["changes"]): BookMod {
  return { schema: "1.0", splitter: "1.0", meta: { id, name: id }, changes };
}

const paragraph = () =>
  buildParagraph("5:2", [
    { ref: "5:2:1", hash: "h1", text: "Call me Ishmael." },
    { ref: "5:2:2", hash: "h2", text: "Some years ago." },
    { ref: "5:2:3", hash: "h3", text: "I thought I would sail." },
  ]);

describe("applyMods — sentence replace", () => {
  it("replaces a sentence's text and tags it as changed", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "5:2:1", hash: "h1", content: "Call me Spood." }])], [p]);
    expect(results).toEqual([{ modId: "m1", ref: "5:2:1", status: "applied" }]);
    expect(p.sentences[0].element.textContent).toBe("Call me Spood.");
    expect(p.sentences[0].element.hasAttribute(CHANGED_ATTR)).toBe(true);
  });

  it("refuses a mismatched hash and leaves the text untouched", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "5:2:1", hash: "wrong", content: "Call me Spood." }])], [p]);
    expect(results).toEqual([{ modId: "m1", ref: "5:2:1", status: "hash-mismatch" }]);
    expect(p.sentences[0].element.textContent).toBe("Call me Ishmael.");
  });

  it("applies unverified when no hash is given at all", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "5:2:1", content: "Call me Spood." }])], [p]);
    expect(results).toEqual([{ modId: "m1", ref: "5:2:1", status: "applied" }]);
  });

  it("reports not-found for a ref outside the located chapter", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "9:1:1", hash: "h1", content: "x" }])], [p]);
    expect(results).toEqual([{ modId: "m1", ref: "9:1:1", status: "not-found" }]);
  });
});

describe("applyMods — sentence delete", () => {
  it("removes the sentence element entirely", () => {
    const p = paragraph();
    applyMods([mod("m1", [{ ref: "5:2:2", hash: "h2", content: null }])], [p]);
    expect(p.sentences[1].element.isConnected).toBe(false);
  });
});

describe("applyMods — paragraph-level ref", () => {
  it("deletes the whole paragraph", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "5:2", content: null }])], [p]);
    expect(results).toEqual([{ modId: "m1", ref: "5:2", status: "applied" }]);
    expect(p.element.isConnected).toBe(false);
  });

  it("refuses content on a paragraph-level ref", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "5:2", content: "a whole rewrite" }])], [p]);
    expect(results[0].status).toBe("unsupported");
  });
});

describe("applyMods — N+k sentence insertion", () => {
  it("inserts after an existing sentence", () => {
    const p = paragraph();
    applyMods([mod("m1", [{ ref: "5:2:1+1", content: "A brand new line." }])], [p]);
    expect(p.element.textContent).toContain("Call me Ishmael. A brand new line. Some years ago.");
  });

  it("chains two consecutive inserts into the same gap in order", () => {
    const p = paragraph();
    applyMods(
      [
        mod("m1", [
          { ref: "5:2:1+1", content: "First new." },
          { ref: "5:2:1+2", content: "Second new." },
        ]),
      ],
      [p],
    );
    expect(p.element.textContent).toContain("Call me Ishmael. First new. Second new. Some years ago.");
  });

  it("0+k inserts before the paragraph's own first sentence", () => {
    const p = paragraph();
    applyMods([mod("m1", [{ ref: "5:2:0+1", content: "A brand new opener." }])], [p]);
    expect(p.element.textContent).toContain("A brand new opener. Call me Ishmael.");
  });

  it("chains two consecutive 0+k inserts in order before the first sentence", () => {
    const p = paragraph();
    applyMods(
      [
        mod("m1", [
          { ref: "5:2:0+1", content: "First new." },
          { ref: "5:2:0+2", content: "Second new." },
        ]),
      ],
      [p],
    );
    expect(p.element.textContent).toContain("First new. Second new. Call me Ishmael.");
  });
});

describe("applyMods — multiple mods", () => {
  it("applies sibling mods independently; later in the list wins on ref collision", () => {
    const p = paragraph();
    const results = applyMods(
      [
        mod("m1", [{ ref: "5:2:1", hash: "h1", content: "First mod's version." }]),
        mod("m2", [{ ref: "5:2:1", hash: "h1", content: "Second mod's version." }]),
      ],
      [p],
    );
    expect(results).toEqual([
      { modId: "m1", ref: "5:2:1", status: "applied" },
      { modId: "m2", ref: "5:2:1", status: "applied" },
    ]);
    expect(p.sentences[0].element.textContent).toBe("Second mod's version.");
  });
});

describe("applyMods — unsupported ops", () => {
  it("reports unsupported for a whole-new-chapter insert", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "9+1:1:1", content: "x" }])], [p]);
    expect(results[0].status).toBe("unsupported");
  });

  it("reports malformed refs as unsupported rather than crashing", () => {
    const p = paragraph();
    const results = applyMods([mod("m1", [{ ref: "not-a-ref", content: "x" }])], [p]);
    expect(results[0].status).toBe("unsupported");
  });
});
