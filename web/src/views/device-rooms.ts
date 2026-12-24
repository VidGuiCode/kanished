// "Rooms on this device" on the start page (FR-UI-01, P2-03): the rooms this browser remembers
// (device/rooms.ts), each opening with one click and removable after a confirm. The stored link
// holds the room key, so a muted line under the list says who can open these rooms.
//
// With a personal code in use the list is "My boards" (FR-CODE). The way to the page of the code, and what is not
// saved, stand beside the heading; what needs an answer stands above the list, where a person with many boards sees
// it. Without a code the ways to save one for all boards and to enter one are under the list. The section follows
// the state of the code and the rooms, which a sync or another tab can change while the page is open.
//
// Of many boards the page shows the ones opened last, and a button for the others: on a phone the form to create
// a room stands under the list.
import { codeState, stopCode, watchMyBoards } from "../device/my-boards";
import type { CodeState } from "../device/my-boards";
import { messageFor } from "../api/messages";
import { listRooms, removeRoom, storageAvailable } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { h, textButton } from "../ui/dom";
import { captureFocus, nothingFocused, restoreFocus } from "../ui/focus-keep";
import { renderHold } from "../ui/render-hold";
import { renderEmpty } from "../ui/states";
import { formatDateTime, formatRelative } from "../ui/time";
import { showToast } from "../ui/toast";
import { codeNotice, renderCodeProblem, renderCodeSaving } from "./code-notice";
import { countWords } from "./online";
import { askRemoveRoom, onlyHere } from "./remove-room";
import { openSaveCode } from "./save-code";

const FEW = 8; // so many boards show before the others are asked for
const ROLE_BADGE: Record<DeviceRoom["role"], string> = { owner: "Owner", edit: "Can edit", view: "View only" };

// displayName is the room name, or "Unnamed room" when it is not known yet.
function displayName(r: DeviceRoom): string {
  return r.name || "Unnamed room";
}

