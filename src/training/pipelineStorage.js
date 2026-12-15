import { decodeGraph, encodeGraph, libraryKey, draftKey, starter } from "./pipeline";

export function readDraft(project) {
  const key = draftKey(project);
  let stored;
  try {
    stored = localStorage.getItem(key);
    if (!stored) return { graph: starter(project), stored };
    const graph = decodeGraph(JSON.parse(stored), { draft: true });
    if (graph.template !== (project?.template ?? "sft")) throw new Error();
    return { graph, stored };
  } catch {
    return {
      graph: starter(project),
      stored,
      error: "本地草稿无法载入。请从模板库恢复，或点击画布空白处后选择从当前配方重建。",
    };
  }
}
export function saveDraft(project, graph, previous) {
  const key = draftKey(project);
  if (localStorage.getItem(key) !== previous)
    throw new Error("另一页面已修改管线。请先导出本页模板，再刷新读取最新版本。");
  const stored = JSON.stringify(encodeGraph(graph));
  localStorage.setItem(key, stored);
  return stored;
}
export function readLibrary() {
  const docs = JSON.parse(localStorage.getItem(libraryKey) ?? "[]");
  if (
    !Array.isArray(docs) ||
    !docs.every(
      (d) => d?.flow?.id && typeof d.flow.title === "string" && Number.isSafeInteger(d.revision),
    )
  )
    throw new Error("模板库无法读取。");
  return docs;
}
export function saveRevision(graph) {
  const docs = readLibrary();
  const prior = docs.find((doc) => doc.flow.id === graph.id);
  const encoded = encodeGraph(graph);
  const same =
    prior &&
    prior.flow.title === graph.title &&
    JSON.stringify(prior.flow.elements) === JSON.stringify(encoded.flow.elements);
  if (same) return { ...graph, version: prior.revision };
  const next = { ...graph, version: (prior?.revision ?? 0) + 1 };
  const kept = docs.filter((doc) => doc.flow.id !== graph.id || doc.revision > next.version - 20);
  localStorage.setItem(libraryKey, JSON.stringify([encodeGraph(next), ...kept]));
  return next;
}
