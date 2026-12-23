// The comments section of the card panel (P2-07, FR-CARD-03/FR-CARD-13): a thread of Markdown
// comments, oldest first, each with its author and time. Authors edit and delete their own
// comments; the owner can delete any. Read-only sessions see the thread without controls.
import { announceAlert } from "../../ui/announce";
import { confirmDialog } from "../../ui/dialog";
import { h } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import { formatDateTime, formatRelative, isoDateTime } from "../../ui/time";
import { renderMarkdown } from "../../markdown/render";
import { memberLabel } from "../../model/derived";
import { codePoints, trimAscii } from "../../model/validate";
import { T_COMMENT_ADDED, T_COMMENT_DELETED, T_COMMENT_EDITED } from "../../model/types";
import type { Comment } from "../../model/types";
import { newId } from "../../crypto/secrets";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { focusAfterRender, onPanelClose, rerenderPanel } from "./panel-host";
import { clearDraft, draftFields, getDraft, getDraftBase, renderDraftNote, setDraft } from "./drafts";
import { askOverwrite, followStored, missesDraft, renderChangedNote, wouldOverwrite } from "./overwrite";
import type { TextEdit } from "./overwrite";

const MAX_TEXT = 5000; // code points (PROTOCOL.md §4.3)

// The panel is the only place comments are edited and there is at most one panel (card-panel.ts),
// so the section keeps its open edit and the last refusal message here. Both are reset when
// another card's section renders or the panel closes. The typed text itself (the add field, a
// comment being edited) is a draft of the card in card/drafts.ts and outlives the panel
// (P2-FIX-31).
// Both forms keep their error message here too (P2-FIX-21), so a re-render does not drop it;
// `restored` is true while the editor shows a draft from an earlier visit.
type CommentEdit = TextEdit & { commentId: string; message: string; restored: boolean };
let edit: CommentEdit | null = null;
// Set when the editor opens (or re-opens after a refusal): only that render moves the focus in,
// so a remote change never pulls it back while the user edits another field (P2-REVIEW).
let focusEdit = false;
const addError = { message: "" };
let sectionError: string | null = null;
let stateCardId = "";

const ADD_FIELD = "comment-add";
const EDIT_FIELD = "comment-edit:";
// openEdit is the editor of a comment with its draft, or with the stored text.
function openEdit(ctx: CardSectionContext, commentId: string, text: string): CommentEdit {
  const field = `${EDIT_FIELD}${commentId}`;
  const draft = getDraft(ctx.session, ctx.cardId, field);
  const base = getDraftBase(ctx.session, ctx.cardId, field) ?? text;
  return { commentId, value: draft ?? base, base, told: null, message: "", restored: draft !== undefined };
}

const editButtonKey = (commentId: string): string => `comments:editbtn:${commentId}`;

// Closing the panel closes the open edit (P2-FIX-04a: the panel host resets it). The text typed
// into it stays as a draft, and the next panel of this card opens the editor again.
onPanelClose(() => {
  edit = null;
  focusEdit = false;
  addError.message = "";
  sectionError = null;
  stateCardId = "";
});

