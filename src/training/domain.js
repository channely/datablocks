export const DEFAULT_TEMPLATE = "sft";
export const INVALID_SFT_CONTEXT_ISSUE = "可选上下文必须为文本。";
export const MISSING_PREFERENCE_CHOSEN_ISSUE = "偏好数据缺少优选答案。";
export const MISSING_PREFERENCE_REJECTED_ISSUE = "偏好数据缺少对照答案。";

export const DEFAULT_MAPPING = Object.freeze({
  user: "user",
  context: "",
  assistant: "assistant",
  system: "system",
  messages: "messages",
  text: "text",
  label: "label",
  group: "source",
});

const PREFERENCE_MAPPING = Object.freeze({
  prompt: "prompt",
  chosen: "chosen",
  rejected: "rejected",
  group: "source",
});

export const DEFAULT_RECIPE = Object.freeze({
  trim: true,
  normalizeUnicode: true,
  normalizeNewlines: true,
  redactEmail: false,
  redactPhone: false,
  redactIpv4: false,
  redactCredentials: false,
  minLength: 0,
  maxLength: 0,
});

export const DEFAULT_RUBRIC = Object.freeze({
  sft: "根据用户问题给出准确、简明、可执行的回复。保留已知事实，信息不足时说明缺失条件，避免编造政策或承诺。",
  classification:
    "根据文本的主要意图选一个标签。遇到信息不足或多个标签都适用的情况，说明原因并交给人工复核。",
  preference: "核对两条答案是否回答同一问题，并将更准确、完整且符合任务要求的答案列为优选。",
});

const FIELD_ALIASES = {
  user: ["prompt", "question", "instruction", "input", "问题", "指令", "输入"],
  assistant: ["response", "answer", "completion", "output", "回复", "回答", "输出"],
  system: ["system_prompt", "系统提示"],
  messages: ["conversation", "conversations", "对话", "消息"],
  text: ["content", "input", "prompt", "question", "文本", "内容", "输入", "问题"],
  label: ["category", "class", "target", "标签", "分类", "类别"],
  prompt: ["instruction", "input", "question", "提示", "指令", "问题"],
  chosen: ["preferred", "chosen_response", "preferred_response", "优选", "优选答案"],
  rejected: ["dispreferred", "rejected_response", "对照", "对照答案"],
  group: ["source_id", "source_group", "group", "thread_id", "document_id", "来源", "来源组"],
};

const SFT_FIELDS = new Set(["user", "assistant", "system", "messages", "group"]);
const CLASSIFICATION_FIELDS = new Set(["text", "label", "group"]);
const PREFERENCE_FIELDS = new Set(["prompt", "chosen", "rejected", "group"]);

function mappingDefaults(template) {
  return template === "preference" ? PREFERENCE_MAPPING : DEFAULT_MAPPING;
}

export function defaultMapping(template = DEFAULT_TEMPLATE, columns = []) {
  const defaults = mappingDefaults(template);
  if (columns.length === 0) return { ...defaults };

  const byName = new Map(columns.map((column) => [column.trim().toLowerCase(), column]));
  const fields =
    template === "classification"
      ? CLASSIFICATION_FIELDS
      : template === "preference"
        ? PREFERENCE_FIELDS
        : SFT_FIELDS;
  const mapping = Object.fromEntries(
    Object.entries(defaults).map(([field, name]) => {
      if (!fields.has(field)) return [field, ""];
      const aliases = [name, ...FIELD_ALIASES[field]];
      const matched = aliases.find((alias) => byName.has(alias));
      return [field, matched ? byName.get(matched) : ""];
    }),
  );
  // The input column otherwise remains eligible to be the primary user prompt.
  if (
    fields === SFT_FIELDS &&
    mapping.user === byName.get("instruction") &&
    mapping.assistant === byName.get("output")
  ) {
    mapping.context = byName.get("input") ?? "";
  }
  return mapping;
}

