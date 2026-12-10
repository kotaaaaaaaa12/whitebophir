import { TOOL_CODE_BY_ID } from "../tools/tool-order.js";
import { getMutationType, MutationType } from "./message_tool_metadata.js";
import { collectOptimisticAffectedIds } from "./optimistic_mutation.js";

/** @import { AppToolsState, LiveBoardMessage, OptimisticItemSnapshot, OptimisticRollback, Transform } from "../../types/app-runtime" */

/**
 * Undo v1 — client-side only, own actions only, session-only.
 *
 * An undo action is one user gesture (a pencil stroke, a shape drag, a text
 * session, a hand drag, a whole-delete eraser swipe, or one hand
 * delete/duplicate batch). Undo sends inverse messages that reuse the normal
 * mutation codes 1-7 through WriteModule.drawAndSend; no new server message
 * type exists. Redo re-sends the saved forward messages.
 *
 * Excluded from undo v1, by design:
 * - Clear (type 6): the server keeps no snapshot to restore, and the
 *   optimistic journal resets on Clear. Clearing also drops the undo/redo
 *   stacks, local or remote.
 * - Partial erase (eraser UPDATEs carrying an `erasure`): erasures are
 *   append-only with no removal path, so there is no inverse to send.
 *   (Whole-delete eraser swipes ARE undoable. If a restored item had
 *   partial-erase holes before it was whole-deleted, those holes are
 *   re-applied from the snapshot's `data-wbo-erasures` attribute.)
 *
 * Conflict safety: an action records `baseSeq`, the authoritative sequence
 * when the gesture started. Before undoing or redoing, every affected item
 * is checked against the newest remote sequence that touched it (tracked in
 * `noteRemoteMutation` from received broadcasts). If another user touched,
 * moved, or deleted an affected item since `baseSeq`, or a remote Clear
 * arrived, that undo/redo is aborted with a toast and the entry is dropped
 * instead of blindly overwriting the peer's work. This mirrors the
 * optimistic journal's `rejectByInvalidatedIds` precedent.
 *
 * Inverse messages are batched where the protocol allows it (a hand-style
 * batch of DELETE children, a hand batch of transform UPDATEs) so a long
 * eraser-swipe undo goes out as few buffered writes; the buffered-write
 * queue defers them under the local rate limits instead of half-applying
 * and then failing with `mutation_rejected`.
 */

export const UNDO_STACK_LIMIT = 50;
const MAX_REMOTE_TRACKED_ITEMS = 1000;

/** @typedef {{tag: string, attrs: {[key: string]: string}, text: string}} ParsedSvgSnapshot */

/** @typedef {import("../../types/app-runtime").UndoAction} UndoAction */

/**
 * @param {string} value
 * @returns {string}
 */
function decodeHtmlEntities(value) {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, entity) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          const codePoint =
            typeof entity === "string" && entity.startsWith("#x")
              ? Number.parseInt(entity.slice(2), 16)
              : Number.parseInt(String(entity).slice(1), 10);
          return Number.isFinite(codePoint) && codePoint > 0
            ? String.fromCodePoint(codePoint)
            : match;
        }
      }
    },
  );
}

/**
 * Parses one serialized SVG element (`outerHTML`) into its tag, attributes,
 * and text content. Regex-based on purpose: undo snapshots must be readable
 * in Node unit tests as well as in the browser, with no DOM available.
 * @param {string} outerHTML
 * @returns {ParsedSvgSnapshot | null}
 */
export function parseSvgSnapshot(outerHTML) {
  if (typeof outerHTML !== "string") return null;
  const openMatch = /^<([A-Za-z][\w-]*)([^>]*)>/.exec(outerHTML.trim());
  if (!openMatch) return null;
  const tag = openMatch[1];
  if (!tag) return null;
  const rawAttrs = openMatch[2] || "";
  const attrs = /** @type {{[key: string]: string}} */ ({});
  const attrPattern = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const attrMatch of rawAttrs.matchAll(attrPattern)) {
    const name = attrMatch[1];
    const value = attrMatch[2] ?? attrMatch[3] ?? "";
    if (name) attrs[name] = decodeHtmlEntities(value);
  }
  const closePattern = new RegExp(`</${tag}\\s*>\\s*$`);
  const text = openMatch[0].endsWith("/>")
    ? ""
    : decodeHtmlEntities(
        outerHTML.trim().slice(openMatch[0].length).replace(closePattern, ""),
      );
  return { tag, attrs, text };
}

/**
 * @param {string | undefined} value
 * @returns {number | undefined}
 */
function finiteNumber(value) {
  if (value === undefined || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/**
 * @param {string | undefined} value
 * @returns {Transform | null}
 */
function parseSvgTransform(value) {
  if (!value) return null;
  const matrixMatch =
    /matrix\(\s*([^)]+)\)/.exec(value) || /translate\(\s*([^)]+)\)/.exec(value);
  if (!matrixMatch) return null;
  const numbers = (matrixMatch[1] || "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (value.trimStart().startsWith("translate")) {
    if (numbers.length < 1 || numbers.some((n) => !Number.isFinite(n)))
      return null;
    return {
      a: 1,
      b: 0,
      c: 0,
      d: 1,
      e: numbers[0] || 0,
      f: numbers[1] || 0,
    };
  }
  if (numbers.length !== 6 || numbers.some((n) => !Number.isFinite(n)))
    return null;
  const [a, b, c, d, e, f] =
    /** @type {[number, number, number, number, number, number]} */ (numbers);
  return { a, b, c, d, e, f };
}

