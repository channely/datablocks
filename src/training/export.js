import { createSha256 } from "./sha256.js";

const BLOB_LIMIT = 16 * 1024 * 1024;
const JSONL_MIME = "application/x-ndjson";
const encoder = new TextEncoder();

export function exportName(project, suffix, extension, { seed, validationPercent }) {
  const stem = project.name
    .replace(/[<>:"/\\|?*\p{C}]/gu, "-")
    .replace(/^[.\s]+|[.\s]+$/gu, "")
    .slice(0, 70);
  const revision = `v${project.recipeVersion}-r${project.snapshot}`;
  return `${stem || "datablocks"}-${revision}-s${seed}-val${validationPercent}-${suffix}.${extension}`;
}

export function downloadBlob(content, type, name) {
  const url = URL.createObjectURL(new Blob(content, { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function chooseExportFile(name) {
  return window.showSaveFilePicker({
    suggestedName: name,
    types: [{ description: "JSONL 训练数据", accept: { [JSONL_MIME]: [".jsonl"] } }],
  });
}

/** Export one full split, or one bounded shard ending at a complete page boundary. */
export async function writeSplit({
  call,
  info,
  split,
  name,
  handle,
  shard = false,
  after = 0,
  previousRows = 0,
  signal,
  onProgress,
}) {
  const parameters = {
    projectId: info.project.id,
    seed: info.split.seed,
    validationPercent: info.split.validationPercent,
    snapshot: info.snapshot,
    split,
  };
  const parts = [];
  const hash = createSha256();
  let bytes = 0;
  let rows = 0;
  let next = after;
  const writer = handle ? await handle.createWritable() : null;

  try {
    do {
      signal.throwIfAborted();
      const page = await call("exportPage", { ...parameters, after: next, limit: 100 });
      signal.throwIfAborted();
      if (page.next !== null && page.next <= next) {
        throw new Error("导出游标无效，请重新生成导出文件。");
      }
      if (page.lines.length > 0) {
        const chunk = encoder.encode(`${page.lines.join("\n")}\n`);
        if (!writer && bytes + chunk.byteLength > BLOB_LIMIT) {
          if (shard && rows > 0) break;
          throw new Error("文件超过浏览器下载的 16 MiB 上限。请选择分片下载或直接写入磁盘。");
        }
        if (writer) await writer.write(chunk);
        else parts.push(chunk);
        hash.update(chunk);
        bytes += chunk.byteLength;
        rows += page.lines.length;
        onProgress(previousRows + rows);
      }
      next = page.next;
    } while (next !== null);

    signal.throwIfAborted();
    if (next === null && previousRows + rows !== info.split[split]) {
      throw new Error("导出行数与审核快照不一致，请重新生成导出文件。");
    }
    if (writer) await writer.close();
    else downloadBlob(parts, JSONL_MIME, name);
    return {
      file: { split, name: handle?.name ?? name, rows, bytes, sha256: hash.digestHex() },
      next,
    };
  } catch (error) {
    await writer?.abort().catch(() => {});
    throw error;
  }
}

function summarizeImports(imports) {
  const groups = new Map();
  const sources = imports.map(
    ({ id, source, name, format, size, processed, accepted, rejected, status }, index) => {
      const filename = source ?? name;
      const group = groups.get(filename) ?? `source-${index + 1}`;
      if (filename) groups.set(filename, group);
      return { id, group, format, bytes: size, processed, accepted, rejected, status };
    },
  );
  return { groups, sources };
}

function summarizeQualitySample(sample, sources, allowedLabels) {
  if (!sample) return undefined;

  const totals = { eligible: 0, sampled: 0, pass: 0, fail: 0, pending: 0 };
  const strata = [];
  const unsampled = { count: 0, eligible: 0 };
  for (const [index, stratum] of sample.strata.entries()) {
    const { eligible = 0, sampled = 0, pass = 0, fail = 0, unaudited: pending = 0 } = stratum;
    totals.eligible += eligible;
    totals.sampled += sampled;
    totals.pass += pass;
    totals.fail += fail;
    totals.pending += pending;
    if (!sampled && sample.strata.length > 200) {
      unsampled.count += 1;
      unsampled.eligible += eligible;
      continue;
    }
    const name =
      sample.stratify === "source"
        ? (sources.get(stratum.name) ?? `source-stratum-${index + 1}`)
        : allowedLabels.includes(stratum.name)
          ? stratum.name
          : `label-stratum-${index + 1}`;
    strata.push({ name, eligible, sampled, pass, fail, pending });
  }

  return {
    seed: sample.seed,
    stratify: sample.stratify,
    sampledAt: sample.sampledAt,
    ...totals,
    strata,
    ...(unsampled.count ? { unsampledStrata: unsampled } : {}),
  };
}

function rubricDigest(rubric) {
  if (!rubric) return undefined;
  const hash = createSha256();
  hash.update(encoder.encode(rubric));
  return hash.digestHex();
}

function summarizePipeline({ id, version, fingerprint, steps, quality }) {
  return {
    id,
    version,
    fingerprint,
    steps,
    ...(quality && {
      quality: {
        minPass: quality.minPass,
        limit: quality.limit,
        seed: quality.seed,
        stratify: quality.stratify,
      },
    }),
  };
}

export function buildManifest(info, files) {
  const { project, quality, split, holdout } = info;
  const { groups, sources } = summarizeImports(project.imports ?? []);
  // Text replacement and filter operands may contain the very data being masked.
  const { operations: _operations, ...recipe } = project.recipe ?? {};
  const byStatus = {
    importRejected: project.rejectedCount ?? 0,
    pending: project.counts?.pending ?? 0,
    rejected: project.counts?.rejected ?? 0,
    invalid: project.counts?.invalid ?? 0,
    duplicate: project.counts?.duplicate ?? 0,
    conflict: project.counts?.conflict ?? 0,
  };
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    project: {
      id: project.id,
      name: project.name,
      template: project.template,
      ...(project.template === "preference"
        ? { exportFormat: "trl-conversational-preference" }
        : {}),
      snapshot: project.snapshot,
      recipeVersion: project.recipeVersion,
      mapping: project.mapping,
      recipe,
      rubricVersion: project.rubricVersion,
      rubricSha256: rubricDigest(project.rubric),
      allowedLabels: project.allowedLabels,
    },
    ...(project.pipelineRun && { pipeline: summarizePipeline(project.pipelineRun) }),
    counts: {
      imported: project.rawCount,
      importRejected: project.rejectedCount,
      ...project.counts,
      train: split.train,
      validation: split.validation,
    },
    ...(holdout && {
      holdout: {
        policy: holdout.policy,
        referenceRows: holdout.referenceRows,
        uniquePrompts: holdout.uniquePrompts,
        sha256: holdout.sha256,
        excludedRows: holdout.excludedRows,
      },
    }),
    sources,
    exclusions: {
      total: Object.values(byStatus).reduce(
        (sum, count) => sum + count,
        holdout?.excludedRows ?? 0,
      ),
      byStatus,
      ...(holdout && { evaluationOverlap: holdout.excludedRows }),
      pendingQaRework: quality?.fail ?? 0,
    },
    files,
    quality: {
      pass: quality?.pass ?? 0,
      deliveryPass: quality?.deliveryPass,
      fail: quality?.fail ?? 0,
      reworked: quality?.reworked ?? 0,
      sample: summarizeQualitySample(quality?.sample, groups, project.allowedLabels ?? []),
    },
    split: {
      seed: split.seed,
      validationPercent: split.validationPercent,
      groups: split.groups,
      policy: split.policy,
    },
    model: { provider: "bailian", models: project.aiModels ?? [], usage: project.aiUsage },
  };
}