const EMAIL_PATTERN = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/giu;
const PHONE_PATTERN = /(?<![a-z0-9_])(?:\+86[ -]?)?1[3-9][0-9]{9}(?![a-z0-9_])/giu;
const IPV4_PATTERN = /(?<![a-z0-9_.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![a-z0-9_]|\.[a-z0-9])/giu;
const CREDENTIAL_LABEL = String.raw`(?:api[-_ ]?key|x-api-key|(?:access|refresh)[-_ ]?token|client[-_ ]?secret|secret[-_ ]?key|password|passwd|(?:openai|dashscope|anthropic)_api_key)`;
const CREDENTIAL_VALUE = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|[^\s"'\x60,;，；。()\[\]{}<>|&、]+`;
const CREDENTIAL_PATTERN = new RegExp(
  String.raw`(?<![a-z0-9_.-])(?<prefix>(?<authQuote>["']?)authorization\k<authQuote>[ \t]*:[ \t]*(?<scheme>bearer[ \t]+)?|(?<labelQuote>["']?)${CREDENTIAL_LABEL}\k<labelQuote>[ \t]*[:=][ \t]*)(?<value>${CREDENTIAL_VALUE})`,
  "giu",
);
const CREDENTIAL_MARKER = "[凭据]";
const emptyRedactions = () => ({ email: 0, phone: 0, ipv4: 0, credentials: 0 });

function normalizeText(value, recipe) {
  if (typeof value !== "string") return "";
  let text = value;
  if (recipe.normalizeUnicode) text = text.normalize("NFC");
  if (recipe.normalizeNewlines) text = text.replace(/\r\n?/gu, "\n");
  if (recipe.trim) text = text.trim();
  return text;
}

function maskCredentials(text, redactions) {
  return text.replace(CREDENTIAL_PATTERN, (match, ...captures) => {
    const { prefix, authQuote, scheme, value } = captures.at(-1);
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
    const punctuation = quote ? "" : (value.match(/[.!?]+$/u)?.[0] ?? "");
    let token = value.slice(quote.length, value.length - quote.length - punctuation.length);
    let innerScheme = "";
    if (authQuote !== undefined && !scheme) {
      innerScheme = quote ? (token.match(/^[ \t]*bearer[ \t]+/iu)?.[0] ?? "") : "";
      if (!innerScheme) return match;
      token = token.slice(innerScheme.length);
    }
    if (!token.trim() || token === CREDENTIAL_MARKER) return match;
    redactions.credentials += 1;
    return `${prefix}${quote}${innerScheme}${CREDENTIAL_MARKER}${quote}${punctuation}`;
  });
}

function redactText(text, recipe, redactions) {
  if (recipe.redactCredentials) text = maskCredentials(text, redactions);
  if (recipe.redactEmail && text.includes("@")) {
    text = text.replace(EMAIL_PATTERN, () => {
      redactions.email += 1;
      return "[邮箱]";
    });
  }
  if (recipe.redactPhone) {
    text = text.replace(PHONE_PATTERN, () => {
      redactions.phone += 1;
      return "[手机号]";
    });
  }
  if (recipe.redactIpv4) {
    text = text.replace(IPV4_PATTERN, (address) => {
      const octets = address.split(".");
      if (octets.some((octet) => Number(octet) > 255 || (octet.length > 1 && octet[0] === "0"))) {
        return address;
      }
      redactions.ipv4 += 1;
      return "[IPv4]";
    });
  }
  return text;
}

const FILTER_ISSUE = "输入未通过管线筛选，请检查筛选条件并重新运行。";
const EXPANSION_ISSUE = "替换后的单条记录增量超过 1048576 个字符，请缩短替换文本。";
const SEND_MASKS = Object.freeze({
  redactEmail: true,
  redactPhone: true,
  redactIpv4: true,
  redactCredentials: true,
});

export function hasPipelineExclusion(issues) {
  return (
    Array.isArray(issues) && (issues.includes(FILTER_ISSUE) || issues.includes(EXPANSION_ISSUE))
  );
}

const filters = new Map([
  ["includes", (input, text) => input.includes(text)],
  ["excludes", (input, text) => !input.includes(text)],
  ["startsWith", (input, text) => input.startsWith(text)],
  ["endsWith", (input, text) => input.endsWith(text)],
]);

function validOperand(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024;
}

function validOperation(operation) {
  switch (operation?.type) {
    case "replace":
      return (
        validOperand(operation.find) &&
        typeof operation.replace === "string" &&
        operation.replace.length <= 1024
      );
    case "filter":
      return filters.has(operation.match) && validOperand(operation.text);
    case "clean":
    case "mask":
      return true;
    default:
      return false;
  }
}

function withContext(text, context) {
  return context?.trim() && text.trim() ? `${text}\n\n${context}` : text;
}

// Keep a single expansion budget for the entire row, including all conversation turns.
function createCleaner(recipe, redactions, issues, { previous, review, forceRedaction }) {
  const { operations } = recipe;
  if (operations == null) {
    return (value, { context, labelRule } = {}) => {
      const counts = labelRule ? emptyRedactions() : redactions;
      const text = redactText(normalizeText(value, recipe), recipe, counts);
      if (typeof context !== "string") return text;
      return withContext(text, redactText(normalizeText(context, recipe), recipe, counts));
    };
  }
  if (!Array.isArray(operations) || operations.length > 64 || !operations.every(validOperation)) {
    throw new Error("管线包含无效的文本处理规则，请检查筛选与替换节点。");
  }
  let remaining = 1024 * 1024;
  function transform(text, operation, counts, label) {
    if (operation.type === "clean") return normalizeText(text, operation);
    if (operation.type === "mask") return redactText(text, operation, counts);
    // A review edits the transformed draft. Replaying replacements could change it again.
    if (operation.type !== "replace" || label || review || remaining < 0) return text;
    const { find, replace } = operation;
    const growth = replace.length - find.length;
    if (growth > 0) {
      for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + find.length)) {
        remaining -= growth;
        if (remaining < 0) {
          issues.push(EXPANSION_ISSUE);
          return text;
        }
      }
    }
    // A callback ensures that user-supplied $&, $' and similar strings are literal.
    return text.replaceAll(find, () => replace);
  }
  return (value, { input, context, prior, label, labelRule } = {}) => {
    let text = typeof value === "string" ? value : "";
    const counts = labelRule ? emptyRedactions() : redactions;
    if (forceRedaction) return redactText(text, recipe, counts);
    if (review && !labelRule && (!previous || prior === text)) return text;
    const checkFilters = input && (!review || prior !== undefined);
    let extra = typeof context === "string" ? context : "";
    for (const operation of operations) {
      if (operation.type === "filter") {
        if (
          checkFilters &&
          !issues.includes(FILTER_ISSUE) &&
          !filters.get(operation.match)(withContext(text, extra), operation.text)
        ) {
          issues.push(FILTER_ISSUE);
        }
        continue;
      }
      text = transform(text, operation, counts, label);
      if (extra) extra = transform(extra, operation, counts, false);
    }
    return withContext(text, extra);
  };
}

