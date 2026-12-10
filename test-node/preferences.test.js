import assert from "node:assert/strict";
import { test } from "node:test";
import { PreferenceModule } from "../client-data/js/board_runtime_core.js";
import {
  LOCAL_STORAGE_TOOL_SIZES_KEY,
  readStoredToolSizes,
  saveStoredToolSizes,
} from "../client-data/js/board_preferences.js";

/** @returns {{getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void, store: Map<string, string>}} */
function createMemoryStorage() {
  const store = new Map();
  return {
    store,
    getItem(key) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

const storage = createMemoryStorage();
// board_preferences.js reads window.localStorage through a guarded helper.
globalThis.window = /** @type {Window & typeof globalThis} */ (
  /** @type {unknown} */ ({
    localStorage: /** @type {Storage} */ (/** @type {unknown} */ (storage)),
  })
);

/** @param {Partial<import("../types/app-runtime").AppInitialPreferences>} [overrides] */
function createPreferences(overrides = {}) {
  return new PreferenceModule([], {
    tool: "hand",
    color: "#001f3f",
    size: 40,
    opacity: 1,
    ...overrides,
  });
}

test("tool sizes default to 40 for pencil and eraser", () => {
  const preferences = createPreferences();
  assert.equal(preferences.getSizeForTool("pencil"), 40);
  assert.equal(preferences.getSizeForTool("eraser"), 40);
  assert.equal(preferences.getSize(), 40);
});

test("changing one tool size leaves the other unchanged", () => {
  const preferences = createPreferences();
  preferences.setActiveTool("pencil");
  preferences.setSize(20);
  assert.equal(preferences.getSizeForTool("pencil"), 20);
  assert.equal(preferences.getSizeForTool("eraser"), 40);

  preferences.setActiveTool("eraser");
  preferences.setSize(120);
  assert.equal(preferences.getSizeForTool("eraser"), 120);
  assert.equal(preferences.getSizeForTool("pencil"), 20);

  preferences.setSizeForTool("pencil", 30);
  assert.equal(preferences.getSizeForTool("pencil"), 30);
  assert.equal(preferences.getSizeForTool("eraser"), 120);
});

test("other tools share one slot that pencil and eraser do not touch", () => {
  const preferences = createPreferences();
  assert.equal(preferences.getSizeForTool("rectangle"), 40);
  assert.equal(preferences.getSizeForTool("paint"), 40);
  preferences.setSizeForTool("rectangle", 80);
  assert.equal(preferences.getSizeForTool("paint"), 80);
  assert.equal(preferences.getSizeForTool("rectangle"), 80);
  assert.equal(preferences.getSizeForTool("pencil"), 40);
  assert.equal(preferences.getSizeForTool("eraser"), 40);
});

test("tool sizes clamp to 10 and 500", () => {
  const preferences = createPreferences();
  assert.equal(preferences.setSizeForTool("pencil", 5), 10);
  assert.equal(preferences.setSizeForTool("eraser", 999), 500);
  assert.equal(preferences.setSizeForTool("pencil", Number.NaN), 10);
  preferences.setActiveTool("eraser");
  assert.equal(preferences.setSize(600), 500);
  assert.equal(preferences.getSize(), 500);
});

test("setActiveTool updates currentSize and fires handlers once", () => {
  const preferences = createPreferences();
  preferences.setSizeForTool("pencil", 20);
  preferences.setSizeForTool("eraser", 120);
  let calls = 0;
  let lastSize = 0;
  preferences.sizeChangeHandlers.push((size) => {
    calls += 1;
    lastSize = size;
  });

  preferences.setActiveTool("pencil");
  assert.equal(preferences.getSize(), 20);
  assert.equal(calls, 1);
  assert.equal(lastSize, 20);

  preferences.setActiveTool("eraser");
  assert.equal(preferences.getSize(), 120);
  assert.equal(calls, 2);
  assert.equal(lastSize, 120);

  // Switching to a tool with the same size does not fire again.
  preferences.setSizeForTool("rectangle", 120);
  preferences.setActiveTool("rectangle");
  assert.equal(preferences.getSize(), 120);
  assert.equal(calls, 2);
});

test("stored tool sizes round-trip through one localStorage key", () => {
  storage.removeItem(LOCAL_STORAGE_TOOL_SIZES_KEY);
  saveStoredToolSizes({ pencil: 20, eraser: 120 });
  assert.deepEqual(readStoredToolSizes(), { pencil: 20, eraser: 120 });
  assert.equal(storage.store.size, 1);
  assert.equal(
    storage.getItem(LOCAL_STORAGE_TOOL_SIZES_KEY),
    JSON.stringify({ pencil: 20, eraser: 120 }),
  );

  const preferences = createPreferences({
    toolSizes: readStoredToolSizes(),
  });
  assert.equal(preferences.getSizeForTool("pencil"), 20);
  assert.equal(preferences.getSizeForTool("eraser"), 120);
});

test("bad stored tool sizes fall back to 40", () => {
  for (const bad of [
    "not json",
    "[]",
    "42",
    '"pencil"',
    JSON.stringify({ pencil: "big", eraser: null }),
    JSON.stringify({ pencil: 600, eraser: -3 }),
  ]) {
    storage.setItem(LOCAL_STORAGE_TOOL_SIZES_KEY, bad);
    const stored = readStoredToolSizes();
    const preferences = createPreferences({ toolSizes: stored });
    // Out-of-range numbers are clamped rather than dropped.
    if (bad === JSON.stringify({ pencil: 600, eraser: -3 })) {
      assert.deepEqual(stored, { pencil: 500, eraser: 10 });
    } else {
      assert.deepEqual(stored, {});
    }
    assert.equal(preferences.getSizeForTool("pencil"), stored.pencil ?? 40);
    assert.equal(preferences.getSizeForTool("eraser"), stored.eraser ?? 40);
  }
  storage.removeItem(LOCAL_STORAGE_TOOL_SIZES_KEY);
  assert.deepEqual(readStoredToolSizes(), {});
});
