import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ChartNoAxesColumn,
  ChevronRight,
  Database,
  Download,
  FlaskConical,
  FolderOpen,
  GitBranch,
  Layers3,
  LockKeyhole,
  Plus,
  ScanText,
  Sparkles,
} from "lucide-react";
import { DEMO_CSV } from "./domain";
import { FileInput, Preparation, Review, Quality } from "./WorkspacePanels";
import AiPanel from "./AiPanel";
import ExportPanel from "./ExportPanel";
import "./training.css";

const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
const pending = new Map();
let requestSequence = 0;

worker.addEventListener("message", ({ data }) => {
  const request = pending.get(data.id);
  if (!request) return;
  if (data.progress) {
    request.onProgress?.(data.progress);
    return;
  }
  pending.delete(data.id);
  if (data.error)
    request.reject(Object.assign(new Error(data.error.message), { code: data.error.code }));
  else request.resolve(data.result);
});
worker.addEventListener("error", () => {
  for (const request of pending.values())
    request.reject(new Error("数据处理线程意外中止，请刷新后继续。"));
  pending.clear();
});

function request(action, payload = {}, onProgress) {
  const id = ++requestSequence;
  const result = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, action, payload });
  });
  return { id, result };
}

const call = (action, payload) => request(action, payload).result;
const templateLabels = {
  sft: "文本 SFT 对话",
  classification: "单标签文本分类",
  preference: "DPO 偏好对",
};

const stages = [
  {
    id: "prep",
    label: "导入与清洗",
    icon: Database,
    summary: "检查源数据、映射字段并应用清洗规则。",
  },
  {
    id: "ai",
    label: "AI 辅助标注",
    icon: Sparkles,
    summary: "用百炼试标小批样本，检查结果后再扩大范围。",
  },
  {
    id: "review",
    label: "标注审核",
    icon: ScanText,
    summary: "核对原文和标注，处理冲突并验收记录。",
  },
  {
    id: "quality",
    label: "抽样质检",
    icon: FlaskConical,
    summary: "按来源与标签抽查已通过的记录，记录复核结果。",
  },
  {
    id: "export",
    label: "交付数据",
    icon: Download,
    summary: "按来源切分已审核的记录，导出训练文件与质量清单。",
  },
];

function progressText(job) {
  const { phase, rows, processed, total, format, message } = job;
  if (
    phase === "import" &&
    format === "jsonl-gzip" &&
    Number.isFinite(processed) &&
    Number.isFinite(total)
  ) {
    const bytes = ` · 已读压缩文件 ${processed.toLocaleString("zh-CN")} / ${total.toLocaleString("zh-CN")} 字节`;
    return rows === undefined ? bytes : `${bytes} · 已提交 ${rows.toLocaleString("zh-CN")} 条`;
  }
  if (rows !== undefined) return ` · ${rows.toLocaleString("zh-CN")} 条`;
  return message ? ` · ${message}` : "中…";
}

function StageNav({ active, project, navigate }) {
  const visibleStages =
    project?.template === "preference" ? stages.filter(({ id }) => id !== "ai") : stages;
  return (
    <nav className="tw-navigation" aria-label="工作流程">
      {visibleStages.map(({ id, label, icon: Icon }, index) => (
        <button
          key={id}
          className={active === id && project ? "tw-nav-active" : ""}
          aria-current={active === id && project ? "step" : undefined}
          disabled={!project}
          data-testid={id === "prep" ? "training-prep" : "training-" + id}
          onClick={() => navigate(id)}
        >
          <Icon size={18} aria-hidden="true" />
          <span>{label}</span>
          <small>{String(index + 1).padStart(2, "0")}</small>
        </button>
      ))}
    </nav>
  );
}

