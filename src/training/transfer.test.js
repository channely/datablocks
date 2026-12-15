// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { canvasFile, sendCanvasTransfer, takeCanvasTransfer } from "./transfer.js";

function tabs() {
  const initial = new URL("https://example.com/pipeline/");
  const win = {
    location: initial,
    open: vi.fn((url) => {
      win.location = new URL(url);
    }),
    history: {
      replaceState: vi.fn((_state, _title, relative) => {
        win.location = new URL(relative, initial);
      }),
    },
  };
  vi.stubGlobal("window", win);
  return win;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("canvas handoff", () => {
  it("sends a single exact JSONL snapshot over a same-origin channel", async () => {
    const win = tabs();
    const rows = [{ user: "测试\n两行", assistant: "参见 💡" }, { messages: [{ content: "答" }] }];
    const file = canvasFile(rows);
    const finish = vi.fn();
    const cancel = sendCanvasTransfer(file, finish);
    try {
      const target = win.location;
      expect(target.origin).toBe("https://example.com");
      expect(target.pathname).toMatch(/\/training.html$/);
      expect(target.search).toEqual("");
      expect(target.hash).toMatch(/^#canvas-transfer=[\da-f-]{36}$/u);
      expect(win.open).toHaveBeenCalledWith(target.href, "_blank", "noopener,noreferrer");
      const received = await takeCanvasTransfer();
      expect(received.name).toBe(file.name);
      expect(received.type).toBe("application/x-ndjson");
      expect((await received.text()).trim().split("\n").map(JSON.parse)).toEqual(rows);
      expect(win.location.hash).toBe("");
      expect(await takeCanvasTransfer()).toBeNull();
      expect(finish).toHaveBeenCalledExactlyOnceWith(true);
    } finally {
      cancel();
    }
  });

  it("expires abandoned transfers, leaves unrelated hashes alone and rejects malformed IDs", async () => {
    const win = tabs();
    win.location.hash = "#other";
    expect(await takeCanvasTransfer()).toBeNull();
    expect(win.location.hash).toBe("#other");
    win.location.hash = "#canvas-transfer=invalid";
    await expect(takeCanvasTransfer()).rejects.toThrow("过期");
    vi.useFakeTimers();
    const finish = vi.fn();
    sendCanvasTransfer(canvasFile([{ text: "test" }]), finish);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(finish).toHaveBeenCalledExactlyOnceWith(false);
    const result = expect(takeCanvasTransfer()).rejects.toThrow("过期");
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
  });

  it("rejects invalid, non-object and oversized UTF-8 rows before opening a tab", () => {
    expect(() => canvasFile([])).toThrow("non-empty");
    expect(() => canvasFile([{}, null])).toThrow("Row 2");
    expect(() => canvasFile([{}, { nested: 1n }])).toThrow("Row 2");
    expect(() => canvasFile([{ text: "中".repeat(350_000) }])).toThrow("1 MiB");
  });
});
