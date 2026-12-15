import { useState } from "react";
import {
  BadgeCheck,
  Calculator,
  Clock3,
  Database,
  FileCheck2,
  Gauge,
  ScanLine,
} from "lucide-react";
import "./dashboard.css";

const states = [
  ["approved", "已通过", "#129880"],
  ["pending", "待审核", "#4878df"],
  ["conflict", "有冲突", "#f0a54b"],
  ["invalid", "无效", "#b079d4"],
  ["rejected", "已驳回", "#da6a77"],
  ["duplicate", "重复", "#a8b6cf"],
];
const sourceStatus = {
  complete: "已完成",
  importing: "导入中",
  paused: "已暂停",
  interrupted: "已中断",
  failed: "导入失败",
};

const fmt = (number, precision = 1) =>
  number.toLocaleString("zh-CN", { maximumFractionDigits: precision });
const rate = (value, total) => (total ? fmt((100 * value) / total) + "%" : "—");
const duration = (ms) => (ms >= 1000 ? fmt(ms / 1000, 2) + " 秒" : fmt(ms) + " 毫秒");
const sum = (items, get) => items.reduce((n, item) => n + (get(item) ?? 0), 0);

function Metric({ icon: Icon, name, value, detail, testId }) {
  return (
    <div className="tw-panel dash-metric">
      <span>
        <Icon size={16} aria-hidden="true" />
        {name}
      </span>
      <strong data-testid={testId}>{value}</strong>
      <small>{detail}</small>
    </div>
  );
}

