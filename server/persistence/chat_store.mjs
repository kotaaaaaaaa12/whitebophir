import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CHAT_PAGE_SIZE,
  truncateChatReplyText,
} from "../../client-data/js/chat_protocol.js";
import { BoundaryError } from "../http/boundary_errors.mjs";
import {
  assertBoardActive,
  isBoardDeleting,
  withActiveLocalBoard,
} from "./board_lifecycle.mjs";
import { storageRequest } from "./cloud_storage.mjs";

/** @import { ServerConfig } from "../../types/server-runtime.d.ts" */
/** @import { ChatInput, ChatMessage, ChatPage } from "../../client-data/js/chat_protocol.js" */

// Reply columns added after the messages table shipped. CREATE TABLE IF NOT
// EXISTS cannot migrate an existing board-*.chat.sqlite, so the missing
// columns are added explicitly in withDatabase (see below). The edit and
// soft-delete columns (edited_at, deleted_at, deleted_by) arrived the same
// way; a soft-deleted message keeps its row with an empty text so history
// can render a placeholder instead of the row vanishing.
const MESSAGE_COLUMNS =
  "id, name, text, sent_at AS sentAt, reply_to AS replyTo, reply_name AS replyName, reply_text AS replyText, edited_at AS editedAt, deleted_at IS NOT NULL AS deleted, deleted_by AS deletedBy";

/** @param {Record<string, unknown>} row @returns {ChatMessage} */
function toChatMessage(row) {
  const message = /** @type {ChatMessage & {author?: string}} */ (
    /** @type {unknown} */ (row)
  );
  delete message.author;
  message.deleted = Boolean(message.deleted);
  return message;
}

/** @param {string} name @param {ServerConfig} config */
export function chatDatabasePath(name, config) {
  return path.join(config.HISTORY_DIR, `board-${name}.chat.sqlite`);
}

