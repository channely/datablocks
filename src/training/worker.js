import {
  DEFAULT_RECIPE,
  DEFAULT_RUBRIC,
  INVALID_SFT_CONTEXT_ISSUE,
  MISSING_PREFERENCE_CHOSEN_ISSUE,
  MISSING_PREFERENCE_REJECTED_ISSUE,
  defaultMapping,
  hasPipelineExclusion,
  hasUnsupportedSftToolMessages,
  hashString,
  processRow,
  validateValue,
} from "./domain.js";
import {
  deletePrefix,
  getRecord,
  openTrainingDb,
  prefixRange,
  readRecords,
  requestResult,
  transact,
  writeRecords,
} from "./db.js";
import { readEvaluationHoldout } from "./holdout.js";
import { getTrainingFormat, readTrainingFile } from "./ingest.js";
import {
  addToTextProfile,
  createTextProfile,
  isMissing,
  mappedFields,
  orderedLabels,
} from "./profile.js";
import { createSha256 } from "./sha256.js";

const PAGE_SIZE = 50;
const CHUNK_SIZE = 128;
const PAGE_CHARACTERS = 2_000_000;
const ROW_LIMIT = 200;
const STATUS = ["pending", "approved", "rejected", "invalid", "duplicate", "conflict"];
const EMPTY_COUNTS = Object.fromEntries(STATUS.map((status) => [status, 0]));
const now = () => new Date().toISOString();
const makeId = () => crypto.randomUUID();
const encoder = new TextEncoder();
// Coordinate independent engines in the same realm as well as browser tabs (Web Locks).
const projectQueues = new Map();

function issue(code, message) {
  return Object.assign(new Error(message), { code });
}

function requireProject(project) {
  if (!project) throw issue("missing_project", "找不到这个训练项目。");
  return project;
}

function requireCurrent(project) {
  if (!project.recipeVersion || project.dirty) {
    throw issue("stale_recipe", "请先运行当前清洗配方。");
  }
  if (!project.lastRun && project.imports.some(incompleteSource)) {
    throw issue("stale_recipe", "存在未完整导入的来源，请重新清洗以隔离这些记录。");
  }
}

function incompleteSource(source) {
  return source.accepted > 0 && source.status !== "complete";
}

function requireSnapshot(project, expectedSnapshot) {
  if (expectedSnapshot !== undefined && project?.snapshot !== expectedSnapshot) {
    throw issue("stale_project", "项目已更新，请刷新后再运行。");
  }
}

function requireSample(project, expectedSampledAt, ordinal) {
  if (expectedSampledAt === undefined) return;
  const sample = project.qaSample;
  if (
    !sample ||
    sample.sampledAt !== expectedSampledAt ||
    (ordinal !== undefined && !sample.sampled.some((item) => item.ordinal === ordinal))
  ) {
    throw issue("stale_sample", "抽检样本已更新，请刷新后再复核。");
  }
}

function requireAiTemplate(project) {
  if (project.template === "preference") {
    throw issue("ai_unsupported_template", "偏好对由人工比较与审核。");
  }
}

function asCount(value, fallback, maximum) {
  return Number.isFinite(value) ? Math.min(maximum, Math.max(1, Math.floor(value))) : fallback;
}

function asOrdinal(id) {
  const ordinal = Number(id);
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw issue("invalid_row", "记录编号无效。");
  }
  return ordinal;
}

function update(project, patch) {
  return {
    ...project,
    ...patch,
    updatedAt: now(),
    snapshot: project.snapshot + 1,
  };
}

function checkAbort(signal) {
  if (signal?.aborted) throw issue("aborted", "操作已暂停。");
}

function digestText(value) {
  const digest = createSha256();
  digest.update(encoder.encode(value));
  return digest.digestHex();
}

async function fingerprint(file, signal, progress) {
  const digest = createSha256();
  let processed = 0;
  for await (const bytes of file.stream()) {
    checkAbort(signal);
    digest.update(bytes);
    processed += bytes.length;
    if (processed === file.size) {
      progress({ phase: "checking", processed, total: file.size, message: "已校验文件" });
    }
  }
  return digest.digestHex();
}

async function* scan(db, name, { prefix, index, after = 0, snapshot, projectId }) {
  while (true) {
    const rows = await readRecords(db, name, {
      prefix,
      index,
      after,
      snapshot,
      projectId,
      limit: CHUNK_SIZE,
    });
    if (!rows.length) return;
    yield rows;
    if (rows.length < CHUNK_SIZE) return;
    after = rows.at(-1).ordinal;
  }
}

function publicProject(project) {
  return {
    ...project,
    imports: project.imports.map(({ digest: _digest, ...source }) => source),
  };
}

function settings(project, { mapping, recipe } = {}) {
  return {
    template: project.template,
    mapping: { ...project.mapping, ...mapping },
    recipe: { ...project.recipe, ...recipe },
    allowedLabels: project.allowedLabels,
  };
}

function readableRow(row) {
  const {
    inputHash: _inputHash,
    outputHash: _outputHash,
    splitGroup: _splitGroup,
    groupHash: _groupHash,
    invalidContextInputHash: _invalidContextInputHash,
    conflictKey: _conflictKey,
    projectId: _projectId,
    ...rest
  } = row;
  return rest;
}

function groupLinks() {
  const parents = new Map();
  function find(group) {
    let root = group;
    while (parents.has(root)) root = parents.get(root);
    while (group !== root) {
      const parent = parents.get(group);
      parents.set(group, root);
      group = parent;
    }
    return root;
  }
  function link(first, second) {
    const a = find(first);
    const b = find(second);
    if (a === b) return;
    if (a < b) parents.set(b, a);
    else parents.set(a, b);
  }
  return { find, link };
}

const SUPERVISED_PROMPT_START = "datablocks-sft-supervised-prompt-v1";
const trainsAssistant = (message) => message?.role === "assistant" && message.weight !== 0;

function extendPrompt(key, { role, content }) {
  return digestText(JSON.stringify([key, role, content]));
}

function earlierSupervisedPrompts(messages, visit) {
  const last = messages.findLastIndex(
    (message, index) => index < messages.length - 1 && trainsAssistant(message),
  );
  if (last < 0) return;

  // Carry only the prior digest so longer conversations take linear work and space.
  let key = SUPERVISED_PROMPT_START;
  for (let index = 0; index < last; index += 1) {
    const message = messages[index];
    if (trainsAssistant(message)) visit(key);
    key = extendPrompt(key, message);
  }
  visit(key);
}

function finalSupervisedPrompt(messages) {
  if (!trainsAssistant(messages.at(-1))) return null;
  let key = SUPERVISED_PROMPT_START;
  for (let index = 0; index < messages.length - 1; index += 1) {
    key = extendPrompt(key, messages[index]);
  }
  return key;
}

async function approvedSplitGroups(readApproved, isolateSft, signal, holdout) {
  const baseCounts = new Map();
  const earlier = new Map();
  const links = groupLinks();
  const excluded = holdout ? new Set() : null;
  for await (const rows of readApproved()) {
    checkAbort(signal);
    for (const { ordinal, splitGroup, value } of rows) {
      if (excluded && value?.messages && holdout.matches(value.messages)) {
        excluded.add(ordinal);
        continue;
      }
      baseCounts.set(splitGroup, (baseCounts.get(splitGroup) ?? 0) + 1);
      if (isolateSft && value?.messages) {
        earlierSupervisedPrompts(value.messages, (key) => {
          const prior = earlier.get(key);
          if (prior === undefined) earlier.set(key, splitGroup);
          else links.link(prior, splitGroup);
        });
      }
    }
  }

  if (earlier.size === 0) return { counts: baseCounts, excluded };

  // Final prompts are already protected by exact-input review. This pass only
  // matches them to earlier supervised turns in another approved conversation.
  for await (const rows of readApproved()) {
    checkAbort(signal);
    for (const { ordinal, splitGroup, value } of rows) {
      if (excluded?.has(ordinal)) continue;
      const key = value?.messages && finalSupervisedPrompt(value.messages);
      const prior = earlier.get(key);
      if (prior !== undefined) links.link(prior, splitGroup);
    }
  }

  const counts = new Map();
  for (const [baseGroup, count] of baseCounts) {
    const group = links.find(baseGroup);
    counts.set(group, (counts.get(group) ?? 0) + count);
  }
  return { counts, resolveGroup: links.find, excluded };
}