function Outcomes({ current, open }) {
  const entries = states.map(([key, label, color]) => ({
    label,
    color,
    count: sum(current, (item) => item.counts[key]),
  }));
  const total = sum(entries, (item) => item.count);
  let offset = 0;
  const segments = entries.map(({ color, count }) => {
    const start = offset;
    if (total) offset += (100 * count) / total;
    return color + " " + start + "% " + offset + "%";
  });

  return (
    <section className="tw-panel dash-panel">
      <div className="dash-row">
        <h2>处理结果</h2>
        {open && (
          <button type="button" className="dash-link" onClick={open}>
            查看审核队列
          </button>
        )}
      </div>
      <div className="dash-breakdown">
        <div
          className="dash-donut"
          style={total ? { background: "conic-gradient(" + segments.join(",") + ")" } : {}}
        >
          <div>
            <strong>{fmt(total)}</strong>
            <small>已处理</small>
          </div>
        </div>
        <ul className="dash-legend">
          {entries.map(({ label, color, count }) => (
            <li key={label}>
              <span>
                <i style={{ backgroundColor: color }} />
                {label}
              </span>
              <b>{fmt(count)}</b>
              <span>{rate(count, total)}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Execution({ current, all, open }) {
  const runs = current.map((item) => item.lastRun).filter(Boolean);
  const clean = sum(runs, (run) => run.cleanMs);
  const dedup = sum(runs, (run) => run.deduplicateMs);
  const total = clean + dedup;
  const count = sum(runs, (run) => run.processed);
  return (
    <section className="tw-panel dash-panel">
      <div className="dash-row">
        <h2>{all ? "各项目最近一次运行" : "最近一次运行"}</h2>
        {open && (
          <button type="button" className="dash-link" onClick={open}>
            打开管线
          </button>
        )}
      </div>
      {!runs.length ? (
        <p className="dash-empty">运行管线后可查看清洗和去重耗时。</p>
      ) : (
        <>
          <div className="dash-row">
            <strong className="dash-runtime">{duration(total)}</strong>
            <span>
              {fmt(count)} 条{total > 0 && " · " + fmt((1000 * count) / total, 0) + " 条/秒"}
            </span>
          </div>
          <div className="dash-track" aria-hidden="true">
            {total > 0 && (
              <>
                <i style={{ width: (100 * clean) / total + "%", background: "#4878df" }} />
                <i style={{ width: (100 * dedup) / total + "%", background: "#129880" }} />
              </>
            )}
          </div>
          <div className="dash-row">
            <span>
              <i style={{ backgroundColor: "#4878df" }} />
              清洗 {duration(clean)}
            </span>
            <span>
              <i style={{ backgroundColor: "#129880" }} />
              去重 {duration(dedup)}
            </span>
          </div>
          <div className="dash-divider">
            <div className="dash-row">
              <span>沿用审核 {fmt(sum(runs, (run) => run.preserved))}</span>
              <span>待复审 {fmt(sum(runs, (run) => run.needsReview))}</span>
              <span>已隔离 {fmt(sum(runs, (run) => run.quarantined))}</span>
            </div>
            {all && <small>{fmt(runs.length)} 个项目有耗时记录</small>}
          </div>
        </>
      )}
    </section>
  );
}

function Sources({ selected, all }) {
  const [page, setPage] = useState(0);
  const rows = selected.flatMap((item) =>
    item.imports.map((source) => ({ source, project: item.name })),
  );
  const perPage = 6;
  const last = Math.max(0, Math.ceil(rows.length / perPage) - 1);
  const active = Math.min(page, last);
  const start = active * perPage;
  const incomplete = rows.filter(({ source }) => source.status !== "complete").length;
  return (
    <section className="tw-panel dash-panel">
      <div className="dash-row">
        <h2>导入来源</h2>
        <span>
          {fmt(rows.length)} 个批次{incomplete > 0 && " · " + fmt(incomplete) + " 个未完成"}
        </span>
      </div>
      {rows.length ? (
        <div className="dash-sources">
          <table className="tw-table" aria-label="导入批次明细">
            <thead>
              <tr>
                {all && <th>项目</th>}
                <th>文件</th>
                <th>状态</th>
                <th>有效</th>
                <th>拒收</th>
                <th>已读记录有效率</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(start, start + perPage).map(({ source, project }) => {
                const { id, accepted = 0, rejected = 0, status } = source;
                const valid = rate(accepted, accepted + rejected);
                return (
                  <tr key={id}>
                    {all && <td>{project}</td>}
                    <td>{source.name ?? source.source}</td>
                    <td>
                      <span
                        className={
                          "tw-badge tw-badge-" + (status === "complete" ? "green" : "amber")
                        }
                      >
                        {sourceStatus[status] ?? "待确认"}
                      </span>
                    </td>
                    <td>{fmt(accepted)}</td>
                    <td>{fmt(rejected)}</td>
                    <td>
                      <div className="dash-valid">
                        <span className="dash-track" aria-hidden="true">
                          <i
                            style={{
                              width: accepted
                                ? (100 * accepted) / (accepted + rejected) + "%"
                                : "0%",
                            }}
                          />
                        </span>
                        {valid}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="tw-muted">导入文件后可在这里核对各批次的有效记录和拒收数。</p>
      )}
      {last > 0 && (
        <div className="dash-pages">
          <button
            type="button"
            className="tw-button"
            onClick={() => setPage(active - 1)}
            disabled={!active}
          >
            上一页
          </button>
          {active + 1} / {last + 1}
          <button
            type="button"
            className="tw-button"
            onClick={() => setPage(active + 1)}
            disabled={active === last}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}

function RevenueEstimate() {
  const [price, setPrice] = useState("");
  const [units, setUnits] = useState("");
  const [currency, setCurrency] = useState("元");
  const estimate = Number(price) * Number(units);
  const validPrice =
    Number(price) > 0 &&
    Number.isFinite(Number(price)) &&
    Number.isSafeInteger(Math.ceil(10000 / Number(price)));
  const validUnits = units !== "" && Number.isSafeInteger(Number(units)) && Number(units) >= 0;
  return (
    <details className="tw-panel dash-estimate">
      <summary>
        <Calculator size={17} />
        人均月营收试算
      </summary>
      <div className="tw-toolbar">
        <label className="tw-field">
          <span>结算币种</span>
          <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
            <option value="元">人民币</option>
            <option value="美元">美元</option>
          </select>
        </label>
        <label className="tw-field">
          <span>每条合同单价</span>
          <input
            type="number"
            min="0"
            step="any"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </label>
        <label className="tw-field">
          <span>每人每月预计客户验收条数</span>
          <input
            type="number"
            min="0"
            step="1"
            value={units}
            onChange={(e) => setUnits(e.target.value)}
          />
        </label>
      </div>
      <p aria-live="polite">
        {validPrice && validUnits && Number.isFinite(estimate) && (
          <strong>
            预计月人均营收 {fmt(estimate, 2)} {currency}。{" "}
          </strong>
        )}
        {validPrice
          ? "达到人均每月 10,000 " +
            currency +
            "，需客户验收 " +
            fmt(Math.ceil(10000 / Number(price))) +
            " 条。"
          : "填写单价可计算达到人均月营收 10,000 " + currency + " 所需的客户验收量。"}
      </p>
    </details>
  );
}

export default function Dashboard({ project, projects = [], navigate }) {
  const [showAll, setShowAll] = useState(false);
  const all = !project || showAll;
  const selected = all ? projects : [project];
  const current = selected.filter((item) => item.recipeVersion && !item.dirty);
  const approved = sum(current, (item) => item.counts.approved);
  const pass = sum(current, (item) => item.quality.pass);
  const fail = sum(current, (item) => item.quality.fail);
  const minutes = sum(current, (item) => item.reviewMinutes);
  const missingMinutes = current.some((item) => item.counts.approved && !item.reviewMinutes);
  const usage = selected.map((item) => item.aiUsage).filter(Boolean);
  const cost = sum(usage, (item) => item.estimatedCost);
  const stale = selected.length - current.length;
  const active = !all && !stale;

  return (
    <div className="dash" data-testid="training-dashboard-panel">
      <div className="dash-heading">
        <div>
          <h1>质量看板</h1>
          <p className="tw-muted">
            {all ? "全部本地项目 · " + projects.length + " 个" : project.name}
          </p>
        </div>
        {project && (
          <div className="dash-actions">
            {active && (
              <button type="button" className="tw-button" onClick={() => navigate("quality")}>
                <Clock3 size={15} />
                抽检与工时
              </button>
            )}
            <div className="dash-tabs" data-testid="training-dashboard-scope">
              <button type="button" aria-pressed={!all} onClick={() => setShowAll(false)}>
                当前项目
              </button>
              <button type="button" aria-pressed={all} onClick={() => setShowAll(true)}>
                全部项目
              </button>
            </div>
          </div>
        )}
      </div>
      {!selected.length ? (
        <section className="tw-panel tw-empty-panel">
          <ScanLine size={28} />
          <h2>还没有项目数据</h2>
          <button
            type="button"
            className="tw-button tw-primary"
            onClick={() => navigate("pipeline")}
          >
            前往管线编排
          </button>
        </section>
      ) : (
        <>
          {stale > 0 && (
            <div className="tw-alert">
              <span>
                {all ? stale + " 个项目" : "当前项目"}
                待运行，处理结果和复核指标仅统计已完成清洗的当前版本。
              </span>
              {!all && (
                <button type="button" className="tw-button" onClick={() => navigate("pipeline")}>
                  前往管线
                </button>
              )}
            </div>
          )}
          <div className="dash-metrics">
            <Metric
              icon={Database}
              name="导入有效记录"
              value={fmt(sum(selected, (item) => item.rawCount))}
              detail={"另有 " + fmt(sum(selected, (item) => item.rejectedCount)) + " 条拒收"}
            />
            <Metric
              icon={FileCheck2}
              name="人工通过"
              testId="training-dashboard-approved"
              value={current.length ? fmt(approved) : "—"}
              detail={"当前待审 " + fmt(sum(current, (item) => item.counts.pending)) + " 条"}
            />
            <Metric
              icon={BadgeCheck}
              name="当前复核通过率"
              value={rate(pass, pass + fail)}
              detail={
                "通过 " +
                fmt(pass) +
                " · 待返工 " +
                fmt(fail) +
                " · 已返工 " +
                fmt(sum(current, (item) => item.quality.reworked))
              }
            />
            <Metric
              icon={Gauge}
              name="审核效率（条/小时）"
              value={minutes && !missingMinutes ? fmt((60 * approved) / minutes) : "—"}
              detail={missingMinutes ? "请补全审核工时" : "审核用时 " + fmt(minutes) + " 分钟"}
            />
          </div>
          <div className="dash-grid">
            <Outcomes current={current} open={active && (() => navigate("review"))} />
            <Execution current={current} all={all} open={!all && (() => navigate("pipeline"))} />
          </div>
          {(all || project.template !== "preference") && (
            <section className="tw-panel dash-row dash-usage">
              <h2>百炼累计用量</h2>
              <span>{fmt(sum(usage, (item) => item.calls))} 次调用</span>
              <span>{fmt(sum(usage, (item) => item.totalTokens))} Token</span>
              <span>已计价部分估算 {cost > 0 ? "¥" + fmt(cost, 6) : "—"}</span>
              {active && project.template !== "preference" && (
                <button type="button" className="dash-link" onClick={() => navigate("ai")}>
                  查看 AI 标注
                </button>
              )}
            </section>
          )}
          <Sources key={all ? "all" : project.id} selected={selected} all={all} />
          <RevenueEstimate />
        </>
      )}
    </div>
  );
}