/** @template T @param {string} name @param {ServerConfig} config @param {(db: DatabaseSync) => T} operation */
function withDatabase(name, config, operation) {
  // No awaits between the deletion recheck and a local read/write. Each short
  // operation closes its connection, so deletion can remove every SQLite file.
  if (isBoardDeleting(name, config))
    throw new BoundaryError(410, "board_deleted");
  mkdirSync(config.HISTORY_DIR, { recursive: true });
  const db = new DatabaseSync(chatDatabasePath(name, config));
  try {
    db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        author TEXT NOT NULL, client_id TEXT NOT NULL,
        name TEXT NOT NULL, text TEXT NOT NULL, sent_at INTEGER NOT NULL,
        reply_to INTEGER, reply_name TEXT, reply_text TEXT,
        edited_at INTEGER, deleted_at INTEGER, deleted_by TEXT,
        UNIQUE(author, client_id)
      ); CREATE TABLE IF NOT EXISTS deleted_messages (
        id INTEGER PRIMARY KEY, author TEXT NOT NULL, client_id TEXT NOT NULL,
        UNIQUE(author, client_id)
      );`);
    // Migrate boards whose SQLite file predates the reply / edit columns.
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(messages)")
        .all()
        .map((column) => column.name),
    );
    for (const [column, type] of [
      ["reply_to", "INTEGER"],
      ["reply_name", "TEXT"],
      ["reply_text", "TEXT"],
      ["edited_at", "INTEGER"],
      ["deleted_at", "INTEGER"],
      ["deleted_by", "TEXT"],
    ])
      if (!columns.has(column))
        db.exec(`ALTER TABLE messages ADD COLUMN ${column} ${type}`);
    return operation(db);
  } finally {
    db.close();
  }
}

/** @param {ChatMessage[]} rows @returns {ChatPage} */
export function chatPage(rows) {
  const page = rows.slice(0, CHAT_PAGE_SIZE).reverse();
  return {
    messages: page,
    nextBefore: rows.length > CHAT_PAGE_SIZE ? page[0]?.id || null : null,
  };
}

/** @param {string} name @param {ServerConfig} config @param {number} [before] @param {string} [authorHash] @returns {Promise<ChatPage>} */
export async function readChatHistory(
  name,
  config,
  before = Number.MAX_SAFE_INTEGER,
  authorHash,
) {
  if (process.env.WBO_CLOUD_STORAGE_URL) {
    await assertBoardActive(name, config);
    const query =
      authorHash === undefined
        ? ""
        : `&author=${encodeURIComponent(authorHash)}`;
    const page = /** @type {ChatPage} */ (
      await (
        await storageRequest(
          `/chat/${encodeURIComponent(name)}?before=${before}${query}`,
        )
      ).json()
    );
    return { ...page, messages: page.messages.map(toChatMessage) };
  }
  return withActiveLocalBoard(name, config, () =>
    withDatabase(name, config, (db) => {
      const rows = /** @type {Record<string, unknown>[]} */ (
        db
          .prepare(
            `SELECT ${MESSAGE_COLUMNS}${authorHash === undefined ? "" : ", author"} FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?`,
          )
          .all(before, CHAT_PAGE_SIZE + 1)
      );
      const messages = rows.map((row) => {
        // toChatMessage strips the author hash from the row, so capture
        // the own flag before it runs.
        const own =
          authorHash === undefined ? undefined : row.author === authorHash;
        const message = toChatMessage(row);
        if (own !== undefined) message.own = own;
        return message;
      });
      return chatPage(messages);
    }),
  );
}

/**
 * Look up one message by id, or null when it is unknown or was deleted.
 * The cloud read asks for the page ending at the id, so the message — when
 * it exists — is the first row of that page.
 * @param {string} name @param {ServerConfig} config @param {number} id @returns {Promise<ChatMessage | null>}
 */
export async function getChatMessage(name, config, id) {
  if (process.env.WBO_CLOUD_STORAGE_URL) {
    await assertBoardActive(name, config);
    const page = /** @type {ChatPage} */ (
      await (
        await storageRequest(
          `/chat/${encodeURIComponent(name)}?before=${id + 1}`,
        )
      ).json()
    );
    return (
      page.messages
        .map(toChatMessage)
        .find((message) => message.id === id && !message.deleted) ?? null
    );
  }
  return withActiveLocalBoard(name, config, () =>
    withDatabase(name, config, (db) => {
      const row = /** @type {Record<string, unknown> | undefined} */ (
        db
          .prepare(
            `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ? AND deleted_at IS NULL`,
          )
          .get(id)
      );
      return row === undefined ? null : toChatMessage(row);
    }),
  );
}

/**
 * Resolve a reply to its thread root and snapshot the root's name/text.
 * Replies are single-level: replying to a reply attaches to the same root.
 * @param {(id: number) => {id: number, name: string, text: string, replyTo?: number | null} | undefined} find
 * @param {number} replyTo
 * @returns {{replyTo: number, replyName: string, replyText: string} | null}
 */
function resolveReply(find, replyTo) {
  const parent = find(replyTo);
  if (!parent) return null;
  const root = parent.replyTo ? find(parent.replyTo) : parent;
  if (!root) return null;
  return {
    replyTo: root.id,
    replyName: root.name,
    replyText: truncateChatReplyText(root.text),
  };
}

/** @param {string} name @param {ServerConfig} config @param {ChatInput} input @returns {Promise<ChatMessage>} */
export async function saveChatMessage(name, config, input) {
  if (process.env.WBO_CLOUD_STORAGE_URL) {
    await assertBoardActive(name, config);
    return (
      await storageRequest(`/chat/${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      })
    ).json();
  }
  return withActiveLocalBoard(name, config, () =>
    withDatabase(name, config, (db) => {
      if (
        db
          .prepare(
            "SELECT id FROM deleted_messages WHERE author = ? AND client_id = ?",
          )
          .get(input.author, input.clientId)
      )
        throw new BoundaryError(409, "chat_message_deleted");
      // Resolve the reply here, not from client-supplied snapshot fields:
      // the snapshot is taken from the stored parent at send time. A
      // soft-deleted parent cannot be replied to.
      let reply = null;
      if (input.replyTo !== undefined && input.replyTo !== null) {
        reply = resolveReply(
          (id) =>
            /** @type {{id: number, name: string, text: string, replyTo?: number | null} | undefined} */ (
              db
                .prepare(
                  "SELECT id, name, text, reply_to AS replyTo FROM messages WHERE id = ? AND deleted_at IS NULL",
                )
                .get(id)
            ),
          input.replyTo,
        );
        if (!reply) throw new BoundaryError(400, "chat_invalid");
      }
      db.prepare(
        "INSERT OR IGNORE INTO messages (author, client_id, name, text, sent_at, reply_to, reply_name, reply_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        input.author,
        input.clientId,
        input.name,
        input.text,
        input.sentAt,
        reply?.replyTo ?? null,
        reply?.replyName ?? null,
        reply?.replyText ?? null,
      );
      return toChatMessage(
        /** @type {Record<string, unknown>} */ (
          db
            .prepare(
              `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE author = ? AND client_id = ?`,
            )
            .get(input.author, input.clientId)
        ),
      );
    }),
  );
}