function getField(row, name) {
  return name && Object.hasOwn(row, name) ? row[name] : undefined;
}

function checkInputLength(length, { minLength, maxLength }, issues) {
  if (Number.isSafeInteger(minLength) && minLength > 0 && length < minLength) {
    issues.push(`清洗后输入长度为 ${length}，短于下限 ${minLength}。`);
  }
  if (Number.isSafeInteger(maxLength) && maxLength > 0 && length > maxLength) {
    issues.push(`清洗后输入长度为 ${length}，超过上限 ${maxLength}。`);
  }
}

function readMessages(row, mapping, issues) {
  let messages = getField(row, mapping.messages);
  if (
    (messages == null || messages === "") &&
    typeof mapping.messages === "string" &&
    mapping.messages.trim().toLowerCase() === DEFAULT_MAPPING.messages
  ) {
    const alternate = Object.keys(row).find(
      (field) => field.trim().toLowerCase() === "conversations",
    );
    messages = getField(row, alternate);
  }
  if (messages != null && messages !== "") {
    if (typeof messages === "string") {
      try {
        return { messages: JSON.parse(messages) };
      } catch {
        issues.push("对话列包含无法解析的 JSON。");
        return { messages: [] };
      }
    }
    return { messages };
  }

  const system = getField(row, mapping.system);
  const user = getField(row, mapping.user);
  const assistant = getField(row, mapping.assistant);
  const contextColumn = mapping.context;
  const context =
    contextColumn &&
    ![mapping.user, mapping.system, mapping.assistant, mapping.messages].includes(contextColumn)
      ? getField(row, contextColumn)
      : undefined;
  return {
    messages: [
      ...(system != null && system !== "" ? [{ role: "system", content: system }] : []),
      { role: "user", content: user ?? "" },
      { role: "assistant", content: assistant ?? "" },
    ],
    context,
  };
}

