import { MAX_INSTRUCTION, validatePlan } from "./planSchema.js";

const matchLabels = {
  includes: "包含",
  excludes: "不包含",
  startsWith: "以此开头",
  endsWith: "以此结尾",
};

const protectedFields = {
  redactEmail: /(?:邮箱|邮件|e-?mails?)/i,
  redactPhone: /(?:手机|电话|phones?|mobile)/i,
  redactIpv4: /\bIP(?:v4)?\b/i,
  redactCredentials: /(?:密钥|凭据|密码|令牌|credential|token|password|api[ -]?key)/i,
};

function maskStep(clause) {
  const fields = Object.entries(protectedFields).map(([name, pattern]) => [
    name,
    pattern.test(clause),
  ]);
  const all = fields.every(([, enabled]) => !enabled);
  const generic =
    /^(?:请|先|全部|默认|隐私|敏感信息|清洗(?:并)?|精确去重、|去重、)*(?:脱敏|遮盖|掩码|打码|mask|redact|anonymi[sz]e)(?:\s*(?:所有|全部|隐私|敏感信息|all|pii))*$/i;
  const unsupported = /身份证|姓名|地址|银行卡|护照|ipv6|\b(?:names?|address|ssn|passport)\b/i;
  if (
    (all && !generic.test(clause)) ||
    unsupported.test(clause.replace(/(?:IP(?:v4)?|邮箱|邮件|e-?mail)\s*(?:地址|address)/gi, ""))
  ) {
    throw new Error("请指定支持的脱敏目标，如邮箱、手机号、IPv4 或显式凭据。");
  }
  return {
    type: "mask",
    ...Object.fromEntries(fields.map(([name, enabled]) => [name, all || enabled])),
  };
}

function cleanStep(clause) {
  const trim = /(?:首尾|空白|空格|trim)/i.test(clause);
  const normalizeUnicode = /(?:unicode|nfc)/i.test(clause);
  const normalizeNewlines = /(?:换行|newlines?|line endings?)/i.test(clause);
  const all = !trim && !normalizeUnicode && !normalizeNewlines;
  return {
    type: "clean",
    trim: all || trim,
    normalizeUnicode: all || normalizeUnicode,
    normalizeNewlines: all || normalizeNewlines,
  };
}

function filterMatch(clause) {
  const prefix = /(?:开头|前缀|starts? with|prefix)/i.test(clause);
  const suffix = /(?:结尾|后缀|ends? with|suffix)/i.test(clause);
  const exclude = /(?:不以|不含|不包含|排除|过滤掉|剔除|去掉|exclude|remove|without)/i.test(clause);
  if ((prefix || suffix) && exclude) throw new Error("暂不支持按前缀或后缀排除记录。");
  if (prefix) return "startsWith";
  if (suffix) return "endsWith";
  if (exclude) return "excludes";
  if (/(?:筛选|包含|含有|保留|include|contain|keep)/i.test(clause)) return "includes";
  return null;
}

function setNumber(plan, field, value) {
  if (plan[field] !== undefined && plan[field] !== value) {
    throw new Error("同一参数指定了不同的值，请保留一个。");
  }
  plan[field] = value;
}

function settings(clause, plan) {
  const range =
    /(?:长度|length)\s*(?:为|从|在|between)?\s*(\d+)\s*(?:-|–|至|到|~|and)\s*(\d+)/i.exec(clause);
  if (range) {
    setNumber(plan, "minLength", Number(range[1]));
    setNumber(plan, "maxLength", Number(range[2]));
    return true;
  }
  const minimum =
    /(?:最短|至少|不少于|不低于|长度\s*≥|长度\s*>=|min(?:imum)?(?: length)?|at least)\s*(\d+)/i.exec(
      clause,
    );
  const maximum =
    /(?:最长|最多|不超过|至多|长度\s*≤|长度\s*<=|max(?:imum)?(?: length)?|at most)\s*(\d+)/i.exec(
      clause,
    );
  const sample = /(?:抽查|抽检|抽样|sample|audit)\s*(\d+)(?!\d|\s*[%％])/i.exec(clause);
  const split =
    /(?:验证|留出|validation|hold\s*out|val split)/i.test(clause) && /(\d+)\s*[%％]/.exec(clause);
  if (minimum) setNumber(plan, "minLength", Number(minimum[1]));
  if (maximum) setNumber(plan, "maxLength", Number(maximum[1]));
  if (sample) setNumber(plan, "sampleSize", Number(sample[1]));
  if (split) setNumber(plan, "validationPercent", Number(split[1]));
  return Boolean(minimum || maximum || sample || split);
}

