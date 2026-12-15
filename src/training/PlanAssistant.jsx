import { useEffect, useRef, useState } from "react";
import { ListChecks, Sparkles, X } from "lucide-react";
import { postGateway } from "./gateway";
import { parsePlan, describePlan } from "./planner";
import { MAX_INSTRUCTION, validatePlan } from "./planSchema";
import "./planner.css";

const examples = [
  ["隐私清洗", "清洗文本，脱敏邮箱、手机号和 IPv4，抽检 20 条，验证集 10%"],
  ["筛选订单", "将“订单详情”替换为“订单信息”，保留包含“订单”的记录，长度 5–500 字"],
  ["质检与交付", "抽检 50 条，留出 15% 作为验证集"],
];

export default function PlanAssistant({ project, gateway, onApply, onClose }) {
  const dialogRef = useRef(null);
  const textRef = useRef(null);
  const requestRef = useRef(null);
  const [instruction, setInstruction] = useState("");
  const [mode, setMode] = useState("local");
  const [token, setToken] = useState("");
  const [modelChoice, setModelChoice] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const remote = gateway?.available && mode === "bailian";
  const models = gateway?.models?.length ? gateway.models : [gateway?.model];
  const model = models.includes(modelChoice) ? modelChoice : gateway?.model || models[0];
  const validToken = /^[\x21-\x7e]{24,512}$/.test(token.trim());

  useEffect(() => {
    const modal = dialogRef.current;
    modal.showModal();
    textRef.current.focus();
    return () => {
      requestRef.current?.abort();
      modal.close();
    };
  }, []);

  function reset() {
    setPreview(null);
    setError("");
  }

  function edit(value) {
    reset();
    setInstruction(value);
  }

  async function generate(event) {
    event.preventDefault();
    if (busy || !instruction.trim()) return;
    reset();
    setBusy(true);
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      let plan;
      let usage;
      if (remote) {
        if (!validToken || !gateway?.available) throw new Error("请核对百炼网关及访问令牌。");
        const result = await postGateway(
          "plan",
          { instruction, model },
          token.trim(),
          controller.signal,
        );
        plan = validatePlan(result.plan);
        usage = result.usage;
      } else {
        plan = parsePlan(instruction);
      }
      if (plan.ai && project?.template === "preference") {
        throw new Error("DPO 偏好对由人工比较，请移除 AI 试标要求。");
      }
      if (!controller.signal.aborted) setPreview({ plan, usage });
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.message);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <dialog className="plan-modal" ref={dialogRef} aria-labelledby="plan-title" onCancel={onClose}>
      <form onSubmit={generate}>
        <header>
          <Sparkles size={20} />
          <h2 id="plan-title">用文字编排管线</h2>
          <button type="button" aria-label="关闭管线助手" onClick={onClose}>
            <X size={20} />
          </button>
        </header>
        <div className="plan-content tw-stack">
          <div className="plan-mode">
            {gateway?.available ? (
              <select
                aria-label="生成方式"
                data-testid="plan-mode"
                disabled={busy}
                value={mode}
                onChange={(event) => {
                  reset();
                  setMode(event.target.value);
                }}
              >
                <option value="local">本地规则解析</option>
                <option value="bailian">阿里百炼</option>
              </select>
            ) : (
              <span>本地规则解析</span>
            )}
            <p className="tw-muted">
              {remote ? "仅发送下方任务描述，请勿填写样本原文或密钥。" : "描述在当前浏览器内处理。"}
            </p>
          </div>
          {remote && (
            <div className="tw-grid">
              <label className="tw-field">
                <span>生成模型</span>
                <select
                  value={model}
                  disabled={busy}
                  data-testid="plan-model"
                  onChange={(event) => {
                    reset();
                    setModelChoice(event.target.value);
                  }}
                >
                  {models.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              </label>
              <label className="tw-field">
                <span>网关访问令牌</span>
                <input
                  type="password"
                  data-testid="plan-token"
                  autoComplete="off"
                  maxLength={512}
                  spellCheck={false}
                  value={token}
                  disabled={busy}
                  placeholder="独立令牌，至少 24 个字符"
                  onChange={(event) => setToken(event.target.value)}
                />
              </label>
            </div>
          )}
          <label className="tw-field">
            <span>管线要求</span>
            <textarea
              ref={textRef}
              rows={3}
              data-testid="plan-prompt"
              value={instruction}
              disabled={busy}
              placeholder={examples[0][1]}
              maxLength={MAX_INSTRUCTION}
              onChange={(event) => edit(event.target.value)}
            />
          </label>
          <div className="plan-examples">
            <span>试用示例</span>
            {examples.map(([label, value]) => (
              <button
                type="button"
                key={label}
                disabled={busy}
                onClick={() => {
                  edit(value);
                  textRef.current.focus();
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {error && (
            <p className="tw-alert tw-error" role="alert">
              {error}
            </p>
          )}
          {preview && (
            <section className="plan-result" data-testid="plan-preview" aria-live="polite">
              <h3>
                <ListChecks size={17} />
                草案预览
              </h3>
              <ol>
                {describePlan(preview.plan).map((step, index) => (
                  // A pipeline can repeat an identical step at different positions.
                  // eslint-disable-next-line @eslint-react/no-array-index-key
                  <li key={index}>{step}</li>
                ))}
              </ol>
              <p className="tw-muted">
                {preview.plan.operations.length
                  ? "将替换现有清洗、脱敏、筛选和替换节点。请核对敏感字段的处理方式。"
                  : "沿用现有预处理步骤。"}
                确认后可在画布继续调整，运行时才处理数据。
                {preview.usage && " 本次生成用量 " + preview.usage.totalTokens + " tokens。"}
              </p>
            </section>
          )}
        </div>
        <footer>
          <button className="tw-button" type="button" onClick={onClose}>
            {busy ? "停止并关闭" : "取消"}
          </button>
          {!preview ? (
            <button
              type="submit"
              className="tw-button tw-primary"
              data-testid="plan-generate"
              disabled={busy || !instruction.trim() || (remote && !validToken)}
            >
              {busy ? "正在生成…" : remote ? "发送描述并生成" : "生成草案"}
            </button>
          ) : (
            <button
              type="button"
              className="tw-button tw-primary"
              data-testid="plan-apply"
              onClick={() => {
                try {
                  onApply(preview.plan);
                } catch (failure) {
                  setError(failure.message);
                }
              }}
            >
              应用到画布
            </button>
          )}
        </footer>
      </form>
    </dialog>
  );
}
