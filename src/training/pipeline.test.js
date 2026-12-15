import { File } from "node:buffer";
import { afterEach, describe, expect, it } from "vitest";
import { createTrainingEngine } from "./worker.js";
import { processRow } from "./domain.js";
import {
  autoLayout,
  compile,
  connectError,
  decodeGraph,
  draftKey,
  encodeGraph,
  fromPlan,
  insertStep,
  makeEdge,
  makeNode,
  pathTo,
  removeStep,
  starter,
} from "./pipeline.js";
import { readDraft, readLibrary, saveDraft, saveRevision } from "./pipelineStorage.js";

const step = (graph, kind) => graph.nodes.find((node) => node.data.kind === kind);
const kinds = (nodes) => nodes.map((node) => node.data.kind);
const roundTrip = (graph) => decodeGraph(JSON.parse(JSON.stringify(encodeGraph(graph))));

describe("training pipeline topology", () => {
  it("executes connected steps in order, independent of render order and layout", () => {
    const edit = { type: "replace", find: "退货", replace: "售后" };
    const keep = { type: "filter", match: "startsWith", text: "售后" };
    const first = fromPlan(starter(), { operations: [edit, keep] });
    const other = fromPlan(first, { operations: [keep, edit] });
    const shuffled = {
      ...first,
      nodes: first.nodes.toReversed(),
      edges: first.edges.toReversed(),
      title: "布局已修改",
    };
    const compiled = compile(first);
    const different = compile(other);
    expect(compile(shuffled).pipelineRun.fingerprint).toBe(compiled.pipelineRun.fingerprint);
    expect(compile(autoLayout(shuffled)).pipelineRun.fingerprint).toBe(
      compiled.pipelineRun.fingerprint,
    );
    expect(kinds(autoLayout(shuffled).nodes)).toEqual(compiled.pipelineRun.steps);
    expect(different.pipelineRun.fingerprint).not.toBe(compiled.pipelineRun.fingerprint);
    const row = { user: "退货流程", assistant: "查看订单" };
    expect(processRow(row, { ...compiled, template: "sft" })).toMatchObject({
      input: "售后流程",
      issues: [],
    });
    expect(processRow(row, { ...different, template: "sft" }).value).toBeNull();
  });

  it("previews only upstream rules on a profile branch and reconnects both outputs on removal", () => {
    const graph = starter();
    const mapping = step(graph, "mapping");
    const clean = step(graph, "clean");
    const profile = makeNode("profile");
    const fork = insertStep(graph, profile, clean.id);
    expect(compile(fork, null, profile.id).recipe.operations.map((op) => op.type)).toEqual([
      "clean",
    ]);
    expect(compile(fork).pipelineRun).toEqual(compile(graph).pipelineRun);
    const after = removeStep(fork, clean.id);
    expect(pathTo(after, profile.id).at(-2).id).toBe(mapping.id);
    expect(compile(after).recipe.operations.map((op) => op.type)).toEqual(["mask"]);
    const edge = after.edges.find((e) => e.target === step(after, "mask").id);
    const restored = insertStep(after, clean, null, edge.id);
    expect(compile(restored).pipelineRun).toEqual(compile(graph).pipelineRun);
    expect(kinds(pathTo(restored, profile.id))).toEqual(["source", "mapping", "profile"]);
  });

  it("rejects unconnected, reverse, cyclic and ambiguous paths before execution", () => {
    const graph = starter();
    const edge = (from, to) => makeEdge(step(graph, from).id, step(graph, to).id);
    expect(connectError(graph, edge("clean", "mask"))).toMatch(/输入端/);
    expect(connectError(graph, edge("review", "mapping"))).toMatch(/次序/);
    expect(connectError(graph, edge("source", "source"))).toBeTruthy();
    expect(connectError(graph, edge("export", "review"))).toBeTruthy();
    expect(() => compile({ ...graph, edges: graph.edges.slice(1) })).toThrow();
    expect(() => compile(removeStep(graph, step(graph, "review").id))).toThrow(/人工审核/);
    const partial = { ...graph, edges: [edge("clean", "mask")] };
    expect(connectError(partial, edge("mask", "clean"))).toMatch(/环路/);
    expect(connectError(partial, edge("clean", "dedupe"))).toMatch(/下游/);
    const cycle = { ...partial, edges: [...partial.edges, edge("mask", "clean")] };
    expect(() => pathTo(cycle, step(graph, "mask").id)).toThrow(/环路/);
    expect(() => compile(cycle)).toThrow(/环路/);
    const profile = makeNode("profile");
    const extra = { ...graph, nodes: [...graph.nodes, profile] };
    expect(() => compile(extra)).toThrow(/画像/);
    const afterReview = makeEdge(step(graph, "review").id, profile.id);
    expect(connectError(extra, afterReview)).toMatch(/画像/);
  });

  it("rebuilds the executed policy without dropping QA or silently adding optional stages", () => {
    const graph = fromPlan(starter(), {
      operations: [],
      ai: false,
      sampleSize: 7,
      validationPercent: 30,
    });
    step(graph, "quality").data.config.minPass = 5;
    graph.version = 3;
    const plan = compile(graph);
    const project = {
      ...plan,
      template: "sft",
      columns: ["source", "user", "assistant", "text", "label", "system"],
    };
    expect(compile(starter(project), project)).toEqual(plan);
    const noQa = removeStep(graph, step(graph, "quality").id);
    const splitOnly = fromPlan(noQa, { operations: [], validationPercent: 10 });
    const manual = { ...project, ...compile(splitOnly, project) };
    expect(step(starter(manual), "quality")).toBeUndefined();
    expect(step(starter(manual), "ai")).toBeUndefined();
  });

  it("restores a draft mid-edit but refuses invalid numbers in an import or a run", () => {
    const graph = starter();
    step(graph, "quality").data.config.limit = 201;
    saveDraft(null, graph, null);
    const restored = readDraft(null).graph;
    expect(restored).toEqual(graph);
    expect(() => compile(restored)).toThrow(/数字/);
    expect(() => decodeGraph(encodeGraph(graph))).toThrow(/数字/);
    localStorage.clear();
  });

  it("checks project mappings, QA thresholds and template-specific constraints", () => {
    const graph = starter();
    const project = { template: "classification", columns: ["text", "label"] };
    expect(() => compile(graph, project)).toThrow(/类型/);
    const classifier = starter(project);
    expect(compile(classifier, project).pipelineRun.quality.stratify).toBe("label");
    step(classifier, "mapping").data.config.fields = { text: "removed" };
    expect(() => compile(classifier, project)).toThrow(/removed/);
    step(graph, "quality").data.config.minPass = 21;
    expect(() => compile(graph)).toThrow(/最低通过/);
    const dpo = { template: "preference", columns: ["prompt", "chosen", "rejected"] };
    const pairs = fromPlan(starter(dpo), { operations: [], ai: true });
    expect(compile(pairs, dpo).ai).toBeUndefined();
    expect(() => compile(insertStep(pairs, makeNode("ai")), dpo)).toThrow(/DPO/);
  });
});