function CreateForm({ onCreate, disabled }) {
  const [name, setName] = useState("");
  const [template, setTemplate] = useState("sft");
  return (
    <form
      className="tw-form-create"
      onSubmit={async (event) => {
        event.preventDefault();
        if (name.trim() && (await onCreate(name.trim(), template))) setName("");
      }}
    >
      <label className="tw-field">
        <span>项目名称</span>
        <input
          data-testid="training-project-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例如 客服问答数据"
          required
          maxLength={80}
        />
      </label>
      <label className="tw-field">
        <span>数据模板</span>
        <select
          data-testid="training-template"
          value={template}
          onChange={(e) => setTemplate(e.target.value)}
        >
          {Object.entries(templateLabels).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <button
        className="tw-button tw-primary"
        data-testid="training-create"
        disabled={disabled}
        type="submit"
      >
        <Plus size={16} /> 创建项目
      </button>
    </form>
  );
}

function Welcome({ create, demo, onImport, busy }) {
  return (
    <div className="tw-welcome">
      <div className="tw-welcome-hero">
        <div className="tw-hero-icon">
          <Layers3 size={34} strokeWidth={1.35} />
        </div>
        <h1>训练数据工作台</h1>
        <p>从原始文本到经审核的训练集。导入、清洗、标注、抽检和交付都在同一个项目中完成。</p>
        <button
          type="button"
          className="tw-button tw-primary"
          data-testid="training-demo"
          disabled={busy}
          onClick={demo}
        >
          加载客服问答演示 <ArrowRight size={16} />
        </button>
      </div>
      <section className="tw-panel">
        <div className="tw-panel-title">
          <FolderOpen size={20} />
          <h2>创建项目</h2>
        </div>
        <CreateForm onCreate={create} disabled={busy} />
        <div className="tw-welcome-import">
          <span>从文件创建 SFT 项目</span>
          <FileInput onImport={onImport} disabled={busy} />
        </div>
      </section>
      <div className="tw-welcome-steps">
        <div>
          <Database size={20} />
          <strong>按批处理</strong>
          <span>导入 CSV、JSONL、JSON 数组或 gzip 压缩的 JSONL，逐批预览和清洗。</span>
        </div>
        <div>
          <ScanText size={20} />
          <strong>逐条验收</strong>
          <span>对照原文和建议，处理缺项与冲突。</span>
        </div>
        <div>
          <GitBranch size={20} />
          <strong>可复现交付</strong>
          <span>按来源切分，并生成带校验值的质量清单。</span>
        </div>
      </div>
    </div>
  );
}

function Workspace() {
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [stage, setStage] = useState("prep");
  const [creating, setCreating] = useState(false);
  const [job, setJob] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [gateway, setGateway] = useState(null);
  const [importVersion, setImportVersion] = useState(0);
  const [holdoutFiles, setHoldoutFiles] = useState(() => new Map());
  const activeProjectRef = useRef(null);
  const busyRef = useRef(false);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    call("listProjects")
      .then(async (all) => {
        if (!alive) return;
        setProjects(all);
        const previous = all.find(
          (item) => item.id === localStorage.getItem("datablocks-training-active"),
        );
        if (previous) {
          const existing = await call("getProject", { projectId: previous.id });
          if (alive && !activeProjectRef.current) {
            activeProjectRef.current = existing.id;
            setProject(existing);
          }
        }
      })
      .catch((failure) => {
        if (alive) setError(failure.message);
      });
    fetch(import.meta.env.BASE_URL + "api/bailian/status", { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((status) => {
        if (alive)
          setGateway(
            status && typeof status.available === "boolean" ? status : { available: false },
          );
      })
      .catch(() => {
        if (alive) setGateway({ available: false });
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, []);

  async function refresh(projectId = activeProjectRef.current) {
    if (!projectId) return null;
    const saved = await call("getProject", { projectId });
    if (activeProjectRef.current === projectId) setProject(saved);
    setProjects(await call("listProjects"));
    return saved;
  }

  function choose(item) {
    activeProjectRef.current = item.id;
    localStorage.setItem("datablocks-training-active", item.id);
    setProject(item);
    setStage("prep");
    setCreating(false);
  }

  async function execute(label, operation) {
    if (busyRef.current) return null;
    busyRef.current = true;
    setError("");
    setNotice("");
    setJob({ label });
    try {
      return await operation();
    } catch (failure) {
      setError(failure.message);
      return null;
    } finally {
      setJob(null);
      busyRef.current = false;
    }
  }

  function runJob(action, payload, label, onProgress) {
    const task = request(action, payload, (progress) => {
      setJob({ label, id: task.id, ...progress });
      onProgress?.(progress);
    });
    setJob({ label, id: task.id });
    return task.result;
  }

  async function open(item) {
    await execute("加载项目", async () => choose(await call("getProject", { projectId: item.id })));
  }

  async function create(name, template) {
    return execute("创建项目", async () => {
      const item = await call("createProject", { name, template });
      choose(item);
      return refresh(item.id);
    });
  }

  async function ingest(projectId, file) {
    performance.mark("training:import:start");
    let marked = false;
    const imported = await runJob("importFile", { projectId, file }, "导入文件", (progress) => {
      if (!marked && progress.phase === "import" && progress.rows > 0) {
        marked = true;
        performance.mark("training:import:preview");
        setImportVersion((version) => version + 1);
        call("getProject", { projectId })
          .then((snapshot) => {
            if (activeProjectRef.current === projectId) setProject(snapshot);
          })
          .catch(() => {});
      }
    }).catch(async (failure) => {
      await refresh(projectId).catch(() => {});
      throw failure;
    });
    if (!marked) performance.mark("training:import:preview");
    performance.mark("training:import:done");
    setImportVersion((version) => version + 1);
    await refresh(projectId);
    return imported;
  }

  function importFile(file) {
    const projectId = activeProjectRef.current;
    return execute("导入文件", async () => {
      const imported = await ingest(projectId, file);
      setNotice("已记录导入结果，可以核对字段并应用清洗规则。");
      return imported;
    });
  }

  function importNewProject(file) {
    return execute("导入文件", async () => {
      const item = await call("createProject", {
        name:
          file.name.replace(/\.(?:(?:jsonl|ndjson|json)\.gz|[^.]+)$/iu, "").slice(0, 80) ||
          "训练数据",
        template: "sft",
      });
      choose(item);
      await ingest(item.id, file);
      setNotice("已记录导入结果，可以核对字段并应用清洗规则。");
    });
  }

  function demo() {
    return execute("准备演示数据", async () => {
      const item = await call("createProject", { name: "客服问答 · 演示", template: "sft" });
      choose(item);
      await ingest(item.id, new File([DEMO_CSV], "客服问答-演示.csv", { type: "text/csv" }));
      const imported = await call("getProject", { projectId: item.id });
      await runJob(
        "applyRecipe",
        { projectId: item.id, mapping: imported.mapping, recipe: imported.recipe },
        "应用演示规则",
      );
      performance.mark("training:recipe:done");
      await refresh(item.id);
      setNotice("演示已准备好。查看重复、冲突和待补全样本，然后进入标注审核。");
    });
  }

  function apply(mapping, recipe) {
    const projectId = activeProjectRef.current;
    return execute("运行清洗", async () => {
      const result = await runJob("applyRecipe", { projectId, mapping, recipe }, "运行清洗");
      performance.mark("training:recipe:done");
      await refresh(projectId);
      setNotice("清洗结果已保存。");
      return result;
    });
  }

  function navigate(id) {
    setStage(id);
    setError("");
    setNotice("");
  }

  const stageData = stages.find((item) => item.id === stage);
  const templateName = templateLabels[project?.template];
  const preference = project?.template === "preference";
  return (
    <div className="tw-app">
      <aside className="tw-sidebar">
        <button
          className="tw-brand"
          aria-label="DataBlocks 项目首页"
          disabled={Boolean(job)}
          onClick={() => {
            activeProjectRef.current = null;
            localStorage.removeItem("datablocks-training-active");
            setProject(null);
            navigate("prep");
          }}
        >
          <span className="tw-logo">
            <Layers3 size={23} strokeWidth={2} />
          </span>
          <span>
            <strong>DataBlocks</strong>
            <small>训练数据工作台</small>
          </span>
        </button>
        <div className="tw-side-section">
          <div className="tw-side-label">
            <span>工作流程</span>
          </div>
          <StageNav active={stage} project={project} navigate={navigate} />
        </div>
        <div className="tw-side-section tw-projects">
          <div className="tw-side-label">
            本地项目{" "}
            <button
              aria-label="新建项目"
              className="tw-side-add"
              disabled={Boolean(job)}
              onClick={() => setCreating(!creating)}
            >
              <Plus size={18} />
            </button>
          </div>
          {projects.length === 0 && <p>暂无已保存项目</p>}
          {projects.map((item) => (
            <button
              key={item.id}
              className={project?.id === item.id ? "tw-project-active" : ""}
              disabled={Boolean(job)}
              onClick={() => open(item)}
            >
              <FolderOpen size={16} />
              <span>{item.name}</span>
            </button>
          ))}
        </div>
        <div className="tw-sidebar-foot">
          <LockKeyhole size={15} /> 本地浏览器存储
        </div>
      </aside>
      <div className="tw-body">
        <header className="tw-topbar">
          <div className="tw-breadcrumb">
            <ChartNoAxesColumn size={17} /> <span>工作台</span>
            {project && (
              <>
                <ChevronRight size={14} />
                <span>{project.name}</span>
              </>
            )}
          </div>
          <span className="tw-provider">
            <span className={gateway?.available ? "tw-online" : ""} />{" "}
            {gateway?.available ? "百炼网关可用" : "本地工作模式"}
          </span>
        </header>
        <main className="tw-main">
          {error && (
            <div className="tw-alert tw-error" role="alert">
              {error}
              <button type="button" aria-label="关闭错误" onClick={() => setError("")}>
                ×
              </button>
            </div>
          )}
          {notice && (
            <div className="tw-alert" role="status">
              {notice}
              <button type="button" aria-label="关闭提示" onClick={() => setNotice("")}>
                ×
              </button>
            </div>
          )}
          {job && (
            <div className="tw-alert" role="status">
              <span>
                {job.label}
                {progressText(job)}
              </span>
              {job.id && (
                <button
                  className="tw-button"
                  type="button"
                  onClick={() =>
                    call("cancel", { jobId: job.id }).catch((failure) => setError(failure.message))
                  }
                >
                  取消
                </button>
              )}
            </div>
          )}
          {creating && project && (
            <section className="tw-panel">
              <h2>新建项目</h2>
              <CreateForm disabled={Boolean(job)} onCreate={create} />
            </section>
          )}
          {!project ? (
            <Welcome create={create} demo={demo} onImport={importNewProject} busy={Boolean(job)} />
          ) : (
            <>
              <div className="tw-page-heading">
                <div>
                  <div className="tw-kicker">
                    {templateName} <span>·</span> {project.name}
                  </div>
                  <h1>{stageData.label}</h1>
                  <p>
                    {preference && stage === "review"
                      ? "比较两条回答、确认偏好方向，再审核通过。"
                      : stageData.summary}
                  </p>
                </div>
                <span className="tw-chip">配方 v{project.recipeVersion || 0}</span>
              </div>
              {stage === "prep" && (
                <Preparation
                  key={project.id}
                  project={project}
                  call={call}
                  busy={Boolean(job)}
                  onImport={importFile}
                  onApply={apply}
                  onReview={() => navigate("review")}
                  importVersion={importVersion}
                />
              )}
              {stage === "review" && (
                <Review key={project.id} project={project} call={call} refresh={refresh} />
              )}
              {stage === "quality" && (
                <Quality key={project.id} project={project} call={call} refresh={refresh} />
              )}
              {!preference && (
                <div hidden={stage !== "ai"}>
                  <AiPanel
                    key={project.id}
                    project={project}
                    call={call}
                    refresh={refresh}
                    onReview={() => navigate("review")}
                    gateway={gateway}
                    active={stage === "ai"}
                  />
                </div>
              )}
              {stage === "export" && (
                <ExportPanel
                  key={project.id}
                  project={project}
                  call={call}
                  refresh={refresh}
                  holdoutFile={holdoutFiles.get(project.id) ?? null}
                  onHoldoutChange={(file) => {
                    setHoldoutFiles((files) => {
                      const next = new Map(files);
                      if (file) next.set(project.id, file);
                      else next.delete(project.id);
                      return next;
                    });
                  }}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Workspace />);
