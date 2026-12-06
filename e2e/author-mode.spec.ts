import { test, expect, type Locator } from "@playwright/test";

// The hover highlight (and author-mode's click target) is computed inside a
// requestAnimationFrame callback (see handleContentMouseMove in +page.svelte)
// rather than synchronously on mousemove, so a plain .click() — whose own
// internal hover happens immediately before mousedown — can fire before
// that frame runs and land with no hover state yet. Hovering first and
// giving one frame to catch up avoids that race.
async function clickSentence(locator: Locator) {
  await locator.hover();
  await locator.page().waitForTimeout(100);
  await locator.click();
}

// Covers the click-to-edit authoring flow end to end: create a mod, click a
// sentence, type a replacement, confirm, and verify the edit both renders
// immediately and survives a full page reload (i.e. was actually written
// to the .bookmod file and re-applied on the next load, not just held in
// memory). This flow has regressed more than any other part of the app
// during development (see docs/dev notes), so it's the highest-value
// coverage here.

test("editing a sentence in author mode saves and persists across reload", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("import-book").click();
  await page.getByTestId("viewer-content").waitFor();
  await page.getByTestId("back-to-library").click();

  await page.getByTestId("create-mod").click();
  await page.getByTestId("mod-list-edit").click();
  await page.getByTestId("viewer-content").waitFor();

  await page.getByText("Contents", { exact: true }).click();
  await page.getByRole("button", { name: "CHAPTER 1. Loomings.", exact: true }).click();

  const sentence = page
    .locator("[data-bookmod-sentence-ref]")
    .filter({ hasText: "Call me Ishmael." });
  await expect(sentence).toHaveCount(1);

  await clickSentence(sentence);
  await expect(sentence).toHaveAttribute("contenteditable", "true");

  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Call me Spood.");
  await page.keyboard.press("Enter");

  await expect(page.getByTestId("viewer-content")).toContainText("Call me Spood.");
  await expect(page.getByTestId("viewer-content")).not.toContainText("Call me Ishmael.");

  // Confirming a sentence edit saves asynchronously and then reloads the
  // chapter; give it a moment before reloading the whole page.
  await page.waitForTimeout(500);
  await page.reload();

  await page.getByTestId("book-tile").click();
  await page.getByTestId("read-book").click();
  await page.getByTestId("viewer-content").waitFor();
  await page.getByText("Contents", { exact: true }).click();
  await page.getByRole("button", { name: "CHAPTER 1. Loomings.", exact: true }).click();

  await expect(page.getByTestId("viewer-content")).toContainText("Call me Spood.");
});

test("arrow keys move the text cursor instead of turning pages while editing", async ({
  page,
}) => {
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

  const pageLabel = page.locator(".progress-label");
  const before = await pageLabel.textContent();

  const sentence = page
    .locator("[data-bookmod-sentence-ref]")
    .filter({ hasText: "Call me Ishmael." });
  await clickSentence(sentence);
  await expect(sentence).toHaveAttribute("contenteditable", "true");

  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");

  await expect(pageLabel).toHaveText(before ?? "");

  await page.keyboard.press("Escape");
});
