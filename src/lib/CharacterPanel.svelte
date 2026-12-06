<script lang="ts">
  import type { BookModCharacter, CharacterAlias } from "./mod/apply";
  import { excludeKey } from "./mod/rename";
  import type { AliasAppearance } from "./mod/bookIndex";

  let {
    characters,
    openCharacterId,
    onSave,
    onClose,
    onScanAppearances,
    onJumpTo,
  }: {
    characters: BookModCharacter[];
    // Set by the page when opening the panel via the rename tooltip's
    // "Open in Characters" link — jumps straight to that character's
    // detail view instead of showing the list. Only consulted the moment
    // the panel opens (see the $effect below), not kept in sync afterward.
    openCharacterId?: string;
    // Called with the *whole* updated list on every add/edit/delete — this
    // component never writes the mod file itself, same division of labor
    // as TocList's onSelect: report the intent, let the page own persistence.
    onSave: (characters: BookModCharacter[]) => void;
    onClose: () => void;
    onScanAppearances: (character: BookModCharacter) => Promise<AliasAppearance[]>;
    onJumpTo: (appearance: AliasAppearance) => void;
  } = $props();

  let view = $state<"list" | "detail">("list");
  // undefined while adding a brand new character (not yet in `characters`
  // at all) — distinguishes "editing index 0" from "adding", since both
  // show the same detail view.
  let editingIndex = $state<number | undefined>(undefined);
  let draftId = $state("");
  let draftAliases = $state<CharacterAlias[]>([]);
  let draftExcludedRefs = $state<string[]>([]);

  let appearances = $state<AliasAppearance[] | undefined>(undefined);
  let loadingAppearances = $state(false);
  // Keyed by character id — switching back to a character already scanned
  // this session shows its cached results instantly instead of re-scanning
  // the whole book again.
  const appearanceCache = new Map<string, AliasAppearance[]>();

  function characterLabel(character: BookModCharacter): string {
    const first = character.aliases[0];
    return first?.replacement || first?.original || "(unnamed character)";
  }

  function openNew() {
    editingIndex = undefined;
    draftId = `char-${Date.now().toString(36)}`;
    draftAliases = [{ original: "", replacement: "" }];
    draftExcludedRefs = [];
    appearances = undefined;
    view = "detail";
  }

  function openEdit(index: number) {
    const character = characters[index];
    editingIndex = index;
    draftId = character.id;
    draftAliases = character.aliases.map((a) => ({ ...a }));
    draftExcludedRefs = [...(character.excludedRefs ?? [])];
    appearances = undefined;
    view = "detail";
    void scanAppearances(character);
  }

  // Jump straight to a character's detail view when the page asks for one
  // (see openCharacterId above) — re-runs whenever the panel is reopened
  // with a (possibly different) target, not just once on mount.
  $effect(() => {
    if (!openCharacterId) return;
    const index = characters.findIndex((c) => c.id === openCharacterId);
    if (index >= 0) openEdit(index);
  });

  function deleteCharacter(index: number) {
    onSave(characters.filter((_, i) => i !== index));
  }

  function addAliasRow() {
    draftAliases = [...draftAliases, { original: "", replacement: "" }];
  }

  function removeAliasRow(index: number) {
    draftAliases = draftAliases.filter((_, i) => i !== index);
  }

  // Back out of the detail view, persisting only if there's actually
  // something to save — a brand new character nobody typed a name into
  // yet is discarded rather than left in the list as an empty husk.
  function closeDetail() {
    const cleaned = draftAliases
      .map((a) => ({ original: a.original.trim(), replacement: a.replacement.trim() }))
      .filter((a) => a.original.length > 0);

    if (cleaned.length === 0) {
      view = "list";
      return;
    }

    const character: BookModCharacter = {
      id: draftId,
      aliases: cleaned,
      ...(draftExcludedRefs.length > 0 ? { excludedRefs: draftExcludedRefs } : {}),
    };

    if (editingIndex === undefined) {
      onSave([...characters, character]);
    } else {
      onSave(characters.map((c, i) => (i === editingIndex ? character : c)));
    }
    view = "list";
  }

  async function scanAppearances(character: BookModCharacter) {
    const cached = appearanceCache.get(character.id);
    if (cached) {
      appearances = cached;
      return;
    }
    loadingAppearances = true;
    try {
      const found = await onScanAppearances(character);
      appearanceCache.set(character.id, found);
      appearances = found;
    } finally {
      loadingAppearances = false;
    }
  }

  function isExcluded(appearance: AliasAppearance): boolean {
    return draftExcludedRefs.includes(excludeKey(appearance.ref, appearance.original));
  }

  function toggleExcluded(appearance: AliasAppearance) {
    const key = excludeKey(appearance.ref, appearance.original);
    const next = isExcluded(appearance) ? draftExcludedRefs.filter((k) => k !== key) : [...draftExcludedRefs, key];
    draftExcludedRefs = next;
    // Excluding/including is an explicit, deliberate click — unlike typing
    // in a name field, there's no "did they mean to commit this yet"
    // ambiguity, so it saves immediately rather than waiting for closeDetail.
    if (editingIndex !== undefined) {
      const character: BookModCharacter = {
        id: draftId,
        aliases: draftAliases,
        ...(next.length > 0 ? { excludedRefs: next } : {}),
      };
      onSave(characters.map((c, i) => (i === editingIndex ? character : c)));
    }
  }

  function renderContext(appearance: AliasAppearance): { before: string; match: string; after: string } {
    const { context, offset, original } = appearance;
    return {
      before: context.slice(0, offset),
      match: context.slice(offset, offset + original.length),
      after: context.slice(offset + original.length),
    };
  }
