import { useEffect, useMemo, useState } from "react";
import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowRight,
  ChartNoAxesColumn,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  FileSpreadsheet,
  Filter,
  FlaskConical,
  Upload,
  WandSparkles,
  X,
} from "lucide-react";
import {
  DEFAULT_RECIPE,
  INVALID_SFT_CONTEXT_ISSUE,
  hasPipelineExclusion,
  hasUnsupportedSftToolMessages,
} from "./domain";
import "./review.css";

const PAGE_SIZE = 50;
const dataStatus = {
  pending: ["待审核", "blue"],
  approved: ["已通过", "green"],
  rejected: ["已拒绝", "slate"],
  invalid: ["待补全", "amber"],
  duplicate: ["重复", "slate"],
  conflict: ["冲突", "amber"],
  aiError: ["AI 失败", "amber"],
};
const mappingLabels = {
  source: "来源组",
  group: "来源组",
  user: "用户输入",
  context: "参考上下文（可选）",
  assistant: "参考答案",
  system: "系统消息",
  messages: "多轮对话",
  text: "文本",
  label: "标签",
  prompt: "提示词",
  chosen: "首选答案",
  rejected: "对照答案",
  rejectedText: "对照答案",
};
const importStatus = {
  complete: "已完成",
  completed: "已完成",
  importing: "导入中",
  interrupted: "可续导",
  paused: "可续导",
  cancelled: "已取消",
  failed: "导入失败",
};
const recipeOptions = [
  ["trim", "清除首尾空白"],
  ["normalizeUnicode", "Unicode 规范化"],
  ["normalizeNewlines", "统一换行"],
  ["redactEmail", "掩码邮箱"],
  ["redactPhone", "掩码中国大陆手机号"],
  ["redactIpv4", "掩码 IPv4 地址", "training-redact-ipv4"],
  ["redactCredentials", "掩码带标签的凭据和授权头令牌", "training-redact-credentials"],
];
const fmt = (n = 0) => (Number(n) || 0).toLocaleString("zh-CN");
const feedback = (message) =>
  message && (
    <p className="tw-alert tw-error" role="alert">
      {message}
    </p>
  );

function Badge({ status }) {
  const [label, theme] = dataStatus[status] || [status || "原始", "slate"];
  return <span className={"tw-badge tw-badge-" + theme}>{label}</span>;
}

function previewText(value) {
  if (value == null) return "—";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 500 ? text.slice(0, 497) + "…" : text;
}

const FIRST_PAGE = [undefined];

function useRows(call, project, view, status, query, version = 0) {
  const { id, updatedAt, recipeVersion, activityVersion } = project;
  const filterKey = JSON.stringify([id, view, status, query]);
  const [position, setPosition] = useState({ key: filterKey, cursors: FIRST_PAGE });
  const [result, setResult] = useState(null);
  const cursors = position.key === filterKey ? position.cursors : FIRST_PAGE;
  const cursor = cursors.at(-1);
  const pageKey = JSON.stringify([
    filterKey,
    cursor,
    updatedAt,
    recipeVersion,
    activityVersion,
    version,
  ]);
  const page = result?.key === pageKey ? result : null;

  useEffect(() => {
    let current = true;
    performance.mark("training:page:request");
    call("listRows", {
      projectId: id,
      view,
      status: status || undefined,
      query,
      after: cursor,
      limit: PAGE_SIZE,
    })
      .then((data) => {
        if (!current) return;
        setResult({ ...data, key: pageKey });
        requestAnimationFrame(() => {
          if (current) performance.mark("training:page:render");
        });
      })
      .catch((failure) => {
        if (current) setResult({ key: pageKey, error: failure.message });
      });
    return () => {
      current = false;
    };
  }, [call, cursor, id, pageKey, query, status, view]);

  return {
    rows: page?.rows || [],
    total: page?.total,
    loading: !page,
    error: page?.error,
    index: cursors.length,
    canNext: page?.next != null,
    prev: () => {
      if (cursors.length > 1) setPosition({ key: filterKey, cursors: cursors.slice(0, -1) });
    },
    next: () => {
      if (page?.next != null) setPosition({ key: filterKey, cursors: [...cursors, page.next] });
    },
  };
}

function sourcePosition({ recordNumber, line, ordinal }) {
  return recordNumber == null ? `第 ${line || ordinal} 行` : `第 ${recordNumber} 项`;
}

