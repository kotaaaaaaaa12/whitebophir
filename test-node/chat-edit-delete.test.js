import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { validChatMessage } from "../client-data/js/chat_protocol.js";
import {
  chatDatabasePath,
  deleteChatMessage,
  editChatMessage,
  getChatMessage,
  readChatHistory,
  saveChatMessage,
} from "../server/persistence/chat_store.mjs";

const AUTHOR = "a".repeat(64);
const OTHER_AUTHOR = "b".repeat(64);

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

test("validChatMessage accepts editedAt, deleted placeholders and own flags", () => {
  assert.equal(validChatMessage(message()), true);
  assert.equal(validChatMessage(message({ editedAt: 1700000001000 })), true);
  assert.equal(validChatMessage(message({ editedAt: 0 })), false);
  assert.equal(validChatMessage(message({ editedAt: "now" })), false);
  assert.equal(
    validChatMessage(message({ deleted: true, deletedBy: "self", text: "" })),
    true,
  );
  assert.equal(
    validChatMessage(message({ deleted: true, deletedBy: "admin", text: "" })),
    true,
  );
  // A deleted message must carry an empty text; a live one must not.
  assert.equal(
    validChatMessage(
      message({ deleted: true, deletedBy: "self", text: "still here" }),
    ),
    false,
  );
  assert.equal(
    validChatMessage(message({ deleted: true, deletedBy: "nobody", text: "" })),
    false,
  );
  assert.equal(validChatMessage(message({ deleted: "yes" })), false);
  assert.equal(validChatMessage(message({ own: true })), true);
  assert.equal(validChatMessage(message({ own: "yes" })), false);
});