function hasToolCalls(message) {
  const calls = message?.tool_calls;
  return (
    message?.function_call != null || (calls != null && (!Array.isArray(calls) || calls.length > 0))
  );
}

const SHAREGPT_ROLES = new Map([
  ["human", "user"],
  ["gpt", "assistant"],
  ["system", "system"],
]);

const SFT_TOOL_ROLES = new Set([
  "tool",
  "tool_call",
  "tool_calls",
  "tool_response",
  "tool_result",
  "function",
  "function_call",
  "function_response",
  "function_result",
  "observation",
]);

export function hasUnsupportedSftToolMessages(issues) {
  return (
    Array.isArray(issues) &&
    issues.some(
      (issue) =>
        typeof issue === "string" &&
        /^第 [1-9][0-9]* 条消息包含工具调用，无法导出为纯文本对话。$/u.test(issue),
    )
  );
}

function processMessages({ messages, context }, recipe, clean, issues, previous) {
  if (!Array.isArray(messages) || messages.length === 0) {
    if (issues.length === 0) issues.push("对话需要包含至少一条消息。");
    messages = [];
  }
  if (context != null && typeof context !== "string") {
    issues.push(INVALID_SFT_CONTEXT_ISSUE);
  }
  let hasCanonicalTurns = false;
  let hasShareGptTurns = false;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (Object.hasOwn(message, "role") || Object.hasOwn(message, "content")) {
      hasCanonicalTurns = true;
    } else if (Object.hasOwn(message, "from") || Object.hasOwn(message, "value")) {
      hasShareGptTurns = true;
    }
  }
  if (hasCanonicalTurns && hasShareGptTurns) {
    issues.push("同一对话的消息需要统一使用 role/content 或 from/value。");
  }
  const useShareGpt = hasShareGptTurns && !hasCanonicalTurns;
  const lastInput = messages.findLastIndex((message) =>
    useShareGpt ? message?.from === "human" : message?.role === "user",
  );

  let expected = "user";
  const cleaned = messages.map((message, index) => {
    const role = useShareGpt
      ? (SHAREGPT_ROLES.get(message?.from) ?? "")
      : typeof message?.role === "string"
        ? message.role
        : "";
    const rawContent = useShareGpt ? message?.value : message?.content;
    const content = clean(rawContent, {
      input: index === lastInput,
      context: index === lastInput ? context : undefined,
      prior: previous?.messages?.[index]?.content,
    });
    const finalAssistant = role === "assistant" && index === messages.length - 1;
    if (!(role === "system" && index === 0)) {
      if (role !== expected) issues.push(`第 ${index + 1} 条消息应为 ${expected} 角色。`);
      if (role === "user" || role === "assistant") {
        expected = role === "user" ? "assistant" : "user";
      }
    }
    if (typeof rawContent !== "string") {
      issues.push(`第 ${index + 1} 条消息的内容必须为文本。`);
    } else if (!finalAssistant && !content.trim()) {
      issues.push(`第 ${index + 1} 条消息的内容为空。`);
    }
    const sourceRole = useShareGpt ? message?.from : (message?.role ?? message?.from);
    const isToolRole =
      typeof sourceRole === "string" && SFT_TOOL_ROLES.has(sourceRole.trim().toLowerCase());
    if (hasToolCalls(message) || isToolRole) {
      issues.push(`第 ${index + 1} 条消息包含工具调用，无法导出为纯文本对话。`);
    }
    const result = { role, content };
    if (message?.weight !== undefined) {
      if (role !== "assistant" || (message.weight !== 0 && message.weight !== 1)) {
        issues.push(`第 ${index + 1} 条消息的训练权重无效。`);
      } else {
        result.weight = message.weight;
      }
    }
    return result;
  });

  const last = cleaned.at(-1);
  const target = last?.role === "assistant" ? last.content : "";
  const prompt = last?.role === "assistant" ? cleaned.slice(0, -1) : cleaned;
  const input = prompt.findLast((message) => message.role === "user")?.content ?? "";
  if (recipe.minLength || recipe.maxLength) {
    const length = prompt.reduce((sum, message) => sum + message.content.length, 0);
    checkInputLength(length, recipe, issues);
  }
  if (!input.trim() && !cleaned.some((message) => message.role === "user")) {
    issues.push("对话缺少用户消息。");
  }
  if (!target.trim()) issues.push("对话缺少最后一条助手回复。");
  const weights = cleaned
    .filter((message) => message.role === "assistant")
    .map(({ weight }) => weight ?? 1);
  if (weights.length > 0 && weights.every((weight) => weight === 0)) {
    issues.push("至少一条助手回复需要启用训练权重。");
  }

  return {
    draft: {
      messages:
        last?.role === "assistant" ? cleaned : [...cleaned, { role: "assistant", content: "" }],
    },
    input,
    target,
    inputKey: input.trim()
      ? JSON.stringify(prompt.map(({ role, content }) => ({ role, content })))
      : "",
    outputKey: target.trim() ? JSON.stringify([target, weights]) : "",
  };
}

