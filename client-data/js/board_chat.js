import {
  CHAT_MAX_LENGTH,
  normalizeChatText,
  truncateChatReplyText,
  validChatCursor,
  validChatMessage,
} from "./chat_protocol.js";
import { SocketEvents } from "./socket_events.js";

/** @import { AppToolsState, AppSocket } from "../../types/app-runtime" */
/** @import { ChatMessage, ChatPage, ChatSendResult, ChatHistoryResult, ChatDeleteResult, ChatEditResult } from "./chat_protocol.js" */

const CHAT_ERRORS = new Set([
  "chat_unavailable",
  "chat_invalid",
  "chat_rate_limited",
  "chat_verification_required",
  "chat_history_failed",
  "chat_send_failed",
  "chat_delete_failed",
  "chat_delete_forbidden",
  "chat_edit_failed",
  "chat_edit_forbidden",
]);
const OLDER_HISTORY_THRESHOLD = 80;

/** @template T @param {AppSocket} socket @param {string} event @param {object} payload @returns {Promise<T>} */
function request(socket, event, payload) {
  return new Promise((resolve, reject) => {
    if (!socket.connected) {
      reject(new Error("Chat socket is offline"));
      return;
    }
    const timeout = window.setTimeout(
      () => reject(new Error("Chat request timed out")),
      35_000,
    );
    socket.emit(event, payload, (/** @type {T} */ result) => {
      window.clearTimeout(timeout);
      resolve(result);
    });
  });
}

/** @param {unknown} result @returns {result is ChatPage & {ok: true}} */
function validPage(result) {
  if (!result || typeof result !== "object") return false;
  const page = /** @type {Partial<ChatPage> & {ok?: unknown}} */ (result);
  return (
    page.ok === true &&
    Array.isArray(page.messages) &&
    page.messages.length <= 50 &&
    page.messages.every(validChatMessage) &&
    (page.nextBefore === null || validChatCursor(page.nextBefore))
  );
}

