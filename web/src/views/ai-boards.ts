// The boards an AI app may use, and the form that opens some of them to it (P3-19, P3-08c, FR-TOKEN-01/05).
// The API tokens page (views/ai-access.ts) and the page an AI app sends a person to use the same list and the
// same form, so the choices, the warning and the messages are the same on both.
//
// The form makes nothing itself: send() of the page does the work and says what went wrong.
import { messageFor } from "../api/messages";
import { mayAllow } from "../device/ai";
import type { AiAccess, AiAppBoard, AiFailure } from "../device/ai";
import { listRooms } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { announce, announceAlert } from "../ui/announce";
import { h, nextId, textButton } from "../ui/dom";
import type { Child } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { nothingFocused } from "../ui/focus-keep";
import { formatDate, formatRelative } from "../ui/time";

// The trade-off stands on the page before anything is connected (FR-TOKEN-05).
export const AI_TRADE_OFF =
  "With the private bridge, your key stays on your computer. With sign-in or a web token, the server can read the boards you select while the app works. It keeps no readable copy, but whoever runs the server could change that.";
export const AI_OWNER_ONLY = "Only the owner can allow this";
export const AI_MIX_WARNING =
  "Text on one board can lead the AI app to copy things from your other boards into a board it can edit.";

// Choice is what a board's list box says. "unknown" is a board this browser could not check.
export type Choice = AiAccess | "none" | "unknown";
export const RIGHTS = { none: "No access", read: "Read", edit: "Read and edit" };

export const CONNECTING = "Connecting…";

// Trying the form again cannot help with these: the person has to change something first.
const CHANGE_FIRST = ["ai_no_board", "ai_boards_full", "ai_full", "ai_not_owner"];

// aiRooms lists the boards of this browser on this server: the open board first, then those the person
// owns, then the others, each group as it was last opened. here is the room id of the open board.
export function aiRooms(here?: string): DeviceRoom[] {
  const rank = (r: DeviceRoom): number => (r.roomId === here ? 0 : mayAllow(r) ? 1 : 2);
  return listRooms()
    .filter((r) => r.host === location.origin)
    .sort((a, b) => rank(a) - rank(b));
}

export type Board = { roomId: string; name: string; choice: Choice; may: boolean; status: AiAppBoard["status"] | "new"; message?: string };

// boardNames lists boards in a sentence, each once, and tells those of the same name apart.
export function boardNames(boards: readonly { roomId: string; name: string }[]): string {
  return [...new Map(boards.map((b) => [b.roomId, b])).values()].map((b) => {
    const mark = tellApart(b, boards);
    return `“${b.name || "Unnamed board"}”${mark && ` (${mark})`}`;
  }).join(", ");
}

// tellApart returns what tells a board from others with the same name in the list boards or in this browser: when it
// was opened, as in the list of the start page, and the id that the AI app names (list_boards, PROTOCOL.md §11.1).
// It is "" when no other board has the name.
export function tellApart(b: { roomId: string; name: string }, boards: readonly { roomId: string; name: string }[]): string {
  const plain = (name: string): string => name.trim().toLowerCase();
  const rooms = aiRooms();
  if (![...rooms, ...boards].some((x) => x.roomId !== b.roomId && plain(x.name) === plain(b.name))) return "";
  const at = rooms.find((r) => r.roomId === b.roomId)?.lastOpenedAt ?? 0;
  return `${at > 0 ? `Opened ${formatRelative(at, Date.now())}, ` : ""}id ${b.roomId}`;
}

// lastUsedText says when an app was used last. day is "YYYY-MM-DD".
export function lastUsedText(day: string | null): string {
  return day === null ? "Not used yet" : `Last used: ${formatDate(Date.parse(`${day}T12:00:00`))}`;
}

// choiceOf is a board nothing was chosen for yet.
export function choiceOf(r: DeviceRoom): Board {
  return { roomId: r.roomId, name: r.name, choice: "none", may: mayAllow(r), status: "new" };
}

export interface Row {
  el: HTMLElement;
  roomId: string;
  choice(): Choice;
  set(choice: Choice): void;
  note(text: string, error?: boolean, retry?: () => void, label?: string): void;
  focus(): void;
}