/**
 * Edit a message's text. Only the author may edit, and only while the
 * message is not deleted; administrators cannot edit other users' messages.
 * The original sentAt, reply target and quote snapshot are untouched, so
 * replies keep the frozen quote. Returns the updated message, or null when
 * the message is unknown, deleted, or written by someone else.
 * @param {string} name @param {ServerConfig} config @param {number} id @param {string} authorHash @param {string} text @returns {Promise<ChatMessage | null>}
 */
export async function editChatMessage(name, config, id, authorHash, text) {
  if (process.env.WBO_CLOUD_STORAGE_URL) {
    await assertBoardActive(name, config);
    const response = await storageRequest(`/chat/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, text, author: authorHash }),
    });
    const message = /** @type {ChatMessage | null} */ (await response.json());
    return message === null ? null : toChatMessage(message);
  }
  return withActiveLocalBoard(name, config, () =>
    withDatabase(name, config, (db) => {
      const editedAt = Date.now();
      const changed = db
        .prepare(
          "UPDATE messages SET text = ?, edited_at = ? WHERE id = ? AND author = ? AND deleted_at IS NULL",
        )
        .run(text, editedAt, id, authorHash);
      if (Number(changed.changes) !== 1) return null;
      return toChatMessage(
        /** @type {Record<string, unknown>} */ (
          db
            .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`)
            .get(id)
        ),
      );
    }),
  );
}

/**
 * Soft-delete a message: the row stays so history renders a placeholder
 * ("This message was deleted." / "Deleted by an administrator.") instead
 * of the row vanishing. deletedBy is "self" when the author deletes their
 * own message and "admin" when an administrator deletes someone else's.
 * Returns the deleter, or null when the message is unknown or the caller
 * may not delete it. Repeating a delete reports the original deleter
 * instead of failing. The deleted_messages tombstone is kept so a delayed
 * retry of the same send nonce still cannot resurrect the message.
 * @param {string} name @param {ServerConfig} config @param {number} id @param {{author: string, isAdmin: boolean}} options @returns {Promise<{deletedBy: "self" | "admin"} | null>}
 */
export async function deleteChatMessage(name, config, id, options) {
  if (process.env.WBO_CLOUD_STORAGE_URL) {
    await assertBoardActive(name, config);
    const query = new URLSearchParams({
      id: String(id),
      author: options.author,
      admin: options.isAdmin ? "1" : "0",
    });
    const response = await storageRequest(
      `/chat/${encodeURIComponent(name)}?${query}`,
      { method: "DELETE" },
    );
    return /** @type {{deletedBy: "self" | "admin"} | null} */ (
      await response.json()
    );
  }
  return withActiveLocalBoard(name, config, () =>
    withDatabase(name, config, (db) => {
      const row =
        /** @type {{author: string, deleted_at: number | null, deleted_by: string | null} | undefined} */ (
          db
            .prepare(
              "SELECT author, deleted_at, deleted_by FROM messages WHERE id = ?",
            )
            .get(id)
        );
      if (row === undefined) {
        // A message hard-deleted before soft delete shipped leaves only
        // its tombstone; those deletes were administrator-only.
        if (db.prepare("SELECT id FROM deleted_messages WHERE id = ?").get(id))
          return { deletedBy: /** @type {"self" | "admin"} */ ("admin") };
        return null;
      }
      if (row.deleted_at !== null)
        return { deletedBy: /** @type {"self" | "admin"} */ (row.deleted_by) };
      if (!options.isAdmin && row.author !== options.author) return null;
      const deletedBy = row.author === options.author ? "self" : "admin";
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          "INSERT OR IGNORE INTO deleted_messages (id, author, client_id) SELECT id, author, client_id FROM messages WHERE id = ?",
        ).run(id);
        db.prepare(
          "UPDATE messages SET text = '', deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL",
        ).run(Date.now(), deletedBy, id);
        db.exec("COMMIT");
        return { deletedBy };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }),
  );
}
