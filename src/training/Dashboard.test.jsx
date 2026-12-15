import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Dashboard from "./Dashboard";

function summary(projects) {
  const root = document.createElement("div");
  root.innerHTML = renderToStaticMarkup(<Dashboard projects={projects} />);
  return root.textContent;
}

const project = {
  id: "tested",
  name: "客服样本",
  recipeVersion: 2,
  rawCount: 100,
  counts: { approved: 12, pending: 88 },
  quality: { pass: 3, fail: 1, reworked: 1 },
  reviewMinutes: 30,
  imports: [],
  lastRun: { processed: 100, cleanMs: 3000, deduplicateMs: 1000 },
};

describe("training quality dashboard", () => {
  it("weights QA and throughput by reviewed rows and recorded time", () => {
    const output = summary([
      project,
      {
        ...project,
        id: "additional",
        counts: { approved: 8 },
        quality: { pass: 1, fail: 0, reworked: 0 },
        reviewMinutes: 90,
      },
    ]);
    expect(output).toContain("当前复核通过率80%");
    expect(output).toContain("审核效率（条/小时）10");
    expect(output).toContain("200 条 · 25 条/秒");
  });

  it("excludes obsolete reviews while retaining imports and past usage", () => {
    const output = summary([
      project,
      {
        ...project,
        id: "stale",
        dirty: true,
        aiUsage: { calls: 1, totalTokens: 214, estimatedCost: 0.01 },
      },
    ]);
    expect(output).toContain("导入有效记录200");
    expect(output).toContain("人工通过12");
    expect(output).toContain("1 个项目待运行");
    expect(output).toContain("214 Token");
    expect(output).toContain("¥0.01");
  });

  it("does not report a throughput for partially recorded work", () => {
    const output = summary([project, { ...project, id: "missing", reviewMinutes: 0 }]);
    expect(output).toContain("审核效率（条/小时）—");
  });
});