/**
 * Parses a pencil `d` attribute into absolute points. Live strokes use
 * absolute M/L/C segments (smoothed by wboPencilPoint); stored canonical
 * paths use `M x y l dx dy ...`. Only segment endpoints are kept: replaying
 * them as APPENDs lets the pencil tool re-smooth the stroke on receipt.
 * @param {string | undefined} d
 * @returns {{x: number, y: number}[] | null}
 */
export function parsePencilPoints(d) {
  if (typeof d !== "string" || d === "") return null;
  const tokenPattern = /[MmLlCc]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g;
  const tokens = d.match(tokenPattern);
  if (!tokens || tokens.length === 0) return null;
  // Anything that is not a supported command, a number, whitespace, or a
  // comma makes the path unparseable instead of silently skipping segments.
  const leftover = d.replace(tokenPattern, "").replace(/[\s,]/g, "");
  if (leftover !== "") return null;
  /** @type {{x: number, y: number}[]} */
  const points = [];
  let command = "";
  let relative = false;
  let current = { x: 0, y: 0 };
  let index = 0;
  let started = false;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) break;
    if (/^[MmLlCc]$/.test(token)) {
      command = token.toUpperCase();
      relative = token === token.toLowerCase();
      index += 1;
      continue;
    }
    if (command === "") return null;
    const takeNumber = () => {
      const raw = tokens[index];
      index += 1;
      return raw === undefined ? Number.NaN : Number(raw);
    };
    if (command === "M" || command === "L") {
      const x = takeNumber();
      const y = takeNumber();
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      current = relative ? { x: current.x + x, y: current.y + y } : { x, y };
      points.push({ ...current });
      started = true;
      if (command === "M") command = "L";
      continue;
    }
    if (command === "C") {
      const numbers = [
        takeNumber(),
        takeNumber(),
        takeNumber(),
        takeNumber(),
        takeNumber(),
        takeNumber(),
      ];
      if (numbers.some((n) => !Number.isFinite(n))) return null;
      const x = /** @type {number} */ (numbers[4]);
      const y = /** @type {number} */ (numbers[5]);
      current = relative ? { x: current.x + x, y: current.y + y } : { x, y };
      points.push({ ...current });
      continue;
    }
    return null;
  }
  return started && points.length > 0 ? points : null;
}

/**
 * @param {string | undefined} points
 * @returns {{x: number, y: number, x2: number, y2: number} | null}
 */
function polygonBoundsFromPoints(points) {
  if (typeof points !== "string" || points === "") return null;
  const numbers = points
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (numbers.length < 4 || numbers.length % 2 !== 0) return null;
  if (numbers.some((n) => !Number.isFinite(n))) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < numbers.length; i += 2) {
    const x = /** @type {number} */ (numbers[i]);
    const y = /** @type {number} */ (numbers[i + 1]);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, x2: maxX, y2: maxY };
}

/**
 * @param {ParsedSvgSnapshot} snapshot
 * @param {string} id
 * @returns {LiveBoardMessage[]}
 */
function snapshotTransformMessages(snapshot, id) {
  const transform = parseSvgTransform(snapshot.attrs.transform);
  if (!transform) return [];
  return [
    /** @type {LiveBoardMessage} */ ({
      tool: TOOL_CODE_BY_ID.hand,
      type: MutationType.UPDATE,
      id,
      transform,
    }),
  ];
}

/**
 * @param {ParsedSvgSnapshot} snapshot
 * @param {string} id
 * @returns {LiveBoardMessage[]}
 */
function snapshotErasureMessages(snapshot, id) {
  const raw = snapshot.attrs["data-wbo-erasures"];
  if (!raw) return [];
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  /** @type {LiveBoardMessage[]} */
  const messages = [];
  for (const part of parsed) {
    if (!part || typeof part !== "object") continue;
    const erasure =
      /** @type {{key?: unknown, x?: unknown, y?: unknown, x2?: unknown, y2?: unknown, size?: unknown, transform?: unknown}} */ (
        part
      );
    if (
      typeof erasure.key !== "string" ||
      typeof erasure.x !== "number" ||
      typeof erasure.y !== "number" ||
      typeof erasure.x2 !== "number" ||
      typeof erasure.y2 !== "number" ||
      typeof erasure.size !== "number" ||
      !erasure.transform ||
      typeof erasure.transform !== "object"
    ) {
      continue;
    }
    messages.push(
      /** @type {LiveBoardMessage} */ ({
        tool: TOOL_CODE_BY_ID.eraser,
        type: MutationType.UPDATE,
        id,
        erasure,
      }),
    );
  }
  return messages;
}

/**
 * Rebuilds the messages that recreate a deleted item from its pre-delete
 * snapshot: a CREATE (plus APPENDs for pencil points, an UPDATE for text
 * content), followed by a transform UPDATE when the item was moved and
 * eraser UPDATEs when it carried partial-erase holes. Returns null when
 * the tag is not a drawable tool item.
 * @param {ParsedSvgSnapshot} snapshot
 * @returns {LiveBoardMessage[] | null}
 */
