import { createHash } from "node:crypto";
import {
  normalizeChatText,
  validChatClientId,
  validChatCursor,
  validChatReplyTo,
} from "../../client-data/js/chat_protocol.js";
import RateLimitCommon from "../../client-data/js/rate_limit_common.js";
import { SocketEvents } from "../../client-data/js/socket_events.js";
import {
  adminSessionExpiry,
  adminSessionFromCookie,
} from "../auth/admin_session.mjs";
import { SerialTaskQueue } from "../board/serial_task_queue.mjs";
import {
  assertBoardActive,
  isBoardDeleting,
} from "../persistence/board_lifecycle.mjs";
import {
  deleteChatMessage,
  editChatMessage,
  getChatMessage,
  readChatHistory,
  saveChatMessage,
} from "../persistence/chat_store.mjs";
import { capToMaxSize, pruneStaleEntries } from "./bounded_state_map.mjs";
import { canAccessBoard, canBanOnBoard, canReportOnBoard } from "./policy.mjs";
import { getBoardUser } from "./presence.mjs";
import { getSocketHeaderValue, getSocketUserSecret } from "./request.mjs";
import { isTurnstileValidationActive } from "./turnstile.mjs";

/** @import { AppSocket, ServerConfig } from "../../types/server-runtime.d.ts" */
/** @import { ChatSendResult, ChatHistoryResult, ChatDeleteResult, ChatEditResult } from "../../client-data/js/chat_protocol.js" */
/** @typedef {{windowStart: number, count: number, lastSeen: number}} ChatRateState */
/** @type {WeakMap<ServerConfig, Map<string, ChatRateState>>} */
const rateMaps = new WeakMap();
/** @type {WeakMap<AppSocket, () => number | null>} */
const administratorSessions = new WeakMap();
/** @type {WeakMap<ServerConfig, Map<string, {queue: SerialTaskQueue, count: number}>>} */
const mutations = new WeakMap();

/** @template T @param {ServerConfig} config @param {string} board @param {() => Promise<T>} task */
async function orderedMutation(config, board, task) {
  let rooms = mutations.get(config);
  if (!rooms) {
    rooms = new Map();
    mutations.set(config, rooms);
  }
  let state = rooms.get(board);
  if (!state) {
    state = { queue: new SerialTaskQueue(), count: 0 };
    rooms.set(board, state);
  }
  state.count++;
  try {
    return await state.queue.runExclusive(task);
  } finally {
    if (--state.count === 0) rooms.delete(board);
  }
}

/** @param {AppSocket} socket @param {ServerConfig} config */
function isAdministrator(socket, config) {
  let expiry = administratorSessions.get(socket);
  if (!expiry) {
    expiry = adminSessionExpiry(
      adminSessionFromCookie(getSocketHeaderValue(socket, "cookie")),
      getSocketUserSecret(socket),
      config,
    );
    administratorSessions.set(socket, expiry);
  }
  return expiry() !== null;
}

/** @param {ServerConfig} config @param {string} key @param {number} limit */
function rateAllowed(config, key, limit) {
  let states = rateMaps.get(config);
  if (!states) {
    states = new Map();
    rateMaps.set(config, states);
  }
  const now = Date.now();
  pruneStaleEntries(
    states,
    (state) => RateLimitCommon.isRateLimitStateStale(state, 10_000, now),
    16,
  );
  const next = RateLimitCommon.consumeFixedWindowRateLimit(
    states.get(key),
    1,
    10_000,
    now,
  );
  states.delete(key);
  states.set(key, next);
  capToMaxSize(states, 4096);
  return next.count <= limit;
}

/** The stored author hash for a viewer: the same hash handleChatSend
 * stores with a message, so authorship can be checked without ever
 * sending the hash to a client. @param {{userSecret?: string, ip?: string}} user */
function authorHashOf(user) {
  return createHash("sha256")
    .update(user.userSecret || user.ip || "")
    .digest("hex");
}

/** @param {AppSocket} socket @param {string} board @param {ServerConfig} config */
function viewer(socket, board, config) {
  return socket.connected &&
    socket.rooms.has(board) &&
    canAccessBoard(config, board, socket)
    ? getBoardUser(board, socket.id)
    : undefined;
}

