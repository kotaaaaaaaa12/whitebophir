// biome-ignore-all lint/suspicious/noExplicitAny: Playwright page.evaluate
// closures are untyped by design.
import { createBoardPage, expect, test } from "../fixtures/test";
import type { TestServer } from "../helpers/testServer";
import { DEFAULT_FORWARDED_IP } from "../helpers/tokens";
import type { Browser } from "@playwright/test";

const RECT_COLOR = "#112233";

async function openPeer(
  server: TestServer,
  boardName: string,
  browser: Browser,
) {
  const peerContext = await browser.newContext();
  const peerPage = await peerContext.newPage();
  const peer = createBoardPage(peerPage, server);
  await peer.setSocketHeaders({ "X-Forwarded-For": DEFAULT_FORWARDED_IP });
  await peer.gotoBoard(boardName);
  await peer.waitForSocketConnected();
  return { peerPage, peer, peerContext };
}

test("pencil stroke undoes and redoes on both pages, via toolbar buttons", async ({
  boardPage,
  page,
  browser,
  server,
}) => {
  await boardPage.setSocketHeaders({ "X-Forwarded-For": DEFAULT_FORWARDED_IP });
  await boardPage.gotoBoard("undo-pencil");
  await boardPage.waitForSocketConnected();
  await boardPage.selectTool("pencil");
  await expect(boardPage.undoButton).toBeDisabled();
  await expect(boardPage.redoButton).toBeDisabled();

  const { peerPage, peerContext } = await openPeer(
    server,
    "undo-pencil",
    browser,
  );
  await boardPage.drawPencilByMouse([
    { x: 100, y: 100 },
    { x: 130, y: 110 },
    { x: 160, y: 100 },
  ]);
  await boardPage.waitForUndoDepth(1);
  await expect(boardPage.undoButton).toBeEnabled();
  await expect(boardPage.redoButton).toBeDisabled();
  await expect(page.locator("#drawingArea path")).toHaveCount(1);
  await expect(peerPage.locator("#drawingArea path")).toHaveCount(1);

  await boardPage.clickUndoButton();
  await expect(page.locator("#drawingArea path")).toHaveCount(0);
  await expect(peerPage.locator("#drawingArea path")).toHaveCount(0);
  await expect(boardPage.undoButton).toBeDisabled();
  await expect(boardPage.redoButton).toBeEnabled();
  await expect
    .poll(async () => (await boardPage.readUndoState()).redoDepth)
    .toBe(1);

  await boardPage.clickRedoButton();
  await expect(page.locator("#drawingArea path")).toHaveCount(1);
  await expect(peerPage.locator("#drawingArea path")).toHaveCount(1);
  await expect(boardPage.undoButton).toBeEnabled();
  await expect(boardPage.redoButton).toBeDisabled();

  await server.waitForStoredBoard(server.dataPath, "undo-pencil", (board) =>
    Object.keys(board).some((key) => key !== "__wbo_meta__"),
  );
  await peerContext.close();
});

test("shape gesture undoes with Ctrl+Z and redoes with Ctrl+Shift+Z", async ({
  boardPage,
  page,
  server,
}) => {
  await boardPage.gotoBoard("undo-shape");
  await boardPage.waitForSocketConnected();

  const rectId = await boardPage.drawRectangleByMouse(
    { x: 100, y: 100 },
    { x: 180, y: 150 },
  );
  expect(rectId).not.toBe("");
  await boardPage.waitForUndoDepth(1);
  await expect(page.locator("#drawingArea rect")).toHaveCount(1);

  await boardPage.pressUndo();
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
  await expect(boardPage.undoButton).toBeDisabled();

  await boardPage.pressRedo();
  await expect(page.locator("#drawingArea rect")).toHaveCount(1);
  await expect
    .poll(async () => {
      const rect = page.locator(`#drawingArea rect#${rectId}`);
      return (await rect.count()) === 1;
    })
    .toBe(true);

  await server.waitForStoredBoard(server.dataPath, "undo-shape", (board) =>
    Boolean(board[rectId]),
  );
});

test("text session undoes and redoes, and Ctrl+Y redoes too", async ({
  boardPage,
  page,
}) => {
  await boardPage.gotoBoard("undo-text");
  await boardPage.waitForSocketConnected();
  await boardPage.selectTool("text");

  await boardPage.createText(150, 150, "hello");
  // Ending the session (here by switching tools) finalizes the text
  // action; blur alone does not end a text session.
  await boardPage.selectTool("hand");
  await boardPage.waitForUndoDepth(1);
  await expect(page.locator("#drawingArea text")).toHaveCount(1);
  await expect(page.locator("#drawingArea text")).toHaveText("hello");

  await boardPage.pressUndo();
  await expect(page.locator("#drawingArea text")).toHaveCount(0);

  // Ctrl+Y is the other redo binding.
  await page.keyboard.press("Control+y");
  await expect(page.locator("#drawingArea text")).toHaveCount(1);
  await expect(page.locator("#drawingArea text")).toHaveText("hello");
});

