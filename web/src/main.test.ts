import { describe, expect, it, vi } from "vitest";
// Loaded once while the file is collected, outside the test's 5 s: the test's import of ./main
// otherwise transforms the whole app (./router and everything behind it) on a cold cache inside
// the test, which a busy machine pushed past the timeout (P2-FIX-26). vi.resetModules() re-runs
// the modules, not the transform.
import "./router";

describe("main boot", () => {
  it("starts the router into #app", async () => {
    vi.resetModules();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const app = document.createElement("div");
    app.id = "app";
    document.body.append(app);
    await import("./main");
    // location is "/" in jsdom, so the start view renders.
    expect(app.querySelector("h1")?.textContent).toBe("Kanished");
    // Without a personal code the start of the page asks the server for nothing.
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    app.remove();
    vi.unstubAllGlobals();
  });
});
