import { useEffect, useState } from "react";
import Papa from "papaparse";
import { ChevronDown, ChevronUp, ChartColumn, Table2 } from "lucide-react";
import { DEMO_CSV, processRow } from "./domain";
import { compile, definitions } from "./pipeline";

const example = Papa.parse(DEMO_CSV, { header: true, skipEmptyLines: true }).data;
const statuses = {
  pending: "待审核",
  duplicate: "重复",
  conflict: "冲突",
  approved: "已通过",
  invalid: "未通过校验",
  rejected: "已拒绝",
};
const show = (value) => (typeof value === "string" ? value : JSON.stringify(value) || "—");
const columnName = (template) =>
  template === "classification" ? "标签" : template === "preference" ? "首选答案" : "参考答案";
async function readOutput(call, graph, project, node, current) {
  const { mapping, recipe } = compile(graph, project, node.id);
  const { kind } = node.data;
  const prepared = definitions[kind].rank >= 4 && kind !== "profile";
  if (current && prepared) {
    const status = kind === "quality" || kind === "export" ? "approved" : undefined;
    const result = await call("listRows", {
      projectId: project.id,
      view: "processed",
      limit: 15,
      status,
    });
    return { rows: result.rows, actual: true };
  }
  if (!project) {
    return {
      rows: example.map((original, index) => ({
        id: String(index + 1),
        original,
        ...processRow(original, { mapping, recipe, template: "sft" }),
      })),
    };
  }
  return call("previewRecipe", { projectId: project.id, mapping, recipe, limit: 15 });
}
export default function PipelinePreview({
  graph,
  project,
  node,
  current,
  call,
  navigate,
  collapsed,
  setCollapsed,
}) {
  const [result, setResult] = useState({});
  const state =
    result.graph === graph &&
    result.project === project &&
    result.node === node &&
    result.current === current
      ? result.value
      : {};
  const [mode, setMode] = useState("rows");
  const snapshot = project?.snapshot;
  const kind = node.data.kind;
  useEffect(() => {
    if (collapsed) return;
    let active = true;
    const timer = setTimeout(() => {
      readOutput(call, graph, project, node, current)
        .then((r) => {
          if (active) setResult({ graph, project, node, current, value: r });
        })
        .catch((error) => {
          if (active) setResult({ graph, project, node, current, value: { error: error.message } });
        });
    }, 130);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [call, collapsed, current, graph, project, node, snapshot]);
  const rows = state.rows ?? [];
  const fields =
    kind === "source"
      ? Object.keys(rows[0]?.original ?? {})
          .filter((key) =>
            rows.some((row) => row.original?.[key] !== "" && row.original?.[key] != null),
          )
          .slice(0, 6)
      : [];
  const title =
    kind === "export" && state.actual
      ? "已审候选 · 切分前"
      : state.actual
        ? "运行结果"
        : !project
          ? "示例数据"
          : "试算预览";
  return (
    <section className="pipe-preview" data-testid="pipe-preview">
      <div className="pipe-preview-header">
        <button
          className={mode === "rows" ? "active" : ""}
          onClick={() => {
            setMode("rows");
            setCollapsed(false);
          }}
        >
          <Table2 size={15} />
          数据预览
        </button>
        <button
          className={mode === "stats" ? "active" : ""}
          onClick={() => {
            setMode("stats");
            setCollapsed(false);
          }}
        >
          <ChartColumn size={15} />
          运行概览
        </button>
        <span>
          {mode === "rows"
            ? definitions[kind].label + " · " + title + " " + rows.length + " 条"
            : project?.name}
        </span>
        <button
          aria-label={collapsed ? "展开预览" : "收起预览"}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
        </button>
      </div>
      {!collapsed && (
        <div className="pipe-data">
          {mode === "stats" ? (
            project?.lastRun ? (
              <div className="pipe-runstats">
                {Object.entries({
                  上次处理: project.lastRun.processed + " 条",
                  清洗: project.lastRun.cleanMs + " ms",
                  去重: project.lastRun.deduplicateMs + " ms",
                  保留审核: project.lastRun.preserved + " 条",
                  需复核: project.lastRun.needsReview + " 条",
                  隔离来源记录: project.lastRun.quarantined + " 条",
                }).map(([label, v]) => (
                  <div key={label}>
                    <span>{label}</span>
                    <strong>{v}</strong>
                  </div>
                ))}
                <button className="tw-button" onClick={() => navigate("dashboard")}>
                  质量看板
                </button>
              </div>
            ) : (
              <p>运行管线后查看处理数量、耗时和复核情况。</p>
            )
          ) : !state.rows && !state.error ? (
            <p>正在读取节点预览…</p>
          ) : state.error ? (
            <p>{state.error}</p>
          ) : !rows.length ? (
            <p>{project?.rawCount ? "此节点暂无符合条件的记录。" : "在数据源中添加文件后预览。"}</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  {fields.length ? (
                    fields.map((key) => <th key={key}>{key}</th>)
                  ) : (
                    <>
                      <th>输入文本</th>
                      <th>{columnName(graph.template)}</th>
                      {graph.template === "preference" && <th>对照答案</th>}
                      <th>状态</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>{row.id}</td>
                    {fields.length ? (
                      fields.map((key) => (
                        <td key={key} title={show(row.original[key])}>
                          {show(row.original[key]) || "—"}
                        </td>
                      ))
                    ) : (
                      <>
                        <td title={row.input}>{row.input || "—"}</td>
                        <td title={row.target}>{row.target || "—"}</td>
                        {graph.template === "preference" && <td>{row.rejectedText}</td>}
                        <td title={row.issues?.join(" ")}>
                          {statuses[row.status] ?? (row.issues?.length ? "需检查" : "试算通过")}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
