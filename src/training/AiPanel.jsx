import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Gauge, Radio, ShieldCheck, Sparkles } from "lucide-react";
import { API, postGateway } from "./gateway";

const MAX_JOB_ROWS = 200;
const DEFAULT_JOB_ROWS = 20;
const encoder = new TextEncoder();
const DEFAULT_STATUS = { available: false, model: "qwen-plus", models: ["qwen-plus"] };
const JOB_STATUS = {
  running: "运行中",
  complete: "已完成",
  paused: "已暂停",
  interrupted: "已中断",
  failed: "失败待处理",
};
const RETRYABLE = new Set(["gateway_busy", "provider_rate_limit", "provider_unavailable"]);
const UNSUBMITTED = new Set([
  "access_denied",
  "gateway_budget",
  "gateway_busy",
  "gateway_rate_limit",
  "not_configured",
  "origin_denied",
]);
let gatewayTokenInPage = "";

const asLabels = (text) => [
  ...new Set(
    text
      .split(/[,，\r\n]+/u)
      .map((label) => label.trim())
      .filter(Boolean),
  ),
];
const asCount = (value) =>
  Math.min(MAX_JOB_ROWS, Math.max(1, Number.parseInt(value, 10) || DEFAULT_JOB_ROWS));
const asOrdinal = (value) =>
  Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(Number(value) || 0)));
const count = (value) => value.toLocaleString("zh-CN");
const currency = new Intl.NumberFormat("zh-CN", {
  style: "currency",
  currency: "CNY",
  maximumFractionDigits: 4,
});
const canPrice = (...rates) =>
  rates.every((rate) => rate !== "" && Number.isFinite(Number(rate)) && Number(rate) >= 0);
const costFor = (input, output, inputRate, outputRate) =>
  (input * Number(inputRate) + output * Number(outputRate)) / 1_000_000;