/** @param {AppSocket} socket @param {string} board @param {ServerConfig} config @param {unknown} payload @param {(result: ChatHistoryResult) => void} ack */
export async function handleChatHistory(socket, board, config, payload, ack) {
  if (typeof ack !== "function") return;
  try {
    const user = viewer(socket, board, config);
    if (!user) return ack({ ok: false, error: "chat_unavailable" });
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      return ack({ ok: false, error: "chat_history_failed" });
    const before = /** @type {{before?: unknown}} */ (payload).before;
    if (before !== undefined && !validChatCursor(before))
      return ack({ ok: false, error: "chat_history_failed" });
    if (!rateAllowed(config, `history:${board}:${user.ip}`, 20))
      return ack({ ok: false, error: "chat_rate_limited" });
    const page = await readChatHistory(
      board,
      config,
      typeof before === "number" ? before : undefined,
      authorHashOf(user),
    );
    if (!viewer(socket, board, config) || isBoardDeleting(board, config))
      return ack({ ok: false, error: "chat_unavailable" });
    ack({ ok: true, ...page, canDelete: isAdministrator(socket, config) });
  } catch (error) {
    console.error("chat.history_failed", error);
    ack({ ok: false, error: "chat_history_failed" });
  }
}

/** @param {AppSocket} socket @param {string} board @param {ServerConfig} config @param {unknown} payload @param {(result: ChatSendResult) => void} ack */
export async function handleChatSend(socket, board, config, payload, ack) {
  if (typeof ack !== "function") return;
  try {
    const user = viewer(socket, board, config);
    if (!user || !canReportOnBoard(config, board, socket))
      return ack({ ok: false, error: "chat_unavailable" });
    if (!payload || typeof payload !== "object")
      return ack({ ok: false, error: "chat_invalid" });
    const input =
      /** @type {{clientId?: unknown, text?: unknown, replyTo?: unknown}} */ (
        payload
      );
    const text = normalizeChatText(input.text);
    if (
      text === null ||
      !validChatClientId(input.clientId) ||
      !validChatReplyTo(input.replyTo)
    )
      return ack({ ok: false, error: "chat_invalid" });
    if (!rateAllowed(config, `send:${board}:${user.ip}`, 5))
      return ack({ ok: false, error: "chat_rate_limited" });
    // A reply parent must exist in this board's chat store and must not be
    // deleted. Replying to a reply is flattened to the thread root by the
    // store; the shape check above already rejects non-positive ids.
    const replyTo = typeof input.replyTo === "number" ? input.replyTo : null;
    if (replyTo !== null && !(await getChatMessage(board, config, replyTo)))
      return ack({ ok: false, error: "chat_invalid" });
    if (
      board === "anonymous" &&
      config.TURNSTILE_SITE_KEY &&
      !canBanOnBoard(config, board, socket) &&
      !isTurnstileValidationActive(socket, Date.now())
    )
      return ack({ ok: false, error: "chat_verification_required" });
    const clientId = input.clientId;
    await orderedMutation(config, board, async () => {
      if (
        !viewer(socket, board, config) ||
        !canReportOnBoard(config, board, socket)
      )
        return ack({ ok: false, error: "chat_unavailable" });
      const message = await saveChatMessage(board, config, {
        author: authorHashOf(user),
        clientId,
        name: `${isAdministrator(socket, config) ? "🌸" : ""}${user.name}`,
        text,
        sentAt: Date.now(),
        replyTo,
      });
      await assertBoardActive(board, config);
      if (!viewer(socket, board, config))
        return ack({ ok: false, error: "chat_unavailable" });
      // Broadcast only after durable storage acknowledges the message. A retry of
      // the same nonce returns the same ID; receivers deduplicate it by that ID.
      // The live sender marker never enters stored history or another viewer's event.
      socket.emit(SocketEvents.CHAT_MESSAGE, { ...message, own: true });
      socket.broadcast.to(board).emit(SocketEvents.CHAT_MESSAGE, message);
      ack({ ok: true, message });
    });
  } catch (error) {
    console.error("chat.send_failed", error);
    ack({ ok: false, error: "chat_send_failed" });
  }
}

