import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  parsePencilPoints,
  parseSvgSnapshot,
  snapshotToCreateMessages,
  snapshotToUpdateMessages,
  UndoModule,
} from "../client-data/js/board_undo_module.js";
import { MutationType } from "../client-data/js/mutation_type.js";
import { createOptimisticJournal } from "../client-data/js/optimistic_journal.js";
import { TOOL_CODE_BY_ID } from "../client-data/tools/tool-order.js";

const RECT = TOOL_CODE_BY_ID.rectangle;
const ELLIPSE = TOOL_CODE_BY_ID.ellipse;
const LINE = TOOL_CODE_BY_ID["straight-line"];
const PENCIL = TOOL_CODE_BY_ID.pencil;
const TEXT = TOOL_CODE_BY_ID.text;
const ERASER = TOOL_CODE_BY_ID.eraser;
const HAND = TOOL_CODE_BY_ID.hand;
const PAINT = TOOL_CODE_BY_ID.paint;

/** @param {string} id @param {string | null} outerHTML @param {string | null} [nextSiblingId] */
function snapshot(id, outerHTML, nextSiblingId = null) {
  return { id, outerHTML, nextSiblingId };
}

/** @param {{id: string, outerHTML: string | null, nextSiblingId?: string | null}[]} snapshots */
function rollbackFor(snapshots) {
  return { kind: "items", snapshots };
}

let clientMutationCounter = 0;
/** @param {Record<string, unknown>} message */
function tracked(message) {
  clientMutationCounter += 1;
  return { ...message, clientMutationId: `cm-test-${clientMutationCounter}` };
}

/**
 * @param {unknown} message
 * @returns {Record<string, unknown>}
 */
function fields(message) {
  return /** @type {Record<string, unknown>} */ (message);
}

function createStubTools() {
  /** @type {unknown[]} */
  const sent = [];
  /** @type {{view: unknown, durationMs?: number}[]} */
  const toasts = [];
  const tools = {
    replay: { authoritativeSeq: 0 },
    access: { canEdit: true },
    connection: { socket: { connected: true } },
    writes: {
      isWritePaused: () => false,
      drawAndSend: (/** @type {unknown} */ message) => {
        sent.push(message);
        return true;
      },
    },
    i18n: { t: (/** @type {string} */ key) => key },
    status: {
      showBoardStatus: (
        /** @type {unknown} */ view,
        /** @type {number} */ durationMs,
      ) => {
        toasts.push({ view, durationMs });
      },
    },
    sent,
    toasts,
  };
  return tools;
}

/** @param {ReturnType<typeof createStubTools>} stub */
function createUndo(stub) {
  return new UndoModule(() => /** @type {never} */ (stub));
}

test("parseSvgSnapshot reads attributes and unescapes text", () => {
  const parsed = parseSvgSnapshot(
    '<text id="t1" x="10" y="20" font-size="24" fill="#112233">a &amp; b</text>',
  );
  assert.equal(parsed?.tag, "text");
  assert.equal(parsed?.attrs.id, "t1");
  assert.equal(parsed?.attrs.x, "10");
  assert.equal(parsed?.text, "a & b");
  assert.equal(parseSvgSnapshot("not svg"), null);
  assert.equal(parseSvgSnapshot(""), null);
});

test("parsePencilPoints reads live M/L/C and stored M/l paths", () => {
  assert.deepEqual(
    parsePencilPoints("M 100 200 L 100 200 C 100 200 110 210 110 210"),
    [
      { x: 100, y: 200 },
      { x: 100, y: 200 },
      { x: 110, y: 210 },
    ],
  );
  assert.deepEqual(parsePencilPoints("M 100 200 l 10 10 l 5 -5"), [
    { x: 100, y: 200 },
    { x: 110, y: 210 },
    { x: 115, y: 205 },
  ]);
  assert.equal(parsePencilPoints("M 1 2 Q 3 4 5 6"), null);
  assert.equal(parsePencilPoints(""), null);
});