const QA_EMPTY = { pass: 0, fail: 0, reworked: 0 };
const AI_EMPTY = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, estimatedCost: 0 };

function initialProject(name, template) {
  const timestamp = now();
  return {
    id: makeId(),
    name,
    template,
    columns: [],
    imports: [],
    nextOrdinal: 1,
    rawCount: 0,
    rejectedCount: 0,
    recipeVersion: 0,
    version: 0,
    recipeHistory: [],
    dirty: true,
    mapping: defaultMapping(template),
    recipe: { ...DEFAULT_RECIPE },
    rubric: DEFAULT_RUBRIC[template],
    rubricVersion: 1,
    allowedLabels: [],
    reviewMinutes: 0,
    counts: { ...EMPTY_COUNTS },
    quality: { ...QA_EMPTY },
    aiUsage: { ...AI_EMPTY },
    aiModels: [],
    snapshot: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

const pendingTargetIssue = (issue) =>
  issue === "对话缺少最后一条助手回复。" ||
  issue === "分类标签为空或不是文本。" ||
  issue === MISSING_PREFERENCE_CHOSEN_ISSUE ||
  issue === MISSING_PREFERENCE_REJECTED_ISSUE;

function derive(raw, recipeSettings, version) {
  const parsed = processRow(raw.original, recipeSettings);
  const status =
    parsed.value || (parsed.input && parsed.issues.every(pendingTargetIssue))
      ? "pending"
      : "invalid";
  return {
    projectId: raw.projectId,
    ordinal: raw.ordinal,
    id: String(raw.ordinal),
    source: raw.source,
    line: raw.line,
    ...(raw.recordNumber === undefined ? {} : { recordNumber: raw.recordNumber }),
    version,
    revision: 1,
    value: parsed.value,
    draft: parsed.draft,
    input: parsed.input,
    target: parsed.target,
    ...(parsed.rejectedText === undefined ? {} : { rejectedText: parsed.rejectedText }),
    status,
    issues: parsed.issues,
    redactions: parsed.redactions,
    inputHash: parsed.inputKey ? digestText(parsed.inputKey) : "",
    outputHash: parsed.outputKey ? digestText(parsed.outputKey) : "",
    groupHash: digestText(parsed.groupKey || String(raw.ordinal)),
  };
}

function assignDuplicateStatus(row, entry) {
  if (!entry) return;
  if (entry.variants) {
    // The alternatives that the reviewer saw must still be the same on rerun.
    entry.conflictKey ??= digestText([...entry.variants.keys()].sort().join(","));
    row.conflictKey = entry.conflictKey;
  } else if (!row.value && entry.output) {
    // A manually completed, originally empty answer can gain a competing answer.
    row.conflictKey = entry.output;
  }
  if (!row.value) return;
  const canonical = entry.variants?.get(row.outputHash) ?? entry.canonical;
  if (canonical !== row.ordinal) {
    row.status = "duplicate";
    row.duplicateOf = canonical;
    row.issues.push("已保留相同输入与标注的首条记录。");
  } else if (entry.variants) {
    row.status = "conflict";
    row.issues.push("相同输入存在不同标注，需要人工确认。");
  }
}

function changedReviewReason(previous, row, project, options, original) {
  if (row.quarantined) return "来源未完整导入。";
  if (previous.quarantined) return "来源已完整导入，请重新核对。";
  if (previous.review?.rubricVersion !== project.rubricVersion) return "标注指南或允许标签已变更。";
  if (previous.conflictKey !== row.conflictKey || previous.duplicateOf !== row.duplicateOf) {
    return "重复或冲突候选已变更。";
  }
  if (hasUnsupportedSftToolMessages(row.issues) || hasPipelineExclusion(row.issues)) {
    return "原始记录未通过当前校验。";
  }
  if (!original) return "";

  // Compare the two derivations from the same immutable source, not a human edit
  // with the unedited answer. Also recheck edits against newly enabled masks.
  const before = processRow(original, settings(project));
  if (
    JSON.stringify(before.draft) !== JSON.stringify(row.draft) ||
    Boolean(before.value) !== Boolean(row.value)
  ) {
    return "字段映射或清洗结果已变更。";
  }
  const rechecked = validateValue(previous.draft, options, {});
  if (
    (previous.status === "approved" && !rechecked.value) ||
    JSON.stringify(rechecked.draft) !== JSON.stringify(previous.draft)
  ) {
    return "人工修订需要按新规则复核。";
  }
  return "";
}

function retainedSample(project, run) {
  const sample = project.qaSample;
  const rule = run?.quality;
  if (!sample || !rule || JSON.stringify(rule) === JSON.stringify(project.pipelineRun?.quality))
    return sample;
  if (["seed", "limit", "stratify"].some((key) => rule[key] !== sample[key])) return undefined;
  return sample;
}

function carryReview(previous, row, project, options, original, metrics) {
  if (!previous || previous.ordinal !== row.ordinal) return row;
  if (previous.previousReview) row.previousReview = previous.previousReview;
  if (!previous.review) return row;
  const reason = changedReviewReason(previous, row, project, options, original);
  if (reason) {
    row.previousReview = {
      version: previous.version,
      review: previous.review,
      qa: previous.qa,
      draft: previous.draft,
      reason,
    };
    metrics.needsReview += 1;
    return row;
  }
  metrics.preserved += 1;
  return {
    ...previous,
    version: row.version,
    groupHash: row.groupHash,
    splitGroup: row.splitGroup,
    redactions: row.redactions,
  };
}

function nextImport({ file, digest, format }) {
  return {
    id: makeId(),
    source: file.name,
    name: file.name,
    digest,
    format,
    size: file.size,
    lastLine: 0,
    ...(format === "json" ? { lastRecordNumber: 0 } : {}),
    processed: 0,
    accepted: 0,
    rejected: 0,
    status: "importing",
    createdAt: now(),
  };
}

function uncommittedRecords(batch, position, checkpoint) {
  const records = [
    ...batch.rows.map((row) => ({ store: "raw", row })),
    ...batch.rejects.map((row) => ({ store: "rejected", row })),
  ];
  const array = position === "recordNumber";
  if (
    array &&
    records.some(({ row }) => !Number.isSafeInteger(row.recordNumber) || row.recordNumber < 1)
  ) {
    throw issue("invalid_array_position", "无法识别数组记录编号，已停止导入。");
  }
  const pending = records
    .filter(({ row }) => row[position] > checkpoint)
    .sort((first, second) => first.row[position] - second.row[position]);
  if (array && pending.some(({ row }, index) => row.recordNumber !== checkpoint + index + 1)) {
    throw issue("invalid_array_position", "数组记录编号不连续，已停止导入。");
  }
  return pending;
}

function withImport(project, imported, patch) {
  const imports = project.imports.some(({ id }) => id === imported.id)
    ? project.imports.map((source) => (source.id === imported.id ? imported : source))
    : [...project.imports, imported];
  return update(project, { imports, ...patch });
}

function normalizeLabels(labels) {
  if (typeof labels === "string") labels = labels.split(/[,，\r\n]+/u);
  if (!Array.isArray(labels) || labels.some((label) => typeof label !== "string")) {
    throw issue("invalid_labels", "标签应为文本列表。");
  }
  const normalized = [...new Set(labels.map((label) => label.trim()).filter(Boolean))];
  if (normalized.length > 100 || normalized.some((label) => label.length > 100)) {
    throw issue("invalid_labels", "最多可配置 100 个标签，每个标签限 100 字。");
  }
  return normalized;
}

export function createTrainingEngine({ database } = {}) {
  let opening;
  const activeAiJobs = new Map();
  const exportSessions = new Map();
  const getDb = () => (opening ??= openTrainingDb(database));
  const projectLock = (id) => `datablocks-training:${database ?? "default"}:${id}`;

  async function load(projectId) {
    return requireProject(await getRecord(await getDb(), "projects", projectId));
  }

  async function withProject(projectId, action) {
    const key = projectLock(projectId);
    const queued = projectQueues.get(key) ?? Promise.resolve();
    const pending = queued
      .catch(() => {})
      .then(async () => {
        if (globalThis.navigator?.locks) {
          return await navigator.locks.request(key, { ifAvailable: true }, (lock) => {
            if (!lock) throw issue("project_busy", "请等待其他标签页完成项目操作。");
            return action();
          });
        }
        return await action();
      });
    projectQueues.set(key, pending);
    try {
      return await pending;
    } finally {
      if (projectQueues.get(key) === pending) projectQueues.delete(key);
    }
  }

  async function storeProject(project, expectedSnapshot) {
    await transact(await getDb(), ["projects"], "readwrite", async ({ projects }) => {
      if (expectedSnapshot !== undefined) {
        requireSnapshot(await requestResult(projects.get(project.id)), expectedSnapshot);
      }
      projects.put(project);
    });
    return publicProject(project);
  }

  async function updateProject({ projectId, name, reviewMinutes, rubric, allowedLabels }) {
    return withProject(projectId, async () => {
      const project = await load(projectId);
      const patch = {};
      if (name !== undefined) {
        if (typeof name !== "string" || !name.trim()) {
          throw issue("invalid_name", "请输入项目名称。");
        }
        patch.name = name.trim().slice(0, 120);
      }
      if (reviewMinutes !== undefined) {
        const minutes = Number(reviewMinutes);
        if (!Number.isFinite(minutes) || minutes < 0) {
          throw issue("invalid_minutes", "审核工时应为大于或等于零的分钟数。");
        }
        patch.reviewMinutes = minutes;
      }
      if (rubric !== undefined && rubric !== project.rubric) {
        if (typeof rubric !== "string" || !rubric.trim() || rubric.length > 8000) {
          throw issue("invalid_rubric", "请填写 1–8000 字的标注指南。");
        }
        patch.rubric = rubric.trim();
        patch.rubricVersion = project.rubricVersion + 1;
        if (project.counts.approved > 0) patch.dirty = true;
      }
      if (allowedLabels !== undefined) {
        const nextLabels = normalizeLabels(allowedLabels);
        if (JSON.stringify(nextLabels) !== JSON.stringify(project.allowedLabels)) {
          patch.allowedLabels = nextLabels;
          patch.rubricVersion = project.rubricVersion + 1;
          patch.dirty = true;
        }
      }
      return storeProject(update(project, patch));
    });
  }

  async function importFile({ projectId, file }, { signal, progress }) {
    return withProject(projectId, async () => {
      const db = await getDb();
      let project = await load(projectId);
      if (!file || typeof file.stream !== "function" || typeof file.name !== "string") {
        throw issue("invalid_file", "请选择要导入的 CSV、JSONL、JSONL.GZ 或 JSON 数组文件。");
      }

      const format = getTrainingFormat(file);
      const array = format === "json";
      const legacyLineFormat = format === "csv" || format === "jsonl";
      const digest = await fingerprint(file, signal, (step) => progress({ ...step, format }));
      checkAbort(signal);
      const previous = project.imports.find(
        (source) =>
          source.digest === digest &&
          (source.format === format || (legacyLineFormat && source.format == null)),
      );
      if (previous?.status === "complete") {
        const { digest: _digest, ...summary } = previous;
        return { project: publicProject(project), import: summary, alreadyImported: true };
      }
      const {
        error: _error,
        errorCode: _code,
        finishedAt: _finishedAt,
        ...checkpoint
      } = previous ?? nextImport({ file, digest, format });
      let imported = { ...checkpoint, format, status: "importing" };
      project = withImport(project, imported);
      await storeProject(project);
      try {
        for await (const batch of readTrainingFile(file, { signal })) {
          checkAbort(signal);
          const records = uncommittedRecords(
            batch,
            array ? "recordNumber" : "line",
            (array ? imported.lastRecordNumber : imported.lastLine) ?? 0,
          );
          const columns = [...new Set([...project.columns, ...batch.columns])].slice(0, 200);
          const mapping = project.recipeVersion
            ? project.mapping
            : defaultMapping(project.template, columns);
          if (!records.length) {
            if (columns.length !== project.columns.length) {
              project = update(project, { columns, mapping });
              await storeProject(project);
            }
            continue;
          }
          let ordinal = project.nextOrdinal;
          const accepted = records.filter(({ store }) => store === "raw").length;
          const rejected = records.length - accepted;
          const last = records.at(-1).row;
          const next = {
            ...imported,
            lastLine: last.line,
            ...(array ? { lastRecordNumber: last.recordNumber } : {}),
            processed: imported.processed + records.length,
            accepted: imported.accepted + accepted,
            rejected: imported.rejected + rejected,
          };
          const nextProject = withImport(project, next, {
            columns,
            mapping,
            nextOrdinal: ordinal + records.length,
            rawCount: project.rawCount + accepted,
            rejectedCount: project.rejectedCount + rejected,
            dirty: true,
          });
          await transact(db, ["projects", "raw", "rejected"], "readwrite", (stores) => {
            for (const { store, row } of records) {
              stores[store].add({
                ...row,
                projectId,
                ordinal,
                id: String(ordinal),
                importId: imported.id,
                source: imported.name,
              });
              ordinal += 1;
            }
            stores.projects.put(nextProject);
          });
          project = nextProject;
          imported = next;
          progress({
            phase: "import",
            format,
            processed: batch.bytesRead,
            total: file.size,
            rows: imported.processed,
            message: `已提交 ${imported.processed} 条记录`,
          });
        }
        checkAbort(signal);
        imported = { ...imported, status: "complete", finishedAt: now() };
        project = withImport(project, imported, { dirty: project.dirty || imported.accepted > 0 });
        await storeProject(project);
        const { digest: _digest, ...summary } = imported;
        return { project: publicProject(project), import: summary };
      } catch (error) {
        imported = {
          ...imported,
          status: signal?.aborted ? "paused" : "failed",
          error: error.message,
          errorCode: error.code,
        };
        await storeProject(withImport(project, imported)).catch(() => {});
        throw error;
      }
    });
  }

  async function previewRecipe({ projectId, mapping, recipe, limit }) {
    const project = await load(projectId);
    const raw = await readRecords(await getDb(), "raw", {
      prefix: [projectId],
      limit: asCount(limit, 20, 50),
    });
    const options = settings(project, { mapping, recipe });
    const rows = raw.map((row) => ({ ...readableRow(row), ...processRow(row.original, options) }));
    return { rows, examined: rows.length, options };
  }

  async function applyRecipe(
    { projectId, mapping, recipe, expectedSnapshot, pipelineRun },
    { signal, progress },
  ) {
    return withProject(projectId, async () => {
      const db = await getDb();
      const project = await load(projectId);
      requireSnapshot(project, expectedSnapshot);
      if (!project.rawCount) throw issue("empty_project", "请先导入有效的数据记录。");
      const version = project.recipeVersion + 1;
      const prefix = [projectId, version];
      const options = settings(project, { mapping, recipe });
      const sameRecipe = JSON.stringify(options) === JSON.stringify(settings(project));
      const run = pipelineRun ?? (sameRecipe ? project.pipelineRun : undefined);
      const sample = retainedSample(project, run);
      const quarantinedSources = new Set(
        project.imports.filter(incompleteSource).map(({ id }) => id),
      );
      if (sameRecipe && !project.dirty && project.lastRun) {
        if (JSON.stringify(run) === JSON.stringify(project.pipelineRun))
          return publicProject(project);
        return storeProject(
          update(project, { pipelineRun: run, qaSample: sample }),
          project.snapshot,
        );
      }
      const signatures = new Map();
      const groups = groupLinks();
      const counts = { ...EMPTY_COUNTS };
      const quality = { ...QA_EMPTY, reworked: project.quality.reworked };
      const metrics = { preserved: 0, needsReview: 0, quarantined: 0 };
      const profile = createTextProfile();
      let processed = 0;
      const started = performance.now();
      await deletePrefix(db, "processed", prefix);
      try {
        for await (const raw of scan(db, "raw", { prefix: [projectId] })) {
          checkAbort(signal);
          const rows = raw.map((row) => derive(row, options, version));
          for (const [index, row] of rows.entries()) {
            if (quarantinedSources.has(raw[index].importId)) {
              row.quarantined = true;
              row.status = "invalid";
              row.value = null;
              row.issues.push("来源未完整导入，已隔离。请续导或重新导入完整文件。");
              metrics.quarantined += 1;
              continue;
            }
            if (!row.inputHash) continue;
            const entry = signatures.get(row.inputHash);
            if (!entry) {
              signatures.set(row.inputHash, {
                group: row.groupHash,
                canonical: row.value ? row.ordinal : undefined,
                output: row.value ? row.outputHash : undefined,
              });
              continue;
            }
            groups.link(entry.group, row.groupHash);
            if (!row.value) continue;
            if (!entry.canonical) {
              entry.canonical = row.ordinal;
              entry.output = row.outputHash;
            } else if (entry.output !== row.outputHash) {
              // Most inputs have one output. Only conflicting inputs need a variant index.
              entry.variants ??= new Map([[entry.output, entry.canonical]]);
              if (!entry.variants.has(row.outputHash)) {
                entry.variants.set(row.outputHash, row.ordinal);
              }
            }
          }
          await writeRecords(db, "processed", rows);
          processed += rows.length;
          progress({ phase: "clean", processed, total: project.rawCount, message: "规范化和校验" });
        }

        const cleaned = performance.now();
        processed = 0;
        for await (const rows of scan(db, "processed", { prefix })) {
          checkAbort(signal);
          // Raw and processed rows share stable, append-only ordinals, including
          // gaps left by rejected input. Read only one matching page at a time.
          const range = { after: rows[0].ordinal - 1, limit: rows.length };
          const prior = project.recipeVersion
            ? await readRecords(db, "processed", {
                prefix: [projectId, project.recipeVersion],
                ...range,
              })
            : [];
          const originals =
            !sameRecipe && prior.some((row) => row.review)
              ? await readRecords(db, "raw", { prefix: [projectId], ...range })
              : [];
          for (const [index, row] of rows.entries()) {
            row.splitGroup = groups.find(row.groupHash);
            assignDuplicateStatus(row, signatures.get(row.inputHash));
            const result = carryReview(
              prior[index],
              row,
              project,
              options,
              originals[index]?.original,
              metrics,
            );
            rows[index] = result;
            if (result.qa) quality[result.qa.decision] += 1;
            counts[result.status] += 1;
            addToTextProfile(profile, result, project.template);
          }
          await writeRecords(db, "processed", rows);
          processed += rows.length;
          progress({
            phase: "deduplicate",
            processed,
            total: project.rawCount,
            message: "合并来源与重复关系",
          });
        }
        checkAbort(signal);
        const lastRun = {
          ...metrics,
          processed,
          cleanMs: Math.round(cleaned - started),
          deduplicateMs: Math.round(performance.now() - cleaned),
          at: now(),
        };
        const history = {
          version,
          mapping: options.mapping,
          recipe: options.recipe,
          rows: project.rawCount,
          counts,
          createdAt: now(),
        };
        const next = update(project, {
          version,
          recipeVersion: version,
          dirty: false,
          mapping: options.mapping,
          recipe: options.recipe,
          recipeHistory: [...project.recipeHistory.slice(-19), history],
          lastRun,
          pipelineRun: run,
          quality,
          qaSample:
            sample && !metrics.needsReview && counts.approved === project.counts.approved
              ? { ...sample, version }
              : undefined,
          counts,
          profile: {
            ...profile,
            labels: Object.fromEntries(profile.labels),
          },
        });
        const result = await storeProject(next, project.snapshot);
        // Only one full processed revision is retained. The old recipe metadata stays available.
        for (const previous of project.recipeHistory) {
          await deletePrefix(db, "processed", [projectId, previous.version]).catch(() => {});
        }
        return result;
      } catch (error) {
        await deletePrefix(db, "processed", prefix).catch(() => {});
        throw error;
      }
    });
  }

  async function hydrate(db, project, rows) {
    if (!rows.length) return [];
    const originals = await transact(db, ["raw"], "readonly", ({ raw }) =>
      Promise.all(rows.map(({ ordinal }) => requestResult(raw.get([project.id, ordinal])))),
    );
    return rows.map((row, index) => ({
      ...readableRow(row),
      original: originals[index]?.original,
      suggestion: row.suggestion
        ? {
            ...row.suggestion,
            stale:
              row.suggestion.rubricVersion !== project.rubricVersion ||
              row.suggestion.revision !== row.revision ||
              project.dirty,
          }
        : undefined,
    }));
  }

  async function listRows({ projectId, view = "processed", status, query, after, limit }) {
    const db = await getDb();
    const project = await load(projectId);
    const allowedViews = ["raw", "processed", "rejected"];
    if (!allowedViews.includes(view)) throw issue("invalid_view", "记录视图无效。");
    const pageSize = asCount(limit, PAGE_SIZE, 100);
    const processed = view === "processed";
    const search = typeof query === "string" ? query.slice(0, 200).trim().toLowerCase() : "";
    const indexed = processed && STATUS.includes(status);
    const index = indexed ? "status" : undefined;
    const prefix = processed
      ? [projectId, project.recipeVersion, ...(indexed ? [status] : [])]
      : [projectId];
    const total = processed
      ? indexed
        ? project.counts[status]
        : Object.values(project.counts).reduce((sum, count) => sum + count, 0)
      : view === "raw"
        ? project.rawCount
        : project.rejectedCount;
    const rows = [];
    let more = false;
    let characters = 0;
    const options = { prefix, index, after: after ? asOrdinal(after) : 0 };
    outer: for await (const batch of scan(db, view, options)) {
      for (const row of batch) {
        const body = processed
          ? [row.input, row.target, row.rejectedText, ...row.issues].join("\n")
          : JSON.stringify(row.original ?? [row.reason, row.sample]);
        if (status === "aiError" && view === "processed" && !row.aiError) continue;
        if (search && ![row.source, body].some((field) => field?.toLowerCase().includes(search))) {
          continue;
        }
        if (
          rows.length === pageSize ||
          (rows.length && characters + body.length > PAGE_CHARACTERS)
        ) {
          more = true;
          break outer;
        }
        rows.push(row);
        characters += body.length;
      }
    }
    return {
      rows: processed ? await hydrate(db, project, rows) : rows.map(readableRow),
      next: more ? rows.at(-1).ordinal : null,
      total: search || status === "aiError" ? null : total,
    };
  }

  async function profileRows({ projectId, view = "raw", mapping, recipe }, { signal, progress }) {
    const db = await getDb();
    const project = await load(projectId);
    if (view !== "raw" && view !== "processed") {
      throw issue("invalid_view", "画像支持原始或清洗记录。");
    }
    if (view === "processed") requireCurrent(project);
    const options = settings(project, { mapping, recipe });
    const missing =
      view === "raw"
        ? mappedFields(project, options.mapping)
        : [
            { field: "input", column: "", count: 0 },
            { field: "target", column: "", count: 0 },
          ];
    if (view === "processed" && project.template === "preference") {
      missing.push({ field: "rejectedText", column: "", count: 0 });
    }
    const prefix = view === "raw" ? [projectId] : [projectId, project.recipeVersion];
    const profile = createTextProfile();
    let rows = 0;
    for await (const batch of scan(db, view, { prefix })) {
      checkAbort(signal);
      for (const row of batch) {
        if (row.ordinal >= project.nextOrdinal) break;
        const processed = view === "raw" ? processRow(row.original, options) : row;
        for (const field of missing) {
          let value = processed[field.field];
          if (view === "raw") {
            value = Object.hasOwn(row.original, field.column)
              ? row.original[field.column]
              : undefined;
          }
          if (isMissing(value)) field.count += 1;
        }
        addToTextProfile(profile, processed, project.template);
        rows += 1;
      }
      progress({
        phase: "profile",
        processed: rows,
        total: project.rawCount,
        message: "统计数据特征",
      });
      if (batch.at(-1).ordinal >= project.nextOrdinal) break;
    }
    checkAbort(signal);
    if ((await load(projectId)).snapshot !== project.snapshot) {
      throw issue("stale_profile", "项目已更新，请重新统计。");
    }
    return {
      ...profile,
      labels: orderedLabels(profile),
      missing: missing.sort((a, b) => b.count - a.count),
      rows,
      view,
    };
  }

  async function reviewRow({ projectId, rowId, decision, value, reason = "", revision, version }) {
    if (!["approved", "rejected", "pending"].includes(decision)) {
      throw issue("invalid_decision", "审核结论无效。");
    }
    return withProject(projectId, async () => {
      const project = await load(projectId);
      requireCurrent(project);
      const db = await getDb();
      const ordinal = asOrdinal(rowId);
      const key = [projectId, project.recipeVersion, ordinal];
      const row = await getRecord(db, "processed", key);
      if (!row) throw issue("missing_row", "找不到这条记录。");
      if (
        (revision !== undefined && row.revision !== revision) ||
        (version !== undefined && row.version !== version)
      ) {
        throw issue("stale_row", "记录已更新，请刷新后再审核。");
      }
      const parsed =
        value === undefined ? null : validateValue(value, settings(project), row.draft);
      const nextDraft = parsed ? parsed.draft : row.draft;
      const inputHash = parsed
        ? parsed.inputKey
          ? digestText(parsed.inputKey)
          : ""
        : row.inputHash;
      const invalidContextInputHash = row.invalidContextInputHash ?? row.inputHash;
      const unresolvedContext =
        row.issues.includes(INVALID_SFT_CONTEXT_ISSUE) &&
        !(parsed?.value && inputHash !== invalidContextInputHash);
      // Plain-text drafts omit tool metadata, so a source issue cannot be resolved by editing a draft.
      const blockedSource =
        row.quarantined ||
        hasUnsupportedSftToolMessages(row.issues) ||
        hasPipelineExclusion(row.issues);
      let issues = parsed?.issues ?? row.issues;
      if (blockedSource && parsed) issues = [...new Set([...row.issues, ...issues])];
      if (unresolvedContext && !issues.includes(INVALID_SFT_CONTEXT_ISSUE)) {
        issues = [...issues, INVALID_SFT_CONTEXT_ISSUE];
      }
      const draftValue = parsed ? parsed.value : row.value;
      const nextValue = unresolvedContext || blockedSource ? null : draftValue;
      if (decision === "approved" && !nextValue) {
        throw issue("row_invalid", issues.join(" ") || "请修复这条记录。");
      }
      const qa =
        row.qa?.decision === "fail" || parsed || decision !== "approved" ? undefined : row.qa;
      const next = {
        ...row,
        status: decision,
        value: nextValue,
        draft: nextDraft,
        issues,
        input: parsed?.input ?? row.input,
        target: parsed?.target ?? row.target,
        ...(parsed?.rejectedText === undefined ? {} : { rejectedText: parsed.rejectedText }),
        inputHash,
        invalidContextInputHash: unresolvedContext ? invalidContextInputHash : undefined,
        outputHash: parsed?.outputKey ? digestText(parsed.outputKey) : row.outputHash,
        revision: row.revision + 1,
        review: {
          decision,
          reason: typeof reason === "string" ? reason.slice(0, 1000).trim() : "",
          at: now(),
          rubricVersion: project.rubricVersion,
        },
        qa,
      };
      const counts = {
        ...project.counts,
        [row.status]: project.counts[row.status] - 1,
      };
      counts[decision] += 1;
      const quality = { ...project.quality };
      if (!qa && row.qa?.decision === "pass") quality.pass -= 1;
      if (!qa && row.qa?.decision === "fail") {
        quality.fail -= 1;
        if (decision === "approved") quality.reworked += 1;
      }
      const invalidateSample =
        row.status === "approved" || decision === "approved" || row.qa?.decision === "fail";
      const updated = update(project, {
        counts,
        quality,
        qaSample: invalidateSample ? undefined : project.qaSample,
      });
      await transact(db, ["processed", "projects"], "readwrite", async (stores) => {
        requireSnapshot(await requestResult(stores.projects.get(projectId)), project.snapshot);
        if (decision === "approved") {
          const duplicates = stores.processed.index("input");
          const prefix = [projectId, project.recipeVersion, inputHash];
          const doubleApproval = await new Promise((resolve, reject) => {
            const cursor = duplicates.openCursor(prefixRange(prefix));
            cursor.onerror = () => reject(cursor.error);
            cursor.onsuccess = () => {
              const match = cursor.result;
              if (!match) resolve(false);
              else if (match.value.ordinal !== ordinal && match.value.status === "approved")
                resolve(true);
              else match.continue();
            };
          });
          if (doubleApproval) {
            throw issue("duplicate_approval", "相同内容已有通过的记录。请先撤回另一条记录的审核。");
          }
        }
        stores.processed.put(next);
        stores.projects.put(updated);
      });
      return { row: (await hydrate(db, updated, [next]))[0], project: publicProject(updated) };
    });
  }

  async function generateSample(db, project, seed, count, stratify, signal) {
    const projectId = project.id;
    const strata = new Map();
    for await (const chunk of scan(db, "processed", {
      prefix: [projectId, project.recipeVersion, "approved"],
      index: "status",
      snapshot: project.snapshot,
      projectId,
    })) {
      checkAbort(signal);
      for (const row of chunk) {
        const name = stratify === "label" ? row.target : row.source;
        let stratum = strata.get(name);
        if (!stratum) {
          stratum = { eligible: 0, candidates: [] };
          strata.set(name, stratum);
        }
        stratum.eligible += 1;
        const { candidates } = stratum;
        const rank = hashString(JSON.stringify([seed, row.splitGroup, row.inputHash, row.ordinal]));
        if (candidates.length >= count && candidates.at(-1).rank <= rank) continue;
        // Store only ordinal keys. Large candidate texts stay in IndexedDB.
        const lower = candidates.findIndex((entry) => entry.rank > rank);
        const offset = lower === -1 ? candidates.length : lower;
        candidates.splice(offset, 0, { rank, ordinal: row.ordinal });
        if (candidates.length > count) candidates.pop();
      }
    }
    const sortedStrata = [...strata.entries()].sort(([a], [b]) => {
      const diff = hashString(JSON.stringify([seed, a])) - hashString(JSON.stringify([seed, b]));
      return diff || (a < b ? -1 : 1);
    });
    const sampled = [];
    const statistics = Object.fromEntries(
      sortedStrata.map(([name, { eligible }]) => [name, { eligible, sampled: 0 }]),
    );
    for (let index = 0; sampled.length < count && index < count; index += 1) {
      for (const [name, { candidates }] of sortedStrata) {
        if (!candidates[index]) continue;
        sampled.push({ ordinal: candidates[index].ordinal, stratum: name });
        statistics[name].sampled += 1;
        if (sampled.length === count) break;
      }
    }
    return {
      seed,
      stratify,
      limit: count,
      sampled,
      strata: sortedStrata.map(([name]) => ({ name, ...statistics[name] })),
      version: project.recipeVersion,
      // The sample timestamp also serves as the optimistic token for another tab.
      sampledAt: new Date(
        Math.max(Date.now(), (Date.parse(project.qaSample?.sampledAt) || 0) + 1),
      ).toISOString(),
    };
  }

  async function getSampleRows(db, project, sample) {
    return transact(db, ["processed"], "readonly", ({ processed }) =>
      Promise.all(
        sample.sampled.map(({ ordinal }) =>
          requestResult(processed.get([project.id, project.recipeVersion, ordinal])),
        ),
      ),
    );
  }

  function summarizeSample(sample, rows) {
    const statistics = Object.fromEntries(
      sample.strata.map(({ name, ...stratum }) => [
        name,
        { ...stratum, pass: 0, fail: 0, unaudited: 0 },
      ]),
    );
    for (const [index, { stratum }] of sample.sampled.entries()) {
      const decision = rows[index]?.qa?.decision ?? "unaudited";
      statistics[stratum][decision] += 1;
    }
    return {
      statistics,
      strata: sample.strata.map(({ name }) => ({ name, ...statistics[name] })),
      seed: sample.seed,
      stratify: sample.stratify,
      sampledAt: sample.sampledAt,
      count: sample.sampled.length,
    };
  }

  async function getSample(
    { projectId, seed = 42, limit, stratify, expectedSampledAt },
    { signal },
  ) {
    return withProject(projectId, async () => {
      const db = await getDb();
      let project = await load(projectId);
      requireCurrent(project);
      requireSample(project, expectedSampledAt);
      const count = asCount(limit, 20, ROW_LIMIT);
      const grouping =
        stratify === "label" || (stratify !== "source" && project.template === "classification")
          ? "label"
          : "source";
      let sample = project.qaSample;
      let rows;
      if (
        !sample ||
        sample.pass === undefined ||
        sample.version !== project.recipeVersion ||
        sample.seed !== seed ||
        sample.limit !== count ||
        sample.stratify !== grouping ||
        (!sample.sampled.length && project.counts.approved > 0)
      ) {
        sample = await generateSample(db, project, seed, count, grouping, signal);
        rows = await getSampleRows(db, project, sample);
        sample.pass = rows.filter((row) => row?.qa?.decision === "pass").length;
        const next = update(project, { qaSample: sample });
        await storeProject(next, project.snapshot);
        project = next;
      }
      rows ??= await getSampleRows(db, project, sample);
      return {
        rows: await hydrate(db, project, rows.filter(Boolean)),
        ...summarizeSample(sample, rows),
      };
    });
  }

  async function recordQa({
    projectId,
    rowId,
    decision,
    reason = "",
    revision,
    version,
    expectedSampledAt,
  }) {
    if (decision !== "pass" && decision !== "fail") throw issue("invalid_qa", "抽检结论无效。");
    return withProject(projectId, async () => {
      const project = await load(projectId);
      requireCurrent(project);
      const db = await getDb();
      const ordinal = asOrdinal(rowId);
      requireSample(project, expectedSampledAt, ordinal);
      const key = [projectId, project.recipeVersion, ordinal];
      const row = await getRecord(db, "processed", key);
      if (!row || row.status !== "approved") {
        throw issue("qa_requires_approval", "请从已通过审核的记录中抽检。");
      }
      if (
        (revision !== undefined && row.revision !== revision) ||
        (version !== undefined && row.version !== version)
      ) {
        throw issue("stale_row", "记录已更新，请重新打开抽检样本。");
      }
      const qa = {
        decision,
        reason: typeof reason === "string" ? reason.slice(0, 1000).trim() : "",
        at: now(),
      };
      const quality = { ...project.quality };
      if (row.qa) quality[row.qa.decision] -= 1;
      quality[decision] += 1;
      const counts = { ...project.counts };
      if (decision === "fail") {
        counts.approved -= 1;
        counts.pending += 1;
      }
      const next = {
        ...row,
        qa,
        revision: row.revision + 1,
        status: decision === "fail" ? "pending" : "approved",
      };
      const qaSample = project.qaSample;
      if (
        qaSample?.pass !== undefined &&
        qaSample.sampled.some((item) => item.ordinal === ordinal)
      ) {
        qaSample.pass += Number(decision === "pass") - Number(row.qa?.decision === "pass");
      }
      const updated = update(project, { quality, counts, qaSample });
      await transact(db, ["processed", "projects"], "readwrite", async (stores) => {
        requireSnapshot(await requestResult(stores.projects.get(projectId)), project.snapshot);
        stores.processed.put(next);
        stores.projects.put(updated);
      });
      return { row: (await hydrate(db, updated, [next]))[0], project: publicProject(updated) };
    });
  }

  const unfinished = (item) => item?.status === "pending" || item?.status === "failed";
  const aiLockName = (id) => `datablocks-training:${database ?? "default"}:ai:${id}`;

  async function loadAiJob(db, project, jobId) {
    const job = await getRecord(db, "aiJobs", [project.id, jobId]);
    if (
      !job ||
      job.version !== project.recipeVersion ||
      job.rubricVersion !== project.rubricVersion
    ) {
      throw issue("stale_ai_job", "该任务的配方或标注规则已变化，请重新选择范围。");
    }
    return job;
  }

  async function claimAiJob(jobId) {
    if (activeAiJobs.has(jobId)) return false;
    const locks = globalThis.navigator?.locks;
    if (!locks) {
      activeAiJobs.set(jobId, () => {});
      return true;
    }
    const claimed = Promise.withResolvers();
    const finished = Promise.withResolvers();
    void locks
      .request(aiLockName(jobId), { ifAvailable: true }, (lock) => {
        claimed.resolve(Boolean(lock));
        if (lock) {
          activeAiJobs.set(jobId, finished.resolve);
          return finished.promise;
        }
      })
      .catch(claimed.reject);
    return claimed.promise;
  }

  function releaseAiJob(jobId) {
    activeAiJobs.get(jobId)?.();
    activeAiJobs.delete(jobId);
  }

  async function selectAiRows({ projectId, rowIds, limit, startAfter, resumeJobId }) {
    const db = await getDb();
    const project = await load(projectId);
    const selection = {
      rows: [],
      version: project.recipeVersion,
      rubricVersion: project.rubricVersion,
      rubric: project.rubric,
      template: project.template,
      allowedLabels: project.allowedLabels,
    };
    if (project.template === "preference") return selection;
    requireCurrent(project);
    const count = asCount(limit, 20, ROW_LIMIT);
    const { rows } = selection;
    const safeOptions = { ...settings(project), forceRedaction: true };
    function select(row) {
      if (
        !row ||
        ["approved", "rejected", "duplicate"].includes(row.status) ||
        row.quarantined ||
        hasPipelineExclusion(row.issues) ||
        row.issues.includes(INVALID_SFT_CONTEXT_ISSUE) ||
        hasUnsupportedSftToolMessages(row.issues)
      ) {
        return;
      }
      const safe = validateValue(row.draft, safeOptions);
      if (!safe.input.trim()) return;
      const text =
        project.template === "sft" ? JSON.stringify(safe.draft.messages.slice(0, -1)) : safe.input;
      rows.push({
        id: row.id,
        rowId: row.id,
        revision: row.revision,
        version: row.version,
        rubricVersion: project.rubricVersion,
        text,
        draft: row.draft,
        targetText: safe.target,
        redactions: safe.redactions,
        previousError: row.aiError,
      });
    }
    if (resumeJobId) {
      const job = await loadAiJob(db, project, resumeJobId);
      rowIds = (Array.isArray(rowIds) ? rowIds : Object.keys(job.items)).filter((id) =>
        unfinished(job.items[id]),
      );
    }
    if (Array.isArray(rowIds)) {
      const ordinals = [...new Set(rowIds)].slice(0, count).map(asOrdinal);
      const selected = await transact(db, ["processed"], "readonly", ({ processed }) =>
        Promise.all(
          ordinals.map((ordinal) =>
            requestResult(processed.get([projectId, project.recipeVersion, ordinal])),
          ),
        ),
      );
      selected.forEach(select);
    } else {
      const prefix = [projectId, project.recipeVersion];
      outer: for await (const chunk of scan(db, "processed", { prefix, after: startAfter ?? 0 })) {
        for (const row of chunk) {
          select(row);
          if (rows.length === count) break outer;
        }
      }
    }
    return selection;
  }

  async function startAiJob({ projectId, model, rows, rowIds, resumeJobId }) {
    return withProject(projectId, async () => {
      const db = await getDb();
      const project = await load(projectId);
      requireAiTemplate(project);
      requireCurrent(project);
      const requested =
        rows?.slice(0, ROW_LIMIT) ?? (rowIds ?? []).slice(0, ROW_LIMIT).map((id) => ({ id }));
      if (!requested.length) throw issue("empty_ai_job", "当前没有可供试标的记录。");
      const items = Object.fromEntries(
        requested.map(({ rowId, id, revision }) => [
          String(asOrdinal(rowId ?? id)),
          { status: "pending", revision },
        ]),
      );
      const modelId = typeof model === "string" ? model.slice(0, 160) : "";
      const previous = resumeJobId ? await loadAiJob(db, project, resumeJobId) : null;
      if (
        previous &&
        (previous.model !== modelId ||
          Object.keys(items).some((id) => !unfinished(previous.items[id])))
      ) {
        throw issue("changed_ai_job", "任务剩余记录或模型已变化，请重新预览。");
      }
      const job = {
        ...(previous ?? {
          projectId,
          id: makeId(),
          model: modelId,
          version: project.recipeVersion,
          rubricVersion: project.rubricVersion,
          createdAt: now(),
        }),
        status: "running",
        items: { ...previous?.items, ...items },
        updatedAt: now(),
      };
      if (!(await claimAiJob(job.id))) throw issue("busy_ai_job", "该任务正在其他页面运行。");
      try {
        await writeRecords(db, "aiJobs", [job]);
      } catch (error) {
        releaseAiJob(job.id);
        throw error;
      }
      return job;
    });
  }

  async function getAiJobs({ projectId }) {
    const db = await getDb();
    await load(projectId);
    const held = new Set(
      (await globalThis.navigator?.locks?.query())?.held.map(({ name }) => name),
    );
    return transact(
      db,
      ["aiJobs"],
      "readonly",
      ({ aiJobs }) =>
        new Promise((resolve, reject) => {
          const cursor = aiJobs.index("created").openCursor(prefixRange([projectId]), "prev");
          const jobs = [];
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            const entry = cursor.result;
            if (!entry || jobs.length === 20) {
              resolve(jobs);
              return;
            }
            const job = entry.value;
            if (
              job.status === "running" &&
              !activeAiJobs.has(job.id) &&
              !held.has(aiLockName(job.id))
            )
              job.status = "interrupted";
            jobs.push(job);
            entry.continue();
          };
        }),
    );
  }

  async function finishAiJob({ projectId, jobId, status = "complete" }) {
    try {
      return await withProject(projectId, async () => {
        const db = await getDb();
        const job = await getRecord(db, "aiJobs", [projectId, jobId]);
        if (!job) return null;
        const remaining = status === "complete" && Object.values(job.items).some(unfinished);
        const finished = { ...job, status: remaining ? "paused" : status, updatedAt: now() };
        await writeRecords(db, "aiJobs", [finished]);
        return finished;
      });
    } finally {
      releaseAiJob(jobId);
    }
  }

  async function saveAiResult({
    projectId,
    rowId,
    revision,
    version,
    rubricVersion,
    suggestion,
    error,
    jobId,
    model,
    usage,
    estimatedCost,
  }) {
    return withProject(projectId, async () => {
      const db = await getDb();
      const project = await load(projectId);
      requireAiTemplate(project);
      const ordinal = asOrdinal(rowId);
      const row = await getRecord(db, "processed", [projectId, project.recipeVersion, ordinal]);
      const job = jobId ? await getRecord(db, "aiJobs", [projectId, jobId]) : null;
      const expectedRubricVersion = rubricVersion ?? job?.rubricVersion ?? project.rubricVersion;
      const stale =
        !row ||
        project.dirty ||
        row.version !== version ||
        row.revision !== revision ||
        project.rubricVersion !== expectedRubricVersion;
      const failure = typeof error === "string" ? error : error?.message;
      const recorded = now();
      if (!stale) {
        row.aiError = failure ? failure.slice(0, 1000) : undefined;
        if (suggestion) {
          row.suggestion = {
            ...suggestion,
            revision,
            rubricVersion: expectedRubricVersion,
            model: model ?? job?.model,
            at: recorded,
          };
        }
      }
      const aiUsage = { ...project.aiUsage };
      for (const key of ["inputTokens", "outputTokens", "totalTokens", "calls"]) {
        if (Number.isSafeInteger(usage?.[key]) && usage[key] >= 0) aiUsage[key] += usage[key];
      }
      if (usage && usage.calls === undefined) aiUsage.calls += 1;
      if (Number.isFinite(estimatedCost) && estimatedCost >= 0)
        aiUsage.estimatedCost += estimatedCost;
      const modelId = model ?? job?.model;
      const aiModels =
        modelId && (usage || suggestion)
          ? [...new Set([...(project.aiModels ?? []), modelId])].slice(-20)
          : project.aiModels;
      const updated = update(project, { aiUsage, aiModels });
      const nextJob = job && {
        ...job,
        updatedAt: recorded,
        items: {
          ...job.items,
          [rowId]: { status: stale ? "stale" : failure ? "failed" : "complete", revision },
        },
      };
      await transact(db, ["processed", "projects", "aiJobs"], "readwrite", (stores) => {
        if (!stale) stores.processed.put(row);
        stores.projects.put(updated);
        if (nextJob) stores.aiJobs.put(nextJob);
      });
      return {
        stale,
        row: stale ? undefined : (await hydrate(db, updated, [row]))[0],
        project: publicProject(updated),
      };
    });
  }

  const assignment = (group, seed, validationPercent) =>
    (hashString(JSON.stringify([seed, group])) / 0x100000000) * 100 < validationPercent
      ? "validation"
      : "train";

  async function exportInfo(
    { projectId, seed = 42, validationPercent = 10, holdoutFile },
    { signal },
  ) {
    await projectQueues.get(projectLock(projectId))?.catch(() => {});
    const db = await getDb();
    const project = await load(projectId);
    const isolateSft = project.template === "sft";
    if (holdoutFile != null && !isolateSft) {
      throw issue("unsupported_holdout_template", "评测留出集匹配适用于文本 SFT 项目。");
    }
    requireCurrent(project);
    const percent = Number(validationPercent);
    if (!Number.isFinite(percent) || percent < 0 || percent >= 100) {
      throw issue("invalid_split", "验证集占比应大于或等于 0% 且小于 100%。");
    }
    const actualSeed = typeof seed === "string" ? seed.slice(0, 100) : seed;
    if (!(typeof actualSeed === "string" || Number.isFinite(actualSeed))) {
      throw issue("invalid_seed", "请提供有效的切分种子。");
    }

    const holdout =
      holdoutFile == null ? null : await readEvaluationHoldout(holdoutFile, { signal });
    const policy = isolateSft ? "source-and-supervised-prompt-v1" : "source-and-exact-input-v1";
    const readApproved = () =>
      scan(db, "processed", {
        prefix: [projectId, project.recipeVersion, "approved"],
        index: "status",
        snapshot: project.snapshot,
        projectId,
      });
    const { counts, resolveGroup, excluded } = await approvedSplitGroups(
      readApproved,
      isolateSft,
      signal,
      holdout,
    );
    checkAbort(signal);
    const sample = project.qaSample?.pass === undefined ? undefined : project.qaSample;
    const sampledRows = sample ? await getSampleRows(db, project, sample) : [];
    const minPass = project.pipelineRun?.quality?.minPass ?? 0;
    const deliveryPass = sampledRows.filter(
      (row) =>
        row?.status === "approved" && row.qa?.decision === "pass" && !excluded?.has(row.ordinal),
    ).length;
    if (deliveryPass < minPass) {
      throw issue(
        "qa_required",
        `当前交付范围内抽检通过 ${deliveryPass} 条，管线要求至少通过 ${minPass} 条。请先完成抽样质检。`,
      );
    }
    let train = 0;
    let validation = 0;
    for (const [group, count] of counts) {
      if (assignment(group, actualSeed, percent) === "train") train += count;
      else validation += count;
    }

    let forcedTrain;
    if (train === 0 && counts.size > 0) {
      for (const group of counts.keys()) {
        if (!forcedTrain || group < forcedTrain) forcedTrain = group;
      }
      const moved = counts.get(forcedTrain);
      train += moved;
      validation -= moved;
    }
    while (exportSessions.size >= 10) {
      exportSessions.delete(exportSessions.keys().next().value);
    }
    const snapshot = makeId();
    exportSessions.set(snapshot, {
      projectId,
      stamp: project.snapshot,
      version: project.recipeVersion,
      seed: actualSeed,
      validationPercent: percent,
      forcedTrain,
      resolveGroup,
      excluded,
    });
    return {
      snapshot,
      project: publicProject(project),
      split: {
        policy,
        seed: actualSeed,
        validationPercent: percent,
        train,
        validation,
        groups: counts.size,
      },
      quality: {
        ...project.quality,
        deliveryPass,
        sample: sample ? summarizeSample(sample, sampledRows) : undefined,
      },
      ...(holdout ? { holdout: { ...holdout.summary, excludedRows: excluded.size } } : {}),
    };
  }

  async function exportPage({ projectId, snapshot, split, after, limit }, { signal }) {
    const session = exportSessions.get(snapshot);
    if (!session || session.projectId !== projectId) {
      throw issue("stale_export", "导出快照已失效，请重新生成导出。");
    }
    if (split !== "train" && split !== "validation") {
      throw issue("invalid_split", "导出分区无效。");
    }
    const pageSize = asCount(limit, 200, 500);
    const db = await getDb();
    let characters = 0;
    let cursor = after ? asOrdinal(after) : 0;
    const lines = [];
    for await (const rows of scan(db, "processed", {
      prefix: [projectId, session.version, "approved"],
      index: "status",
      snapshot: session.stamp,
      projectId,
      after: cursor,
    })) {
      checkAbort(signal);
      for (const row of rows) {
        if (session.excluded?.has(row.ordinal)) {
          cursor = row.ordinal;
          continue;
        }
        const group = session.resolveGroup?.(row.splitGroup) ?? row.splitGroup;
        const partition =
          group === session.forcedTrain
            ? "train"
            : assignment(group, session.seed, session.validationPercent);
        if (partition === split && row.value) {
          const line = JSON.stringify(row.value);
          if (lines.length && characters + line.length > PAGE_CHARACTERS) {
            return { lines, next: cursor };
          }
          lines.push(line);
          characters += line.length + 1;
        }
        cursor = row.ordinal;
        if (lines.length >= pageSize) return { lines, next: cursor };
      }
    }
    return { lines, next: null };
  }

  const actions = {
    async listProjects() {
      const db = await getDb();
      const all = await transact(db, ["projects"], "readonly", ({ projects }) =>
        requestResult(projects.getAll()),
      );
      return all.map(publicProject).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async createProject({ name, template }) {
      if (!["sft", "classification", "preference"].includes(template)) {
        throw issue("invalid_template", "请选择 SFT 对话、文本分类或偏好对模板。");
      }
      if (typeof name !== "string" || !name.trim()) {
        throw issue("invalid_name", "请输入项目名称。");
      }
      return storeProject(initialProject(name.trim().slice(0, 120), template));
    },
    async getProject({ projectId }) {
      return publicProject(await load(projectId));
    },
    updateProject,
    importFile,
    previewRecipe,
    applyRecipe,
    listRows,
    profile: profileRows,
    reviewRow,
    getSample,
    recordQa,
    selectAiRows,
    startAiJob,
    getAiJobs,
    finishAiJob,
    saveAiResult,
    exportInfo,
    exportPage,
  };

  async function run(action, payload = {}, { signal, progress = () => {} } = {}) {
    if (!Object.hasOwn(actions, action)) throw issue("invalid_action", "操作不可用。");
    checkAbort(signal);
    return actions[action](payload, { signal, progress });
  }

  return { run };
}

function attachWorker(worker) {
  const engine = createTrainingEngine();
  const jobs = new Map();
  worker.onmessage = async ({ data }) => {
    if (!data || !["string", "number"].includes(typeof data.id)) return;
    const { id, action, payload } = data;
    if (action === "cancel") {
      const job = jobs.get(payload?.jobId);
      job?.abort();
      worker.postMessage({ id, result: Boolean(job) });
      return;
    }
    const controller = new AbortController();
    jobs.set(id, controller);
    try {
      const result = await engine.run(action, payload, {
        signal: controller.signal,
        progress(progress) {
          worker.postMessage({ id, progress });
        },
      });
      worker.postMessage({ id, result });
    } catch (error) {
      let code = error.code || "storage_error";
      let message = error.message || "本地数据处理失败。";
      if (controller.signal.aborted) {
        code = "aborted";
        message = "操作已暂停。";
      } else if (error.name === "QuotaExceededError") {
        code = "quota_exceeded";
        message = "浏览器存储空间不足。已提交的数据仍然保留。";
      }
      worker.postMessage({ id, error: { code, message } });
    } finally {
      jobs.delete(id);
    }
  };
}

if (typeof self !== "undefined" && typeof self.postMessage === "function" && !self.document) {
  attachWorker(self);
}