function DataTable({ data, view, columns, onSelect, selectedId, template }) {
  const preference = template === "preference";
  const processedColumns = preference ? 5 : 4;
  return (
    <>
      {feedback(data.error)}
      <div className="tw-table-scroll">
        <table className="tw-table" data-testid="training-table" aria-busy={data.loading}>
          <thead>
            <tr>
              <th scope="col">位置</th>
              {view === "rejected" ? (
                <>
                  <th scope="col">来源</th>
                  <th scope="col">拒收原因</th>
                  <th scope="col">原始片段</th>
                </>
              ) : view === "processed" ? (
                <>
                  <th scope="col">状态</th>
                  <th scope="col">{preference ? "提示词" : "文本"}</th>
                  <th scope="col">
                    {preference ? "首选答案" : template === "classification" ? "标签" : "参考答案"}
                  </th>
                  {preference && <th scope="col">对照答案</th>}
                </>
              ) : columns.length > 0 ? (
                columns.map((column) => (
                  <th scope="col" key={column}>
                    {column}
                  </th>
                ))
              ) : (
                <th scope="col">内容</th>
              )}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr
                key={row.id}
                data-testid="training-row"
                data-selected={selectedId === row.id || undefined}
                className={onSelect ? "tw-clickable-row" : ""}
                onClick={onSelect ? () => onSelect(row) : undefined}
              >
                <td className="tw-row-number">
                  {onSelect ? (
                    <button
                      type="button"
                      aria-label={"打开" + sourcePosition(row)}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelect(row);
                      }}
                    >
                      {sourcePosition(row)}
                    </button>
                  ) : (
                    sourcePosition(row)
                  )}
                </td>
                {view === "rejected" ? (
                  <>
                    <td>{row.source}</td>
                    <td>{row.reason}</td>
                    <td>{previewText(row.sample)}</td>
                  </>
                ) : view === "processed" ? (
                  <>
                    <td>
                      <Badge status={row.status} />
                    </td>
                    <td>{previewText(row.input)}</td>
                    <td>{previewText(row.target)}</td>
                    {preference && <td>{previewText(row.rejectedText)}</td>}
                  </>
                ) : columns.length > 0 ? (
                  columns.map((column) => (
                    <td key={column}>{previewText(row.original?.[column])}</td>
                  ))
                ) : (
                  <td>{previewText(row.original)}</td>
                )}
              </tr>
            ))}
            {!data.rows.length && (
              <tr>
                <td
                  colSpan={Math.max(
                    2,
                    columns.length + 1,
                    view === "raw" ? 2 : view === "rejected" ? 4 : processedColumns,
                  )}
                  className="tw-table-empty"
                >
                  {data.loading ? "正在读取记录…" : "没有符合条件的记录。"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="tw-table-foot">
        <span>
          {data.total == null
            ? "此页 " + fmt(data.rows.length) + " 条"
            : "共 " + fmt(data.total) + " 条"}{" "}
          · 第 {data.index} 页
        </span>
        <div className="tw-toolbar">
          <button
            type="button"
            className="tw-button tw-icon-button"
            data-testid="training-prev"
            disabled={data.index <= 1 || data.loading}
            aria-label="上一页"
            onClick={data.prev}
          >
            <ChevronLeft size={17} />
          </button>
          <button
            type="button"
            className="tw-button tw-icon-button"
            data-testid="training-next"
            disabled={!data.canNext || data.loading}
            aria-label="下一页"
            onClick={data.next}
          >
            <ChevronRight size={17} />
          </button>
        </div>
      </div>
    </>
  );
}

export function FileInput({ onImport, disabled, children = "选择数据文件" }) {
  return (
    <label className={"tw-button tw-file-button" + (disabled ? " tw-disabled" : "")}>
      <Upload size={16} aria-hidden="true" /> {children}
      <input
        data-testid="training-file"
        type="file"
        accept=".csv,.jsonl,.ndjson,.json,.jsonl.gz,.ndjson.gz,.json.gz,text/csv,application/x-ndjson,application/json"
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onImport(file);
          event.target.value = "";
        }}
      />
    </label>
  );
}

function Metrics({ project }) {
  const counts = project.counts || {};
  const metrics = [
    ["源数据", project.rawCount, "已读取记录"],
    ["拒收", project.rejectedCount, "格式或解析错误"],
    [
      "需处理",
      (counts.invalid || 0) + (counts.conflict || 0) + (counts.pending || 0),
      "待审、冲突和缺项",
    ],
    ["已通过", counts.approved, "可参与交付"],
  ];
  return (
    <section className="tw-metrics" aria-label="项目数据概览">
      {metrics.map(([label, number, desc]) => (
        <div key={label}>
          <span>{label}</span>
          <strong>{fmt(number)}</strong>
          <small>{desc}</small>
        </div>
      ))}
    </section>
  );
}

