import { test, expect } from "@playwright/test";

// Drives the real app against the browser dev-mode fallback (see
// src/lib/platform/) — isTauri() is false here, so import/open/save/fs all
// hit the seeded static/dev/ assets and an in-memory/localStorage store
// instead of the real Tauri plugins. Each test gets a fresh browser
// context, so the dev "library" store starts empty every time.

test("imports an EPUB and renders its first chapter", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("import-book").click();

  const viewer = page.getByTestId("viewer-content");
  await expect(viewer).toContainText("Loomings", { timeout: 10000 });
  await expect(page.locator(".meta")).toContainText("Moby Dick");
});

test("navigates chapters via the table of contents", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("import-book").click();
  await page.getByTestId("viewer-content").waitFor();

  await page.getByText("Contents", { exact: true }).click();
  await page.getByRole("button", { name: "CHAPTER 1. Loomings.", exact: true }).click();

  await expect(page.getByTestId("viewer-content")).toContainText("Call me Ishmael");
});

test("returning to the library keeps the imported book listed", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("import-book").click();
  await page.getByTestId("viewer-content").waitFor();

  await page.getByTestId("back-to-library").click();
  await expect(page.getByTestId("book-tile")).toContainText("Moby Dick");
});