test("snapshotToCreateMessages rebuilds a rectangle and a text item", () => {
  const rect = parseSvgSnapshot(
    '<rect id="r1" x="10" y="20" width="30" height="40" stroke="#112233" stroke-width="4" opacity="0.5"></rect>',
  );
  assert.deepEqual(snapshotToCreateMessages(/** @type {never} */ (rect)), [
    {
      tool: RECT,
      type: MutationType.CREATE,
      id: "r1",
      color: "#112233",
      size: 4,
      opacity: 0.5,
      x: 10,
      y: 20,
      x2: 40,
      y2: 60,
    },
  ]);

  const text = parseSvgSnapshot(
    '<text id="t1" x="10" y="20" font-size="24" fill="#000000">hello</text>',
  );
  assert.deepEqual(snapshotToCreateMessages(/** @type {never} */ (text)), [
    {
      tool: TEXT,
      type: MutationType.CREATE,
      id: "t1",
      color: "#000000",
      size: 24,
      x: 10,
      y: 20,
    },
    { tool: TEXT, type: MutationType.UPDATE, id: "t1", txt: "hello" },
  ]);
});

test("snapshotToCreateMessages rebuilds a pencil stroke and a paint fill", () => {
  const pencil = parseSvgSnapshot(
    '<path id="l1" d="M 100 200 l 10 10 l 5 5" stroke="#123456" stroke-width="8"></path>',
  );
  assert.deepEqual(snapshotToCreateMessages(/** @type {never} */ (pencil)), [
    {
      tool: PENCIL,
      type: MutationType.CREATE,
      id: "l1",
      color: "#123456",
      size: 8,
    },
    { tool: PENCIL, type: MutationType.APPEND, parent: "l1", x: 100, y: 200 },
    { tool: PENCIL, type: MutationType.APPEND, parent: "l1", x: 110, y: 210 },
    { tool: PENCIL, type: MutationType.APPEND, parent: "l1", x: 115, y: 215 },
  ]);

  const paint = parseSvgSnapshot(
    '<polygon id="v1" points="10,10 40,10 40,40" fill="#ff0000" data-wbo-paint="bucket" data-wbo-size="10"></polygon>',
  );
  assert.deepEqual(snapshotToCreateMessages(/** @type {never} */ (paint)), [
    {
      tool: PAINT,
      type: MutationType.CREATE,
      id: "v1",
      color: "#ff0000",
      size: 10,
      points: "10,10 40,10 40,40",
      kind: "bucket",
      x: 10,
      y: 10,
      x2: 40,
      y2: 40,
    },
  ]);
});

