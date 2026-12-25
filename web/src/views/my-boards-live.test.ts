// The page /my-boards and the dialog of a new code on the real device layer and a small server: what they say
// when another tab, a lost answer or a refusal comes in between.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageFor } from "../api/messages";
import { formatCode, newCode } from "../crypto/code";
import { formatLink } from "../crypto/link";
import { changeCode, forgetCode, readCode } from "../device/code";
import { codeState, createCode, markCodeSaved, prepareNewCode, shownCode, syncMyBoards, useNewCode } from "../device/my-boards";
import type { NewCode } from "../device/my-boards";
import { ROOMS_KEY, saveRoom, updateRoom } from "../device/rooms";
import { FakeServer } from "../testutil/ai-server";
import type { Fault } from "../testutil/ai-server";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { closeToast } from "../ui/toast";
import { renderMyBoards } from "./my-boards";
import { NEW_WORKS, OLD_WORKS, openNewCode, openSaveCode } from "./save-code";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA";
const LATER: Fault = { status: 429, code: "rate_limited", retryAfter: 60 };
const FULL: Fault = { status: 507, code: "storage_full" };
const NOT_THIS_ONE = "Another new code was made meanwhile. The one you had here will not work.";
const LAST_REFUSED = "Your last new code does not work. “Show my code” shows the one that works.";
const UNCONFIRMED = "The server did not confirm that your list is deleted. This browser still uses your code.";

let server: FakeServer;
let root: HTMLElement;
let old: string;

