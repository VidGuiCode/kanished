// The comments section of the card panel (P2-07, FR-CARD-03/FR-CARD-13): a thread of Markdown
// comments, oldest first, each with its author and time. Authors edit and delete their own
// comments; the owner can delete any. Read-only sessions see the thread without controls.
import { confirmDialog } from "../../ui/dialog";
import { h, textButton } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import { formatDateTime, formatRelative, isoDateTime } from "../../ui/time";
import { renderMarkdown } from "../../markdown/render";
import { memberLabel } from "../../model/derived";
import { T_COMMENT_ADDED, T_COMMENT_DELETED, T_COMMENT_EDITED } from "../../model/types";
import type { Comment } from "../../model/types";
import { newId } from "../../crypto/secrets";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { draftField, sectionSender } from "./send";
import { onEnter, withCtrl } from "../../ui/keys";
import { checkText } from "../../ui/text";
import type { TextCheck } from "../../ui/text";
import { entryEditor } from "./editor";

const MAX_TEXT = 5000; // code points (PROTOCOL.md §4.3)

// The refusal messages and the typed text live in send.ts and drafts.ts.
const changes = sectionSender();

// The text is saved as it was typed, with its spaces.
const checkComment = (value: string): TextCheck => {
  const c = checkText(value, MAX_TEXT, true, "Write something first.", "Use at most 5000 characters.");
  return c.ok ? { ok: true, value } : c;
};

const editButtonKey = (commentId: string): string => `comments:editbtn:${commentId}`;

const editor = entryEditor({
  name: "comment",
  what: "comment",
  label: "Edit comment",
  rows: 3,
  key: "comments:edit:",
  actions: "comment-actions",
  opener: editButtonKey,
  entries: (card) => card.comments.map((c) => ({ id: c.commentId, text: c.text })),
  save: (ctx, commentId, text, giveBack) => void changes.send(ctx, T_COMMENT_EDITED, { commentId, text }, giveBack),
  check: checkComment,
  saves: withCtrl,
});

// renderCommentsSection renders the card's comment thread and, on editable sessions, the add form.
// now is the clock used for the relative times; the panel refreshes them every 60 s.
export function renderCommentsSection(ctx: CardSectionContext, now: () => number): HTMLElement {
  const comments = ctx.card.comments;
  editor.start(ctx);
  const body: Node[] = [];

  if (comments.length === 0 && !editor.isOpen()) {
    body.push(h("p", "hint", "No comments yet."));
  }

  const list = h("ul", "comment-list");
  for (const c of comments) list.append(renderComment(ctx, c, now()));
  body.push(list);

  // Add form (editable sessions only).
  if (ctx.editable) {
    const ta = draftField(ctx, "comment-add", "textarea", {
      class: "comment-add-input",
      id: "comment-add-input",
      rows: 3,
      "aria-label": "Add a comment",
      "data-focus-key": "comments:add",
      placeholder: "Write a comment…",
    });
    const err = fieldError(changes.form, ta);
    const submit = (): void => {
      if (add.disabled) return;
      const c = checkComment(ta.value);
      if (!c.ok) {
        err.show(c.message);
        ta.focus();
        return;
      }
      err.clear();
      void changes.sendForm(ctx, add, { "comment-add": ta }, T_COMMENT_ADDED, { commentId: newId(8), text: c.value });
    };
    const add = textButton("Comment", "comment-add-button", submit);
    onEnter(ta, submit, withCtrl);
    body.push(h("div", "comment-add panel-form", h("label", { class: "field-label", for: "comment-add-input" }, "Add a comment"), ta, err.el, add));
  }

  return renderSection(`Comments (${comments.length})`, ...body, changes.errorLine());
}

// renderComment renders one comment: author, time, "(edited)", the Markdown body and, when
// allowed, the Edit and Delete buttons (or the edit form while being edited).
function renderComment(ctx: CardSectionContext, c: Comment, now: number): HTMLElement {
  const li = h("li", { class: "comment", "data-comment-id": c.commentId });

  if (ctx.editable && editor.isOpen(c.commentId)) {
    editor.fill(li, ctx, c.commentId);
    return li;
  }

  const own = c.by === ctx.memberId;
  const author = memberLabel(ctx.state, c.by, ctx.session.isRevoked);
  const meta = h("p", "comment-meta", h("strong", "comment-author", own ? `${author} (you)` : author));
  const time = h("time", { class: "comment-time", datetime: isoDateTime(c.at), title: formatDateTime(c.at) }, formatRelative(c.at, now));
  meta.append(" ", time);
  if (c.edited) meta.append(" ", "(edited)");
  li.append(meta);

  const text = h("div", "comment-text md");
  text.append(renderMarkdown(c.text));
  li.append(text);

  if (ctx.editable && (own || ctx.session.role === "owner")) {
    const actions = h("div", "comment-actions");
    if (own) {
      actions.append(textButton("Edit", "comment-edit quiet-button", () => editor.open(ctx, c.commentId), editButtonKey(c.commentId)));
    }
    // The owner can delete any comment; authors delete their own (PROTOCOL.md §4.5 rule 12).
    const del = textButton("Delete", "comment-delete remove-button", () => {
      void confirmDialog({
        title: "Delete this comment?",
        message: "The comment will be removed for everyone. This cannot be undone.",
        confirmLabel: "Delete comment",
        danger: true,
      }).then((ok) => {
        if (ok) void changes.send(ctx, T_COMMENT_DELETED, { commentId: c.commentId });
      });
    });
    actions.append(del);
    li.append(actions);
  }
  return li;
}