/** @param {AppSocket} socket @param {string} board @param {ServerConfig} config @param {unknown} payload @param {(result: ChatEditResult) => void} ack */
export async function handleChatEdit(socket, board, config, payload, ack) {
  if (typeof ack !== "function") return;
  try {
    const user = viewer(socket, board, config);
    if (!user || !canReportOnBoard(config, board, socket))
      return ack({ ok: false, error: "chat_unavailable" });
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      return ack({ ok: false, error: "chat_edit_failed" });
    const input = /** @type {{id?: unknown, text?: unknown}} */ (payload);
    const text = normalizeChatText(input.text);
    if (text === null || !validChatCursor(input.id))
      return ack({ ok: false, error: "chat_edit_failed" });
    if (!rateAllowed(config, `edit:${board}:${user.ip}`, 5))
      return ack({ ok: false, error: "chat_rate_limited" });
    const id = /** @type {number} */ (input.id);
    await orderedMutation(config, board, async () => {
      if (
        !viewer(socket, board, config) ||
        !canReportOnBoard(config, board, socket)
      )
        return ack({ ok: false, error: "chat_unavailable" });
      const message = await editChatMessage(
        board,
        config,
        id,
        authorHashOf(user),
        text,
      );
      if (message === null) {
        // A null edit means unknown, deleted, or someone else's message;
        // tell the two cases apart so a forbidden edit is not reported
        // as a failure to find the message.
        if (!(await getChatMessage(board, config, id)))
          return ack({ ok: false, error: "chat_edit_failed" });
        return ack({ ok: false, error: "chat_edit_forbidden" });
      }
      await assertBoardActive(board, config);
      if (!viewer(socket, board, config))
        return ack({ ok: false, error: "chat_unavailable" });
      // An edit is broadcast as an ordinary chat message; receivers upsert
      // it by id (see BoardChat.receive). The sender's copy carries own.
      socket.emit(SocketEvents.CHAT_MESSAGE, { ...message, own: true });
      socket.broadcast.to(board).emit(SocketEvents.CHAT_MESSAGE, message);
      ack({ ok: true, message });
    });
  } catch (error) {
    console.error("chat.edit_failed", error);
    ack({ ok: false, error: "chat_edit_failed" });
  }
}

/** @param {AppSocket} socket @param {string} board @param {ServerConfig} config @param {unknown} payload @param {(result: ChatDeleteResult) => void} ack */
export async function handleChatDelete(socket, board, config, payload, ack) {
  if (typeof ack !== "function") return;
  try {
    const user = viewer(socket, board, config);
    if (!user) return ack({ ok: false, error: "chat_delete_forbidden" });
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      return ack({ ok: false, error: "chat_delete_failed" });
    const id = /** @type {{id?: unknown}} */ (payload).id;
    if (!validChatCursor(id))
      return ack({ ok: false, error: "chat_delete_failed" });
    if (!rateAllowed(config, `delete:${board}:${user.ip}`, 20))
      return ack({ ok: false, error: "chat_rate_limited" });
    // Anyone may delete their own message; deleting someone else's needs
    // an administrator. The store computes deletedBy ("self" vs "admin")
    // and reports a repeated delete with its original deleter.
    const isAdmin = isAdministrator(socket, config);
    await orderedMutation(config, board, async () => {
      if (!viewer(socket, board, config))
        return ack({ ok: false, error: "chat_unavailable" });
      const result = await deleteChatMessage(board, config, id, {
        author: authorHashOf(user),
        isAdmin,
      });
      if (result === null) {
        if (!(await getChatMessage(board, config, id)))
          return ack({ ok: false, error: "chat_delete_failed" });
        return ack({ ok: false, error: "chat_delete_forbidden" });
      }
      await assertBoardActive(board, config);
      if (!viewer(socket, board, config))
        return ack({ ok: false, error: "chat_unavailable" });
      socket.emit(SocketEvents.CHAT_DELETED, {
        id,
        deletedBy: result.deletedBy,
      });
      socket.broadcast
        .to(board)
        .emit(SocketEvents.CHAT_DELETED, { id, deletedBy: result.deletedBy });
      ack({ ok: true, id, deletedBy: result.deletedBy });
    });
  } catch (error) {
    console.error("chat.delete_failed", error);
    ack({ ok: false, error: "chat_delete_failed" });
  }
}