</script>

<div class="character-panel">
  {#if view === "list"}
    <div class="panel-header">
      <h3>Characters</h3>
      <button onclick={onClose} aria-label="Close characters panel">&times;</button>
    </div>
    <button class="add-character" data-testid="add-character" onclick={openNew}>+ Add Character</button>
    {#if characters.length === 0}
      <p class="empty">No characters yet.</p>
    {:else}
      <ul class="character-list">
        {#each characters as character, i (character.id)}
          <li>
            <span class="character-name" data-testid="character-list-name">{characterLabel(character)}</span>
            <button
              class="char-edit"
              data-testid="character-list-edit"
              onclick={() => openEdit(i)}
              aria-label={`Edit ${characterLabel(character)}`}
            >
              &#9998;
            </button>
            <button
              class="char-remove"
              onclick={() => deleteCharacter(i)}
              aria-label={`Remove ${characterLabel(character)}`}
            >
              &times;
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <div class="panel-header">
      <button
        class="back"
        data-testid="character-detail-back"
        onclick={closeDetail}
        aria-label="Back to character list"
      >
        &larr;
      </button>
      <h3>{editingIndex === undefined ? "New character" : characterLabel(characters[editingIndex])}</h3>
    </div>

    <div class="detail-section aliases-section">
      {#each draftAliases as alias, i (i)}
        <div class="alias-row">
          <div class="alias-fields">
            <input
              type="text"
              data-testid="alias-original-input"
              placeholder={i === 0 ? "Full name" : "Nickname / alias"}
              bind:value={alias.original}
            />
            <span class="alias-arrow">&rarr;</span>
            <input
              type="text"
              data-testid="alias-replacement-input"
              placeholder="Replace with"
              bind:value={alias.replacement}
            />
          </div>
          <button class="alias-remove" onclick={() => removeAliasRow(i)} aria-label="Remove this alias">
            &times;
          </button>
        </div>
      {/each}
      <button class="add-alias" onclick={addAliasRow}>+ Add alias</button>
    </div>

    <div class="detail-section appearances-section">
      <h4>Appearances</h4>
      {#if loadingAppearances}
        <p class="empty">Scanning the book&hellip;</p>
      {:else if !appearances}
        <p class="empty">Save a name above to search for its appearances.</p>
      {:else if appearances.length === 0}
        <p class="empty">No appearances found.</p>
      {:else}
        <ul class="appearance-list">
          {#each appearances as appearance (appearance.ref + ':' + appearance.offset)}
            {@const parts = renderContext(appearance)}
            <li class:excluded={isExcluded(appearance)}>
              <button
                class="appearance-context"
                data-testid="appearance-row"
                onclick={() => {
                  onJumpTo(appearance);
                  onClose();
                }}
              >
                {parts.before}<mark>{parts.match}</mark>{parts.after}
              </button>
              <button
                class="appearance-exclude"
                onclick={() => toggleExcluded(appearance)}
                aria-label={isExcluded(appearance) ? "Include this appearance" : "Exclude this appearance"}
                title={isExcluded(appearance) ? "Excluded from this character's rename" : "Exclude this one occurrence"}
              >
                {isExcluded(appearance) ? "↺" : "⊘"}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</div>

<style>
  .character-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    height: 100%;
    overflow-y: auto;
  }

  .panel-header {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .panel-header h3 {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: var(--text-base);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .panel-header button {
    flex-shrink: 0;
    padding: var(--space-1) var(--space-2);
  }

  .back {
    font-size: 1rem;
  }

  .add-character {
    width: 100%;
    font-size: var(--text-sm);
  }

  .empty {
    font-size: var(--text-sm);
    color: var(--color-text-muted);
  }

  .character-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .character-list li {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--color-surface-raised);
  }

  .character-name {
    flex: 1;
    min-width: 0;
    font-size: var(--text-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .char-edit,
  .char-remove {
    flex-shrink: 0;
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    line-height: 1;
    font-size: 0.75rem;
    border-radius: 50%;
  }

  .char-edit:hover {
    border-color: var(--color-accent);
    color: var(--color-accent-text);
  }

  .char-remove:hover {
    border-color: var(--color-error);
    color: var(--color-error);
  }

  .detail-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding-top: var(--space-3);
    border-top: 1px solid var(--color-border);
  }

  .detail-section h4 {
    margin: 0;
    font-size: var(--text-sm);
    color: var(--color-text-muted);
  }

  .alias-row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .alias-fields {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .alias-fields input {
    flex: 1;
    min-width: 0;
    border-radius: var(--radius-sm);
    border: 1px solid var(--color-border);
    background: var(--color-bg);
    color: var(--color-text);
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-sm);
  }

  .alias-fields input:focus {
    outline: none;
    border-color: var(--color-accent);
  }

  .alias-arrow {
    flex-shrink: 0;
    color: var(--color-text-faint);
  }

  .alias-remove {
    flex-shrink: 0;
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    line-height: 1;
    font-size: 0.75rem;
    border-radius: 50%;
  }

  .alias-remove:hover {
    border-color: var(--color-error);
    color: var(--color-error);
  }

  .add-alias {
    font-size: var(--text-sm);
  }

  .appearance-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    max-height: 40vh;
    overflow-y: auto;
  }

  .appearance-list li {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .appearance-list li.excluded {
    opacity: 0.5;
  }

  .appearance-context {
    flex: 1;
    min-width: 0;
    text-align: left;
    font-size: var(--text-sm);
    padding: var(--space-1) var(--space-2);
    white-space: normal;
    line-height: 1.4;
  }

  .appearance-context mark {
    background: var(--color-accent-soft);
    color: var(--color-accent-text);
    border-radius: var(--radius-sm);
    padding: 0 2px;
  }

  .appearance-exclude {
    flex-shrink: 0;
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    line-height: 1;
    font-size: 0.75rem;
    border-radius: 50%;
  }
</style>