// renderCommentsSection renders the card's comment thread and, on editable sessions, the add form.
// now is the clock used for the relative times; the panel refreshes them every 60 s.
export function renderCommentsSection(ctx: CardSectionContext, now: () => number): HTMLElement {
  const comments = ctx.card.comments;
  if (stateCardId !== ctx.cardId) {
    stateCardId = ctx.cardId;
    edit = null;
    addError.message = "";
    sectionError = null;
    // The first render of a card: a comment that still holds unsaved text opens in its editor
    // again (the first one; the others give their text back when "Edit" is clicked). The draft of
    // a comment that is gone has no field to come back to.
    for (const field of draftFields(ctx.session, ctx.cardId, EDIT_FIELD)) {
      const commentId = field.slice(EDIT_FIELD.length);
      const comment = comments.find((c) => c.commentId === commentId);
      if (comment === undefined) clearDraft(ctx.session, ctx.cardId, field);
      else if (edit === null && ctx.editable) edit = openEdit(ctx, commentId, comment.text);
    }
  }
  const body: Node[] = [];

  if (comments.length === 0 && edit === null) {
    body.push(h("p", { class: "hint" }, "No comments yet."));
  }

  const list = h("ul", { class: "comment-list" });
  for (const c of comments) list.append(renderComment(ctx, c, now()));
  body.push(list);

  // Add form (editable sessions only).
  if (ctx.editable) {
    const ta = h("textarea", {
      class: "comment-add-input",
      id: "comment-add-input",
      rows: 3,
      "aria-label": "Add a comment",
      "data-focus-key": "comments:add",
      placeholder: "Write a comment…",
    });
    ta.value = getDraft(ctx.session, ctx.cardId, ADD_FIELD) ?? "";
    const err = fieldError(addError, ta);
    const add = h("button", { type: "button", class: "comment-add-button" }, "Comment");
    const submit = () => {
      if (add.disabled) return;
      const text = ta.value;
      if (trimAscii(text) === "") {
        err.show("Write something first.");
        ta.focus();
        return;
      }
      if (codePoints(trimAscii(text)) > MAX_TEXT) {
        err.show("Use at most 5000 characters.");
        ta.focus();
        return;
      }
      err.clear();
      add.disabled = true;
      ta.value = "";
      clearDraft(ctx.session, ctx.cardId, ADD_FIELD);
      const sent = text;
      void send(ctx, T_COMMENT_ADDED, { cardId: ctx.cardId, commentId: newId(8), text }, () => {
        // A refused save gives the draft back to the field (P2-FIX-04a).
        if (getDraft(ctx.session, ctx.cardId, ADD_FIELD) === undefined) setDraft(ctx.session, ctx.cardId, ADD_FIELD, sent);
      }).then((ok) => {
        add.disabled = false;
        if (!ok) return;
        // ok: the field is cleared (draft already reset) and keeps the focus.
        const again = document.querySelector<HTMLTextAreaElement>(".card-panel .comment-add-input");
        again?.focus();
      });
    };
    add.addEventListener("click", submit);
    ta.addEventListener("input", () => {
      setDraft(ctx.session, ctx.cardId, ADD_FIELD, ta.value);
    });
    ta.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Enter" && (ke.ctrlKey || ke.metaKey)) {
        ke.preventDefault(); // Ctrl/Cmd+Enter submits
        submit();
      }
    });
    body.push(h("div", { class: "comment-add panel-form" }, h("label", { class: "field-label", for: "comment-add-input" }, "Add a comment"), ta, err.el, add));
  }

  const section = renderSection(`Comments (${comments.length})`, ...body);
  if (sectionError !== null) {
    section.append(h("p", { class: "field-error" }, sectionError));
  }
  return section;
}

