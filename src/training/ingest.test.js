// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readTrainingFile } from "./ingest.js";

async function readFile(name, ...parts) {
  const batches = [];
  for await (const batch of readTrainingFile(new File(parts, name))) {
    batches.push(batch);
  }
  return {
    rows: batches.flatMap((batch) => batch.rows),
    rejects: batches.flatMap((batch) => batch.rejects),
    batches,
  };
}

describe("training file ingestion", () => {
  it("preserves original CSV strings, quoted line breaks and physical row positions", async () => {
    const result = await readFile(
      "tickets.CSV",
      '\uFEFF"id","text"\r\n001,"第一行\r\n第二行,有""引号"""\r\n002,bad,extra\r\n\uFEFF003,结束',
    );
    expect(result.rows).toEqual([
      { line: 2, original: { id: "001", text: '第一行\r\n第二行,有"引号"' } },
      { line: 5, original: { id: "\uFEFF003", text: "结束" } },
    ]);
    expect(result.rejects).toMatchObject([{ line: 4, sample: "002,bad,extra" }]);
    expect(result.batches.at(-1)).toMatchObject({ columns: ["id", "text"], processed: 3 });
  });

  it("reassembles UTF-8 and quoted CSV records spanning stream chunks", async () => {
    const text = `${"x".repeat(65522)}中\n接下来`;
    const result = await readFile("boundary.csv", `id,text\nabc,"${text}"\nnext,完整`);
    expect(result.rows).toEqual([
      { line: 2, original: { id: "abc", text } },
      { line: 4, original: { id: "next", text: "完整" } },
    ]);
  });

  it("handles bad JSONL lines, unsupported roots and invalid UTF-8 without losing good rows", async () => {
    const result = await readFile(
      "tickets.jsonl",
      '\uFEFF{"id":"001", "messages":[{"role":"user","content":"你好"}]}\n\nnot json\n[1]\n',
      new Uint8Array([255, 10]),
      '{"id":"002", "text":"完成"}',
    );
    expect(result.rows).toMatchObject([
      { line: 1, original: { id: "001", messages: [{ role: "user", content: "你好" }] } },
      { line: 6, original: { id: "002", text: "完成" } },
    ]);
    expect(result.rejects).toMatchObject([
      { line: 3, sample: "not json" },
      { line: 4, sample: "[1]" },
      { line: 5, sample: "" },
    ]);
    expect(result.batches.at(-1)).toMatchObject({
      columns: ["id", "messages", "text"],
      processed: 5,
    });
  });

  it("skips oversized quoted records and continues with the next logical row", async () => {
    const result = await readFile(
      "large.csv",
      `id,text\n001,"${"x".repeat(2 ** 20)}\nend"\n002,ok`,
    );
    expect(result.rows).toEqual([{ line: 4, original: { id: "002", text: "ok" } }]);
    expect(result.rejects).toMatchObject([{ line: 2, sample: "" }]);
  });

  it("yields bounded batches with cumulative progress", async () => {
    const result = await readFile("rows.jsonl", '{"text":"例子"}\n'.repeat(600));
    expect(result.batches.map(({ rows }) => rows.length)).toEqual([256, 256, 88]);
    expect(result.batches.map(({ processed }) => processed)).toEqual([256, 512, 600]);
  });

  it("reports ambiguous CSV headers and closed empty formats clearly", async () => {
    await expect(readFile("bad.csv", "id,id\n1,2")).rejects.toMatchObject({
      code: "invalid_csv_header",
    });
    await expect(readFile("empty.csv", "\n")).rejects.toMatchObject({
      code: "missing_csv_header",
    });
    const headerOnly = await readFile("header.csv", "id,text");
    expect(headerOnly.batches).toMatchObject([{ columns: ["id", "text"], processed: 0 }]);
  });

  it("honors an aborted import", async () => {
    const controller = new AbortController();
    controller.abort();
    const rows = readTrainingFile(new File(['{"text":"例子"}'], "rows.jsonl"), {
      signal: controller.signal,
    });
    await expect(rows.next()).rejects.toMatchObject({ name: "AbortError" });
  });
});
