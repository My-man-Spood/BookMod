# BookMod Mod System — Design

Status: **mostly implemented.** The anchoring scheme, the `.bookmod` format, the
application engine, in-place authoring (click-to-edit, paragraph reconciliation), and
character renaming (including its Characters panel UI) are all built — see each
section below for where. What's still deferred is called out explicitly in its own
section, and in "Deferred / not designed yet" at the end. This document captures the
reasoning the implementation followed, so it survives past the conversations that
produced it.

## Constraints that shape everything below

- The program is distributed; books and mods are never hosted or distributed by it.
  Mods must not carry large verbatim excerpts of copyrighted text — the format and the
  anchoring granularity are both designed around keeping any single mod's footprint of
  original text as small as possible (same legal posture as a `.patch` file: it
  describes a change, it isn't a copy of the thing being changed).
- A mod author and a mod reader may not have byte-identical copies of "the same" book
  (different edition, different conversion/digitization). The anchoring scheme has to
  degrade safely — fail loudly with a clear "doesn't match" rather than silently
  misapplying — rather than assuming files always match.

## Anchoring: not CFI

The reader already uses EPUB CFIs (`epubcfi(/6/14!/4/2/16,/1:0,/1:5)`) for its own
bookmarking (`lastCfi` in `src/lib/library.ts`) — see `architecture.md`. CFIs are a
path into one specific file's literal HTML structure (spine index → DOM child-index
chain → character offset). That's perfect for a bookmark, which only ever has to work
against the one file it was created from. It's a poor fit for mods: two different
conversions of "the same book" can have different markup under the hood, so the same
CFI can point at the wrong place, or nowhere, in someone else's copy.

Instead, mods anchor to **semantic position**: `chapter:paragraph:sentence`, e.g.
`3:28:4` = chapter 3, paragraph 28, sentence 4. Granularity is optional going down —
`3:28` addresses the whole paragraph (only valid for deletion, see below) — but anchors
are always computed against the book's **pristine original text**, never against
another mod's output (except for declared child mods — see "Mod composition").

- **Chapter** = the book's own table-of-contents index, flattened depth-first (see
  `flattenToc` in `chapterLoader.ts`) — not the spine's. Several real-world EPUBs
  (Gutenberg conversions especially) pack multiple logical chapters into one spine
  XHTML file, with the TOC pointing at anchor ids *inside* it rather than giving each
  chapter its own file — confirmed on a Gutenberg Moby-Dick: 28 spine files, 135 TOC
  entries. Anchoring to spine index would make a mod's chapter numbering an accident of
  how one particular conversion happened to split its files, not the book's actual
  chapter structure. The TOC is the more stable reference point across differently-
  packaged editions of "the same book," since they still tend to agree on where
  chapters start even when their underlying file layout doesn't match at all. Risk: a
  genuinely different edition (a different translation, an abridgement, different
  front matter) can still disagree. Mitigated by hash verification below, not avoided
  outright.
- **Paragraph** = ordered block-level text elements within a chapter, skipping empty/
  decorative ones.
- **Sentence** = naive split on `.`/`!`/`?` plus a short abbreviation exception list
  (Mr., Dr., U.S., single initials, ellipses). This is a solved-ish problem
  (rule-based/statistical approaches like the Punkt algorithm do much better than naive
  splitting, with no ML needed) — start naive, swap in a better splitter later if
  testing shows it's too lossy. A local-model-assisted fallback for stubborn paragraphs
  is plausible but is a last resort, not a first move — the ambiguity here is narrow
  and mechanical (a short exception list), not the kind of problem that actually needs
  a model. Save model effort for character-alias discovery instead (see below).

**Every anchor used in a `changes` entry is paired with a hash** of the exact text at
that position when the mod was authored. Before applying a change, the app resolves
the anchor against the *reader's* copy of the book, re-hashes what's there, and
compares. Mismatch → refuse that change and tell the user, rather than guessing.

### The `+k` insertion rule — one rule, every level, recursive

To insert new content without renumbering anything that already exists, any address
component can take a `+k` suffix: `N+k` means "a new unit after existing N, before
N+1, slot k" (if there's no N+1 yet, it's simply the last one). This is the exact same
rule at every level, and it nests:

- A new sentence inside an existing paragraph: `3:28:6+1` (paragraph 28 already has 6
  sentences; this is a 7th, inserted after the others).
- A whole new paragraph between existing ones: `3:28+1` — but see below, this address
  alone never carries content.
- A whole new chapter: `3+1` — and it can have its own structure underneath it,
  addressed exactly like a real chapter: `3+1:1:1` is the first sentence of the first
  paragraph of that new chapter.