/** @param {string[]} paths */
function createChatSvgIcon(paths) {
  // Same inline-SVG style as the board toolbar icons: 16px, currentColor,
  // 1.5 stroke. No emoji or text glyphs — the icon must read the same as
  // the delete button next to it.
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  for (const d of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const CHAT_ICON_CLOSE = ["M6 6l12 12M18 6L6 18"];
const CHAT_ICON_REPLY = ["M9 14 4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"];
const CHAT_ICON_DELETE = ["M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"];
const CHAT_ICON_EDIT = [
  "M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z",
];

export class BoardChat {
  /** @param {() => AppToolsState} getTools */
  constructor(getTools) {
    this.getTools = getTools;
    this.isOpen = false;
    this.loaded = false;
    this.loading = false;
    this.historyFailed = false;
    this.sending = false;
    this.canDelete = false;
    this.deletedIds = new Set();
    // Who deleted each id in deletedIds ("self" | "admin"), from the live
    // CHAT_DELETED broadcast or a history page. A page that was in flight
    // when the delete arrived still carries the pre-delete text, so
    // loadHistory applies the recorded placeholder instead of resurrecting it.
    this.deletedByById = new Map();
    this.pendingDeletes = new Set();
    this.pendingEdits = new Set();
    // The message id currently being edited inline, or null. Only one row
    // edits at a time; render() rebuilds it from this state.
    this.editingId = /** @type {number | null} */ (null);
    this.nextBefore = /** @type {number | null} */ (null);
    this.pending =
      /** @type {{text: string, clientId: string, replyTo?: number | null} | null} */ (
        null
      );
    // A reply in progress: the thread root being replied to. Replying to a
    // reply targets its root instead, so threads stay single-level.
    this.pendingReply =
      /** @type {{id: number, name: string, text: string} | null} */ (null);
    this.messages = /** @type {Map<number, ChatMessage>} */ (new Map());
    this.boundSockets = new WeakSet();
    this.generation = 0;
    this.sendGeneration = 0;
    this.jumpHighlightTimer = /** @type {number | null} */ (null);
    this.toggle = /** @type {HTMLButtonElement} */ (
      document.getElementById("boardChatToggle")
    );
    this.panel = document.createElement("section");
    this.panel.id = "boardChatPanel";
    this.panel.className = "board-chat-panel";
    this.panel.hidden = true;
    this.panel.dir = document.documentElement.dataset.uiDirection || "ltr";
    this.panel.setAttribute("aria-labelledby", "boardChatTitle");
    const header = document.createElement("header");
    const title = document.createElement("h2");
    title.id = "boardChatTitle";
    title.textContent = getTools().i18n.t("chat_title");
    const close = document.createElement("button");
    close.type = "button";
    close.append(createChatSvgIcon(CHAT_ICON_CLOSE));
    close.setAttribute("aria-label", getTools().i18n.t("chat_close"));
    close.addEventListener("click", () => {
      this.close();
      this.toggle.focus({ preventScroll: true });
    });
    header.append(title, close);
    const board = document.createElement("p");
    board.className = "board-chat-context";
    board.dir = "auto";
    board.textContent = getTools().identity.boardName;
    this.older = document.createElement("button");
    this.older.type = "button";
    this.older.textContent = getTools().i18n.t("chat_older");
    this.older.hidden = true;
    this.older.addEventListener("click", () => {
      void this.loadHistory(this.nextBefore);
    });
    this.list = document.createElement("ol");
    this.list.className = "board-chat-messages";
    this.list.tabIndex = 0;
    this.list.setAttribute("role", "log");
    this.list.setAttribute("aria-label", getTools().i18n.t("chat_title"));
    this.list.setAttribute("aria-relevant", "additions");
    this.list.addEventListener("scroll", () => this.loadOlderIfNearTop(), {
      passive: true,
    });
    this.status = document.createElement("p");
    this.status.className = "board-chat-status";
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-live", "polite");
    this.replyStrip = document.createElement("div");
    this.replyStrip.className = "board-chat-reply-strip";
    this.replyStrip.hidden = true;
    this.replyStripText = document.createElement("span");
    this.replyStripText.dir = "auto";
    const replyCancel = document.createElement("button");
    replyCancel.type = "button";
    replyCancel.append(createChatSvgIcon(CHAT_ICON_CLOSE));
    replyCancel.setAttribute(
      "aria-label",
      getTools().i18n.t("chat_reply_cancel"),
    );
    replyCancel.title = getTools().i18n.t("chat_reply_cancel");
    replyCancel.addEventListener("click", () => {
      this.setPendingReply(null);
      this.input.focus({ preventScroll: true });
    });
    this.replyStrip.append(this.replyStripText, replyCancel);
    this.form = document.createElement("form");
    this.form.className = "board-chat-form";
    this.input = document.createElement("textarea");
    this.input.id = "boardChatInput";
    this.input.rows = 2;
    this.input.maxLength = CHAT_MAX_LENGTH * 2;
    this.input.placeholder = getTools().i18n.t("chat_placeholder");
    this.input.setAttribute(
      "aria-label",
      getTools().i18n.t("chat_placeholder"),
    );
    this.input.dir = "auto";
    this.send = document.createElement("button");
    this.send.type = "submit";
    this.send.textContent = getTools().i18n.t("chat_send");
    this.form.append(this.input, this.send);
    this.form.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.sendMessage();
    });
    this.input.addEventListener("keydown", (event) => {
      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        event.preventDefault();
        void this.sendMessage();
      }
    });
    this.panel.append(
      header,
      board,
      this.older,
      this.list,
      this.status,
      this.replyStrip,
      this.form,
    );
    document.body.append(this.panel);
    // Keep chat typing and taps separate from board shortcuts and drawing tools.
    this.panel.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        // Escape first cancels a reply in progress, then closes the panel.
        if (this.pendingReply) {
          this.setPendingReply(null);
          return;
        }
        this.close();
        this.toggle.focus({ preventScroll: true });
      }
    });
    for (const type of [
      "keyup",
      "pointerdown",
      "pointerup",
      "touchstart",
      "touchmove",
      "touchend",
      "wheel",
    ])
      this.panel.addEventListener(type, (event) => event.stopPropagation());
    document.addEventListener("pointerdown", (event) => {
      if (
        this.isOpen &&
        event.target instanceof Node &&
        !this.panel.contains(event.target) &&
        !this.toggle.contains(event.target) &&
        !(
          event.target instanceof Element &&
          event.target.closest("dialog[open]")
        )
      )
        this.close();
    });
    const fit = () => {
      if (this.isOpen) this.position();
    };
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("scroll", fit);
    const socket = getTools().connection.socket;
    if (socket) this.attachSocket(socket);
  }

  position() {
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft || 0,
      y = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth,
      height = viewport?.height || innerHeight;
    const anchor = this.toggle.getBoundingClientRect();
    const rail = document.getElementById("menu")?.getBoundingClientRect();
    const leftBound = Math.max(x + 8, (rail?.right || x) + 8);
    const availableWidth = Math.max(0, x + width - 8 - leftBound);
    this.panel.style.width = `${Math.min(340, availableWidth)}px`;
    const top = Math.max(y + 8, Math.min(anchor.bottom + 8, y + height - 180));
    this.panel.style.left = `${Math.max(leftBound, Math.min(anchor.right - this.panel.offsetWidth, x + width - this.panel.offsetWidth - 8))}px`;
    this.panel.style.top = `${top}px`;
    this.panel.style.height = `${Math.max(0, Math.min(420, y + height - top - 8))}px`;
  }

  open() {
    this.getTools().presence.setConnectedUsersPanelOpen(false);
    this.isOpen = true;
    this.panel.hidden = false;
    this.toggle.setAttribute("aria-expanded", "true");
    this.getTools().presence.markChatRead();
    this.position();
    this.syncConnection();
    if (!this.loaded) void this.loadHistory();
    this.list.scrollTop = this.list.scrollHeight;
    this.loadOlderIfNearTop();
  }

  close() {
    this.isOpen = false;
    this.panel.hidden = true;
    this.toggle.setAttribute("aria-expanded", "false");
  }

  loadOlderIfNearTop() {
    if (
      this.isOpen &&
      this.loaded &&
      !this.loading &&
      !this.historyFailed &&
      this.nextBefore !== null &&
      this.list.scrollTop <= OLDER_HISTORY_THRESHOLD
    )
      void this.loadHistory(this.nextBefore);
  }

  /** @param {string} key */
  showStatus(key) {
    this.status.textContent = key ? this.getTools().i18n.t(key) : "";
  }

  /** @param {{id: number, name: string, text: string} | null} target */
  setPendingReply(target) {
    this.pendingReply = target;
    this.replyStrip.hidden = target === null;
    if (target)
      this.replyStripText.textContent = this.getTools().i18n.format(
        "chat_reply_to",
        { name: target.name, text: truncateChatReplyText(target.text) },
      );
  }

  /** @param {ChatMessage} message */
  startReply(message) {
    // A reply to a reply targets the thread root, matching the server's
    // single-level flattening, so the strip always names the real parent.
    const root =
      message.replyTo && this.messages.get(message.replyTo)
        ? /** @type {ChatMessage} */ (this.messages.get(message.replyTo))
        : message;
    this.setPendingReply({ id: root.id, name: root.name, text: root.text });
    this.input.focus({ preventScroll: true });
  }

  /** Wait until no history load is in flight, including one started by
   * the near-top auto-loader, so a jump never races a page load.
   * @returns {Promise<void>} */
  waitForHistoryIdle() {
    if (!this.loading) return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (!this.loading) resolve();
        else window.setTimeout(check, 50);
      };
      window.setTimeout(check, 50);
    });
  }

  /** @param {number} parentId */
  async jumpToParent(parentId) {
    if (this.deletedIds.has(parentId)) return;
    // Load older pages until the parent appears or history runs out.
    // The auto-loader may start loads of its own; wait each one out
    // instead of calling loadHistory while one is in flight (it no-ops).
    // nextBefore strictly decreases on every successful page, so the
    // guard below is only belt-and-braces against a misbehaving server.
    let guard = 0;
    while (
      !this.messages.has(parentId) &&
      this.nextBefore !== null &&
      !this.historyFailed &&
      guard < 1000
    ) {
      guard++;
      await this.waitForHistoryIdle();
      if (
        this.messages.has(parentId) ||
        this.nextBefore === null ||
        this.historyFailed
      )
        break;
      await this.loadHistory(this.nextBefore);
    }
    await this.waitForHistoryIdle();
    const row = this.list.querySelector(`[data-message-id="${parentId}"]`);
    if (!(row instanceof HTMLElement)) {
      // A failed load already reported itself via showStatus; do not
      // overwrite it with a not-found message.
      if (this.historyFailed) return;
      if (this.nextBefore === null) {
        // History is exhausted, so the parent is gone (deleted before
        // this session loaded it). Remember that so its quote renders
        // as deleted and non-interactive from now on.
        this.deletedIds.add(parentId);
        this.render();
      }
      this.showStatus("chat_parent_not_found");
      return;
    }
    this.showStatus("");
    row.scrollIntoView({ block: "center" });
    if (this.jumpHighlightTimer) window.clearTimeout(this.jumpHighlightTimer);
    row.classList.add("board-chat-message-jump-target");
    this.jumpHighlightTimer = window.setTimeout(() => {
      row.classList.remove("board-chat-message-jump-target");
      this.jumpHighlightTimer = null;
    }, 1500);
  }

  syncConnection() {
    const Tools = this.getTools();
    const ready =
      Tools.connection.socket?.connected === true &&
      Tools.presence.users.has(Tools.connection.socket.id || "");
    this.send.disabled =
      !ready || this.sending || Tools.access.canReport === false;
    if (!ready) this.showStatus("chat_unavailable");
    return ready;
  }

  /** @param {AppSocket} socket */
  attachSocket(socket) {
    if (this.boundSockets.has(socket)) return;
    this.boundSockets.add(socket);
    socket.on(SocketEvents.CHAT_DELETED, (message) => {
      if (
        socket === this.getTools().connection.socket &&
        validChatCursor(message?.id)
      )
        this.receiveDeleted(
          message.id,
          message?.deletedBy === "self" ? "self" : "admin",
        );
    });
    socket.on(SocketEvents.CHAT_MESSAGE, (message) => {
      if (
        socket === this.getTools().connection.socket &&
        validChatMessage(message)
      )
        this.receive(message);
    });
    socket.on(SocketEvents.BOARDSTATE, () => {
      if (socket !== this.getTools().connection.socket) return;
      this.syncConnection();
      if (this.isOpen || this.loaded) void this.loadHistory();
    });
    socket.on(SocketEvents.DISCONNECT, () => {
      this.generation++;
      this.sendGeneration++;
      this.sending = false;
      this.loading = false;
      this.older.disabled = false;
      this.syncConnection();
    });
  }

  /** @param {ChatMessage} message */
  receive(message) {
    // Upsert by id: a fresh message is added, an edit replaces the stored
    // row in place. A soft-deleted row is remembered so its quote renders
    // disabled, like a delete received live. The send/edit ack carries no
    // `own` flag (only the live echo does), so keep a known own flag
    // instead of letting the ack clear it.
    if (message.deleted) this.deletedIds.add(message.id);
    if (message.own === undefined && this.messages.get(message.id)?.own)
      message.own = true;
    const atBottom =
      this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight <
      40;
    const isNew = !this.messages.has(message.id);
    this.messages.set(message.id, message);
    this.render();
    if (this.status.textContent === this.getTools().i18n.t("chat_empty"))
      this.showStatus("");
    if (isNew && atBottom) this.list.scrollTop = this.list.scrollHeight;
  }

  /** @param {number} id @param {"self" | "admin"} deletedBy */
  receiveDeleted(id, deletedBy) {
    this.deletedIds.add(id);
    this.deletedByById.set(id, deletedBy);
    // A delete never removes the row: it becomes a placeholder (name and
    // time kept, text replaced by the deleted-by string). Deleting a parent
    // never removes its replies; render() shows them with a deleted-parent
    // marker instead.
    const message = this.messages.get(id);
    if (message) {
      message.deleted = true;
      message.deletedBy = deletedBy;
      message.text = "";
    }
    if (this.pendingReply?.id === id) this.setPendingReply(null);
    if (this.editingId === id) this.editingId = null;
    this.render();
    // Do not claim "no messages" while a history load is still in
    // flight: the row may simply not have arrived yet.
    if (this.messages.size === 0 && !this.loading)
      this.showStatus("chat_empty");
  }

  /** @param {ChatMessage} message */
  async deleteMessage(message) {
    // Anyone may delete their own message; an administrator may delete
    // anyone's. The server decides which placeholder applies.
    if (
      (!this.canDelete && !message.own) ||
      this.pendingDeletes.has(message.id)
    )
      return;
    this.pendingDeletes.add(message.id);
    this.render();
    const Tools = this.getTools();
    try {
      if (
        !(await Tools.ui.confirm({
          title: Tools.i18n.t("chat_delete"),
          message: `${Tools.i18n.t("chat_delete_confirm")}\n\n${message.name}: ${message.text}`,
          confirmLabel: Tools.i18n.t("chat_delete"),
          cancelLabel: Tools.i18n.t("cancel"),
          variant: "danger",
        }))
      )
        return;
      const socket = Tools.connection.socket;
      if (!socket || !this.syncConnection()) {
        this.showStatus("chat_unavailable");
        return;
      }
      const result = /** @type {ChatDeleteResult} */ (
        await request(socket, SocketEvents.CHAT_DELETE, { id: message.id })
      );
      if (result?.ok && result.id === message.id) {
        this.receiveDeleted(result.id, result.deletedBy);
        this.showStatus(this.messages.size === 0 ? "chat_empty" : "");
      } else {
        const error =
          result && !result.ok && CHAT_ERRORS.has(result.error)
            ? result.error
            : "chat_delete_failed";
        // Only an administrator's session expiring clears the admin
        // controls; an own delete rejected as forbidden must not hide them.
        if (error === "chat_delete_forbidden" && !message.own)
          this.canDelete = false;
        this.showStatus(error);
      }
    } catch {
      this.showStatus("chat_delete_failed");
    } finally {
      this.pendingDeletes.delete(message.id);
      this.render();
    }
  }

  /** @param {ChatMessage} message */
  startEdit(message) {
    if (!message.own || message.deleted) return;
    this.editingId = message.id;
    this.render();
    const textarea = this.list.querySelector(
      `[data-message-id="${message.id}"] textarea`,
    );
    if (textarea instanceof HTMLTextAreaElement) {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
  }

  cancelEdit() {
    this.editingId = null;
    this.render();
  }

  /** @param {ChatMessage} message @param {string} text */
  async editMessage(message, text) {
    const normalized = normalizeChatText(text);
    if (normalized === null || this.pendingEdits.has(message.id)) {
      this.showStatus("chat_invalid");
      return;
    }
    const socket = this.getTools().connection.socket;
    if (!socket || !this.syncConnection()) {
      this.showStatus("chat_unavailable");
      return;
    }
    this.pendingEdits.add(message.id);
    try {
      const result = /** @type {ChatEditResult} */ (
        await request(socket, SocketEvents.CHAT_EDIT, {
          id: message.id,
          text: normalized,
        })
      );
      if (result?.ok && result.message?.id === message.id) {
        this.editingId = null;
        this.receive(result.message);
        this.showStatus("");
      } else {
        const error =
          result && !result.ok && CHAT_ERRORS.has(result.error)
            ? result.error
            : "chat_edit_failed";
        this.showStatus(error);
      }
    } catch {
      this.showStatus("chat_edit_failed");
    } finally {
      this.pendingEdits.delete(message.id);
      // Re-render so the edit button is enabled again: receive() renders
      // while the id is still pending, which would leave it disabled.
      this.render();
    }
  }

  /** @param {ChatMessage} message @returns {HTMLLIElement} */
  createRow(message) {
    const row = document.createElement("li");
    row.dataset.messageId = String(message.id);
    row.classList.add("board-chat-message-replyable");
    // A quote of the parent: live data when the parent is on this page, the
    // snapshot saved at send time when it is not, and a deleted marker when
    // the parent was removed. Replies are never cascade-deleted.
    // The quote is a real button that jumps to the parent message. It
    // stays tappable when the parent is merely off-page (the jump loads
    // older history first); it is disabled only when the parent was
    // deleted in this session, the one case where jumping is impossible.
    // The deleted marker is shown whenever the parent is not in the
    // loaded page — including a merely unloaded parent after a reload,
    // where the client cannot tell deleted from unloaded until a jump
    // exhausts history — and when the parent is loaded as a soft-delete
    // placeholder.
    if (message.replyTo) {
      row.classList.add("board-chat-message-reply");
      const parentId = message.replyTo;
      const parent = this.messages.get(parentId);
      const quote = document.createElement("button");
      quote.type = "button";
      quote.className = "board-chat-quote";
      const quoteName = parent?.name ?? message.replyName ?? "";
      quote.setAttribute(
        "aria-label",
        this.getTools().i18n.format("chat_quote_jump_to_parent", {
          name: quoteName,
        }),
      );
      quote.title = this.getTools().i18n.format("chat_quote_jump_to_parent", {
        name: quoteName,
      });
      if (parent) {
        const name = document.createElement("bdi");
        name.textContent = parent.name;
        quote.append(name, ": ");
        if (parent.deleted) {
          // The parent is on this page as a soft-delete placeholder: its
          // text is cleared, so show the deleted marker, not an empty quote.
          const deleted = document.createElement("span");
          deleted.className = "board-chat-quote-deleted";
          deleted.textContent = this.getTools().i18n.t("chat_reply_deleted");
          quote.append(deleted);
        } else {
          const excerpt = document.createElement("span");
          excerpt.dir = "auto";
          excerpt.textContent = truncateChatReplyText(parent.text);
          quote.append(excerpt);
        }
      } else {
        if (message.replyName) {
          const name = document.createElement("bdi");
          name.textContent = message.replyName;
          const excerpt = document.createElement("span");
          excerpt.dir = "auto";
          excerpt.textContent = message.replyText || "";
          quote.append(name, ": ", excerpt);
        }
        const deleted = document.createElement("span");
        deleted.className = "board-chat-quote-deleted";
        deleted.textContent = this.getTools().i18n.t("chat_reply_deleted");
        quote.append(deleted);
      }
      if (this.deletedIds.has(parentId)) {
        quote.disabled = true;
        quote.setAttribute("aria-disabled", "true");
      } else {
        quote.addEventListener("click", () => {
          void this.jumpToParent(parentId);
        });
      }
      row.append(quote);
    }
    const meta = document.createElement("div");
    meta.className = "board-chat-meta";
    const name = document.createElement("bdi");
    name.textContent = message.name;
    const time = document.createElement("time");
    const date = new Date(message.sentAt);
    time.dateTime = date.toISOString();
    time.textContent = new Intl.DateTimeFormat(
      document.documentElement.lang || "en",
      { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
    ).format(date);
    meta.append(name, time);
    if (message.editedAt) {
      const edited = document.createElement("span");
      edited.className = "board-chat-edited";
      edited.textContent = this.getTools().i18n.t("chat_edited");
      meta.append(edited);
    }
    row.append(meta);
    if (message.deleted) {
      // A soft-deleted message stays visible as a placeholder: the name
      // and time are kept, the text is replaced by who deleted it. No
      // reply, edit or delete buttons on a deleted row.
      row.classList.add("board-chat-message-deleted");
      const placeholder = document.createElement("p");
      placeholder.dir = "auto";
      placeholder.className = "board-chat-deleted-text";
      placeholder.textContent = this.getTools().i18n.t(
        message.deletedBy === "self"
          ? "chat_deleted_by_author"
          : "chat_deleted_by_admin",
      );
      row.append(placeholder);
      return row;
    }
    if (this.editingId === message.id) {
      const editor = document.createElement("div");
      editor.className = "board-chat-editor";
      const textarea = document.createElement("textarea");
      textarea.rows = 2;
      textarea.maxLength = CHAT_MAX_LENGTH * 2;
      textarea.value = message.text;
      textarea.dir = "auto";
      textarea.setAttribute("aria-label", this.getTools().i18n.t("chat_edit"));
      const actions = document.createElement("div");
      actions.className = "board-chat-editor-actions";
      const save = document.createElement("button");
      save.type = "button";
      save.textContent = this.getTools().i18n.t("chat_edit_save");
      save.addEventListener("click", () => {
        void this.editMessage(message, textarea.value);
      });
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = this.getTools().i18n.t("chat_edit_cancel");
      cancel.addEventListener("click", () => {
        this.cancelEdit();
      });
      actions.append(save, cancel);
      editor.append(textarea, actions);
      textarea.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void this.editMessage(message, textarea.value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          this.cancelEdit();
        }
      });
      row.append(editor);
      return row;
    }
    const text = document.createElement("p");
    text.dir = "auto";
    text.textContent = message.text;
    row.append(text);
    const reply = document.createElement("button");
    reply.type = "button";
    reply.className = "board-chat-reply";
    reply.append(createChatSvgIcon(CHAT_ICON_REPLY));
    reply.setAttribute("aria-label", this.getTools().i18n.t("chat_reply"));
    reply.title = this.getTools().i18n.t("chat_reply");
    reply.addEventListener("click", () => {
      this.startReply(message);
    });
    row.append(reply);
    // An edit button only ever appears on the viewer's own messages; the
    // server enforces the same rule, so a forged client cannot edit others.
    if (message.own) {
      row.classList.add("board-chat-message-own");
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "board-chat-edit";
      edit.append(createChatSvgIcon(CHAT_ICON_EDIT));
      edit.setAttribute("aria-label", this.getTools().i18n.t("chat_edit"));
      edit.title = this.getTools().i18n.t("chat_edit");
      edit.disabled = this.pendingEdits.has(message.id);
      edit.addEventListener("click", () => {
        this.startEdit(message);
      });
      row.append(edit);
    }
    if (this.canDelete || message.own) {
      row.classList.add("board-chat-message-manageable");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "board-chat-delete";
      button.setAttribute("aria-label", this.getTools().i18n.t("chat_delete"));
      button.title = this.getTools().i18n.t("chat_delete");
      button.disabled = this.pendingDeletes.has(message.id);
      button.append(createChatSvgIcon(CHAT_ICON_DELETE));
      button.addEventListener("click", () => {
        void this.deleteMessage(message);
      });
      row.append(button);
    }
    return row;
  }

  render() {
    const fragment = document.createDocumentFragment();
    const ordered = [...this.messages.values()].sort((a, b) => a.id - b.id);
    // Flat chronological order (LINE-style quote-reply): a reply is its
    // own new message in time order, with the quoted parent rendered
    // inside its bubble by createRow — never nested under the parent.
    for (const message of ordered) fragment.append(this.createRow(message));
    this.list.replaceChildren(fragment);
  }

  /** @param {number | null} [before] */
  async loadHistory(before = null) {
    const socket = this.getTools().connection.socket;
    if (this.loading || !socket || !this.syncConnection()) return;
    const generation = ++this.generation;
    this.loading = true;
    this.historyFailed = false;
    this.older.disabled = true;
    this.older.hidden = true;
    this.showStatus("chat_loading");
    if (before === null) {
      this.messages.clear();
      this.nextBefore = null;
      this.render();
    }
    try {
      const page = /** @type {ChatHistoryResult} */ (
        await request(
          socket,
          SocketEvents.CHAT_HISTORY,
          before === null ? {} : { before },
        )
      );
      if (generation !== this.generation) return;
      if (page && !page.ok) {
        if (before === null) this.loaded = false;
        this.historyFailed = true;
        this.showStatus(
          CHAT_ERRORS.has(page.error) ? page.error : "chat_history_failed",
        );
        return;
      }
      if (
        !validPage(page) ||
        (before !== null &&
          page.nextBefore !== null &&
          page.nextBefore >= before)
      )
        throw new Error("Invalid chat history response");
      // Capture the current reading position, since the user may have kept
      // scrolling while the request was in flight. Prepending must not rewind it.
      const scrollTop = this.list.scrollTop,
        scrollHeight = this.list.scrollHeight;
      this.canDelete = page.canDelete === true;
      for (const message of page.messages) {
        // Soft-deleted rows stay in the list as placeholders; remember
        // them so their quotes render disabled like a live delete.
        if (message.deleted) {
          this.deletedIds.add(message.id);
          this.deletedByById.set(message.id, message.deletedBy ?? "admin");
        } else if (this.deletedIds.has(message.id)) {
          // A live delete arrived while this page was in flight, so the
          // page still carries the pre-delete text. Apply the placeholder
          // recorded by receiveDeleted instead of resurrecting the text.
          message.deleted = true;
          message.deletedBy = this.deletedByById.get(message.id) ?? "admin";
          message.text = "";
        }
        this.messages.set(message.id, message);
      }
      this.nextBefore = page.nextBefore;
      this.loaded = true;
      this.render();
      this.list.scrollTop =
        before === null
          ? this.list.scrollHeight
          : scrollTop + this.list.scrollHeight - scrollHeight;
      this.showStatus(this.messages.size === 0 ? "chat_empty" : "");
    } catch {
      if (generation === this.generation) {
        if (before === null) this.loaded = false;
        this.historyFailed = true;
        this.showStatus("chat_history_failed");
      }
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.older.disabled = false;
        this.older.hidden = !this.historyFailed || this.nextBefore === null;
        // Short or deletion-filtered pages may not fill the panel yet.
        if (!this.historyFailed) this.loadOlderIfNearTop();
      }
    }
  }

  async sendMessage() {
    const socket = this.getTools().connection.socket;
    if (this.sending || !socket || !this.syncConnection()) return;
    const text = normalizeChatText(this.input.value);
    if (text === null) {
      this.showStatus("chat_invalid");
      return;
    }
    if (!this.pending || this.pending.text !== text)
      this.pending = {
        text,
        clientId: crypto.randomUUID(),
        replyTo: this.pendingReply?.id ?? null,
      };
    // A failed send keeps its nonce for retry; refresh the reply target in
    // case it was set or cancelled while the draft waited.
    this.pending.replyTo = this.pendingReply?.id ?? null;
    const pending = this.pending;
    const generation = ++this.sendGeneration;
    this.sending = true;
    this.send.disabled = true;
    this.showStatus("chat_sending");
    try {
      const result = /** @type {ChatSendResult} */ (
        await request(socket, SocketEvents.CHAT_SEND, pending)
      );
      if (generation !== this.sendGeneration) return;
      if (!result?.ok || !validChatMessage(result.message)) {
        this.showStatus(
          result && !result.ok && CHAT_ERRORS.has(result.error)
            ? result.error
            : "chat_send_failed",
        );
        return;
      }
      this.receive(result.message);
      // Preserve anything typed while the request was in flight.
      if (normalizeChatText(this.input.value) === pending.text)
        this.input.value = "";
      this.pending = null;
      this.setPendingReply(null);
      this.showStatus("");
      this.list.scrollTop = this.list.scrollHeight;
    } catch {
      if (generation === this.sendGeneration)
        this.showStatus("chat_send_failed");
    } finally {
      if (generation === this.sendGeneration) {
        this.sending = false;
        this.syncConnection();
      }
    }
  }
}
