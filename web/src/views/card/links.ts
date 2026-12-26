// The links section of the card panel (P2-11, FR-CARD-05): the card's links as safe anchors
// (http and https only, PROTOCOL.md §4.3 "Link URL rule"), each with its host in muted text;
// editable sessions add and delete links. Read-only sessions see the anchors without controls.
import { h, textButton } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import { isLinkUrl, linkHost } from "../../model/links";
import { codePoints, trimAscii } from "../../model/validate";
import { MAX_LINK_TITLE, MAX_LINK_URL, T_LINK_ADDED, T_LINK_DELETED } from "../../model/types";
import type { CardLink } from "../../model/types";
import { newId } from "../../crypto/secrets";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { draftField, sectionSender } from "./send";
import { onEnter, onEscape } from "../../ui/keys";
import { focusAfterRender, onPanelClose, rerenderPanel } from "./panel-host";
import { clearDraft, getDraft } from "./drafts";

// The refusal messages and the typed text live in send.ts and drafts.ts.
const changes = sectionSender();
// The add form stands behind an "Add link" button (P2-FIX-50): most cards have no links, and two
// empty fields made every card longer. A card with a kept draft opens with the form (null: not
// decided yet).
let formOpen: boolean | null = null;

const URL_FIELD = "link-url";
const TITLE_FIELD = "link-title";

onPanelClose(() => {
  formOpen = null;
});

// renderLinksSection renders the card's links and, on editable sessions, the add form.
export function renderLinksSection(ctx: CardSectionContext): HTMLElement {
  formOpen ??= [URL_FIELD, TITLE_FIELD].some((field) => getDraft(ctx.session, ctx.cardId, field) !== undefined);
  const body: Node[] = [];

  if (ctx.card.links.length === 0) {
    if (!ctx.editable) body.push(h("p", "hint", "No links."));
  } else {
    const list = h("ul", "link-list");
    for (const l of ctx.card.links) list.append(renderLink(ctx, l));
    body.push(list);
  }

  if (ctx.editable) body.push(formOpen ? renderAddForm(ctx) : renderOpenButton(ctx));

  return renderSection("Links", ...body, changes.errorLine());
}

// renderOpenButton is the button that shows the add form and puts the cursor into it.
function renderOpenButton(ctx: CardSectionContext): HTMLElement {
  const open = textButton("+ Add link", "link-open muted-button", () => {
    formOpen = true;
    const form = renderAddForm(ctx);
    open.replaceWith(form);
    form.querySelector<HTMLElement>(".link-url-input")?.focus();
  }, "links:open");
  return open;
}

// renderLink renders one link: the anchor (title, or the URL when the title is empty); a link with
// a title has its host after it in muted text, a link without one shows its address once
// (P2-FIX-35). Editable sessions get a Delete button. The anchor is an <a> from
// createElement whose href is set only after the URL rule passed; an invalid stored URL (which
// validation keeps out of state) renders as plain text, never as a link.
function renderLink(ctx: CardSectionContext, l: CardLink): HTMLElement {
  const li = h("li", "link-item");
  const label = l.title !== "" ? l.title : l.url;
  if (!isLinkUrl(l.url)) {
    li.append(h("span", "link-text", label));
    return li;
  }
  li.append(h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer nofollow", class: "link-anchor" }, label));
  if (l.title !== "") li.append(h("span", "link-host", linkHost(l.url)));
  if (ctx.editable) {
    const del = textButton("Delete", "link-delete remove-button", () => {
      void changes.send(ctx, T_LINK_DELETED, { linkId: l.linkId });
    }, `links:delete:${l.linkId}`, `Delete link ${l.title !== "" ? l.title : linkHost(l.url)}`);
    li.append(del);
  }
  return li;
}

// renderAddForm renders the URL and Title inputs with the Add link button. Local refusals show a
// message and send nothing; on success both fields clear and the URL field keeps the focus.
function renderAddForm(ctx: CardSectionContext): HTMLElement {
  const form = h("div", "link-form panel-form");
  const url = draftField(ctx, URL_FIELD, "input", {
    type: "url",
    inputmode: "url",
    class: "link-url-input",
    "aria-label": "URL",
    placeholder: "https://example.com",
    "data-focus-key": "links:url",
  });
  const title = draftField(ctx, TITLE_FIELD, "input", {
    type: "text",
    class: "link-title-input",
    "aria-label": "Title (optional)",
    placeholder: "Title (optional)",
    "data-focus-key": "links:title",
  });
  // Built from the kept message on every render; typing in either field clears it.
  const err = fieldError(changes.form, url, title);
  const aboutUrl = (): boolean => changes.form.message !== "" && !changes.form.message.includes("for the title");

  const submit = (): void => {
    if (add.disabled) return;
    const address = trimAscii(url.value);
    const name = trimAscii(title.value);
    const refusal =
      address === "" ? "Enter a link."
      : codePoints(address) > MAX_LINK_URL ? "This link is too long."
      : !isLinkUrl(url.value) ? "Links must start with http:// or https://."
      : codePoints(name) > MAX_LINK_TITLE ? "Use at most 200 characters for the title."
      : "";
    err.show(refusal);
    if (refusal !== "") {
      const field = aboutUrl() ? url : title;
      field.after(err.el);
      field.focus();
      return;
    }
    void changes.sendForm(ctx, add, { [URL_FIELD]: url, [TITLE_FIELD]: title }, T_LINK_ADDED, { linkId: newId(8), url: address, title: name }, () => {
      formOpen = true;
    });
  };
  const add = textButton("Add link", "link-add-button", submit);
  onEnter(url, submit);
  onEnter(title, submit);

  // Escape leaves the form and not the card; what was typed stays as a draft, as in every editor of
  // the panel (P2-FIX-31). Cancel gives it up.
  const leave = (): void => {
    formOpen = false;
    changes.form.message = "";
    focusAfterRender("links:open");
    rerenderPanel();
  };
  onEscape(form, leave);
  const cancel = textButton("Cancel", "link-cancel secondary-button", () => {
    clearDraft(ctx.session, ctx.cardId, URL_FIELD);
    clearDraft(ctx.session, ctx.cardId, TITLE_FIELD);
    leave();
  }, "links:cancel");

  // The error line stands under the field it is about, then the buttons (P2-FIX-28, P2-FIX-50).
  form.append(url, title, err.el, h("div", "card-panel-actions", add, cancel));
  if (aboutUrl()) url.after(err.el);
  return form;
}
