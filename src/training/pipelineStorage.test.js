import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compile,
  decodeGraph,
  draftKey,
  encodeGraph,
  insertStep,
  libraryKey,
  makeNode,
  starter,
} from "./pipeline.js";
import { readDraft, readLibrary, saveDraft, saveRevision } from "./pipelineStorage.js";

const project = {
  id: "qa-team",
  name: "售后分类",
  template: "classification",
  columns: ["text", "label"],
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("pipeline draft storage", () => {
  it("reloads the edited graph and its layout independently of the example draft", () => {
    const example = readDraft();
    saveDraft(null, example.graph, example.stored);
    const first = readDraft(project);
    expect(first.stored).toBeNull();
    const fork = insertStep(first.graph, makeNode("profile"));
    fork.nodes[0].position = { x: -22.25, y: 517 };
    const graph = saveRevision(fork);
    const saved = saveDraft(project, graph, first.stored);
    const reloaded = readDraft({ ...project, name: "项目已重命名" });
    expect(reloaded).toEqual({ graph, stored: saved });
    expect(compile(reloaded.graph, project)).toEqual(compile(graph, project));
    expect(readDraft().graph).toEqual(example.graph);
    reloaded.graph.title = "未保存";
    expect(readDraft(project).graph.title).toBe(graph.title);
  });

  it("keeps an unfinished canvas across refresh without silently wiring a disconnected step", () => {
    const graph = starter(project);
    graph.nodes.push(makeNode("filter", { x: 15, y: 65 }));
    saveDraft(project, graph, null);
    const loaded = readDraft(project);
    expect(loaded.graph).toEqual(graph);
    expect(() => compile(loaded.graph, project)).toThrow(/接入/);
  });

  it("detects stale tabs on first write and after deletion, then allows a fresh edit", () => {
    const tab = readDraft(project);
    const other = readDraft(project);
    const saved = saveDraft(project, tab.graph, tab.stored);
    expect(() => saveDraft(project, other.graph, other.stored)).toThrow(/另一页面/);
    expect(readDraft(project).stored).toBe(saved);
    localStorage.removeItem(draftKey(project));
    expect(() => saveDraft(project, tab.graph, saved)).toThrow(/另一页面/);
    expect(localStorage.getItem(draftKey(project))).toBeNull();
    const fresh = readDraft(project);
    saveDraft(project, fresh.graph, fresh.stored);
    expect(readDraft(project).graph.id).toBe(fresh.graph.id);
  });

  it("reports a storage write failure without losing the previous draft, then retries", () => {
    const graph = starter(project);
    const saved = saveDraft(project, graph, null);
    const edited = { ...graph, title: "更新后的模板" };
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("storage full", "QuotaExceededError");
    });
    expect(() => saveDraft(project, edited, saved)).toThrow();
    expect(readDraft(project)).toEqual({ graph, stored: saved });
    saveDraft(project, edited, saved);
    expect(readDraft(project).graph).toEqual(edited);
  });

  it("does not overwrite an existing draft when the browser refused the first read", () => {
    const original = starter(project);
    saveDraft(project, original, null);
    vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
      throw new DOMException("storage unavailable", "SecurityError");
    });
    const fallback = readDraft(project);
    expect(fallback.error).toBeTruthy();
    expect(() => saveDraft(project, fallback.graph, fallback.stored)).toThrow();
    expect(readDraft(project).graph).toEqual(original);
  });

  it.each([
    ["damaged JSON", "{broken"],
    ["wrong project type", JSON.stringify(encodeGraph(starter()))],
  ])("recovers a %s draft from the library without overwriting a newer repair", (_, invalid) => {
    const revision = saveRevision(starter(project));
    localStorage.setItem(draftKey(project), invalid);
    const initial = readDraft(project);
    expect(initial.error).toBeTruthy();
    expect(initial.stored).toBe(invalid);
    expect(initial.graph.template).toBe(project.template);
    expect(localStorage.getItem(draftKey(project))).toBe(invalid);
    const restored = decodeGraph(readLibrary()[0]);
    saveDraft(project, restored, initial.stored);
    expect(readDraft(project).graph).toEqual(revision);
    expect(() => saveDraft(project, initial.graph, initial.stored)).toThrow(/另一页面/);
    expect(readDraft(project).graph).toEqual(revision);
  });
});

describe("pipeline template revisions", () => {
  it("restores an old revision as a new head and evicts only the oldest of 21 versions", () => {
    const graph = starter(project);
    const first = saveRevision(graph);
    const other = saveRevision(starter());
    for (let version = 2; version <= 20; version++) {
      saveRevision({ ...graph, title: "分类规则 " + version });
    }
    const history = () => readLibrary().filter((item) => item.flow.id === graph.id);
    expect(history()).toHaveLength(20);
    const restored = saveRevision(decodeGraph(history().at(-1)));
    expect(restored).toEqual({ ...first, version: 21 });
    expect(saveRevision(restored)).toEqual(restored);
    expect(history().map((item) => item.revision)).toEqual(
      Array.from({ length: 20 }, (_, index) => 21 - index),
    );
    expect(decodeGraph(history()[1]).title).toBe("分类规则 20");
    expect(
      readLibrary()
        .filter((item) => item.flow.id === other.id)
        .map(decodeGraph),
    ).toEqual([other]);
  });

  it.each(["{broken", "{}"])("does not replace unreadable revision history (%s)", (invalid) => {
    localStorage.setItem(libraryKey, invalid);
    expect(() => readLibrary()).toThrow();
    expect(() => saveRevision(starter(project))).toThrow();
    expect(localStorage.getItem(libraryKey)).toBe(invalid);
  });
});
