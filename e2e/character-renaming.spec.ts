import { test, expect, type Locator } from "@playwright/test";

// Covers the Characters panel end to end: adding a character renames their
// name everywhere it appears, the rename always shows but its highlight
// cue only shows with Mod View on, editing a sentence containing a renamed
// name shows (and edits) the real original name, and canceling that edit
// correctly restores the rename rather than accidentally saving the
// renamed text as a brand new sentence change (see endEditMode in
// +page.svelte — a real bug this suite caught: toggling contentEditable
// off while still focused fired a synchronous blur that re-entered
// confirmEdit with the just-restored, already-renamed text).

async function clickSentence(locator: Locator) {
  await locator.hover();
  await locator.page().waitForTimeout(100);
  await locator.click();
}

async function setUpDraftModInChapter1(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByTestId("import-book").click();
  await page.getByTestId("viewer-content").waitFor();
  await page.getByTestId("back-to-library").click();
  await page.getByTestId("create-mod").click();
  await page.getByTestId("mod-list-edit").click();
  await page.getByTestId("viewer-content").waitFor();
  await page.getByText("Contents", { exact: true }).click();
  await page.getByRole("button", { name: "CHAPTER 1. Loomings.", exact: true }).click();
  await page.getByText("Call me Ishmael.").waitFor();
}

async function addCharacter(page: import("@playwright/test").Page, original: string, replacement: string) {
  await page.getByTestId("characters-toggle").click();
  await page.getByTestId("add-character").click();
  await page.getByTestId("alias-original-input").fill(original);
  await page.getByTestId("alias-replacement-input").fill(replacement);
  await page.getByTestId("character-detail-back").click();
  await page.getByTestId("viewer-content").getByText(replacement).first().waitFor();
}

test("adding a character renames every occurrence, always, in the chapter", async ({ page }) => {
  await setUpDraftModInChapter1(page);
  await addCharacter(page, "Ishmael", "Spood");

  const sentence = page.locator('[data-bookmod-sentence-ref="5:2:1"]');
  await expect(sentence).toHaveText("Call me Spood.");
  await expect(sentence.locator("[data-bookmod-renamed]")).toHaveCount(1);
});

test("the rename highlight only shows with Mod View on, the rename text always does", async ({ page }) => {
  await setUpDraftModInChapter1(page);
  await addCharacter(page, "Ishmael", "Spood");

  const sentence = page.locator('[data-bookmod-sentence-ref="5:2:1"]');
  // editMod() turns Mod View on by default when entering author mode —
  // toggle it off first to check the "always renamed, cue optional" split.
  await page.getByTestId("mod-view-toggle").click();
  await expect(page.getByTestId("viewer-content")).not.toHaveClass(/mod-viz/);
  await expect(sentence).toHaveText("Call me Spood.");

  await page.getByTestId("mod-view-toggle").click();
  await expect(page.getByTestId("viewer-content")).toHaveClass(/mod-viz/);
  await expect(sentence).toHaveText("Call me Spood.");
});

test("hovering a renamed name shows a tooltip with a link back to the character panel", async ({ page }) => {
  await setUpDraftModInChapter1(page);
  await addCharacter(page, "Ishmael", "Spood");
  await page.getByTestId("characters-toggle").click(); // close the panel first

  const span = page.locator("[data-bookmod-renamed]").first();
  await span.hover();
  await page.waitForTimeout(150);

  await expect(page.locator(".rename-tooltip-label")).toHaveText("Ishmael → Spood");
  await page.getByText("Open in Characters").click();

  await expect(page.getByTestId("character-detail-back")).toBeVisible();
  await expect(page.getByTestId("alias-original-input").first()).toHaveValue("Ishmael");
});

test("editing a renamed sentence shows the real name, and canceling restores the rename (not a new change)", async ({
  page,
}) => {
  await setUpDraftModInChapter1(page);
  await addCharacter(page, "Ishmael", "Spood");
  await page.getByTestId("characters-toggle").click();

  const sentence = page.locator('[data-bookmod-sentence-ref="5:2:1"]');
  await clickSentence(sentence);
  await expect(sentence).toHaveAttribute("contenteditable", "true");
  await expect(sentence).toHaveText("Call me Ishmael.");

  await page.keyboard.press("Escape");

  await expect(sentence).toHaveText("Call me Spood.");
  await expect(sentence.locator("[data-bookmod-renamed]")).toHaveCount(1);
});

test("a character rename persists across reload", async ({ page }) => {
  await setUpDraftModInChapter1(page);
  await addCharacter(page, "Ishmael", "Spood");
  await page.getByTestId("characters-toggle").click();

  await page.waitForTimeout(300);
  await page.reload();

  await page.getByTestId("book-tile").click();
  await page.getByTestId("read-book").click();
  await page.getByTestId("viewer-content").waitFor();
  await page.getByText("Contents", { exact: true }).click();
  await page.getByRole("button", { name: "CHAPTER 1. Loomings.", exact: true }).click();

  await expect(page.locator('[data-bookmod-sentence-ref="5:2:1"]')).toHaveText("Call me Spood.");
});

test("the appearances list finds the character's name and jumping to it closes the panel", async ({ page }) => {
  await setUpDraftModInChapter1(page);
  await addCharacter(page, "Ishmael", "Spood");
  // addCharacter's closeDetail leaves the panel open, on the list view —
  // no need to reopen it here.
  await page.getByTestId("character-list-edit").click();

  const rows = page.getByTestId("appearance-row");
  await expect(rows.first()).toBeVisible({ timeout: 10000 });
  await expect(rows.first().locator("mark")).toHaveText("Ishmael");

  await rows.first().click();
  await expect(page.getByTestId("character-detail-back")).not.toBeVisible();
});
