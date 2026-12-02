// @vitest-environment node
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { createTrainingEngine } from "./worker.js";
import { openTrainingDb, writeRecords } from "./db.js";
import { createSha256 } from "./sha256.js";
import { createHash, randomBytes } from "node:crypto";

function setup(template = "sft") {
  const database = `training-test-${crypto.randomUUID()}`;
  const engine = createTrainingEngine({ database });
  const create = () => engine.run("createProject", { name: "交付样本", template });
  return { database, engine, create };
}

const csv = (text) => new File([text], "support.csv", { type: "text/csv" });
const jsonl = (text) => new File([text], "support.jsonl");
const lines = (records) => records.map((row) => JSON.stringify(row)).join("\n");
const user = (content) => ({ role: "user", content });
const assistant = (content, weight) => ({ role: "assistant", content, weight });

describe("training data workflow", () => {
  it("keeps original data, conflicts, and rejects distinct and exports only approved rows", async () => {
    const { engine, create } = setup();
    const { id: projectId } = await create();
    const { project } = await engine.run("importFile", {
      projectId,
      file: jsonl(
        lines([
          { source: "001", user: "相同问题", assistant: "答案甲" },
          { source: "002", user: "相同问题", assistant: "答案乙" },
          { source: "001", user: "不同问题", assistant: "其他答案" },
          { source: "003", user: "另一个问题", assistant: "额外答案" },
          { source: "003", user: "另一个问题", assistant: "额外答案" },
          { source: "004", user: "没有答案", assistant: "" },
        ]) + "\n{bad",
      ),
    });
    expect(project.rawCount).toBe(6);
    expect(project.rejectedCount).toBe(1);
    expect((await engine.run("listRows", { projectId, view: "rejected" })).rows[0]).toMatchObject({
      line: 7,
      ordinal: 7,
    });

    const prepared = await engine.run("applyRecipe", { projectId });
    expect(prepared.counts).toMatchObject({ conflict: 2, duplicate: 1, pending: 3 });
    const conflicts = await engine.run("listRows", { projectId, status: "conflict", limit: 1 });
    expect(conflicts.rows[0]).toMatchObject({ original: { source: "001" }, status: "conflict" });
    expect(
      (await engine.run("listRows", { projectId, status: "conflict", after: conflicts.next })).rows,
    ).toHaveLength(1);

    for (const rowId of [1, 3, 4]) {
      await engine.run("reviewRow", { projectId, rowId, decision: "approved" });
    }
    await expect(
      engine.run("reviewRow", { projectId, rowId: 2, decision: "approved" }),
    ).rejects.toMatchObject({ code: "duplicate_approval" });
    await expect(
      engine.run("reviewRow", { projectId, rowId: 6, decision: "approved" }),
    ).rejects.toMatchObject({ code: "row_invalid" });

    const info = await engine.run("exportInfo", { projectId, seed: 42, validationPercent: 50 });
    expect(info.split.train + info.split.validation).toBe(3);
    expect(info.split.groups).toBe(2);
    const parts = await Promise.all(
      ["train", "validation"].map((split) =>
        engine.run("exportPage", { projectId, snapshot: info.snapshot, split }),
      ),
    );
    const prompts = parts.map(({ lines }) =>
      lines.map((line) => JSON.parse(line).messages[0].content),
    );
    expect(prompts.flat()).not.toContain("没有答案");
    expect(prompts.some((part) => part.includes("相同问题") && part.includes("不同问题"))).toBe(
      true,
    );

    await engine.run("updateProject", { projectId, reviewMinutes: 15 });
    await expect(
      engine.run("exportPage", { projectId, snapshot: info.snapshot, split: "train" }),
    ).rejects.toMatchObject({ code: "stale_export" });
  });

  it("keeps one conflict representative per validated output across repeated source groups", async () => {
    const { engine, create } = setup("classification");
    const { id: projectId } = await create();
    await engine.run("updateProject", { projectId, allowedLabels: ["甲", "乙"] });
    const input = "café 工单";
    const repeated = { first: 135, second: 138 };
    const records = [
      { source: "invalid-first", text: input, label: "范围外" },
      { source: "A1", text: " cafe\u0301 工单\r\n ", label: " 甲 " },
      ...Array.from({ length: repeated.first }, (_, i) => ({
        source: `copy-A-${i}`,
        text: input,
        label: "甲",
      })),
      { source: "B1", text: input, label: "乙" },
      ...Array.from({ length: repeated.second }, (_, i) => ({
        source: `copy-B-${i}`,
        text: input,
        label: "乙",
      })),
      { source: "copy-A-134", text: "相关附件查询", label: "甲" },
      { source: "copy-B-137", text: "相关售后查询", label: "乙" },
      { source: "invalid-first", text: "处理进度查询", label: "甲" },
    ];
    await engine.run("importFile", { projectId, file: jsonl(lines(records)) });
    const cleaned = await engine.run("applyRecipe", { projectId });
    expect(cleaned.counts).toMatchObject({
      conflict: 2,
      duplicate: repeated.first + repeated.second,
      invalid: 1,
      pending: 3,
    });
    const conflicts = await engine.run("listRows", { projectId, status: "conflict" });
    expect(conflicts.rows.map(({ ordinal, target }) => [ordinal, target])).toEqual([
      [2, "甲"],
      [repeated.first + 3, "乙"],
    ]);

    await engine.run("reviewRow", { projectId, rowId: 2, decision: "approved" });
    await expect(
      engine.run("reviewRow", {
        projectId,
        rowId: repeated.first + 3,
        decision: "approved",
      }),
    ).rejects.toMatchObject({ code: "duplicate_approval" });
    for (const rowId of [records.length - 2, records.length - 1, records.length]) {
      await engine.run("reviewRow", { projectId, rowId, decision: "approved" });
    }
    const delivery = await engine.run("exportInfo", { projectId, validationPercent: 50 });
    expect(delivery.split).toMatchObject({ groups: 1, train: 4, validation: 0 });
  });

  it("keeps shared supervised prompts and linked source groups in the same streamed split", async () => {
    const { engine, create } = setup();
    const { id: projectId } = await create();
    const common = user("如何查看 café 工单？");
    const records = [
      { messages: [user(" 如何查看 cafe\u0301 工单？ "), assistant("独立样本答案")] },
      {
        source: "同源桥接",
        messages: [common, assistant("分支甲的答案"), user("分支甲追问"), assistant("回答甲")],
      },
      {
        messages: [common, assistant("分支乙的答案"), user("分支乙追问"), assistant("回答乙")],
      },
      { source: "同源桥接", messages: [user("桥接问题"), assistant("桥接答案")] },
      { messages: [user("独立问题甲"), assistant("答复甲")] },
      { messages: [user("独立问题乙"), assistant("答复乙")] },
      {
        messages: [
          user("没有独立样本的共同前缀"),
          assistant("甲"),
          user("追问甲"),
          assistant("答复甲"),
        ],
      },
      {
        messages: [
          user("没有独立样本的共同前缀"),
          assistant("乙"),
          user("追问乙"),
          assistant("答复乙"),
        ],
      },
    ];
    await engine.run("importFile", { projectId, file: jsonl(lines(records)) });
    const prepared = await engine.run("applyRecipe", { projectId });
    expect(prepared.counts).toMatchObject({ pending: records.length });
    for (const rowId of records.keys()) {
      await engine.run("reviewRow", { projectId, rowId: rowId + 1, decision: "approved" });
    }

    for (const seed of [0, 1, 42]) {
      const { snapshot, split } = await engine.run("exportInfo", {
        projectId,
        seed,
        validationPercent: 50,
      });
      expect(split).toMatchObject({ policy: "source-and-supervised-prompt-v1", groups: 4, seed });
      const exported = {};
      for (const partition of ["train", "validation"]) {
        const output = [];
        let after = 0;
        do {
          const page = await engine.run("exportPage", {
            projectId,
            snapshot,
            split: partition,
            after,
            limit: 1,
          });
          output.push(...page.lines.map((line) => JSON.parse(line).messages[0].content));
          after = page.next;
        } while (after !== null);
        expect(output).toHaveLength(split[partition]);
        exported[partition] = output;
      }
      expect(exported.train.length + exported.validation.length).toBe(records.length);
      const linked = Object.values(exported).find((prompts) => prompts.includes("桥接问题"));
      expect(linked.filter((prompt) => prompt === common.content)).toHaveLength(3);
      expect(
        Object.values(exported)
          .map((prompts) => prompts.filter((prompt) => prompt === "没有独立样本的共同前缀").length)
          .sort(),
      ).toEqual([0, 2]);
    }
  });

  it("retains weight-zero turns as context without treating them as supervised prompts", async () => {
    const { engine, create } = setup();
    const { id: projectId } = await create();
    const opening = user("开场提问");
    const followup = user("共同追问");
    const context = [opening, assistant("仅作为上下文的答复", 0), followup];
    const records = [
      { messages: [opening, assistant("独立的开场答复")] },
      { messages: [...context, assistant("独立的追问答复")] },
      {
        messages: [...context, assistant("分支追问答复"), user("继续追问"), assistant("最终答复")],
      },
      { messages: [opening, assistant("不同的上下文答复", 0), followup, assistant("其他答复")] },
    ];
    await engine.run("importFile", { projectId, file: jsonl(lines(records)) });
    await engine.run("applyRecipe", { projectId });
    for (const rowId of records.keys()) {
      await engine.run("reviewRow", { projectId, rowId: rowId + 1, decision: "approved" });
    }
    const { split } = await engine.run("exportInfo", { projectId, validationPercent: 50 });
    expect(split.groups).toBe(3);
    expect(split.train + split.validation).toBe(4);
  });

  it("builds export groups from approved edits without re-running a stored recipe", async () => {
    const { database, engine, create } = setup();
    const { id: projectId } = await create();
    const standalone = [user("查找客服记录"), assistant("打开记录列表")];
    const original = [user("另一个流程"), assistant("打开页面"), user("追问"), assistant("答复")];
    await engine.run("importFile", {
      projectId,
      file: jsonl(lines([{ messages: standalone }, { messages: original }])),
    });
    const prepared = await engine.run("applyRecipe", { projectId });
    await engine.run("reviewRow", { projectId, rowId: 1, decision: "approved" });
    await engine.run("reviewRow", { projectId, rowId: 2, decision: "approved" });
    const earlier = await engine.run("exportInfo", { projectId });
    expect(earlier.split.groups).toBe(2);

    const revised = [...standalone, ...original.slice(2)];
    await engine.run("reviewRow", {
      projectId,
      rowId: 2,
      decision: "approved",
      value: { messages: revised },
    });
    await expect(
      engine.run("exportPage", { projectId, snapshot: earlier.snapshot, split: "train" }),
    ).rejects.toMatchObject({ code: "stale_export" });
    const reopened = createTrainingEngine({ database });
    const current = await reopened.run("exportInfo", { projectId, validationPercent: 99 });
    expect(current.project.recipeVersion).toBe(prepared.recipeVersion);
    expect(current.split).toMatchObject({ groups: 1, train: 2, validation: 0 });
    const page = await reopened.run("exportPage", {
      projectId,
      snapshot: current.snapshot,
      split: "train",
    });
    expect(page.lines.map((line) => JSON.parse(line))).toEqual([
      { messages: JSON.parse(JSON.stringify(standalone)) },
      { messages: JSON.parse(JSON.stringify(revised)) },
    ]);
  });

  it("resumes a paused import exactly once and restores locally after opening another engine", async () => {
    const { database, engine, create } = setup("classification");
    const { id: projectId } = await create();
    const file = csv(
      "source,text,label\n" +
        Array.from({ length: 650 }, (_, index) => `000${index},输入内容 ${index},标签\n`).join(""),
    );
    const controller = new AbortController();
    await expect(
      engine.run(
        "importFile",
        { projectId, file },
        {
          signal: controller.signal,
          progress: ({ phase }) => {
            if (phase === "import") controller.abort();
          },
        },
      ),
    ).rejects.toThrow();
    const paused = await engine.run("getProject", { projectId });
    expect(paused.rawCount).toBeGreaterThan(0);
    expect(paused.rawCount).toBeLessThan(650);
    expect(paused.imports[0].status).toBe("paused");

    const reopened = createTrainingEngine({ database });
    const applied = await reopened.run("importFile", { projectId, file });
    expect(applied.project.rawCount).toBe(650);
    expect(applied.project.imports).toHaveLength(1);
    const raw = await reopened.run("listRows", { projectId, view: "raw" });
    expect(raw.rows[0].original.source).toBe("0000");
    expect((await reopened.run("importFile", { projectId, file })).alreadyImported).toBe(true);
  });

  it("masks selected AI fields, rejects stale suggestions, and persists interrupted jobs", async () => {
    const { database, engine, create } = setup("classification");
    const { id: projectId } = await create();
    await engine.run("importFile", {
      projectId,
      file: csv("source,text,label\ncase-1,联系 reader@example.test 或 13800000000,支持\n"),
    });
    await engine.run("applyRecipe", { projectId });
    const selected = await engine.run("selectAiRows", { projectId });
    expect(selected.rows[0]).toMatchObject({ text: "联系 [邮箱] 或 [手机号]" });
    const job = await engine.run("startAiJob", { projectId, model: "test", rows: selected.rows });
    const secondEngine = createTrainingEngine({ database });
    expect((await secondEngine.run("getAiJobs", { projectId }))[0].status).toBe("running");
    await engine.run("updateProject", { projectId, rubric: "使用更清晰的分类规则。" });
    const stored = await engine.run("saveAiResult", {
      ...selected.rows[0],
      projectId,
      jobId: job.id,
      suggestion: { label: "建议" },
      usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
    });
    expect(stored.stale).toBe(true);
    expect(stored.project.aiUsage).toMatchObject({ totalTokens: 10, calls: 1 });
    expect((await engine.run("getAiJobs", { projectId }))[0].items["1"].status).toBe("stale");
    await engine.run("finishAiJob", { projectId, jobId: job.id, status: "paused" });
    // Model a browser closing before the job could store its final status.
    const db = await openTrainingDb(database);
    await writeRecords(db, "aiJobs", [job]);
    db.close();
    expect((await secondEngine.run("getAiJobs", { projectId }))[0].status).toBe("interrupted");
  });

  it("resumes the original AI job and excludes already completed records", async () => {
    const { database, engine, create } = setup("classification");
    const { id: projectId } = await create();
    await engine.run("importFile", {
      projectId,
      file: csv("source,text,label\ncase-1,第一条,支持\ncase-2,第二条,退货\n"),
    });
    await engine.run("applyRecipe", { projectId });
    const selected = await engine.run("selectAiRows", { projectId });
    const model = "test";
    const first = await engine.run("startAiJob", { projectId, model, rows: selected.rows });
    await engine.run("saveAiResult", {
      ...selected.rows[0],
      projectId,
      jobId: first.id,
      suggestion: { label: "支持" },
    });
    const reopened = createTrainingEngine({ database });
    const resume = { projectId, model, resumeJobId: first.id };
    const preview = await reopened.run("selectAiRows", { ...resume, rowIds: [1, 2] });
    expect(preview.rows.map(({ id }) => id)).toEqual(["2"]);
    await expect(
      reopened.run("startAiJob", { ...resume, rows: preview.rows }),
    ).rejects.toMatchObject({ code: "busy_ai_job" });
    expect(await engine.run("finishAiJob", { projectId, jobId: first.id })).toMatchObject({
      status: "paused",
    });
    await expect(
      reopened.run("startAiJob", { ...resume, rows: selected.rows }),
    ).rejects.toMatchObject({ code: "changed_ai_job" });
    const second = await reopened.run("startAiJob", { ...resume, rows: preview.rows });
    expect(second.id).toBe(first.id);
    expect(second.items["1"].status).toBe("complete");
    await reopened.run("saveAiResult", {
      ...preview.rows[0],
      projectId,
      jobId: second.id,
      suggestion: { label: "退货" },
    });
    await reopened.run("finishAiJob", { projectId, jobId: second.id });

    const history = await reopened.run("getAiJobs", { projectId });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: first.id, status: "complete" });
    expect((await reopened.run("selectAiRows", resume)).rows).toEqual([]);
  });

  it("keeps a failed QA record in the sample while excluding it from delivery", async () => {
    const { database, engine, create } = setup("classification");
    const { id: projectId } = await create();
    await engine.run("importFile", {
      projectId,
      file: csv("source,text,label\ncase-1,第一条,支持\ncase-2,第二条,退货\n"),
    });
    await engine.run("applyRecipe", { projectId });
    await Promise.all(
      [1, 2].map((rowId) => engine.run("reviewRow", { projectId, rowId, decision: "approved" })),
    );
    const sample = await engine.run("getSample", { projectId, seed: 73 });
    expect(sample.rows).toHaveLength(2);
    expect(sample.strata).toHaveLength(2);
    await engine.run("recordQa", { projectId, rowId: 1, decision: "fail", reason: "标签需复核" });
    const reopened = createTrainingEngine({ database });
    const savedSample = await reopened.run("getSample", { projectId, seed: 73 });
    expect(savedSample.rows.map((row) => row.id)).toEqual(sample.rows.map((row) => row.id));
    expect(savedSample.statistics["支持"]).toMatchObject({ fail: 1, sampled: 1 });
    const info = await reopened.run("exportInfo", { projectId, validationPercent: 0 });
    expect(info.split.train).toBe(1);
    expect(info.quality.sample).toMatchObject({ seed: 73, count: 2 });
    expect(
      (
        await reopened.run("exportPage", {
          projectId,
          snapshot: info.snapshot,
          split: "train",
        })
      ).lines,
    ).toEqual(['{"text":"第二条","label":"退货"}']);
  });

  it("profiles mapped nulls, length buckets, and tracked labels by streaming raw records", async () => {
    const { engine, create } = setup("classification");
    const { id: projectId } = await create();
    await engine.run("importFile", {
      projectId,
      file: jsonl(
        lines([
          { body: "短", category: "支持" },
          { body: " 长 ".repeat(600), category: "支持" },
          { body: null },
        ]),
      ),
    });
    const result = await engine.run("profile", {
      projectId,
      mapping: { text: "body", label: "category" },
    });
    expect(result).toMatchObject({
      rows: 3,
      length: { short: 2, medium: 0, long: 1, extraLong: 0 },
      labels: [{ label: "支持", count: 2 }],
      empty: 1,
      missing: [
        { field: "text", column: "body", count: 1 },
        { field: "label", column: "category", count: 1 },
      ],
    });
  });
});

describe("incremental SHA-256", () => {
  it.each([0, 1, 55, 56, 63, 64, 65, 131, 3210])(
    "agrees with node:crypto at %s byte boundaries",
    (length) => {
      const message = randomBytes(length);
      const calculated = createSha256();
      for (let index = 0; index < length; index += 17) {
        calculated.update(message.subarray(index, index + 17));
      }
      expect(calculated.digestHex()).toBe(createHash("sha256").update(message).digest("hex"));
    },
  );
});
