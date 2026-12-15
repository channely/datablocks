import { useState } from "react";
import {
  Fingerprint,
  Database,
  TableProperties,
  Eraser,
  ShieldCheck,
  ListFilter,
  Replace,
  Ruler,
  Sparkles,
  ScanText,
  FlaskConical,
  Download,
  ChartColumn,
  ArrowRight,
  Trash2,
  FileSpreadsheet,
  X,
  GripVertical,
} from "lucide-react";
import { definitions, fieldNames, fieldsFor, sampleColumns, compile } from "./pipeline";
import { defaultMapping } from "./domain";
import { FileInput } from "./WorkspacePanels";

const icons = {
  source: Database,
  mapping: TableProperties,
  clean: Eraser,
  mask: ShieldCheck,
  filter: ListFilter,
  replace: Replace,
  length: Ruler,
  dedupe: Fingerprint,
  ai: Sparkles,
  review: ScanText,
  quality: FlaskConical,
  export: Download,
  profile: ChartColumn,
};
export const categories = [
  ["输入与映射", "source", "mapping"],
  ["数据处理", "clean", "mask", "filter", "replace", "length", "dedupe"],
  ["标注与质量", "ai", "review", "quality", "profile"],
  ["输出", "export"],
];
const colors = {
  source: "blue",
  mapping: "blue",
  clean: "cyan",
  mask: "cyan",
  filter: "cyan",
  replace: "cyan",
  length: "cyan",
  dedupe: "cyan",
  ai: "violet",
  review: "orange",
  quality: "orange",
  export: "green",
  profile: "blue",
};
export function KindIcon({ kind, size = 17 }) {
  const Icon = icons[kind];
  return (
    <span className={"pipe-icon pipe-" + colors[kind]}>
      <Icon size={size} strokeWidth={1.85} />
    </span>
  );
}
export function Library({ graph, add, select }) {
  const [query, setQuery] = useState("");
  const match = (kind) =>
    !(graph.template === "preference" && kind === "ai") &&
    (definitions[kind].label + kind).toLowerCase().includes(query.trim().toLowerCase());
  return (
    <aside className="pipe-library" aria-label="节点库">
      <div className="pipe-section-title">
        <h2>节点库</h2>
        <small>拖入画布</small>
      </div>
      <div className="pipe-search">
        <ListFilter size={16} />
        <input
          aria-label="搜索节点"
          placeholder="搜索节点"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button aria-label="清空搜索" onClick={() => setQuery("")}>
            <X size={14} />
          </button>
        )}
      </div>
      <div className="pipe-catalog">
        {categories.map(([label, ...kinds]) => {
          const items = kinds.filter(match);
          return (
            items.length > 0 && (
              <div key={label}>
                <h3>{label}</h3>
                {items.map((kind) => {
                  const existing = graph.nodes.find((n) => n.data.kind === kind);
                  const unique = existing && definitions[kind].rank !== 2 && kind !== "profile";
                  return (
                    <button
                      key={kind}
                      data-testid={"pipe-add-" + kind}
                      draggable={!unique}
                      onDragStart={(event) => {
                        event.dataTransfer.setData("application/x-training-step", kind);
                        event.dataTransfer.effectAllowed = "copy";
                      }}
                      onClick={() => (unique ? select(existing.id) : add(kind))}
                      title={unique ? "在画布中定位" : "点击插入，或拖到空白处手动连线"}
                    >
                      <KindIcon kind={kind} />
                      {definitions[kind].label}
                      {unique ? (
                        <span className="pipe-located" aria-label="已添加" />
                      ) : (
                        <GripVertical className="pipe-grip" size={15} />
                      )}
                    </button>
                  );
                })}
              </div>
            )
          );
        })}
        {!Object.keys(definitions).some(match) && <p className="tw-muted">找不到匹配节点</p>}
      </div>
    </aside>
  );
}
export const stageOf = {
  source: "prep",
  mapping: "prep",
  ai: "ai",
  review: "review",
  quality: "quality",
  export: "export",
  dedupe: "review",
};
const help = {
  mapping: "选择数据源中的对应列。多轮对话列有值时，优先按完整会话处理。",
  clean: "依次规范文本，保留原始文件和记录供核对。",
  mask: "在本地替换敏感字段。请检查预览，确认遮盖范围符合项目要求。",
  filter: "按当前位置的用户输入筛选。未命中的记录会标记为待补全，并从交付中排除。",
  replace: "按字面内容替换文本，按实际连线顺序执行。",
  length: "检查处理后的输入长度，超出范围的记录进入待补全。0 表示不限。",
  dedupe: "同一输入和答案只保留一份。相同输入出现不同答案时，交给审核员裁决。",
  ai: "管线在此等待确认。检查发送内容和费用后，在 AI 辅助标注页运行百炼。",
  review: "逐条核对原始输入和候选答案。只有人工通过的记录才能进入交付。",
  quality: "从已通过的记录中分层抽取。最低通过数设为 0 时可选抽检。",
  export: "以来源组为单位切分，保持关联记录在同一分区。审核后下载 JSONL 和带校验值的交付清单。",
  profile: "按当前分支位置统计输入长度、空值和脱敏命中。不会改动主线。",
};
const actions = {
  source: "导入与清洗",
  mapping: "检查原始数据",
  ai: "前往 AI 试标",
  review: "进入审核队列",
  quality: "开始抽样质检",
  export: "前往交付",
  dedupe: "查看待审样本",
};
const checks = {
  trim: "清除首尾空白",
  normalizeUnicode: "Unicode 规范化",
  normalizeNewlines: "统一换行符",
  redactEmail: "电子邮箱",
  redactPhone: "中国大陆手机号",
  redactIpv4: "IPv4 地址",
  redactCredentials: "显式凭据与授权头",
};
export function Inspector({
  node,
  graph,
  project,
  setConfig,
  remove,
  navigate,
  busy,
  createForm,
  demo,
  onImport,
  call,
  gateway,
  current,
}) {
  const { kind, config } = node.data;
  const def = definitions[kind];
  const columns = project?.columns ?? sampleColumns;
  const [report, setReport] = useState(null);
  const [working, setWorking] = useState(false);

  const update = (patch) => setConfig({ ...config, ...patch });
  const numeric = (key, label, max = Number.MAX_SAFE_INTEGER, min = 0) => (
    <label className="tw-field">
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step="1"
        data-testid={"pipe-" + key}
        value={config[key]}
        onChange={(e) => update({ [key]: Number(e.target.value) })}
      />
    </label>
  );
  const text = (key, label) => (
    <label className="tw-field">
      {label}
      <input
        data-testid={"pipe-" + key}
        value={config[key]}
        maxLength={1024}
        onChange={(e) => update({ [key]: e.target.value })}
      />
    </label>
  );
  const mapping = {
    ...(project?.mapping ?? defaultMapping(graph.template, columns)),
    ...config.fields,
  };
  const id = project?.id;
  const stage = stageOf[kind];
  const valid = project && !project.dirty;
  const count = project?.counts;
  async function profile() {
    setReport(null);
    setWorking(true);
    try {
      const { recipe, mapping } = compile(graph, project, node.id);
      const value = await call("profile", { projectId: id, recipe, mapping, view: "raw" });
      setReport({ value, graph, snapshot: project.snapshot });
    } catch (e) {
      setReport({ error: e.message, graph, snapshot: project.snapshot });
    } finally {
      setWorking(false);
    }
  }
  const activeReport =
    report?.graph === graph && report?.snapshot === project?.snapshot ? report : null;
  const stats = activeReport?.value;
  const failure = activeReport?.error;
  return (
    <div className="pipe-config">
      <div className="pipe-node-heading">
        <KindIcon kind={kind} size={20} />
        <strong>{def.label}</strong>
        {!def.required && (
          <button
            title="删除节点并接回上下游"
            aria-label="删除节点"
            data-testid="pipe-delete"
            onClick={remove}
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>
      {help[kind] && <p className="pipe-help">{help[kind]}</p>}
      {kind === "source" && (
        <>
          <div className="pipe-file">
            <FileSpreadsheet size={21} />
            <div>
              <strong>
                {project ? (project.imports.at(-1)?.name ?? "尚未添加文件") : "客服问答-演示.csv"}
              </strong>
              <small>
                {project
                  ? project.rawCount.toLocaleString() +
                    " 条 · " +
                    project.imports.length +
                    " 个批次"
                  : "内置示例 · 10 条数据"}
              </small>
            </div>
          </div>
          {!project && (
            <button
              className="tw-button pipe-demo"
              data-testid="training-demo"
              disabled={busy}
              onClick={demo}
            >
              加载客服问答演示
            </button>
          )}
          {project && (
            <FileInput disabled={busy} onImport={onImport}>
              添加数据文件
            </FileInput>
          )}
          {!project && (
            <div className="pipe-create">
              <h3>创建自己的项目</h3>
              {createForm}
            </div>
          )}
          {!project && (
            <FileInput disabled={busy} onImport={onImport}>
              从文件创建 SFT 项目
            </FileInput>
          )}
          <p className="pipe-help">支持 CSV、JSONL、JSON 数组及 gzip 压缩的 JSONL。</p>
        </>
      )}
      {kind === "mapping" &&
        fieldsFor(graph.template).map((field) => (
          <label key={field} className="tw-field">
            {fieldNames[field]}
            <select
              value={mapping[field] ?? ""}
              onChange={(e) => update({ fields: { ...config.fields, [field]: e.target.value } })}
            >
              <option value="">不映射</option>
              {columns.map((col) => (
                <option key={col}>{col}</option>
              ))}
            </select>
          </label>
        ))}
      {(kind === "clean" || kind === "mask") &&
        Object.entries(config).map(([key, value]) => (
          <label className="pipe-check" key={key}>
            <input
              type="checkbox"
              checked={value}
              onChange={(e) => update({ [key]: e.target.checked })}
            />
            {checks[key]}
          </label>
        ))}
      {kind === "filter" && (
        <>
          <label className="tw-field">
            保留条件
            <select value={config.match} onChange={(e) => update({ match: e.target.value })}>
              <option value="includes">包含</option>
              <option value="excludes">不包含</option>
              <option value="startsWith">开头是</option>
              <option value="endsWith">结尾是</option>
            </select>
          </label>
          {text("text", "关键词")}
        </>
      )}
      {kind === "replace" && (
        <>
          {text("find", "查找内容")}
          {text("replace", "替换为（留空删除）")}
        </>
      )}
      {kind === "length" && (
        <>
          {numeric("minLength", "最短字符", 100000)}
          {numeric("maxLength", "最长字符", 1000000)}
        </>
      )}
      {kind === "ai" && (
        <>
          {numeric("limit", "每次试标数量", 200, 1)}
          <p className="pipe-help">
            {gateway?.available ? "已启用 " + gateway.model : "百炼未启用，可继续人工审核。"}
          </p>
        </>
      )}
      {kind === "quality" && (
        <>
          <label className="tw-field">
            分层依据
            <select value={config.stratify} onChange={(e) => update({ stratify: e.target.value })}>
              <option value="source">来源</option>
              {graph.template === "classification" && <option value="label">标签</option>}
            </select>
          </label>
          {numeric("limit", "抽样数量", 200, 1)}
          {numeric("minPass", "交付最低抽检通过数", 200)}
          {numeric("seed", "抽样种子")}
        </>
      )}
      {kind === "export" && (
        <>
          {numeric("validationPercent", "验证集比例（%）", 99)}
          {numeric("seed", "切分种子")}
        </>
      )}
      {kind === "profile" && (
        <>
          <button className="tw-button" disabled={!project?.rawCount || working} onClick={profile}>
            {working ? "统计中…" : "统计全部数据"}
          </button>
          {failure && <p role="alert">{failure}</p>}
          {stats && (
            <div className="pipe-profile" data-testid="pipe-profile-stats">
              <b>
                {stats.rows} 条 · 缺项 {stats.empty} 条
              </b>
              {Object.entries(stats.length).map(([k, n], i) => (
                <div key={k}>
                  <span>{["≤128", "129–512", "513–2048", ">2048"][i]}</span>
                  <meter min="0" max={stats.rows || 1} value={n} />
                  {n}
                </div>
              ))}
              <span>脱敏 {Object.values(stats.redactions).reduce((a, b) => a + b, 0)} 处</span>
            </div>
          )}
        </>
      )}
      {current && kind === "dedupe" && (
        <p>
          重复 {count.duplicate} 条 · 冲突 {count.conflict} 条
        </p>
      )}
      {stage && id && (
        <button
          type="button"
          className="tw-button"
          disabled={busy || (stage !== "prep" && !valid)}
          onClick={() => navigate(stage)}
        >
          {actions[kind]}
          <ArrowRight size={15} />
        </button>
      )}
      {!current && stage && stage !== "prep" && project && (
        <small className="pipe-help">运行管线后，工作台将使用这份配置。</small>
      )}
    </div>
  );
}
