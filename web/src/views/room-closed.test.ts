import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64u } from "../crypto/b64u";
import { formatLink } from "../crypto/link";
import { getRoom, saveRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { waitUntil } from "../testutil/wait";
import { renderRoomClosed } from "./room-closed";

const link = { host: location.origin, roomId: b64u(new Uint8Array(16).fill(3)), key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) };
const record: Omit<DeviceRoom, "link"> = {
  roomId: link.roomId,
  host: link.host,
  name: "Uni project",
  role: "edit",
  memberId: "BBBBBBBBBBB",
  memberName: "Ana",
  joined: true,
  ownerKeySaved: false,
  ownerKeyReminderOff: false,
  addedAt: 1,
  lastOpenedAt: 1,
};

describe("the page of a link that was replaced", () => {
  // The rooms of this browser each time the page is left, and where it goes.
  let left: [string, boolean][] = [];
  // go is the step that leave was asked for, until the test agrees to it.
  let go: (() => void) | null = null;

  beforeEach(() => {
    left = [];
    go = null;
    saveRoom({ ...record, link: formatLink(link) });
  });
  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  function press(button: string, asks: boolean): void {
    const root = document.createElement("div");
    document.body.append(root);
    renderRoomClosed(root, {
      code: "unauthorized",
      link,
      navigate: (path) => void left.push([path, getRoom(link.roomId) !== null]),
      onRetry: vi.fn(),
      ...(asks ? { leave: (step: () => void) => void (go = step) } : {}),
    });
    root.querySelector<HTMLElement>(button)?.click();
  }

  it("Remove from this device removes the record, and goes to the start page after that", async () => {
    press(".link-replaced-remove", false);
    await waitUntil(() => left.length === 1, "the start page");
    expect(left).toEqual([["/", false]]);
  });

  it("Back to start removes nothing", () => {
    press(".problem-back", false);
    expect(left).toEqual([["/", true]]);
  });

  it.each([[".link-replaced-remove", false], [".problem-back", true]])("%s asks before anything happens (P3-FIX-13)", async (button, stays) => {
    press(button, true);
    await new Promise((resolve) => setTimeout(resolve, 0)); // a removal that has begun would be over
    expect([left, getRoom(link.roomId) !== null]).toEqual([[], true]);
    go?.();
    await waitUntil(() => left.length === 1, "the start page");
    expect(left).toEqual([["/", stays]]);
  });
});
