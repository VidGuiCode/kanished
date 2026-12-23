// "Rooms on this device" on the start page (FR-UI-01, P2-03): the rooms this browser remembers
// (device/rooms.ts), each opening with one click and removable after a confirm. The stored link
// holds the room key, so a muted line under the list says who can open these rooms.
import { listRooms, removeRoom, storageAvailable } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { h } from "../ui/dom";
import { confirmDialog } from "../ui/dialog";
import { renderEmpty } from "../ui/states";
import { formatDateTime, formatRelative } from "../ui/time";

const ROLE_BADGE: Record<DeviceRoom["role"], string> = { owner: "Owner", edit: "Can edit", view: "View only" };

// displayName is the room name, or "Unnamed room" when it is not known yet.
function displayName(r: DeviceRoom): string {
  return r.name === "" ? "Unnamed room" : r.name;
}

// renderDeviceRooms renders the list into container. o.now supplies the clock (tests), o.navigate
// is the router's navigate, o.onRemoved runs after a room left the list.
export function renderDeviceRooms(
  container: HTMLElement,
  o: { now: () => number; navigate: (path: string) => void; onRemoved?: () => void },
): void {
  const section = h("section", { class: "device-rooms" });
  section.append(h("h2", {}, "Rooms on this device"));
  container.append(section);

  if (!storageAvailable()) {
    section.append(
      h(
        "p",
        { class: "device-rooms-blocked" },
        "This browser does not let Kanished remember rooms (storage is blocked). Keep your links somewhere safe.",
      ),
    );
    return;
  }

  const rooms = listRooms();
  if (rooms.length === 0) {
    section.append(
      renderEmpty("No rooms on this device yet. Create one, or open a link someone shared with you."),
    );
    return;
  }

  const list = h("ul", { class: "device-rooms-list" });
  for (const r of rooms) {
    const li = h("li", { class: "device-rooms-item", "data-room-id": r.roomId });
    const open = h("button", { type: "button", class: "device-rooms-open" }, displayName(r));
    open.addEventListener("click", () => o.navigate(`/r/${r.roomId}`));
    const badge = h("span", { class: `role-badge role-${r.role}` }, ROLE_BADGE[r.role]);
    const opened = h("span", { class: "device-rooms-opened", title: formatDateTime(r.lastOpenedAt) }, `Opened ${formatRelative(r.lastOpenedAt, o.now())}`);
    const remove = h(
      "button",
      { type: "button", class: "device-rooms-remove", "aria-label": `Remove ${displayName(r)} from this device` },
      "Remove",
    );
    remove.addEventListener("click", () => {
      void onRemove(r, section, o);
    });
    li.append(open, badge, opened, remove);
    list.append(li);
  }
  section.append(list);
  section.append(h("p", { class: "hint" }, "Anyone who uses this browser profile can open these rooms."));
}

// onRemove asks first, then removes the record and re-renders the section.
async function onRemove(
  r: DeviceRoom,
  section: HTMLElement,
  o: { now: () => number; navigate: (path: string) => void; onRemoved?: () => void },
): Promise<void> {
  const name = displayName(r);
  let message = `You will need the link to open “${name}” again. The room itself is not deleted.`;
  if (r.role === "owner" && !r.ownerKeySaved) {
    message += " You have not saved the owner key. Without it you can no longer manage this room.";
  }
  const ok = await confirmDialog({ title: "Remove from this device?", message, confirmLabel: "Remove", danger: true });
  if (!ok) return;
  if (!removeRoom(r.roomId)) {
    const err = h("p", { class: "field-error", role: "alert" }, "Could not update this browser's storage.");
    section.append(err);
    return;
  }
  const parent = section.parentElement;
  const at = Array.from(section.querySelectorAll(".device-rooms-item")).findIndex((li) => li.getAttribute("data-room-id") === r.roomId);
  section.remove();
  if (parent !== null) {
    renderDeviceRooms(parent, o);
    // The row with the focus is gone: go on with the row that took its place.
    const rows = parent.querySelectorAll<HTMLElement>(".device-rooms-open");
    rows[Math.min(Math.max(at, 0), rows.length - 1)]?.focus();
  }
  o.onRemoved?.();
}
