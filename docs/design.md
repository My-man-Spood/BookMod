# BookMod Design System

This documents the app's visual identity so new screens/features extend it instead of
reinventing styling each time. Source of truth for values: `src/lib/styles/tokens.css`
(imported globally via `src/routes/+layout.svelte`). Change values there, not in
component `<style>` blocks.

## Principles

1. **Dark-first chrome.** The app shell (headers, library grid, panels, buttons) is
   dark. This is independent from the *reading* theme (light/dark/sepia), which stays
   user-selectable per `src/lib/settings.ts` — that's about reading comfort, not app
   identity.
2. **Overlays never reflow content.** Any panel that opens on top of the reading view
   (table of contents, settings) is `position: absolute` within `.reader-body`, not a
   flex sibling. The book's text must never shift when a panel opens or closes.
3. **Motion is fast and functional, never decorative.** Transitions exist to orient the
   user (something slid in from the left, something faded in near where they clicked),
   not to be admired. Everything uses `--duration-fast` (120ms) or `--duration-base`
   (180ms) with `--ease-snappy`. If a transition feels like it's "playing," it's too
   slow — shorten it before trying a different easing.
4. **Controls reveal themselves on intent, not by default.** Page-turn controls (the
   edge-hover prev/next buttons) are invisible until the cursor approaches the book's
   edge. Chrome should get out of the way of the content being read.

## Tokens

All defined in `src/lib/styles/tokens.css`.

| Group | Token | Value | Use |
|---|---|---|---|
| Surface | `--color-bg` | `#0a0908` | App background (Black) |
| Surface | `--color-surface` | `#1a1512` | Headers, panels |
| Surface | `--color-surface-raised` | `#5e503f` | Buttons, raised elements (Stone Brown) |
| Surface | `--color-border` | `rgba(169,146,125,0.2)` | Default dividers (Dusty Taupe tint) |
| Surface | `--color-border-strong` | `rgba(169,146,125,0.35)` | Hover emphasis |
| Text | `--color-text` | `#f2f4f3` | Primary text (White Smoke) |
| Text | `--color-text-muted` | `#a9927d` | Secondary text, meta, labels (Dusty Taupe) |
| Text | `--color-text-faint` | `#5e503f` | Disabled/placeholder (Stone Brown) |
| Accent | `--color-accent` | `#a8324a` | Borders, active/selected state — a brightened Night Bordeaux; the raw swatch (`#49111c`) is too dark to read as foreground |
| Accent | `--color-accent-soft` | `rgba(73,17,28,0.35)` | Background wash behind active/hovered items, at Night Bordeaux's true depth |
| Accent | `--color-accent-text` | `#e3aab4` | Text sitting *on top of* `--color-accent-soft` (e.g. hovered TOC item) — `--color-accent` itself is too close in value to its own soft background to stay legible there |
| Status | `--color-error` | `#f87171` | Error text |
| Status | `--color-error-soft` | `rgba(248,113,113,0.12)` | Error banner background |
| Elevation | `--shadow-panel` | `0 8px 24px rgba(0,0,0,0.45)` | Any floating panel/overlay |
| Spacing | `--space-1`…`--space-6` | 4px → 32px (4px base) | All padding/gap/margin |
| Radius | `--radius-sm/md/lg` | 4px / 8px / 12px | sm = buttons/list items, md = panels |
| Motion | `--duration-fast` | 120ms | Hover states, small reveals |
| Motion | `--duration-base` | 180ms | Panel open/close |
| Motion | `--ease-snappy` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | All CSS transitions |
| Type | `--font-sans` | Inter, system fallback | All UI text |
| Type | `--text-sm/base/lg` | 0.85 / 0.95 / 1.1rem | Body copy scale |

**Note on motion implementation:** CSS `transition:` properties use `--ease-snappy`
directly. Svelte's `transition:fly`/`transition:fade` directives need a JS easing
*function*, not a CSS string — those use `cubicOut` from `svelte/easing`, which is the
closest JS equivalent and gives the same fast-decelerating feel. Keep durations here in
sync with the CSS tokens (120–160ms) even though they're passed as plain numbers.

## Component patterns

### Overlay panel
Used by: table of contents (`.toc-panel`), settings (`.settings-panel`).

- Lives inside `.reader-body`, which is `position: relative; overflow: hidden`.
- The panel itself is `position: absolute`, `z-index: 20`, `background: var(--color-surface)`,
  `box-shadow: var(--shadow-panel)`.
- Enters/exits via `transition:fly` (TOC slides in from the left edge; settings drops in
  near where its toggle button lives), `duration` 140–160ms, `easing: cubicOut`.
- A full-cover `.scrim` button (`z-index: 10`, transparent, no visible dimming) sits
  behind open panels and in front of the content/edge-nav controls, so clicking
  anywhere outside the panel closes it without the page-turn controls interfering.
- The button that toggles a panel gets `class:active` while it's open, using the
  shared `button.active` rule (accent border + soft accent background).

### Edge-hover page controls
Used by: prev/next (`.edge-nav`).

- Absolutely positioned full-height strips (`72px` wide) pinned to the left/right edges
  of `.reader-body`.
- `opacity: 0` by default, `opacity: 1` on `:hover`, transition `var(--duration-fast)
  var(--ease-snappy)` — the only property that animates is opacity, kept deliberately
  simple and fast.
- A subtle gradient (`rgba(0,0,0,0.18)` fading to transparent, oriented inward from
  each edge) gives the revealed control some separation from the page without a hard
  edge or box.
- These sit below the scrim in stacking order, so they don't intercept clicks while a
  panel is open.

### Toggle button
Used by: "Contents", "Aa" (settings) header buttons.

- Same base `button` style as everywhere else; add `class:active={someBooleanState}`
  to get the accent treatment when the thing it toggles is open.

### Book tile (library grid)
- Cover art lifts on hover: `transform: translateY(-4px)` plus a slightly stronger
  shadow, both on `--duration-fast`. No layout shift — it's a transform, not a margin
  change.
- Covers without art fall back to a plain `--color-surface-raised` tile showing the
  title, not a broken-image icon.

### Error banner
- Sits inline above the content it concerns (library grid or reader), full-width,
  `--color-error-soft` background, `--color-error` text.
- When the error is a recoverable "file not found" case, an action button (e.g.
  "Relocate file…") sits in the same bar rather than a separate alert.

## Where things live

- `src/lib/styles/tokens.css` — all design tokens.
- `src/routes/+layout.svelte` — imports tokens globally.
- `src/routes/+page.svelte` — library + reader shell, most component patterns above.
- `src/lib/TocList.svelte` — recursive TOC item renderer, styled with the same tokens.
- `src/lib/settings.ts` — reading-theme CSS (light/dark/sepia) for book *content*,
  intentionally separate from app-chrome tokens above.