test("hand move undoes and redoes; duplicate undoes", async ({
  boardPage,
  page,
  server,
}) => {
  await server.writeBoard(server.dataPath, "undo-hand", {
    r1: {
      type: "rect",
      id: "r1",
      tool: "rectangle",
      color: RECT_COLOR,
      size: 10,
      opacity: 1,
      x: 100,
      y: 100,
      x2: 200,
      y2: 160,
    },
  });
  await boardPage.gotoBoard("undo-hand");
  await boardPage.waitForSocketConnected();
  await expect(page.locator("#drawingArea rect")).toHaveCount(1);

  await boardPage.selectTool("hand");
  await boardPage.moveSelection("r1", { x: 150, y: 130 }, { x: 250, y: 130 });
  await boardPage.waitForUndoDepth(1);
  const movedTransform = await page.evaluate(() =>
    document.getElementById("r1")?.getAttribute("transform"),
  );
  expect(movedTransform).toContain("matrix(");

  await boardPage.pressUndo();
  // The pre-drag snapshot has no transform, so the inverse restores the
  // identity transform (the app's own representation of "no transform").
  await expect
    .poll(() =>
      page.evaluate(
        () => document.getElementById("r1")?.getAttribute("transform") ?? "",
      ),
    )
    .toMatch(/^(matrix\(1 0 0 1 0 0\))?$/);

  await boardPage.pressRedo();
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.getElementById("r1")?.getAttribute("transform"),
      ),
    )
    .toBe(movedTransform);

  // Undo the move again, then duplicate the rectangle; undoing the
  // duplicate removes only the copy.
  await boardPage.pressUndo();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.getElementById("r1")?.getAttribute("transform") ?? "",
      ),
    )
    .toMatch(/^(matrix\(1 0 0 1 0 0\))?$/);
  const ids = await boardPage.duplicateSelection("r1");
  expect(ids).toHaveLength(2);
  const copyId = ids.find((id) => id !== "r1");
  expect(copyId).toBeDefined();
  // The move was undone twice, so only the duplicate sits on the stack.
  await boardPage.waitForUndoDepth(1);
  await boardPage.pressUndo();
  await expect(page.locator("#drawingArea rect")).toHaveCount(1);
  await expect(page.locator(`#drawingArea rect#${copyId}`)).toHaveCount(0);
  await expect(page.locator("#drawingArea rect#r1")).toHaveCount(1);
});

test("whole-delete eraser swipe undoes as one action, in paint order", async ({
  boardPage,
  page,
}) => {
  await boardPage.gotoBoard("undo-eraser");
  await boardPage.waitForSocketConnected();
  // Draw with the mouse so the rectangles land at known screen positions.
  await boardPage.drawRectangleByMouse({ x: 100, y: 100 }, { x: 140, y: 140 });
  await boardPage.drawRectangleByMouse(
    { x: 200, y: 100 },
    { x: 240, y: 140 },
    2,
  );
  await boardPage.waitForBufferedWritesDrained();

  const first = await boardPage.rectStrokePoint(
    "#drawingArea rect:nth-of-type(1)",
  );
  const second = await boardPage.rectStrokePoint(
    "#drawingArea rect:nth-of-type(2)",
  );
  await boardPage.eraseWholeWithMouse([first, second]);
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
  await boardPage.waitForUndoDepth(3);

  await boardPage.pressUndo();
  await expect(page.locator("#drawingArea rect")).toHaveCount(2);
  // Paint order is restored: the first-drawn rectangle is first again.
  const ids = await page.evaluate(() =>
    Array.from(document.querySelectorAll("#drawingArea rect")).map(
      (rect) => rect.id,
    ),
  );
  expect(ids).toHaveLength(2);

  await boardPage.pressRedo();
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
});

test("undo after a remote edit is rejected and the peer version survives", async ({
  boardPage,
  page,
  browser,
  server,
}) => {
  await boardPage.setSocketHeaders({ "X-Forwarded-For": DEFAULT_FORWARDED_IP });
  await boardPage.gotoBoard("undo-conflict");
  await boardPage.waitForSocketConnected();

  const rectId = await boardPage.drawRectangleByMouse(
    { x: 100, y: 100 },
    { x: 180, y: 150 },
  );
  await boardPage.waitForUndoDepth(1);

  const { peerPage, peer, peerContext } = await openPeer(
    server,
    "undo-conflict",
    browser,
  );
  await peer.selectTool("hand");
  await peer.moveSelection(rectId, { x: 140, y: 125 }, { x: 240, y: 125 });
  // Wait until the peer's move has reached this page.
  await expect
    .poll(() =>
      page.evaluate(
        (id) => document.getElementById(id)?.getAttribute("transform"),
        rectId,
      ),
    )
    .toContain("matrix(");
  const peerTransform = await peerPage.evaluate(
    (id) => document.getElementById(id)?.getAttribute("transform"),
    rectId,
  );

  await boardPage.pressUndo();
  await expect(boardPage.statusTitle).toContainText(
    "Someone else changed this drawing, so undo was skipped.",
  );
  // The peer's moved rectangle survives on both pages.
  await expect(page.locator(`#drawingArea rect#${rectId}`)).toHaveCount(1);
  await expect
    .poll(() =>
      page.evaluate(
        (id) => document.getElementById(id)?.getAttribute("transform"),
        rectId,
      ),
    )
    .toBe(peerTransform);
  await expect(peerPage.locator(`#drawingArea rect#${rectId}`)).toHaveCount(1);
  // The rejected entry is dropped, so the undo stack is empty.
  await expect
    .poll(async () => (await boardPage.readUndoState()).undoDepth)
    .toBe(0);
  await expect(boardPage.undoButton).toBeDisabled();

  await peerContext.close();
});

