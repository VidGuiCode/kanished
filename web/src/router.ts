// Client-side router. Routes on location.pathname only — the fragment (room key and secret) is
// read by parseLink and never leaves the page: navigation uses history.pushState with the full
// URL, never a reload. The fragment of /my-boards is a personal code: it leaves the address before
// anything else runs, and goes to the view as an argument and nowhere else.
import { listen } from "./listen";
import { onPage } from "./ui/layers";
import { holdRoom, leaveRoom, renderRoomView } from "./views/room";
import { canEncrypt, renderInsecurePage } from "./views/error-page";
import { renderNotFound } from "./views/not-found";
import { renderStartView } from "./views/start";
import { LINK_SEEN, renderMyBoards } from "./views/my-boards";
import { renderConsent } from "./views/consent";

// A room's address, with the page inside the room when there is one (/tokens, P3-FIX-03).
const roomPathRe = /^\/r\/([A-Za-z0-9_-]{22})(?:\/tokens)?\/?$/;
const codePathRe = /^\/my-boards\/?$/;

let currentRoot: HTMLElement | null = null;

// takeCode takes the code of a link /my-boards#c=<code> out of the address and its history entry and
// returns it: null when the address is no such link, "" when the link is broken. A link whose "#" got
// escaped on its way went to the server with its code, so that code is not used: it is LINK_SEEN.
function takeCode(): string | null {
  const { pathname, search, hash } = location;
  if (!/^\/my-boards/i.test(pathname)) return null;
  const isPage = codePathRe.test(pathname);
  if (isPage && search === "" && hash === "") return null;
  history.replaceState(null, "", "/my-boards");
  if (/%(25)*23c/i.test(pathname + search)) return LINK_SEEN;
  if (!isPage) return "";
  return hash === "" ? null : (new URLSearchParams(hash.slice(1)).get("c") ?? "");
}

// render shows the page of the address; link is what takeCode returned.
function render(link: string | null): void {
  const root = currentRoot;
  if (root === null) return;
  const path = location.pathname;
  if (path === "/") {
    // Leaving a room stops its session and closes its panels (P2-FIX-05); every page closes its dialogs.
    leaveRoom(root);
    renderStartView(root);
    return;
  }
  if (roomPathRe.test(path)) {
    renderRoomView(root, location.href);
    return;
  }
  leaveRoom(root);
  if (codePathRe.test(path)) renderMyBoards(root, { navigate, link });
  else if (path === "/oauth/authorize") {
    // The answer takes the place of this page in the history, so Back does not offer it again.
    renderConsent(root, { navigate, query: location.search.slice(1), leave: (url) => location.replace(url) });
  } else renderNotFound(root, () => navigate("/"));
}

// moved renders after the browser changed the address (Back, Forward, a new part after #), unless
// the room on screen has something unsaved and asks first.
function moved(ev: Event): void {
  const link = takeCode();
  if (currentRoot === null) return;
  // A new part after # sends popstate and then hashchange. The first one took the code, and the page
  // with its question stays.
  if (ev.type === "hashchange" && link === null && codePathRe.test(location.pathname)) return;
  if (!holdRoom(currentRoot)) render(link);
}

// navigate pushes a new URL (fragment included) and renders it without a reload.
export function navigate(url: string): void {
  onPage(() => {
    history.pushState(null, "", url);
    render(null);
  });
}

// startRouter renders into root and re-renders on popstate and hashchange (a changed fragment
// is another room key). A page that cannot encrypt shows why instead of any view; a code leaves
// its address all the same.
export function startRouter(root: HTMLElement): void {
  const link = takeCode();
  listen(window, "popstate hashchange", moved);
  if (!canEncrypt()) {
    root.replaceChildren(renderInsecurePage());
    return;
  }
  currentRoot = root;
  render(link);
}