`N` can be `0`, at any level, meaning "after nothing" — i.e. before whatever's
currently first — even though nothing is ever actually numbered 0: `3:28:0+1` is a new
sentence before paragraph 28's current first one. The rule needs no special case for
this; "after existing N" already means exactly that when N happens to be 0.

### Content granularity: sentence-only, no exceptions but deletion

A `changes` entry only carries `content` when it's an insert or replace. **Content is
always sentence-level**, with no paragraph-level exception, because any op that
carries content risks reproducing near-verbatim original text alongside the change —
capping it to one sentence caps that risk. A paragraph-level ref (`3:28`, no sentence
component) is valid **only for deletion** (`content: null`), since a delete carries no
text at all and so has no copyright exposure regardless of granularity.

This means there's no such thing as "insert paragraph `3:28+1`" as a single op — a new
paragraph is a new paragraph *slot* populated by sentence-level inserts inside it:
`3:28+1:1`, `3:28+1:2`, `3:28+1:3`. The slot itself is implicit — it exists because
sentence refs inside it exist, it's never its own entry in `changes`.

A rewrite spanning multiple original sentences is several ops on adjacent refs
(replace one, delete another, insert a new one after), never a single op addressing a
range — there's no multi-ref range in this format at all, by design.

## Mod file format (`.bookmod`)

Plain JSON. Example:

```json
{
  "schema": "1.0",
  "splitter": "1.0",
  "meta": {
    "id": "ron-becomes-alex",
    "name": "Ron → Alex self-insert",
    "author": "...",
    "version": "1.0",
    "description": "..."
  },
  "target": {
    "title": "Harry Potter and the Half-Blood Prince",
    "author": "J.K. Rowling",
    "identifier": "urn:isbn:..."
  },
  "requires": null,
  "characters": [
    {
      "id": "ron",
      "aliases": [
        { "original": "Ron Weasley", "replacement": "Alex Forester" },
        { "original": "Ron", "replacement": "Alex" },
        { "original": "Won-Won", "replacement": "Wonny" }
      ],
      "excludedRefs": []
    }
  ],
  "changes": [
    { "ref": "3:28", "hash": "9f2a31", "content": null },
    { "ref": "3:28:4", "hash": "c81e04", "content": "New sentence text." },
    { "ref": "3:28+1:1", "content": "A whole new paragraph, as its first sentence." }
  ]
}
```

- **`schema`** versions the file format's own shape. **`splitter`** versions the
  paragraph/sentence-splitting algorithm used when the mod's refs were computed —
  these are deliberately separate. If the splitter improves later, an old mod's refs
  were computed against the old splitter's idea of where sentences fall; the app needs
  to keep old splitter versions runnable and use the one each mod was authored against,
  not always "latest." `meta.version` is a third, unrelated thing — the mod author's
  own version number for their own mod (future "update available" UX).
- **`target`** identifies the book: title/author for a human-readable sanity check,
  plus the EPUB's own `identifier` metadata (often an ISBN) when present. This is a
  sanity check shown before applying, not the real safety net — hash verification on
  each individual change is.