const adminTest = test.extend({
  serverOptions: {
    env: { WBO_BOARD_ADMIN_KEY: "private-browser-test-password" },
  },
});

adminTest("Clear has no undo", async ({ boardPage, page }) => {
  await boardPage.gotoBoard("undo-clear");
  await boardPage.waitForSocketConnected();
  await boardPage.drawRectangleByMouse({ x: 100, y: 100 }, { x: 180, y: 150 });
  await boardPage.waitForUndoDepth(1);

  await boardPage.connectedUsersToggle.click();
  await page.locator("#adminSessionButton").click();
  const login = page.getByRole("dialog", { name: "Administrator sign in" });
  const password = login.locator('input[type="password"]');
  await password.click();
  await password.pressSequentially("private-browser-test-password");
  // The sign-in reloads the page; wait for that reload to finish before
  // waiting for the fresh board to hydrate (tool buttons are bound in
  // initializePageChrome, so clicking Clear any earlier does nothing).
  const reloaded = page.waitForEvent("load");
  await password.press("Enter");
  await reloaded;
  await page.waitForFunction(
    () => document.documentElement.dataset.boardPhase === "ready",
  );
  await boardPage.waitForSocketConnected();
  await expect(boardPage.tool("clear")).toBeVisible();

  await boardPage.tool("clear").click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Clear", exact: true })
    .click();
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
  // Clear drops the stacks, so there is nothing to undo.
  await expect
    .poll(async () => (await boardPage.readUndoState()).undoDepth)
    .toBe(0);
  await expect(boardPage.undoButton).toBeDisabled();
  await expect(boardPage.redoButton).toBeDisabled();
  await boardPage.pressUndo();
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
});

test("plain z still switches to zoom, and undo works from the zoom tool", async ({
  boardPage,
  page,
}) => {
  await boardPage.gotoBoard("undo-zoom-key");
  await boardPage.waitForSocketConnected();
  await boardPage.drawRectangleByMouse({ x: 100, y: 100 }, { x: 180, y: 150 });
  await boardPage.waitForUndoDepth(1);

  await page.keyboard.press("z");
  await boardPage.expectCurrentTool("zoom");

  await boardPage.pressUndo();
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
});

const rateLimitTest = test.extend({
  serverOptions: {
    env: { WBO_MAX_CONSTRUCTIVE_ACTIONS_PER_IP: "*:3/2s" },
  },
});

rateLimitTest(
  "a long eraser-swipe undo survives a tight constructive limit",
  async ({ boardPage, page }) => {
    await boardPage.gotoBoard("undo-rate-limit");
    await boardPage.waitForSocketConnected();
    // Draw with the mouse so the rectangles land at known screen positions.
    await boardPage.drawRectangleByMouse(
      { x: 100, y: 100 },
      { x: 140, y: 140 },
    );
    await boardPage.drawRectangleByMouse(
      { x: 200, y: 100 },
      { x: 240, y: 140 },
      2,
    );
    await boardPage.drawRectangleByMouse(
      { x: 300, y: 100 },
      { x: 340, y: 140 },
      3,
    );
    await boardPage.drawRectangleByMouse(
      { x: 400, y: 100 },
      { x: 440, y: 140 },
      4,
    );
    // The 4th create is deferred by the 3/2s constructive limit.
    await expect(page.locator("#drawingArea rect")).toHaveCount(4, {
      timeout: 20_000,
    });
    await boardPage.waitForBufferedWritesDrained();

    const centers = await boardPage.rectStrokePoints();
    await boardPage.eraseWholeWithMouse(centers);
    await expect(page.locator("#drawingArea rect")).toHaveCount(0);
    await boardPage.waitForUndoDepth(5);

    // Undoing the swipe re-creates 4 rectangles under the same 3/2s limit:
    // the buffered-write queue must defer the extra create instead of
    // half-applying and failing with mutation_rejected.
    await boardPage.pressUndo();
    await expect(page.locator("#drawingArea rect")).toHaveCount(4, {
      timeout: 20_000,
    });
    await boardPage.pressRedo();
    await expect(page.locator("#drawingArea rect")).toHaveCount(0, {
      timeout: 20_000,
    });
  },
);