describe("portable training templates", () => {
  afterEach(() => localStorage.clear());

  it("round-trips only template settings, never project rows or runtime previews", () => {
    const graph = starter({ name: "固定规则", rawCount: 6, imports: [{ name: "private.csv" }] });
    const source = step(graph, "source");
    source.data.preview = [{ text: "客户原文" }];
    source.data.current = "temporary-pointer";
    const encoded = encodeGraph(graph);
    expect(encoded.flow.payloads).toEqual([]);
    expect(JSON.stringify(encoded)).not.toMatch(/private[.]csv|客户原文|temporary-pointer/);
    expect(compile(roundTrip(graph))).toEqual(compile(graph));
  });

  it("refuses foreign node types, hidden payloads, invalid fields and dangling links", () => {
    const template = () => encodeGraph(starter());
    const foreign = template();
    foreign.flow.elements[0].type = "javascript";
    expect(() => decodeGraph(foreign)).toThrow();
    const hidden = template();
    hidden.flow.payloads.push({ data: [{}] });
    expect(() => decodeGraph(hidden)).toThrow();
    const legacy = template();
    legacy.flow.elements[0].data.current = null;
    expect(() => decodeGraph(legacy)).toThrow();
    const config = template();
    config.flow.elements[0].data.config.raw = [{}];
    expect(() => decodeGraph(config)).toThrow();
    const broken = template();
    broken.flow.elements.at(-1).target = "unknown";
    expect(() => decodeGraph(broken)).toThrow();
  });

  it("keeps per-project drafts and blocks stale-tab writes without overwriting the latest edit", () => {
    const project = { id: "first", template: "sft" };
    const initial = readDraft(project);
    const stored = saveDraft(project, initial.graph, initial.stored);
    saveDraft(project, { ...initial.graph, title: "新标题" }, stored);
    expect(() => saveDraft(project, initial.graph, stored)).toThrow(/另一页面/);
    expect(readDraft(project).graph.title).toBe("新标题");
    expect(readDraft({ ...project, id: "another" }).stored).toBeNull();
    localStorage.setItem(draftKey(project), "{broken");
    expect(readDraft(project).error).toBeTruthy();
    expect(localStorage.getItem(draftKey(project))).toBe("{broken");
  });

  it("deduplicates saves and retains the last twenty revisions separately per template", () => {
    const graph = starter();
    const other = saveRevision(starter());
    const first = saveRevision(graph);
    expect(saveRevision(roundTrip(first)).version).toBe(1);
    for (let revision = 2; revision <= 21; revision++) {
      saveRevision({ ...graph, title: "版本 " + revision });
    }
    const library = readLibrary();
    const history = library.filter((item) => item.flow.id === graph.id);
    expect(history).toHaveLength(20);
    expect(history[0].revision).toBe(21);
    expect(history.at(-1).revision).toBe(2);
    expect(library.find((item) => item.flow.id === other.id)?.revision).toBe(1);
  });
});

