import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  CHAT_REPLY_SNAPSHOT_LENGTH,
  truncateChatReplyText,
  validChatInput,
  validChatMessage,
} from "../client-data/js/chat_protocol.js";
import {
  chatDatabasePath,
  deleteChatMessage,
  getChatMessage,
  readChatHistory,
  saveChatMessage,
} from "../server/persistence/chat_store.mjs";

const AUTHOR = "a".repeat(64);

/** @param {Record<string, unknown>} [overrides] */
function message(overrides = {}) {
  return {
    id: 1,
    name: "こた",
    text: "hello",
    sentAt: 1700000000000,
    ...overrides,
  };
}

/** @param {Record<string, unknown>} [overrides] */
function input(overrides = {}) {
  return {
    author: AUTHOR,
    clientId: randomUUID(),
    name: "こた",
    text: "hello",
    sentAt: Date.now(),
    ...overrides,
  };
}

test("validChatMessage accepts a missing, null, or positive replyTo and rejects the rest", () => {
  assert.equal(validChatMessage(message()), true);
  assert.equal(validChatMessage(message({ replyTo: null })), true);
  assert.equal(validChatMessage(message({ replyTo: 7 })), true);
  assert.equal(validChatMessage(message({ replyTo: 0 })), false);
  assert.equal(validChatMessage(message({ replyTo: -1 })), false);
  assert.equal(validChatMessage(message({ replyTo: 1.5 })), false);
  assert.equal(validChatMessage(message({ replyTo: "1" })), false);
  assert.equal(validChatMessage(message({ replyTo: Number.NaN })), false);
  assert.equal(
    validChatMessage(
      message({ replyTo: 7, replyName: "Peer", replyText: "quoted" }),
    ),
    true,
  );
  assert.equal(validChatMessage(message({ replyTo: 7, replyName: "" })), false);
  assert.equal(
    validChatMessage(message({ replyTo: 7, replyText: "x".repeat(121) })),
    false,
  );
  assert.equal(
    validChatMessage(message({ replyTo: 7, replyText: "bad\u0000text" })),
    false,
  );
});

test("validChatInput accepts an optional replyTo and rejects invalid ids", () => {
  assert.equal(validChatInput(input()), true);
  assert.equal(validChatInput(input({ replyTo: null })), true);
  assert.equal(validChatInput(input({ replyTo: 3 })), true);
  assert.equal(validChatInput(input({ replyTo: 0 })), false);
  assert.equal(validChatInput(input({ replyTo: -2 })), false);
  assert.equal(validChatInput(input({ replyTo: 2.5 })), false);
  assert.equal(validChatInput(input({ replyTo: "3" })), false);
});

test("truncateChatReplyText caps at 120 code points without splitting emoji", () => {
  assert.equal(truncateChatReplyText("short"), "short");
  assert.equal(
    truncateChatReplyText("x".repeat(CHAT_REPLY_SNAPSHOT_LENGTH + 1)).length,
    CHAT_REPLY_SNAPSHOT_LENGTH,
  );
  const emoji = truncateChatReplyText("🌸".repeat(130));
  assert.equal([...emoji].length, CHAT_REPLY_SNAPSHOT_LENGTH);
  assert.equal(emoji.endsWith("🌸"), true);
});