test("snapshotToCreateMessages restores a moved item and its erasure holes", () => {
  const erasure = JSON.stringify([
    {
      key: "er1",
      x: 0,
      y: 0,
      x2: 5,
      y2: 5,
      size: 40,
      transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    },
  ]).replace(/"/g, "&quot;");
  const rect = parseSvgSnapshot(
    `<rect id="r1" x="10" y="20" width="30" height="40" stroke="#112233" stroke-width="4" transform="matrix(1 0 0 1 7 8)" data-wbo-erasures="${erasure}"></rect>`,
  );
  const messages = snapshotToCreateMessages(/** @type {never} */ (rect));
  assert.equal(messages?.length, 3);
  assert.equal(fields(messages?.[0]).type, MutationType.CREATE);
  assert.deepEqual(messages?.[1], {
    tool: HAND,
    type: MutationType.UPDATE,
    id: "r1",
    transform: { a: 1, b: 0, c: 0, d: 1, e: 7, f: 8 },
  });
  assert.equal(messages?.[2]?.tool, ERASER);
  assert.equal(messages?.[2]?.type, MutationType.UPDATE);
});

test("snapshotToCreateMessages rejects unknown tags and bad geometry", () => {
  assert.equal(
    snapshotToCreateMessages(
      /** @type {never} */ (parseSvgSnapshot('<g id="g1"></g>')),
    ),
    null,
  );
  assert.equal(
    snapshotToCreateMessages(
      /** @type {never} */ (parseSvgSnapshot('<rect id="r1" x="10"></rect>')),
    ),
    null,
  );
});

test("snapshotToUpdateMessages restores geometry, text, and transform", () => {
  const rect = parseSvgSnapshot(
    '<rect id="r1" x="10" y="20" width="30" height="40" stroke="#112233" stroke-width="4"></rect>',
  );
  assert.deepEqual(
    snapshotToUpdateMessages(/** @type {never} */ (rect), RECT),
    [
      {
        tool: RECT,
        type: MutationType.UPDATE,
        id: "r1",
        x: 10,
        y: 20,
        x2: 40,
        y2: 60,
      },
    ],
  );
  const text = parseSvgSnapshot(
    '<text id="t1" x="10" y="20" font-size="24" fill="#000000">old</text>',
  );
  assert.deepEqual(
    snapshotToUpdateMessages(/** @type {never} */ (text), TEXT),
    [{ tool: TEXT, type: MutationType.UPDATE, id: "t1", txt: "old" }],
  );
  const moved = parseSvgSnapshot(
    '<rect id="r1" x="10" y="20" width="30" height="40" transform="matrix(1 0 0 1 3 4)"></rect>',
  );
  assert.deepEqual(
    snapshotToUpdateMessages(/** @type {never} */ (moved), HAND),
    [
      {
        tool: HAND,
        type: MutationType.UPDATE,
        id: "r1",
        transform: { a: 1, b: 0, c: 0, d: 1, e: 3, f: 4 },
      },
    ],
  );
  const ellipse = parseSvgSnapshot(
    '<ellipse id="e1" cx="50" cy="60" rx="10" ry="20"></ellipse>',
  );
  assert.deepEqual(
    snapshotToUpdateMessages(/** @type {never} */ (ellipse), ELLIPSE),
    [
      {
        tool: ELLIPSE,
        type: MutationType.UPDATE,
        id: "e1",
        x: 40,
        y: 40,
        x2: 60,
        y2: 80,
      },
    ],
  );
  const line = parseSvgSnapshot(
    '<line id="s1" x1="1" y1="2" x2="3" y2="4"></line>',
  );
  assert.deepEqual(
    snapshotToUpdateMessages(/** @type {never} */ (line), LINE),
    [
      {
        tool: LINE,
        type: MutationType.UPDATE,
        id: "s1",
        x: 1,
        y: 2,
        x2: 3,
        y2: 4,
      },
    ],
  );
  assert.equal(
    snapshotToUpdateMessages(/** @type {never} */ (rect), TEXT),
    null,
  );
});

test("a pencil stroke groups into one undoable action", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  const create = tracked({
    tool: PENCIL,
    type: MutationType.CREATE,
    id: "l1",
    color: "#123456",
    size: 10,
    opacity: 1,
  });
  undo.recordLocalWrite(
    /** @type {never} */ (create),
    /** @type {never} */ (rollbackFor([snapshot("l1", null)])),
  );
  for (const point of [
    { x: 100, y: 200 },
    { x: 110, y: 210 },
  ]) {
    undo.recordLocalWrite(
      /** @type {never} */ (
        tracked({
          tool: PENCIL,
          type: MutationType.APPEND,
          parent: "l1",
          ...point,
        })
      ),
      /** @type {never} */ (
        rollbackFor([snapshot("l1", '<path id="l1" d="M 100 200"></path>')])
      ),
    );
  }
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 1);
  const action = undo.undoStack[0];
  assert.deepEqual(action?.inverse, [
    { tool: ERASER, type: MutationType.DELETE, id: "l1" },
  ]);
  assert.equal(action?.forward.length, 3);
  assert.equal(undo.undo(), true);
  assert.deepEqual(stub.sent, [
    { tool: ERASER, type: MutationType.DELETE, id: "l1" },
  ]);
  assert.equal(undo.undoStack.length, 0);
  assert.equal(undo.redoStack.length, 1);
  assert.equal(undo.redo(), true);
  assert.equal(stub.sent.length, 4);
  assert.equal(undo.undoStack.length, 1);
  assert.equal(undo.redoStack.length, 0);
});

test("two strokes are two actions; a shape gesture is one", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  for (const lineId of ["l1", "l2"]) {
    undo.recordLocalWrite(
      /** @type {never} */ (
        tracked({
          tool: PENCIL,
          type: MutationType.CREATE,
          id: lineId,
          color: "#000",
          size: 10,
        })
      ),
      /** @type {never} */ (rollbackFor([snapshot(lineId, null)])),
    );
  }
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 2);

  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: RECT,
        type: MutationType.CREATE,
        id: "r1",
        color: "#000",
        size: 4,
        x: 10,
        y: 10,
        x2: 10,
        y2: 10,
      })
    ),
    /** @type {never} */ (rollbackFor([snapshot("r1", null)])),
  );
  for (const end of [
    { x2: 30, y2: 40 },
    { x2: 50, y2: 60 },
  ]) {
    undo.recordLocalWrite(
      /** @type {never} */ (
        tracked({
          tool: RECT,
          type: MutationType.UPDATE,
          id: "r1",
          x: 10,
          y: 10,
          ...end,
        })
      ),
      /** @type {never} */ (
        rollbackFor([
          snapshot(
            "r1",
            '<rect id="r1" x="10" y="10" width="0" height="0"></rect>',
          ),
        ])
      ),
    );
  }
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 3);
  const shapeAction = undo.undoStack[2];
  assert.deepEqual(shapeAction?.inverse, [
    { tool: ERASER, type: MutationType.DELETE, id: "r1" },
  ]);
  // Redo replays the create plus the final geometry only.
  assert.equal(shapeAction?.forward.length, 2);
  assert.equal(fields(shapeAction?.forward[1]).x2, 50);
});

