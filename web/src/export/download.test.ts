import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadText, exportFileName } from "./download";

const noon = new Date(2026, 10, 27, 12).getTime(); // local time, as the date in the name

describe("exportFileName", () => {
  it.each([
    ["My Project!", "my-project-2026-11-27.md"],
    ["  Q3 / Q4 -- plan  ", "q3-q4-plan-2026-11-27.md"],
    ["../../etc/passwd", "etc-passwd-2026-11-27.md"],
    ["2026年计划", "2026-2026-11-27.md"],
    ["项目计划", "board-2026-11-27.md"],
    ["🚀 ✨ !!!", "board-2026-11-27.md"],
    ["", "board-2026-11-27.md"],
  ])("names the file of %j", (room, file) => {
    expect(exportFileName(room, noon, "md")).toBe(file);
  });

  it("uses the extension and the local date, also late in the evening and early in the morning", () => {
    expect(exportFileName("a", new Date(2026, 0, 5, 23, 59).getTime(), "json")).toBe("a-2026-01-05.json");
    expect(exportFileName("a", new Date(2026, 0, 5, 0, 1).getTime(), "json")).toBe("a-2026-01-05.json");
  });

  it("cuts a long name to 60 characters and leaves no dash at the cut", () => {
    expect(exportFileName("x".repeat(200), noon, "md")).toBe(`${"x".repeat(60)}-2026-11-27.md`);
    expect(exportFileName(`${"x".repeat(59)} yyy`, noon, "md")).toBe(`${"x".repeat(59)}-2026-11-27.md`);
  });
});

describe("downloadText", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clicks a link with the file name and the text, and releases the text", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fake");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const fetched = vi.spyOn(globalThis, "fetch");
    let file = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      file = `${this.download} ${this.href}`;
    });
    downloadText("plan.md", "text/markdown;charset=utf-8", "# Plän\n");
    expect(file).toBe("plan.md blob:fake");
    const blob = create.mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe("text/markdown;charset=utf-8");
    expect(blob.size).toBe(8); // UTF-8: the ä has two bytes
    vi.advanceTimersByTime(0);
    expect(revoke).toHaveBeenCalledWith("blob:fake");
    expect(fetched).not.toHaveBeenCalled();
  });

  it("throws download_failed when the browser refuses", () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      throw new TypeError("no");
    });
    expect(() => downloadText("plan.md", "text/markdown", "x")).toThrow(new Error("download_failed"));
  });
});