export function snapshotToCreateMessages(snapshot) {
  const { tag, attrs, text } = snapshot;
  const id = attrs.id;
  if (!id) return null;
  const opacity = finiteNumber(attrs.opacity);
  const opacityField = opacity === undefined ? {} : { opacity };
  /** @type {LiveBoardMessage[] | null} */
  let messages = null;
  switch (tag) {
    case "rect": {
      const x = finiteNumber(attrs.x);
      const y = finiteNumber(attrs.y);
      const width = finiteNumber(attrs.width);
      const height = finiteNumber(attrs.height);
      if (
        x === undefined ||
        y === undefined ||
        width === undefined ||
        height === undefined
      ) {
        return null;
      }
      messages = [
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID.rectangle,
          type: MutationType.CREATE,
          id,
          color: attrs.stroke || "#000000",
          size: finiteNumber(attrs["stroke-width"]) ?? 10,
          ...opacityField,
          x,
          y,
          x2: x + width,
          y2: y + height,
        }),
      ];
      break;
    }
    case "ellipse": {
      const cx = finiteNumber(attrs.cx);
      const cy = finiteNumber(attrs.cy);
      const rx = finiteNumber(attrs.rx);
      const ry = finiteNumber(attrs.ry);
      if (
        cx === undefined ||
        cy === undefined ||
        rx === undefined ||
        ry === undefined
      ) {
        return null;
      }
      messages = [
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID.ellipse,
          type: MutationType.CREATE,
          id,
          color: attrs.stroke || "#000000",
          size: finiteNumber(attrs["stroke-width"]) ?? 10,
          ...opacityField,
          x: cx - rx,
          y: cy - ry,
          x2: cx + rx,
          y2: cy + ry,
        }),
      ];
      break;
    }
    case "line": {
      const x1 = finiteNumber(attrs.x1);
      const y1 = finiteNumber(attrs.y1);
      const x2 = finiteNumber(attrs.x2);
      const y2 = finiteNumber(attrs.y2);
      if (
        x1 === undefined ||
        y1 === undefined ||
        x2 === undefined ||
        y2 === undefined
      ) {
        return null;
      }
      messages = [
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID["straight-line"],
          type: MutationType.CREATE,
          id,
          color: attrs.stroke || "#000000",
          size: finiteNumber(attrs["stroke-width"]) ?? 10,
          ...opacityField,
          x: x1,
          y: y1,
          x2,
          y2,
        }),
      ];
      break;
    }
    case "path": {
      const points = parsePencilPoints(attrs.d);
      if (!points) return null;
      messages = [
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID.pencil,
          type: MutationType.CREATE,
          id,
          color: attrs.stroke || "#000000",
          size: finiteNumber(attrs["stroke-width"]) ?? 10,
          ...opacityField,
        }),
        ...points.map(
          (point) =>
            /** @type {LiveBoardMessage} */ ({
              tool: TOOL_CODE_BY_ID.pencil,
              type: MutationType.APPEND,
              parent: id,
              x: point.x,
              y: point.y,
            }),
        ),
      ];
      break;
    }
    case "text": {
      const x = finiteNumber(attrs.x);
      const y = finiteNumber(attrs.y);
      const size = finiteNumber(attrs["font-size"]);
      if (x === undefined || y === undefined || size === undefined) {
        return null;
      }
      messages = [
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID.text,
          type: MutationType.CREATE,
          id,
          color: attrs.fill || "#000000",
          size,
          ...opacityField,
          x,
          y,
        }),
      ];
      // CREATE carries no text; the content arrives as an UPDATE.
      if (text !== "") {
        messages.push(
          /** @type {LiveBoardMessage} */ ({
            tool: TOOL_CODE_BY_ID.text,
            type: MutationType.UPDATE,
            id,
            txt: text,
          }),
        );
      }
      break;
    }
    case "polygon": {
      const bounds = polygonBoundsFromPoints(attrs.points);
      const kind = attrs["data-wbo-paint"];
      if (!bounds || !kind) return null;
      const paintRule = attrs["fill-rule"];
      messages = [
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID.paint,
          type: MutationType.CREATE,
          id,
          color: attrs.fill || "#000000",
          size: finiteNumber(attrs["data-wbo-size"]) ?? 10,
          ...opacityField,
          points: attrs.points || "",
          kind,
          ...(paintRule === "nonzero" || paintRule === "evenodd"
            ? { paintRule }
            : {}),
          ...bounds,
        }),
      ];
      break;
    }
    default:
      return null;
  }
  return [
    ...messages,
    ...snapshotTransformMessages(snapshot, id),
    ...snapshotErasureMessages(snapshot, id),
  ];
}

/**
 * Builds the UPDATE message(s) that restore a snapshot's pre-update state.
 * Which fields are restored depends on the tool that sent the UPDATE:
 * shape tools restore geometry, the hand restores the transform, text
 * restores its content. Pencil has no UPDATE, so it returns null.
 * @param {ParsedSvgSnapshot} snapshot
 * @param {number} toolCode
 * @returns {LiveBoardMessage[] | null}
 */
