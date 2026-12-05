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
    text-align: left;
    cursor: pointer;
    padding: 0.2rem 0;
    font-size: 0.9em;
    color: #333;
    width: 100%;
  }

  button:hover {
    color: #396cd8;
  }
</style>
