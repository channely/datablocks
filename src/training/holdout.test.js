// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readEvaluationHoldout } from "./holdout.js";

const fixture = (...parts) => new File(parts, "fictional-eval.jsonl");
const promptRow = (prompt) => JSON.stringify({ prompt });

describe("evaluation reference set", () => {
  it("normalizes reference prompts, checks every user turn and exposes only the summary", async () => {
    const body = [
      "\uFEFF" + promptRow("  Cafe\u0301\t\u202f终点!\n下一行 "),
      promptRow("Café 终点! 下一行"),
      JSON.stringify({ prompt: "核对格式。", unrelated: "虚构来源元数据" }),
      "",
    ].join("\r\n");
    const { matches, summary } = await readEvaluationHoldout(
      new File([body], "fictional-eval.JSONL"),
    );
    expect(summary).toEqual({
      policy: "exact-normalized-user-turn-v1",
      referenceRows: 3,
      uniquePrompts: 2,
      sha256: createHash("sha256").update(body).digest("hex"),
    });
    expect(
      matches([
        { role: "system", content: "辅助说明" },
        { role: "user", content: "一个不同的问题" },
        { role: "assistant", content: "回复内容" },
        { role: "user", content: "\nCafé\n\n终点!\u0085下一行\t" },
      ]),
    ).toBe(true);
    expect(matches([{ role: "user", content: "核对格式。" }])).toBe(true);
    expect(
      matches([
        { role: "system", content: "核对格式。" },
        { role: "assistant", content: "核对格式。" },
        { role: "user", content: "café 终点! 下一行" },
        { role: "user", content: "Café 终点？ 下一行" },
      ]),
    ).toBe(false);
    expect(matches(null)).toBe(false);
  });

  it.each([
    "   ",
    promptRow("\u2003"),
    '{"prompt":42}',
    '[{"prompt":"测试行"}]',
    '{"other":"测试行"}',
    '{"prompt":"测试行"',
  ])("rejects a reference after a bad second line (%s)", async (bad) => {
    const failure = readEvaluationHoldout(fixture(promptRow("首行合法") + "\n" + bad + "\n"));
    await expect(failure).rejects.toMatchObject({
      code: "invalid_holdout_row",
      message: expect.stringContaining("第 2 行"),
    });
  });

  it("rejects empty, wrongly typed and malformed UTF-8 files", async () => {
    await expect(readEvaluationHoldout(fixture(""))).rejects.toMatchObject({
      code: "empty_holdout",
    });
    await expect(
      readEvaluationHoldout(new File([promptRow("格式错误")], "fictional-eval.json")),
    ).rejects.toMatchObject({ code: "invalid_holdout_format" });
    await expect(
      readEvaluationHoldout(fixture(promptRow("首行合法") + "\n", new Uint8Array([0xc3, 0x28]))),
    ).rejects.toMatchObject({ code: "invalid_holdout_utf8" });
  });

  it("limits bytes and physical records even when every prompt is a duplicate", async () => {
    await expect(
      readEvaluationHoldout(fixture(new Uint8Array(5 * 1024 * 1024 + 1))),
    ).rejects.toMatchObject({ code: "holdout_too_large" });
    const row = promptRow("重复的评测提示") + "\n";
    const allowed = await readEvaluationHoldout(fixture(row.repeat(25_000)));
    expect(allowed.summary).toMatchObject({ referenceRows: 25_000, uniquePrompts: 1 });
    await expect(readEvaluationHoldout(fixture(row.repeat(25_001)))).rejects.toMatchObject({
      code: "holdout_too_many_rows",
    });
  });

  it("stops when cancelled without producing a usable partial reference", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      readEvaluationHoldout(fixture(promptRow("已取消")), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