export function snapshotToUpdateMessages(snapshot, toolCode) {
  const { tag, attrs, text } = snapshot;
  const id = attrs.id;
  if (!id) return null;
  if (toolCode === TOOL_CODE_BY_ID.hand) {
    return snapshotTransformMessages(snapshot, id);
  }
  if (toolCode === TOOL_CODE_BY_ID.text && tag === "text") {
    return [
      /** @type {LiveBoardMessage} */ ({
        tool: TOOL_CODE_BY_ID.text,
        type: MutationType.UPDATE,
        id,
        txt: text,
      }),
    ];
  }
  if (toolCode === TOOL_CODE_BY_ID.rectangle && tag === "rect") {
    const x = finiteNumber(attrs.x);
    const y = finiteNumber(attrs.y);
    const width = finiteNumber(attrs.width);
    const height = finiteNumber(attrs.height);
    if (
      x === undefined ||
      y === undefined ||
      width === undefined ||
      height === undefined
    ) {
      return null;
    }
    return [
      /** @type {LiveBoardMessage} */ ({
        tool: TOOL_CODE_BY_ID.rectangle,
        type: MutationType.UPDATE,
        id,
        x,
        y,
        x2: x + width,
        y2: y + height,
      }),
    ];
  }
  if (toolCode === TOOL_CODE_BY_ID.ellipse && tag === "ellipse") {
    const cx = finiteNumber(attrs.cx);
    const cy = finiteNumber(attrs.cy);
    const rx = finiteNumber(attrs.rx);
    const ry = finiteNumber(attrs.ry);
    if (
      cx === undefined ||
      cy === undefined ||
      rx === undefined ||
      ry === undefined
    ) {
      return null;
    }
    return [
      /** @type {LiveBoardMessage} */ ({
        tool: TOOL_CODE_BY_ID.ellipse,
        type: MutationType.UPDATE,
        id,
        x: cx - rx,
        y: cy - ry,
        x2: cx + rx,
        y2: cy + ry,
      }),
    ];
  }
  if (toolCode === TOOL_CODE_BY_ID["straight-line"] && tag === "line") {
    const x1 = finiteNumber(attrs.x1);
    const y1 = finiteNumber(attrs.y1);
    const x2 = finiteNumber(attrs.x2);
    const y2 = finiteNumber(attrs.y2);
    if (
      x1 === undefined ||
      y1 === undefined ||
      x2 === undefined ||
      y2 === undefined
    ) {
      return null;
    }
    return [
      /** @type {LiveBoardMessage} */ ({
        tool: TOOL_CODE_BY_ID["straight-line"],
        type: MutationType.UPDATE,
        id,
        x: x1,
        y: y1,
        x2,
        y2,
      }),
    ];
  }
  return null;
}

/** @typedef {"create" | "update" | "delete" | "append"} UndoItemKind */
/** @typedef {{id: string, tool: number, kind: UndoItemKind, snapshot?: OptimisticItemSnapshot | null, message?: LiveBoardMessage}} UndoUnitItem */
/** @typedef {{key: string | null, atomic: boolean, forwardMessage: LiveBoardMessage, forwardKey: string, items: UndoUnitItem[], clientMutationId: string}} UndoUnit */
/** @typedef {{id: string, tool: number, created?: boolean, deleted?: boolean, deleteSnapshot?: OptimisticItemSnapshot | null, firstUpdateSnapshot?: OptimisticItemSnapshot | null, lastUpdateMessage?: LiveBoardMessage, appended?: boolean}} UndoItemRecord */
/** @typedef {{key: string | null, baseSeq: number, records: Map<string, UndoItemRecord>, forwardEntries: {key: string, message: LiveBoardMessage}[], affectedIds: Set<string>, clientMutationIds: string[]}} UndoGroup */

/**
 * @param {OptimisticRollback} rollback
 * @returns {Map<string, OptimisticItemSnapshot>}
 */
function snapshotById(rollback) {
  const map = new Map();
  if (rollback && rollback.kind === "items") {
    for (const snapshot of rollback.snapshots) map.set(snapshot.id, snapshot);
  }
  return map;
}

/**
 * @param {unknown} child
 * @returns {UndoItemKind}
 */
function childKind(child) {
  const type = getMutationType(/** @type {LiveBoardMessage} */ (child));
  if (type === MutationType.COPY) return "create";
  if (type === MutationType.DELETE) return "delete";
  if (type === MutationType.APPEND) return "append";
  return "update";
}

/**
 * @param {unknown} child
 * @param {number} tool
 * @param {Map<string, OptimisticItemSnapshot>} snapshots
 * @returns {UndoUnitItem | null}
 */
function batchChildToItem(child, tool, snapshots) {
  if (!child || typeof child !== "object") return null;
  const record =
    /** @type {{type?: unknown, id?: unknown, newid?: unknown, parent?: unknown}} */ (
      child
    );
  const kind = childKind(child);
  const id =
    kind === "create"
      ? record.newid
      : kind === "append"
        ? record.parent
        : record.id;
  if (typeof id !== "string" || id === "") return null;
  return {
    id,
    tool,
    kind,
    snapshot: snapshots.get(id),
    message: /** @type {LiveBoardMessage} */ (child),
  };
}

/**
 * True when a hand-drag UPDATE child leaves its item exactly as the
 * pre-write snapshot shows it. A press+release that never moves the
 * selection sends one batch of identity transforms; dropping those
 * effect-free children keeps a mere click-to-select from becoming an undo
 * step. A missing transform attribute on either side means the identity
 * transform. Without a snapshot there is nothing to compare against, so
 * the child is kept.
 * @param {UndoUnitItem} item
 * @returns {boolean}
 */