const q = (sel: string): HTMLElement | null => document.querySelector<HTMLElement>(sel);
const dialog = (): string => q(".dialog .dialog-body")?.textContent ?? "";
const footer = (): string[] => [...document.querySelectorAll(".dialog-actions button")].map((b) => b.textContent ?? "");
const press = (label: string, within = ".dialog"): void => {
  const b = [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find((x) => x.textContent === label);
  if (b === undefined) throw new Error(`no button ${label}`);
  b.click();
};
const shows = (text: string): Promise<void> => waitUntil(() => document.body.textContent?.includes(text) === true, text);
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
const breakOn = (request: string, fault: Fault): void => {
  server.fault = (r) => (r === request ? fault : undefined);
};
const heal = (): void => {
  server.fault = () => undefined;
};
// inOtherTab changes what is stored as another tab does; this one gets the event.
const inOtherTab = (change: () => void): void => {
  change();
  window.dispatchEvent(new StorageEvent("storage", { key: "kanished.code.v1" }));
};
const otherCode = (change: "waits" | "works", code: string): void =>
  inOtherTab(() => changeCode((s) => {
    delete s.next;
    delete s.refused;
    s[change === "waits" ? "next" : "code"] = code;
  }));
const page = (): void => renderMyBoards(root, { navigate: vi.fn(), link: null });
// openNew opens the dialog of a new code and returns the code.
const openNew = async (): Promise<string> => {
  openNewCode();
  await waitUntil(() => q(".dialog .code-box") !== null, "the new code");
  return q(".dialog .code-box")?.textContent ?? "";
};
// sendNew makes a new code in the dialog and sends it.
const sendNew = async (fault: Fault): Promise<string> => {
  breakOn("POST /my-boards/code", fault);
  const code = await openNew();
  press("I wrote it down");
  press("Use the new code");
  await waitUntil(() => footer().includes("Try again"), "the answer");
  return code;
};
const prepare = async (): Promise<NewCode> => {
  const made = await prepareNewCode();
  if (!made.ok) throw new Error(made.code);
  return made;
};
const deleteIt = (): void => {
  press("Delete my list", "#page");
  press("Delete list");
};

beforeEach(async () => {
  server = new FakeServer();
  const client = server.client() as unknown as { fetchFn: typeof fetch };
  vi.stubGlobal("fetch", ((url, init) => client.fetchFn(url, init)) as typeof fetch);
  root = document.createElement("div");
  root.id = "page";
  document.body.append(root);
  const secret = new Uint8Array(32).fill(2);
  await server.addRoom(ROOM, { owner: secret });
  await saveRoom({
    roomId: ROOM, host: location.origin, link: formatLink({ host: location.origin, roomId: ROOM, key: new Uint8Array(32).fill(1), secret }), role: "owner", name: "Alpha",
    memberId: "BBBBBBBBBBB", memberName: "Ana", joined: true, ownerKeySaved: true, ownerKeyReminderOff: true, addedAt: 1, lastOpenedAt: 2,
  });
  expect([await createCode(), await markCodeSaved(codeState().id)]).toEqual([{ ok: true }, { ok: true }]);
  old = shownCode() ?? "";
});
afterEach(async () => {
  forgetCode(); // nothing to ask any more
  closeAllDialogs();
  closeAllDialogs();
  await settled();
  closeToast();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

describe("a new code that waits while another tab changes the code (P3-21)", () => {
  it.each<[string, () => void, string]>([
    ["stops using it", forgetCode, "code_off"],
    ["finds that the list ended", () => changeCode((s) => {
      s.ended = true;
      delete s.code;
      delete s.next;
    }), "code_ended"],
    ["enters another code", () => changeCode((s) => {
      s.id = "another";
      delete s.next;
    }), "code_changed"],
  ])("%s: the dialog says so and has only Close", async (_, change, why) => {
    await sendNew(LATER);
    expect(dialog()).toContain("Keep both codes");
    inOtherTab(change);
    expect([dialog(), footer()]).toEqual([`${messageFor(why)}Close`, ["Close"]]);
  });

  it("puts a third code into use: neither of the two works, and that is what the dialog says", async () => {
    await sendNew(LATER);
    otherCode("works", await formatCode(newCode()));
    expect([dialog(), footer()]).toEqual([`${NOT_THIS_ONE}Close`, ["Close"]]);
  });

  it("the same when only the answer to Try again shows it", async () => {
    await sendNew(LATER);
    const third = await formatCode(newCode());
    // The event of the other tab is not here yet.
    changeCode((s) => {
      s.code = third;
      delete s.next;
    });
    press("Try again");
    await shows(NOT_THIS_ONE);
    expect([dialog(), footer(), shownCode()]).toEqual([`${NOT_THIS_ONE}Close`, ["Close"], third]);
  });

  it("after a refusal: “Your old code still works” goes when another tab replaces that one", async () => {
    await sendNew(FULL);
    expect(dialog()).toContain("Nothing changed. Your old code still works.");
    otherCode("works", await formatCode(newCode()));
    expect([dialog(), footer()]).toEqual([`${NOT_THIS_ONE}Close`, ["Close"]]);
  });

  it("a refusal that another sync gets first is no code of another tab", async () => {
    const code = await openNew();
    press("I wrote it down");
    // That sync ran between the note of the code and the sync of this one.
    server.before = () => {
      server.before = () => {};
      inOtherTab(() => changeCode((s) => {
        delete s.next;
        s.refused = "storage_full";
      }));
    };
    press("Use the new code");
    await waitUntil(() => footer().includes("Try again"), "the answer");
    expect(q(".dialog .field-error")?.textContent).toBe(OLD_WORKS);
    press("Try again");
    await shows(NEW_WORKS);
    expect(shownCode()).toBe(code);
  });
});

describe("“Keep your old code?” while another tab makes a new code (P3-21)", () => {
  it.each(["waits", "works"] as const)("that %s: the question goes, and the dialog says that the one from this tab will not work", async (how) => {
    await openNew();
    press("I wrote it down");
    press("Cancel");
    await shows("Keep your old code?");
    const theirs = await formatCode(newCode());
    otherCode(how, theirs);
    await shows(NOT_THIS_ONE);
    expect([dialog(), footer()]).toEqual([`${NOT_THIS_ONE}Close`, ["Close"]]);
    press("Close");
    expect([q(".dialog"), readCode()?.[how === "waits" ? "next" : "code"]]).toEqual([null, theirs]);
  });
});

describe("a new code that is saved and not sent (P3-21)", () => {
  it.each(["waits", "works"] as const)("one of another tab %s: the dialog offers this one no more", async (how) => {
    page();
    press("Make a new code", "#page");
    await waitUntil(() => q(".dialog .code-box") !== null, "the new code");
    press("I wrote it down");
    otherCode(how, await formatCode(newCode()));
    expect([dialog(), footer()]).toEqual([`${NOT_THIS_ONE}Close`, ["Close"]]);
    press("Close");
    await settled();
    expect(q(".dialog")).toBeNull();
  });

  it.each<[string, () => void]>([["stops using the code", forgetCode], ["deletes the list", () => changeCode((s) => {
    s.ended = true;
    delete s.code;
  })]])("the question about the old code goes when another tab %s", async (_, change) => {
    await openNew();
    press("I wrote it down");
    press("Cancel");
    await shows("Keep your old code?");
    inOtherTab(change);
    await waitUntil(() => q(".toast") !== null, "the toast");
    expect([q(".dialog"), q(".toast")?.textContent]).toEqual([null, "The new code will not work."]);
  });

  it("“Make a new code” puts the news about the last one away", async () => {
    await sendNew(LATER);
    press("Close");
    page();
    heal();
    await syncMyBoards();
    expect(root.textContent).toContain(NEW_WORKS);
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Make a new code")?.focus();
    press("Make a new code", "#page");
    await waitUntil(() => q(".dialog .code-box") !== null, "the new code");
    expect(root.textContent).not.toContain(NEW_WORKS);
    press("Cancel");
    expect(document.activeElement?.textContent).toBe("Make a new code");
  });
});

describe("a refused code that another tab sends again (P3-21)", () => {
  it("the dialog takes “Nothing changed” back, and says what comes of it", async () => {
    const code = await sendNew(FULL);
    expect(dialog()).toContain("Nothing changed. Your old code still works.");
    otherCode("waits", code);
    expect([dialog(), footer()]).toEqual(["Keep both codes until the page “Your personal code” shows which one works.Close", ["Close"]]);
    otherCode("works", code);
    expect([q(".dialog"), q(".toast")?.textContent]).toEqual([null, NEW_WORKS]);
  });
});

describe("“Try again” on the page of a tab whose own new code was refused (P3-21)", () => {
  it("sends the one that waits now", async () => {
    await sendNew(LATER);
    press("Close");
    page();
    breakOn("POST /my-boards/code", FULL);
    press("Try again", "#page");
    await shows(LAST_REFUSED);
    const theirs = await formatCode(newCode());
    otherCode("waits", theirs);
    heal();
    press("Try again", "#page");
    await shows(NEW_WORKS);
    expect(shownCode()).toBe(theirs);
  });
});

describe("a dialog that is fading away (P3-21)", () => {
  it("does not keep the page from saying which code works", async () => {
    await sendNew(LATER);
    press("Close");
    page();
    openSaveCode();
    press("Close");
    // ui/motion.ts leaves a copy without a role in the page for a moment.
    const copy = document.createElement("div");
    copy.className = "dialog is-leaving";
    const box = document.createElement("p");
    box.className = "code-box";
    box.textContent = readCode()?.next ?? "";
    copy.append(box);
    document.body.append(copy);
    heal();
    await syncMyBoards();
    expect(root.textContent).toContain(NEW_WORKS);
  });
});

describe("giving a new code up (P3-21)", () => {
  it("one that the server refused is not shown again as a new one", async () => {
    const first = await sendNew(FULL);
    press("Close");
    expect(await openNew()).not.toBe(first);
  });

  it("also when the refusal comes after the dialog was closed", async () => {
    breakOn("POST /my-boards/code", FULL);
    const first = await openNew();
    press("I wrote it down");
    press("Use the new code");
    closeAllDialogs();
    await shows("Your old code still works.");
    expect(await openNew()).not.toBe(first);
  });

  it("also when the page tried it again and the server refused it then", async () => {
    const first = await sendNew(LATER);
    press("Close");
    page();
    breakOn("POST /my-boards/code", FULL);
    press("Try again", "#page");
    await shows(LAST_REFUSED);
    // The person has saved it: another try still sends it.
    heal();
    const { id } = codeState();
    expect([await useNewCode({ id, old, code: first }), shownCode(), codeState().id]).toEqual([{ ok: true }, first, id]);
  });

  it("one that waits is never forgotten", async () => {
    const code = await sendNew(LATER);
    press("Close");
    expect([codeState().changing, readCode()?.next]).toEqual([true, code]);
    page();
    heal();
    press("Try again", "#page");
    await shows(NEW_WORKS);
    expect(shownCode()).toBe(code);
  });

  it.each(["while it was made", "while it was sent", "after a refusal"])("closed %s, it does not stand in the way of the one of another tab", async (when) => {
    breakOn("POST /my-boards/code", FULL);
    if (when === "after a refusal") await sendNew(FULL);
    else if (when === "while it was made") openNewCode();
    else {
      await openNew();
      press("I wrote it down");
      press("Use the new code");
    }
    closeAllDialogs();
    if (when === "while it was sent") await shows("Your old code still works.");
    await settled();
    heal();
    const theirs = await formatCode(newCode());
    otherCode("waits", theirs);
    page();
    press("Try again", "#page");
    await waitUntil(() => !codeState().changing || root.textContent?.includes(messageFor("code_pending")) === true, "the answer");
    expect(shownCode()).toBe(theirs);
  });
});

describe("the page says which code works (P3-21)", () => {
  const waiting = async (): Promise<string> => {
    breakOn("POST /my-boards/code", LATER);
    const made = await prepare();
    await useNewCode(made);
    page();
    expect(root.textContent).toContain("Keep both codes until this page shows which one works.");
    return made.code;
  };

  it("also when a question about something else is open", async () => {
    await waiting();
    press("Delete my list", "#page");
    expect(q(".dialog h2")?.textContent).toBe("Delete your list?");
    heal();
    expect(await syncMyBoards()).toEqual({ ok: true });
    press("Cancel");
    expect(root.textContent).toContain(NEW_WORKS);
  });

  it("also when an older notice goes in the same step", async () => {
    await waiting();
    server.fault = (r) => (r === "POST /my-boards/code" ? LATER : r === "DELETE /my-boards" ? { status: 500, code: "internal" } : undefined);
    deleteIt();
    await shows("This browser still uses your code.");
    heal();
    expect(await syncMyBoards()).toEqual({ ok: true });
    expect([root.textContent?.includes("This browser still uses your code."), root.textContent?.includes(NEW_WORKS)]).toEqual([false, true]);
  });

  it("also when the person did something else that confirmed it and then failed", async () => {
    await waiting();
    breakOn("DELETE /my-boards", "down");
    deleteIt();
    await shows(UNCONFIRMED);
    expect([codeState().changing, root.textContent?.includes(NEW_WORKS)]).toEqual([false, true]);
  });

  it.each(["both codes", "the new code"])("a dialog that shows %s says it itself", async (what) => {
    if (what === "both codes") {
      await waiting();
      openSaveCode();
    } else {
      page();
      await sendNew(LATER);
    }
    heal();
    expect(await syncMyBoards()).toEqual({ ok: true });
    expect(document.body.textContent).toContain(NEW_WORKS);
    expect(root.textContent).not.toContain(NEW_WORKS);
  });

  it("no longer when the next new code was refused", async () => {
    await waiting();
    heal();
    await syncMyBoards();
    expect(root.textContent).toContain(NEW_WORKS);
    breakOn("POST /my-boards/code", FULL);
    await useNewCode(await prepare());
    expect([root.textContent?.includes(LAST_REFUSED), root.textContent?.includes(NEW_WORKS)]).toEqual([true, false]);
  });
});

describe("a deletion without an answer (P3-21)", () => {
  it.each<Fault>([{ status: 502, code: "bad_response" }, { status: 500, code: "internal" }])("an answer that is not a clear no is none either: %j", async (fault) => {
    page();
    breakOn("DELETE /my-boards", fault);
    deleteIt();
    await shows(UNCONFIRMED);
  });

  it("is named until a sync has finished", async () => {
    page();
    breakOn("DELETE /my-boards", "down");
    deleteIt();
    await shows(UNCONFIRMED);
    expect(codeState().problem?.code).toBe("network");
    // Something else changes in another tab, and a sync gets no answer.
    window.dispatchEvent(new StorageEvent("storage", { key: ROOMS_KEY }));
    expect(root.textContent).toContain(UNCONFIRMED);
    server.fault = () => "down";
    expect((await syncMyBoards()).ok).toBe(false);
    expect(root.textContent).toContain(UNCONFIRMED);
    heal();
    expect(await syncMyBoards()).toEqual({ ok: true });
    expect([root.textContent?.includes(UNCONFIRMED), codeState().problem, shownCode()]).toEqual([false, null, old]);
  });

  it("that arrived after all: the next sync finds that the list has ended", async () => {
    page();
    server.fault = (r) => (r === "DELETE /my-boards" ? "late" : undefined);
    deleteIt();
    await shows(UNCONFIRMED);
    await server.arrive();
    heal();
    await syncMyBoards();
    expect([root.textContent?.includes(UNCONFIRMED), root.textContent?.includes(messageFor("code_ended"))]).toEqual([false, true]);
  });
});

describe("a new code that came into use before another one was refused (P3-21)", () => {
  it("is not called the one that does not work, also when the page missed its end", async () => {
    page();
    const sent = await formatCode(newCode());
    otherCode("waits", sent);
    expect(root.textContent).toContain("Keep both codes");
    inOtherTab(() => changeCode((s) => {
      s.code = sent;
      delete s.next;
      s.refused = "storage_full";
    }));
    expect(q(".code-notice")?.textContent).toBe(`${LAST_REFUSED} ${messageFor("storage_full")}`);
    expect(document.body.textContent).not.toContain(OLD_WORKS);
  });

  it("the question before leaving calls it the one that works", async () => {
    breakOn("POST /my-boards/code", "down");
    const { code } = await prepare().then(async (made) => {
      await useNewCode(made);
      return made;
    });
    page();
    press("Stop using it here", "#page");
    await shows("Stop using your code here?");
    press("Stop using it here");
    await shows("Your new code is not confirmed");
    inOtherTab(() => changeCode((s) => {
      s.code = code;
      delete s.next;
      s.refused = "storage_full";
    }));
    expect([q(".dialog h2")?.textContent, q(".dialog-body p")?.textContent]).toEqual(["Go on now?", NEW_WORKS]);
  });
});

describe("leaving a list whose new code waits (P3-21)", () => {
  const OFF = messageFor("code_off");
  const ENTERED = "This browser now uses the code you entered.";
  let theirs: string; // the code of another list, with the same board

  // wait makes a new code that gets no answer, and opens the page.
  const wait = async (): Promise<string> => {
    theirs = shownCode() ?? "";
    forgetCode();
    expect([await createCode(), await markCodeSaved(codeState().id)]).toEqual([{ ok: true }, { ok: true }]);
    breakOn("POST /my-boards/code", "down");
    const { code } = await prepare().then(async (made) => {
      await useNewCode(made);
      return made;
    });
    page();
    expect(root.textContent).toContain("Keep both codes until this page shows which one works.");
    return code;
  };
  // go presses what leaves the list, up to the last question that is always there.
  const go = async (way: string): Promise<void> => {
    if (way === "stop") {
      press("Stop using it here", "#page");
      await shows("Stop using your code here?");
      return;
    }
    press("Use another code", "#page");
    const field = q(".code-input") as HTMLInputElement;
    field.value = theirs;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    q("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
    await shows("This code opens 1 board.");
  };
  const yes = (way: string): void => (way === "stop" ? press("Stop using it here") : press("This is my code", "#page"));
  const toast = async (way: string): Promise<string> => {
    await waitUntil(() => shownCode() === (way === "stop" ? null : theirs) && q(".toast") !== null, "the end");
    return q(".toast")?.textContent ?? "";
  };
  const done = (way: string): string => (way === "stop" ? OFF : ENTERED);

  it.each([["stop", "works", NEW_WORKS], ["stop", "is refused", OLD_WORKS], ["enter", "works", NEW_WORKS], ["enter", "is refused", OLD_WORKS]])(
    "%s: when the last sync finds that it %s, the message begins with that",
    async (way, what, says) => {
      await wait();
      await go(way);
      if (what === "works") heal();
      else breakOn("POST /my-boards/code", FULL);
      const timers = vi.spyOn(globalThis, "setTimeout");
      yes(way);
      expect(await toast(way)).toBe(`${says} ${done(way)}`);
      // It cannot be read again, so it stays longer than other messages.
      expect(timers.mock.calls.filter(([, ms]) => ms === 12_000)).toHaveLength(1);
      timers.mockRestore();
    },
  );

  it.each(["stop", "enter"])("%s: the same when that was found while the page asked something", async (way) => {
    await wait();
    await go(way);
    heal();
    expect(await syncMyBoards()).toEqual({ ok: true });
    yes(way);
    expect(await toast(way)).toBe(`${NEW_WORKS} ${done(way)}`);
  });

  it.each(["stop", "enter"])("%s: the same when something else still waits after it", async (way) => {
    const code = await wait();
    await go(way);
    heal();
    // Another tab renames the board while the list is on its way under the new code.
    server.before = async (r) => {
      if (r === "POST /my-boards/code") await updateRoom(ROOM, { name: "Beta" });
    };
    yes(way);
    await shows("Some changes are not saved in your list");
    expect([shownCode(), dialog().includes(NEW_WORKS)]).toEqual([code, false]);
    press("Continue anyway");
    expect(await toast(way)).toBe(`${NEW_WORKS} ${done(way)}`);
  });

  it.each(["stop", "enter"])("%s: when nobody knows it, nothing is said about the two codes", async (way) => {
    await wait();
    await go(way);
    yes(way);
    await shows("Your new code is not confirmed");
    press("Continue anyway");
    expect(await toast(way)).toBe(way === "stop" ? OFF : "1 board from the code is in this browser now.");
  });

  it("when a third code took the place of both, neither is called the one that works", async () => {
    await wait();
    await go("stop");
    otherCode("works", await formatCode(newCode()));
    yes("stop");
    expect(await toast("stop")).toBe(OFF);
  });

  // What was found out before the last answer is old when the list ends after it: then none of the two codes works.
  it.each([["stop", "works"], ["stop", "is refused"], ["enter", "works"], ["enter", "is refused"]])(
    "%s: when it %s and another device ends the list after that, neither is called the one that works",
    async (way, what) => {
      await wait();
      await go(way);
      if (what === "works") heal();
      else breakOn("POST /my-boards/code", FULL);
      await syncMyBoards();
      expect([codeState().changing, codeState().refused === null]).toEqual([false, what === "works"]);
      const [hash = ""] = [...server.lists.keys()].slice(-1); // the list of this browser is the last one
      server.lists.delete(hash);
      server.retired.add(hash);
      yes(way);
      expect(await toast(way)).toBe(way === "stop" ? OFF : "1 board from the code is in this browser now.");
    },
  );
});

describe("deleting a list that the server does not have for the code (P3-21)", () => {
  const GONE = `${messageFor("code_ended")} Your boards are still in this browser.`;
  // otherDevice replaces the code as another device does: this browser knows nothing of it.
  const otherDevice = async (): Promise<void> => {
    const mine = localStorage.getItem("kanished.code.v1") ?? "";
    expect(await useNewCode(await prepare())).toEqual({ ok: true });
    localStorage.setItem("kanished.code.v1", mine);
  };
  const said = async (): Promise<string> => {
    await waitUntil(() => readCode() === null && q(".toast") !== null, "the end");
    return q(".toast")?.textContent ?? "";
  };

  it("because another device gave it a new code: it is not called deleted", async () => {
    page();
    await otherDevice();
    deleteIt();
    expect(await said()).toBe(GONE);
    expect(server.lists.size).toBe(1);
  });

  it("the same when that happens after the last sync", async () => {
    page();
    const [hash] = server.lists.keys();
    server.before = (r) => {
      if (r !== "DELETE /my-boards") return;
      const list = server.lists.get(hash ?? "");
      if (list === undefined) return;
      server.lists.delete(hash ?? "");
      server.retired.add(hash ?? "");
      server.lists.set("the hash of the new code", list);
    };
    deleteIt();
    expect([await said(), server.lists.size]).toEqual([GONE, 1]);
  });

  it("because the answer to this deletion got lost: nobody knows what ended it, and the text leaves it open", async () => {
    page();
    let n = 0;
    server.fault = (r) => (r === "DELETE /my-boards" && n++ === 0 ? "lost" : undefined);
    deleteIt();
    expect([await said(), server.lists.size, n]).toEqual([GONE, 0, 2]);
  });

  it.each<[string, Fault | undefined]>([["at once", undefined], ["at the second try", "down"]])("a deletion that the server confirms %s is called that", async (_, fault) => {
    page();
    let n = 0;
    server.fault = (r) => (r === "DELETE /my-boards" && n++ === 0 ? fault : undefined);
    deleteIt();
    expect([await said(), server.lists.size]).toEqual(["Your list is deleted. Your boards are still in this browser.", 0]);
  });
});
