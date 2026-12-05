<script lang="ts">
  import TocList from "./TocList.svelte";
  import type { NavItem } from "epubjs/types/navigation";

  let {
    items,
    onSelect,
  }: { items: NavItem[]; onSelect: (href: string) => void } = $props();
</script>

<ul>
  {#each items as item (item.id)}
    <li>
      <button onclick={() => onSelect(item.href)}>{item.label}</button>
      {#if item.subitems && item.subitems.length > 0}
        <TocList items={item.subitems} {onSelect} />
      {/if}
    </li>
  {/each}
</ul>

<style>
  ul {
    list-style: none;
    margin: 0;
    padding-left: 0.75rem;
  }

  ul:first-child {
    padding-left: 0;
  }

  li {
    margin: 0.15rem 0;
  }

  button {
    background: none;
    border: none;
    border-radius: var(--radius-sm);
    text-align: left;
    cursor: pointer;
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-sm);
    color: var(--color-text);
    width: 100%;
    transition:
      background var(--duration-fast) var(--ease-snappy),
      color var(--duration-fast) var(--ease-snappy);
  }

  button:hover {
    color: var(--color-accent-text);
    background: var(--color-accent-soft);
  }
</style>
