// @vitest-environment node
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { createTrainingEngine } from "./worker.js";
import { INVALID_SFT_CONTEXT_ISSUE, hasUnsupportedSftToolMessages } from "./domain.js";
import { getRecord, openTrainingDb, writeRecords } from "./db.js";
import { createSha256 } from "./sha256.js";
import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

function setup(template = "sft") {
  const database = `training-test-${crypto.randomUUID()}`;
  const engine = createTrainingEngine({ database });
  const create = () => engine.run("createProject", { name: "交付样本", template });
  return { database, engine, create };
}

const csv = (text) => new File([text], "support.csv", { type: "text/csv" });
const jsonl = (text) => new File([text], "support.jsonl");
const json = (records) =>
  new File([JSON.stringify(records)], "support.json", { type: "application/json" });
const lines = (records) => records.map((row) => JSON.stringify(row)).join("\n");
const user = (content) => ({ role: "user", content });
const assistant = (content, weight) => ({ role: "assistant", content, weight });

async function readExportPages(engine, projectId, snapshot, split) {
  const result = [];
  let after = 0;
  do {
    const page = await engine.run("exportPage", { projectId, snapshot, split, after, limit: 1 });
    result.push(...page.lines.map((line) => JSON.parse(line)));
    if (page.next !== null) expect(page.next).toBeGreaterThan(after);
    after = page.next;
  } while (after !== null);
  return result;
}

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

  it("reviews native and flat preference pairs, preserves split groups, and disables AI jobs", async () => {
    const { database, engine, create } = setup("preference");
    const { id: projectId, rubric } = await create();
    expect(rubric).toBeTruthy();
    const prompt = "总结 café 工单";
    const chosen = "已确认工单状态";
    const rejected = "推测没有后续处理";
    const records = [
      { prompt, chosen, rejected, source: "来源甲" },
      {
        prompt: [user(" 总结 cafe\u0301 工单 ")],
        chosen: [assistant(rejected)],
        rejected: [assistant(chosen)],
        source: "来源乙",
      },
      { prompt, chosen, rejected, source: "来源丙" },
      { prompt: "乙独立问题", chosen: "公开渠道", rejected: "仅在复盘记录可见", source: "来源乙" },
      { prompt: "丙独立问题", chosen: "登录工作台", rejected: "推测已经处理", source: "来源丙" },
      { prompt: "需要补全的问题", chosen: "先查看工单", rejected: null, source: "来源丁" },
    ];
    const { project } = await engine.run("importFile", {
      projectId,
      file: new File([JSON.stringify(records)], "preferences.json"),
    });
    expect(project.mapping).toMatchObject({
      prompt: "prompt",
      chosen: "chosen",
      rejected: "rejected",
      group: "source",
    });
    const profile = await engine.run("profile", { projectId });
    expect(profile.missing).toContainEqual({ field: "rejected", column: "rejected", count: 1 });

    const prepared = await engine.run("applyRecipe", { projectId });
    expect(prepared.counts).toMatchObject({ pending: 3, conflict: 2, duplicate: 1 });
    const processed = await engine.run("profile", { projectId, view: "processed" });
    expect(processed.missing).toContainEqual({ field: "rejectedText", column: "", count: 1 });
    const found = await engine.run("listRows", { projectId, query: "仅在复盘记录可见" });
    expect(found.rows).toMatchObject([
      { id: "4", target: "公开渠道", rejectedText: "仅在复盘记录可见" },
    ]);
    expect(await engine.run("selectAiRows", { projectId })).toMatchObject({
      template: "preference",
      rows: [],
    });
    await expect(
      engine.run("startAiJob", { projectId, model: "qwen-plus", rowIds: [4] }),
    ).rejects.toMatchObject({ code: "ai_unsupported_template" });
    expect(await engine.run("getAiJobs", { projectId })).toEqual([]);

    const approved = {
      prompt: [user(prompt)],
      chosen: [{ role: "assistant", content: "已经复核工单状态" }],
      rejected: [{ role: "assistant", content: rejected }],
    };
    await expect(
      engine.run("reviewRow", {
        projectId,
        rowId: 1,
        decision: "approved",
        value: { ...approved, chosen: approved.rejected },
      }),
    ).rejects.toMatchObject({ code: "row_invalid" });
    const revised = await engine.run("reviewRow", {
      projectId,
      rowId: 1,
      decision: "approved",
      value: approved,
    });
    expect(revised.row).toMatchObject({ value: approved, rejectedText: rejected });
    await expect(
      engine.run("reviewRow", { projectId, rowId: 2, decision: "approved" }),
    ).rejects.toMatchObject({ code: "duplicate_approval" });
    for (const rowId of [4, 5]) {
      await engine.run("reviewRow", { projectId, rowId, decision: "approved" });
    }

    const reopened = createTrainingEngine({ database });
    const { snapshot, split } = await reopened.run("exportInfo", {
      projectId,
      validationPercent: 50,
    });
    expect(split).toMatchObject({
      groups: 1,
      train: 3,
      validation: 0,
      policy: "source-and-exact-input-v1",
    });
    const train = await reopened.run("exportPage", { projectId, snapshot, split: "train" });
    expect(train.lines.map((line) => JSON.parse(line))).toEqual([
      approved,
      {
        prompt: [user(records[3].prompt)],
        chosen: [{ role: "assistant", content: records[3].chosen }],
        rejected: [{ role: "assistant", content: records[3].rejected }],
      },
      {
        prompt: [user(records[4].prompt)],
        chosen: [{ role: "assistant", content: records[4].chosen }],
        rejected: [{ role: "assistant", content: records[4].rejected }],
      },
    ]);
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

  it("excludes approved matches on earlier or final user turns from both streamed splits", async () => {
    const { engine, create } = setup();
    const { id: projectId } = await create();
    const earlier = "回查 café 历史工单";
    const final = "核对门店记录";
    const kept = "保留对话的用户提示";
    const records = [
      { messages: [user(kept), assistant(final)] },
      {
        messages: [
          user(earlier),
          assistant("这是只用作上下文的回复", 0),
          user("查看下一步处理"),
          assistant("打开工单详情"),
        ],
      },
      { messages: [user(final), assistant("请查看内部记录")] },
      {
        messages: [user(earlier), assistant("待审核的回复"), user("需要复核"), assistant("待审核")],
      },
      ...Array.from({ length: 12 }, (_, index) => ({
        messages: [user(`独立会话问题 ${index}`), assistant("请从记录页面查询")],
      })),
    ];
    await engine.run("importFile", { projectId, file: jsonl(lines(records)) });
    await engine.run("applyRecipe", { projectId });
    for (const index of records.keys()) {
      if (index !== 3)
        await engine.run("reviewRow", { projectId, rowId: index + 1, decision: "approved" });
    }
    await engine.run("recordQa", { projectId, rowId: 2, decision: "pass" });

    const settings = { projectId, seed: 42, validationPercent: 50 };
    const baseline = await engine.run("exportInfo", settings);
    expect(baseline).not.toHaveProperty("holdout");
    expect(baseline.split.train + baseline.split.validation).toBe(records.length - 1);
    const uploaded =
      lines([
        { prompt: earlier },
        { prompt: " 回查\tcafe\u0301\u00a0历史工单 " },
        { prompt: final },
      ]) + "\n";
    const filtered = await engine.run("exportInfo", {
      ...settings,
      holdoutFile: new File([uploaded], "external-holdout.JSONL"),
    });
    expect(filtered.holdout).toEqual({
      policy: "exact-normalized-user-turn-v1",
      referenceRows: 3,
      uniquePrompts: 2,
      sha256: createHash("sha256").update(uploaded).digest("hex"),
      excludedRows: 2,
    });
    expect(filtered.project.counts).toEqual(baseline.project.counts);
    expect(filtered.quality).toEqual(baseline.quality);
    const train = await readExportPages(engine, projectId, filtered.snapshot, "train");
    const validation = await readExportPages(engine, projectId, filtered.snapshot, "validation");
    expect(train.length).toBeGreaterThan(0);
    expect(validation.length).toBeGreaterThan(0);
    expect(train).toHaveLength(filtered.split.train);
    expect(validation).toHaveLength(filtered.split.validation);
    const delivered = [...train, ...validation];
    expect(delivered).toHaveLength(records.length - 3);
    expect(delivered).toContainEqual({
      messages: [user(kept), { role: "assistant", content: final }],
    });
    for (const { messages } of delivered) {
      const prompts = messages.filter(({ role }) => role === "user").map(({ content }) => content);
      expect(prompts).not.toContain(earlier);
      expect(prompts).not.toContain(final);
    }
  });

  it("filters before supervised grouping and permits a zero-row export plan", async () => {
    const { engine, create } = setup();
    const { id: projectId } = await create();
    const first = user("第一条问题");
    const second = user("第二条问题");
    const third = user("留出的独立问题");
    const records = [
      { messages: [first, assistant("回答一")] },
      { messages: [first, assistant("回答一", 0), second, assistant("回答二")] },
      {
        messages: [
          first,
          assistant("回答一"),
          second,
          assistant("回答二"),
          third,
          assistant("回答三"),
        ],
      },
    ];
    await engine.run("importFile", { projectId, file: jsonl(lines(records)) });
    await engine.run("applyRecipe", { projectId });
    for (const index of records.keys()) {
      await engine.run("reviewRow", { projectId, rowId: index + 1, decision: "approved" });
    }
    expect((await engine.run("exportInfo", { projectId })).split.groups).toBe(1);

    const noBridge = await engine.run("exportInfo", {
      projectId,
      holdoutFile: jsonl(lines([{ prompt: third.content }])),
    });
    expect(noBridge.holdout.excludedRows).toBe(1);
    expect(noBridge.split.groups).toBe(2);
    expect(noBridge.split.train + noBridge.split.validation).toBe(2);

    const all = await engine.run("exportInfo", {
      projectId,
      holdoutFile: jsonl(lines([{ prompt: first.content }])),
    });
    expect(all.holdout.excludedRows).toBe(3);
    expect(all.split).toMatchObject({ train: 0, validation: 0, groups: 0 });
    for (const split of ["train", "validation"]) {
      expect(await readExportPages(engine, projectId, all.snapshot, split)).toEqual([]);
    }
  });

  it("rejects malformed holdouts and guards other templates", async () => {
    const { engine, create } = setup();
    const { id: projectId } = await create();
    await engine.run("importFile", {
      projectId,
      file: jsonl(lines([{ user: "示例", assistant: "回复" }])),
    });
    await engine.run("applyRecipe", { projectId });
    await expect(
      engine.run("exportInfo", {
        projectId,
        holdoutFile: jsonl('{"prompt":"示例"}\n{"prompt":false}'),
      }),
    ).rejects.toMatchObject({ code: "invalid_holdout_row" });
    const other = setup("classification");
    const { id: otherId } = await other.create();
    await expect(
      other.engine.run("exportInfo", {
        projectId: otherId,
        holdoutFile: jsonl('{"prompt":"示例"}'),
      }),
    ).rejects.toMatchObject({ code: "unsupported_holdout_template" });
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

  it.each(["csv", "jsonl"])(
    "resumes a persisted legacy %s import using its line checkpoint",
    async (format) => {
      const { database, engine, create } = setup("classification");
      const { id: projectId } = await create();
      const csvInput = format === "csv";
      const records = Array.from({ length: 650 }, (_, index) => ({
        source: `000${index}`,
        text: `输入内容 ${index}`,
        label: "标签",
      }));
      const file = csvInput
        ? csv(
            "source,text,label\n" +
              records.map(({ source, text, label }) => `${source},${text},${label}`).join("\n"),
          )
        : jsonl(lines(records));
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
      expect(paused.imports[0].lastLine).toBe(paused.rawCount + (csvInput ? 1 : 0));

      const db = await openTrainingDb(database);
      const stored = await getRecord(db, "projects", projectId);
      const [{ format: _format, ...legacyImport }] = stored.imports;
      await writeRecords(db, "projects", [{ ...stored, imports: [legacyImport] }]);
      db.close();

      const reopened = createTrainingEngine({ database });
      const applied = await reopened.run("importFile", { projectId, file });
      expect(applied.project.rawCount).toBe(650);
      expect(applied.project.imports).toHaveLength(1);
      expect(applied.import).toMatchObject({
        id: legacyImport.id,
        format,
        lastLine: 650 + (csvInput ? 1 : 0),
      });
      const raw = await reopened.run("listRows", { projectId, view: "raw" });
      expect(raw.rows[0].original.source).toBe("0000");
      expect((await reopened.run("importFile", { projectId, file })).alreadyImported).toBe(true);
    },
  );

  it("resumes gzip JSONL by original archive fingerprint and decoded line exactly once", async () => {
    const { database, engine, create } = setup("classification");
    const { id: projectId } = await create();
    const physicalLines = ["\uFEFF"];
    const expected = [];
    for (let index = 0; index < 620; index += 1) {
      if (index % 7 === 0) physicalLines.push("");
      const valid = index % 9 !== 0;
      physicalLines.push(
        valid ? JSON.stringify({ text: `样本 ${index}`, label: "支持" }) : "{坏行",
      );
      expected.push({ valid, line: physicalLines.length, ordinal: index + 1 });
    }
    const source = physicalLines.join("\r\n") + "\r\n";
    const archive = gzipSync(source);
    const file = new File([archive], "archive.JSONL.GZ", { type: "application/gzip" });
    const controller = new AbortController();
    const checkpoints = [];
    await expect(
      engine.run(
        "importFile",
        { projectId, file },
        {
          signal: controller.signal,
          progress(step) {
            checkpoints.push(step);
            if (step.phase === "import") controller.abort();
          },
        },
      ),
    ).rejects.toThrow();
    const paused = (await engine.run("getProject", { projectId })).imports[0];
    expect(paused).toMatchObject({
      format: "jsonl-gzip",
      status: "paused",
      size: archive.byteLength,
      lastLine: expected[paused.processed - 1].line,
    });
    expect(paused.processed).toBeGreaterThan(0);
    expect(paused.processed).toBeLessThan(expected.length);
    expect(paused.lastRecordNumber).toBeUndefined();
    expect(checkpoints.find((step) => step.phase === "checking")).toMatchObject({
      format: "jsonl-gzip",
      processed: file.size,
      total: file.size,
    });
    const db = await openTrainingDb(database);
    const saved = await getRecord(db, "projects", projectId);
    expect(saved.imports[0].digest).toBe(createHash("sha256").update(archive).digest("hex"));
    db.close();

    const reopened = createTrainingEngine({ database });
    const sameBytes = new File([archive], "restored.ndjson.gz", { type: "application/gzip" });
    const events = [];
    const imported = await reopened.run(
      "importFile",
      { projectId, file: sameBytes },
      {
        progress(step) {
          if (step.phase === "import") events.push(step);
        },
      },
    );
    expect(imported.project.imports).toHaveLength(1);
    const accepted = expected.filter(({ valid }) => valid).length;
    expect(imported.import).toMatchObject({
      id: paused.id,
      format: "jsonl-gzip",
      status: "complete",
      lastLine: expected.at(-1).line,
      processed: expected.length,
      accepted,
      rejected: expected.length - accepted,
    });
    let previousBytes = 0;
    let previousRows = paused.processed;
    for (const event of events) {
      expect(event).toMatchObject({ format: "jsonl-gzip", total: file.size });
      expect(event.processed).toBeGreaterThanOrEqual(previousBytes);
      expect(event.processed).toBeLessThanOrEqual(file.size);
      expect(event.rows).toBeGreaterThan(previousRows);
      previousBytes = event.processed;
      previousRows = event.rows;
    }
    expect(previousRows).toBe(expected.length);
    for (const view of ["raw", "rejected"]) {
      const locations = [];
      let after = null;
      do {
        const page = await reopened.run("listRows", { projectId, view, after });
        locations.push(...page.rows.map(({ line, ordinal }) => ({ line, ordinal })));
        after = page.next;
      } while (after !== null);
      expect(locations).toEqual(
        expected
          .filter(({ valid }) => valid === (view === "raw"))
          .map(({ line, ordinal }) => ({ line, ordinal })),
      );
    }
    expect((await reopened.run("importFile", { projectId, file: sameBytes })).alreadyImported).toBe(
      true,
    );
  });

  it("records a truncated gzip archive as failed without re-committing on retry", async () => {
    const { engine, create } = setup("classification");
    const { id: projectId } = await create();
    const records = Array.from({ length: 640 }, (_, index) => ({
      text: `记录 ${index} ${randomBytes(480).toString("hex")}`,
      label: "支持",
    }));
    const archive = gzipSync(lines(records) + "\n");
    const file = new File([archive.subarray(0, -8)], "truncated.jsonl.gz");
    let checkpoint;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(engine.run("importFile", { projectId, file })).rejects.toMatchObject({
        code: "invalid_gzip",
      });
      const project = await engine.run("getProject", { projectId });
      expect(project.imports).toHaveLength(1);
      const saved = project.imports[0];
      expect(saved).toMatchObject({
        format: "jsonl-gzip",
        status: "failed",
        errorCode: "invalid_gzip",
        size: file.size,
      });
      expect(saved.error).toBeTruthy();
      expect(saved.finishedAt).toBeUndefined();
      expect(saved.processed).toBeGreaterThan(0);
      expect(saved.processed).toBeLessThan(records.length);
      expect(project.rawCount).toBe(saved.accepted);
      expect(project.rejectedCount).toBe(saved.rejected);
      if (checkpoint) expect(saved).toMatchObject(checkpoint);
      checkpoint = { id: saved.id, lastLine: saved.lastLine, processed: saved.processed };
    }
  });

  it("does not adopt a format-less legacy checkpoint for newly supported gzip input", async () => {
    const { database, engine, create } = setup("classification");
    const { id: projectId } = await create();
    const archive = gzipSync('{"text":"压缩记录","label":"支持"}\n');
    await engine.run("importFile", { projectId, file: new File([archive], "earlier.jsonl") });
    const db = await openTrainingDb(database);
    const saved = await getRecord(db, "projects", projectId);
    const [{ format: _format, ...legacyImport }] = saved.imports;
    await writeRecords(db, "projects", [{ ...saved, imports: [legacyImport] }]);
    db.close();
    const imported = await engine.run("importFile", {
      projectId,
      file: new File([archive], "compressed.jsonl.gz"),
    });
    expect(imported.project.imports).toHaveLength(2);
    expect(imported.import).toMatchObject({
      status: "complete",
      format: "jsonl-gzip",
      accepted: 1,
    });
    expect(imported.import.id).not.toBe(legacyImport.id);
  });

  it("uses array item numbers to order accepted and rejected siblings on the same line", async () => {
    const { engine, create } = setup("classification");
    const { id: projectId } = await create();
    const file = json([
      { text: "第一条", label: "支持" },
      null,
      { text: "第三条", label: "退货" },
      ["不是对象"],
      { text: "第五条", label: "其他" },
    ]);
    const imported = await engine.run("importFile", { projectId, file });
    expect(imported.import).toMatchObject({
      format: "json",
      status: "complete",
      lastLine: 1,
      lastRecordNumber: 5,
      processed: 5,
      accepted: 3,
      rejected: 2,
    });
    const location = ({ line, recordNumber, ordinal }) => [line, recordNumber, ordinal];
    const raw = await engine.run("listRows", { projectId, view: "raw" });
    const rejected = await engine.run("listRows", { projectId, view: "rejected" });
    expect(raw.rows.map(location)).toEqual([
      [1, 1, 1],
      [1, 3, 3],
      [1, 5, 5],
    ]);
    expect(rejected.rows.map(location)).toEqual([
      [1, 2, 2],
      [1, 4, 4],
    ]);

    expect((await engine.run("previewRecipe", { projectId })).rows.map(location)).toEqual(
      raw.rows.map(location),
    );
    await engine.run("applyRecipe", { projectId });
    const processed = await engine.run("listRows", { projectId });
    expect(processed.rows.map(location)).toEqual(raw.rows.map(location));
    await engine.run("reviewRow", { projectId, rowId: 3, decision: "approved" });
    const delivery = await engine.run("exportInfo", { projectId, validationPercent: 0 });
    const train = await engine.run("exportPage", {
      projectId,
      snapshot: delivery.snapshot,
      split: "train",
    });
    expect(train.lines.map((line) => JSON.parse(line))).toEqual([
      { text: "第三条", label: "退货" },
    ]);
  });

  it("replays only uncommitted inline array items when resuming after interruption", async () => {
    const { database, engine, create } = setup("classification");
    const { id: projectId } = await create();
    const records = Array.from({ length: 650 }, (_, index) =>
      (index + 1) % 50 === 0 ? null : { text: `样本 ${index + 1}`, label: "支持" },
    );
    const file = json(records);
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
    const checkpoint = paused.imports[0];
    expect(checkpoint).toMatchObject({
      status: "paused",
      lastLine: 1,
      lastRecordNumber: checkpoint.processed,
    });
    expect(checkpoint.processed).toBeGreaterThan(0);
    expect(checkpoint.processed).toBeLessThan(records.length);

    const reopened = createTrainingEngine({ database });
    const resumed = await reopened.run("importFile", { projectId, file });
    expect(resumed.import).toMatchObject({
      id: checkpoint.id,
      status: "complete",
      lastLine: 1,
      lastRecordNumber: 650,
      processed: 650,
      accepted: 637,
      rejected: 13,
    });
    expect(resumed.import.error).toBeUndefined();
    expect(resumed.project.imports).toHaveLength(1);
    const locations = [];
    for (const view of ["raw", "rejected"]) {
      let after = null;
      do {
        const page = await reopened.run("listRows", { projectId, view, after });
        for (const { line, ordinal, recordNumber } of page.rows) {
          expect(line).toBe(1);
          expect(ordinal).toBe(recordNumber);
          locations.push(recordNumber);
        }
        after = page.next;
      } while (after !== null);
    }
    expect(locations.sort((a, b) => a - b)).toEqual(records.map((_, index) => index + 1));
    expect((await reopened.run("importFile", { projectId, file })).alreadyImported).toBe(true);
  });

  it("preserves earlier array siblings on structural failure without reporting completion", async () => {
    const { engine, create } = setup("classification");
    const { id: projectId } = await create();
    const file = new File(['[{"text":"先前样本","label":"支持"},null,{'], "incomplete.json");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(engine.run("importFile", { projectId, file })).rejects.toMatchObject({
        code: "invalid_json_array",
      });
      const project = await engine.run("getProject", { projectId });
      expect(project).toMatchObject({ rawCount: 1, rejectedCount: 1 });
      expect(project.imports).toHaveLength(1);
      expect(project.imports[0]).toMatchObject({
        status: "failed",
        errorCode: "invalid_json_array",
        lastRecordNumber: 2,
        processed: 2,
      });
      expect(project.imports[0].error).toBeTruthy();
      expect(project.imports[0].finishedAt).toBeUndefined();
    }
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

  it("forces provider sample masks for IPv4 and credentials and profiles old rows", async () => {
    const { database, engine, create } = setup();
    const { id: projectId } = await create();
    const sampleBearer = "training-fake-credential-sample-a";
    const sampleKey = "training-fake-credential-sample-b";
    const firstAddress = "198.51.100.8";
    const secondAddress = "192.0.2.7";
    const original = {
      messages: [
        user(`示例请求 Authorization: Bearer ${sampleBearer}`),
        { role: "assistant", content: `该示例使用 ${firstAddress}` },
        user(`需要复核 ${secondAddress} 的连接记录`),
        { role: "assistant", content: `参考答案包含 api_key=${sampleKey}` },
      ],
    };
    await engine.run("importFile", { projectId, file: jsonl(lines([original])) });
    const cleaned = await engine.run("applyRecipe", { projectId });
    expect(cleaned.profile.redactions).toEqual({ email: 0, phone: 0, ipv4: 0, credentials: 0 });
    const localRow = (await engine.run("listRows", { projectId })).rows[0];
    expect(localRow.original).toEqual(original);
    expect(localRow.value).toEqual(original);

    const {
      rows: [selected],
    } = await engine.run("selectAiRows", { projectId });
    const providerSample = `${selected.text}\n${selected.targetText}`;
    for (const value of [sampleBearer, sampleKey, firstAddress, secondAddress]) {
      expect(providerSample).not.toContain(value);
    }
    expect(JSON.parse(selected.text).map(({ content }) => content)).toEqual([
      expect.stringContaining("[凭据]"),
      expect.stringContaining("[IPv4]"),
      expect.stringContaining("[IPv4]"),
    ]);
    expect(selected.targetText).toContain("[凭据]");
    expect(selected.redactions).toEqual({ email: 0, phone: 0, ipv4: 2, credentials: 2 });

    const db = await openTrainingDb(database);
    const stored = await getRecord(db, "processed", [projectId, cleaned.recipeVersion, 1]);
    await writeRecords(db, "processed", [{ ...stored, redactions: { email: 1, phone: 2 } }]);
    db.close();
    const reopened = createTrainingEngine({ database });
    const legacy = await reopened.run("profile", { projectId, view: "processed" });
    expect(legacy.redactions).toEqual({ email: 1, phone: 2, ipv4: 0, credentials: 0 });

    const masked = await reopened.run("applyRecipe", {
      projectId,
      recipe: { redactIpv4: true, redactCredentials: true },
    });
    expect(masked.profile.redactions).toEqual({ email: 0, phone: 0, ipv4: 2, credentials: 2 });
    const maskedRow = (await reopened.run("listRows", { projectId })).rows[0];
    expect(maskedRow.original).toEqual(original);
    expect(maskedRow.input).toContain("[IPv4]");
    expect(maskedRow.target).toContain("[凭据]");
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

  it("retains optional Alpaca context through profiling, masking, review, and export", async () => {
    const { database, engine, create } = setup();
    const { id: projectId } = await create();
    const data = [
      "instruction,input,output,source",
      " 概述会话 , 虚构联系方式 demo@example.test 或 13800000000 ,查看工单,case-001",
      "列出步骤,  ,打开帮助,case-002",
    ].join("\n");
    const { project } = await engine.run("importFile", { projectId, file: csv(data) });
    expect(project.mapping).toMatchObject({
      user: "instruction",
      context: "input",
      assistant: "output",
      group: "source",
    });
    const originalContext = "虚构联系方式 demo@example.test 或 13800000000";
    const userContent = `概述会话\n\n${originalContext}`;
    const preview = await engine.run("previewRecipe", { projectId });
    expect(preview.rows.map((row) => row.input)).toEqual([userContent, "列出步骤"]);
    expect(preview.rows[0].original.input.trim()).toBe(originalContext);

    const profile = await engine.run("profile", { projectId, view: "raw" });
    expect(profile.missing).toContainEqual({ field: "context", column: "input", count: 1 });
    const cleaned = await engine.run("applyRecipe", { projectId });
    expect(cleaned.counts).toMatchObject({ pending: 2, invalid: 0 });
    expect(cleaned.recipeHistory.at(-1).mapping.context).toBe("input");
    const selected = await engine.run("selectAiRows", { projectId, rowIds: [1] });
    expect(JSON.parse(selected.rows[0].text)).toEqual([
      user("概述会话\n\n虚构联系方式 [邮箱] 或 [手机号]"),
    ]);
    expect(selected.rows[0].redactions).toMatchObject({ email: 1, phone: 1 });

    const approved = { messages: [user(userContent), { role: "assistant", content: "批准答案" }] };
    const review = await engine.run("reviewRow", {
      projectId,
      rowId: 1,
      decision: "approved",
      value: approved,
    });
    expect(review.row.value).toEqual(approved);
    const reopened = createTrainingEngine({ database });
    expect((await reopened.run("getProject", { projectId })).mapping.context).toBe("input");
    const delivery = await reopened.run("exportInfo", { projectId, validationPercent: 0 });
    const train = await reopened.run("exportPage", {
      projectId,
      snapshot: delivery.snapshot,
      split: "train",
    });
    expect(train.lines.map((line) => JSON.parse(line))).toEqual([approved]);
  });

  it("keeps a stored native-messages mapping with no context field usable", async () => {
    const { database, engine, create } = setup();
    const { id: projectId } = await create();
    const messages = [
      user("查找历史记录"),
      { role: "assistant", content: "打开账户页面", weight: 0 },
      user("哪些记录可以查询？"),
      { role: "assistant", content: "可查询当前账户授权的记录。" },
    ];
    await engine.run("importFile", {
      projectId,
      file: jsonl(
        lines([{ messages, instruction: "替代指令", input: "替代上下文", output: "替代回答" }]),
      ),
    });
    const saved = await engine.run("applyRecipe", { projectId });
    const { context: _context, ...legacyMapping } = saved.mapping;
    const db = await openTrainingDb(database);
    await writeRecords(db, "projects", [{ ...saved, mapping: legacyMapping }]);

    const reopened = createTrainingEngine({ database });
    const preview = await reopened.run("previewRecipe", { projectId });
    expect(preview.rows[0].value).toEqual({ messages });
    const reviewed = await reopened.run("reviewRow", {
      projectId,
      rowId: 1,
      decision: "approved",
      value: { messages },
    });
    expect(reviewed.row.value).toEqual({ messages });
  });

  it("imports ShareGPT with native messages, deduplicates exact content, and preserves weights", async () => {
    const { engine, create } = setup();
    const { id: projectId } = await create();
    const short = {
      source: "来源甲",
      conversations: [
        { from: "human", value: " 查找 cafe\u0301 工单 " },
        { from: "gpt", value: " 查看账户记录 " },
      ],
    };
    const duplicate = {
      source: "来源乙",
      messages: [user("查找 café 工单"), { role: "assistant", content: "查看账户记录" }],
    };
    const followup = {
      source: "来源乙",
      conversations: [
        { from: "system", value: "工作台帮助" },
        { from: "human", value: "启动复核" },
        { from: "gpt", value: "打开工单", weight: 0 },
        { from: "human", value: "怎样结束复核？" },
        { from: "gpt", value: "从当前工单提交结果" },
      ],
    };
    await engine.run("importFile", { projectId, file: jsonl(lines([short, duplicate, followup])) });
    const raw = await engine.run("listRows", { projectId, view: "raw" });
    expect(raw.rows.map(({ original }) => original)).toEqual([short, duplicate, followup]);
    const project = await engine.run("applyRecipe", { projectId });
    expect(project.counts).toMatchObject({ pending: 2, duplicate: 1 });
    const pending = await engine.run("listRows", { projectId, status: "pending" });
    expect(pending.rows.map(({ ordinal }) => ordinal)).toEqual([1, 3]);
    for (const row of pending.rows) {
      await engine.run("reviewRow", {
        projectId,
        rowId: row.id,
        decision: "approved",
        value: row.draft,
      });
    }

    const { snapshot, split } = await engine.run("exportInfo", {
      projectId,
      validationPercent: 50,
    });
    expect(split).toMatchObject({ groups: 1, train: 2, validation: 0 });
    const delivered = await readExportPages(engine, projectId, snapshot, "train");
    expect(delivered).toEqual([
      { messages: duplicate.messages },
      {
        messages: [
          { role: "system", content: "工作台帮助" },
          user("启动复核"),
          { role: "assistant", content: "打开工单", weight: 0 },
          user("怎样结束复核？"),
          { role: "assistant", content: "从当前工单提交结果" },
        ],
      },
    ]);
  });

  it("keeps tool-call sources out of approval and AI when a plain-text draft is edited", async () => {
    const { database, engine, create } = setup();
    const { id: projectId } = await create();
    const toolCalls = [{ id: "fixture-only" }];
    const canonical = {
      messages: [
        user("查看第一条记录"),
        { role: "assistant", content: "已收到第一条问题", tool_calls: toolCalls },
      ],
    };
    const shareGpt = {
      conversations: [
        { from: "human", value: "查看第二条记录" },
        { from: "gpt", value: "已收到第二条问题", tool_calls: toolCalls },
      ],
    };
    const control = { messages: [user("普通问题"), assistant("普通回答")] };
    await engine.run("importFile", {
      projectId,
      file: jsonl(lines([canonical, shareGpt, control])),
    });
    const project = await engine.run("applyRecipe", { projectId });
    expect(project.counts).toMatchObject({ invalid: 2, pending: 1 });
    const invalid = await engine.run("listRows", { projectId, status: "invalid" });
    expect(invalid.rows.map(({ original }) => original)).toEqual([canonical, shareGpt]);
    for (const row of invalid.rows) {
      expect(hasUnsupportedSftToolMessages(row.issues)).toBe(true);
      const value = {
        messages: [...row.draft.messages.slice(0, -1), assistant("改写后的纯文本答案")],
      };
      await expect(
        engine.run("reviewRow", { projectId, rowId: row.id, decision: "approved", value }),
      ).rejects.toMatchObject({ code: "row_invalid" });
      const { row: rejected } = await engine.run("reviewRow", {
        projectId,
        rowId: row.id,
        decision: "rejected",
        value,
      });
      expect(rejected.issues).toEqual(row.issues);
      expect(rejected.value).toBeNull();
    }

    const reopened = createTrainingEngine({ database });
    for (const row of invalid.rows) {
      const { row: pending } = await reopened.run("reviewRow", {
        projectId,
        rowId: row.id,
        decision: "pending",
      });
      expect(pending.issues).toEqual(row.issues);
      expect(pending.value).toBeNull();
      await expect(
        reopened.run("reviewRow", {
          projectId,
          rowId: row.id,
          decision: "approved",
          value: pending.draft,
        }),
      ).rejects.toMatchObject({ code: "row_invalid" });
    }
    const selection = await reopened.run("selectAiRows", { projectId, rowIds: [1, 2, 3] });
    expect(selection.rows.map(({ id }) => id)).toEqual(["3"]);
    await reopened.run("reviewRow", { projectId, rowId: 3, decision: "approved" });
    const { snapshot } = await reopened.run("exportInfo", { projectId, validationPercent: 0 });
    expect(await readExportPages(reopened, projectId, snapshot, "train")).toEqual([
      { messages: [user("普通问题"), { role: "assistant", content: "普通回答" }] },
    ]);
  });

  it("keeps malformed context out of AI and delivery after answer-only edits", async () => {
    const { database, engine, create } = setup();
    const { id: projectId } = await create();
    await engine.run("importFile", {
      projectId,
      file: jsonl(
        lines([
          { instruction: "查找 café 工单", input: { category: "帮助" }, output: "原始答案" },
          { instruction: "总结工单", input: "可用上下文", output: "可用答案" },
        ]),
      ),
    });
    await engine.run("applyRecipe", { projectId });
    const selected = await engine.run("selectAiRows", { projectId, rowIds: [1, 2] });
    expect(selected.rows.map((row) => row.id)).toEqual(["2"]);
    const answerEdit = { messages: [user(" 查找 cafe\u0301 工单 "), assistant("编辑答案")] };

    const rejected = await engine.run("reviewRow", {
      projectId,
      rowId: 1,
      decision: "rejected",
      value: answerEdit,
    });
    expect(rejected.row).toMatchObject({
      status: "rejected",
      value: null,
      issues: [INVALID_SFT_CONTEXT_ISSUE],
    });
    const reopened = createTrainingEngine({ database });
    const pending = await reopened.run("reviewRow", { projectId, rowId: 1, decision: "pending" });
    expect(pending.row).toMatchObject({
      status: "pending",
      value: null,
      issues: [INVALID_SFT_CONTEXT_ISSUE],
    });
    await expect(
      reopened.run("reviewRow", {
        projectId,
        rowId: 1,
        decision: "approved",
        value: answerEdit,
      }),
    ).rejects.toMatchObject({ code: "row_invalid", message: INVALID_SFT_CONTEXT_ISSUE });
    expect((await reopened.run("selectAiRows", { projectId, rowIds: [1] })).rows).toEqual([]);

    const correctedPrompt = user("查找 café 工单\n\n类别为帮助");
    await reopened.run("reviewRow", {
      projectId,
      rowId: 1,
      decision: "pending",
      value: { messages: [correctedPrompt, assistant("")] },
    });
    const corrected = await reopened.run("reviewRow", {
      projectId,
      rowId: 1,
      decision: "approved",
      value: { messages: [correctedPrompt, assistant("编辑答案")] },
    });
    expect(corrected.row).toMatchObject({
      status: "approved",
      input: correctedPrompt.content,
      issues: [],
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
