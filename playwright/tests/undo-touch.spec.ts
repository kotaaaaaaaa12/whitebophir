// Regression test for the undo button being dead on touch devices:
// #menu:focus-within sets pointer-events: none on coarse pointers, and
// the history buttons had no pointer-events: auto exemption (unlike
// #menu .tool), so a tap's pointerup landed on the board canvas and no
// click ever fired. Draw with the mouse, tap the toolbar buttons.
import { expect, test } from "../fixtures/test";

test.use({ hasTouch: true, viewport: { width: 1024, height: 768 } });

test("undo/redo toolbar buttons work on a touch device", async ({
  boardPage,
  page,
}) => {
  await boardPage.gotoBoard("undo-touch-buttons");
  await boardPage.waitForSocketConnected();
  const rectId = await boardPage.drawRectangleByMouse(
    { x: 100, y: 100 },
    { x: 180, y: 150 },
  );
  expect(rectId).not.toBe("");
  await boardPage.waitForUndoDepth(1);
  await expect(boardPage.undoButton).toBeEnabled();

  await boardPage.clickUndoButton();
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
  await expect(boardPage.redoButton).toBeEnabled();

  await boardPage.clickRedoButton();
  await expect(page.locator("#drawingArea rect")).toHaveCount(1);
  await expect(page.locator(`#drawingArea rect#${rectId}`)).toHaveCount(1);
});
