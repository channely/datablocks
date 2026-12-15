import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { buildManifest } from "./export";

const project = {
  id: "project-1",
  name: "虚构项目",
  template: "sft",
  recipeVersion: 2,
  snapshot: 9,
  rawCount: 8,
  rejectedCount: 3,
  counts: { approved: 2, pending: 2, rejected: 1, invalid: 1, duplicate: 1, conflict: 1 },
};

const split = {
  seed: 17,
  validationPercent: 10,
  train: 2,
  validation: 0,
  groups: 1,
  policy: "source-and-supervised-prompt-v1",
};

describe("buildManifest", () => {
  it("identifies the executed pipeline and rubric without exporting private rules", () => {
    const rubric = "内部标准 · 禁止向客户展示";
    const quality = { minPass: 1, limit: 5, seed: 42, stratify: "source" };
    const summary = {
      id: "pipeline-1",
      version: 2,
      fingerprint: "e".repeat(64),
      steps: ["source", "mapping", "replace", "filter", "dedupe", "review", "quality", "export"],
      quality,
    };
    const operations = [
      { type: "replace", find: "内部工单号", replace: "[案例]" },
      { type: "filter", match: "includes", text: "内部分类" },
    ];
    const manifest = buildManifest(
      {
        project: {
          ...project,
          rubric,
          pipelineRun: { ...summary, name: "内部流程", quality: { ...quality, note: "内部备注" } },
          recipe: { trim: true, operations },
        },
        split,
        quality: { pass: 2, deliveryPass: 1 },
      },
      [],
    );
    expect(manifest.pipeline).toEqual(summary);
    expect(manifest.project.recipe).toEqual({ trim: true });
    expect(manifest.project.rubricSha256).toBe(createHash("sha256").update(rubric).digest("hex"));
    expect(manifest.quality).toMatchObject({ pass: 2, deliveryPass: 1 });
    expect(JSON.stringify(manifest)).not.toContain("内部");
    expect(buildManifest({ project, split }, []).pipeline).toBeUndefined();
  });

  it("reports exclusions and joins import statistics to source strata without including filenames", () => {
    const filename = "private-source.csv";
    const imports = [
      {
        id: "import-1",
        name: filename,
        source: filename,
        digest: "private-file-digest",
        error: "private-error-example",
        format: "csv",
        size: 640,
        processed: 11,
        accepted: 8,
        rejected: 3,
        status: "complete",
      },
      { id: "import-2", name: filename, format: "csv", status: "complete" },
    ];
    const quality = {
      pass: 1,
      fail: 1,
      reworked: 0,
      sample: {
        seed: 42,
        stratify: "source",
        sampledAt: "2026-01-01T00:00:00.000Z",
        count: 3,
        strata: [{ name: filename, eligible: 3, sampled: 3, pass: 1, fail: 1, unaudited: 1 }],
      },
    };
    const manifest = buildManifest({ project: { ...project, imports }, quality, split }, []);
    expect(manifest.split).toEqual({
      seed: 17,
      validationPercent: 10,
      groups: 1,
      policy: "source-and-supervised-prompt-v1",
    });
    expect(manifest.sources).toMatchObject([
      { id: "import-1", group: "source-1", bytes: 640, processed: 11, accepted: 8, rejected: 3 },
      { id: "import-2", group: "source-1" },
    ]);
    expect(manifest.exclusions).toEqual({
      total: 9,
      byStatus: {
        importRejected: 3,
        pending: 2,
        rejected: 1,
        invalid: 1,
        duplicate: 1,
        conflict: 1,
      },
      pendingQaRework: 1,
    });
    expect(manifest.quality.sample).toMatchObject({
      seed: 42,
      stratify: "source",
      eligible: 3,
      sampled: 3,
      pass: 1,
      fail: 1,
      pending: 1,
      strata: [{ name: "source-1", eligible: 3, sampled: 3, pass: 1, fail: 1, pending: 1 }],
    });
    expect(JSON.stringify(manifest)).not.toMatch(
      /private-source|private-file-digest|private-error-example/u,
    );
  });

  it("keeps configured taxonomy names and bounds source-driven label metadata", () => {
    const approved = { name: "订单", eligible: 1, sampled: 1, pass: 1, fail: 0, unaudited: 0 };
    const strata = [
      approved,
      { ...approved, name: "unconfigured-data-value" },
      ...Array.from({ length: 205 }, (_, index) => ({
        name: `row-value-${index}`,
        eligible: 1,
        sampled: 0,
      })),
    ];
    const manifest = buildManifest(
      {
        project: { ...project, template: "classification", allowedLabels: ["订单"] },
        split,
        quality: { sample: { stratify: "label", strata } },
      },
      [],
    );
    expect(manifest.quality.sample).toMatchObject({
      eligible: 207,
      sampled: 2,
      strata: [{ name: "订单" }, { name: "label-stratum-2" }],
      unsampledStrata: { count: 205, eligible: 205 },
    });
    expect(JSON.stringify(manifest)).not.toMatch(/unconfigured-data-value|row-value-/u);
  });

  it("accounts for external evaluation overlap without carrying reference content", () => {
    const holdout = {
      policy: "exact-normalized-user-turn-v1",
      referenceRows: 2,
      uniquePrompts: 1,
      sha256: "a".repeat(64),
      excludedRows: 1,
    };
    const manifest = buildManifest(
      {
        project,
        split: { ...split, train: 1 },
        holdout: { ...holdout, filename: "private-eval.jsonl", prompts: ["虚构评测题"] },
      },
      [],
    );
    expect(manifest.holdout).toEqual(holdout);
    expect(manifest.counts).toMatchObject({ approved: 2, train: 1, validation: 0 });
    expect(manifest.exclusions).toMatchObject({ total: 10, evaluationOverlap: 1 });
    expect(JSON.stringify(manifest)).not.toMatch(/private-eval|虚构评测题/u);
    expect(buildManifest({ project, split }, []).holdout).toBeUndefined();
  });
});
