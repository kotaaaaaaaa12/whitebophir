import { expect, test } from "../fixtures/test";

test("pen and eraser keep separate sizes across switches and reload", async ({
  boardPage,
  page,
}) => {
  await boardPage.gotoBoard("separate-tool-sizes");
  await boardPage.waitForBoardWritable();
  const sizeSlider = page.locator("#chooseSize");

  await boardPage.selectTool("pencil");
  await page.evaluate(() => window.WBOApp.preferences.setSize(20));
  await expect(sizeSlider).toHaveValue("20");

  await page.mouse.move(200, 200);
  await page.mouse.down();
  await page.mouse.move(400, 200);
  await page.mouse.up();
  const line = page.locator("#drawingArea path").first();
  await expect(line).toHaveAttribute("stroke-width", "20");

  // Switching to the eraser shows the eraser size, not the pen size.
  await boardPage.selectTool("eraser");
  await expect(sizeSlider).toHaveValue("40");

  // Set the eraser size through the slider itself. The slider lives in
  // the style panel, so open it first.
  await page.locator("#styleSummary").click();
  await sizeSlider.fill("120");
  await expect(sizeSlider).toHaveValue("120");
  expect(
    await page.evaluate(() =>
      window.WBOApp.preferences.getSizeForTool("eraser"),
    ),
  ).toBe(120);

  // Partial-erase the line: the erasure records the eraser size.
  await boardPage.selectTool("eraser");
  await expect(page.locator("html")).toHaveAttribute(
    "data-active-tool-mode",
    "partial_eraser",
  );
  await page.mouse.click(300, 200);
  await expect(line).toHaveAttribute("data-wbo-erasures", /"size":120/);

  // Back to the pen: the slider and the next line are 20 again.
  await boardPage.selectTool("pencil");
  await expect(sizeSlider).toHaveValue("20");
  await page.mouse.move(200, 300);
  await page.mouse.down();
  await page.mouse.move(400, 300);
  await page.mouse.up();
  const lines = page.locator("#drawingArea path");
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(1)).toHaveAttribute("stroke-width", "20");

  // "[" shrinks only the active tool's size.
  await page.keyboard.press("[");
  await expect(sizeSlider).toHaveValue("10");
  await boardPage.selectTool("eraser");
  await expect(sizeSlider).toHaveValue("120");

  // Reload preserves both sizes.
  await page.reload();
  await page.waitForFunction(
    () => document.documentElement.dataset.boardPhase === "ready",
  );
  await boardPage.waitForBoardWritable();
  await boardPage.selectTool("pencil");
  await expect(sizeSlider).toHaveValue("10");
  await boardPage.selectTool("eraser");
  await expect(sizeSlider).toHaveValue("120");
});
