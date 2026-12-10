import { DurableObject } from "cloudflare:workers";
import { CATALOG_PAGE_SIZE } from "../client-data/js/board_catalog_constants.js";
import { decodeAndValidateBoardName } from "../client-data/js/board_name.js";
import {
  CHAT_PAGE_SIZE,
  type ChatMessage,
  normalizeChatText,
  truncateChatReplyText,
  validChatCursor,
  validChatInput,
} from "../client-data/js/chat_protocol.js";

// Rows read back from the DO SQL store: `deleted_at IS NOT NULL` comes
// back as 0/1, not a boolean, so selects type it numeric and each handler
// coerces it to the boolean the ChatMessage wire shape requires.
type ChatMessageRow = Omit<ChatMessage, "deleted" | "own"> & {
  deleted: number;
};

interface Entry {
  seq: number;
  acceptedAtMs: number;
  mutation: Record<string, unknown>;
}

function validEntry(value: unknown): value is Entry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<Entry>;
  return (
    Number.isSafeInteger(entry.seq) &&
    Number(entry.seq) > 0 &&
    Number.isFinite(entry.acceptedAtMs) &&
    !!entry.mutation &&
    typeof entry.mutation === "object" &&
    !Array.isArray(entry.mutation)
  );
}

async function boundedJson(
  request: Request,
  maxBytes = 8 * 1024 * 1024,
): Promise<unknown> {
  if (!request.body) throw new Error("Missing body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Journal request is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export class WhiteboardStorage extends DurableObject<Env> {
  private snapshotQueue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS boards (
      name TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0,
      checkpoint INTEGER NOT NULL DEFAULT 0,
      previous_checkpoint INTEGER NOT NULL DEFAULT 0
    ); CREATE TABLE IF NOT EXISTS mutations (
      board TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL,
      PRIMARY KEY (board, seq)
    ); CREATE TABLE IF NOT EXISTS lifecycle (
      name TEXT PRIMARY KEY, owner TEXT, deleted INTEGER NOT NULL DEFAULT 0
    ); CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, board TEXT NOT NULL,
      author TEXT NOT NULL, client_id TEXT NOT NULL,
      name TEXT NOT NULL, text TEXT NOT NULL, sentAt INTEGER NOT NULL,
      reply_to INTEGER, reply_name TEXT, reply_text TEXT,
      edited_at INTEGER, deleted_at INTEGER, deleted_by TEXT,
      UNIQUE(board, author, client_id)
    ); CREATE INDEX IF NOT EXISTS chat_board_id ON chat_messages(board, id
    ); CREATE TABLE IF NOT EXISTS chat_deleted (
      board TEXT NOT NULL, id INTEGER NOT NULL, author TEXT NOT NULL, client_id TEXT NOT NULL,
      PRIMARY KEY(board, id), UNIQUE(board, author, client_id)
    ); CREATE TABLE IF NOT EXISTS recovery_archives (
      board TEXT NOT NULL, checkpoint INTEGER NOT NULL, through_seq INTEGER NOT NULL,
      skipped TEXT NOT NULL, archived_at INTEGER NOT NULL,
      PRIMARY KEY(board, checkpoint, through_seq)
    ); CREATE TABLE IF NOT EXISTS recovery_mutations (
      board TEXT NOT NULL, checkpoint INTEGER NOT NULL, through_seq INTEGER NOT NULL,
      seq INTEGER NOT NULL, entry TEXT NOT NULL,
      PRIMARY KEY(board, checkpoint, through_seq, seq)
    );`);
    // Migrate Durable Object databases created before the reply / edit
    // columns shipped; CREATE TABLE IF NOT EXISTS alone cannot add them.
    const chatColumns = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(chat_messages)")
        .toArray()
        .map((column) => column.name),
    );
    for (const [column, type] of [
      ["reply_to", "INTEGER"],
      ["reply_name", "TEXT"],
      ["reply_text", "TEXT"],
      ["edited_at", "INTEGER"],
      ["deleted_at", "INTEGER"],
      ["deleted_by", "TEXT"],
    ] as const)
      if (!chatColumns.has(column))
        this.ctx.storage.sql.exec(
          `ALTER TABLE chat_messages ADD COLUMN ${column} ${type}`,
        );
  }

  // Only the Container's outbound handler calls this object. The public Worker
  // never routes user requests here, so there is no public storage endpoint.
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/catalog" && request.method === "GET") {
      const after = url.searchParams.get("after") || "";
      const query = (url.searchParams.get("q") || "").trim().toLowerCase();
      if (
        (after && !decodeAndValidateBoardName(encodeURIComponent(after))) ||
        query.length > 100
      )
        return new Response("Invalid catalog query", { status: 400 });
      const rows = this.ctx.storage.sql
        .exec<{ name: string }>(
          `SELECT catalog.name FROM (
          SELECT name FROM boards UNION SELECT name FROM lifecycle
          UNION SELECT board AS name FROM chat_messages
        ) AS catalog LEFT JOIN lifecycle ON lifecycle.name = catalog.name
        WHERE COALESCE(lifecycle.deleted, 0) = 0 AND catalog.name > ?
          AND instr(catalog.name, ?) > 0
        ORDER BY catalog.name LIMIT ?`,
          after,
          query,
          CATALOG_PAGE_SIZE + 1,
        )
        .toArray();
      return Response.json({
        names: rows.slice(0, CATALOG_PAGE_SIZE).map((row) => row.name),
        nextCursor:
          rows.length > CATALOG_PAGE_SIZE
            ? (rows[CATALOG_PAGE_SIZE - 1]?.name ?? null)
            : null,
      });
    }
    if (url.pathname === "/boards" && request.method === "GET") {
      const rows = this.ctx.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM boards WHERE name > ? ORDER BY name LIMIT 100",
          url.searchParams.get("after") || "",
        )
        .toArray();
      return Response.json(rows.map((row) => row.name));
    }
    const match =
      /^\/(snapshot|restore|journal|lifecycle|chat|recovery)\/([^/]+)$/.exec(
        url.pathname,
      );
    const name = match ? decodeAndValidateBoardName(match[2]) : null;
    if (!match || !name)
      return new Response("Invalid storage path", { status: 400 });
    const prefix = `boards/${encodeURIComponent(name)}/`;
    if (match[1] === "lifecycle") {
      if (request.method === "GET") return Response.json(this.lifecycle(name));
      if (request.method === "POST") {
        let input: { owner?: unknown; mayClaim?: unknown };
        try {
          input = (await boundedJson(request)) as typeof input;
        } catch {
          return new Response("Invalid owner", { status: 400 });
        }
        if (
          !input ||
          typeof input.owner !== "string" ||
          !/^[0-9a-f]{64}$/.test(input.owner)
        )
          return new Response("Invalid owner", { status: 400 });
        this.ctx.storage.transactionSync(() => {
          const exists =
            this.ctx.storage.sql
              .exec("SELECT name FROM boards WHERE name = ?", name)
              .toArray().length > 0;
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO lifecycle (name, owner) VALUES (?, ?)",
            name,
            input.mayClaim === true && !exists ? (input.owner as string) : null,
          );
        });
        return Response.json(this.lifecycle(name));
      }
      if (request.method === "DELETE") {
        // Serialize deletion behind any in-flight snapshot uploads. Tombstones
        // reject delayed writes and retain no drawing content.
        const deletion = this.snapshotQueue.then(async () => {
          this.ctx.storage.transactionSync(() => {
            this.ctx.storage.sql.exec(
              "INSERT INTO lifecycle (name, deleted) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET deleted = 1",
              name,
            );
            this.ctx.storage.sql.exec(
              "DELETE FROM mutations WHERE board = ?",
              name,
            );
            this.ctx.storage.sql.exec(
              "DELETE FROM boards WHERE name = ?",
              name,
            );
            this.ctx.storage.sql.exec(
              "DELETE FROM chat_messages WHERE board = ?",
              name,
            );
            this.ctx.storage.sql.exec(
              "DELETE FROM chat_deleted WHERE board = ?",
              name,
            );
            this.ctx.storage.sql.exec(
              "DELETE FROM recovery_mutations WHERE board = ?",
              name,
            );
            this.ctx.storage.sql.exec(
              "DELETE FROM recovery_archives WHERE board = ?",
              name,
            );
          });
          for (;;) {
            const objects = await this.env.BOARDS.list({ prefix, limit: 100 });
            if (objects.objects.length === 0) break;
            await this.env.BOARDS.delete(
              objects.objects.map((object) => object.key),
            );
          }
          return new Response(null, { status: 204 });
        });
        this.snapshotQueue = deletion.catch(() => undefined);
        return deletion;
      }
      return new Response("Method not allowed", { status: 405 });
    }
    if (this.lifecycle(name)?.deleted)
      return new Response("Board deleted", { status: 410 });
    if (match[1] === "chat") {
      if (request.method === "GET") {
        const before = Number(
          url.searchParams.get("before") || Number.MAX_SAFE_INTEGER,
        );
        if (!validChatCursor(before))
          return new Response("Invalid chat cursor", { status: 400 });
        // The server passes its viewer's author hash (never shown to a
        // client) so each row can carry an `own` flag; the hash itself is
        // stripped before the response leaves this internal endpoint.
        const authorHash = url.searchParams.get("author") || undefined;
        const rows = this.ctx.storage.sql
          .exec<ChatMessageRow & { author?: string }>(
            `SELECT id, name, text, sentAt, reply_to AS replyTo, reply_name AS replyName, reply_text AS replyText, edited_at AS editedAt, deleted_at IS NOT NULL AS deleted, deleted_by AS deletedBy${authorHash === undefined ? "" : ", author"} FROM chat_messages WHERE board = ? AND id < ? ORDER BY id DESC LIMIT ?`,
            name,
            before,
            CHAT_PAGE_SIZE + 1,
          )
          .toArray();
        const messages = rows
          .slice(0, CHAT_PAGE_SIZE)
          .reverse()
          .map((row) => {
            const { author, ...message } = row;
            return {
              ...message,
              deleted: Boolean(message.deleted),
              ...(authorHash === undefined
                ? {}
                : { own: author === authorHash }),
            };
          });
        return Response.json({
          messages,
          nextBefore:
            rows.length > CHAT_PAGE_SIZE ? (messages[0]?.id ?? null) : null,
        });
      }
      if (request.method === "POST") {
        let input: unknown;
        try {
          input = await boundedJson(request, 16_384);
        } catch {
          return new Response("Invalid chat body", { status: 400 });
        }
        if (!validChatInput(input))
          return new Response("Invalid chat message", { status: 400 });
        // Body parsing may yield to a deletion. Recheck the fence before writes.
        if (this.lifecycle(name)?.deleted)
          return new Response("Board deleted", { status: 410 });
        if (
          this.ctx.storage.sql
            .exec(
              "SELECT id FROM chat_deleted WHERE board = ? AND author = ? AND client_id = ?",
              name,
              input.author,
              input.clientId,
            )
            .toArray().length
        )
          return new Response("Chat message deleted", { status: 409 });
        // Resolve the reply here, not from client-supplied snapshot fields:
        // the snapshot is taken from the stored parent at send time. Replies
        // are single-level: replying to a reply attaches to the same root.
        let reply: {
          replyTo: number;
          replyName: string;
          replyText: string;
        } | null = null;
        if (input.replyTo !== undefined && input.replyTo !== null) {
          const findParent = (id: number) =>
            this.ctx.storage.sql
              .exec<{
                id: number;
                name: string;
                text: string;
                replyTo: number | null;
              }>(
                "SELECT id, name, text, reply_to AS replyTo FROM chat_messages WHERE board = ? AND id = ? AND deleted_at IS NULL",
                name,
                id,
              )
              .toArray()[0];
          const parent = findParent(input.replyTo);
          const root = parent?.replyTo ? findParent(parent.replyTo) : parent;
          if (!root)
            return new Response("Invalid chat parent", { status: 400 });
          reply = {
            replyTo: root.id,
            replyName: root.name,
            replyText: truncateChatReplyText(root.text),
          };
        }
        const message = this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO chat_messages (board, author, client_id, name, text, sentAt, reply_to, reply_name, reply_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            name,
            input.author,
            input.clientId,
            input.name,
            input.text,
            input.sentAt,
            reply?.replyTo ?? null,
            reply?.replyName ?? null,
            reply?.replyText ?? null,
          );
          return this.ctx.storage.sql
            .exec<ChatMessageRow>(
              "SELECT id, name, text, sentAt, reply_to AS replyTo, reply_name AS replyName, reply_text AS replyText, edited_at AS editedAt, deleted_at IS NOT NULL AS deleted, deleted_by AS deletedBy FROM chat_messages WHERE board = ? AND author = ? AND client_id = ?",
              name,
              input.author,
              input.clientId,
            )
            .toArray()[0];
        });
        return Response.json(
          message && { ...message, deleted: Boolean(message.deleted) },
        );
      }
      if (request.method === "PUT") {
        // Edit a message's text. Only the author may edit, and only while
        // the message is not deleted. Returns the updated message, or null
        // when the message is unknown, deleted, or written by someone else.
        let input: unknown;
        try {
          input = await boundedJson(request, 16_384);
        } catch {
          return new Response("Invalid chat body", { status: 400 });
        }
        const edit = input as {
          id?: unknown;
          text?: unknown;
          author?: unknown;
        };
        if (
          !validChatCursor(edit.id) ||
          typeof edit.text !== "string" ||
          typeof edit.author !== "string" ||
          !/^[0-9a-f]{64}$/.test(edit.author)
        )
          return new Response("Invalid chat body", { status: 400 });
        const text = normalizeChatText(edit.text);
        if (text === null)
          return new Response("Invalid chat body", { status: 400 });
        if (this.lifecycle(name)?.deleted)
          return new Response("Board deleted", { status: 410 });
        const updated = this.ctx.storage.transactionSync(() => {
          // Check authorship and deleted state first: the UPDATE below
          // only touches the author's own live rows, but the SELECT
          // after it must not leak another author's message back.
          const existing = this.ctx.storage.sql
            .exec<{ author: string; deleted_at: number | null }>(
              "SELECT author, deleted_at FROM chat_messages WHERE board = ? AND id = ?",
              name,
              edit.id,
            )
            .toArray()[0];
          if (!existing || existing.deleted_at !== null) return null;
          if (existing.author !== edit.author) return null;
          this.ctx.storage.sql.exec(
            "UPDATE chat_messages SET text = ?, edited_at = ? WHERE board = ? AND id = ? AND author = ? AND deleted_at IS NULL",
            text,
            Date.now(),
            name,
            edit.id,
            edit.author,
          );
          const row = this.ctx.storage.sql
            .exec<ChatMessageRow>(
              "SELECT id, name, text, sentAt, reply_to AS replyTo, reply_name AS replyName, reply_text AS replyText, edited_at AS editedAt, deleted_at IS NOT NULL AS deleted, deleted_by AS deletedBy FROM chat_messages WHERE board = ? AND id = ?",
              name,
              edit.id,
            )
            .toArray()[0];
          if (!row) return null;
          return { ...row, deleted: Boolean(row.deleted) };
        });
        return Response.json(updated);
      }
      if (request.method === "DELETE") {
        const id = Number(url.searchParams.get("id"));
        const author = url.searchParams.get("author") || "";
        const isAdmin = url.searchParams.get("admin") === "1";
        if (!validChatCursor(id) || !/^[0-9a-f]{64}$/.test(author))
          return new Response("Invalid chat ID", { status: 400 });
        // Soft-delete: the row stays with an empty text so history renders
        // a placeholder. deletedBy is "self" when the author deletes their
        // own message, "admin" when an administrator deletes someone
        // else's. Repeating a delete reports the original deleter.
        const result = this.ctx.storage.transactionSync(() => {
          const row = this.ctx.storage.sql
            .exec<{
              author: string;
              deleted_at: number | null;
              deleted_by: string | null;
            }>(
              "SELECT author, deleted_at, deleted_by FROM chat_messages WHERE board = ? AND id = ?",
              name,
              id,
            )
            .toArray()[0];
          if (!row) {
            if (
              this.ctx.storage.sql
                .exec(
                  "SELECT id FROM chat_deleted WHERE board = ? AND id = ?",
                  name,
                  id,
                )
                .toArray().length
            )
              return { deletedBy: "admin" as const };
            return null;
          }
          if (row.deleted_at !== null)
            return { deletedBy: row.deleted_by as "self" | "admin" };
          if (!isAdmin && row.author !== author) return null;
          const deletedBy = row.author === author ? "self" : "admin";
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO chat_deleted (board, id, author, client_id) SELECT board, id, author, client_id FROM chat_messages WHERE board = ? AND id = ?",
            name,
            id,
          );
          this.ctx.storage.sql.exec(
            "UPDATE chat_messages SET text = '', deleted_at = ?, deleted_by = ? WHERE board = ? AND id = ? AND deleted_at IS NULL",
            Date.now(),
            deletedBy,
            name,
            id,
          );
          return { deletedBy };
        });
        return Response.json(result);
      }
      return new Response("Method not allowed", { status: 405 });
    }
    if (match[1] === "recovery") {
      if (request.method === "GET") {
        if (!url.searchParams.has("checkpoint")) {
          return Response.json(
            this.ctx.storage.sql
              .exec(
                "SELECT checkpoint, through_seq, skipped, archived_at FROM recovery_archives WHERE board = ? ORDER BY archived_at",
                name,
              )
              .toArray(),
          );
        }
        const checkpoint = Number(url.searchParams.get("checkpoint"));
        const through = Number(url.searchParams.get("through"));
        const after = Number(url.searchParams.get("after") || 0);
        if (
          ![checkpoint, through, after].every(
            (value) => Number.isSafeInteger(value) && value >= 0,
          )
        )
          return new Response("Invalid recovery cursor", { status: 400 });
        const rows = this.ctx.storage.sql
          .exec<{ entry: string }>(
            "SELECT entry FROM recovery_mutations WHERE board = ? AND checkpoint = ? AND through_seq = ? AND seq > ? ORDER BY seq LIMIT 8",
            name,
            checkpoint,
            through,
            after,
          )
          .toArray();
        return new Response(`[${rows.map((row) => row.entry).join(",")}]`, {
          headers: { "content-type": "application/json" },
        });
      }
      if (request.method !== "POST")
        return new Response("Method not allowed", { status: 405 });
      let input: { checkpoint: number; through: number; skipped: number[] };
      try {
        input = (await boundedJson(request)) as typeof input;
      } catch {
        return new Response("Invalid recovery body", { status: 400 });
      }
      if (
        !input ||
        !Number.isSafeInteger(input.checkpoint) ||
        input.checkpoint < 0 ||
        !Number.isSafeInteger(input.through) ||
        input.through <= input.checkpoint ||
        !Array.isArray(input.skipped) ||
        input.skipped.length === 0 ||
        !input.skipped.every(
          (seq) =>
            Number.isSafeInteger(seq) &&
            seq > input.checkpoint &&
            seq <= input.through,
        )
      )
        return new Response("Invalid recovery range", { status: 400 });
      // No await between checking the durable cursor and copying the raw log.
      if (this.lifecycle(name)?.deleted)
        return new Response("Board deleted", { status: 410 });
      const row = this.board(name);
      if (row.checkpoint !== input.checkpoint || row.seq !== input.through)
        return new Response("Recovery cursor changed", { status: 409 });
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO recovery_archives VALUES (?, ?, ?, ?, ?)",
          name,
          input.checkpoint,
          input.through,
          JSON.stringify(input.skipped),
          Date.now(),
        );
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO recovery_mutations SELECT board, ?, ?, seq, entry FROM mutations WHERE board = ? AND seq > ? AND seq <= ?",
          input.checkpoint,
          input.through,
          name,
          input.checkpoint,
          input.through,
        );
      });
      return new Response(null, { status: 204 });
    }
    if (match[1] === "restore" && request.method === "GET") {
      const row = this.board(name);
      const object = await this.env.BOARDS.get(
        `${prefix}${row.checkpoint}.svg`,
      );
      if (!object && row.checkpoint > 0) {
        return new Response("Snapshot is missing", { status: 503 });
      }
      if (object && Number(object.customMetadata?.seq) !== row.checkpoint) {
        return new Response("Snapshot checkpoint mismatch", { status: 503 });
      }
      return new Response(object?.body ?? null, {
        status: object ? 200 : 204,
        headers: { "x-snapshot-seq": String(row.checkpoint) },
      });
    }
    if (match[1] === "journal" && request.method === "GET") {
      const after = Number(url.searchParams.get("after") || 0);
      if (!Number.isSafeInteger(after) || after < 0)
        return new Response("Invalid sequence", { status: 400 });
      const rows = this.ctx.storage.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM mutations WHERE board = ? AND seq > ? ORDER BY seq LIMIT 8",
          name,
          after,
        )
        .toArray();
      return new Response(`[${rows.map((row) => row.entry).join(",")}]`, {
        headers: { "content-type": "application/json" },
      });
    }
    if (match[1] === "journal" && request.method === "POST") {
      let entries: unknown;
      try {
        entries = await boundedJson(request);
      } catch {
        return new Response("Invalid journal body", { status: 400 });
      }
      if (
        !Array.isArray(entries) ||
        entries.length === 0 ||
        !entries.every(validEntry)
      ) {
        return new Response("Invalid journal entries", { status: 400 });
      }
      try {
        if (this.lifecycle(name)?.deleted)
          return new Response("Board deleted", { status: 410 });
        this.ctx.storage.transactionSync(() => {
          let row = this.board(name);
          for (const entry of entries) {
            if (entry.seq <= row.checkpoint) continue;
            const json = JSON.stringify(entry);
            if (new TextEncoder().encode(json).byteLength > 1_900_000)
              throw new Error("Entry is too large");
            if (entry.seq <= row.seq) {
              const previous = this.ctx.storage.sql
                .exec<{ entry: string }>(
                  "SELECT entry FROM mutations WHERE board = ? AND seq = ?",
                  name,
                  entry.seq,
                )
                .toArray()[0];
              if (previous?.entry !== json)
                throw new Error("Conflicting mutation");
              continue;
            }
            if (entry.seq !== row.seq + 1)
              throw new Error("Mutation sequence gap");
            this.ctx.storage.sql.exec(
              "INSERT INTO mutations VALUES (?, ?, ?)",
              name,
              entry.seq,
              json,
            );
            this.ctx.storage.sql.exec(
              "UPDATE boards SET seq = ? WHERE name = ?",
              entry.seq,
              name,
            );
            row = { ...row, seq: entry.seq };
          }
        });
      } catch (error) {
        console.error("journal.rejected", String(error));
        return new Response("Journal conflict", { status: 409 });
      }
      return new Response(null, { status: 204 });
    }
    if (match[1] === "snapshot" && request.method === "PUT") {
      const save = this.snapshotQueue.then(async () => {
        if (this.lifecycle(name)?.deleted)
          return new Response("Board deleted", { status: 410 });
        const seq = Number(url.searchParams.get("seq"));
        const length = Number(request.headers.get("content-length"));
        const row = this.board(name);
        if (
          !Number.isSafeInteger(seq) ||
          seq < row.checkpoint ||
          !request.body ||
          !Number.isSafeInteger(length) ||
          length < 1 ||
          length > 64 * 1024 * 1024
        ) {
          return new Response("Invalid snapshot", { status: 409 });
        }
        const { readable, writable } = new FixedLengthStream(length);
        await Promise.all([
          request.body.pipeTo(writable),
          this.env.BOARDS.put(`${prefix}${seq}.svg`, readable, {
            httpMetadata: { contentType: "image/svg+xml" },
            customMetadata: { seq: String(seq) },
          }),
        ]);
        // Immutable objects make an interrupted upload/pointer update harmless.
        // R2 succeeds before log compaction. A failed upload retains the journal.
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            "UPDATE boards SET previous_checkpoint = checkpoint, checkpoint = ?, seq = MAX(seq, ?) WHERE name = ?",
            seq,
            seq,
            name,
          );
          this.ctx.storage.sql.exec(
            "DELETE FROM mutations WHERE board = ? AND seq <= ?",
            name,
            seq,
          );
        });
        if (
          row.previous_checkpoint > 0 &&
          row.previous_checkpoint !== row.checkpoint &&
          row.previous_checkpoint !== seq &&
          !this.ctx.storage.sql
            .exec(
              "SELECT checkpoint FROM recovery_archives WHERE board = ? AND checkpoint = ? LIMIT 1",
              name,
              row.previous_checkpoint,
            )
            .toArray().length
        ) {
          this.ctx.waitUntil(
            this.env.BOARDS.delete(
              `${prefix}${row.previous_checkpoint}.svg`,
            ).catch((error: unknown) => {
              console.error("snapshot.cleanup_failed", String(error));
            }),
          );
        }
        return new Response(null, { status: 204 });
      });
      this.snapshotQueue = save.catch(() => undefined);
      return save;
    }
    return new Response("Method not allowed", { status: 405 });
  }

  private lifecycle(
    name: string,
  ): { owner: string | null; deleted: number } | null {
    return (
      this.ctx.storage.sql
        .exec<{ owner: string | null; deleted: number }>(
          "SELECT owner, deleted FROM lifecycle WHERE name = ?",
          name,
        )
        .toArray()[0] ?? null
    );
  }

  private board(name: string): {
    seq: number;
    checkpoint: number;
    previous_checkpoint: number;
  } {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO boards (name) VALUES (?)",
      name,
    );
    return this.ctx.storage.sql
      .exec<{ seq: number; checkpoint: number; previous_checkpoint: number }>(
        "SELECT seq, checkpoint, previous_checkpoint FROM boards WHERE name = ?",
        name,
      )
      .toArray()[0];
  }
}
