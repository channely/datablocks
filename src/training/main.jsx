import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import {
  Network,
  ChevronDown,
  X,
  ChartNoAxesColumn,
  Database,
  Download,
  FlaskConical,
  FolderOpen,
  Layers3,
  LockKeyhole,
  Plus,
  ScanText,
  Sparkles,
} from "lucide-react";
import { DEMO_CSV } from "./domain";
import { Preparation, Review, Quality } from "./WorkspacePanels";
import AiPanel from "./AiPanel";
import ExportPanel from "./ExportPanel";
import "./training.css";
import Pipeline from "./Pipeline";
import Dashboard from "./Dashboard";
import { takeCanvasTransfer } from "./transfer";
import { compile, newId, templateNames as templateLabels } from "./pipeline";
import { saveDraft } from "./pipelineStorage";
import "./pipeline.css";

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
const stages = [
  { id: "pipeline", label: "管线编排", icon: Network },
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
  { id: "dashboard", label: "质量看板", icon: ChartNoAxesColumn },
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
      {visibleStages.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          className={active === id ? "tw-nav-active" : ""}
          aria-current={active === id ? "step" : undefined}
          disabled={!project && id !== "pipeline" && id !== "dashboard"}
          data-testid={id === "prep" ? "training-prep" : "training-" + id}
          onClick={() => navigate(id)}
        >
          <Icon size={18} aria-hidden="true" />
          <span>{label}</span>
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

function ProjectDialog({ file, create, busy, accept, onClose }) {
  const ref = useRef(null);
  const [template, setTemplate] = useState("sft");
  useEffect(() => {
    ref.current.showModal();
  }, []);
  return (
    <dialog ref={ref} className="pipe-dialog" onCancel={onClose}>
      <div className="pipe-section-title">
        <h2>{file ? "接收画布数据" : "创建项目"}</h2>
        <button onClick={onClose} aria-label="关闭">
          <X size={18} />
        </button>
      </div>
      {file ? (
        <>
          <p>
            {file.name} · {Math.ceil(file.size / 1024)} KiB
          </p>
          <label className="tw-field">
            数据模板
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              {Object.entries(templateLabels).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button
            className="tw-button tw-primary"
            data-testid="training-transfer-accept"
            disabled={busy}
            onClick={() => accept(file, template)}
          >
            确认导入为新项目
          </button>
        </>
      ) : (
        <CreateForm onCreate={create} disabled={busy} />
      )}
    </dialog>
  );
}
function Workspace() {
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [stage, setStage] = useState("pipeline");
  const [transfer, setTransfer] = useState(null);
  const [menu, setMenu] = useState(false);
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
    takeCanvasTransfer()
      .then((file) => {
        if (alive && file) setTransfer(file);
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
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
            setStage(
              localStorage.getItem("datablocks-last-stage") === "pipeline" ? "pipeline" : "prep",
            );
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
    localStorage.setItem("datablocks-last-stage", "prep");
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

  function importNewProject(file, template = "sft", graph) {
    return execute("导入文件", async () => {
      const item = await call("createProject", {
        name:
          file.name.replace(/\.(?:(?:jsonl|ndjson|json)\.gz|[^.]+)$/iu, "").slice(0, 80) ||
          "训练数据",
        template,
      });
      if (graph) saveDraft(item, { ...graph, title: item.name, id: newId(), version: 0 }, null);
      choose(item);
      if (graph) navigate("pipeline");
      setTransfer(null);
      await ingest(item.id, file);
      setNotice("已记录导入结果，可以核对字段并应用清洗规则。");
    });
  }

  function runPipeline(graph) {
    return execute("运行管线", async () => {
      let active = project;
      if (!active) {
        active = await call("createProject", { name: graph.title, template: graph.template });
        saveDraft(active, graph, null);
        choose(active);
        navigate("pipeline");
        await ingest(active.id, new File([DEMO_CSV], "客服问答-演示.csv", { type: "text/csv" }));
        active = await call("getProject", { projectId: active.id });
      }
      const { recipe, mapping, pipelineRun } = compile(graph, active);
      try {
        const output = await runJob(
          "applyRecipe",
          { projectId: active.id, expectedSnapshot: active.snapshot, mapping, recipe, pipelineRun },
          "运行管线",
        );
        setNotice(
          "预处理完成 · " +
            output.rawCount.toLocaleString() +
            " 条输入 · " +
            output.counts.duplicate +
            " 条重复 · " +
            output.counts.conflict +
            " 条冲突。" +
            (pipelineRun.ai && gateway?.available ? "请核对 AI 发送范围。" : "可进入人工审核。"),
        );
        return output;
      } finally {
        await refresh(active.id);
      }
    });
  }

  function apply(mapping, recipe) {
    const projectId = activeProjectRef.current;
    return execute("运行清洗", async () => {
      const result = await runJob(
        "applyRecipe",
        { projectId, mapping, recipe, expectedSnapshot: project.snapshot },
        "运行清洗",
      );
      performance.mark("training:recipe:done");
      await refresh(projectId);
      setNotice("清洗结果已保存。");
      return result;
    });
  }

  function navigate(id) {
    localStorage.setItem("datablocks-last-stage", id);
    setStage(id);
    setMenu(false);
    setError("");
    setNotice("");
  }

  const stageData = stages.find((item) => item.id === stage);
  const templateName = templateLabels[project?.template];
  const preference = project?.template === "preference";
  return (
    <div className={"studio" + (stage === "pipeline" ? " studio-pipeline" : "")}>
      <header className="studio-header">
        <button
          className="studio-brand"
          onClick={() => navigate("pipeline")}
          aria-label="DataBlocks 训练数据工作台"
        >
          <span className="studio-mark">
            <Layers3 size={22} strokeWidth={2.2} />
          </span>
          <span>DataBlocks</span>
        </button>
        <h1 className="studio-sr">训练数据工作台</h1>
        <StageNav active={stage} project={project} navigate={navigate} />
        <div className="studio-account">
          <span className="tw-provider">
            <span className={gateway?.available ? "tw-online" : ""} />
            {gateway?.available ? "百炼已连接" : "本地模式"}
          </span>
          <button
            data-testid="training-projects"
            className="studio-project"
            aria-expanded={menu}
            disabled={Boolean(job)}
            onClick={() => setMenu(!menu)}
          >
            <FolderOpen size={16} />
            <span>{project?.name ?? "我的项目"}</span>
            <ChevronDown size={14} />
          </button>
          {menu && (
            <>
              <button
                aria-label="收起项目列表"
                className="studio-shade"
                onClick={() => setMenu(false)}
              />
              <div className="studio-project-list">
                <strong>本地项目</strong>
                <button
                  onClick={() => {
                    setMenu(false);
                    setCreating(true);
                  }}
                >
                  <Plus size={16} />
                  新建项目
                </button>
                {projects.map((item) => (
                  <button
                    className={item.id === project?.id ? "active" : ""}
                    key={item.id}
                    onClick={() => {
                      setMenu(false);
                      open(item);
                    }}
                  >
                    <FolderOpen size={16} />
                    {item.name}
                  </button>
                ))}
                <button
                  onClick={() => {
                    setMenu(false);
                    activeProjectRef.current = null;
                    localStorage.removeItem("datablocks-training-active");
                    setProject(null);
                    navigate("pipeline");
                  }}
                >
                  <Layers3 size={16} />
                  示例管线
                </button>
                {import.meta.env.MODE !== "training" && (
                  <button
                    data-testid="open-canvas"
                    onClick={() =>
                      window.open(import.meta.env.BASE_URL, "_blank", "noopener,noreferrer")
                    }
                  >
                    <Network size={16} /> 打开通用画布
                  </button>
                )}
                <small>
                  <LockKeyhole size={13} />
                  仅保存在当前浏览器
                </small>
              </div>
            </>
          )}
        </div>
      </header>
      {(creating || transfer) && (
        <ProjectDialog
          file={transfer}
          create={create}
          busy={Boolean(job)}
          accept={importNewProject}
          onClose={() => {
            setCreating(false);
            setTransfer(null);
          }}
        />
      )}
      <main className={stage === "pipeline" ? "studio-editor" : "tw-main"}>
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
        {stage === "pipeline" && (
          <Pipeline
            key={project?.id ?? "sample"}
            project={project}
            call={call}
            navigate={navigate}
            gateway={gateway}
            busy={Boolean(job)}
            createForm={
              !creating && !transfer ? (
                <CreateForm onCreate={create} disabled={Boolean(job)} />
              ) : null
            }
            onRun={runPipeline}
            onImport={project ? importFile : importNewProject}
          />
        )}
        {stage === "dashboard" && (
          <Dashboard
            project={project}
            projects={projects}
            navigate={navigate}
            call={call}
            refresh={refresh}
          />
        )}
        {project && stage !== "pipeline" && stage !== "dashboard" && (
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
                onPipeline={() => navigate("pipeline")}
                onReview={() => navigate("review")}
                importVersion={importVersion}
              />
            )}
            {stage === "review" && (
              <Review key={project.id} project={project} call={call} refresh={refresh} />
            )}
            {stage === "quality" && (
              <Quality
                defaults={project.pipelineRun?.quality}
                key={project.id}
                project={project}
                call={call}
                refresh={refresh}
              />
            )}
            {stage === "export" && (
              <ExportPanel
                defaults={project.pipelineRun?.split}
                onQuality={() => navigate("quality")}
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
        {project && !preference && (
          <div hidden={stage !== "ai"}>
            <AiPanel
              defaults={project.pipelineRun?.ai}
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
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Workspace />);
