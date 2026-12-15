import { serializeFlow, deserializeFlow, isNode, isEdge } from "../lib/flowSerialization";
import { DEFAULT_RECIPE, defaultMapping } from "./domain.js";
import { createSha256 } from "./sha256.js";

export const definitions = {
  source: { label: "数据源", rank: 0, required: true, defaults: {} },
  mapping: { label: "字段映射", rank: 1, required: true, defaults: { fields: {} } },
  clean: {
    label: "文本清洗",
    rank: 2,
    defaults: { trim: true, normalizeUnicode: true, normalizeNewlines: true },
  },
  mask: {
    label: "隐私脱敏",
    rank: 2,
    defaults: { redactEmail: true, redactPhone: true, redactIpv4: true, redactCredentials: true },
  },
  filter: { label: "条件筛选", rank: 2, defaults: { match: "includes", text: "" } },
  replace: { label: "文本替换", rank: 2, defaults: { find: "", replace: "" } },
  length: { label: "长度校验", rank: 3, defaults: { minLength: 0, maxLength: 0 } },
  dedupe: { label: "去重与冲突", rank: 4, required: true, defaults: {} },
  ai: { label: "AI 辅助标注", rank: 5, defaults: { limit: 20 } },
  review: { label: "人工审核", rank: 6, required: true, defaults: {} },
  quality: {
    label: "抽样质检",
    rank: 7,
    defaults: { limit: 20, seed: 42, stratify: "source", minPass: 0 },
  },
  export: {
    label: "切分与交付",
    rank: 8,
    required: true,
    defaults: { validationPercent: 10, seed: 42 },
  },
  profile: { label: "数据画像", rank: 9, defaults: {} },
};
export const fieldNames = {
  user: "用户输入",
  context: "参考上下文",
  assistant: "参考答案",
  system: "系统消息",
  messages: "多轮对话",
  group: "来源组",
  text: "分类文本",
  label: "标签",
  prompt: "提示词",
  chosen: "首选答案",
  rejected: "对照答案",
};
export function fieldsFor(template) {
  if (template === "preference") return ["prompt", "chosen", "rejected", "group"];
  if (template === "classification") return ["text", "label", "group"];
  return ["user", "assistant", "context", "system", "messages", "group"];
}
export const sampleColumns = ["source", "user", "assistant", "text", "label", "system"];
export const templateNames = {
  sft: "文本 SFT 对话",
  classification: "单标签文本分类",
  preference: "DPO 偏好对",
};
const prefix = "training-pipeline:";
export const draftKey = (project) => prefix + (project?.id ?? "example");
export const libraryKey = prefix + "library";
export const newId = () => crypto.randomUUID();
const maxNodes = 80;
const requireValue = (condition, message) => {
  if (!condition) throw new Error(message);
};
export function makeNode(kind, position, config = {}) {
  return {
    id: newId(),
    type: "trainingStep",
    position,
    data: { kind, config: { ...definitions[kind].defaults, ...config } },
  };
}
export function makeEdge(source, target) {
  return { id: newId(), source, target };
}
export function layout(nodes) {
  return nodes.map((node, index) => {
    const line = Math.floor(index / 3);
    return {
      ...node,
      position: { x: (line % 2 ? 2 - (index % 3) : index % 3) * 266, y: line * 146 },
    };
  });
}
function chain(nodes) {
  return {
    nodes: layout(nodes),
    edges: nodes.slice(1).map((node, i) => makeEdge(nodes[i].id, node.id)),
  };
}
export function starter(project) {
  const template = project?.template ?? "sft";
  const recipe = project?.recipe ?? DEFAULT_RECIPE;
  const run = project?.pipelineRun;
  const steps = [makeNode("source"), makeNode("mapping")];
  if (recipe.operations) {
    for (const { type, ...options } of recipe.operations)
      steps.push(makeNode(type, undefined, options));
  } else {
    steps.push(
      makeNode("clean", undefined, {
        trim: recipe.trim,
        normalizeUnicode: recipe.normalizeUnicode,
        normalizeNewlines: recipe.normalizeNewlines,
      }),
    );
    const mask = Object.fromEntries(
      Object.keys(definitions.mask.defaults).map((k) => [k, Boolean(recipe[k])]),
    );
    if (!project?.recipeVersion || Object.values(mask).some(Boolean))
      steps.push(makeNode("mask", undefined, project?.recipeVersion ? mask : {}));
  }
  if (recipe.minLength || recipe.maxLength || run?.steps?.includes("length"))
    steps.push(
      makeNode("length", undefined, { minLength: recipe.minLength, maxLength: recipe.maxLength }),
    );
  steps.push(makeNode("dedupe"));
  if (template !== "preference" && (!run || run.ai)) steps.push(makeNode("ai", undefined, run?.ai));
  steps.push(makeNode("review"));
  if (!run || run.quality) {
    steps.push(
      makeNode(
        "quality",
        undefined,
        run?.quality ?? {
          stratify: template === "classification" ? "label" : "source",
        },
      ),
    );
  }
  steps.push(makeNode("export", undefined, run?.split));
  return {
    id: run?.id ?? newId(),
    title: run?.name ?? project?.name ?? "客服问答训练管线",
    template,
    version: run?.version ?? 0,
    ...chain(steps),
  };
}
export function fromPlan(graph, plan) {
  const source = graph.nodes.find((n) => n.data.kind === "source") ?? makeNode("source");
  const mapping = graph.nodes.find((n) => n.data.kind === "mapping") ?? makeNode("mapping");
  const steps = [source, mapping];
  const existing = (kind) => graph.nodes.find((n) => n.data.kind === kind)?.data.config;
  if (plan.operations.length) {
    for (const { type, ...options } of plan.operations)
      steps.push(makeNode(type, undefined, options));
  } else {
    const dedupe = graph.nodes.find((n) => n.data.kind === "dedupe");
    const current = dedupe ? pathTo(graph, dedupe.id) : graph.nodes;
    steps.push(...current.filter((n) => definitions[n.data.kind].rank === 2));
  }
  const length = existing("length");
  const minLength = plan.minLength ?? length?.minLength ?? 0;
  const maxLength = plan.maxLength ?? length?.maxLength ?? 0;
  if (minLength || maxLength) steps.push(makeNode("length", undefined, { minLength, maxLength }));
  steps.push(makeNode("dedupe"));
  if ((plan.ai ?? Boolean(existing("ai"))) && graph.template !== "preference")
    steps.push(makeNode("ai", undefined, existing("ai")));
  const qa = existing("quality");
  steps.push(makeNode("review"));
  if (qa || plan.sampleSize !== undefined)
    steps.push(
      makeNode("quality", undefined, { ...qa, limit: plan.sampleSize ?? qa?.limit ?? 20 }),
    );
  steps.push(
    makeNode("export", undefined, {
      ...existing("export"),
      validationPercent: plan.validationPercent ?? existing("export")?.validationPercent ?? 10,
    }),
  );
  const next = { ...graph, ...chain(steps) };
  for (const node of graph.nodes.filter((n) => n.data.kind === "profile")) {
    const upstream = pathTo(graph, node.id).at(-2);
    const parent =
      steps.find((n) => n.id === upstream?.id) ??
      steps.findLast((n) => n.data.kind === upstream?.data.kind);
    requireValue(next.nodes.length < maxNodes, "单张管线最多支持 80 个节点。");
    next.nodes.push(node);
    if (parent) next.edges.push(makeEdge(parent.id, node.id));
  }
  return autoLayout(next);
}
function checkConfig({ kind, config }, template, draft = false) {
  const def = definitions[kind];
  requireValue(
    Object.hasOwn(definitions, kind) &&
      config &&
      typeof config === "object" &&
      !Array.isArray(config),
    "管线中含有无法识别的节点或配置。",
  );
  requireValue(
    kind !== "ai" || template !== "preference",
    "DPO 偏好对需要人工比较，请移除 AI 标注节点。",
  );
  requireValue(
    Object.keys(config).every((k) => Object.hasOwn(def.defaults, k)),
    "节点配置含有未知字段。",
  );
  for (const [key, value] of Object.entries(def.defaults)) {
    const item = config[key];
    if (key === "fields") {
      requireValue(
        item &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          Object.entries(item).every(
            ([k, v]) =>
              fieldsFor(template).includes(k) && typeof v === "string" && v.length <= 1024,
          ),
        "字段映射无效。",
      );
    } else if (typeof value === "number") {
      const max =
        { limit: 200, minPass: 200, validationPercent: 99, minLength: 100000, maxLength: 1000000 }[
          key
        ] ?? Number.MAX_SAFE_INTEGER;
      requireValue(
        // Local drafts can be mid-edit. Imported templates and execution stay strict.
        draft
          ? Number.isFinite(item)
          : Number.isSafeInteger(item) && item >= (key === "limit" ? 1 : 0) && item <= max,
        def.label + "的数字超出范围。",
      );
    } else {
      requireValue(
        typeof item === typeof value && (typeof item !== "string" || item.length <= 1024),
        def.label + "的参数格式无效。",
      );
    }
  }
  if (kind === "filter")
    requireValue(
      ["includes", "excludes", "startsWith", "endsWith"].includes(config.match),
      "筛选条件无效。",
    );
  if (kind === "quality")
    requireValue(
      config.stratify === "source" ||
        (template === "classification" && config.stratify === "label"),
      "抽样分层依据无效。",
    );
}
export function encodeGraph(graph) {
  const doc = serializeFlow({
    id: graph.id,
    title: graph.title,
    nodes: graph.nodes.map(({ id, type, position, data: { kind, config } }) => ({
      id,
      type,
      position,
      data: { kind, config },
    })),
    edges: graph.edges.map(({ id, source, target }) => ({ id, source, target })),
  });
  return {
    format: "datablocks.training/1",
    template: graph.template,
    revision: graph.version,
    flow: doc,
  };
}
export function decodeGraph(input, { draft = false } = {}) {
  const doc = input?.flow;
  requireValue(
    input?.format === "datablocks.training/1" &&
      Object.hasOwn(templateNames, input.template) &&
      Array.isArray(doc?.elements) &&
      doc.elements.length <= maxNodes * 2 &&
      doc.payloads?.length === 0 &&
      Number.isSafeInteger(input.revision) &&
      input.revision >= 0 &&
      typeof doc.title === "string" &&
      doc.title.trim().length > 0 &&
      doc.title.length <= 100,
    "请选择从训练管线导出的模板文件。",
  );
  const validId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,90}$/.test(id);
  requireValue(
    validId(doc.id) &&
      doc.elements.every((e) => validId(e?.id) && !Object.hasOwn(e?.data ?? {}, "current")),
    "管线标识或内容无效。",
  );
  const { elements, id, title } = deserializeFlow(doc);
  const nodes = elements.filter(isNode).map((n) => {
    requireValue(
      n.type === "trainingStep" &&
        n.data &&
        Object.hasOwn(definitions, n.data.kind) &&
        Number.isFinite(n.position?.x) &&
        Number.isFinite(n.position?.y) &&
        Math.abs(n.position.x) < 1e6 &&
        Math.abs(n.position.y) < 1e6,
      "节点类型或位置无效。",
    );
    checkConfig(n.data, input.template, draft);
    return {
      id: n.id,
      type: n.type,
      position: { x: n.position.x, y: n.position.y },
      data: { kind: n.data.kind, config: n.data.config },
    };
  });
  const edges = elements.filter(isEdge).map(({ id, source, target }) => ({ id, source, target }));
  requireValue(
    nodes.length <= maxNodes &&
      nodes.length + edges.length === elements.length &&
      new Set(elements.map((e) => e.id)).size === elements.length,
    "模板内节点过多或编号重复。",
  );
  return { id, title, template: input.template, version: input.revision, nodes, edges };
}
export function connectError(graph, edge) {
  const { source, target } = edge;
  const get = (id) => graph.nodes.find((n) => n.id === id)?.data.kind;
  const from = get(source),
    to = get(target);
  if (!from || !to || source === target) return "请选择两个不同的节点。";
  if (from === "profile" || from === "export" || to === "source") return "此端口无法连接。";
  if (definitions[from].rank > definitions[to].rank)
    return "处理次序无效，请将清洗步骤放在去重和审核之前。";
  if (to === "profile" && definitions[from].rank > 4)
    return "数据画像可接在审核之前的数据处理节点上。";
  if (graph.edges.some((e) => e.target === target)) return "输入端已连接，请先移除原连线。";
  if (
    to !== "profile" &&
    graph.edges.some((e) => e.source === source && get(e.target) !== "profile")
  )
    return "该节点已有下游。可在连线上插入步骤，或添加数据画像分支。";
  const seen = new Set([target]);
  for (let id = source; id; id = graph.edges.find((e) => e.target === id)?.source) {
    if (seen.has(id)) return "连接会形成环路。";
    seen.add(id);
  }
  return null;
}
export function pathTo(graph, id) {
  const seen = new Set();
  const path = [];
  while (id) {
    const node = graph.nodes.find((n) => n.id === id);
    if (!node || seen.has(id)) throw new Error("管线出现环路或无效连接。");
    seen.add(id);
    path.unshift(node);
    id = graph.edges.find((e) => e.target === id)?.source;
  }
  return path;
}
export function compile(graph, project, until) {
  const { template, nodes, edges } = graph;
  requireValue(
    nodes.length <= maxNodes && template === (project?.template ?? "sft"),
    "管线与当前项目类型不匹配。",
  );
  const columns = project ? project.columns : sampleColumns;
  let path;
  if (until) path = pathTo(graph, until);
  else {
    const checked = { nodes, edges: [] };
    for (const edge of edges) {
      const problem = connectError(checked, edge);
      if (problem) throw new Error(problem);
      checked.edges.push(edge);
    }
    for (const [kind, def] of Object.entries(definitions)) {
      const count = nodes.filter((n) => n.data.kind === kind).length;
      requireValue(!def.required || count === 1, "请保留一个「" + def.label + "」节点。");
      requireValue(
        count <= 1 || def.rank === 2 || kind === "profile",
        "「" + def.label + "」只能配置一次。",
      );
    }
    path = pathTo(graph, nodes.find((n) => n.data.kind === "export").id);
    const disconnected = nodes.find((n) =>
      n.data.kind === "profile" ? !edges.some((e) => e.target === n.id) : !path.includes(n),
    );
    requireValue(
      !disconnected,
      "「" +
        definitions[disconnected?.data.kind]?.label +
        "」尚未接入交付管线。请连接端口或移除该节点。",
    );
  }
  requireValue(path[0]?.data.kind === "source", "请先连接上游数据源。");
  const mapping = { ...(project?.mapping ?? defaultMapping(template, columns)) };
  const recipe = {
    ...DEFAULT_RECIPE,
    trim: false,
    normalizeUnicode: false,
    normalizeNewlines: false,
    operations: [],
  };
  let split, quality, ai;
  for (const { data } of path) {
    const { kind, config } = data;
    checkConfig(data, template);
    if (kind === "mapping") {
      Object.assign(mapping, config.fields);
      for (const field of fieldsFor(template)) {
        requireValue(
          !mapping[field] || columns.includes(mapping[field]) || !columns.length,
          "字段映射中找不到列「" + mapping[field] + "」，请重新选择。",
        );
      }
      requireValue(
        template === "sft"
          ? mapping.user || mapping.messages
          : template === "classification"
            ? mapping.text
            : mapping.prompt,
        "请在字段映射节点中指定输入列。",
      );
    }
    if (kind === "filter") requireValue(config.text.length, "请填写条件筛选节点的关键词。");
    if (kind === "replace") requireValue(config.find.length, "请填写文本替换节点的查找内容。");
    if (kind === "length") {
      requireValue(
        !config.maxLength || config.maxLength >= config.minLength,
        "长度上限应大于或等于下限。",
      );
      Object.assign(recipe, config);
    }
    if (definitions[kind].rank === 2) {
      recipe.operations.push({ type: kind, ...config });
      if (kind === "clean" || kind === "mask") Object.assign(recipe, config);
    }
    if (kind === "ai") ai = config;
    if (kind === "quality") {
      requireValue(config.minPass <= config.limit, "抽检最低通过数不能超过抽样数量。");
      quality = config;
    }
    if (kind === "export") split = config;
  }
  requireValue(recipe.operations.length <= 64, "单条管线最多支持 64 个文本处理步骤。");
  const signature = JSON.stringify([template, mapping, recipe, quality, ai, split]);
  const digest = createSha256();
  digest.update(new TextEncoder().encode(signature));
  const fingerprint = digest.digestHex();
  return {
    mapping,
    recipe,
    ai,
    pipelineRun: {
      id: graph.id,
      name: graph.title,
      version: graph.version,
      fingerprint,
      steps: path.map((n) => n.data.kind),
      quality,
      split,
      ai,
    },
  };
}
export function autoLayout(graph) {
  const ordered = [];
  const visited = new Set();
  function visit(node) {
    if (!node || visited.has(node.id)) return;
    visited.add(node.id);
    ordered.push(node);
    const edge = graph.edges.find(
      (e) =>
        e.source === node.id &&
        graph.nodes.some((n) => n.id === e.target && n.data.kind !== "profile"),
    );
    if (edge) visit(graph.nodes.find((n) => n.id === edge.target));
  }
  visit(graph.nodes.find((n) => n.data.kind === "source"));
  graph.nodes.forEach(visit);
  return { ...graph, nodes: layout(ordered) };
}
export function removeStep(graph, id) {
  const incoming = graph.edges.find((e) => e.target === id);
  const outgoing = graph.edges.filter((e) => e.source === id);
  const nodes = graph.nodes.filter((n) => n.id !== id);
  const edges = graph.edges.filter((e) => e.source !== id && e.target !== id);
  if (incoming) for (const e of outgoing) edges.push(makeEdge(incoming.source, e.target));
  return { ...graph, nodes, edges };
}
export function insertStep(graph, node, selectedId, edgeId) {
  const kind = node.data.kind;
  requireValue(graph.nodes.length < maxNodes, "单张管线最多支持 80 个节点。");
  const nodes = [...graph.nodes, node];
  if (kind === "profile") {
    const selected = graph.nodes.find((n) => n.id === selectedId);
    const parent =
      selected && definitions[selected.data.kind].rank <= 4
        ? selected
        : graph.nodes.find((n) => n.data.kind === "dedupe");
    return autoLayout({
      ...graph,
      nodes,
      edges: parent ? [...graph.edges, makeEdge(parent.id, node.id)] : graph.edges,
    });
  }
  const rank = definitions[kind].rank;
  const rankOf = (id) => definitions[graph.nodes.find((n) => n.id === id).data.kind].rank;
  const available = graph.edges.filter(
    (e) => rankOf(e.source) <= rank && rankOf(e.target) >= rank && rankOf(e.target) < 9,
  );
  const link =
    available.find((e) => e.id === edgeId) ??
    available.find((e) => e.source === selectedId) ??
    available.find((e) => rankOf(e.target) > rank);
  if (!link) return autoLayout({ ...graph, nodes });
  const edges = graph.edges.filter((e) => e !== link);
  edges.push(makeEdge(link.source, node.id), makeEdge(node.id, link.target));
  return autoLayout({ ...graph, nodes, edges });
}
