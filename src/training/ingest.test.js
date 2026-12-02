// @vitest-environment node
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { getTrainingFormat, readTrainingFile } from "./ingest.js";

async function collect(file) {
  const batches = [];
  for await (const batch of readTrainingFile(file)) {
    batches.push(batch);
  }
  return {
    rows: batches.flatMap((batch) => batch.rows),
    rejects: batches.flatMap((batch) => batch.rejects),
    batches,
  };
}

const readFile = (name, ...parts) => collect(new File(parts, name));

function chunkedJson(text, chunkSize) {
  const all = new TextEncoder().encode(text);
  return {
    name: "chunks.json",
    size: all.length,
    slice(start = 0, end = all.length) {
      const bytes = all.slice(start, end);
      return {
        arrayBuffer: async () => bytes.buffer,
        stream() {
          let position = 0;
          return new ReadableStream({
            pull(controller) {
              if (position >= bytes.length) controller.close();
              else controller.enqueue(bytes.subarray(position, (position += chunkSize)));
            },
          });
        },
      };
    },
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

  it("frames inline JSON array items across byte, newline, bracket, and quote boundaries", async () => {
    const original = {
      id: "001",
      messages: [{ role: "user", content: '示例 "引号", []{} \\' }],
      nested: [{ array: [1, { text: "最终" }] }],
    };
    const result = await collect(
      chunkedJson(
        `\uFEFF[\r\n ${JSON.stringify(original)}, false, {"invalid":bad}, {"id":"004"},\r\n [2], {"id":"006"}\r\n ]`,
        1,
      ),
    );
    expect(result.rows).toEqual([
      { line: 2, recordNumber: 1, original },
      { line: 2, recordNumber: 4, original: { id: "004" } },
      { line: 3, recordNumber: 6, original: { id: "006" } },
    ]);
    expect(result.rejects).toMatchObject([
      { line: 2, recordNumber: 2, reason: expect.stringContaining("对象"), sample: "false" },
      { line: 2, recordNumber: 3, reason: expect.stringContaining("有效的 JSON") },
      { line: 3, recordNumber: 5, sample: "[2]" },
    ]);
    expect(result.batches.at(-1)).toMatchObject({
      columns: ["id", "messages", "nested"],
      processed: 6,
    });
  });

  it("bounds JSON array batches by record count and source bytes while recovering oversized items", async () => {
    const small = await readFile(
      "small.json",
      `[${'{"text":"例子"},'.repeat(599)}{"text":"最后一个"}]`,
    );
    expect(small.batches.map(({ rows }) => rows.length)).toEqual([256, 256, 88]);
    expect(small.batches.map(({ processed }) => processed)).toEqual([256, 512, 600]);
    expect(small.rows.at(-1)).toMatchObject({ line: 1, recordNumber: 600 });
    const text = "x".repeat(700 * 1024);
    const one = JSON.stringify({ text });
    const large = await readFile(
      "large.json",
      `[${one},${one},${one},{"text":"${"中".repeat(400_000)}"},{"text":"有效"}]`,
    );
    expect(large.batches.map(({ rows, rejects }) => rows.length + rejects.length)).toEqual([2, 3]);
    expect(large.rejects).toMatchObject([
      { line: 1, recordNumber: 4, reason: expect.stringContaining("1 MiB"), sample: "" },
    ]);
    expect(large.rows.at(-1)).toMatchObject({
      line: 1,
      recordNumber: 5,
      original: { text: "有效" },
    });
  });

  it.each([
    ['{"instructions":[{"id":1}]}', 0, "顶层须为"],
    ["[] [1]", 0, "结束括号后"],
    ["[{},]", 1, "缺少数组元素"],
    ["[{} {}]", 0, "元素后需要逗号"],
    ['[{},{"bad":[1}}]', 1, "括号不匹配"],
    ["[{}, {", 1, "数组未完整关闭"],
    ["[1 2]", 0, "元素后需要逗号"],
  ])(
    "reports broken JSON array syntax and retains completed siblings in %s",
    async (text, count, reason) => {
      const reader = readTrainingFile(new File([text], "broken.json"));
      if (count) {
        const batch = await reader.next();
        expect(batch.value.rows).toHaveLength(count);
        expect(batch.value.rows[0]).toMatchObject({ line: 1, recordNumber: 1, original: {} });
      }
      await expect(reader.next()).rejects.toMatchObject({
        code: "invalid_json_array",
        message: expect.stringContaining(reason),
      });
    },
  );

  it("recognizes named arrays, extensionless JSON MIME, and empty closed arrays", async () => {
    const known = new File(["[]"], "data.JSON", { type: "text/plain" });
    const mime = new File(["[ ]"], "data", { type: "application/json" });
    const knownLines = new File(["{}"], "data.jsonl", { type: "application/json" });
    expect(getTrainingFormat(known)).toBe("json");
    expect(getTrainingFormat(mime)).toBe("json");
    expect(getTrainingFormat(knownLines)).toBe("jsonl");
    expect(() =>
      getTrainingFormat(new File(["[]"], "data.txt", { type: "application/json" })),
    ).toThrow("JSON 数组文件");
    expect((await collect(mime)).batches).toEqual([
      { rows: [], rejects: [], columns: [], processed: 0, bytesRead: mime.size },
    ]);
  });

  it("honors cancellation after yielding a JSON array batch from a single chunk", async () => {
    const file = new File([`[${'{"text":"例子"},'.repeat(599)}{}]`], "rows.json");
    const controller = new AbortController();
    const reader = readTrainingFile(file, { signal: controller.signal });
    expect((await reader.next()).value.rows).toHaveLength(256);
    controller.abort();
    await expect(reader.next()).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("gzip JSONL training shards", () => {
  const gzipFile = (text, name = "fictional.jsonl.gz") => new File([gzipSync(text)], name);

  it("recognizes only named JSONL gzip aliases", () => {
    for (const name of ["rows.JSONL.GZ", "rows.NDJSON.gz", "dolma-shape.json.gz"]) {
      expect(getTrainingFormat(gzipFile("{}", name))).toBe("jsonl-gzip");
    }
    for (const name of ["rows.gz", "rows.gzip", "rows.zip"]) {
      const mislabeled = new File(["{}"], name, { type: "application/x-ndjson" });
      expect(() => getTrainingFormat(mislabeled)).toThrow("JSONL");
    }
  });

  it("handles a leading BOM, uncompressed lines, strict UTF-8 and the record cap", async () => {
    const source = Buffer.concat([
      Buffer.from('\uFEFF{"id":"001","text":"第一行"}\r\nbroken\r\n'),
      Buffer.from([255, 10]),
      Buffer.from('{"large":"' + "x".repeat(2 ** 20) + '"}\n{"id":"002","text":"最终"}'),
    ]);
    const file = gzipFile(source, "fictional.ndjson.gz");
    const result = await collect(file);
    expect(result.rows).toEqual([
      { line: 1, original: { id: "001", text: "第一行" } },
      { line: 5, original: { id: "002", text: "最终" } },
    ]);
    expect(result.rejects).toMatchObject([
      { line: 2, reason: expect.stringContaining("有效的 JSON"), sample: "broken" },
      { line: 3, reason: expect.stringContaining("UTF-8"), sample: "" },
      { line: 4, reason: expect.stringContaining("1 MiB"), sample: "" },
    ]);
    expect(result.batches.at(-1).bytesRead).toBe(file.size);
  });

  it("uses compressed bytes and yields bounded batches across compressed input slices", async () => {
    const source = Array.from({ length: 600 }, (_, index) =>
      JSON.stringify({ index, text: createHash("sha256").update(String(index)).digest("hex") }),
    ).join("\n");
    const file = gzipFile(source, "dolma-shape.json.gz");
    expect(file.size).toBeGreaterThan(4 * 1024);
    const result = await collect(file);
    expect(result.batches.map(({ rows }) => rows.length)).toEqual([256, 256, 88]);
    expect(result.rows[256]).toMatchObject({ line: 257, original: { index: 256 } });
    const progress = result.batches.map(({ bytesRead }) => bytesRead);
    expect(progress).toEqual(progress.toSorted((a, b) => a - b));
    expect(progress[0]).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(file.size);
  });

  it("rejects a top-level compressed JSON array before returning any records", async () => {
    const file = gzipFile('\uFEFF \n[\n{"text":"虚构条目"}\n]\n', "ambiguous.json.gz");
    await expect(collect(file)).rejects.toMatchObject({ code: "unsupported_gzip_json_array" });
  });

  it("fails with an explicit error for corrupted, truncated or non-gzip bytes", async () => {
    const compressed = gzipSync('{"text":"虚构条目"}\n');
    const corrupt = Buffer.from(compressed);
    corrupt[corrupt.length - 8] ^= 1;
    for (const bytes of [
      corrupt,
      compressed.subarray(0, compressed.length - 5),
      Buffer.from("{}"),
    ]) {
      await expect(collect(new File([bytes], "broken.jsonl.gz"))).rejects.toMatchObject({
        code: "invalid_gzip",
      });
    }
  });

  it("reports browsers lacking native gzip support", async () => {
    vi.stubGlobal("DecompressionStream", undefined);
    try {
      await expect(collect(gzipFile("{}"))).rejects.toMatchObject({ code: "gzip_unavailable" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("honors cancellation after a decompressed import batch", async () => {
    const controller = new AbortController();
    const reader = readTrainingFile(gzipFile('{"text":"虚构条目"}\n'.repeat(600)), {
      signal: controller.signal,
    });
    expect((await reader.next()).value.rows).toHaveLength(256);
    controller.abort();
    await expect(reader.next()).rejects.toMatchObject({ name: "AbortError" });
  });
});
