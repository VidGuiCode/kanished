// The export of the room (P4-03): two files that this browser makes from the board on the screen, for every role.
// Nothing goes to the server, so it works without a connection too.
import { downloadText, exportFileName } from "../export/download";
import { boardToJson } from "../export/json";
import { boardToMarkdown } from "../export/markdown";
import type { RoomSession } from "../room/session";
import { showCopied } from "../ui/copy";
import { openDialog } from "../ui/dialog";
import { h, textButton } from "../ui/dom";
import { say } from "../ui/form";
import { radioLabel } from "./ai-ways";

// fileButton saves one file for each press: of two at once a browser can keep the second one back, and the page is
// not told. error is where it says that a file could not be saved.
export function fileButton(
  session: RoomSession,
  kind: "md" | "json",
  label: string,
  error: HTMLElement,
  o: { now?: () => number; archived?: HTMLInputElement; onSaved?: () => void } = {},
): HTMLElement {
  const el = textButton(label, "secondary-button", () => {
    const { state } = session;
    const at = (o.now ?? Date.now)();
    say(error, "");
    try {
      const [mime, text] = kind === "md"
        ? ["text/markdown", boardToMarkdown(state, { exportedAt: at, includeArchived: o.archived?.checked ?? true, revoked: session.isRevoked })]
        : ["application/json", boardToJson(state, at)];
      downloadText(exportFileName(state.name, at, kind), `${mime};charset=utf-8`, text as string);
      o.onSaved?.();
      showCopied(el, label, "Downloaded");
    } catch {
      say(error, "The file could not be saved. Try again.");
    }
  });
  return el;
}

// errorLine is the empty line for such an error.
export function errorLine(): HTMLElement {
  const error = h("p", { class: "dialog-error", role: "alert" });
  say(error, "");
  return error;
}

// openExportDialog opens the dialog. onDone runs when it is gone and says whether a file was saved.
export function openExportDialog(session: RoomSession, o: { now?: () => number; onDone?: (exported: boolean) => void } = {}): void {
  void session.checkTokens(); // the Markdown file marks revoked agents
  let exported = false;
  const archived = h("input", { type: "checkbox", checked: true });
  const error = errorLine();
  const done = (): void => o.onDone?.(exported);
  const button = (label: string, kind: "md" | "json"): HTMLElement =>
    fileButton(session, kind, label, error, { now: o.now, archived, onSaved: () => (exported = true) });
  const markdown = button("Download Markdown", "md");
  const body = h(
    "div",
    "dialog-body",
    h("p", {}, "The export is made in this browser and saved on this device. It contains everything on the board in readable form — keep it safe."),
    radioLabel(archived, "Include archived cards in the Markdown file"),
    h("div", "export-actions", markdown, button("Download JSON", "json")),
    error,
    h("div", "dialog-actions", textButton("Close", "dialog-cancel", () => {
      dialog.close();
      done();
    })),
  );
  const dialog = openDialog("Export this room", body, markdown, done);
}