test("a text session groups into one action", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: TEXT,
        type: MutationType.CREATE,
        id: "t1",
        color: "#000",
        size: 24,
        x: 10,
        y: 20,
      })
    ),
    /** @type {never} */ (rollbackFor([snapshot("t1", null)])),
  );
  for (const txt of ["h", "hello"]) {
    undo.recordLocalWrite(
      /** @type {never} */ (
        tracked({ tool: TEXT, type: MutationType.UPDATE, id: "t1", txt })
      ),
      /** @type {never} */ (
        rollbackFor([snapshot("t1", '<text id="t1" x="10" y="20">old</text>')])
      ),
    );
  }
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 1);
  assert.equal(undo.undoStack[0]?.forward.length, 2);
  assert.equal(fields(undo.undoStack[0]?.forward[1]).txt, "hello");
  assert.deepEqual(undo.undoStack[0]?.inverse, [
    { tool: ERASER, type: MutationType.DELETE, id: "t1" },
  ]);
});

test("a hand drag undoes to the pre-drag transform in one batch", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  const oldTransform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const midTransform = { a: 1, b: 0, c: 0, d: 1, e: 10, f: 0 };
  const finalTransform = { a: 1, b: 0, c: 0, d: 1, e: 40, f: 25 };
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: HAND,
        _children: [
          { type: MutationType.UPDATE, id: "r1", transform: midTransform },
        ],
      })
    ),
    /** @type {never} */ (
      rollbackFor([
        snapshot(
          "r1",
          '<rect id="r1" x="10" y="10" width="20" height="20" transform="matrix(1 0 0 1 0 0)"></rect>',
        ),
      ])
    ),
  );
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: HAND,
        _children: [
          { type: MutationType.UPDATE, id: "r1", transform: finalTransform },
        ],
      })
    ),
    /** @type {never} */ (
      rollbackFor([
        snapshot(
          "r1",
          '<rect id="r1" x="10" y="10" width="20" height="20" transform="matrix(1 0 0 1 10 0)"></rect>',
        ),
      ])
    ),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 1);
  assert.deepEqual(undo.undoStack[0]?.inverse, [
    {
      tool: HAND,
      _children: [
        { type: MutationType.UPDATE, id: "r1", transform: oldTransform },
      ],
    },
  ]);
  assert.equal(undo.undoStack[0]?.forward.length, 1);
  const forwardChildren = /** @type {unknown[]} */ (
    fields(undo.undoStack[0]?.forward[0])._children ?? []
  );
  assert.deepEqual(fields(forwardChildren[0]).transform, finalTransform);
});

test("a click-to-select identity hand batch records no undo action", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  // Press+release without moving sends one batch whose transform matches
  // the pre-write snapshot exactly.
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: HAND,
        _children: [
          { type: MutationType.UPDATE, id: "r1", transform: identity },
        ],
      })
    ),
    /** @type {never} */ (
      rollbackFor([
        snapshot(
          "r1",
          '<rect id="r1" x="10" y="10" width="20" height="20" transform="matrix(1 0 0 1 0 0)"></rect>',
        ),
      ])
    ),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 0);
  // A snapshot without a transform attribute is also the identity, and a
  // batch that really moves the item still records.
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: HAND,
        _children: [
          { type: MutationType.UPDATE, id: "r1", transform: identity },
        ],
      })
    ),
    /** @type {never} */ (
      rollbackFor([
        snapshot(
          "r1",
          '<rect id="r1" x="10" y="10" width="20" height="20"></rect>',
        ),
      ])
    ),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 0);
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: HAND,
        _children: [
          {
            type: MutationType.UPDATE,
            id: "r1",
            transform: { a: 1, b: 0, c: 0, d: 1, e: 5, f: 0 },
          },
        ],
      })
    ),
    /** @type {never} */ (
      rollbackFor([
        snapshot(
          "r1",
          '<rect id="r1" x="10" y="10" width="20" height="20"></rect>',
        ),
      ])
    ),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 1);
});