function getAllowedLabels(allowedLabels) {
  if (Array.isArray(allowedLabels)) return allowedLabels;
  return typeof allowedLabels === "string" ? allowedLabels.split(/[,，\r\n]+/u) : [];
}

function processClassification(row, mapping, recipe, allowedLabels, clean, issues, previous) {
  const input = clean(getField(row, mapping.text), { input: true, prior: previous?.text });
  const target = clean(getField(row, mapping.label), { label: true, prior: previous?.label });
  const labels = getAllowedLabels(allowedLabels)
    .map((label) => clean(label, { label: true, labelRule: true }))
    .filter((label) => label.trim());
  checkInputLength(input.length, recipe, issues);
  if (!input.trim()) issues.push("分类文本为空或不是文本。");
  if (!target.trim()) issues.push("分类标签为空或不是文本。");
  else if (labels.length > 0 && !labels.includes(target)) issues.push("分类标签不在允许列表中。");

  return {
    draft: { text: input, label: target },
    input,
    target,
    inputKey: input.trim() ? input : "",
    outputKey: target.trim() ? target : "",
  };
}

function isTextMessage(message, role) {
  return message?.role === role && typeof message.content === "string" && !hasToolCalls(message);
}

function readPreferencePrompt(value, issues) {
  if (Array.isArray(value) && value.length === 1 && isTextMessage(value[0], "user")) {
    value = value[0].content;
  }
  if (value != null && typeof value !== "string") {
    issues.push("偏好提示仅支持文本或一条用户消息。");
    return "";
  }
  return value ?? "";
}

function normalizePrompt(text, recipe) {
  if (!recipe.operations) return normalizeText(text, recipe);
  for (const step of recipe.operations) {
    if (step.type === "clean") text = normalizeText(text, step);
  }
  return text;
}

function readPreferenceAnswer(
  value,
  { prompt, label, missingIssue, recipe, clean, issues, prior },
) {
  if (Array.isArray(value)) {
    if (value.length === 1 && isTextMessage(value[0], "assistant")) {
      value = value[0].content;
    } else if (
      value.length === 2 &&
      isTextMessage(value[0], "user") &&
      isTextMessage(value[1], "assistant")
    ) {
      // Compare before redaction so two distinct source prompts cannot match through shared masks.
      if (
        !prompt.trim() ||
        normalizePrompt(value[0].content, recipe) !== normalizePrompt(prompt, recipe)
      ) {
        issues.push(`${label}分支的用户消息与偏好提示不一致。`);
        return "";
      }
      value = value[1].content;
    }
  }
  if (value != null && typeof value !== "string") {
    issues.push(`${label}分支需要文本、单条助手消息或一组用户与助手消息。`);
    return "";
  }
  const answer = clean(value, { prior });
  if (!answer.trim()) {
    issues.push(missingIssue);
    return "";
  }
  return answer;
}