// renderDeviceRooms renders the list into container. o.now supplies the clock (tests), o.navigate
// is the router's navigate, o.onChanged runs after the list was drawn again.
export function renderDeviceRooms(
  container: HTMLElement,
  o: { now: () => number; navigate: (path: string) => void; onChanged?: () => void },
): void {
  const section = h("section", { class: "device-rooms" });
  container.append(section);
  let seen = ""; // what the section shows
  let showsAll = false;
  const look = (): string => JSON.stringify([codeState(), listRooms()]);
  const hold = renderHold(section, () => update(), { press: true });
  const stop = watchMyBoards(() => update());

  function update(): void {
    if (!section.isConnected) {
      stop();
      hold.destroy();
      return;
    }
    if (look() === seen || hold.skip()) return;
    redraw();
  }

  function redraw(): void {
    const focus = captureFocus(section);
    const hadFocus = section.contains(document.activeElement);
    draw();
    o.onChanged?.();
    restoreFocus(section, focus);
    if (hadFocus && nothingFocused()) section.querySelector("h2")?.focus({ preventScroll: true });
  }

  // The two buttons keep their key when they change their words, so the focus stays when a code was saved.
  const save = (text: string): HTMLElement => button(text, "code:save", () => openSaveCode());
  const openCode = (): void => o.navigate("/my-boards");
  const toCode = (text: string, key: string): HTMLElement => button(text, key, openCode);

  // forget puts the news of a list that has ended away.
  async function forget(id: string): Promise<void> {
    const r = await stopCode(id, { evenUnsent: true });
    showToast(r.ok ? { text: messageFor("code_off") } : { text: r.message, alert: true });
  }

  // codeNews returns what the heading says about the code: a mark like the one on a board. "Not saved" shows the
  // code at once, the others lead to the page that explains them.
  function codeNews({ saved, changing, refused }: CodeState): HTMLElement | null {
    const text = !saved ? "Not saved" : changing ? "Your new code is not confirmed yet" : refused !== null ? "Your last new code does not work" : "";
    if (text === "") return null;
    // The mark is gone when the code was saved.
    const onClosed = (): void => {
      if (nothingFocused()) section.querySelector<HTMLElement>(".device-rooms-head button")?.focus();
    };
    const open = textButton(text, "key-chip-open", saved ? openCode : () => openSaveCode({ onClosed }), "code:news");
    open.prepend(h("span", { class: "dot-ember", "aria-hidden": "true" }));
    return h("span", { class: "key-chip" }, open);
  }

  // codeParts returns what stands above and what stands under the list.
  function codeParts({ id, state, problem }: CodeState, hasBoards: boolean): (HTMLElement | null)[][] {
    if (state === "ended") {
      const ways = h(
        "div",
        { class: "code-actions" },
        toCode("Enter my new code", "code:enter"),
        hasBoards ? save("Save my boards with a new code") : null,
        button("Go on without a code", "code:forget", () => void forget(id)),
      );
      return [[codeNotice(`${messageFor("code_ended")} Your boards are still in this browser.`, ways)], []];
    }
    if (state === "on") return [[problem === null ? null : renderCodeProblem(problem)], []];
    if (problem?.code === "list_newer") return [[renderCodeProblem(problem)], []];
    const canSave = state === "off" && hasBoards;
    return [
      [state === "pending" ? renderCodeSaving(problem) : problem === null ? null : codeNotice(problem.message)],
      [
        h("div", { class: "code-actions" }, canSave ? save("Save one code for all your boards") : null, toCode("Enter my code", "code:enter")),
        canSave
          ? h("p", { class: "hint" }, "One code opens your boards on your phone and in any other browser. No sign-up.")
          : state === "off" ? h("p", { class: "hint" }, "Do you have a personal code from another device? Enter it to open your boards here.") : null,
      ],
    ];
  }

  function draw(): void {
    seen = look();
    const s = codeState();
    const isMine = s.state === "on";
    const heading = h("h2", { tabindex: "-1" }, isMine ? "My boards" : "Rooms on this device");
    if (!storageAvailable()) {
      section.replaceChildren(
        heading,
        h(
          "p",
          { class: "device-rooms-blocked" },
          "This browser does not let Kanished remember rooms (storage is blocked). Keep your links somewhere safe.",
        ),
      );
      return;
    }
    const rooms = listRooms();
    const hasBoards = rooms.some((r) => r.host === location.origin);
    const isHere = onlyHere(s);
    const [above = [], below = []] = codeParts(s, hasBoards);
    const shown = showsAll || rooms.length <= FEW ? rooms : rooms.slice(0, FEW);
    const parts = [
      isMine ? h("div", { class: "device-rooms-head" }, heading, toCode("Your code", "code:save"), codeNews(s)) : heading,
      h("div", { class: "code-above" }, ...above),
      ...(rooms.length === 0
        ? [renderEmpty(`${isMine ? "No boards here" : "No rooms on this device"} yet. Create one, or open a link someone shared with you.`)]
        : [
            h("ul", { class: "device-rooms-list" }, ...shown.map((r) => row(r, isHere(r), isMine))),
            ...more(rooms.length, isMine ? rooms.slice(shown.length).filter(isHere).length : 0),
            h("p", { class: "hint" }, isMine ? "Anyone who uses this browser can open these boards." : "Anyone who uses this browser profile can open these rooms."),
          ]),
      ...below,
    ];
    section.replaceChildren(...parts.filter((p) => p !== null));
  }

  // more returns the button for the boards that do not show. alone: how many of them are not in the person's list,
  // which their rows would say.
  function more(all: number, alone: number): HTMLElement[] {
    if (showsAll || all <= FEW) return [];
    const showAll = (): void => {
      showsAll = true;
      redraw();
      section.querySelectorAll<HTMLElement>(".device-rooms-open")[FEW]?.focus();
    };
    const open = textButton(`Show all ${all} boards`, "muted-button device-rooms-all", showAll, "rooms:all");
    return alone === 0 ? [open] : [open, h("p", { class: "hint" }, `${countWords(alone, "more board")} here ${alone === 1 ? "is" : "are"} not in your list.`)];
  }

  function row(r: DeviceRoom, here: boolean, isMine: boolean): HTMLElement {
    const name = displayName(r);
    const open = textButton(name, "device-rooms-open", () => o.navigate(`/r/${r.roomId}`), `open:${r.roomId}`);
    const badge = h("span", { class: `role-badge role-${r.role}` }, ROLE_BADGE[r.role]);
    const opened = h(
      "span",
      { class: "device-rooms-opened", title: r.lastOpenedAt > 0 && formatDateTime(r.lastOpenedAt) },
      r.lastOpenedAt > 0 ? `Opened ${formatRelative(r.lastOpenedAt, o.now())}` : "Not opened here yet",
    );
    const alone = here && isMine ? h("span", { class: "role-badge device-rooms-alone" }, "Not in your list") : null;
    const label = `Remove ${name} from ${here ? "this device" : "my boards"}`;
    const remove = textButton("Remove", "device-rooms-remove", () => void onRemove(r), `remove:${r.roomId}`);
    remove.setAttribute("aria-label", label);
    return h("li", { class: "device-rooms-item", "data-room-id": r.roomId }, open, badge, opened, alone, remove);
  }

  // onRemove asks first, then removes the record and draws the section again.
  async function onRemove(r: DeviceRoom): Promise<void> {
    if (!(await askRemoveRoom(r, () => onlyHere()(r)))) return;
    const at = listRooms().findIndex((x) => x.roomId === r.roomId);
    if (!removeRoom(r.roomId)) {
      section.append(h("p", { class: "field-error", role: "alert" }, "Could not update this browser's storage."));
      return;
    }
    if (!section.isConnected) return;
    redraw();
    // The row with the focus is gone: go on with the row that took its place.
    const rows = section.querySelectorAll<HTMLElement>(".device-rooms-open");
    rows[Math.min(Math.max(at, 0), rows.length - 1)]?.focus();
  }

  draw();
}

const button = (text: string, key: string, click: () => void): HTMLElement => textButton(text, "secondary-button", click, key);
