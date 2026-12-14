// The page of an address that is not part of the app. Same layout as every error page
// (views/error-page.ts, P2-FIX-37).
import { clear } from "../ui/dom";
import { renderErrorPage } from "./error-page";

// renderNotFound renders "Page not found" with the way back to the start page. onBack goes there
// without a reload (the router's navigate).
export function renderNotFound(root: HTMLElement, onBack: () => void): void {
  clear(root);
  root.append(
    renderErrorPage({
      title: "Page not found",
      text: "This address does not belong to a room or to a page of Kanished.",
      onBack,
    }),
  );
}