// boardRow is one board with its list box. A person who does not own the board can only take the
// access away, when there is some.
function boardRow(id: string, here: string | undefined, b: Board, mark: string, onPick: (row: Row) => void): Row {
  const rowId = nextId(id);
  const shown = b.roomId === here ? "This board" : b.name || "Unnamed board";
  const select = h("select", { id: rowId, class: "ai-access-select", "data-focus-key": `${id}:${b.roomId}` });
  const unknown = h("option", { value: "unknown", disabled: true, hidden: true }, "Not known");
  const options = new Map(Object.entries(RIGHTS).map(([value, text]) => [value, h("option", { value }, text)]));
  select.append(...options.values());
  const rest = b.may ? "" : AI_OWNER_ONLY; // what stands there when nothing happens
  const note = h("span", { id: `${rowId}-note`, class: "ai-row-note" }, b.message ?? rest);
  const place = (choice: Choice): void => {
    // It is no choice of the person: some phones list a hidden option too.
    if (choice === "unknown") select.prepend(unknown);
    else unknown.remove();
    select.value = choice;
    if (b.may) return;
    for (const [value, option] of options) option.disabled = value !== "none" && value !== choice;
    select.disabled = choice === "none";
  };
  place(b.choice);
  select.setAttribute("aria-describedby", note.id);
  const row: Row = {
    el: h(
      "div",
      { class: b.may ? "ai-row" : "ai-row is-disabled", "data-room-id": b.roomId },
      h("label", { class: "ai-row-name", for: rowId }, shown, mark !== "" && h("span", "ai-row-mark", mark)),
      select,
      note,
    ),
    roomId: b.roomId,
    choice: () => select.value as Choice,
    set: place,
    note: (text, error = false, retry, label = "Try again") => {
      note.classList.toggle("is-error", error);
      note.replaceChildren(text || rest);
      if (!retry) return;
      // The key of the list box: when the rows are made new, the focus stays in this row.
      note.append(textButton(label, "retry-button", () => {
        select.focus();
        retry();
      }, `${id}:${b.roomId}`, `${label}: ${shown}`));
    },
    // Safari forgets the scrolling of a focus when the page grew above it in the same task (the message). The
    // margin of the list box has room for that message.
    focus: () => {
      select.scrollIntoView?.({ block: "nearest" });
      select.focus();
    },
  };
  select.addEventListener("change", () => onPick(row));
  return row;
}

// boardPicker shows the open board, the other boards behind one line, and the warning. Without an open board
// all stand in the list. id begins the ids of the rows, word is what the line calls the boards with access.
export function boardPicker(id: string, here: string | undefined, boards: Board[], word: "open" | "chosen", onPick: (row: Row) => void, opened = false) {
  const warning = h("p", { class: "ai-warning", hidden: true }, AI_MIX_WARNING);
  const count = h("span", "ai-others-count");
  const rows: Row[] = [];
  const update = (): void => {
    const has = (r: Row): boolean => r.choice() !== "none";
    const n = rows.filter((r) => has(r) && r.roomId !== here).length;
    count.textContent = n === 0 ? `none ${word}` : `${n} ${word}`;
    const mixed = rows.filter(has).length > 1 && rows.some((r) => r.choice() === "edit");
    if (mixed && warning.hidden) announce(AI_MIX_WARNING);
    warning.hidden = !mixed;
  };
  const el = h("div", "ai-boards");
  const others = h("div", "fold-body");
  for (const b of boards) {
    const row = boardRow(id, here, b, tellApart(b, boards), (r) => {
      update();
      onPick(r);
    });
    rows.push(row);
    (here === undefined || b.roomId === here ? el : others).append(row.el);
  }
  const fold = h("details", { class: "fold ai-others", open: opened }, h("summary", { "data-focus-key": `${id}:others` }, "Other boards ", count), others);
  if (others.childElementCount > 0) el.append(fold);
  el.append(warning);
  if (rows.length === 0) el.prepend(h("p", "ai-row-note", AI_OWNER_ONLY));
  warning.hidden = false; // the first look says nothing aloud
  update();
  return {
    el,
    update,
    isOpen: () => fold.open,
    focus: () => {
      const row = rows.find((r) => !r.el.classList.contains("is-disabled")) ?? rows[0];
      if (row?.el.closest("details")) fold.open = true;
      row?.focus();
    },
    chosen: () => rows.flatMap((r) => (r.choice() === "read" || r.choice() === "edit" ? [{ roomId: r.roomId, access: r.choice() as AiAccess }] : [])),
    clearErrors: () => {
      for (const r of rows) r.note("");
    },
    // showError puts a message at the row of a board and returns the row, if there is one.
    showError: (roomId: string | undefined, message: string): Row | undefined => {
      const row = rows.find((r) => r.roomId === roomId);
      if (row?.el.closest("details")) fold.open = true;
      row?.note(message, true);
      return row;
    },
  };
}

