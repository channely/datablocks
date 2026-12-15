import { useEffect, useRef, useState } from "react";
import { buildManifest, chooseExportFile, downloadBlob, exportName, writeSplit } from "./export.js";

const SPLITS = [
  { key: "train", label: "训练集" },
  { key: "validation", label: "验证集" },
];
const HOLDOUT_MAX_BYTES = 5 * 1024 * 1024;
const HOLDOUT_ERRORS = new Set([
  "empty_holdout",
  "holdout_too_large",
  "holdout_too_many_rows",
  "invalid_holdout_format",
  "invalid_holdout_row",
  "invalid_holdout_utf8",
  "unsupported_holdout_template",
]);
const invalidHoldouts = new WeakMap();
const formatCount = (count) => count.toLocaleString("zh-CN");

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

export default function ExportPanel({
  project,
  call,
  refresh,
  holdoutFile = null,
  onHoldoutChange,
  defaults,
  onQuality,
}) {
  const pipeline = project.pipelineRun;
  const initial = defaults ?? pipeline?.split;
  const [seed, setSeed] = useState(String(initial?.seed ?? 42));
  const [percent, setPercent] = useState(String(initial?.validationPercent ?? 10));
  const [sharded, setSharded] = useState(false);
  const [batch, setBatch] = useState(null);
  const [operation, setOperation] = useState(null);
  const [notice, setNotice] = useState("");
  const activeRef = useRef(null);
  const projectId = project.id;
  const settings = {
    seed: integer(seed, initial?.seed ?? 42, 0, Number.MAX_SAFE_INTEGER),
    validationPercent: integer(percent, initial?.validationPercent ?? 10, 0, 99),
  };
  const ready = !project.dirty && project.recipeVersion > 0 && project.counts.approved > 0;
  const minimumPass = pipeline?.quality?.minPass ?? 0;
  const pass = project.qaSample?.pass ?? 0;
  const missingPass = Math.max(0, minimumPass - pass);
  const directAvailable = typeof window.showSaveFilePicker === "function";
  const visible =
    batch?.info.project.id === projectId &&
    batch.info.project.snapshot === project.snapshot &&
    batch.holdoutFile === holdoutFile &&
    matchesSplit(batch.info, settings)
      ? batch
      : null;
  const holdoutError =
    holdoutFile &&
    (holdoutFile.size > HOLDOUT_MAX_BYTES
      ? "外部评测集超过 5 MiB 上限。"
      : invalidHoldouts.get(holdoutFile));
  const holdout = visible?.info.holdout;
  const emptyAfterHoldout = Boolean(
    holdout && !visible.info.split.train && !visible.info.split.validation,
  );
  const canDownload = ready && !missingPass && !holdoutError && !emptyAfterHoldout && !operation;
  const manifestReady =
    visible?.info.snapshot &&
    !missingPass &&
    !holdoutError &&
    SPLITS.every(({ key }) => visible.info.split[key] === 0 || visible.results[key]?.next === null);

  useEffect(() => () => activeRef.current?.abort(), [projectId]);

  function changeHoldout(file) {
    if (activeRef.current) return;
    onHoldoutChange(file);
    setBatch(null);
    setNotice("");
  }

  function matchingResults(info) {
    const previous = visible?.info;
    return previous &&
      previous.holdout?.sha256 === info.holdout?.sha256 &&
      previous.holdout?.policy === info.holdout?.policy &&
      previous.split.policy === info.split.policy &&
      SPLITS.every(({ key }) => previous.split[key] === info.split[key])
      ? visible.results
      : {};
  }

  async function prepareExport(signal) {
    signal.throwIfAborted();
    if (visible?.info.snapshot) return visible.info;
    const info = await call("exportInfo", {
      projectId,
      ...settings,
      ...(holdoutFile ? { holdoutFile } : {}),
    });
    signal.throwIfAborted();
    if (info.project.snapshot !== project.snapshot) {
      throw Object.assign(new Error("项目已更新，请重新生成导出。"), { code: "stale_export" });
    }
    if (holdoutFile && !info.holdout) {
      throw Object.assign(new Error("未能确认外部评测集的排除结果。"), {
        code: "invalid_holdout_format",
      });
    }
    setBatch({ info, holdoutFile, results: matchingResults(info) });
    return info;
  }

  async function runOperation(label, action, checking = false) {
    if (activeRef.current) return;
    const controller = new AbortController();
    activeRef.current = controller;
    setOperation({ label, rows: 0, total: null, checking });
    setNotice("");

    try {
      await action(controller.signal);
    } catch (error) {
      if (controller.signal.aborted || error.name === "AbortError")
        setNotice(checking ? "已取消核对。" : "已取消导出。");
      else if (holdoutFile && HOLDOUT_ERRORS.has(error.code)) {
        invalidHoldouts.set(holdoutFile, error.message);
        setBatch(null);
      } else {
        setNotice(error.message);
        if (["stale_export", "stale_recipe", "qa_required"].includes(error.code)) {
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

  function downloadSplit(split, label, direct = false) {
    if (!canDownload || (direct && holdoutFile && !visible?.info.snapshot)) return;
    return runOperation(label, async (signal) => {
      const name = exportName(project, split, "jsonl", settings);
      const handle = direct ? await chooseExportFile(name) : null;
      const info = await prepareExport(signal);
      if (info.holdout && !info.split.train && !info.split.validation) return;
      const previousResults = matchingResults(info);
      const useShard = sharded && !direct;
      const saved = previousResults[split];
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
        signal,
        onProgress: (rows) => setOperation({ label, rows, total: info.split[split] }),
      });
      setBatch({
        info,
        holdoutFile,
        results: {
          ...previousResults,
          [split]: { files: [...previousFiles, receipt], next },
        },
      });
    });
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
          ? `${formatCount(project.counts.approved)} 条记录${holdoutFile || missingPass ? "已审核通过" : "可交付"} · 清洗版本 ${project.recipeVersion}`
          : "请运行当前清洗配方并审核通过至少一条记录。"}
      </p>
      {pipeline && (
        <div className="tw-toolbar" data-testid="training-delivery-pipeline">
          <span className="tw-chip">
            {pipeline.name} · v{pipeline.version}
          </span>
          {minimumPass > 0 && (
            <span className="tw-subtle">
              本批抽检合格 {formatCount(pass)} 条 · 交付至少需要 {formatCount(minimumPass)} 条
            </span>
          )}
        </div>
      )}
      {ready && missingPass > 0 && (
        <div className="tw-alert" role="status" data-testid="training-delivery-blocked">
          <span>
            还需 {formatCount(missingPass)} 条抽检合格记录。
            {project.counts.approved < minimumPass && "请先补充审核通过的记录。"}
          </span>
          {onQuality && (
            <button type="button" className="tw-button" onClick={onQuality}>
              前往抽检
            </button>
          )}
        </div>
      )}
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
      {project.template === "sft" && (
        <section className="tw-stack" aria-labelledby="training-holdout-title">
          <h3 id="training-holdout-title">外部评测集（可选）</h3>
          <p className="tw-muted">
            选择含 prompt 字段的 UTF-8 JSONL，文件不超过 5 MiB，最多 25,000
            条。按用户消息全文比对，重合的已审核记录会从本次导出排除。
            文件保留在当前浏览器页面，刷新后需要重新选择。
          </p>
          <div className="tw-toolbar">
            <label className="tw-field">
              外部评测集文件
              <input
                type="file"
                data-testid="training-holdout-file"
                accept=".jsonl"
                disabled={Boolean(operation)}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) changeHoldout(file);
                  event.target.value = "";
                }}
              />
            </label>
            <button
              type="button"
              className="tw-button"
              data-testid="training-holdout-preview"
              disabled={
                !ready || Boolean(missingPass) || !holdoutFile || Boolean(holdoutError || operation)
              }
              onClick={() => runOperation("外部评测集", prepareExport, true)}
            >
              核对重合
            </button>
            {holdoutFile && (
              <button
                type="button"
                className="tw-button"
                data-testid="training-holdout-clear"
                disabled={Boolean(operation)}
                onClick={() => changeHoldout(null)}
              >
                清除评测集
              </button>
            )}
          </div>
          {holdoutFile && <p className="tw-muted">已选择 {holdoutFile.name}</p>}
          {holdoutError && (
            <p className="tw-alert tw-error" role="alert" data-testid="training-holdout-error">
              {holdoutError} 请替换文件或清除评测集后继续。
            </p>
          )}
          {holdout && (
            <p className="tw-subtle" role="status" data-testid="training-holdout-summary">
              评测参考 {formatCount(holdout.referenceRows)} 条 · 唯一提示{" "}
              {formatCount(holdout.uniquePrompts)} 条 · 排除已审核样本{" "}
              {formatCount(holdout.excludedRows)} 条
            </p>
          )}
          {emptyAfterHoldout && (
            <p className="tw-alert" role="status">
              当前已审核记录均与外部评测集重合，本次没有可导出的数据。
            </p>
          )}
        </section>
      )}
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
              disabled={!canDownload}
              data-testid={`training-download-${key}`}
              onClick={() => downloadSplit(key, label)}
            >
              {continuing ? `下载${label}下一分片` : `下载${label} JSONL`}
            </button>
            {directAvailable && (
              <button
                type="button"
                className="tw-button"
                disabled={!canDownload || Boolean(holdoutFile && !visible?.info.snapshot)}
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
      {visible &&
        visible.info.split.train > 0 &&
        settings.validationPercent > 0 &&
        visible.info.split.validation === 0 && (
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
              ? `${operation.checking ? "正在核对" : "正在准备"}${operation.label}…`
              : `${operation.label}已写入 ${operation.rows.toLocaleString("zh-CN")} / ${operation.total.toLocaleString("zh-CN")} 条`}
          </span>
          <button type="button" className="tw-button" onClick={() => activeRef.current?.abort()}>
            {operation.checking ? "取消核对" : "取消导出"}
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
