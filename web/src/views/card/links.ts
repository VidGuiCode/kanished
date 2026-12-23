// The links section of the card panel (P2-11, FR-CARD-05): the card's links as safe anchors
// (http and https only, PROTOCOL.md §4.3 "Link URL rule"), each with its host in muted text;
// editable sessions add and delete links. Read-only sessions see the anchors without controls.
import { announceAlert } from "../../ui/announce";
import { h } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import { isLinkUrl, linkHost } from "../../model/links";
import { codePoints, trimAscii } from "../../model/validate";
import { MAX_LINK_TITLE, MAX_LINK_URL, T_LINK_ADDED, T_LINK_DELETED } from "../../model/types";
import type { CardLink } from "../../model/types";
import { newId } from "../../crypto/secrets";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { focusAfterRender, onPanelClose, rerenderPanel } from "./panel-host";
import { clearDraft, getDraft, setDraft } from "./drafts";

// The panel is the only place links are edited and there is at most one panel (card-panel.ts), so
// the section keeps the add form's own error message (P2-FIX-21: it must outlive a re-render) and
// the last refusal message here. Both are reset when another card's section renders or the panel
// closes. What was typed into the two fields is a draft of the card in card/drafts.ts and
// outlives the panel (P2-FIX-31).
const formError = { message: "" };
let sectionError: string | null = null;
let stateCardId = "";
// The add form stands behind an "Add link" button (P2-FIX-50): most cards have no links, and two
// empty fields made every card longer. A card with a kept draft opens with the form.
let formOpen = false;

const URL_FIELD = "link-url";
const TITLE_FIELD = "link-title";

// Closing the panel drops the messages (P2-FIX-04a); the typed text stays as a draft.
onPanelClose(() => {
  formError.message = "";
  sectionError = null;
  stateCardId = "";
});

// renderLinksSection renders the card's links and, on editable sessions, the add form.
export function renderLinksSection(ctx: CardSectionContext): HTMLElement {
  if (stateCardId !== ctx.cardId) {
    stateCardId = ctx.cardId;
    formError.message = "";
    sectionError = null;
    formOpen = hasDraft(ctx);
  }
  const body: Node[] = [];

  if (ctx.card.links.length === 0) {
    if (!ctx.editable) body.push(h("p", { class: "hint" }, "No links."));
  } else {
    const list = h("ul", { class: "link-list" });
    for (const l of ctx.card.links) list.append(renderLink(ctx, l));
    body.push(list);
  }

  if (ctx.editable) body.push(formOpen ? renderAddForm(ctx) : renderOpenButton(ctx));

  if (sectionError !== null) {
    body.push(h("p", { class: "field-error" }, sectionError));
  }

  return renderSection("Links", ...body);
}

function hasDraft(ctx: CardSectionContext): boolean {
  return [URL_FIELD, TITLE_FIELD].some((field) => (getDraft(ctx.session, ctx.cardId, field) ?? "") !== "");
}

// renderOpenButton is the button that shows the add form and puts the cursor into it.
function renderOpenButton(ctx: CardSectionContext): HTMLElement {
  const open = h("button", { type: "button", class: "link-open muted-button", "data-focus-key": "links:open" }, "+ Add link");
  open.addEventListener("click", () => {
    formOpen = true;
    const form = renderAddForm(ctx);
    open.replaceWith(form);
    form.querySelector<HTMLElement>(".link-url-input")?.focus();
  });
  return open;
}

// renderLink renders one link: the anchor (title, or the URL when the title is empty); a link with
// a title has its host after it in muted text, a link without one shows its address once
// (P2-FIX-35). Editable sessions get a Delete button. The anchor is an <a> from
// createElement whose href is set only after the URL rule passed; an invalid stored URL (which
// validation keeps out of state) renders as plain text, never as a link.
function renderLink(ctx: CardSectionContext, l: CardLink): HTMLElement {
  const li = h("li", { class: "link-item" });
  const label = l.title !== "" ? l.title : l.url;
  if (!isLinkUrl(l.url)) {
    li.append(h("span", { class: "link-text" }, label));
    return li;
  }
  const a = document.createElement("a");
  a.href = l.url;
  a.setAttribute("target", "_blank");
  a.setAttribute("rel", "noopener noreferrer nofollow");
  a.setAttribute("class", "link-anchor");
  a.append(document.createTextNode(label));
  li.append(a);
  if (l.title !== "") li.append(h("span", { class: "link-host" }, linkHost(l.url)));
  if (ctx.editable) {
    const del = h(
      "button",
      {
        type: "button",
        class: "link-delete remove-button",
        "aria-label": `Delete link ${l.title !== "" ? l.title : linkHost(l.url)}`,
        "data-focus-key": `links:delete:${l.linkId}`,
      },
      "Delete",
    );
    del.addEventListener("click", () => {
      void send(ctx, T_LINK_DELETED, { cardId: ctx.cardId, linkId: l.linkId });
    });
    li.append(del);
  }
  return li;
}

