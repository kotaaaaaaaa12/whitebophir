/** @import { AppInitialPreferences, ColorPreset } from "../../types/app-runtime" */
import { normalizeDisplayName } from "./display_name.js";
import { clampSize } from "./message_limits.js";

export const LOCAL_STORAGE_DISPLAY_NAME_KEY = "wbo.displayName";
export const LOCAL_STORAGE_TOOL_SIZES_KEY = "wbo.toolSizes.v1";

const DEFAULT_INITIAL_SIZE = 40;
const DEFAULT_INITIAL_OPACITY = 1;
const LOCAL_STORAGE_COLOR_KEY = "wbo.currentColor";
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const TOOL_SIZE_KEYS = ["pencil", "eraser"];

export const DEFAULT_COLOR_PRESETS = [
  { color: "#001f3f", key: "1" },
  { color: "#FF4136", key: "2" },
  { color: "#0074D9", key: "3" },
  { color: "#FF851B", key: "4" },
  { color: "#FFDC00", key: "5" },
  { color: "#3D9970", key: "6" },
  { color: "#91E99B", key: "7" },
  { color: "#90468b", key: "8" },
  { color: "#7FDBFF", key: "9" },
  { color: "#AAAAAA", key: "0" },
  { color: "#E65194" },
];

/**
 * @param {unknown} color
 * @returns {color is string}
 */
function isStoredColor(color) {
  return typeof color === "string" && HEX_COLOR_RE.test(color);
}

/**
 * @returns {Storage | null}
 */
function getLocalStorage() {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** @returns {string} */
export function readStoredDisplayNamePreference() {
  try {
    return (
      normalizeDisplayName(
        getLocalStorage()?.getItem(LOCAL_STORAGE_DISPLAY_NAME_KEY),
      ) || ""
    );
  } catch {
    return "";
  }
}

/** @param {string} value @returns {boolean} */
export function saveStoredDisplayNamePreference(value) {
  const name = normalizeDisplayName(value);
  const storage = getLocalStorage();
  if (name === null || !storage) return false;
  try {
    storage.setItem(LOCAL_STORAGE_DISPLAY_NAME_KEY, name);
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns {string | null}
 */
export function readStoredColorPreference() {
  const storage = getLocalStorage();
  if (!storage) return null;
  try {
    const color = storage.getItem(LOCAL_STORAGE_COLOR_KEY);
    return isStoredColor(color) ? color : null;
  } catch {
    return null;
  }
}

/** @param {string} color */
export function saveStoredColorPreference(color) {
  if (!isStoredColor(color)) return;
  const storage = getLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(LOCAL_STORAGE_COLOR_KEY, color);
  } catch {
    // Ignore browsers that make localStorage unavailable.
  }
}

/**
 * Reads the persisted per-tool sizes. Malformed JSON, a non-object payload,
 * or a non-finite slot value falls back to no stored value for that slot.
 * @returns {Partial<Record<"pencil" | "eraser", number>>}
 */
export function readStoredToolSizes() {
  const storage = getLocalStorage();
  if (!storage) return {};
  try {
    const parsed = JSON.parse(
      storage.getItem(LOCAL_STORAGE_TOOL_SIZES_KEY) ?? "null",
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    /** @type {Partial<Record<"pencil" | "eraser", number>>} */
    const sizes = {};
    for (const key of TOOL_SIZE_KEYS) {
      const value = parsed[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        sizes[/** @type {"pencil" | "eraser"} */ (key)] = clampSize(value);
      }
    }
    return sizes;
  } catch {
    return {};
  }
}

/** @param {{pencil: number, eraser: number}} toolSizes */
export function saveStoredToolSizes(toolSizes) {
  const storage = getLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(
      LOCAL_STORAGE_TOOL_SIZES_KEY,
      JSON.stringify({
        pencil: clampSize(toolSizes.pencil),
        eraser: clampSize(toolSizes.eraser),
      }),
    );
  } catch {
    // Ignore browsers that make localStorage unavailable.
  }
}

/**
 * @param {ColorPreset[]} colorPresets
 * @returns {AppInitialPreferences}
 */
export function createInitialPreferences(colorPresets = DEFAULT_COLOR_PRESETS) {
  const storedColor = readStoredColorPreference();
  const toolSizes = readStoredToolSizes();
  if (storedColor) {
    return {
      tool: "hand",
      color: storedColor,
      size: DEFAULT_INITIAL_SIZE,
      opacity: DEFAULT_INITIAL_OPACITY,
      toolSizes,
    };
  }
  const colorIndex = (Math.random() * colorPresets.length) | 0;
  const initialPreset = colorPresets[colorIndex] || colorPresets[0];
  return {
    tool: "hand",
    color: initialPreset?.color || "#001f3f",
    size: DEFAULT_INITIAL_SIZE,
    opacity: DEFAULT_INITIAL_OPACITY,
    toolSizes,
  };
}