function isNoOpTransformUpdate(item) {
  if (item.kind !== "update") return false;
  const record = /** @type {{transform?: unknown}} */ (item.message ?? {});
  const transform = record.transform;
  if (!transform || typeof transform !== "object") return false;
  const next = /** @type {Transform} */ (transform);
  const snapshotHtml =
    item.snapshot && typeof item.snapshot.outerHTML === "string"
      ? item.snapshot.outerHTML
      : null;
  if (!snapshotHtml) return false;
  const parsed = parseSvgSnapshot(snapshotHtml);
  const before = parseSvgTransform(parsed?.attrs.transform);
  const prev = before ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  return (
    next.a === prev.a &&
    next.b === prev.b &&
    next.c === prev.c &&
    next.d === prev.d &&
    next.e === prev.e &&
    next.f === prev.f
  );
}

/**
 * Splits one tracked local write into the undo unit it belongs to. Returns
 * null for messages with no undo meaning (cursor writes never reach here;
 * partial-erase UPDATEs and Clear are filtered by the caller).
 * @param {LiveBoardMessage} message
 * @param {OptimisticRollback} rollback
 * @returns {UndoUnit | null}
 */
function buildUnit(message, rollback) {
  const snapshots = snapshotById(rollback);
  const clientMutationId =
    typeof message.clientMutationId === "string"
      ? message.clientMutationId
      : "";
  const type = getMutationType(message);
  if (type === MutationType.BATCH) {
    const children =
      "_children" in message && Array.isArray(message._children)
        ? message._children
        : [];
    const items = /** @type {UndoUnitItem[]} */ (
      children
        .map((child) => batchChildToItem(child, message.tool, snapshots))
        .filter((item) => item !== null)
    );
    if (items.length === 0) return null;
    const kinds = new Set(items.map((item) => item.kind));
    if (kinds.size === 1 && kinds.has("update")) {
      // Drop effect-free children (see isNoOpTransformUpdate); when every
      // child is one, the whole batch is a no-op and records nothing.
      const effectiveItems = items.filter(
        (item) => !isNoOpTransformUpdate(item),
      );
      if (effectiveItems.length === 0) return null;
      const key = `hand-drag:${effectiveItems
        .map((item) => item.id)
        .sort()
        .join(",")}`;
      return {
        key,
        atomic: false,
        forwardMessage: message,
        forwardKey: `hand-batch:${key}`,
        items: effectiveItems,
        clientMutationId,
      };
    }
    // Hand delete/duplicate batches (and any mixed batch) are one atomic
    // user action: record them as a single closed group.
    return {
      key: null,
      atomic: true,
      forwardMessage: message,
      forwardKey: `msg:${clientMutationId}`,
      items,
      clientMutationId,
    };
  }
  const record =
    /** @type {{id?: unknown, parent?: unknown, newid?: unknown, tool?: unknown}} */ (
      /** @type {unknown} */ (message)
    );
  switch (type) {
    case MutationType.CREATE: {
      if (typeof record.id !== "string") return null;
      return {
        key: `${message.tool}:${record.id}`,
        atomic: false,
        forwardMessage: message,
        forwardKey: `msg:${clientMutationId}`,
        items: [
          {
            id: record.id,
            tool: message.tool,
            kind: "create",
            snapshot: snapshots.get(record.id),
          },
        ],
        clientMutationId,
      };
    }
    case MutationType.APPEND: {
      if (typeof record.parent !== "string") return null;
      return {
        key: `${message.tool}:${record.parent}`,
        atomic: false,
        forwardMessage: message,
        forwardKey: `msg:${clientMutationId}`,
        items: [
          {
            id: record.parent,
            tool: message.tool,
            kind: "append",
            snapshot: snapshots.get(record.parent),
          },
        ],
        clientMutationId,
      };
    }
    case MutationType.UPDATE: {
      if (typeof record.id !== "string") return null;
      return {
        key: `${message.tool}:${record.id}`,
        atomic: false,
        forwardMessage: message,
        forwardKey: `update:${record.id}`,
        items: [
          {
            id: record.id,
            tool: message.tool,
            kind: "update",
            snapshot: snapshots.get(record.id),
            message,
          },
        ],
        clientMutationId,
      };
    }
    case MutationType.DELETE: {
      if (typeof record.id !== "string") return null;
      // Whole-delete eraser swipes group by gesture: consecutive eraser
      // DELETEs merge into one action (the press/release hooks close the
      // group at the swipe boundary; the shared key is the fallback for
      // direct sends without a gesture).
      if (message.tool === TOOL_CODE_BY_ID.eraser) {
        return {
          key: "eraser-delete",
          atomic: false,
          forwardMessage: message,
          forwardKey: `msg:${clientMutationId}`,
          items: [
            {
              id: record.id,
              tool: message.tool,
              kind: "delete",
              snapshot: snapshots.get(record.id),
            },
          ],
          clientMutationId,
        };
      }
      return {
        key: null,
        atomic: true,
        forwardMessage: message,
        forwardKey: `msg:${clientMutationId}`,
        items: [
          {
            id: record.id,
            tool: message.tool,
            kind: "delete",
            snapshot: snapshots.get(record.id),
          },
        ],
        clientMutationId,
      };
    }
    case MutationType.COPY: {
      if (typeof record.newid !== "string") return null;
      return {
        key: null,
        atomic: true,
        forwardMessage: message,
        forwardKey: `msg:${clientMutationId}`,
        items: [
          {
            id: record.newid,
            tool: message.tool,
            kind: "create",
            snapshot: snapshots.get(record.newid),
          },
        ],
        clientMutationId,
      };
    }
    default:
      return null;
  }
}

