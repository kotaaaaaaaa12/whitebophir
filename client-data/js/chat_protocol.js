export const CHAT_PAGE_SIZE = 50;
export const CHAT_MAX_LENGTH = 1000;
// Quote snapshot kept on a reply so it still renders when the parent message
// is outside the loaded history page. Counted in code points, like the
// CHAT_MAX_LENGTH check in normalizeChatText.
export const CHAT_REPLY_SNAPSHOT_LENGTH = 120;
const FORBIDDEN_CHARACTERS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;

/**
 * A reply targets a top-level message only (single-level threads). replyTo is
 * the parent message id, or null/omitted for a top-level message.
 * editedAt is the last edit time, or null/omitted when never edited.
 * A soft-deleted message keeps its row with an empty text, deleted true and
 * deletedBy "self" (its author deleted it) or "admin" (an administrator
 * deleted it). own is true only for the viewing user's own messages; it is
 * set by the server from the stored author hash and never stored.
 * @typedef {{id: number, name: string, text: string, sentAt: number, replyTo?: number | null, replyName?: string | null, replyText?: string | null, editedAt?: number | null, deleted?: boolean, deletedBy?: "self" | "admin" | null, own?: boolean}} ChatMessage */
/** @typedef {ChatMessage & {own?: boolean}} ChatLiveMessage */
/** @typedef {{messages: ChatMessage[], nextBefore: number | null}} ChatPage */
/** @typedef {{author: string, clientId: string, name: string, text: string, sentAt: number, replyTo?: number | null}} ChatInput */
/** @typedef {{ok: true, message: ChatMessage} | {ok: false, error: string}} ChatSendResult */
/** @typedef {{ok: true, message: ChatMessage} | {ok: false, error: string}} ChatEditResult */
/** @typedef {{ok: true, id: number, deletedBy: "self" | "admin"} | {ok: false, error: string}} ChatDeleteResult */
/** @typedef {({ok: true, canDelete?: boolean} & ChatPage) | {ok: false, error: string}} ChatHistoryResult */

/** @param {unknown} value @returns {string | null} */
export function normalizeChatText(value) {
  if (typeof value !== "string" || value.length > CHAT_MAX_LENGTH * 2)
    return null;
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (
    !text ||
    [...text].length > CHAT_MAX_LENGTH ||
    FORBIDDEN_CHARACTERS.test(text.replace(/[\n\t]/g, ""))
  )
    return null;
  return text;
}

/** @param {unknown} value @returns {value is number | null | undefined} */
export function validChatReplyTo(value) {
  return (
    value === undefined ||
    value === null ||
    (Number.isSafeInteger(value) && Number(value) > 0)
  );
}

/** @param {string} text @returns {string} */
export function truncateChatReplyText(text) {
  const chars = [...text];
  return chars.length > CHAT_REPLY_SNAPSHOT_LENGTH
    ? chars.slice(0, CHAT_REPLY_SNAPSHOT_LENGTH).join("")
    : text;
}

/** @param {unknown} value @returns {value is string} */
export function validChatClientId(value) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

/** @param {unknown} value @returns {value is ChatInput} */
export function validChatInput(value) {
  if (!value || typeof value !== "object") return false;
  const input = /** @type {Partial<ChatInput>} */ (value);
  return (
    typeof input.author === "string" &&
    /^[0-9a-f]{64}$/.test(input.author) &&
    validChatClientId(input.clientId) &&
    typeof input.name === "string" &&
    input.name.length > 0 &&
    input.name.length <= 160 &&
    !FORBIDDEN_CHARACTERS.test(input.name) &&
    typeof input.text === "string" &&
    normalizeChatText(input.text) === input.text &&
    validChatReplyTo(input.replyTo) &&
    Number.isSafeInteger(input.sentAt) &&
    Number(input.sentAt) > 0 &&
    Number(input.sentAt) <= 8_640_000_000_000_000
  );
}

/** @param {unknown} value @returns {value is ChatMessage} */
export function validChatMessage(value) {
  if (!value || typeof value !== "object") return false;
  const message = /** @type {Partial<ChatMessage>} */ (value);
  // A soft-deleted message carries an empty text; every other message must
  // pass the same text check as a new send.
  const textOk =
    message.deleted === true
      ? message.text === ""
      : typeof message.text === "string" &&
        normalizeChatText(message.text) === message.text;
  return (
    Number.isSafeInteger(message.id) &&
    Number(message.id) > 0 &&
    typeof message.name === "string" &&
    message.name.length > 0 &&
    message.name.length <= 160 &&
    !FORBIDDEN_CHARACTERS.test(message.name) &&
    textOk &&
    validChatReplyTo(message.replyTo) &&
    (message.editedAt === undefined ||
      message.editedAt === null ||
      (Number.isSafeInteger(message.editedAt) &&
        Number(message.editedAt) > 0 &&
        Number(message.editedAt) <= 8_640_000_000_000_000)) &&
    (message.deleted === undefined || typeof message.deleted === "boolean") &&
    (message.deletedBy === undefined ||
      message.deletedBy === null ||
      message.deletedBy === "self" ||
      message.deletedBy === "admin") &&
    (message.own === undefined || typeof message.own === "boolean") &&
    (message.replyName === undefined ||
      message.replyName === null ||
      (typeof message.replyName === "string" &&
        message.replyName.length > 0 &&
        message.replyName.length <= 160 &&
        !FORBIDDEN_CHARACTERS.test(message.replyName))) &&
    (message.replyText === undefined ||
      message.replyText === null ||
      (typeof message.replyText === "string" &&
        [...message.replyText].length > 0 &&
        [...message.replyText].length <= CHAT_REPLY_SNAPSHOT_LENGTH &&
        !FORBIDDEN_CHARACTERS.test(
          message.replyText.replace(/[\n\t]/g, ""),
        ))) &&
    Number.isSafeInteger(message.sentAt) &&
    Number(message.sentAt) > 0 &&
    Number(message.sentAt) <= 8_640_000_000_000_000
  );
}

/** @param {unknown} value @returns {value is number} */
export function validChatCursor(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