function parseClause(clause, literals, plan) {
  // A quoted literal is removed before scanning for verbs and parameters. This
  // preserves punctuation and avoids interpreting a filter term as an instruction.
  const terms = Array.from(clause.matchAll(/\uE000(\d+)\uE000/g), (entry) => literals[entry[1]]);
  const words = clause.replaceAll(/\uE000\d+\uE000/g, " ").trim();
  if (/(?:不要|禁止|不需要|无需|不做|不清洗|不脱敏|不启用|don't|do not|skip)/i.test(words)) {
    if (
      /^(?:不要|禁止|不需要|无需|不做|不启用|don't|do not|skip)\s*(?:启用|使用|添加)?\s*(?:AI|百炼)(?:辅助)?(?:预)?(?:标注|试标| labeling)?$/i.test(
        words,
      )
    ) {
      plan.ai = false;
      return;
    }
    throw new Error("请直接描述要执行的处理步骤。要排除某个词，请用「排除 + 引号内的词」。");
  }

  if (terms.length) {
    const match = filterMatch(words);
    if (terms.length === 2 && /(?:替换|改为|改成|换成|replace)/i.test(words)) {
      plan.operations.push({ type: "replace", find: terms[0], replace: terms[1] });
    } else if (terms.length === 1 && match) {
      plan.operations.push({ type: "filter", match, text: terms[0] });
    } else {
      throw new Error("筛选需要一个引号内的词，替换需要分别用引号标出原文和新文本。");
    }
    return;
  }
  if (/[-−]\s*\d|\d\.\d/.test(words.replace(/\d\s*-\s*\d/, ""))) {
    throw new Error("长度、抽检条数和验证百分比请填写非负整数。");
  }
  const hasSettings = settings(words, plan);
  const cleanAt = words.search(/(?:清洗|规范化|标准化|首尾|换行|trim|clean|normali[sz]e|NFC)/i);
  const maskAt = words.search(/(?:脱敏|遮盖|掩码|隐去|打码|mask|redact|anonymi[sz]e)/i);
  const ai = /(?:AI|百炼|model)\s*(?:辅助|自动)?(?:预)?(?:标注|试标|打标|label|annotat)/i.test(
    words,
  );
  if (ai) plan.ai = true;
  if (cleanAt >= 0 && (maskAt < 0 || cleanAt < maskAt)) plan.operations.push(cleanStep(words));
  if (maskAt >= 0) plan.operations.push(maskStep(words));
  if (cleanAt > maskAt && maskAt >= 0) plan.operations.push(cleanStep(words));
  if (hasSettings || cleanAt >= 0 || maskAt >= 0 || ai) return;
  if (/^(?:精确去重|去重|人工审核|人工复核|dedup(?:licate)?|human review)$/i.test(words)) return;
  throw new Error("无法识别「" + words.slice(0, 45) + "」。请参考示例分句描述，关键词用引号括起。");
}

export function parsePlan(instruction) {
  if (
    !instruction.trim() ||
    instruction.length > MAX_INSTRUCTION ||
    instruction.includes("\uE000")
  ) {
    throw new Error("请输入 1–" + MAX_INSTRUCTION + " 字的管线要求。");
  }
  const literals = [];
  const masked = instruction.replace(/“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|'[^']*'/gu, (text) => {
    literals.push(text.slice(1, -1));
    return "\uE000" + (literals.length - 1) + "\uE000";
  });
  const plan = { operations: [] };
  const parts = masked.split(
    /[,，。；;\n→]|(?:接着|然后|随后|再(?=清洗|脱敏|替换|排除|保留|抽检))|\bthen\b/iu,
  );
  for (const part of parts) {
    const clause = part
      .trim()
      .replace(/\.$/, "")
      .replace(/^(?:再|并且|并|and\b)\s*/i, "");
    if (clause) parseClause(clause, literals, plan);
  }
  return validatePlan(plan);
}

function formatStep(step) {
  switch (step.type) {
    case "clean":
      return (
        "清洗 · " +
        [
          step.trim && "首尾空白",
          step.normalizeUnicode && "Unicode 规范化",
          step.normalizeNewlines && "统一换行",
        ]
          .filter(Boolean)
          .join("、")
      );
    case "mask":
      return (
        "脱敏 · " +
        [
          step.redactEmail && "邮箱",
          step.redactPhone && "手机号",
          step.redactIpv4 && "IPv4",
          step.redactCredentials && "显式凭据",
        ]
          .filter(Boolean)
          .join("、")
      );
    case "replace":
      return "替换 · " + JSON.stringify(step.find) + " → " + JSON.stringify(step.replace);
    case "filter":
      return "仅保留 · " + matchLabels[step.match] + " " + JSON.stringify(step.text);
  }
}

export function describePlan(plan) {
  const steps = plan.operations.map(formatStep);
  if (plan.minLength !== undefined) steps.push("最短字符数 · " + (plan.minLength || "不限"));
  if (plan.maxLength !== undefined) steps.push("最长字符数 · " + (plan.maxLength || "不限"));
  if (plan.ai !== undefined)
    steps.push(plan.ai ? "加入百炼试标步骤，需人工确认发送" : "跳过百炼试标");
  if (plan.sampleSize !== undefined) steps.push("抽样质检 · " + plan.sampleSize + " 条");
  if (plan.validationPercent !== undefined) steps.push("验证集 · " + plan.validationPercent + "%");
  return steps;
}