test("duplicate undoes as one batched delete; eraser swipe restores in paint order", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: HAND,
        _children: [
          { type: MutationType.COPY, id: "r1", newid: "r2" },
          { type: MutationType.COPY, id: "r1", newid: "r3" },
        ],
      })
    ),
    /** @type {never} */ (
      rollbackFor([snapshot("r2", null), snapshot("r3", null)])
    ),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 1);
  assert.deepEqual(undo.undoStack[0]?.inverse, [
    {
      tool: HAND,
      _children: [
        { type: MutationType.DELETE, id: "r3" },
        { type: MutationType.DELETE, id: "r2" },
      ],
    },
  ]);

  // Eraser swipe: r2 was deleted first (pointer order), r1 second, but r1
  // was painted before r2, so its CREATE must come first on undo.
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({ tool: ERASER, type: MutationType.DELETE, id: "r2" })
    ),
    /** @type {never} */ (
      rollbackFor([
        snapshot(
          "r2",
          '<rect id="r2" x="50" y="10" width="20" height="20" stroke="#000" stroke-width="4"></rect>',
          "r1",
        ),
      ])
    ),
  );
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({ tool: ERASER, type: MutationType.DELETE, id: "r1" })
    ),
    /** @type {never} */ (
      rollbackFor([
        snapshot(
          "r1",
          '<rect id="r1" x="10" y="10" width="20" height="20" stroke="#000" stroke-width="4"></rect>',
          "r2",
        ),
      ])
    ),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 2);
  const swipe = undo.undoStack[1];
  assert.deepEqual(
    swipe?.inverse.map((message) => fields(message).id),
    ["r1", "r2"],
  );
  assert.deepEqual(
    swipe?.forward.map((message) => fields(message).id),
    ["r2", "r1"],
  );
});

test("partial-erase updates and Clear are excluded from undo", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: ERASER,
        type: MutationType.UPDATE,
        id: "r1",
        erasure: {
          key: "er1",
          x: 0,
          y: 0,
          x2: 1,
          y2: 1,
          size: 40,
          transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        },
      })
    ),
    /** @type {never} */ (
      rollbackFor([snapshot("r1", '<rect id="r1" x="10" y="10"></rect>')])
    ),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 0);

  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: RECT,
        type: MutationType.CREATE,
        id: "r1",
        color: "#000",
        size: 4,
        x: 10,
        y: 10,
        x2: 20,
        y2: 20,
      })
    ),
    /** @type {never} */ (rollbackFor([snapshot("r1", null)])),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 1);
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({ tool: TOOL_CODE_BY_ID.clear, type: MutationType.CLEAR, id: "" })
    ),
    /** @type {never} */ (rollbackFor([])),
  );
  assert.equal(undo.undoStack.length, 0);
});

test("undo after a remote edit is rejected and the peer version survives", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  stub.replay.authoritativeSeq = 10;
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: RECT,
        type: MutationType.CREATE,
        id: "r1",
        color: "#000",
        size: 4,
        x: 10,
        y: 10,
        x2: 20,
        y2: 20,
      })
    ),
    /** @type {never} */ (rollbackFor([snapshot("r1", null)])),
  );
  undo.closeOpenGroup();
  undo.noteRemoteMutation(
    /** @type {never} */ ({
      tool: HAND,
      _children: [
        {
          type: MutationType.UPDATE,
          id: "r1",
          transform: { a: 1, b: 0, c: 0, d: 1, e: 40, f: 25 },
        },
      ],
    }),
    12,
  );
  assert.equal(undo.undo(), false);
  assert.equal(stub.sent.length, 0);
  assert.equal(stub.toasts.length, 1);
  assert.equal(undo.undoStack.length, 0);
});

test("a remote touch drops redo entries for that item only", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  for (const id of ["r1", "r2"]) {
    undo.recordLocalWrite(
      /** @type {never} */ (
        tracked({
          tool: RECT,
          type: MutationType.CREATE,
          id,
          color: "#000",
          size: 4,
          x: 10,
          y: 10,
          x2: 20,
          y2: 20,
        })
      ),
      /** @type {never} */ (rollbackFor([snapshot(id, null)])),
    );
    undo.closeOpenGroup();
  }
  assert.equal(undo.undo(), true);
  assert.equal(undo.undo(), true);
  assert.equal(undo.redoStack.length, 2);
  undo.noteRemoteMutation(
    /** @type {never} */ ({
      tool: ERASER,
      type: MutationType.DELETE,
      id: "r2",
    }),
    5,
  );
  assert.equal(undo.redoStack.length, 1);
  assert.equal([...(undo.redoStack[0]?.affectedIds ?? [])][0], "r1");
  assert.equal(undo.redo(), true);
});