it("keeps approved edits on a pipeline rerun and enforces its sampled QA gate through export", async () => {
  const { run } = createTrainingEngine({ database: "graph-" + crypto.randomUUID() });
  const { id: projectId } = await run("createProject", { template: "sft", name: "合成客服案例" });
  const file = new File(
    ['{"user":"退货","assistant":"原稿"}\n{"user":"进度","assistant":"查询"}'],
    "demo.jsonl",
  );
  const { project } = await run("importFile", { projectId, file });
  const graph = fromPlan(starter(project), {
    operations: [{ type: "replace", find: "退货", replace: "售后" }],
    sampleSize: 1,
    validationPercent: 0,
    ai: false,
  });
  step(graph, "quality").data.config.minPass = 1;
  const plan = compile(roundTrip(graph), project);
  const execute = (expectedSnapshot) =>
    run("applyRecipe", { projectId, ...plan, expectedSnapshot });
  const prepared = await execute(project.snapshot);
  const edited = {
    messages: [
      { role: "user", content: "售后" },
      { role: "assistant", content: "人工修订" },
    ],
  };
  await run("reviewRow", {
    projectId,
    rowId: 1,
    decision: "approved",
    value: edited,
    version: prepared.recipeVersion,
    revision: 1,
  });
  await expect(execute(project.snapshot)).rejects.toMatchObject({ code: "stale_project" });
  const deliver = () => run("exportInfo", { projectId, ...plan.pipelineRun.split });
  await expect(deliver()).rejects.toMatchObject({ code: "qa_required" });
  const sample = await run("getSample", { projectId, ...plan.pipelineRun.quality });
  const row = sample.rows[0];
  expect(row.value).toEqual(edited);
  const { project: checked } = await run("recordQa", {
    projectId,
    rowId: row.id,
    revision: row.revision,
    version: row.version,
    decision: "pass",
  });
  const unchanged = await execute(checked.snapshot);
  expect(unchanged.snapshot).toBe(checked.snapshot);
  expect(unchanged.quality.pass).toBe(1);
  const rerun = (previous, find, replace) => {
    const modified = fromPlan(graph, {
      operations: [...plan.recipe.operations, { type: "replace", find, replace }],
    });
    return run("applyRecipe", {
      projectId,
      ...compile(modified, previous),
      expectedSnapshot: previous.snapshot,
    });
  };
  const preserved = await rerun(unchanged, "进度", "查询进度");
  expect(preserved.lastRun).toMatchObject({ processed: 2, preserved: 1, needsReview: 0 });
  expect(preserved.quality.pass).toBe(1);
  const { snapshot, split } = await deliver();
  expect(split).toMatchObject({ train: 1, validation: 0 });
  const output = await run("exportPage", { projectId, split: "train", snapshot });
  expect(output.lines.map(JSON.parse)).toEqual([edited]);
  const changed = await rerun(preserved, "售后", "退款");
  expect(changed.lastRun).toMatchObject({ processed: 2, preserved: 0, needsReview: 1 });
  expect(changed.counts.approved).toBe(0);
  expect(changed.quality.pass).toBe(0);
});