// renderComment renders one comment: author, time, "(edited)", the Markdown body and, when
// allowed, the Edit and Delete buttons (or the edit form while being edited).
function renderComment(ctx: CardSectionContext, c: Comment, now: number): HTMLElement {
  const li = h("li", { class: "comment", "data-comment-id": c.commentId });

  if (edit?.commentId === c.commentId && ctx.editable) {
    // A refused text came back into the field of this open editor.
    if (missesDraft(edit, getDraft(ctx.session, ctx.cardId, `${EDIT_FIELD}${c.commentId}`))) edit = openEdit(ctx, c.commentId, c.text);
    const mine = edit;
    const changed = followStored(mine, c.text, "comment");
    // The stored text when a handler runs: the panel can be older while a rebuild waits.
    const storedNow = (): string =>
      ctx.session.state.cards[ctx.cardId]?.comments.find((x) => x.commentId === c.commentId)?.text ?? c.text;
    const ta = h("textarea", {
      class: "comment-edit-input",
      rows: 3,
      "aria-label": "Edit comment",
      "data-focus-key": `comments:edit:${c.commentId}`,
    });
    const field = `${EDIT_FIELD}${c.commentId}`;
    ta.value = edit.value;
    const err = fieldError(edit, ta);
    const save = h("button", { type: "button", class: "comment-edit-save compact-button" }, "Save");
    const cancel = h("button", { type: "button", class: "comment-edit-cancel secondary-button compact-button" }, "Cancel");
    const commit = () => {
      const value = mine.value;
      if (trimAscii(value) === "") {
        err.show("Write something first.");
        ta.focus();
        return;
      }
      if (codePoints(trimAscii(value)) > MAX_TEXT) {
        err.show("Use at most 5000 characters.");
        ta.focus();
        return;
      }
      const stored = storedNow();
      if (wouldOverwrite(value, mine.base, stored)) {
        void askOverwrite(mine, stored, "comment").then((ok) => {
          if (ok && edit === mine) commit();
        });
        return;
      }
      const draft: CommentEdit = { ...mine, message: "", restored: false };
      edit = null;
      clearDraft(ctx.session, ctx.cardId, field);
      // The focus goes back to the comment's "Edit" button once the editor is gone (P2-FIX-31).
      focusAfterRender(editButtonKey(c.commentId));
      if (value !== stored && value !== mine.base) {
        void send(ctx, T_COMMENT_EDITED, { cardId: ctx.cardId, commentId: c.commentId, text: value }, () => {
          // A refused save gives the editor back with the typed text (P2-FIX-04a), and the focus,
          // since the Save button that had it is gone.
          setDraft(ctx.session, ctx.cardId, field, draft.value, draft.base);
          edit = draft;
          focusEdit = true;
        });
      } else rerenderPanel(); // unchanged → nothing sent
    };
    // leave closes the editor. Cancel drops the typed text; Escape keeps it as a draft, as in
    // every editor of the panel (P2-FIX-31).
    const leave = (discard: boolean) => {
      if (discard) clearDraft(ctx.session, ctx.cardId, field);
      else setDraft(ctx.session, ctx.cardId, field, ta.value, mine.base);
      edit = null;
      focusAfterRender(editButtonKey(c.commentId));
      rerenderPanel();
    };
    save.addEventListener("click", commit);
    cancel.addEventListener("click", () => leave(true));
    ta.addEventListener("input", () => {
      mine.value = ta.value;
      setDraft(ctx.session, ctx.cardId, field, ta.value, mine.base);
    });
    ta.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Enter" && (ke.ctrlKey || ke.metaKey)) {
        ke.preventDefault(); // Ctrl/Cmd+Enter saves
        commit();
      }
    });
    // Escape anywhere in the editor (the text box, Save, Cancel) only leaves the editor.
    li.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key !== "Escape" || ke.defaultPrevented) return;
      ke.preventDefault();
      leave(false);
    });
    li.append(ta, err.el);
    const takeStored = (): void => {
      clearDraft(ctx.session, ctx.cardId, field);
      edit = openEdit(ctx, c.commentId, storedNow());
      focusEdit = true;
      rerenderPanel();
    };
    if (changed) li.append(renderChangedNote(field, "comment", c.text, takeStored));
    else if (mine.restored) li.append(renderDraftNote(field, takeStored));
    li.append(h("div", { class: "comment-actions" }, save, cancel));
    if (focusEdit) {
      focusEdit = false;
      queueMicrotask(() => ta.focus());
    }
    return li;
  }

  const own = c.by === ctx.memberId;
  const author = memberLabel(ctx.state, c.by, ctx.session.isRevoked);
  const meta = h("p", { class: "comment-meta" }, h("strong", { class: "comment-author" }, own ? `${author} (you)` : author));
  const time = h("time", { class: "comment-time", datetime: isoDateTime(c.at), title: formatDateTime(c.at) }, formatRelative(c.at, now));
  meta.append(" ", time);
  if (c.edited) meta.append(" ", h("span", { class: "comment-edited" }, "(edited)"));
  li.append(meta);

  const text = h("div", { class: "comment-text md" });
  text.append(renderMarkdown(c.text));
  li.append(text);

  if (ctx.editable && (own || ctx.session.role === "owner")) {
    const actions = h("div", { class: "comment-actions" });
    if (own) {
      const editBtn = h(
        "button",
        { type: "button", class: "comment-edit quiet-button", "data-focus-key": editButtonKey(c.commentId) },
        "Edit",
      );
      editBtn.addEventListener("click", () => {
        edit = openEdit(ctx, c.commentId, c.text);
        focusEdit = true;
        rerenderPanel();
      });
      actions.append(editBtn);
    }
    // The owner can delete any comment; authors delete their own (PROTOCOL.md §4.5 rule 12).
    const del = h("button", { type: "button", class: "comment-delete remove-button" }, "Delete");
    del.addEventListener("click", () => {
      void confirmDialog({
        title: "Delete this comment?",
        message: "The comment will be removed for everyone. This cannot be undone.",
        confirmLabel: "Delete comment",
        danger: true,
      }).then((ok) => {
        if (ok) void send(ctx, T_COMMENT_DELETED, { cardId: ctx.cardId, commentId: c.commentId });
      });
    });
    actions.append(del);
    li.append(actions);
  }
  return li;
}

// send posts one comment event and keeps a refusal message for the section's error line. onRefused
// runs first on a local refusal, so the section can put the draft back before the re-render.
async function send(
  ctx: CardSectionContext,
  type: string,
  data: Record<string, unknown>,
  onRefused?: () => void,
): Promise<boolean> {
  sectionError = null;
  const res = await ctx.session.send(type, data);
  if (!res.ok) {
    onRefused?.();
    sectionError = res.message;
    announceAlert(res.message); // spoken once here; the line itself is plain text (P2-FIX-27)
    rerenderPanel();
    return false;
  }
  return true;
}