function DataProfile({ project, call, mapping, recipe, disabled }) {
  const [view, setView] = useState("raw");
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const fingerprint = JSON.stringify([
    view,
    project.rawCount,
    project.recipeVersion,
    project.updatedAt,
    view === "raw" ? mapping : null,
    view === "raw" ? recipe : null,
  ]);
  const profile = report?.fingerprint === fingerprint ? report.profile : null;
  const redactions = profile?.redactions;
  const hasRedactions = redactions && Object.values(redactions).some((matches) => matches > 0);

  async function calculate() {
    setLoading(true);
    setError("");
    try {
      setReport({
        fingerprint,
        profile: await call("profile", { projectId: project.id, view, mapping, recipe }),
      });
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }

  const lengthLabels = [
    ["short", "1–128"],
    ["medium", "129–512"],
    ["long", "513–2,048"],
    ["extraLong", "2,049 以上"],
  ];
  return (
    <section className="tw-panel tw-stack">
      <div className="tw-panel-title">
        <ChartNoAxesColumn size={19} />
        <h2>数据画像</h2>
      </div>
      <div className="tw-toolbar">
        <label className="tw-field">
          <span>分析范围</span>
          <select value={view} onChange={(event) => setView(event.target.value)}>
            <option value="raw">源数据</option>
            <option value="processed" disabled={!project.recipeVersion || project.dirty}>
              当前清洗结果
            </option>
          </select>
        </label>
        <button
          className="tw-button"
          type="button"
          disabled={
            disabled || loading || !project.rawCount || (view === "processed" && project.dirty)
          }
          onClick={calculate}
        >
          计算分布
        </button>
        {loading && (
          <span role="status" className="tw-muted">
            正在扫描已保存的记录…
          </span>
        )}
      </div>
      {feedback(error)}
      {profile && (
        <div className="tw-grid" data-testid="training-profile">
          <div className="tw-stack">
            <h3>输入字符数</h3>
            <ul className="tw-profile-list">
              {lengthLabels.map(([key, label]) => (
                <li key={key}>
                  <span>{label}</span>
                  <meter
                    min="0"
                    max={Math.max(1, profile.rows)}
                    value={profile.length[key] || 0}
                    aria-label={label}
                  />
                  <strong>{fmt(profile.length[key])}</strong>
                </li>
              ))}
            </ul>
            <p className="tw-muted">
              扫描 {fmt(profile.rows)} 条 · 空输入 {fmt(profile.empty)} 条
            </p>
          </div>
          <div className="tw-stack">
            <h3>字段缺失</h3>
            <ul className="tw-profile-list">
              {profile.missing.map(({ field, column, count }) => (
                <li key={field}>
                  <span>
                    {column || mappingLabels[field] || field}
                    {field === "context" && column && "（可选）"}
                  </span>
                  <strong>{fmt(count)}</strong>
                </li>
              ))}
            </ul>
            {profile.labels.length > 0 && (
              <details className="tw-details">
                <summary>标签分布</summary>
                <ul>
                  {profile.labels.map(({ label, count }) => (
                    <li key={label}>
                      {label} · {fmt(count)}
                    </li>
                  ))}
                  {profile.otherLabels > 0 && <li>其他 · {fmt(profile.otherLabels)}</li>}
                </ul>
              </details>
            )}
            {hasRedactions && (
              <p className="tw-muted">
                掩码邮箱 {fmt(redactions.email)} 处 · 手机号 {fmt(redactions.phone)} 处 ·{" "}
                <span data-testid="training-redactions-ipv4">IPv4 {fmt(redactions.ipv4)} 处</span> ·{" "}
                <span data-testid="training-redactions-credentials">
                  凭据 {fmt(redactions.credentials)} 处
                </span>
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function Preparation({
  project,
  call,
  busy,
  onImport,
  onApply,
  onReview,
  onPipeline,
  importVersion,
}) {
  const [view, setView] = useState(project.recipeVersion && !project.dirty ? "processed" : "raw");
  const [mappingDraft, setMappingDraft] = useState(null);
  const [recipeDraft, setRecipeDraft] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const mapping = mappingDraft || project.mapping || {};
  const recipe = recipeDraft || project.recipe || DEFAULT_RECIPE;
  const pipeline = project.pipelineRun;
  const hasPipeline = Boolean(pipeline || Array.isArray(project.recipe?.operations));
  const usingPipeline = hasPipeline && !recipeDraft;
  const columns = project.columns || [];
  const classification = project.template === "classification";
  const preference = project.template === "preference";
  const mappingKeys = classification
    ? ["text", "label", "group"]
    : preference
      ? ["prompt", "chosen", "rejected", "group"]
      : ["user", "context", "assistant", "system", "group", "messages"];
  const data = useRows(call, project, view, "", "", importVersion);
  const rowsImported = (project.rawCount || 0) + (project.rejectedCount || 0);
  const imports = project.imports || [];

  async function showPreview() {
    setPreviewing(true);
    setError("");
    try {
      setPreview(await call("previewRecipe", { projectId: project.id, mapping, recipe, limit: 8 }));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setPreviewing(false);
    }
  }

  return (
    <div className="tw-stack">
      <Metrics project={project} />
      {rowsImported > 0 && (
        <p className="tw-subtle" data-testid="training-import-summary">
          有效 {fmt(project.rawCount)} 条 · 拒收 {fmt(project.rejectedCount)} 条
          {imports.length > 0 && " · " + fmt(imports.length) + " 个导入批次"}
        </p>
      )}
      {project.dirty && project.recipeVersion > 0 && (
        <p className="tw-alert">源数据或规则已变更。重新应用清洗后可以审核和交付当前版本。</p>
      )}
      {hasPipeline && (
        <div className="tw-panel tw-stack">
          <div className="tw-panel-title">
            <WandSparkles size={18} />
            <h2>{pipeline ? `${pipeline.name} · v${pipeline.version}` : "已运行管线"}</h2>
          </div>
          <p className="tw-muted">
            {usingPipeline
              ? "当前映射与清洗规则来自已运行的管线。追加数据后可以沿用这些规则，也可以在画布调整节点。"
              : "应用普通配方将移除管线关联、替换与过滤规则及管线的抽检要求。已保存的管线可在画布重新运行。"}
          </p>
          <div className="tw-toolbar">
            {usingPipeline && onPipeline && (
              <button
                type="button"
                className="tw-button tw-primary"
                onClick={onPipeline}
                disabled={busy}
              >
                编辑管线
              </button>
            )}
            <button
              type="button"
              data-testid="training-recipe-mode"
              className="tw-button"
              disabled={busy || previewing}
              onClick={() => {
                setMappingDraft(null);
                setPreview(null);
                setRecipeDraft(usingPipeline ? { ...project.recipe, operations: undefined } : null);
              }}
            >
              {usingPipeline ? "切换为普通配方" : "取消切换，沿用管线"}
            </button>
          </div>
        </div>
      )}
      <div className="tw-grid tw-prep-grid">
        <section className="tw-panel tw-stack">
          <div className="tw-panel-title">
            <FileSpreadsheet size={19} />
            <h2>数据来源</h2>
          </div>
          <div
            className="tw-import-box"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              const file = event.dataTransfer.files?.[0];
              if (file && !busy) {
                setView("raw");
                onImport(file);
              }
            }}
          >
            <FileSpreadsheet size={26} strokeWidth={1.55} />
            <strong>拖放数据文件</strong>
            <span>
              UTF-8 CSV、JSONL、JSON 数组，或 gzip 压缩的 JSONL（.jsonl.gz / .ndjson.gz / .json.gz）
            </span>
            <FileInput
              disabled={busy}
              onImport={(file) => {
                setView("raw");
                onImport(file);
              }}
            />
          </div>
          {imports.length > 0 && (
            <ul className="tw-import-list">
              {imports
                .slice(-4)
                .toReversed()
                .map((item) => (
                  <li key={item.id}>
                    <span>{item.fileName || item.name || item.source || "数据文件"}</span>
                    <span>{importStatus[item.status] || item.status || ""}</span>
                    {item.status === "failed" && item.error && (
                      <p className="tw-muted">
                        {item.error}
                        {item.errorCode === "invalid_json_array" && item.processed > 0
                          ? `已读取 ${fmt(item.processed)} 项，本批次尚不完整。`
                          : ""}
                        {item.format === "jsonl-gzip" && item.processed > 0
                          ? `已保存 ${fmt(item.processed)} 条，本批次尚不完整。`
                          : ""}
                      </p>
                    )}
                  </li>
                ))}
            </ul>
          )}
          {imports.some(({ status }) => status === "paused" || status === "interrupted") && (
            <p className="tw-muted">重新选择同一个文件，可从上次保存的位置继续。</p>
          )}
        </section>
        <section className="tw-panel tw-stack">
          <div className="tw-panel-title">
            <Filter size={19} />
            <h2>字段映射</h2>
          </div>
          <div className="tw-field-grid">
            {mappingKeys.map((key) => (
              <label key={key} className="tw-field">
                <span>{mappingLabels[key]}</span>
                <select
                  data-testid={"training-map-" + key}
                  aria-label={mappingLabels[key]}
                  disabled={usingPipeline || busy}
                  value={mapping[key] || ""}
                  onChange={(event) => {
                    setMappingDraft({ ...mapping, [key]: event.target.value });
                    setPreview(null);
                  }}
                >
                  <option value="">不映射</option>
                  {columns.map((column) => (
                    <option key={column} value={column}>
                      {column}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <p className="tw-muted">
            来源组关联同一工单或文档的记录。
            {preference
              ? "为同一提示词映射两条不同的答案，审核时可交换偏好顺序。"
              : !classification &&
                "参考上下文附加到用户输入末尾。多轮列有值时优先使用完整对话，支持纯文本 messages 和 ShareGPT conversations（from / value）。"}
          </p>
        </section>
      </div>
      <section className="tw-panel tw-stack">
        <div className="tw-panel-title">
          <WandSparkles size={20} />
          <h2>清洗配方</h2>
        </div>
        {usingPipeline ? (
          <p className="tw-muted">按已保存的节点顺序执行，可先预览前 8 条的处理结果。</p>
        ) : (
          <>
            <div className="tw-checks">
              {recipeOptions.map(([key, label, testId]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    data-testid={testId}
                    checked={Boolean(recipe[key])}
                    onChange={(event) => {
                      setRecipeDraft({ ...recipe, [key]: event.target.checked });
                      setPreview(null);
                    }}
                  />{" "}
                  {label}
                </label>
              ))}
            </div>
            <div className="tw-toolbar">
              <label className="tw-field tw-inline-field">
                <span>最短字符</span>
                <input
                  type="number"
                  min="0"
                  max="100000"
                  value={recipe.minLength ?? 0}
                  onChange={(event) => {
                    setRecipeDraft({ ...recipe, minLength: Number(event.target.value) });
                    setPreview(null);
                  }}
                />
              </label>
              <label className="tw-field tw-inline-field">
                <span>最长字符</span>
                <input
                  type="number"
                  min="0"
                  max="1000000"
                  value={recipe.maxLength ?? 0}
                  onChange={(event) => {
                    setRecipeDraft({ ...recipe, maxLength: Number(event.target.value) });
                    setPreview(null);
                  }}
                />
              </label>
            </div>
          </>
        )}
        <div className="tw-toolbar">
          <button
            type="button"
            className="tw-button"
            disabled={
              !project.rawCount ||
              busy ||
              previewing ||
              Boolean(recipe.maxLength && recipe.minLength > recipe.maxLength)
            }
            onClick={showPreview}
          >
            预览规则
          </button>
          <button
            type="button"
            className="tw-button tw-primary"
            data-testid="training-apply"
            disabled={
              !project.rawCount ||
              busy ||
              previewing ||
              Boolean(recipe.maxLength && recipe.minLength > recipe.maxLength)
            }
            onClick={async () => {
              if (await onApply(mapping, recipe)) {
                setView("processed");
                setPreview(null);
                setMappingDraft(null);
                setRecipeDraft(null);
              }
            }}
          >
            {usingPipeline ? "沿用管线清洗" : "应用清洗"} <ArrowRight size={16} />
          </button>
        </div>
        {feedback(error)}
        {preview && (
          <div className="tw-preview">
            <strong>抽取 {fmt(preview.examined)} 条预览</strong>
            <div className="tw-preview-list">
              {preview.rows.map((row) => (
                <div key={row.id}>
                  <span className="tw-muted">{sourcePosition(row)}</span>
                  <code>{previewText(row.original)}</code>
                  <ArrowRight size={15} />
                  <code>{previewText(row.value || row.draft)}</code>
                  {row.issues?.length > 0 && (
                    <span className="tw-badge tw-badge-amber">{row.issues.join("、")}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
      <DataProfile
        project={project}
        call={call}
        mapping={mapping}
        recipe={recipe}
        disabled={busy}
      />
      <section className="tw-panel tw-panel-table">
        <div className="tw-panel-head">
          <div className="tw-panel-title">
            <FileSpreadsheet size={19} />
            <h2>数据预览</h2>
          </div>
          <div className="tw-toolbar" aria-label="数据视图">
            {[
              ["raw", "源数据"],
              ["processed", "清洗结果"],
              ["rejected", "拒收记录"],
            ].map(([id, text]) => (
              <button
                className={"tw-button" + (view === id ? " tw-selected" : "")}
                data-testid={"training-view-" + id}
                aria-pressed={view === id}
                key={id}
                type="button"
                onClick={() => setView(id)}
              >
                {text}
              </button>
            ))}
            {project.recipeVersion > 0 && !project.dirty && (
              <button type="button" className="tw-button" onClick={onReview}>
                进入审核 <ArrowRight size={15} />
              </button>
            )}
          </div>
        </div>
        <DataTable data={data} view={view} columns={columns} template={project.template} />
      </section>
    </div>
  );
}

function editedValue(template, row, target, rejectedTarget) {
  if (template === "classification") return { text: row.input, label: target };
  if (template === "preference") {
    return {
      prompt: [{ role: "user", content: row.input }],
      chosen: [{ role: "assistant", content: target }],
      rejected: [{ role: "assistant", content: rejectedTarget }],
    };
  }
  const source = row.value?.messages || row.draft?.messages || [];
  const messages = source.map((message) => ({ ...message }));
  if (messages.at(-1)?.role === "assistant") messages[messages.length - 1].content = target;
  else messages.push({ role: "assistant", content: target });
  return { messages };
}

const conversationRoles = new Map([
  ["system", "系统"],
  ["user", "用户"],
  ["assistant", "助手"],
]);

function SftConversation({ messages, forQuality = false }) {
  const [expanded, setExpanded] = useState(false);
  if (!messages?.length) return null;
  return (
    <details
      className="tw-details"
      data-testid="training-sft-conversation"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary data-testid="training-sft-conversation-toggle">
        完整对话（{forQuality ? "审核稿" : "清洗结果"} · {messages.length} 条消息）
      </summary>
      {expanded && (
        <ol className="tw-stack">
          {messages.map(({ role, content, weight }, index) => (
            // Positions identify turns in this read-only transcript.
            // eslint-disable-next-line @eslint-react/no-array-index-key
            <li key={index}>
              <strong>{conversationRoles.get(role) ?? (role || "未知角色")}</strong>
              {role === "assistant" && (
                <small className="tw-muted"> · 训练权重 {weight ?? 1}</small>
              )}
              <p className="tw-record-text">{content || "空消息"}</p>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}

function Rubric({ project, call, refresh, disabled }) {
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const rubric = draft ?? project.rubric ?? "";
  const changed = rubric.trim() !== project.rubric;

  async function save() {
    setError("");
    setSaving(true);
    try {
      await call("updateProject", { projectId: project.id, rubric: rubric.trim() });
      await refresh(project.id);
      setDraft(null);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <details className="tw-details tw-review-rubric" data-testid="training-rubric">
      <summary data-testid="training-rubric-toggle">标注指南 · v{project.rubricVersion}</summary>
      {project.template === "preference" && call ? (
        <div className="tw-stack">
          <label className="tw-field">
            <span>偏好判定标准</span>
            <textarea
              value={rubric}
              rows={3}
              disabled={saving || disabled}
              maxLength={8000}
              data-testid="training-rubric-text"
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <div className="tw-toolbar">
            <button
              className="tw-button"
              type="button"
              data-testid="training-rubric-save"
              disabled={disabled || saving || !changed || !rubric.trim()}
              onClick={save}
            >
              保存指南
            </button>
            {changed && project.counts.approved > 0 && (
              <span className="tw-muted">保存后需重新清洗，按新指南复核已通过的记录。</span>
            )}
          </div>
          {feedback(error)}
        </div>
      ) : (
        <p className="tw-record-text">{project.rubric}</p>
      )}
      {project.allowedLabels?.length > 0 && (
        <p className="tw-record-text">可用标签 · {project.allowedLabels.join("、")}</p>
      )}
    </details>
  );
}

function PreviousReview({ previous }) {
  const { version, reason, draft, review, qa } = previous;
  return (
    <details className="tw-details" data-testid="training-previous-review">
      <summary>上次审核 · 配方 v{version}</summary>
      <p className="tw-record-text">{reason}</p>
      {review && (
        <p className="tw-record-text">
          <Badge status={review.decision} /> {review.reason}
        </p>
      )}
      {qa && (
        <p className="tw-record-text">
          {qa.decision === "pass" ? "抽检通过" : "抽检退回"} {qa.reason}
        </p>
      )}
      <pre>{JSON.stringify(draft, null, 2)}</pre>
    </details>
  );
}

function ReviewDetail({ row, template, submit, busy, error, rubricVersion, allowedLabels }) {
  const [target, setTarget] = useState(row.target || "");
  const [rejectedTarget, setRejectedTarget] = useState(row.rejectedText || "");
  const [note, setNote] = useState("");
  const preference = template === "preference";
  const preferred = target.trim();
  const counterpart = rejectedTarget.trim();
  const equalPair = preference && Boolean(preferred) && preferred === counterpart;
  const suggestion = row.suggestion?.suggestion || row.suggestion;
  const suggestionValue = suggestion?.answer || suggestion?.label;
  const suggestionIsCurrent =
    !row.suggestion?.stale &&
    (row.suggestion?.revision == null || row.suggestion.revision === row.revision) &&
    (row.suggestion?.rubricVersion == null || row.suggestion.rubricVersion === rubricVersion);
  const invalidContext = row.issues?.includes(INVALID_SFT_CONTEXT_ISSUE);
  const unsupportedTools = template === "sft" && hasUnsupportedSftToolMessages(row.issues ?? []);
  const canApprove =
    !busy &&
    !row.quarantined &&
    !hasPipelineExclusion(row.issues ?? []) &&
    !invalidContext &&
    !unsupportedTools &&
    Boolean(preferred) &&
    (!preference || (Boolean(counterpart) && !equalPair)) &&
    Boolean(row.input) &&
    row.status !== "duplicate";
  const review = (decision) =>
    submit(row, decision, editedValue(template, row, target, rejectedTarget), note);
  useEffect(() => {
    const onKey = (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.key !== "Enter" || event.isComposing || event.repeat || busy) return;
      if (event.target !== document.body && !event.target.closest(".tw-detail")) return;
      if (event.altKey) return;
      if (!event.shiftKey && !canApprove) return;
      event.preventDefault();
      submit(
        row,
        event.shiftKey ? "rejected" : "approved",
        editedValue(template, row, target, rejectedTarget),
        note,
      );
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, canApprove, note, rejectedTarget, row, submit, target, template]);

  return (
    <section className="tw-panel tw-detail tw-stack" aria-label="样本审核">
      <div className="tw-panel-title">
        <span className="tw-chip">{sourcePosition(row)}</span>
        <h2>样本详情</h2>
        <Badge status={row.status} />
      </div>
      <div>
        <h3>{preference ? "清洗后的提示词" : "清洗后的输入"}</h3>
        <p className="tw-record-text">{row.input || "缺少可用文本"}</p>
      </div>
      {template === "sft" && (
        <SftConversation messages={row.value?.messages ?? row.draft?.messages} />
      )}
      <details className="tw-details">
        <summary>来源与原始记录</summary>
        <div>
          <p className="tw-muted">
            {row.source}
            {row.recordNumber != null && ` · 第 ${row.line} 行`}
          </p>
          <pre>{JSON.stringify(row.original || {}, null, 2)}</pre>
        </div>
      </details>
      {row.previousReview && <PreviousReview previous={row.previousReview} />}
      {row.qa?.decision === "fail" && (
        <p className="tw-alert">抽检退回 · {row.qa.reason || "请重新审核"}</p>
      )}
      {row.issues?.length > 0 && <p className="tw-alert">{row.issues.join("、")}</p>}
      {invalidContext && <p className="tw-muted">请更正源数据，使用文本上下文重新清洗后再审核。</p>}
      {unsupportedTools && <p className="tw-muted">请将源记录改为纯文本对话，再重新导入和清洗。</p>}
      {!preference && suggestionValue && (
        <div className="tw-suggestion" data-testid="training-ai-suggestion">
          <h3>{suggestionIsCurrent ? "百炼建议" : "历史百炼建议"}</h3>
          <p>{suggestionValue}</p>
          {suggestion.reason && <p className="tw-muted">{suggestion.reason}</p>}
          <button
            type="button"
            className="tw-button"
            data-testid="training-ai-apply"
            disabled={!suggestionIsCurrent || busy}
            onClick={() => setTarget(suggestionValue)}
          >
            填入审核表单
          </button>
        </div>
      )}
      {preference ? (
        <div className="tw-stack" role="group" aria-label="偏好答案对">
          <div className="tw-preference-pair">
            <label className="tw-field">
              <span>首选答案</span>
              <textarea
                data-testid="training-target"
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                rows={6}
                disabled={busy}
              />
            </label>
            <label className="tw-field">
              <span>对照答案</span>
              <textarea
                data-testid="training-rejected-target"
                value={rejectedTarget}
                onChange={(event) => setRejectedTarget(event.target.value)}
                rows={6}
                disabled={busy}
              />
            </label>
          </div>
          <div className="tw-toolbar">
            <button
              className="tw-button"
              data-testid="training-swap-pair"
              type="button"
              disabled={busy}
              onClick={() => {
                setTarget(rejectedTarget);
                setRejectedTarget(target);
              }}
            >
              <ArrowLeftRight size={16} aria-hidden="true" /> 交换首选与对照
            </button>
            {equalPair && (
              <span className="tw-muted" role="status">
                两条答案必须不同。
              </span>
            )}
          </div>
        </div>
      ) : (
        <label className="tw-field">
          <span>{template === "classification" ? "验收标签" : "验收参考答案"}</span>
          {template === "classification" ? (
            <>
              <input
                data-testid="training-target"
                list="training-allowed-labels"
                disabled={busy}
                value={target}
                onChange={(event) => setTarget(event.target.value)}
              />
              <datalist id="training-allowed-labels">
                {allowedLabels?.map((label) => (
                  <option key={label} value={label} />
                ))}
              </datalist>
            </>
          ) : (
            <textarea
              data-testid="training-target"
              disabled={busy}
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              rows={5}
            />
          )}
        </label>
      )}
      <label className="tw-field">
        <span>备注</span>
        <input
          value={note}
          disabled={busy}
          onChange={(event) => setNote(event.target.value)}
          placeholder="拒绝原因或修改说明"
        />
      </label>
      {feedback(error)}
      <div className="tw-toolbar">
        <button
          className="tw-button tw-primary"
          data-testid="training-approve"
          aria-keyshortcuts="Control+Enter Meta+Enter"
          type="button"
          disabled={!canApprove}
          onClick={() => review("approved")}
        >
          <Check size={17} /> 通过
        </button>
        <button
          className="tw-button"
          data-testid="training-reject"
          aria-keyshortcuts="Control+Shift+Enter Meta+Shift+Enter"
          type="button"
          disabled={busy}
          onClick={() => review("rejected")}
        >
          <X size={17} /> 拒绝
        </button>
        {["approved", "rejected"].includes(row.status) && (
          <button
            className="tw-button"
            type="button"
            disabled={busy}
            onClick={() => review("pending")}
          >
            重新审核
          </button>
        )}
      </div>
      <span className="tw-muted">Ctrl / ⌘ + Enter 通过 · 加按 Shift 拒绝</span>
    </section>
  );
}

export function Review({ project, call, refresh }) {
  const preference = project.template === "preference";
  const [status, setStatus] = useState("pending");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const data = useRows(call, project, "processed", status, query);
  const row = data.rows.find((record) => record.id === selectedId);

  async function submit(record, decision, value, reason) {
    setBusy(true);
    setError("");
    try {
      await call("reviewRow", {
        projectId: project.id,
        rowId: record.id,
        decision,
        value,
        reason,
        revision: record.revision,
        version: record.version,
      });
      const index = data.rows.findIndex((item) => item.id === record.id);
      const following = data.rows[index + 1] || data.rows[index - 1];
      await refresh();
      setSelectedId(following?.id ?? null);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tw-stack">
      <Metrics project={project} />
      <Rubric project={project} call={call} refresh={refresh} disabled={busy} />
      {project.dirty && <p className="tw-alert">请先返回准备阶段，应用当前清洗配方。</p>}
      <div className={"tw-grid tw-review-grid" + (preference ? " tw-preference-review" : "")}>
        <section className="tw-panel tw-panel-table">
          <div className="tw-panel-head">
            <div className="tw-panel-title">
              <Filter size={19} />
              <h2>审核队列</h2>
            </div>
            <div className="tw-toolbar">
              <label className="tw-field">
                <span>状态</span>
                <select
                  data-testid="training-status-filter"
                  value={status}
                  onChange={(event) => {
                    setStatus(event.target.value);
                    setSelectedId(null);
                  }}
                >
                  <option value="">全部</option>
                  {Object.entries(dataStatus).map(([key, [label]]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="tw-field">
                <span>搜索文本</span>
                <input
                  type="search"
                  placeholder="输入关键字"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
            </div>
          </div>
          <DataTable
            data={data}
            view="processed"
            columns={[]}
            onSelect={(record) => {
              setError("");
              setSelectedId(record.id);
            }}
            selectedId={selectedId}
            template={project.template}
          />
        </section>
        {row ? (
          <ReviewDetail
            key={row.id}
            row={row}
            template={project.template}
            submit={submit}
            busy={busy || project.dirty}
            error={error}
            rubricVersion={project.rubricVersion}
            allowedLabels={project.allowedLabels}
          />
        ) : (
          <section className="tw-panel tw-empty-panel">
            <CircleHelp size={26} />
            <h2>选择一条待审记录</h2>
            <p className="tw-muted">
              {preference
                ? "对照原始记录，核对两条答案的偏好顺序。"
                : "查看原始字段、清洗结果和可用的百炼建议。"}
            </p>
          </section>
        )}
      </div>
    </div>
  );
}

export function Quality({ project, call, refresh, defaults }) {
  const { id: projectId, qaSample, dirty } = project;
  const required = project.pipelineRun?.quality?.minPass ?? 0;
  const settings = defaults ?? project.pipelineRun?.quality ?? qaSample;
  const [loadedSample, setLoadedSample] = useState(null);
  const sample =
    !dirty && qaSample && loadedSample?.sampledAt === qaSample.sampledAt ? loadedSample : null;
  const [seed, setSeed] = useState(settings?.seed ?? 42);
  const [limit, setLimit] = useState(settings?.limit ?? 20);
  const [stratify, setStratify] = useState(
    project.template === "classification" ? (settings?.stratify ?? "label") : "source",
  );
  const [minutes, setMinutes] = useState(project.reviewMinutes || 0);
  const [notes, setNotes] = useState({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const loadedAt = loadedSample?.sampledAt;
  useEffect(() => {
    // A QA decision returns the revised row. Do not reread every long conversation
    // when the parent refreshes project statistics for the same sample.
    if (qaSample?.pass == null || dirty || loadedAt === qaSample.sampledAt) return undefined;
    let current = true;
    const { seed, limit, stratify } = qaSample;
    call("getSample", { projectId, seed, limit, stratify, expectedSampledAt: qaSample.sampledAt })
      .then((restored) => {
        if (current) setLoadedSample(restored);
      })
      .catch((failure) => {
        if (current) setError(failure.message);
      });
    return () => {
      current = false;
    };
  }, [call, dirty, loadedAt, projectId, qaSample]);
  const summary = useMemo(
    () => ({
      pass: sample?.rows.filter((row) => row.qa?.decision === "pass").length || 0,
      fail: sample?.rows.filter((row) => row.qa?.decision === "fail").length || 0,
    }),
    [sample],
  );

  async function sampleRows() {
    setError("");
    setBusy(true);
    try {
      const sampled = await call("getSample", { projectId: project.id, seed, limit, stratify });
      setLoadedSample(sampled);
      await refresh(project.id);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function record(row, decision) {
    setBusy(true);
    setError("");
    try {
      const { row: savedRow } = await call("recordQa", {
        projectId: project.id,
        rowId: row.id,
        expectedSampledAt: sample.sampledAt,
        revision: row.revision,
        version: row.version,
        decision,
        reason: notes[row.id] ?? row.qa?.reason ?? "",
      });
      setLoadedSample((saved) => ({
        ...saved,
        rows: saved.rows.map((item) => (item.id === row.id ? savedRow : item)),
      }));
      await refresh();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveMinutes() {
    setError("");
    try {
      await call("updateProject", { projectId: project.id, reviewMinutes: Number(minutes) });
      await refresh();
    } catch (failure) {
      setError(failure.message);
    }
  }

  const approved = project.counts?.approved || 0;
  const preference = project.template === "preference";
  const validSample =
    Number.isInteger(limit) && limit > 0 && limit <= 200 && Number.isSafeInteger(seed);
  const reviewed = summary.pass + summary.fail;
  const qualityRate = reviewed ? fmt(Math.round((summary.pass * 100) / reviewed)) + "%" : "—";
  const throughput = minutes > 0 ? fmt(Math.round((approved * 60) / minutes)) : "—";
  const tokens = project.aiUsage?.totalTokens || project.usage?.totalTokens || 0;
  return (
    <div className="tw-stack">
      <Rubric project={project} />
      <section className="tw-panel tw-stack">
        <div className="tw-panel-title">
          <FlaskConical size={20} />
          <h2>分层抽检</h2>
        </div>
        <p className="tw-muted">从当前已审批集合复核。相同数据、分层规则和种子会抽取相同的样本。</p>
        {qaSample && qaSample.pass == null && (
          <p className="tw-alert">请为当前审核版本重新生成抽检样本。已记录的逐条质检结论会保留。</p>
        )}
        {required > 0 && (
          <p className="tw-subtle" data-testid="training-qa-minimum">
            管线要求本批至少通过 {fmt(required)} 条抽检，当前抽检合格 {fmt(qaSample?.pass)} 条。
          </p>
        )}
        <div className="tw-toolbar">
          <label className="tw-field">
            <span>分层依据</span>
            <select
              data-testid="training-qa-stratify"
              value={stratify}
              onChange={(event) => setStratify(event.target.value)}
            >
              <option value="source">来源</option>
              {project.template === "classification" && <option value="label">标签</option>}
            </select>
          </label>
          <label className="tw-field tw-inline-field">
            <span>样本数</span>
            <input
              type="number"
              min="1"
              max="200"
              data-testid="training-qa-limit"
              value={limit}
              onChange={(event) =>
                setLimit(event.target.value === "" ? "" : Number(event.target.value))
              }
            />
          </label>
          <label className="tw-field tw-inline-field">
            <span>种子</span>
            <input
              type="number"
              value={seed}
              data-testid="training-qa-seed"
              onChange={(event) =>
                setSeed(event.target.value === "" ? "" : Number(event.target.value))
              }
            />
          </label>
          <button
            className="tw-button tw-primary"
            data-testid="training-qa-sample"
            disabled={busy || !approved || project.dirty || !validSample}
            type="button"
            onClick={sampleRows}
          >
            生成抽检样本
          </button>
        </div>
        {!validSample && <p className="tw-muted">样本数为 1–200 的整数，种子应为整数。</p>}
        {feedback(error)}
        {sample && (
          <p className="tw-subtle" data-testid="training-qa-stats">
            抽检 {fmt(sample.rows.length)} 条 · 已复核 {fmt(reviewed)} 条 · 通过率 {qualityRate} ·
            按{sample.stratify === "label" ? "标签" : "来源"}分层 · 种子 {sample.seed}
          </p>
        )}
        {(sample?.strata || []).length > 0 && (
          <details className="tw-details">
            <summary>各层的抽样数量</summary>
            <ul>
              {sample.strata.slice(0, 50).map((stratum) => (
                <li key={stratum.name}>
                  {stratum.name} · {fmt(stratum.sampled)} / {fmt(stratum.eligible)}
                </li>
              ))}
            </ul>
          </details>
        )}
        {(sample?.rows || []).map((row) => (
          <article className="tw-qa-row tw-review-sample" key={row.id}>
            <div>
              <small>
                {row.source} · {sourcePosition(row)}
              </small>
              <p className="tw-record-text">
                <strong>{row.input}</strong>
              </p>
              {preference ? (
                <div className="tw-preference-pair tw-qa-pair">
                  <div>
                    <h3>首选答案</h3>
                    <p data-testid="training-qa-chosen">{row.target}</p>
                  </div>
                  <div>
                    <h3>对照答案</h3>
                    <p data-testid="training-qa-rejected">{row.rejectedText}</p>
                  </div>
                </div>
              ) : (
                <p className="tw-record-text">{row.target}</p>
              )}
              {project.template === "sft" && (
                <SftConversation messages={row.value?.messages} forQuality />
              )}
              <small>
                {row.qa ? (row.qa.decision === "pass" ? "已记录通过" : "已记录返工") : "待复核"}
              </small>
            </div>
            <label className="tw-field">
              <span>质检备注</span>
              <input
                value={notes[row.id] ?? row.qa?.reason ?? ""}
                disabled={busy || row.status !== "approved"}
                onChange={(event) => setNotes({ ...notes, [row.id]: event.target.value })}
              />
            </label>
            <div className="tw-toolbar">
              <button
                type="button"
                className="tw-button"
                data-testid="training-qa-pass"
                disabled={busy || row.status !== "approved"}
                onClick={() => record(row, "pass")}
              >
                <Check size={15} /> 通过
              </button>
              <button
                type="button"
                className="tw-button"
                data-testid="training-qa-fail"
                disabled={busy || row.status !== "approved"}
                onClick={() => record(row, "fail")}
              >
                退回复核
              </button>
            </div>
          </article>
        ))}
      </section>
      <section className="tw-panel tw-stack">
        <div className="tw-panel-title">
          <ArrowDownToLine size={19} />
          <h2>交付效率</h2>
        </div>
        <div className="tw-toolbar">
          <label className="tw-field">
            <span>实际审核分钟</span>
            <input
              type="number"
              min="0"
              step="0.5"
              value={minutes}
              onChange={(event) => setMinutes(event.target.value)}
            />
          </label>
          <button type="button" className="tw-button" onClick={saveMinutes}>
            保存工时
          </button>
        </div>
        <p className="tw-subtle">
          每小时通过 {throughput} 条{!preference && ` · 百炼已记录 ${fmt(tokens)} Token`}
        </p>
      </section>
    </div>
  );
}
