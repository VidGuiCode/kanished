// Shared test fakes (excluded from coverage like *.test.ts). A RoomSession-compatible fake with a
// controllable send and session events, plus state builders.
import { vi } from "vitest";
import { initialState, limitsOf } from "../model/reducer";
import type { BoardState, Card } from "../model/types";
import type { TokenInfo } from "../api/client";
import type { Change } from "../room/change";
import type { RoomSession, SessionEvent } from "../room/session";
import { DAY_MS } from "../room/timer";
import type { StreamStatus } from "../sync/stream";
import type { PresencePayload } from "../sync/presence";
import type { PageAddress, RoomPage } from "../views/page-address";

export const TEST_ROOM = "AAAAAAAAAAAAAAAAAAAAAA";

// memoryAddress is a room's address without a browser history: show changes the page at once.
export function memoryAddress(page: RoomPage = "board"): PageAddress {
  const listeners = new Set<(page: RoomPage) => void>();
  return {
    current: () => page,
    show(next) {
      page = next;
      for (const listener of [...listeners]) listener(next);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// makeCard builds a minimal Card.
export function makeCard(over: Partial<Card> = {}): Card {
  return {
    title: "Card",
    description: "",
    columnId: "colA",
    archived: false,
    priority: "none",
    startDate: null,
    dueDate: null,
    assignees: [],
    labels: [],
    checklist: [],
    comments: [],
    links: [],
    blockedBy: [],
    createdBy: "AAAAAAAAAAA",
    createdAt: 1,
    history: [],
    ...over,
  };
}

// makeState builds a mutable BoardState with two columns and two cards.
export function makeState(): BoardState {
  const s = initialState();
  s.name = "Uni project";
  s.columns = [
    { columnId: "colA", title: "To do", done: false, limit: null, cards: ["card1", "card2"] },
    { columnId: "colB", title: "Done", done: true, limit: null, cards: [] },
  ];
  s.cards = { card1: makeCard({ title: "First" }), card2: makeCard({ title: "Second" }) };
  return s;
}

// stubMediaQuery replaces window.matchMedia with a stub that answers one query and returns a
// function that switches the answer (the tests call it before they re-run a layout). P2-19b.
export function stubMediaQuery(initial: boolean): (matches: boolean) => void {
  let matches = initial;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  }));
  return (next: boolean) => {
    matches = next;
  };
}

// makeFakeSession is a RoomSession-compatible fake. notify emits a session event to the listeners.
export function makeFakeSession(state: BoardState, role: "owner" | "edit" | "view" = "edit") {
  const listeners: Array<(e: SessionEvent) => void> = [];
  const send = vi.fn(async () => ({ ok: true as const, id: "AAAAAAAAAAAAAAAAAAAAAA" }));
  const session = {
    state,
    confirmedState: state,
    limits: { ...limitsOf(state) },
    role,
    status: "online" as StreamStatus,
    pendingCount: 0,
    unsentCount: 0,
    unsentChanges: [] as Change[],
    syncError: null as string | null,
    rateLimitMessage: null as string | null,
    actor: `link:${role}`,
    unreadable: 0,
    historyGapFrom: null as number | null,
    outdated: false,
    snapshotTooLarge: false,
    fatalCode: null as string | null,
    memberId: "AAAAAAAAAAA" as string | null,
    info: { role } as never,
    link: {} as never,
    roomId: TEST_ROOM,
    lastSeq: state.lastSeq,
    send,
    join: vi.fn(async () => {}),
    setMemberId: vi.fn((id: string) => {
      session.memberId = id;
    }),
    setPending: (n: number) => {
      session.pendingCount = n;
    },
    start: vi.fn(async () => {}),
    flush: vi.fn(async () => session.unsentCount === 0),
    stop: vi.fn(),
    receive: vi.fn(async () => {}),
    retrySync: vi.fn(async () => {}),
    retryPending: vi.fn(),
    subscribe: (l: (e: SessionEvent) => void) => {
      listeners.push(l);
      return () => {
        const i = listeners.indexOf(l);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    notify: (e?: SessionEvent) => {
      if (e?.kind === "fatal") session.fatalCode = e.code;
      listeners.forEach((l) => l(e ?? { kind: "state" }));
    },
    readPresence: (async () => null) as (blob: string) => Promise<PresencePayload | null>,
    answerPresence: vi.fn(),
    entryDetail: (() => undefined) as RoomSession["entryDetail"],
    // Revoked agents (P2-FIX-36): a test puts member ids into revokedIds; checkTokens is a spy.
    revokedIds: new Set<string>(),
    isRevoked: (id: string): boolean => session.revokedIds.has(id),
    checkTokens: vi.fn(async () => {}),
    tokenRevoked: vi.fn((tokenId: string) => {
      session.revokedIds.add(`tok_${tokenId}`);
      session.notify();
    }),
    // The timer (P4-02): a used room with its 30 days, on the clock of the test.
    isUnused: false,
    expiresAt: Date.now() + 30 * DAY_MS,
    serverNow: () => Date.now(),
    refreshInfo: vi.fn(async () => true),
    keepFor: vi.fn<(days: number) => Promise<void>>(async () => {}),
    // When the tokens of agents were created: a test puts member ids into it.
    tokenOf: new Map<string, TokenInfo>(),
    // The end of the room (P4-04): a test sets what the server answers.
    whenGone: undefined as (() => void) | undefined,
    end: vi.fn((code: string) => session.notify({ kind: "fatal", code })),
    api: {
      deleteRoom: vi.fn<(roomId: string, ifLastSeq?: number) => Promise<void>>(async () => {}),
      getEvents: vi.fn<() => Promise<unknown>>(async () => ({ events: [], lastSeq: 0 })),
      withSecret: vi.fn(() => session.api),
    },
  };
  return session as unknown as RoomSession & {
    end: ReturnType<typeof vi.fn>;
    api: { deleteRoom: ReturnType<typeof vi.fn>; getEvents: ReturnType<typeof vi.fn> };
    send: ReturnType<typeof vi.fn>;
    join: ReturnType<typeof vi.fn>;
    notify: (e?: SessionEvent) => void;
    setPending: (n: number) => void;
    readPresence: (blob: string) => Promise<PresencePayload | null>;
    revokedIds: Set<string>;
    checkTokens: ReturnType<typeof vi.fn>;
    tokenRevoked: ReturnType<typeof vi.fn>;
    isUnused: boolean;
    expiresAt: number;
    refreshInfo: ReturnType<typeof vi.fn>;
    keepFor: ReturnType<typeof vi.fn>;
  };
}
