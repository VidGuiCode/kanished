// The address of a page inside a room (P3-FIX-03): the board is /r/<roomId>, the API tokens page
// is /r/<roomId>/tokens. The page is a part of the path, so the browser's Back button returns from
// the tokens page to the board, and a reload stays on the page. The part after # (the room key
// and the access secret, when the address still shows them) is carried along unchanged: it stays
// in the fragment, which a browser never sends to a server.
//
// The board follows a PageAddress and never touches the history itself: views/room.ts gives it
// the address of the browser, a test (or a board without a router) the one that lives in memory.

import { leavePage, onPage } from "../ui/layers";

export type RoomPage = "board" | "tokens";

export type PageAddress = {
  // current is the page the address names now.
  current(): RoomPage;
  // show is a step of the user: "tokens" adds an entry to the history, "board" returns to the
  // board's entry. The listeners are told when the address has changed.
  show(page: RoomPage): void;
  // onChange registers a listener for every change of the page, by show or by the browser's Back
  // and Forward buttons. It returns the function that removes the listener.
  onChange(listener: (page: RoomPage) => void): () => void;
};

// HistoryAddress is the address of the browser. changed is called by the room view when the
// browser moved in its history (Back, Forward) while this room stayed open.
export type HistoryAddress = PageAddress & { changed(): void };

const tokensPathRe = /^\/r\/[A-Za-z0-9_-]{22}\/tokens\/?$/;

// pageOfPath reads the page from a path: "/r/<roomId>/tokens" is the tokens page, every other
// path of a room is the board.
export function pageOfPath(path: string): RoomPage {
  return tokensPathRe.test(path) ? "tokens" : "board";
}

// roomPath is the path of a page of a room.
export function roomPath(roomId: string, page: RoomPage): string {
  return page === "tokens" ? `/r/${roomId}/tokens` : `/r/${roomId}`;
}

function listenerSet(): { add: PageAddress["onChange"]; tell: (page: RoomPage) => void } {
  const listeners = new Set<(page: RoomPage) => void>();
  return {
    add(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    tell(page) {
      for (const listener of Array.from(listeners)) listener(page);
    },
  };
}

// memoryAddress is an address without a browser history: show changes the page at once.
export function memoryAddress(initial: RoomPage = "board"): PageAddress {
  let page = initial;
  const listeners = listenerSet();
  return {
    current: () => page,
    show(next) {
      page = next;
      listeners.tell(next);
    },
    onChange: listeners.add,
  };
}

// The mark on a history entry that show("tokens") added. Only from such an entry does
// show("board") go one step back: the entry before it is the board of the same room.
const PUSHED = "kanishedPage";

function pushedHere(state: unknown): boolean {
  return typeof state === "object" && state !== null && (state as Record<string, unknown>)[PUSHED] === "tokens";
}

// historyAddress is the address in the browser's address bar for the room roomId.
export function historyAddress(roomId: string): HistoryAddress {
  const listeners = listenerSet();
  const current = (): RoomPage => pageOfPath(location.pathname);
  return {
    current,
    show: (page) => onPage(() => {
      if (page === current()) {
        listeners.tell(page);
        return;
      }
      if (page === "tokens") {
        history.pushState({ [PUSHED]: "tokens" }, "", roomPath(roomId, "tokens") + location.hash);
        listeners.tell("tokens");
        return;
      }
      if (pushedHere(history.state)) {
        // The board is one step back. The browser reports the step (popstate), the router renders
        // and the room view calls changed().
        leavePage();
        return;
      }
      // The tokens page was opened by its address: there is no board entry to go back to.
      history.replaceState(null, "", roomPath(roomId, "board") + location.hash);
      listeners.tell("board");
    }),
    onChange: listeners.add,
    changed() {
      listeners.tell(current());
    },
  };
}