test("chat replies persist with a send-time snapshot, flatten to the thread root, and survive parent deletion", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "wbo-chat-replies-"));
  const config = /** @type {any} */ ({ HISTORY_DIR: dir });
  try {
    const parent = await saveChatMessage(
      "replies",
      config,
      input({
        text: "p".repeat(200),
      }),
    );
    assert.equal(parent.replyTo, null);
    const replyInput = input({ text: "child", replyTo: parent.id });
    const reply = await saveChatMessage("replies", config, replyInput);
    assert.equal(reply.replyTo, parent.id);
    assert.equal(reply.replyName, "こた");
    assert.equal(reply.replyText, "p".repeat(CHAT_REPLY_SNAPSHOT_LENGTH));
    const nested = await saveChatMessage(
      "replies",
      config,
      input({
        text: "grandchild",
        replyTo: reply.id,
      }),
    );
    // Replies to replies flatten to the thread root, keeping the root snapshot.
    assert.equal(nested.replyTo, parent.id);
    assert.equal(nested.replyText, "p".repeat(CHAT_REPLY_SNAPSHOT_LENGTH));
    assert.equal(
      (await getChatMessage("replies", config, reply.id))?.replyTo,
      parent.id,
    );
    assert.equal(await getChatMessage("replies", config, 9999), null);
    // Retry dedup keeps the original reply, not a second copy.
    const retry = await saveChatMessage("replies", config, {
      ...replyInput,
      text: "changed",
    });
    assert.equal(retry.id, reply.id);
    assert.equal((await readChatHistory("replies", config)).messages.length, 3);
    // An administrator deleting someone else's message soft-deletes it:
    // the row stays as a placeholder instead of vanishing.
    const deleted = await deleteChatMessage("replies", config, parent.id, {
      author: "b".repeat(64),
      isAdmin: true,
    });
    assert.deepEqual(deleted, { deletedBy: "admin" });
    assert.equal(await getChatMessage("replies", config, parent.id), null);
    const afterDelete = await readChatHistory("replies", config);
    assert.deepEqual(
      afterDelete.messages.map((entry) => entry.id),
      [parent.id, reply.id, nested.id],
    );
    const placeholder = afterDelete.messages[0];
    assert.ok(placeholder);
    assert.equal(placeholder.deleted, true);
    assert.equal(placeholder.deletedBy, "admin");
    assert.equal(placeholder.text, "");
    assert.equal(placeholder.name, "こた");
    const surviving = afterDelete.messages[1];
    assert.ok(surviving);
    assert.equal(surviving.replyTo, parent.id);
    assert.equal(surviving.replyText, "p".repeat(CHAT_REPLY_SNAPSHOT_LENGTH));
    await assert.rejects(
      saveChatMessage(
        "replies",
        config,
        input({
          text: "too late",
          replyTo: parent.id,
        }),
      ),
    );
    await assert.rejects(
      saveChatMessage(
        "replies",
        config,
        input({
          text: "unknown parent",
          replyTo: 9999,
        }),
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chat store migrates a pre-reply SQLite file instead of dropping its history", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "wbo-chat-replies-legacy-"));
  const config = /** @type {any} */ ({ HISTORY_DIR: dir });
  try {
    const db = new DatabaseSync(chatDatabasePath("legacy", config));
    db.exec(`CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      author TEXT NOT NULL, client_id TEXT NOT NULL,
      name TEXT NOT NULL, text TEXT NOT NULL, sent_at INTEGER NOT NULL,
      UNIQUE(author, client_id)
    ); CREATE TABLE deleted_messages (
      id INTEGER PRIMARY KEY, author TEXT NOT NULL, client_id TEXT NOT NULL,
      UNIQUE(author, client_id)
    );`);
    db.prepare(
      "INSERT INTO messages (author, client_id, name, text, sent_at) VALUES (?, ?, ?, ?, ?)",
    ).run(AUTHOR, randomUUID(), "Peer", "from before replies", 1700000000000);
    db.close();
    const history = await readChatHistory("legacy", config);
    assert.equal(history.messages.length, 1);
    const legacyMessage = history.messages[0];
    assert.ok(legacyMessage);
    assert.equal(legacyMessage.text, "from before replies");
    assert.equal(legacyMessage.replyTo, null);
    const reply = await saveChatMessage(
      "legacy",
      config,
      input({
        text: "now with replies",
        replyTo: legacyMessage.id,
      }),
    );
    assert.equal(reply.replyTo, legacyMessage.id);
    assert.equal(reply.replyName, "Peer");
    assert.equal(reply.replyText, "from before replies");
    // The migration is idempotent: a second open keeps working.
    assert.equal((await readChatHistory("legacy", config)).messages.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