/**
 * @param {UndoGroup} group
 * @param {UndoUnit} unit
 * @returns {void}
 */
function applyUnit(group, unit) {
  for (const item of unit.items) group.affectedIds.add(item.id);
  if (unit.clientMutationId)
    group.clientMutationIds.push(unit.clientMutationId);
  const existing = group.forwardEntries.find(
    (entry) => entry.key === unit.forwardKey,
  );
  if (existing) existing.message = unit.forwardMessage;
  else {
    group.forwardEntries.push({
      key: unit.forwardKey,
      message: unit.forwardMessage,
    });
  }
  for (const item of unit.items) {
    let record = group.records.get(item.id);
    if (!record) {
      record = { id: item.id, tool: item.tool };
      group.records.set(item.id, record);
    }
    if (item.kind === "create") record.created = true;
    else if (item.kind === "delete") {
      record.deleted = true;
      record.deleteSnapshot = item.snapshot ?? null;
    } else if (item.kind === "update") {
      if (record.firstUpdateSnapshot === undefined)
        record.firstUpdateSnapshot = item.snapshot ?? null;
      record.lastUpdateMessage = item.message;
    } else if (item.kind === "append") record.appended = true;
  }
}

/**
 * Restores the pre-delete paint order of a group that only deleted items,
 * using the snapshots' `nextSiblingId` chain. Items outside the chain keep
 * their recorded order at the end.
 * @param {UndoItemRecord[]} records
 * @returns {UndoItemRecord[]}
 */
function sortDeletedRecordsByPaintOrder(records) {
  const ids = new Set(records.map((record) => record.id));
  const byId = new Map(records.map((record) => [record.id, record]));
  /** @type {Map<string, string>} */
  const previousById = new Map();
  for (const record of records) {
    const nextId = record.deleteSnapshot?.nextSiblingId;
    if (nextId && ids.has(nextId)) previousById.set(nextId, record.id);
  }
  const last = records.find((record) => {
    const nextId = record.deleteSnapshot?.nextSiblingId;
    return !nextId || !ids.has(nextId);
  });
  if (!last) return records.slice().reverse();
  /** @type {UndoItemRecord[]} */
  const ordered = [];
  const seen = new Set();
  let current = /** @type {UndoItemRecord | undefined} */ (last);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    ordered.unshift(current);
    const previousId = previousById.get(current.id);
    current = previousId ? byId.get(previousId) : undefined;
  }
  for (const record of records) {
    if (!seen.has(record.id)) ordered.push(record);
  }
  return ordered;
}

/**
 * @param {UndoGroup} group
 * @returns {UndoAction | null}
 */
function finalizeGroup(group) {
  const records = [...group.records.values()];
  if (records.length === 0) return null;
  const allDeleted = records.every((record) => record.deleted);
  const ordered = allDeleted
    ? sortDeletedRecordsByPaintOrder(records)
    : records.slice().reverse();
  /** @type {LiveBoardMessage[]} */
  const inverse = [];
  /** @type {string[]} */
  let pendingDeleteIds = [];
  const flushDeletes = () => {
    if (pendingDeleteIds.length === 0) return;
    if (pendingDeleteIds.length === 1) {
      inverse.push(
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID.eraser,
          type: MutationType.DELETE,
          id: pendingDeleteIds[0],
        }),
      );
    } else {
      inverse.push(
        /** @type {LiveBoardMessage} */ ({
          tool: TOOL_CODE_BY_ID.hand,
          _children: pendingDeleteIds.map((id) => ({
            type: MutationType.DELETE,
            id,
          })),
        }),
      );
    }
    pendingDeleteIds = [];
  };
  for (const record of ordered) {
    if (record.deleted) {
      flushDeletes();
      const outerHTML = record.deleteSnapshot?.outerHTML;
      const parsed = outerHTML ? parseSvgSnapshot(outerHTML) : null;
      const recreated = parsed ? snapshotToCreateMessages(parsed) : null;
      if (recreated) inverse.push(...recreated);
      continue;
    }
    if (record.created || record.appended) {
      pendingDeleteIds.push(record.id);
      continue;
    }
    if (record.lastUpdateMessage) {
      flushDeletes();
      const snapshot = record.firstUpdateSnapshot;
      if (!snapshot || snapshot.outerHTML === null) {
        // The item did not exist before the update: undo removes it.
        pendingDeleteIds.push(record.id);
        continue;
      }
      const parsed = parseSvgSnapshot(snapshot.outerHTML);
      const updates = parsed
        ? snapshotToUpdateMessages(parsed, record.tool)
        : null;
      if (updates && updates.length > 0) inverse.push(...updates);
      else pendingDeleteIds.push(record.id);
    }
  }
  flushDeletes();
  if (inverse.length === 0) return null;
  // Consecutive hand transform UPDATEs go out as one hand batch, the same
  // shape hand drags use, instead of one message per item.
  /** @type {LiveBoardMessage[]} */
  const coalescedInverse = [];
  /** @type {{type: number, id: string, transform: Transform}[]} */
  let pendingTransforms = [];
  const flushTransforms = () => {
    if (pendingTransforms.length === 0) return;
    coalescedInverse.push(
      /** @type {LiveBoardMessage} */ ({
        tool: TOOL_CODE_BY_ID.hand,
        _children: pendingTransforms,
      }),
    );
    pendingTransforms = [];
  };
  for (const message of inverse) {
    const record =
      /** @type {{tool?: unknown, id?: unknown, transform?: unknown}} */ (
        /** @type {unknown} */ (message)
      );
    if (
      record.tool === TOOL_CODE_BY_ID.hand &&
      getMutationType(message) === MutationType.UPDATE &&
      record.transform &&
      typeof record.transform === "object" &&
      typeof record.id === "string"
    ) {
      pendingTransforms.push({
        type: MutationType.UPDATE,
        id: record.id,
        transform: /** @type {Transform} */ (record.transform),
      });
      continue;
    }
    flushTransforms();
    coalescedInverse.push(message);
  }
  flushTransforms();
  return {
    affectedIds: new Set(group.affectedIds),
    baseSeq: group.baseSeq,
    forward: group.forwardEntries.map((entry) => entry.message),
    inverse: coalescedInverse,
    clientMutationIds: [...group.clientMutationIds],
  };
}

