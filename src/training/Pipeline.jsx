import { useEffect, useState, useMemo, useRef, useLayoutEffect } from "react";
import { Handle, MarkerType, Position, useUpdateNodeInternals } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  Undo2,
  Redo2,
  LayoutGrid,
  BookOpen,
  Play,
  Save,
  Download,
  Upload,
  Plus,
  Minus,
  Maximize,
  Sparkles,
  CheckCircle2,
  ChevronRight,
  X,
  SearchCheck,
  Pencil,
  Unplug,
  PanelLeft,
  PanelRight,
  CircleDot,
} from "lucide-react";
import Canvas from "../components/Canvas";
import {
  definitions,
  makeNode,
  makeEdge,
  connectError,
  compile,
  decodeGraph,
  encodeGraph,
  starter,
  fromPlan,
  autoLayout,
  insertStep,
  removeStep,
  newId,
  templateNames,
  draftKey,
} from "./pipeline";
import { saveDraft, readDraft, saveRevision, readLibrary } from "./pipelineStorage";
import { Inspector, Library, KindIcon } from "./PipelineInspector";
import PipelinePreview from "./PipelinePreview";
import PlanAssistant from "./PlanAssistant";
import { downloadBlob } from "./export";

function TrainingStep({ id, data, selected }) {
  const { kind, detail, inlet, outlet, done } = data;
  const update = useUpdateNodeInternals();
  useLayoutEffect(() => {
    update(id);
  }, [id, inlet, outlet, update]);
  return (
    <div
      className={"pipe-step" + (selected ? " is-selected" : "")}
      style={STEP_SIZE}
      data-testid={"pipe-node-" + kind}
    >
      {kind !== "source" && (
        <Handle type="target" position={inlet} data-testid={"pipe-in-" + kind} />
      )}
      <KindIcon kind={kind} size={20} />
      <div className="pipe-step-copy">
        <strong>{definitions[kind].label}</strong>
        <span>{detail}</span>
      </div>
      {done && <CheckCircle2 className="pipe-done" size={15} />}
      {kind !== "export" && kind !== "profile" && (
        <Handle type="source" position={outlet} data-testid={"pipe-out-" + kind} />
      )}
    </div>
  );
}
const nodeTypes = { trainingStep: TrainingStep };
// Controlled nodes are recreated when zoom, selection or job state changes.
// Keep the fixed card dimensions so React Flow can retain measured handles
// across those renders even when ResizeObserver does not emit a second event.
const STEP_SIZE = { width: 198, height: 78 };
const fitOptions = { padding: 0.14, minZoom: 0.25, maxZoom: 1.22 };
function summary({ kind, config }, project, current) {
  const count = (key) => (project?.counts[key] ?? 0).toLocaleString();
  const n = Object.values(config).filter(Boolean).length;
  switch (kind) {
    case "source":
      return project
        ? project.rawCount.toLocaleString() + " 条 · " + project.imports.length + " 个文件"
        : "示例 CSV · 10 条";
    case "mapping":
      return project?.template === "classification"
        ? "文本、标签"
        : project?.template === "preference"
          ? "提示词、偏好对"
          : "输入、答案、来源组";
    case "clean":
      return n ? n + " 项规范化规则" : "未启用规则";
    case "mask":
      return n ? n + " 类敏感信息" : "未启用规则";
    case "filter":
      return config.text || "设置筛选条件";
    case "replace":
      return config.find ? config.find + " → " + (config.replace || "删除") : "设置查找内容";
    case "length":
      return config.minLength + " – " + (config.maxLength || "不限") + " 字";
    case "dedupe":
      return current
        ? count("duplicate") + " 重复 · " + count("conflict") + " 冲突"
        : "精确匹配 · 保留首条";
    case "ai":
      return "百炼 · 每批 " + config.limit + " 条";
    case "review":
      return current
        ? count("approved") + " 已通过 · " + count("pending") + " 待审"
        : "逐条确认与修订";
    case "quality":
      return (config.stratify === "label" ? "按标签" : "按来源") + " · " + config.limit + " 条";
    case "export":
      return "JSONL · 验证集 " + config.validationPercent + "%";
    case "profile":
      return "长度、缺项、脱敏";
  }
}
function side(node, other, fallback) {
  if (!other) return fallback;
  const dx = other.position.x - node.position.x;
  const dy = other.position.y - node.position.y;
  return Math.abs(dx) < Math.abs(dy)
    ? dy > 0
      ? Position.Bottom
      : Position.Top
    : dx > 0
      ? Position.Right
      : Position.Left;
}
function FlowBoard({
  graph,
  project,
  current,
  selected,
  edgeId,
  select,
  chooseEdge,
  update,
  report,
  add,
  fit,
  focus,
  busy,
}) {
  const [instance, setInstance] = useState(null);
  const [zoom, setZoom] = useState(1);
  const [drag, setDrag] = useState(null);
  const wrapperRef = useRef(null);
  const find = (id) => graph.nodes.find((n) => n.id === id);
  const nodes = graph.nodes.map((node) => {
    const before = find(graph.edges.find((e) => e.target === node.id)?.source);
    const after = find(
      graph.edges.find((e) => e.source === node.id && find(e.target)?.data.kind !== "profile")
        ?.target,
    );
    const { kind } = node.data;
    const inlet = side(node, before, Position.Left);
    const outlet = side(node, after, inlet === Position.Left ? Position.Right : Position.Left);
    return {
      ...node,
      measured: STEP_SIZE,
      position: drag?.id === node.id ? drag.position : node.position,
      selected: selected === node.id,
      ariaLabel: definitions[kind].label,
      data: {
        ...node.data,
        detail: summary(node.data, project, current),
        inlet,
        outlet:
          outlet === inlet ? (inlet === Position.Right ? Position.Left : Position.Right) : outlet,
        done: current && definitions[kind].rank <= 4,
      },
    };
  });
  const edges = graph.edges.map((e) => {
    const color = e.id === edgeId ? "#3653e6" : current ? "#559ca0" : "#8b9db6";
    return {
      ...e,
      type: "smoothstep",
      selected: edgeId === e.id,
      style: { stroke: color, strokeWidth: e.id === edgeId ? 2.8 : 1.75 },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
      interactionWidth: 22,
      domAttributes: {
        "data-testid": "pipe-link-" + find(e.source)?.data.kind + "-" + find(e.target)?.data.kind,
      },
    };
  });
  useEffect(() => {
    if (!instance) return;
    const resize = new ResizeObserver(() => instance.fitView(fitOptions));
    resize.observe(wrapperRef.current);
    return () => resize.disconnect();
  }, [instance]);
  useEffect(() => {
    if (!instance) return;
    const timer = setTimeout(() => instance.fitView({ ...fitOptions, duration: 150 }), 70);
    return () => clearTimeout(timer);
  }, [instance, fit]);
  useEffect(() => {
    if (!instance || !focus) return;
    instance.fitView({ nodes: [{ id: focus.id }], maxZoom: 1.15, duration: 200 });
  }, [focus, instance]);
  return (
    <div
      ref={wrapperRef}
      className="pipe-board"
      data-testid="pipeline-canvas"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("application/x-training-step")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={(e) => {
        const kind = e.dataTransfer.getData("application/x-training-step");
        if (!Object.hasOwn(definitions, kind) || !instance || busy) return;
        e.preventDefault();
        const edge = e.target.closest(".react-flow__edge")?.getAttribute("data-id");
        const pos = instance.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        add(
          kind,
          edge ? null : { x: pos.x - STEP_SIZE.width / 2, y: pos.y - STEP_SIZE.height / 2 },
          edge,
        );
      }}
    >
      <Canvas
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        background={{ gap: 19, size: 1.18, color: "#ced8e7" }}
        fitView
        fitViewOptions={fitOptions}
        minZoom={0.2}
        maxZoom={2}
        onInit={setInstance}
        deleteKeyCode={null}
        multiSelectionKeyCode={null}
        nodesDraggable={!busy}
        nodesConnectable={!busy}
        onNodeClick={(_, n) => select(n.id)}
        onPaneClick={() => select(null)}
        onEdgeClick={(_, e) => chooseEdge(e.id)}
        onMoveEnd={(_, v) => setZoom(v.zoom)}
        onNodeDrag={(_, n) => setDrag({ id: n.id, position: n.position })}
        onNodeDragStop={(_, node) => {
          setDrag(null);
          select(node.id);
          update({
            ...graph,
            nodes: graph.nodes.map((n) =>
              n.id === node.id ? { ...n, position: node.position } : n,
            ),
          });
        }}
        onConnect={({ source, target }) => {
          const edge = makeEdge(source, target);
          const issue = connectError(graph, edge);
          if (issue) {
            report(issue);
            return;
          }
          update({ ...graph, edges: [...graph.edges, edge] });
          select(target);
        }}
      />
      <div className="pipe-zoom">
        <button aria-label="缩小" onClick={() => instance?.zoomOut()}>
          <Minus size={15} />
        </button>
        <span>{Math.round(zoom * 100)}%</span>
        <button aria-label="放大" onClick={() => instance?.zoomIn()}>
          <Plus size={15} />
        </button>
        <button aria-label="适应画布" onClick={() => instance?.fitView(fitOptions)}>
          <Maximize size={15} />
        </button>
      </div>
    </div>
  );
}
function Templates({ graph, onLoad, onClose }) {
  const ref = useRef(null);
  const [error, setError] = useState("");
  const [docs] = useState(() => {
    try {
      return readLibrary();
    } catch {
      return null;
    }
  });
  useEffect(() => {
    ref.current.showModal();
  }, []);
  function load(doc) {
    try {
      const value = decodeGraph(doc);
      if (value.template !== graph.template)
        throw new Error("请切换到相同数据类型的项目后再载入。");
      onLoad(value);
    } catch (e) {
      setError(e.message);
    }
  }
  async function upload(file) {
    if (!file) return;
    if (file.size > 1024 * 1024) {
      setError("模板文件不能超过 1 MiB。");
      return;
    }
    try {
      load(JSON.parse(await file.text()));
    } catch {
      setError("请检查模板 JSON 格式。");
    }
  }
  return (
    <dialog className="pipe-dialog" ref={ref} onCancel={onClose}>
      <div className="pipe-section-title">
        <h2>管线模板库</h2>
        <button aria-label="关闭模板库" onClick={onClose}>
          <X size={19} />
        </button>
      </div>
      <div className="pipe-template-actions">
        <button
          className="tw-button"
          onClick={() =>
            downloadBlob(
              [JSON.stringify(encodeGraph(graph), null, 2)],
              "application/json",
              "training-pipeline-v" + graph.version + ".json",
            )
          }
          data-testid="pipe-download"
        >
          <Download size={15} />
          导出当前模板
        </button>
        <label className="tw-button tw-file-button">
          <Upload size={15} />
          导入模板
          <input
            type="file"
            accept=".json"
            data-testid="pipe-upload"
            onChange={(e) => {
              upload(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </label>
      </div>
      <p className="pipe-help">
        模板包含节点、连线与参数。分享前请检查替换词、过滤词与列名。每条管线保留最近 20
        版。载入后可撤销。
      </p>
      {error && (
        <p className="tw-alert tw-error" role="alert">
          {error}
        </p>
      )}
      {docs === null && <p role="alert">模板库读取失败。</p>}
      {docs?.length === 0 && <p>点击「保存版本」后在这里复用管线。</p>}
      {docs?.map((doc) => (
        <button
          data-testid="pipe-load"
          className="pipe-version"
          key={doc.flow.id + ":" + doc.revision}
          onClick={() => load(doc)}
        >
          <div>
            <b>
              {doc.flow.title} · v{doc.revision}
            </b>
            <small>
              {templateNames[doc.template]} · {new Date(doc.flow.updatedAt).toLocaleString("zh-CN")}
            </small>
          </div>
          <ChevronRight size={16} />
        </button>
      ))}
    </dialog>
  );
}
function evaluate(graph, project) {
  try {
    return { plan: compile(graph, project) };
  } catch (e) {
    return { error: e.message };
  }
}
export default function Pipeline({
  project,
  call,
  navigate,
  createForm,
  onRun,
  onImport,
  busy,
  gateway,
}) {
  const [initial] = useState(() => readDraft(project));
  const [graph, setGraph] = useState(initial.graph);
  const storedRef = useRef(initial.stored);
  const recoveryRef = useRef(initial.error);
  const [past, setPast] = useState([]);
  const [future, setFuture] = useState([]);
  const [selected, setSelected] = useState(
    () => initial.graph.nodes.find((n) => n.data.kind === "source")?.id,
  );
  const [edgeId, setEdgeId] = useState(null);
  const [fit, setFit] = useState(0);
  const [focus, setFocus] = useState(null);
  const [failure, setFailure] = useState(initial.error ?? "");
  const [note, setNote] = useState("");
  const [modal, setModal] = useState("");
  const [collapsed, setCollapsed] = useState(false);
  const [side, setSide] = useState("");
  const [editing, setEditing] = useState(false);
  const selectedNode = graph.nodes.find((n) => n.id === selected);
  const selectedEdge = graph.edges.find((e) => e.id === edgeId);
  const { plan, error } = useMemo(() => evaluate(graph, project), [graph, project]);
  const current = Boolean(
    project?.pipelineRun &&
    plan &&
    !project.dirty &&
    project.pipelineRun.fingerprint === plan.pipelineRun.fingerprint,
  );
  const layout = () => setFit((s) => s + 1);
  function select(id) {
    setSelected(id);
    setEdgeId(null);
    setSide("");
  }
  function chooseEdge(id) {
    setSelected(null);
    setEdgeId(id);
    if (window.innerWidth <= 860) setSide("right");
  }
  function persist(next) {
    if (recoveryRef.current) {
      setFailure(recoveryRef.current);
      return false;
    }
    setGraph(next);
    setFailure("");
    setNote("");
    try {
      storedRef.current = saveDraft(project, next, storedRef.current);
    } catch (e) {
      setFailure(e.message);
      return false;
    }
    return true;
  }
  function change(next, adjust = false) {
    if (busy) return;
    setPast((old) => [...old.slice(-39), graph]);
    setFuture([]);
    persist(next);
    if (adjust) layout();
  }
  function history(undo) {
    const list = undo ? past : future;
    if (!list.length || busy) return;
    (undo ? setPast : setFuture)(list.slice(0, -1));
    (undo ? setFuture : setPast)((prev) => [...prev, graph]);
    persist(list.at(-1));
    select(null);
    layout();
  }
  function add(kind, position, link) {
    if (busy) return;
    try {
      const node = makeNode(kind, position ?? { x: 0, y: 0 });
      if (position && graph.nodes.length >= 80) throw new Error("管线最多支持 80 个节点。");
      const next = position
        ? { ...graph, nodes: [...graph.nodes, node] }
        : insertStep(graph, node, selected, link ?? edgeId);
      change(next, !position);
      select(node.id);
      if (window.innerWidth <= 860) setSide("right");
      if (position) setNote("拖动圆形端口连接上下游，或点击节点库中的算子自动插入。");
    } catch (e) {
      setFailure(e.message);
    }
  }
  function remove() {
    if (selectedEdge) change({ ...graph, edges: graph.edges.filter((e) => e.id !== edgeId) });
    else if (selectedNode && !definitions[selectedNode.data.kind].required)
      change(removeStep(graph, selected), true);
    else return;
    select(null);
  }
  useEffect(() => {
    function keydown(e) {
      if (modal || e.target.closest("input,textarea,select,[contenteditable],dialog")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        history(!e.shiftKey);
      }
      if ((e.key === "Delete" || e.key === "Backspace") && (selectedNode || selectedEdge)) {
        e.preventDefault();
        remove();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });
  function save() {
    try {
      if (recoveryRef.current || error) throw new Error(recoveryRef.current || error);
      if (storedRef.current !== localStorage.getItem(draftKey(project)))
        throw new Error("管线草稿已更新，请先刷新或导出本页模板。");
      const next = saveRevision(graph);
      if (!persist(next)) return null;
      setNote("已保存到模板库 · v" + next.version);
      return next;
    } catch (e) {
      setFailure(e.message);
      return null;
    }
  }
  async function run() {
    if (project && !project.rawCount) {
      setFailure("请在数据源中添加文件。");
      return;
    }
    const saved = save();
    if (!saved) return;
    setNote("");
    await onRun(saved);
  }
  function reset(next) {
    recoveryRef.current = null;
    change(next, true);
    select(next.nodes.find((n) => n.data.kind === "source")?.id);
    setModal("");
  }
  const edgeName = (id) => definitions[graph.nodes.find((n) => n.id === id).data.kind].label;
  const config = (node) => (
    <Inspector
      key={node.id}
      node={node}
      project={project}
      graph={graph}
      call={call}
      current={current}
      gateway={gateway}
      busy={busy}
      createForm={createForm}
      demo={run}
      onImport={project ? onImport : (file) => onImport(file, graph.template, graph)}
      navigate={navigate}
      remove={remove}
      setConfig={(config) =>
        change({
          ...graph,
          nodes: graph.nodes.map((n) =>
            n.id === node.id ? { ...n, data: { ...n.data, config } } : n,
          ),
        })
      }
    />
  );
  const fallback = graph.nodes.find((n) => n.data.kind === "source");
  return (
    <div className={"pipe-editor " + (collapsed ? "pipe-closed " : "") + "pipe-side-" + side}>
      <div className="pipe-bar">
        <div className="pipe-title">
          {editing ? (
            <input
              aria-label="管线名称"
              maxLength={90}
              defaultValue={graph.title}
              ref={(el) => el?.focus()}
              onBlur={(e) => {
                setEditing(false);
                const title = e.target.value.trim();
                if (title && title !== graph.title) change({ ...graph, title });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  e.currentTarget.value = graph.title;
                  e.currentTarget.blur();
                }
              }}
            />
          ) : (
            <button title="重命名管线" onClick={() => setEditing(true)}>
              <span>{graph.title}</span>
              <Pencil size={14} />
            </button>
          )}
          <small>{graph.version ? "v" + graph.version : "草稿"}</small>
        </div>
        <div className="pipe-history">
          <button
            aria-label="撤销"
            title="撤销"
            disabled={busy || !past.length}
            onClick={() => history(true)}
          >
            <Undo2 size={17} />
          </button>
          <button
            aria-label="重做"
            title="重做"
            disabled={busy || !future.length}
            onClick={() => history(false)}
          >
            <Redo2 size={17} />
          </button>
          <button
            aria-label="自动布局"
            title="自动布局"
            onClick={() => change(autoLayout(graph), true)}
          >
            <LayoutGrid size={16} />
          </button>
        </div>
        <div className="pipe-actions">
          <button
            className="pipe-assist"
            data-testid="pipeline-assistant"
            disabled={busy}
            onClick={() => setModal("plan")}
          >
            <Sparkles size={16} />
            智能编排
          </button>
          <button data-testid="pipe-library" disabled={busy} onClick={() => setModal("templates")}>
            <BookOpen size={16} />
            模板库
          </button>
          <button data-testid="pipe-save" disabled={busy} onClick={save}>
            <Save size={16} />
            保存版本
          </button>
          <button className="pipe-run" data-testid="pipe-run" disabled={busy} onClick={run}>
            <Play size={15} fill="currentColor" />
            {busy ? "处理中…" : "运行管线"}
          </button>
        </div>
      </div>
      <div className="pipe-workspace">
        <Library
          graph={graph}
          add={add}
          select={(id) => {
            select(id);
            setFocus({ id });
            if (window.innerWidth <= 860) setSide("right");
          }}
        />
        <div className="pipe-middle">
          <div className="pipe-stage">
            <div className="pipe-breadcrumb">
              <button
                className="pipe-mobile"
                aria-label="节点库"
                onClick={() => setSide(side === "left" ? "" : "left")}
              >
                <PanelLeft size={17} />
              </button>
              <span className={current ? "pipe-ok" : error ? "pipe-warning" : ""}>
                <CircleDot size={13} />
                {error
                  ? "连线或参数待检查"
                  : current
                    ? "已完成预处理"
                    : project
                      ? "待运行"
                      : "示例管线"}
              </span>
              <small>
                {graph.nodes.length} 个节点 · {graph.edges.length} 条连线
              </small>
              <button
                className="pipe-mobile"
                aria-label="节点配置"
                onClick={() => setSide(side === "right" ? "" : "right")}
              >
                <PanelRight size={17} />
              </button>
            </div>
            <FlowBoard
              graph={graph}
              project={project}
              current={current}
              selected={selected}
              edgeId={edgeId}
              select={(id) => {
                select(id);
                if (id && window.innerWidth <= 860) setSide("right");
              }}
              chooseEdge={chooseEdge}
              update={change}
              report={setFailure}
              add={add}
              fit={fit}
              focus={focus}
              busy={busy}
            />
            {(failure || note || error) && (
              <div
                className={"pipe-banner " + (failure || error ? "is-error" : "")}
                role={failure || error ? "alert" : "status"}
              >
                {failure || error || note}
                {(failure || note) && (
                  <button
                    aria-label="关闭消息"
                    onClick={() => {
                      setFailure("");
                      setNote("");
                    }}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            )}
          </div>
          {(selectedNode || fallback) && (
            <PipelinePreview
              graph={graph}
              node={selectedNode || fallback}
              current={current}
              project={project}
              call={call}
              navigate={navigate}
              collapsed={collapsed}
              setCollapsed={setCollapsed}
            />
          )}
        </div>
        <aside className="pipe-inspector">
          <div className="pipe-section-title">
            <h2>{selectedEdge ? "连线" : "节点配置"}</h2>
            <button className="pipe-mobile" aria-label="关闭配置" onClick={() => setSide("")}>
              <X size={17} />
            </button>
            <small>
              {graph.template === "preference"
                ? "DPO"
                : graph.template === "classification"
                  ? "分类"
                  : "SFT"}
            </small>
          </div>
          {selectedEdge ? (
            <div className="pipe-config">
              <strong>
                {edgeName(selectedEdge.source)} → {edgeName(selectedEdge.target)}
              </strong>
              <p className="pipe-help">
                点击节点库中的处理步骤可插入此处。断开后拖动两个节点的端口重新连接。
              </p>
              <button className="tw-button" data-testid="pipe-disconnect" onClick={remove}>
                <Unplug size={16} />
                断开连线
              </button>
            </div>
          ) : selectedNode ? (
            config(selectedNode)
          ) : (
            <div className="pipe-config">
              <p className="pipe-help">
                点击节点查看配置，拖动端口连接上下游。选中连线后可插入新步骤。
              </p>
              <button className="tw-button" onClick={() => reset(starter(project))}>
                <LayoutGrid size={16} />
                从当前配方重建
              </button>
            </div>
          )}
          {current && (
            <div className="pipe-next">
              <strong>
                <SearchCheck size={16} />
                本次处理结果
              </strong>
              <p>
                {project.rawCount.toLocaleString()} 条输入 · {project.counts.approved} 已通过 ·{" "}
                {project.counts.conflict} 冲突
              </p>
              <button
                className="tw-button tw-primary"
                onClick={() => navigate(plan.ai && gateway?.available ? "ai" : "review")}
              >
                {plan.ai && gateway?.available ? "检查 AI 标注范围" : "进入人工审核"}
                <ChevronRight size={15} />
              </button>
            </div>
          )}
        </aside>
      </div>
      {modal === "templates" && (
        <Templates
          graph={graph}
          onLoad={(value) =>
            reset({
              ...value,
              id: value.id === graph.id ? graph.id : newId(),
              version: value.id === graph.id ? value.version : 0,
            })
          }
          onClose={() => setModal("")}
        />
      )}
      {modal === "plan" && (
        <PlanAssistant
          project={project}
          gateway={gateway}
          onClose={() => setModal("")}
          onApply={(proposal) => reset(fromPlan(graph, proposal))}
        />
      )}
    </div>
  );
}