- **`characters`** is pure find/replace, applied at render time, with no anchoring at
  all — it matches text wherever it occurs, so it's inherently robust to edition
  differences. Each alias carries its *own* replacement (not one shared replacement
  for the whole character) — "Ron" → "Alex" and "Won-Won" → "Wonny" are independent
  pairs, not two spellings of the same substitution; the first alias is conventionally
  the character's full name, but that's a UI convention, not a separate field.
  `excludedRefs` (`${sentenceRef}:${aliasOriginal}` strings) is the disambiguation
  escape hatch for an alias that collides across characters (e.g. a bare "Barty
  Crouch" matching both Sr. and Jr.) — each entry excludes every match of that one
  alias within that one sentence from this character's rename, rather than attempting
  real entity disambiguation. See "Character renaming" below for how it actually
  displays.
- **`changes`** is the anchored diff described above.
- **`requires`** (see "Mod composition") names a parent mod this one is built on top of.

**`content` is plain text plus a small safe markup subset** (basic emphasis, blank
line = paragraph break inside a multi-sentence insert) — **never raw HTML**. Mod files
come from third parties and get rendered inside the app; treating `content` as data we
render ourselves, rather than markup we trust, isn't optional.

## Character renaming: a display-time overlay, never baked into source

Renaming is designed (and built, as of the Characters panel) the same way the reader
already handles light/dark/sepia themes — a transform applied at render time, never
mutating the underlying text. The book's own source text always keeps the character's
real name, at every layer, forever. The app actively discourages authoring a rename by
hand-editing text — character renames belong in the dedicated character list
(`src/lib/CharacterPanel.svelte`, a right-side panel with a character list and an
add/edit detail view, author mode only), not as ad-hoc find/replace changes.

Applied as a pass over every sentence span in `goToChapter`, after structural changes
(`$lib/mod/rename.ts`'s `applyCharacterRenames`) — a matched run is wrapped in its own
`[data-bookmod-renamed]` span carrying the original text as an attribute, both so
`enterEditMode` can show (and let the user edit) the real name instead of the
substitution for as long as that sentence/paragraph is being edited
(`revertRenameDisplay`, undone again once editing ends), and so the UI below can read
it back without re-deriving it. Matching is word-boundary-aware (won't match "Ron"
inside "Ronald") and longest-alias-first (so "Ron Weasley" wins over the bare "Ron"
alias of the same character, when both would otherwise match the same text).

The replacement always shows — renaming isn't gated by Mod View, unlike every other
mod-applied change — but the visible cue that it *is* a substitution (bold, accent
color, dotted underline) only shows with Mod View on, same gating as the orange
"changed" sentence highlight. Hovering a renamed name shows a tooltip
(`original → replacement`) regardless of Mod View, with a link back to that
character's entry in the Characters panel (author mode only) — built generically
enough that a later pass could show the same tooltip for *any* known character's name,
renamed or not, as a quick way to jump to their profile.

The Characters panel's "appearances" list (`$lib/mod/bookIndex.ts`'s
`scanBookForAliases`) answers "where does this character show up" by rendering every
chapter's section headlessly (never attached to the visible document) and reusing
`locateChapter` against it, same sentence-splitting the live reader uses — scanned
lazily per character (not up front for the whole book) and cached for the session.
Each hit is clickable, jumping the reader to that chapter/page and briefly flashing
the sentence-hover outline. Each hit also carries its own exclude toggle, writing into
that character's `excludedRefs` — the practical answer to the Sr./Jr.-style
disambiguation edge case mentioned above.

## Mod composition: siblings vs. children

Two unrelated mods (no declared relationship) are **siblings**. Both anchor
independently to the pristine original book — nothing about the scheme above changes
for this, the common case. If two enabled sibling mods both touch the same ref, the
default policy is last-in-the-list wins, with a per-collision UI toggle to flip which
one wins, or view both — this is an application-engine/UI concern, not a file-format
one; the format already gives us what detection needs (comparing two `changes` lists
for overlapping refs is cheap).

A mod can declare `requires` on another mod, becoming its **child**. The dependency is
treated the way a real derivative work would be: the child's `changes` refs/hashes are
computed against — and verified against — the *parent's resulting text*, not the
original book. Applying a child means first resolving its whole ancestor chain back to
the original book, in order (same shape as a stack of git commits). A few rules keep
this consistent with the "renames are never in the source text" rule above:

- The "virtual book" a child indexes against includes only the parent's **structural**
  changes (insert/replace/delete) — never the parent's character renames. Renames
  aren't part of source text at any layer, so they can't be part of what gets indexed
  or hashed either.
- Renames instead accumulate as an independent, cumulative display pass: parent's
  rename list, then the child's own layered on top. A child re-renaming something its
  parent already renamed is legal and well-defined.
- A child doesn't need to redeclare its parent's `characters` list — it inherits it,
  and layers its own on top.
- If a parent mod is later updated by its author, a child built against the old
  version just fails its hash checks against the new parent text — the same failure
  mode as "this mod doesn't match your edition of the book," already handled, no
  special case needed. `requires` should pin a version (`{ "id": "...", "version":
  "1.0" }`, not just an id) purely so the resulting error message can name the
  mismatch specifically, rather than a generic "doesn't apply."

## Deferred / not designed yet

- Sibling-collision UI (the per-collision override toggle) — `applyMods`
  (`$lib/mod/apply.ts`) applies mods in list order with no collision *detection*; two
  mods touching the same ref both get hash-verified independently and "last in the
  list wins" falls out of that ordering for free, but there's no UI surfacing that a
  collision happened at all, let alone a way to flip which one wins or view both.
- Author-side tooling: a richer authoring project format (likely SQLite — scene lists,
  character-appearance tracking, draft state, anything else useful mid-authoring) that
  an "export mod" action flattens down into the `.bookmod` shape above. The export
  target is already designed to be minimal specifically so this works without
  reshaping it later.
- Sentence-splitter quality (naive first, Punkt-style or an existing library later if
  needed).
- Local-model-assisted character-alias discovery (scan a book, propose nickname/alias
  candidates for a character profile) — the one place in this whole design where a
  model is actually the right tool, as opposed to sentence splitting.