// ChosenBoard is a board the person opens to the app.
export type ChosenBoard = { roomId: string; access: AiAccess };

export interface ConnectForm {
  el: HTMLElement;
  submit(): void; // what Connect does
}

// connectForm is the form: title, head, the boards (each at "No access"), foot, the error line, Connect and
// Cancel. While send() runs, everything is locked. send() returns null when the page goes on by itself, and a
// failure otherwise, which the form shows at its board or in the error line; the button then reads "Try again"
// where that can help. The list can be longer than the screen, so the focus goes where the message stands.
// keep: something was made already, so the choice stays locked and only the two buttons work; Try again calls
// send() again with the same boards.
export function connectForm(o: {
  id: string; // begins the ids of the rows
  here?: string; // the room id of the open board
  title: HTMLElement;
  head?: Child[];
  foot?: Child[];
  lock?(on: boolean): void; // the page's own fields in head
  check?(): boolean; // false: one of these fields has an error and shows it
  ask?(): Promise<boolean>; // a last question before anything is sent; false: the person does not want to
  send(boards: ChosenBoard[]): Promise<(AiFailure & { keep?: boolean }) | null>;
  cancel(): void;
}): ConnectForm {
  let busy = false;
  const choices = aiRooms(o.here).map(choiceOf);
  const error = fieldError({ message: "" });
  const pick = (): void => {
    error.clear();
    if (!busy) connect.textContent = "Connect";
  };
  // When the person cannot open this board, the boards that they can open are in view at once.
  const picker = boardPicker(o.id, o.here, choices, "chosen", pick, !choices.some((b) => b.roomId === o.here && b.may));
  const submit = async (): Promise<void> => {
    if (busy) return;
    error.clear();
    picker.clearErrors();
    if (o.check?.() === false) return;
    const boards = picker.chosen();
    if (boards.length === 0) {
      picker.el.before(error.el);
      error.show(messageFor("ai_no_board"));
      picker.focus();
      return;
    }
    if (o.ask && !(await o.ask())) return;
    const lock = (on: boolean, keep = on): void => {
      busy = connect.disabled = cancel.disabled = on;
      fields.disabled = keep;
      o.lock?.(keep);
    };
    lock(true);
    connect.textContent = CONNECTING;
    announce(CONNECTING);
    const failed = await o.send(boards);
    if (failed === null) return;
    lock(false, failed.keep);
    connect.textContent = CHANGE_FIRST.includes(failed.code) ? "Connect" : "Try again";
    const row = picker.showError(failed.roomId, failed.message);
    if (!row) {
      actions.before(error.el);
      error.show(failed.message);
    } else announceAlert(failed.message);
    if (nothingFocused() || document.activeElement === connect) (row ?? connect).focus();
  };
  const connect = textButton("Connect", "ai-submit", () => void submit());
  const cancel = textButton("Cancel", "ai-cancel secondary-button", () => o.cancel());
  const fields = h("fieldset", "token-choice", h("legend", "field-label", "What may it do?"), picker.el);
  const actions = h("div", "ai-actions", connect, cancel);
  const el = h(
    "section",
    { class: "token-form ai-form", "aria-labelledby": o.title.id },
    o.title,
    ...(o.head ?? []),
    fields,
    ...(o.foot ?? []),
    error.el,
    actions,
  );
  return { el, submit: () => void submit() };
}