test("a remote Clear drops both stacks; a new action clears redo", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: RECT,
        type: MutationType.CREATE,
        id: "r1",
        color: "#000",
        size: 4,
        x: 10,
        y: 10,
        x2: 20,
        y2: 20,
      })
    ),
    /** @type {never} */ (rollbackFor([snapshot("r1", null)])),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undo(), true);
  undo.noteRemoteMutation(
    /** @type {never} */ ({
      tool: TOOL_CODE_BY_ID.clear,
      type: MutationType.CLEAR,
      id: "",
    }),
    7,
  );
  assert.equal(undo.redoStack.length, 0);
  assert.equal(undo.redo(), false);
  // The client's authoritative sequence advanced past the clear, so actions
  // recorded after it are not conflicted by it.
  stub.replay.authoritativeSeq = 8;

  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: RECT,
        type: MutationType.CREATE,
        id: "r2",
        color: "#000",
        size: 4,
        x: 10,
        y: 10,
        x2: 20,
        y2: 20,
      })
    ),
    /** @type {never} */ (rollbackFor([snapshot("r2", null)])),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undo(), true);
  undo.recordLocalWrite(
    /** @type {never} */ (
      tracked({
        tool: RECT,
        type: MutationType.CREATE,
        id: "r3",
        color: "#000",
        size: 4,
        x: 10,
        y: 10,
        x2: 20,
        y2: 20,
      })
    ),
    /** @type {never} */ (rollbackFor([snapshot("r3", null)])),
  );
  assert.equal(undo.redoStack.length, 0);
});

test("rejected forwards drop their undo actions", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  const create = tracked({
    tool: RECT,
    type: MutationType.CREATE,
    id: "r1",
    color: "#000",
    size: 4,
    x: 10,
    y: 10,
    x2: 20,
    y2: 20,
  });
  undo.recordLocalWrite(
    /** @type {never} */ (create),
    /** @type {never} */ (rollbackFor([snapshot("r1", null)])),
  );
  undo.closeOpenGroup();
  assert.equal(undo.undoStack.length, 1);
  undo.dropActionsForClientMutationIds([create.clientMutationId]);
  assert.equal(undo.undoStack.length, 0);
});

test("the undo stack is capped at 50 actions", () => {
  const stub = createStubTools();
  const undo = createUndo(stub);
  for (let i = 0; i < 55; i += 1) {
    undo.recordLocalWrite(
      /** @type {never} */ (
        tracked({
          tool: HAND,
          _children: [{ type: MutationType.COPY, id: "r1", newid: `r${i}` }],
        })
      ),
      /** @type {never} */ (rollbackFor([snapshot(`r${i}`, null)])),
    );
  }
  assert.equal(undo.undoStack.length, 50);
  assert.equal([...(undo.undoStack[0]?.affectedIds ?? [])][0], "r5");
});

test("promoted journal entries keep their server sequence", () => {
  const journal = createOptimisticJournal();
  const message = /** @type {never} */ ({
    tool: RECT,
    type: MutationType.CREATE,
    id: "r1",
    clientMutationId: "cm-1",
  });
  journal.append({
    affectedIds: new Set(["r1"]),
    dependsOn: new Set(),
    rollback: { kind: "items", snapshots: [] },
    message,
  });
  assert.equal(journal.size(), 1);
  const promoted = journal.promote("cm-1", 42);
  assert.equal(promoted.length, 1);
  assert.equal(journal.size(), 0);
  assert.equal(journal.promotedSeqForClientMutationId("cm-1"), 42);
  assert.equal(journal.lastPromotedSeqForItem("r1"), 42);
  assert.equal(journal.has("cm-1"), true);
  assert.equal(journal.promotedList().length, 1);
  journal.rejectByInvalidatedIds(["r1"]);
  assert.equal(journal.promotedList().length, 0);
  assert.equal(journal.lastPromotedSeqForItem("r1"), undefined);
});

test("every supported language includes the undo strings", () => {
  const dictionaries = JSON.parse(
    readFileSync(
      new URL("../server/http/translations.json", import.meta.url),
      "utf8",
    ),
  );
  const keys = [
    "undo",
    "redo",
    "undo_blocked_by_remote_change",
    "redo_blocked_by_remote_change",
  ];
  assert.equal(Object.keys(dictionaries).length, 21);
  for (const [lang, strings] of Object.entries(dictionaries))
    for (const key of keys)
      assert.ok(
        /** @type {Record<string, string>} */ (strings)[key],
        `${lang}: ${key}`,
      );
});