// renderAddForm renders the URL and Title inputs with the Add link button. Local refusals show a
// message and send nothing; on success both fields clear and the URL field keeps the focus.
function renderAddForm(ctx: CardSectionContext): HTMLElement {
  const form = h("div", { class: "link-form panel-form" });
  const url = h("input", {
    type: "url",
    inputmode: "url",
    class: "link-url-input",
    "aria-label": "URL",
    placeholder: "https://example.com",
    "data-focus-key": "links:url",
  });
  url.value = getDraft(ctx.session, ctx.cardId, URL_FIELD) ?? "";
  const title = h("input", {
    type: "text",
    class: "link-title-input",
    "aria-label": "Title (optional)",
    placeholder: "Title (optional)",
    "data-focus-key": "links:title",
  });
  title.value = getDraft(ctx.session, ctx.cardId, TITLE_FIELD) ?? "";
  // Built from the kept message on every render; typing in either field clears it.
  const err = fieldError(formError, url, title);
  const aboutUrl = (): boolean => formError.message !== "" && !formError.message.includes("for the title");
  url.addEventListener("input", () => {
    setDraft(ctx.session, ctx.cardId, URL_FIELD, url.value);
  });
  title.addEventListener("input", () => {
    setDraft(ctx.session, ctx.cardId, TITLE_FIELD, title.value);
  });

  const add = h("button", { type: "button", class: "link-add-button" }, "Add link");
  const showErr = (text: string, focus: HTMLInputElement): void => {
    err.show(text);
    focus.after(err.el);
    focus.focus();
  };
  const submit = (): void => {
    if (add.disabled) return;
    const u = url.value;
    const t = title.value;
    if (trimAscii(u) === "") {
      showErr("Enter a link.", url);
      return;
    }
    if (!isLinkUrl(u)) {
      showErr(codePoints(trimAscii(u)) > MAX_LINK_URL ? "This link is too long." : "Links must start with http:// or https://.", url);
      return;
    }
    if (codePoints(trimAscii(t)) > MAX_LINK_TITLE) {
      showErr("Use at most 200 characters for the title.", title);
      return;
    }
    err.clear();
    const u0 = u;
    const t0 = t;
    add.disabled = true;
    url.value = "";
    title.value = "";
    clearDraft(ctx.session, ctx.cardId, URL_FIELD);
    clearDraft(ctx.session, ctx.cardId, TITLE_FIELD);
    void send(ctx, T_LINK_ADDED, { cardId: ctx.cardId, linkId: newId(8), url: trimAscii(u), title: trimAscii(t) }, () => {
      // A refused save gives both drafts back to the form (P2-FIX-04a).
      formOpen = true;
      if (getDraft(ctx.session, ctx.cardId, URL_FIELD) === undefined &&
          getDraft(ctx.session, ctx.cardId, TITLE_FIELD) === undefined) {
        setDraft(ctx.session, ctx.cardId, URL_FIELD, u0);
        setDraft(ctx.session, ctx.cardId, TITLE_FIELD, t0);
      }
    }).then((ok) => {
      add.disabled = false;
      if (!ok) return; // send kept a refusal message for the section
      // Success: the fields are cleared and the URL field keeps the focus.
      const again = document.querySelector<HTMLInputElement>(".card-panel .link-url-input");
      again?.focus();
    });
  };
  add.addEventListener("click", submit);
  url.addEventListener("keydown", (ev) => {
    if ((ev as KeyboardEvent).key === "Enter") submit();
  });
  title.addEventListener("keydown", (ev) => {
    if ((ev as KeyboardEvent).key === "Enter") submit();
  });

  // Escape leaves the form and not the card; what was typed stays as a draft, as in every editor of
  // the panel (P2-FIX-31).
  form.addEventListener("keydown", (ev) => {
    const ke = ev as KeyboardEvent;
    if (ke.key !== "Escape" || ke.defaultPrevented) return;
    ke.preventDefault();
    formOpen = false;
    formError.message = "";
    focusAfterRender("links:open");
    rerenderPanel();
  });

  // The error line stands under the field it is about, then the button (P2-FIX-28, P2-FIX-50).
  form.append(url, title, err.el, add);
  if (aboutUrl()) url.after(err.el);
  return form;
}

// send posts one link event and keeps a refusal message for the section's error line. onRefused runs
// first on a local refusal, so the section can put the drafts back before the re-render.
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
