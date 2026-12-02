import { useEffect, useRef, useState } from "react";
import { buildManifest, chooseExportFile, downloadBlob, exportName, writeSplit } from "./export.js";

const SPLITS = [
  { key: "train", label: "训练集" },
  { key: "validation", label: "验证集" },
];

function integer(value, fallback, minimum, maximum) {
  const parsed = value.trim() ? Number(value) : fallback;
  return Number.isFinite(parsed)
    ? Math.min(maximum, Math.max(minimum, Math.trunc(parsed)))
    : fallback;
}

function matchesSplit(info, settings) {
  return (
    String(info?.split.seed) === String(settings.seed) &&
    info?.split.validationPercent === settings.validationPercent
  );
}

export default function ExportPanel({ project, call, refresh }) {
  const [seed, setSeed] = useState("42");
  const [percent, setPercent] = useState("10");
  const [sharded, setSharded] = useState(false);
  const [batch, setBatch] = useState(null);
  const [operation, setOperation] = useState(null);
  const [notice, setNotice] = useState("");
  const activeRef = useRef(null);
  const projectId = project.id;
  const settings = {
    seed: integer(seed, 42, 0, Number.MAX_SAFE_INTEGER),
    validationPercent: integer(percent, 10, 0, 99),
  };
  const ready = !project.dirty && project.recipeVersion > 0 && project.counts.approved > 0;
  const directAvailable = typeof window.showSaveFilePicker === "function";
  const visible =
    batch?.info.project.id === projectId &&
    batch.info.project.snapshot === project.snapshot &&
    matchesSplit(batch.info, settings)
      ? batch
      : null;
  const manifestReady =
    visible &&
    SPLITS.every(({ key }) => visible.info.split[key] === 0 || visible.results[key]?.next === null);

  useEffect(() => () => activeRef.current?.abort(), [projectId]);

  async function downloadSplit(split, label, direct = false) {
    if (activeRef.current) return;
    const controller = new AbortController();
    activeRef.current = controller;
    setOperation({ label, rows: 0, total: null });
    setNotice("");

    try {
      const name = exportName(project, split, "jsonl", settings);
      const handle = direct ? await chooseExportFile(name) : null;
      controller.signal.throwIfAborted();
      const info = visible?.info.snapshot
        ? visible.info
        : await call("exportInfo", { projectId, ...settings });
      controller.signal.throwIfAborted();
      if (info.project.snapshot !== project.snapshot) {
        throw Object.assign(new Error("项目已更新，请重新生成导出。"), { code: "stale_export" });
      }
      const previousBatch =
        visible?.info.project.snapshot === info.project.snapshot ? visible : null;
      const useShard = sharded && !direct;
      const saved = previousBatch?.results[split];
      const resume = useShard && saved?.next != null;
      const previousFiles = resume ? saved.files : [];
      const part = String(previousFiles.length + 1).padStart(3, "0");
      const file = useShard
        ? exportName(info.project, `${split}-part-${part}`, "jsonl", settings)
        : name;
      const { file: receipt, next } = await writeSplit({
        call,
        info,
        split,
        name: file,
        handle,
        shard: useShard,
        after: resume ? saved.next : 0,
        previousRows: previousFiles.reduce((count, item) => count + item.rows, 0),
        signal: controller.signal,
        onProgress: (rows) => setOperation({ label, rows, total: info.split[split] }),
      });
      setBatch({
        info,
        results: {
          ...previousBatch?.results,
          [split]: { files: [...previousFiles, receipt], next },
        },
      });
    } catch (error) {
      if (error.name === "AbortError") setNotice("已取消导出。");
      else {
        setNotice(error.message);
        if (error.code === "stale_export" || error.code === "stale_recipe") {
          setBatch((previous) =>
            previous ? { ...previous, info: { ...previous.info, snapshot: null } } : null,
          );
          Promise.resolve(refresh?.()).catch(() => {});
        }
      }
    } finally {
      activeRef.current = null;
      setOperation(null);
    }
  }

  function downloadManifest() {
    if (!manifestReady) return;
    const files = SPLITS.flatMap(({ key }) => visible.results[key]?.files ?? []);
    const manifest = buildManifest(visible.info, files);
    const name = exportName(visible.info.project, "manifest", "json", settings);
    downloadBlob([`${JSON.stringify(manifest, null, 2)}\n`], "application/json", name);
  }

  return (
    <section className="tw-panel tw-stack" aria-labelledby="training-delivery-title">
      <h2 id="training-delivery-title">训练数据交付</h2>
      <p className="tw-muted">
        仅导出当前清洗版本中已审核通过的记录。
        {project.template === "sft"
          ? "同一来源组或共享训练提示的会话归入同一数据集。"
          : "同一来源组或有相同输入的记录归入同一数据集。"}
      </p>
      {project.template === "preference" && (
        <p className="tw-muted">按 TRL 对话偏好格式导出，每行保存提示、偏好答案和对照答案。</p>
      )}
      <p>
        {ready
          ? `${project.counts.approved.toLocaleString("zh-CN")} 条记录可交付 · 清洗版本 ${project.recipeVersion}`
          : "请运行当前清洗配方并审核通过至少一条记录。"}
      </p>
      <div className="tw-grid">
        <label className="tw-field">
          切分种子
          <input
            type="number"
            min="0"
            step="1"
            value={seed}
            disabled={Boolean(operation)}
            data-testid="training-export-seed"
            onChange={(event) => setSeed(event.target.value)}
            onBlur={() => setSeed(String(settings.seed))}
          />
        </label>
        <label className="tw-field">
          验证集比例（%）
          <input
            type="number"
            min="0"
            max="99"
            step="1"
            value={percent}
            disabled={Boolean(operation)}
            data-testid="training-validation-percent"
            onChange={(event) => setPercent(event.target.value)}
            onBlur={() => setPercent(String(settings.validationPercent))}
          />
        </label>
      </div>
      <label>
        <input
          type="checkbox"
          checked={sharded}
          disabled={Boolean(operation)}
          onChange={(event) => setSharded(event.target.checked)}
        />{" "}
        分片下载，每个文件最多 16 MiB
      </label>
      {SPLITS.map(({ key, label }) => {
        const saved = visible?.results[key];
        const continuing = sharded && saved?.next != null;
        return (
          <div className="tw-toolbar" key={key}>
            <button
              type="button"
              className="tw-button tw-primary"
              disabled={!ready || Boolean(operation)}
              data-testid={`training-download-${key}`}
              onClick={() => downloadSplit(key, label)}
            >
              {continuing ? `下载${label}下一分片` : `下载${label} JSONL`}
            </button>
            {directAvailable && (
              <button
                type="button"
                className="tw-button"
                disabled={!ready || Boolean(operation)}
                onClick={() => downloadSplit(key, label, true)}
              >
                写入磁盘 · {label}
              </button>
            )}
            {visible && (
              <span className="tw-muted">
                {visible.info.split[key].toLocaleString("zh-CN")} 条
                {saved && ` · 已生成 ${saved.files.length} 个文件`}
              </span>
            )}
          </div>
        );
      })}
      {visible && settings.validationPercent > 0 && visible.info.split.validation === 0 && (
        <p className="tw-muted">
          {visible.info.split.groups === 1
            ? "当前记录都在同一个分组，本次全部进入训练集。"
            : "当前切分种子下，各分组都进入训练集，本次验证集为空。"}
        </p>
      )}
      {operation && (
        <div className="tw-toolbar">
          <span role="status">
            {operation.total === null
              ? `正在准备${operation.label}…`
              : `${operation.label}已写入 ${operation.rows.toLocaleString("zh-CN")} / ${operation.total.toLocaleString("zh-CN")} 条`}
          </span>
          <button type="button" className="tw-button" onClick={() => activeRef.current?.abort()}>
            取消导出
          </button>
        </div>
      )}
      {notice && (
        <p className="tw-alert" role="status">
          {notice}
        </p>
      )}
      <div className="tw-toolbar">
        <button
          type="button"
          className="tw-button"
          disabled={!manifestReady || Boolean(operation)}
          data-testid="training-download-manifest"
          onClick={downloadManifest}
        >
          下载交付清单 JSON
        </button>
        <span className="tw-muted">
          为每个非空数据集生成全部文件后，清单会记录 SHA-256 和质检统计。
        </span>
      </div>
    </section>
  );
}
