// @vitest-environment node
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { createTrainingEngine } from "./worker.js";
import { getRecord, openTrainingDb, writeRecords } from "./db.js";

const source = (records) => new File([JSON.stringify(records)], "source.json");
const prompt = (user, assistant = "原稿") => ({ user, assistant });
const draft = (content) => ({
  messages: [
    { role: "user", content: "第一问" },
    { role: "assistant", content },
  ],
});
const pipelineRun = {
  id: "example",
  version: 1,
  fingerprint: "fixture",
  name: "客服样本",
  steps: ["source", "mapping", "dedupe", "review", "quality", "export"],
  quality: { minPass: 1, stratify: "source", limit: 20, seed: 42 },
  split: { seed: 42, validationPercent: 10 },
};

async function setup(records, template = "sft") {
  const database = crypto.randomUUID();
  const engine = createTrainingEngine({ database });
  const { id: projectId } = await engine.run("createProject", { name: "合成测试", template });
  const run = (action, payload = {}, hooks) => engine.run(action, { projectId, ...payload }, hooks);
  if (records) await run("importFile", { file: source(records) });
  return { database, projectId, run };
}

describe("training pipeline runs", () => {
  it("reuses a run and carries manual edits and QA across independent append-only shards", async () => {
    const { database, projectId, run } = await setup([
      prompt("第一问"),
      null,
      prompt("第二问"),
      prompt("第三问"),
    ]);
    const first = await run("applyRecipe", { pipelineRun });
    await run("reviewRow", { rowId: 1, decision: "approved", value: draft("人工修订") });
    await run("reviewRow", { rowId: 3, decision: "approved" });
    await run("getSample");
    const { project } = await run("recordQa", { rowId: 1, decision: "pass" });
    expect(await run("applyRecipe", { pipelineRun })).toEqual(project);
    await expect(run("applyRecipe", { expectedSnapshot: first.snapshot })).rejects.toMatchObject({
      code: "stale_project",
    });
    const linked = await run("applyRecipe", { pipelineRun: { ...pipelineRun, version: 2 } });
    expect(linked.recipeVersion).toBe(1);
    expect(linked.snapshot).toBe(project.snapshot + 1);
    await run("importFile", { file: source([prompt("第四问")]) });
    const next = await run("applyRecipe");
    expect(next).toMatchObject({
      recipeVersion: 2,
      pipelineRun: { version: 2 },
      lastRun: {
        processed: 4,
        preserved: 2,
        needsReview: 0,
        cleanMs: expect.any(Number),
        deduplicateMs: expect.any(Number),
      },
      counts: { approved: 2, pending: 2 },
      quality: { pass: 1 },
      qaSample: { pass: 1, version: 2 },
    });
    const reopened = createTrainingEngine({ database });
    const { snapshot, quality } = await reopened.run("exportInfo", {
      projectId,
      validationPercent: 0,
    });
    expect(quality.deliveryPass).toBe(1);
    const { lines } = await reopened.run("exportPage", { projectId, snapshot, split: "train" });
    expect(lines.map(JSON.parse)).toEqual([draft("人工修订"), expect.any(Object)]);
    await expect(
      run("reviewRow", { rowId: 1, version: 1, decision: "rejected" }),
    ).rejects.toMatchObject({ code: "stale_row" });
  });

  it("reopens only changed conflict groups and retains the manual draft for comparison", async () => {
    const { run } = await setup([prompt("第一问"), prompt("无关")]);
    await run("applyRecipe");
    await run("reviewRow", { rowId: 1, decision: "approved", value: draft("人工修订") });
    await run("reviewRow", { rowId: 2, decision: "approved" });
    await run("recordQa", { rowId: 1, decision: "pass" });
    await run("importFile", { file: source([prompt("第一问", "另一个候选")]) });
    const next = await run("applyRecipe");
    expect(next.counts).toMatchObject({ approved: 1, conflict: 2 });
    expect(next.lastRun).toMatchObject({ needsReview: 1, preserved: 1 });
    const [first] = (await run("listRows")).rows;
    expect(first.previousReview).toMatchObject({
      draft: draft("人工修订"),
      qa: { decision: "pass" },
    });
    expect(next.quality.pass).toBe(0);

    await run("reviewRow", { rowId: 1, decision: "approved", value: draft("仲裁") });
    await run("importFile", { file: source([prompt("第二个分片")]) });
    expect((await run("applyRecipe")).counts.approved).toBe(2);
    await run("importFile", { file: source([prompt("第一问", "新冲突")]) });
    expect((await run("applyRecipe")).counts).toMatchObject({ approved: 1, conflict: 3 });
    expect((await run("listRows")).rows[0].previousReview.draft).toEqual(draft("仲裁"));
  });

  it("requires a new review if a manually filled answer acquires a competing source answer", async () => {
    const { run } = await setup([prompt("第一问", "")]);
    await run("applyRecipe");
    await run("reviewRow", { rowId: 1, decision: "approved", value: draft("人工补全") });
    await run("importFile", { file: source([prompt("第一问", "补交的参考答案")]) });
    const updated = await run("applyRecipe");
    expect(updated.counts.approved).toBe(0);
    expect(updated.lastRun.needsReview).toBe(1);
    expect((await run("listRows")).rows[0].previousReview.draft).toEqual(draft("人工补全"));
  });

  it.each([
    ["classification", { text: "退款", label: "售后" }],
    ["preference", { prompt: "退货期限", chosen: "七天", rejected: "无期限" }],
  ])(
    "keeps a chosen duplicate on unrelated imports and rejects stale %s writes",
    async (template, item) => {
      const { run } = await setup([item, item], template);
      await run("applyRecipe");
      await run("reviewRow", { rowId: 1, decision: "rejected" });
      await run("reviewRow", { rowId: 2, decision: "approved" });
      const { row } = await run("recordQa", { rowId: 2, decision: "pass" });
      await run("importFile", { file: source([{ ...item, text: "新问题", prompt: "新问题" }]) });
      const next = await run("applyRecipe");
      expect(next.counts).toMatchObject({ approved: 1, pending: 1, rejected: 1 });
      expect(next.quality.pass).toBe(1);
      const stale = { rowId: 2, revision: row.revision, version: row.version };
      await expect(run("reviewRow", { ...stale, decision: "rejected" })).rejects.toMatchObject({
        code: "stale_row",
      });
      await expect(run("recordQa", { ...stale, decision: "fail" })).rejects.toMatchObject({
        code: "stale_row",
      });
    },
  );

  it("checks the effective manual content against new masks and respects rule changes", async () => {
    const { run } = await setup([prompt("第一问"), prompt("无关")]);
    await run("applyRecipe", { pipelineRun });
    await run("reviewRow", { rowId: 1, decision: "approved", value: draft("test@example.test") });
    await run("reviewRow", { rowId: 2, decision: "approved" });
    const masked = await run("applyRecipe", { recipe: { redactEmail: true } });
    expect(masked.pipelineRun).toBeUndefined();
    expect(masked.counts).toMatchObject({ approved: 1, pending: 1 });
    await run("updateProject", { rubric: "新的人工复核标准" });
    expect((await run("applyRecipe")).counts).toMatchObject({ approved: 0, pending: 2 });
    const { rows } = await run("listRows");
    expect(rows[0].previousReview.draft).toEqual(draft("test@example.test"));
    expect(rows[1].previousReview.review.rubricVersion).toBe(1);
  });

  it("invalidates obsolete samples, rejects old reviewer tabs and rechecks after a holdout", async () => {
    const { run } = await setup([prompt("第一问"), prompt("第二问"), prompt("第三问")]);
    await run("applyRecipe", { pipelineRun });
    const { row } = await run("reviewRow", { rowId: 1, decision: "approved", revision: 1 });
    await expect(
      run("reviewRow", { rowId: 1, decision: "rejected", revision: 1 }),
    ).rejects.toMatchObject({ code: "stale_row" });
    await expect(run("exportInfo")).rejects.toMatchObject({ code: "qa_required" });
    const { sampledAt: expectedSampledAt } = await run("getSample");
    const result = await run("recordQa", {
      rowId: 1,
      decision: "pass",
      revision: row.revision,
      expectedSampledAt,
    });
    expect(result.row.revision).toBe(row.revision + 1);
    expect(result.project.qaSample.pass).toBe(1);
    await expect(
      run("recordQa", { rowId: 1, decision: "fail", revision: row.revision }),
    ).rejects.toMatchObject({ code: "stale_row" });
    await run("reviewRow", { rowId: 2, decision: "approved" });
    await run("reviewRow", { rowId: 3, decision: "approved" });
    await expect(run("getSample", { expectedSampledAt })).rejects.toMatchObject({
      code: "stale_sample",
    });
    await expect(
      run("recordQa", { rowId: 1, decision: "fail", expectedSampledAt }),
    ).rejects.toMatchObject({ code: "stale_sample" });
    await expect(run("exportInfo")).rejects.toMatchObject({ code: "qa_required" });
    expect((await run("getSample")).rows).toHaveLength(3);
    expect((await run("exportInfo")).quality.deliveryPass).toBe(1);
    const holdoutFile = new File(['{"prompt":"第一问"}'], "evaluation.jsonl");
    await expect(run("exportInfo", { holdoutFile })).rejects.toMatchObject({ code: "qa_required" });
    await run("recordQa", { rowId: 2, decision: "pass" });
    expect((await run("exportInfo", { holdoutFile })).quality.deliveryPass).toBe(1);
    const revisedRun = { ...pipelineRun, quality: { ...pipelineRun.quality, seed: 72 } };
    const relinked = await run("applyRecipe", { pipelineRun: revisedRun });
    expect(relinked.qaSample).toBeUndefined();
    expect(relinked.quality.pass).toBe(2);
    await expect(run("exportInfo")).rejects.toMatchObject({ code: "qa_required" });
  });

  it("isolates committed prefixes of incomplete sources from approval, AI and deduplication", async () => {
    const { run } = await setup();
    const broken = new File(['[{"user":"第一问","assistant":"原稿"},{"broken":'], "partial.json");
    await expect(run("importFile", { file: broken })).rejects.toMatchObject({
      code: "invalid_json_array",
    });
    await run("importFile", { file: source([prompt("第一问")]) });
    const project = await run("applyRecipe");
    expect(project.counts).toMatchObject({ invalid: 1, pending: 1, duplicate: 0 });
    expect(project.lastRun.quarantined).toBe(1);
    await expect(
      run("reviewRow", { rowId: 1, decision: "approved", value: draft("编辑") }),
    ).rejects.toMatchObject({ code: "row_invalid" });
    expect((await run("selectAiRows")).rows.map((row) => row.id)).toEqual(["2"]);
    await run("reviewRow", { rowId: 2, decision: "approved" });
    expect((await run("exportInfo")).split.train).toBe(1);
  });

  it("keeps legacy reviewed rows readable and rolls back an interrupted derivation", async () => {
    const { database, projectId, run } = await setup([prompt("第一问")]);
    await run("applyRecipe");
    await run("reviewRow", { rowId: 1, decision: "approved", value: draft("人工修订") });
    const db = await openTrainingDb(database);
    const old = await getRecord(db, "projects", projectId);
    delete old.lastRun;
    await writeRecords(db, "projects", [old]);
    db.close();
    const controller = new AbortController();
    await expect(
      run(
        "applyRecipe",
        { recipe: { minLength: 1 } },
        {
          signal: controller.signal,
          progress: () => controller.abort(),
        },
      ),
    ).rejects.toMatchObject({ code: "aborted" });
    expect((await run("getProject")).recipeVersion).toBe(1);
    expect((await run("applyRecipe")).counts.approved).toBe(1);
    expect((await run("listRows")).rows[0].value).toEqual(draft("人工修订"));
  });

  it("quarantines paused sources until the remaining batches commit", async () => {
    const { run } = await setup();
    const file = source(Array.from({ length: 300 }, (_, i) => prompt("记录" + i)));
    const controller = new AbortController();
    await expect(
      run(
        "importFile",
        { file },
        {
          signal: controller.signal,
          progress: ({ phase }) => {
            if (phase === "import") controller.abort();
          },
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    const paused = await run("applyRecipe");
    expect(paused.lastRun.quarantined).toBeGreaterThan(0);
    expect(paused.counts.invalid).toBe(paused.rawCount);
    await run("importFile", { file });
    const completed = await run("applyRecipe");
    expect(completed.lastRun.quarantined).toBe(0);
    expect(completed.counts.pending).toBe(300);
  });
});