function waitForRetry(signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    function finish() {
      clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const timeout = setTimeout(finish, 1_500);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function annotate(payload, token, run) {
  try {
    return await postGateway("annotate", payload, token, run.controller.signal);
  } catch (error) {
    if (run.pause || run.controller.signal.aborted || !RETRYABLE.has(error.code)) throw error;
    await waitForRetry(run.controller.signal);
    if (run.pause || run.controller.signal.aborted) throw error;
    return postGateway("annotate", payload, token, run.controller.signal);
  }
}

function projectText(row, format, includeContext, includeTarget) {
  if (format !== "sft") return row.text;
  let messages;
  try {
    messages = JSON.parse(row.text);
  } catch {
    messages = null;
  }
  const input = Array.isArray(messages)
    ? messages.findLast((message) => message?.role === "user")?.content || ""
    : row.text;
  if (!includeContext && !includeTarget) return input;
  return JSON.stringify({
    ...(includeContext && Array.isArray(messages) ? { messages } : { user: input }),
    ...(includeTarget && row.targetText ? { existingAssistant: row.targetText } : {}),
  });
}

function makePlan(selection, status, model, includeContext, includeTarget) {
  const plan = { batches: [], selected: 0, skipped: 0, inputTokens: 0, outputTokens: 0 };
  if (!selection || !status) return plan;

  const format = selection.template;
  const maxRows = status.maxRowsByFormat?.[format] ?? (format === "sft" ? 5 : status.maxRows || 20);
  const maxChars = status.maxTextLength ?? 2_400;
  const maxBytes = status.maxPayloadBytes ?? 49_152;
  const shared = {
    model,
    format,
    rubric: selection.rubric,
    ...(format === "classification" ? { labels: selection.allowedLabels } : {}),
  };
  const build = (entries) => ({ ...shared, rows: entries.map(({ wire }) => wire) });
  const size = (payload) => encoder.encode(JSON.stringify(payload)).byteLength;
  let entries = [];

  function flush() {
    if (!entries.length) return;
    const payload = build(entries);
    plan.batches.push({ payload, entries });
    plan.selected += entries.length;
    plan.inputTokens += size(payload) + 1024;
    plan.outputTokens += format === "sft" ? 780 * entries.length + 120 : 120 * entries.length + 80;
    entries = [];
  }

  for (const row of selection.rows) {
    const text = projectText(row, format, includeContext, includeTarget);
    const entry = { row, wire: { id: String(row.id), text } };
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.length > maxChars ||
      size(build([entry])) > maxBytes
    ) {
      plan.skipped += 1;
      continue;
    }
    if (
      entries.length &&
      (entries.length >= maxRows || size(build([...entries, entry])) > maxBytes)
    )
      flush();
    entries.push(entry);
  }
  flush();
  return plan;
}

function samePlan(expected, current) {
  const rows = (plan) =>
    plan.batches.flatMap(({ entries }) =>
      entries.map(({ row }) => [row.id, row.revision, row.version, row.rubricVersion]),
    );
  return (
    JSON.stringify(expected.batches.map(({ payload }) => payload)) ===
      JSON.stringify(current.batches.map(({ payload }) => payload)) &&
    JSON.stringify(rows(expected)) === JSON.stringify(rows(current))
  );
}

function makeResultMap(data, entries) {
  if (!Array.isArray(data.suggestions) || data.suggestions.length !== entries.length) {
    throw new Error("网关返回的建议数量与提交记录不一致。");
  }
  const matching = new Map(data.suggestions.map((item) => [item?.id, item]));
  if (entries.some(({ wire }) => !matching.has(wire.id)))
    throw new Error("网关返回的建议编号不匹配。");
  return matching;
}

function remaining(job) {
  return Object.entries(job.items || {})
    .filter(([, item]) => item.status === "pending" || item.status === "failed")
    .map(([id]) => id);
}

function BatchPreview({ batches }) {
  const [index, setIndex] = useState(0);
  const shown = Math.min(index, batches.length - 1);
  const { payload } = batches[shown];
  return (
    <details className="tw-details" data-testid="training-ai-batches">
      <summary data-testid="training-ai-batches-toggle">
        查看全部请求内容（{batches.length} 批）
      </summary>
      <div className="tw-stack">
        <label className="tw-field">
          <span>发送批次</span>
          <select value={shown} onChange={(event) => setIndex(Number(event.target.value))}>
            {batches.map(({ payload }, number) => (
              <option key={payload.rows[0].id} value={number}>
                第 {number + 1} 批 · {payload.rows.length} 条
              </option>
            ))}
          </select>
        </label>
        <textarea
          value={JSON.stringify(payload, null, 2)}
          rows={12}
          aria-label="批次完整发送内容"
          readOnly
        />
      </div>
    </details>
  );
}

export default function AiPanel({
  project,
  call,
  refresh,
  onReview,
  gateway,
  active = true,
  defaults,
}) {
  const projectId = project.id;
  const ready = Boolean(project.recipeVersion && !project.dirty);
  const sft = project.template === "sft";
  const [fetchedGateway, setFetchedGateway] = useState(null);
  const [modelChoice, setModelChoice] = useState(null);
  const [token, setToken] = useState(gatewayTokenInPage);
  const [rubricEdit, setRubricEdit] = useState(null);
  const [labelsEdit, setLabelsEdit] = useState(null);
  const defaultLimit = asCount(defaults?.limit);
  const [range, setRange] = useState(null);
  const limitInput = range?.base === defaultLimit ? range.input : String(defaultLimit);
  const setLimitInput = (input) => setRange({ base: defaultLimit, input });
  const [afterInput, setAfterInput] = useState("0");
  const [includeContext, setIncludeContext] = useState(false);
  const [includeTarget, setIncludeTarget] = useState(false);
  const [inputRate, setInputRate] = useState("");
  const [outputRate, setOutputRate] = useState("");
  const [selection, setSelection] = useState(null);
  const [consentedPlan, setConsentedPlan] = useState(null);
  const [probePending, setProbePending] = useState(false);
  const [probeFeedback, setProbeFeedback] = useState(null);
  const [settingsPending, setSettingsPending] = useState(false);
  const [jobState, setJobState] = useState(null);
  const [history, setHistory] = useState([]);
  const [resumeJob, setResumeJob] = useState(null);
  const [error, setError] = useState("");
  const [selectionError, setSelectionError] = useState("");
  const [notice, setNotice] = useState("");
  const runRef = useRef(null);

  const status = gateway === undefined ? fetchedGateway : gateway;
  const models = status?.models?.length ? status.models : [status?.model || DEFAULT_STATUS.model];
  const configuredModel = models.includes(status?.model) ? status.model : models[0];
  const model = models.includes(modelChoice) ? modelChoice : configuredModel;
  const tokenValid = /^[\x21-\x7e]{24,512}$/.test(token.trim());
  const knownLabels = project.allowedLabels || [];
  const rubricText = rubricEdit ?? project.rubric ?? "";
  const labelsText = labelsEdit ?? knownLabels.join("\n");
  const labels = asLabels(labelsText);
  const settingsChanged =
    rubricText.trim() !== (project.rubric || "") ||
    JSON.stringify(labels) !== JSON.stringify(knownLabels);
  const rubricLimit = status?.maxRubricLength ?? 1_800;
  const labelLimit = status?.maxLabels ?? 20;
  const validRubric = Boolean(rubricText.trim() && rubricText.length <= rubricLimit);
  const validLabels =
    sft ||
    (labels.length > 0 &&
      labels.length <= labelLimit &&
      labels.every((label) => label.length <= 60));
  const limit = asCount(limitInput);
  const startAfter = asOrdinal(afterInput);
  const busy = Boolean(jobState?.running);
  const priced = canPrice(inputRate, outputRate);
  const { version, rubricVersion, snapshot } = project;

  useEffect(() => {
    if (!active || gateway !== undefined) return;
    const controller = new AbortController();
    fetch(`${API}/status`, { signal: controller.signal })
      .then(async (response) => (response.ok ? response.json() : DEFAULT_STATUS))
      .then((data) =>
        setFetchedGateway(typeof data?.available === "boolean" ? data : DEFAULT_STATUS),
      )
      .catch(() => {
        if (!controller.signal.aborted) setFetchedGateway(DEFAULT_STATUS);
      });
    return () => controller.abort();
  }, [active, gateway]);

  useEffect(() => {
    return () => {
      if (runRef.current) runRef.current.pause = true;
    };
  }, [projectId]);

  useEffect(() => {
    if (!active) return;
    let current = true;
    call("getAiJobs", { projectId })
      .then((jobs) => {
        if (current) setHistory(jobs);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [active, call, projectId]);

  useEffect(() => {
    if (!active || !ready || busy) return;
    let current = true;
    const rowIds = resumeJob ? remaining(resumeJob) : undefined;
    call("selectAiRows", {
      projectId,
      rowIds,
      limit: rowIds?.length || limit,
      startAfter,
      resumeJobId: resumeJob?.id,
    })
      .then((value) => {
        if (!current) return;
        setSelection({ value, version, rubricVersion, snapshot, limit, startAfter, resumeJob });
        setSelectionError("");
      })
      .catch((failure) => {
        if (!current) return;
        setSelection(null);
        setSelectionError(failure.message);
      });
    return () => {
      current = false;
    };
  }, [
    active,
    busy,
    call,
    limit,
    projectId,
    ready,
    resumeJob,
    rubricVersion,
    snapshot,
    startAfter,
    version,
  ]);

  const currentSelection =
    ready &&
    selection?.version === version &&
    selection.rubricVersion === rubricVersion &&
    selection.snapshot === snapshot &&
    selection.limit === limit &&
    selection.startAfter === startAfter &&
    selection.resumeJob === resumeJob
      ? selection.value
      : null;
  const plan = useMemo(
    () => makePlan(currentSelection, status, model, includeContext, includeTarget),
    [currentSelection, status, model, includeContext, includeTarget],
  );
  const firstSample = plan.batches[0]?.payload.rows[0];
  const confirmed = consentedPlan === plan;
  const canRun = Boolean(
    status?.available &&
    tokenValid &&
    ready &&
    !busy &&
    !probePending &&
    !settingsPending &&
    (!resumeJob || resumeJob.model === model) &&
    !settingsChanged &&
    validRubric &&
    validLabels &&
    plan.selected,
  );

  async function saveSettings() {
    setSettingsPending(true);
    setError("");
    setNotice("");
    try {
      await call("updateProject", {
        projectId,
        rubric: rubricText,
        ...(sft ? {} : { allowedLabels: labels }),
      });
      await refresh(projectId);
      setRubricEdit(null);
      setLabelsEdit(null);
      setConsentedPlan(null);
      setNotice("标注指南已保存。");
    } catch (failure) {
      setError(failure.message);
    } finally {
      setSettingsPending(false);
    }
  }

  async function probe() {
    setProbeFeedback(null);
    setProbePending(true);
    try {
      const result = await postGateway("probe", { model }, token.trim());
      if (!result.ok) throw new Error("百炼网关未确认模型可用。");
      setProbeFeedback({ message: `合成样本调用成功。模型 ${result.model || model} 已连接。` });
    } catch (failure) {
      setProbeFeedback({ error: true, message: failure.message });
    } finally {
      setProbePending(false);
    }
  }

  async function runBatch() {
    if (!canRun || !confirmed || runRef.current) return;
    const run = { controller: new AbortController(), pause: false };
    runRef.current = run;
    setError("");
    setNotice("");
    setConsentedPlan(null);
    const aggregate = { running: true, done: 0, stale: 0, failed: 0, total: plan.selected };
    setJobState({ ...aggregate });
    const entries = plan.batches.flatMap((batch) => batch.entries);
    const rowIds = entries.map(({ row }) => row.rowId);
    let job;
    let outcome = "complete";

    try {
      const resumeJobId = resumeJob?.id;
      const selected = await call("selectAiRows", {
        projectId,
        rowIds,
        limit: rowIds.length,
        resumeJobId,
      });
      const current = makePlan(selected, status, model, includeContext, includeTarget);
      if (!samePlan(plan, current))
        throw new Error("样本、配方或标注指南已变更，请核对发送预览后重新确认。");
      if (run.pause || run.controller.signal.aborted) return;
      job = await call("startAiJob", {
        projectId,
        model,
        rows: entries.map(({ row }) => row),
        resumeJobId,
      });
      if (job.version !== selected.version || job.rubricVersion !== selected.rubricVersion) {
        throw new Error("配方或标注指南已变更，请核对发送预览后重新确认。");
      }

      const persist = async (entry, update) => {
        const { rowId, revision, version, rubricVersion } = entry.row;
        const result = await call("saveAiResult", {
          projectId,
          rowId,
          revision,
          version,
          rubricVersion,
          jobId: job.id,
          model,
          ...update,
        });
        if (result.stale) aggregate.stale += 1;
        else if (update.error) aggregate.failed += 1;
        else aggregate.done += 1;
      };

      for (const batch of plan.batches) {
        if (run.pause || run.controller.signal.aborted) {
          outcome = "paused";
          break;
        }

        let response;
        let results;
        try {
          response = await annotate(batch.payload, token.trim(), run);
          results = makeResultMap(response, batch.entries);
        } catch (failure) {
          if (run.pause || run.controller.signal.aborted) {
            outcome = "paused";
            break;
          }
          if (!UNSUBMITTED.has(failure.code)) {
            for (const entry of batch.entries) await persist(entry, { error: failure.message });
          }
          setError(failure.message);
          outcome = UNSUBMITTED.has(failure.code) ? "paused" : "failed";
          break;
        }

        const responseUsage = response.usage;
        const estimatedCost =
          priced && responseUsage
            ? costFor(responseUsage.inputTokens, responseUsage.outputTokens, inputRate, outputRate)
            : undefined;
        for (const [index, entry] of batch.entries.entries()) {
          const { label, answer, reason, confidence } = results.get(entry.wire.id);
          await persist(entry, {
            suggestion: sft
              ? { answer, reason, format: "sft" }
              : { label, reason, confidence, format: "classification" },
            ...(index === 0 ? { usage: responseUsage || { calls: 1 }, estimatedCost } : {}),
          });
        }
        setJobState({ ...aggregate });
      }
    } catch (failure) {
      outcome = "failed";
      setError(failure.message);
    } finally {
      if (job) {
        try {
          await call("finishAiJob", { projectId, jobId: job.id, status: outcome });
          setHistory(await call("getAiJobs", { projectId }));
        } catch (failure) {
          setError(failure.message);
        }
      }
      await refresh(projectId).catch((failure) => setError(failure.message));
      setResumeJob(null);
      setJobState({ ...aggregate, running: false, outcome });
      runRef.current = null;
    }
  }

  const title = sft ? "SFT 参考回复" : "文本分类建议";
  const sourceLabel = sft ? "最后一条用户消息" : "清洗后的文本";
  const extraFields = sft && (includeContext || includeTarget);

  return (
    <div className="tw-stack">
      <section className="tw-panel tw-stack">
        <div className="tw-panel-title">
          <Radio size={20} aria-hidden="true" />
          <h2>阿里百炼连接</h2>
        </div>
        <div className="tw-grid">
          <label className="tw-field">
            <span>模型</span>
            <select
              data-testid="training-ai-model"
              value={model}
              disabled={!status?.available || busy || probePending || Boolean(resumeJob)}
              onChange={(event) => setModelChoice(event.target.value)}
            >
              {models.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="tw-field">
            <span>网关访问令牌</span>
            <input
              data-testid="training-ai-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={512}
              value={token}
              onChange={(event) => {
                gatewayTokenInPage = event.target.value;
                setToken(event.target.value);
                setConsentedPlan(null);
              }}
              disabled={!status?.available || busy || probePending}
              placeholder="输入独立的网关令牌"
            />
          </label>
        </div>
        <p className="tw-muted">
          令牌只保留在当前页面会话中。百炼 API 密钥与接入地域由服务端配置。
        </p>
        {status && !status.available && (
          <p className="tw-alert" role="status">
            百炼网关尚未配置。项目仍可进行本地清洗和人工标注。
          </p>
        )}
        <div className="tw-toolbar">
          <button
            type="button"
            className="tw-button"
            data-testid="training-ai-probe"
            disabled={!status?.available || !tokenValid || busy || probePending}
            onClick={probe}
          >
            {probePending ? "正在连接…" : "用合成样本测试连接"}
          </button>
        </div>
        {probeFeedback && (
          <p
            className={`tw-alert${probeFeedback.error ? " tw-error" : ""}`}
            role={probeFeedback.error ? "alert" : "status"}
          >
            {probeFeedback.message}
          </p>
        )}
      </section>

      <section className="tw-panel tw-stack">
        <div className="tw-panel-title">
          <Sparkles size={20} aria-hidden="true" />
          <h2>{title}</h2>
        </div>
        <label className="tw-field">
          <span>标注指南 · v{rubricVersion}</span>
          <textarea
            rows={4}
            value={rubricText}
            maxLength={Math.max(rubricText.length, rubricLimit)}
            onChange={(event) => setRubricEdit(event.target.value)}
            disabled={busy || settingsPending}
          />
        </label>
        {!sft && (
          <label className="tw-field">
            <span>允许标签 · 每行一个</span>
            <textarea
              rows={3}
              value={labelsText}
              onChange={(event) => setLabelsEdit(event.target.value)}
              disabled={busy || settingsPending}
            />
          </label>
        )}
        {!validLabels && (
          <p className="tw-muted">AI 分类需要 1–{labelLimit} 个标签，每个标签至多 60 字。</p>
        )}
        {!validRubric && (
          <p className="tw-muted">百炼调用需要 1–{count(rubricLimit)} 字的标注指南。</p>
        )}
        {settingsChanged && (
          <div className="tw-toolbar">
            <button
              type="button"
              className="tw-button"
              disabled={!validLabels || !validRubric || busy || settingsPending}
              onClick={saveSettings}
            >
              保存标注规则
            </button>
          </div>
        )}

        <div className="tw-grid">
          <label className="tw-field">
            <span>最多处理条数</span>
            <input
              type="number"
              min={1}
              max={MAX_JOB_ROWS}
              value={limitInput}
              onChange={(event) => setLimitInput(event.target.value)}
              onBlur={() => setLimitInput(String(limit))}
              disabled={busy || Boolean(resumeJob)}
            />
          </label>
          <label className="tw-field">
            <span>从此记录编号之后开始</span>
            <input
              type="number"
              min={0}
              value={afterInput}
              onChange={(event) => setAfterInput(event.target.value)}
              onBlur={() => setAfterInput(String(startAfter))}
              disabled={busy || Boolean(resumeJob)}
            />
          </label>
        </div>
        {resumeJob && (
          <div className="tw-alert" role="status">
            已选择上次运行剩余的 {remaining(resumeJob).length} 条记录。
            <button
              type="button"
              className="tw-button"
              disabled={busy}
              onClick={() => setResumeJob(null)}
            >
              清除续跑范围
            </button>
          </div>
        )}
        {sft && (
          <div className="tw-stack">
            <label>
              <input
                type="checkbox"
                checked={includeContext}
                disabled={busy}
                onChange={(event) => setIncludeContext(event.target.checked)}
              />{" "}
              包含此前的系统与多轮对话上下文
            </label>
            <label>
              <input
                type="checkbox"
                checked={includeTarget}
                disabled={busy}
                onChange={(event) => setIncludeTarget(event.target.checked)}
              />{" "}
              包含现有参考回复，用于修订
            </label>
          </div>
        )}
        {!ready && (
          <p className="tw-alert" role="status">
            请先在「导入与清洗」运行当前配方，再选择样本。修改分类标签或影响已有审核的规则后需要重新清洗。
          </p>
        )}

        <div className="tw-alert">
          <ShieldCheck size={17} aria-hidden="true" />
          <div>
            <strong>发送到百炼的内容</strong>
            <p>
              {sourceLabel}
              {extraFields && includeContext ? "、系统及历史对话" : ""}
              {extraFields && includeTarget ? "、现有参考回复" : ""}、本地记录编号及标注指南
              {!sft ? "、允许标签" : ""}。
            </p>
            <p>
              {
                "样本文本在发送前始终掩码可识别的邮箱、中国大陆手机号、IPv4 地址、带显式标签的凭据及授权头中的 Bearer 令牌。"
              }
              请人工核对标注指南{!sft ? "和标签" : ""}是否可以发送。
            </p>
            {sft && project.mapping?.context && (
              <p>单轮样本中，合并后的「{project.mapping.context}」上下文会随用户消息发送。</p>
            )}
          </div>
        </div>
        {firstSample && (
          <div className="tw-field">
            <span>第一条发送预览 · 记录 {firstSample.id}</span>
            <textarea readOnly rows={4} value={firstSample.text} aria-label="第一条发送预览" />
            <BatchPreview batches={plan.batches} />
          </div>
        )}
        {ready && !currentSelection && !busy && !selectionError && (
          <p className="tw-muted" role="status">
            正在准备样本预览…
          </p>
        )}
        {currentSelection && !plan.selected && (
          <p className="tw-muted">此范围没有可发送的待处理记录。</p>
        )}
        {plan.skipped > 0 && (
          <p className="tw-muted">
            {plan.skipped} 条超出网关长度或大小限制，或没有可发送文本的记录已跳过。
          </p>
        )}

        <div className="tw-grid">
          <label className="tw-field">
            <span>输入价格（元 / 百万 token，可选）</span>
            <input
              type="number"
              min={0}
              step="any"
              value={inputRate}
              onChange={(event) => {
                setInputRate(event.target.value);
                setConsentedPlan(null);
              }}
              disabled={busy}
            />
          </label>
          <label className="tw-field">
            <span>输出价格（元 / 百万 token，可选）</span>
            <input
              type="number"
              min={0}
              step="any"
              value={outputRate}
              onChange={(event) => {
                setOutputRate(event.target.value);
                setConsentedPlan(null);
              }}
              disabled={busy}
            />
          </label>
        </div>
        <div className="tw-toolbar tw-muted">
          <Gauge size={17} aria-hidden="true" />
          <span>
            {plan.selected} 条 · {plan.batches.length} 次请求 · 估算输入 ≤ {count(plan.inputTokens)}{" "}
            / 输出 ≤ {count(plan.outputTokens)} tokens
            {priced
              ? ` · ${currency.format(costFor(plan.inputTokens, plan.outputTokens, inputRate, outputRate))}`
              : ""}
          </span>
        </div>
        {plan.selected > 0 && (
          <p className="tw-muted">
            估算按发送体积和输出上限计算。单批遇临时限流或不可用时最多重试一次，实际用量以百炼为准。
          </p>
        )}
        <label>
          <input
            data-testid="training-ai-confirm"
            type="checkbox"
            checked={confirmed}
            disabled={!canRun}
            onChange={(event) => setConsentedPlan(event.target.checked ? plan : null)}
          />{" "}
          我已核对发送预览及标注指南{!sft ? "、标签" : ""}，确认这些字段可发往阿里百炼。
        </label>
        <div className="tw-toolbar">
          <button
            type="button"
            className="tw-button tw-primary"
            data-testid="training-ai-run"
            disabled={!canRun || !confirmed}
            onClick={runBatch}
          >
            <Sparkles size={16} aria-hidden="true" /> 运行 AI 标注
          </button>
          {busy && (
            <button
              type="button"
              className="tw-button"
              data-testid="training-ai-cancel"
              onClick={() => runRef.current?.controller.abort()}
            >
              暂停任务
            </button>
          )}
          {jobState?.done > 0 && (
            <button type="button" className="tw-button" onClick={onReview}>
              前往审核 <ArrowRight size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        {(error || selectionError) && (
          <p className="tw-alert tw-error" role="alert">
            {error || selectionError}
          </p>
        )}
        {notice && (
          <p className="tw-alert" role="status">
            {notice}
          </p>
        )}
        {jobState && (
          <p data-testid="training-ai-progress" className="tw-alert" role="status">
            {jobState.running ? "正在运行" : JOB_STATUS[jobState.outcome]} · 已保存 {jobState.done}/
            {jobState.total} 条建议{jobState.failed ? ` · ${jobState.failed} 条失败` : ""}
            {jobState.stale ? ` · ${jobState.stale} 条版本已变化` : ""}
            。建议经人工审核后进入交付集。
          </p>
        )}
      </section>

      {history.length > 0 && (
        <section className="tw-panel tw-stack">
          <div className="tw-panel-title">
            <Gauge size={20} aria-hidden="true" />
            <h2>标注运行记录</h2>
          </div>
          {history.map((job) => {
            const left = remaining(job).length;
            const done = Object.values(job.items || {}).filter(
              ({ status: itemStatus }) => itemStatus === "complete",
            ).length;
            const compatible =
              ready && job.version === project.recipeVersion && job.rubricVersion === rubricVersion;
            return (
              <div key={job.id} className="tw-toolbar">
                <span>
                  {job.model} · {JOB_STATUS[job.status] || job.status} · 保存 {done} 条 · 剩余{" "}
                  {left} 条
                </span>
                {left > 0 &&
                  compatible &&
                  !busy &&
                  job.status !== "running" &&
                  models.includes(job.model) && (
                    <button
                      type="button"
                      className="tw-button"
                      onClick={() => {
                        if (models.includes(job.model)) setModelChoice(job.model);
                        setResumeJob(job);
                        setConsentedPlan(null);
                        setError("");
                      }}
                    >
                      预览剩余记录
                    </button>
                  )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