test("editing keeps sentAt and the reply snapshot, and only the author may edit", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "wbo-chat-edit-"));
  const config = /** @type {any} */ ({ HISTORY_DIR: dir });
  try {
    const parent = await saveChatMessage(
      "edit",
      config,
      input({ text: "p".repeat(200) }),
    );
    const reply = await saveChatMessage(
      "edit",
      config,
      input({ text: "original", replyTo: parent.id }),
    );
    assert.equal(reply.replyTo, parent.id);
    assert.equal(reply.replyText, "p".repeat(120));
    // Someone else's edit is rejected, and an unknown id too.
    assert.equal(
      await editChatMessage("edit", config, reply.id, OTHER_AUTHOR, "nope"),
      null,
    );
    assert.equal(
      await editChatMessage("edit", config, 9999, AUTHOR, "nope"),
      null,
    );
    const edited = await editChatMessage(
      "edit",
      config,
      reply.id,
      AUTHOR,
      "edited text",
    );
    assert.ok(edited);
    assert.equal(edited.text, "edited text");
    assert.equal(edited.sentAt, reply.sentAt);
    assert.ok(edited.editedAt && edited.editedAt >= reply.sentAt);
    // The reply target and the frozen quote snapshot are untouched.
    assert.equal(edited.replyTo, parent.id);
    assert.equal(edited.replyName, "こた");
    assert.equal(edited.replyText, "p".repeat(120));
    const history = await readChatHistory("edit", config);
    const editedRow = history.messages[1];
    assert.ok(editedRow);
    assert.equal(editedRow.text, "edited text");
    assert.ok(editedRow.editedAt);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deleting is soft: own delete and admin delete leave different placeholders", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "wbo-chat-delete-"));
  const config = /** @type {any} */ ({ HISTORY_DIR: dir });
  try {
    const ownClientId = randomUUID();
    const own = await saveChatMessage(
      "del",
      config,
      input({ text: "mine", clientId: ownClientId }),
    );
    const peer = await saveChatMessage(
      "del",
      config,
      input({ author: OTHER_AUTHOR, text: "theirs" }),
    );
    // A non-admin cannot delete someone else's message.
    assert.equal(
      await deleteChatMessage("del", config, peer.id, {
        author: AUTHOR,
        isAdmin: false,
      }),
      null,
    );
    assert.equal(
      (await getChatMessage("del", config, peer.id))?.text,
      "theirs",
    );
    // Deleting your own message leaves a "self" placeholder.
    assert.deepEqual(
      await deleteChatMessage("del", config, own.id, {
        author: AUTHOR,
        isAdmin: false,
      }),
      { deletedBy: "self" },
    );
    // An administrator deleting someone else's leaves an "admin" one.
    assert.deepEqual(
      await deleteChatMessage("del", config, peer.id, {
        author: AUTHOR,
        isAdmin: true,
      }),
      { deletedBy: "admin" },
    );
    // Repeating a delete reports the original deleter instead of failing.
    assert.deepEqual(
      await deleteChatMessage("del", config, own.id, {
        author: AUTHOR,
        isAdmin: false,
      }),
      { deletedBy: "self" },
    );
    assert.deepEqual(
      await deleteChatMessage("del", config, peer.id, {
        author: OTHER_AUTHOR,
        isAdmin: false,
      }),
      { deletedBy: "admin" },
    );
    assert.equal(
      await deleteChatMessage("del", config, 9999, {
        author: AUTHOR,
        isAdmin: true,
      }),
      null,
    );
    // Deleted messages are invisible to lookups but stay in history as
    // placeholders, with the name kept and the text cleared.
    assert.equal(await getChatMessage("del", config, own.id), null);
    const history = await readChatHistory("del", config);
    assert.equal(history.messages.length, 2);
    const ownRow = history.messages[0];
    const peerRow = history.messages[1];
    assert.ok(ownRow);
    assert.ok(peerRow);
    assert.equal(ownRow.deleted, true);
    assert.equal(ownRow.deletedBy, "self");
    assert.equal(ownRow.text, "");
    assert.equal(ownRow.name, "こた");
    assert.equal(peerRow.deletedBy, "admin");
    // A deleted message cannot be edited or replied to.
    assert.equal(
      await editChatMessage("del", config, own.id, AUTHOR, "back"),
      null,
    );
    await assert.rejects(
      saveChatMessage(
        "del",
        config,
        input({ text: "too late", replyTo: own.id }),
      ),
    );
    // A delayed retry of a deleted message's nonce is still fenced.
    await assert.rejects(
      saveChatMessage("del", config, {
        author: AUTHOR,
        clientId: ownClientId,
        name: "こた",
        text: "resurrect",
        sentAt: Date.now(),
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readChatHistory marks only the viewing author's messages as own", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "wbo-chat-own-"));
  const config = /** @type {any} */ ({ HISTORY_DIR: dir });
  try {
    await saveChatMessage("own", config, input({ text: "mine" }));
    await saveChatMessage(
      "own",
      config,
      input({ author: OTHER_AUTHOR, text: "theirs" }),
    );
    const mine = await readChatHistory("own", config, undefined, AUTHOR);
    const mineFirst = mine.messages[0];
    const mineSecond = mine.messages[1];
    assert.ok(mineFirst);
    assert.ok(mineSecond);
    assert.equal(mineFirst.own, true);
    assert.equal(mineSecond.own, false);
    const theirs = await readChatHistory(
      "own",
      config,
      undefined,
      OTHER_AUTHOR,
    );
    const theirsFirst = theirs.messages[0];
    const theirsSecond = theirs.messages[1];
    assert.ok(theirsFirst);
    assert.ok(theirsSecond);
    assert.equal(theirsFirst.own, false);
    assert.equal(theirsSecond.own, true);
    // Without an author hash no message claims to be own.
    const anonymous = await readChatHistory("own", config);
    const anonFirst = anonymous.messages[0];
    const anonSecond = anonymous.messages[1];
    assert.ok(anonFirst);
    assert.ok(anonSecond);
    assert.equal(anonFirst.own, undefined);
    assert.equal(anonSecond.own, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chat store migrates a pre-edit SQLite file and then edits and deletes work", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "wbo-chat-edit-legacy-"));
  const config = /** @type {any} */ ({ HISTORY_DIR: dir });
  try {
    const db = new DatabaseSync(chatDatabasePath("legacy", config));
    db.exec(`CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      author TEXT NOT NULL, client_id TEXT NOT NULL,
      name TEXT NOT NULL, text TEXT NOT NULL, sent_at INTEGER NOT NULL,
      reply_to INTEGER, reply_name TEXT, reply_text TEXT,
      UNIQUE(author, client_id)
    ); CREATE TABLE deleted_messages (
      id INTEGER PRIMARY KEY, author TEXT NOT NULL, client_id TEXT NOT NULL,
      UNIQUE(author, client_id)
    );`);
    db.prepare(
      "INSERT INTO messages (author, client_id, name, text, sent_at) VALUES (?, ?, ?, ?, ?)",
    ).run(AUTHOR, randomUUID(), "Peer", "from before edits", 1700000000000);
    db.close();
    const history = await readChatHistory("legacy", config);
    assert.equal(history.messages.length, 1);
    const legacyMessage = history.messages[0];
    assert.ok(legacyMessage);
    assert.equal(legacyMessage.text, "from before edits");
    assert.equal(legacyMessage.deleted, false);
    assert.equal(legacyMessage.editedAt, null);
    const edited = await editChatMessage(
      "legacy",
      config,
      legacyMessage.id,
      AUTHOR,
      "edited after migration",
    );
    assert.ok(edited);
    assert.equal(edited.text, "edited after migration");
    assert.deepEqual(
      await deleteChatMessage("legacy", config, legacyMessage.id, {
        author: AUTHOR,
        isAdmin: false,
      }),
      { deletedBy: "self" },
    );
    const after = await readChatHistory("legacy", config);
    assert.equal(after.messages.length, 1);
    const afterRow = after.messages[0];
    assert.ok(afterRow);
    assert.equal(afterRow.deleted, true);
    assert.equal(afterRow.text, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