/**
 * @param {unknown} message
 * @returns {LiveBoardMessage}
 */
function cloneMessage(message) {
  return /** @type {LiveBoardMessage} */ (JSON.parse(JSON.stringify(message)));
}

export class UndoModule {
  /** @param {() => AppToolsState} getTools */
  constructor(getTools) {
    this.getTools = getTools;
    this.undoStack = /** @type {UndoAction[]} */ ([]);
    this.redoStack = /** @type {UndoAction[]} */ ([]);
    this.openGroup = /** @type {UndoGroup | null} */ (null);
    this.gestureActive = false;
    this.captureSuspended = false;
    this.lastRemoteSeqByItem = /** @type {Map<string, number>} */ (new Map());
    this.remoteClearSeq = 0;
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  /** @returns {number} */
  currentBaseSeq() {
    return this.getTools().replay?.authoritativeSeq ?? 0;
  }

  /** Called by the tool registry before a tool's press handler runs. */
  beginGesture() {
    this.closeOpenGroup();
    this.gestureActive = true;
  }

  /** Called by the tool registry after a tool's release handler runs. */
  endGesture() {
    this.closeOpenGroup();
    this.gestureActive = false;
  }

  closeOpenGroup() {
    if (!this.openGroup) return;
    const group = this.openGroup;
    this.openGroup = null;
    this.pushFinalizedGroup(group);
  }

  /** @param {UndoGroup} group */
  pushFinalizedGroup(group) {
    const action = finalizeGroup(group);
    if (!action) {
      this.syncToolbarButtons();
      return;
    }
    this.undoStack.push(action);
    while (this.undoStack.length > UNDO_STACK_LIMIT) this.undoStack.shift();
    this.syncToolbarButtons();
  }

  /**
   * Records one tracked local write. Called from WriteModule.drawAndSend
   * next to captureRollback/trackMutation, i.e. before the optimistic draw,
   * so snapshots are pre-write. Clear drops the stacks (see the module
   * header); partial-erase UPDATEs are excluded from undo v1.
   * @param {LiveBoardMessage} message
   * @param {OptimisticRollback} rollback
   */
  recordLocalWrite(message, rollback) {
    if (this.captureSuspended) return;
    const type = getMutationType(message);
    if (type === MutationType.CLEAR) {
      this.clearAll();
      return;
    }
    if (
      type === MutationType.UPDATE &&
      message &&
      typeof message === "object" &&
      "erasure" in message
    ) {
      return;
    }
    const unit = buildUnit(message, rollback);
    if (!unit) return;
    if (unit.atomic) {
      this.closeOpenGroup();
      this.redoStack = [];
      const group = /** @type {UndoGroup} */ ({
        key: unit.key,
        baseSeq: this.currentBaseSeq(),
        records: new Map(),
        forwardEntries: [],
        affectedIds: new Set(),
        clientMutationIds: [],
      });
      applyUnit(group, unit);
      this.pushFinalizedGroup(group);
      return;
    }
    if (this.openGroup && this.openGroup.key === unit.key) {
      applyUnit(this.openGroup, unit);
      return;
    }
    this.closeOpenGroup();
    this.redoStack = [];
    this.openGroup = /** @type {UndoGroup} */ ({
      key: unit.key,
      baseSeq: this.currentBaseSeq(),
      records: new Map(),
      forwardEntries: [],
      affectedIds: new Set(),
      clientMutationIds: [],
    });
    applyUnit(this.openGroup, unit);
  }

  /**
   * @param {UndoAction} action
   * @returns {boolean}
   */
  isConflicted(action) {
    if (this.remoteClearSeq > action.baseSeq) return true;
    for (const id of action.affectedIds) {
      const lastRemote = this.lastRemoteSeqByItem.get(id);
      if (lastRemote !== undefined && lastRemote > action.baseSeq) return true;
    }
    return false;
  }

  /** @returns {boolean} */
  canSendNow() {
    const Tools = this.getTools();
    return !!(
      Tools.connection.socket &&
      Tools.connection.socket.connected &&
      !Tools.replay.awaitingSnapshot &&
      !Tools.writes.isWritePaused()
    );
  }

  /**
   * @param {readonly LiveBoardMessage[]} messages
   * @returns {boolean}
   */
  sendMessages(messages) {
    const Tools = this.getTools();
    this.captureSuspended = true;
    let sentAll = true;
    try {
      for (const message of messages) {
        if (Tools.writes.drawAndSend(cloneMessage(message)) === false)
          sentAll = false;
      }
    } finally {
      this.captureSuspended = false;
    }
    return sentAll;
  }

  /** @returns {boolean} */
  undo() {
    const Tools = this.getTools();
    if (Tools.access?.canEdit !== true) return false;
    this.closeOpenGroup();
    const action = this.undoStack[this.undoStack.length - 1];
    if (!action) return false;
    if (this.isConflicted(action)) {
      this.undoStack.pop();
      this.syncToolbarButtons();
      this.showConflictToast("undo");
      return false;
    }
    if (!this.canSendNow()) return false;
    // A failed send keeps the action on the stack for a later retry.
    // DELETE inverses are idempotent server-side and CREATE inverses
    // upsert, so a retried undo re-sends safely; a retried pencil
    // restore may repeat APPEND points as zero-length segments.
    if (!this.sendMessages(action.inverse)) return false;
    this.undoStack.pop();
    this.redoStack.push(action);
    while (this.redoStack.length > UNDO_STACK_LIMIT) this.redoStack.shift();
    this.syncToolbarButtons();
    return true;
  }

  /** @returns {boolean} */
  redo() {
    const Tools = this.getTools();
    if (Tools.access?.canEdit !== true) return false;
    this.closeOpenGroup();
    const action = this.redoStack[this.redoStack.length - 1];
    if (!action) return false;
    if (this.isConflicted(action)) {
      this.redoStack.pop();
      this.syncToolbarButtons();
      this.showConflictToast("redo");
      return false;
    }
    if (!this.canSendNow()) return false;
    if (!this.sendMessages(action.forward)) return false;
    this.redoStack.pop();
    this.undoStack.push(action);
    while (this.undoStack.length > UNDO_STACK_LIMIT) this.undoStack.shift();
    this.syncToolbarButtons();
    return true;
  }

  /**
   * Records one received remote (non-own) mutation for conflict checks.
   * Drops redo entries the remote change invalidates; undo entries are
   * kept and checked at undo time so the user gets the toast explanation.
   * @param {LiveBoardMessage} message
   * @param {number} seq
   */
  noteRemoteMutation(message, seq) {
    const type = getMutationType(message);
    if (type === MutationType.CLEAR) {
      this.remoteClearSeq = seq;
      this.clearAll();
      return;
    }
    const affected = collectOptimisticAffectedIds(message);
    if (affected.size === 0) return;
    for (const id of affected) {
      this.lastRemoteSeqByItem.set(id, seq);
      if (this.lastRemoteSeqByItem.size > MAX_REMOTE_TRACKED_ITEMS) {
        const oldest = this.lastRemoteSeqByItem.keys().next().value;
        if (oldest !== undefined) this.lastRemoteSeqByItem.delete(oldest);
      }
    }
    this.redoStack = this.redoStack.filter(
      (action) => ![...action.affectedIds].some((id) => affected.has(id)),
    );
    this.syncToolbarButtons();
  }

  /**
   * Drops undo/redo actions whose forward messages were rejected by the
   * server (via the optimistic journal's reject path): their forward never
   * happened, so there is nothing to undo.
   * @param {readonly string[]} clientMutationIds
   */
  dropActionsForClientMutationIds(clientMutationIds) {
    if (clientMutationIds.length === 0) return;
    const rejected = new Set(clientMutationIds);
    const survives = (/** @type {UndoAction} */ action) =>
      !action.clientMutationIds.some((id) => rejected.has(id));
    this.undoStack = this.undoStack.filter(survives);
    this.redoStack = this.redoStack.filter(survives);
    if (
      this.openGroup &&
      this.openGroup.clientMutationIds.some((id) => rejected.has(id))
    ) {
      this.openGroup = null;
    }
    this.syncToolbarButtons();
  }

  /**
   * @param {string} clientMutationId
   * @returns {boolean}
   */
  ownsClientMutationId(clientMutationId) {
    if (
      this.openGroup &&
      this.openGroup.clientMutationIds.includes(clientMutationId)
    ) {
      return true;
    }
    return [...this.undoStack, ...this.redoStack].some((action) =>
      action.clientMutationIds.includes(clientMutationId),
    );
  }

  clearAll() {
    this.undoStack = [];
    this.redoStack = [];
    this.openGroup = null;
    this.syncToolbarButtons();
  }

  /** @param {"undo" | "redo"} kind */
  showConflictToast(kind) {
    const Tools = this.getTools();
    Tools.status?.showBoardStatus(
      {
        hidden: false,
        state: "paused",
        title: Tools.i18n.t(
          kind === "redo"
            ? "redo_blocked_by_remote_change"
            : "undo_blocked_by_remote_change",
        ),
        detail: "",
      },
      6000,
    );
  }

  syncToolbarButtons() {
    if (typeof document === "undefined") return;
    const Tools = this.getTools();
    const canEdit = Tools.access?.canEdit === true;
    const undoButton = document.getElementById("undoButton");
    const redoButton = document.getElementById("redoButton");
    if (undoButton instanceof HTMLButtonElement) {
      undoButton.disabled = !canEdit || this.undoStack.length === 0;
    }
    if (redoButton instanceof HTMLButtonElement) {
      redoButton.disabled = !canEdit || this.redoStack.length === 0;
    }
  }
}