function processPreference(row, mapping, recipe, clean, issues, previous) {
  const prompt = readPreferencePrompt(getField(row, mapping.prompt), issues);
  const input = clean(prompt, { input: true, prior: previous?.prompt?.[0]?.content });
  if (!input.trim() && !issues.length) issues.push("偏好数据缺少提示。");
  const shared = { prompt, recipe, clean, issues };
  const target = readPreferenceAnswer(getField(row, mapping.chosen), {
    ...shared,
    label: "优选",
    prior: previous?.chosen?.[0]?.content,
    missingIssue: MISSING_PREFERENCE_CHOSEN_ISSUE,
  });
  const rejectedText = readPreferenceAnswer(getField(row, mapping.rejected), {
    ...shared,
    label: "对照",
    prior: previous?.rejected?.[0]?.content,
    missingIssue: MISSING_PREFERENCE_REJECTED_ISSUE,
  });
  checkInputLength(input.length, recipe, issues);
  if (target && target.trim() === rejectedText.trim()) {
    issues.push("优选与对照答案在清洗后相同。");
  }

  return {
    draft: {
      prompt: [{ role: "user", content: input }],
      chosen: [{ role: "assistant", content: target }],
      rejected: [{ role: "assistant", content: rejectedText }],
    },
    input,
    target,
    rejectedText,
    inputKey: input.trim() ? input : "",
    outputKey: target && rejectedText ? JSON.stringify([target, rejectedText]) : "",
  };
}

/** Build a reviewable draft while retaining a separate, exportable value for valid rows. */
export function processRow(row, options = {}) {
  const { template = DEFAULT_TEMPLATE, mapping, recipe, allowedLabels, previous } = options;
  const issues = [];
  const redactions = emptyRedactions();
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    row = {};
    issues.push("数据记录必须是包含字段的对象。");
  }
  const sourceMapping = { ...mappingDefaults(template), ...mapping };
  const cleanRecipe = {
    ...DEFAULT_RECIPE,
    ...recipe,
    ...(options.forceRedaction ? SEND_MASKS : {}),
  };
  const clean = createCleaner(cleanRecipe, redactions, issues, options);
  let result;
  if (template === "classification") {
    result = processClassification(
      row,
      sourceMapping,
      cleanRecipe,
      allowedLabels,
      clean,
      issues,
      previous,
    );
  } else if (template === "preference") {
    result = processPreference(row, sourceMapping, cleanRecipe, clean, issues, previous);
  } else {
    result = processMessages(
      readMessages(row, sourceMapping, issues),
      cleanRecipe,
      clean,
      issues,
      previous,
    );
  }
  const source = getField(row, sourceMapping.group);
  const group =
    typeof source === "string" || typeof source === "number" ? String(source).trim() : "";

  return {
    ...result,
    value: issues.length === 0 ? result.draft : null,
    issues,
    groupKey: group
      ? JSON.stringify(["source", group.normalize("NFC")])
      : result.inputKey && JSON.stringify(["input", result.inputKey]),
    redactions,
  };
}

/** Review uses export-shaped fields even when the source used different field names. */
export function validateValue(value, options, previous) {
  return processRow(value, {
    ...options,
    mapping: mappingDefaults(options?.template),
    review: true,
    previous,
  });
}

/** FNV-1a over UTF-16 code units for repeatable sampling and split assignment. */
export function hashString(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

export const DEMO_CSV = `source,user,assistant,text,label,system
订单-示例01,在哪里查看订单进度？,在账户的订单页面打开对应订单并查看当前状态。,想知道订单现在到哪里了,订单,
订单-示例01,在哪里查看订单进度？,在账户的订单页面打开对应订单并查看当前状态。,想知道订单现在到哪里了,订单,
订单-示例01,如何下载电子发票？,在订单详情页打开已开具的电子发票并下载。,想下载订单的电子发票,订单,
账户-示例01,怎样修改登录密码？,在账户安全设置中选择修改密码并按提示完成验证。,想更新登录密码,账户,
账户-示例01,怎么更换通知邮箱？,在账户设置中修改通知邮箱，并完成新地址验证。,需要把通知邮箱更换为 demo@example.test,账户,
物流-示例01,包裹显示签收但没有收到怎么办？,先核对签收地点和代收信息，再通过订单详情联系配送支持。,包裹显示签收但我没有收到,物流,
物流-示例02,能更改配送地址吗？,先确认包裹状态，并通过订单详情提交地址变更请求。,需要更改配送地址,物流,
物流-示例03,能更改配送地址吗？,在账户上直接更改配送地址即可。,需要更改配送地址,账户,
退换-示例01,收到的商品有问题怎么处理？,在订单详情页发起售后申请并填写问题情况。,商品有问题需要售后,退换,
退换-示例02,退货申请在哪里查询？,,想查看退货申请目前进度,,
`;
