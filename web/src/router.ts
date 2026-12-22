// Client-side router. Routes on location.pathname only — the fragment (room key and secret) is
// read by parseLink and never leaves the page: navigation uses history.pushState with the full
// URL, never a reload.
import { canEncrypt, renderInsecurePage } from "./views/error-page";
import { holdRoom, leaveRoom, renderRoomView } from "./views/room";
import { renderNotFound } from "./views/not-found";
import { renderStartView } from "./views/start";

// A room's address, with the page inside the room when there is one (/tokens, P3-FIX-03).
const roomPathRe = /^\/r\/([A-Za-z0-9_-]{22})(?:\/tokens)?\/?$/;

let currentRoot: HTMLElement | null = null;

function render(): void {
  const root = currentRoot;
  if (root === null) return;
  const path = location.pathname;
  if (path === "/") {
    // Leaving a room stops its session and closes its panels (P2-FIX-05).
    leaveRoom(root);
    renderStartView(root);
    return;
  }
  if (roomPathRe.test(path)) {
    renderRoomView(root, location.href);
    return;
  }
  leaveRoom(root);
  renderNotFound(root, () => navigate("/"));
}

// moved renders after the browser changed the address (Back, Forward, a new part after #), unless
// the room on screen has something unsaved and asks first.
function moved(): void {
  if (currentRoot !== null && !holdRoom(currentRoot)) render();
}

// navigate pushes a new URL (fragment included) and renders it without a reload.
export function navigate(url: string): void {
  history.pushState(null, "", url);
  render();
}

// startRouter renders into root and re-renders on popstate and hashchange (a changed fragment
// is another room key). A page that cannot encrypt shows why instead of any view.
export function startRouter(root: HTMLElement): void {
  if (!canEncrypt()) {
    root.replaceChildren(renderInsecurePage());
    return;
  }
  currentRoot = root;
  window.addEventListener("popstate", moved);
  window.addEventListener("hashchange", moved);
  render();
}
