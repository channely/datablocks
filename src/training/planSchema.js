// Shared by the browser and the gateway. Only declarative, bounded settings can
// enter the graph from a generated plan. There are no ids, edges, URLs or code.
export const MAX_INSTRUCTION = 1200;
export const MAX_PLAN_STEPS = 12;
export const CLEAN_FIELDS = ["trim", "normalizeUnicode", "normalizeNewlines"];
export const MASK_FIELDS = ["redactEmail", "redactPhone", "redactIpv4", "redactCredentials"];
const matches = ["includes", "excludes", "startsWith", "endsWith"];
const settings = {
  minLength: [0, 100_000, "最短字符数"],
  maxLength: [0, 1_000_000, "最长字符数"],
  sampleSize: [1, 200, "抽检条数"],
  validationPercent: [0, 99, "验证集比例"],
};

function onlyFields(value, keys) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((field) => !keys.includes(field))
  ) {
    throw new Error("草案包含不支持的配置。");
  }
}

function literal(value, allowEmpty = false) {
  return typeof value === "string" && (allowEmpty || value.length > 0) && value.length <= 1024;
}

function checkStep(step) {
  switch (step?.type) {
    case "clean":
    case "mask": {
      const flags = step.type === "clean" ? CLEAN_FIELDS : MASK_FIELDS;
      onlyFields(step, ["type", ...flags]);
      if (
        !flags.every((field) => typeof step[field] === "boolean") ||
        !flags.some((field) => step[field])
      ) {
        throw new Error("清洗或脱敏步骤缺少明确的处理选项。");
      }
      break;
    }
    case "replace":
      onlyFields(step, ["type", "find", "replace"]);
      if (!literal(step.find) || !literal(step.replace, true)) {
        throw new Error("请指定查找和替换文本，每段最多 1024 字。");
      }
      break;
    case "filter":
      onlyFields(step, ["type", "match", "text"]);
      if (!matches.includes(step.match) || !literal(step.text)) {
        throw new Error("请指定筛选方式和 1–1024 字的关键词。");
      }
      break;
    default:
      throw new Error("草案包含不支持的步骤。");
  }
}

export function validatePlan(plan) {
  onlyFields(plan, ["operations", "ai", ...Object.keys(settings)]);
  if (!Array.isArray(plan.operations) || plan.operations.length > MAX_PLAN_STEPS) {
    throw new Error(`一次最多生成 ${MAX_PLAN_STEPS} 个预处理步骤。`);
  }
  plan.operations.forEach(checkStep);
  for (const [field, [min, max, label]] of Object.entries(settings)) {
    if (!Object.hasOwn(plan, field)) continue;
    const value = plan[field];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${label}应为 ${min}–${max} 的整数。`);
    }
  }
  if (plan.maxLength && plan.minLength > plan.maxLength) {
    throw new Error("最短字符数超过了最长字符数。");
  }
  if (Object.hasOwn(plan, "ai") && typeof plan.ai !== "boolean") {
    throw new Error("试标选项无效。");
  }
  if (!plan.operations.length && Object.keys(plan).length === 1) {
    throw new Error("请具体描述需要的清洗、筛选、抽检或切分规则。");
  }
  return plan;
}
