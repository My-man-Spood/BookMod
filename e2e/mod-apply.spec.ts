import { test, expect } from "@playwright/test";

// Covers the "Load Mod" path: attaching a pre-existing .bookmod file
// (static/dev/seed-mod.bookmod) to a book and confirming its changes
// actually render on the page, not just that the file loaded.

test("loading a mod attaches it and its changes render in the chapter", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("import-book").click();
  await page.getByTestId("viewer-content").waitFor();

  await page.getByTestId("back-to-library").click();
  await page.getByTestId("load-mod").click();
  await expect(page.getByTestId("mod-list-name")).toHaveText("Apply-engine smoke test");

  await page.getByTestId("read-book").click();
  await page.getByTestId("viewer-content").waitFor();
  await page.getByText("Contents", { exact: true }).click();
  await page.getByRole("button", { name: "CHAPTER 1. Loomings.", exact: true }).click();

  await expect(page.getByTestId("viewer-content")).toContainText("Call me Spood");
  await expect(page.getByTestId("viewer-content")).not.toContainText("Call me Ishmael");
});

test("mod view toggle shows/hides the changed-sentence highlight overlay", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("import-book").click();
  await page.getByTestId("viewer-content").waitFor();

  await page.getByTestId("back-to-library").click();
  await page.getByTestId("load-mod").click();
  await page.getByTestId("read-book").click();
  await page.getByTestId("viewer-content").waitFor();
  await page.getByText("Contents", { exact: true }).click();
  await page.getByRole("button", { name: "CHAPTER 1. Loomings.", exact: true }).click();

  // The underlying marker is always there once a mod changes a sentence
  // (the seed mod replaces two sentences in this paragraph)...
  await expect(page.locator("[data-bookmod-changed]")).toHaveCount(2);
  // ...but showModViz starts false, so its highlight overlay isn't drawn yet.
  await expect(page.locator("path.changed")).toHaveCount(0);

  await page.getByTestId("mod-view-toggle").click();
  await expect(page.locator("path.changed")).toHaveCount(1);
});
