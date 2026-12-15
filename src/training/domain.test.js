import { describe, expect, it } from "vitest";
import {
  INVALID_SFT_CONTEXT_ISSUE,
  MISSING_PREFERENCE_CHOSEN_ISSUE,
  MISSING_PREFERENCE_REJECTED_ISSUE,
  defaultMapping,
  hasPipelineExclusion,
  hasUnsupportedSftToolMessages,
  hashString,
  processRow,
  validateValue,
} from "./domain";

const redactionCounts = (matches) => ({ email: 0, phone: 0, ipv4: 0, credentials: 0, ...matches });

describe("ordered training pipeline operations", () => {
  const clean = { type: "clean", trim: true, normalizeUnicode: true, normalizeNewlines: true };
  const mask = { type: "mask", redactEmail: true };
  const replace = { type: "replace", find: "a", replace: "aa" };
  const recipe = (...operations) => ({ operations });
  const filter = (match, text) => ({ type: "filter", match, text });

  it("executes filters at their wired positions and retains the failed source for diagnosis", () => {
    const source = Object.freeze({ user: "  cafe\u0301  ", assistant: "a" });
    const starts = filter("startsWith", "caafé");
    const accepted = processRow(source, { recipe: recipe(clean, replace, starts) });
    expect(accepted.input).toBe("caafé");
    expect(accepted.target).toBe("aa");
    expect(accepted.value).toEqual(accepted.draft);
    const excluded = processRow(source, { recipe: recipe(clean, starts, replace) });
    expect(excluded.value).toBeNull();
    expect(excluded.draft).toEqual(accepted.draft);
    expect(hasPipelineExclusion(excluded.issues)).toBe(true);
    expect(hasPipelineExclusion(accepted.issues)).toBe(false);
    expect(processRow(source, { recipe: recipe() }).input).toBe(source.user);
  });

  it("filters only the last SFT user message, with mapped context and sequential masks", () => {
    const source = { instruction: " 认证 ", input: " user@example.test ", output: "好的" };
    const mapping = defaultMapping("sft", Object.keys(source));
    const options = { mapping, recipe: recipe(clean, mask, filter("endsWith", "\n\n[邮箱]")) };
    const row = processRow(source, options);
    expect(row.input).toBe("认证\n\n[邮箱]");
    expect(row.redactions.email).toBe(1);
    expect(row.value).toBeTruthy();
    const thread = {
      conversations: [
        { from: "human", value: "早期话题" },
        { from: "gpt", value: "含有拒收词的答复" },
        { from: "human", value: "本次话题" },
        { from: "gpt", value: "最终答复" },
      ],
    };
    const allowed = recipe(filter("excludes", "拒收词"), filter("includes", "本次"));
    expect(processRow(thread, { recipe: allowed }).value).toBeTruthy();
    expect(processRow(thread, { recipe: recipe(filter("includes", "早期")) }).value).toBeNull();
  });

  it("keeps literal replacement tokens and classification labels unchanged during review", () => {
    const op = { type: "replace", find: ".*", replace: "$&$1" };
    const options = {
      template: "classification",
      recipe: recipe(clean, op),
      allowedLabels: [".*"],
    };
    const row = processRow({ text: " 订单 .* .* ", label: " .* " }, options);
    expect(row.value).toEqual({ text: "订单 $&$1 $&$1", label: ".*" });
    expect(validateValue(row.value, options, row.draft).value).toEqual(row.value);
    const erased = { ...op, replace: "" };
    expect(
      processRow({ text: "a.*b", label: ".*" }, { ...options, recipe: recipe(erased) }).input,
    ).toBe("ab");
  });

  it("applies rules to both preference branches without conflating mismatched prompts", () => {
    const options = {
      template: "preference",
      recipe: recipe(clean, mask, replace, filter("includes", "[邮箱]")),
    };
    const source = { prompt: " p@example.test ", chosen: "a", rejected: "ab" };
    const row = processRow(source, options);
    expect(row.input).toBe("[邮箱]");
    expect(row.target).toBe("aa");
    expect(row.rejectedText).toBe("aab");
    expect(validateValue(row.value, options, row.draft).value).toEqual(row.value);
    const mismatch = processRow(
      {
        ...source,
        rejected: [
          { role: "user", content: "q@example.test" },
          { role: "assistant", content: "ab" },
        ],
      },
      options,
    );
    expect(mismatch.issues).toContain("对照分支的用户消息与偏好提示不一致。");
  });

  it("never replays transforms on unchanged drafts and masks new answers before approval", () => {
    const options = { recipe: recipe(clean, filter("excludes", "aa"), mask, replace) };
    const row = processRow({ user: "a", assistant: "a" }, options);
    expect(row.value).toBeTruthy();
    expect(validateValue(row.value, options, row.draft).value).toEqual(row.value);
    const edited = structuredClone(row.draft);
    edited.messages[1].content = "  a user@example.test ";
    const review = validateValue(edited, options, row.draft);
    expect(review.target).toBe("a [邮箱]");
    expect(review.input).toBe("aa");
    expect(review.value).toBeTruthy();
  });

  it("enforces outbound redaction even on an empty local pipeline", () => {
    const options = { recipe: recipe() };
    const row = processRow(
      { user: "user@example.test 203.0.113.42", assistant: "13800138000 token api_key=demo" },
      options,
    );
    const safe = validateValue(row.draft, { ...options, forceRedaction: true });
    expect(safe.input).toBe("[邮箱] [IPv4]");
    expect(safe.target).toBe("[手机号] token api_key=[凭据]");
    expect(row.input).toContain("user@example.test");
  });

  it("rejects unknown operators, ambiguous empty terms, and unsafe replacement growth", () => {
    for (const step of [
      { type: "eval" },
      { ...replace, find: "" },
      filter("__proto__", "x"),
      filter("includes", ""),
    ]) {
      expect(() => processRow({}, { recipe: recipe(step) })).toThrow("管线");
    }
    const grow = { type: "replace", find: "a", replace: "x".repeat(1024) };
    const row = processRow({ user: "a".repeat(1026), assistant: "a" }, { recipe: recipe(grow) });
    expect(row.value).toBeNull();
    expect(hasPipelineExclusion(row.issues)).toBe(true);
    expect(row.target).toBe("a");
  });
});

describe("training field mapping", () => {
  it("detects aliases while retaining the exact source names", () => {
    expect(defaultMapping("sft", ["Prompt", " 回复 ", "source_id", " extra "])).toMatchObject({
      user: "Prompt",
      assistant: " 回复 ",
      group: "source_id",
      messages: "",
      text: "",
    });
    expect(defaultMapping("classification", ["问题", "LABEL", "来源组"])).toMatchObject({
      text: "问题",
      label: "LABEL",
      group: "来源组",
    });
  });

  it("infers optional Alpaca context only when instruction and output are selected", () => {
    expect(defaultMapping("sft", ["Instruction", "INPUT", "Output"])).toMatchObject({
      user: "Instruction",
      context: "INPUT",
      assistant: "Output",
    });
    expect(defaultMapping("sft", ["input", "output"])).toMatchObject({
      user: "input",
      context: "",
    });
    expect(defaultMapping("sft", ["user", "instruction", "input", "output"]).context).toBe("");
    expect(defaultMapping("sft", ["instruction", "input", "output", "messages"])).toMatchObject({
      context: "input",
      messages: "messages",
    });
    expect(defaultMapping("classification", ["instruction", "input", "output"]).context).toBe("");
  });
});

describe("SFT records", () => {
  it("normalizes mapped fields without modifying source text or stripping identifier zeroes", () => {
    const source = {
      context: " 系统 ",
      prompt: " cafe\u0301\r\n说明 ",
      reply: " 答案 ",
      id: "001",
    };
    const row = processRow(source, {
      mapping: { user: "prompt", assistant: "reply", system: "context", group: "id" },
    });
    expect(row.value).toEqual({
      messages: [
        { role: "system", content: "系统" },
        { role: "user", content: "café\n说明" },
        { role: "assistant", content: "答案" },
      ],
    });
    expect(row.groupKey).toBe('["source","001"]');
    expect(source.prompt).toBe(" cafe\u0301\r\n说明 ");
  });

  it("includes optional context in the prompt and its deduplication signature", () => {
    const source = { instruction: "  翻译成英文  ", input: "  第一段  ", output: "Paragraph 1" };
    const options = { mapping: defaultMapping("sft", Object.keys(source)) };
    const first = processRow(source, options);
    const second = processRow({ ...source, input: " 第二段 " }, options);
    expect(first.value.messages[0]).toEqual({ role: "user", content: "翻译成英文\n\n第一段" });
    expect(second.input).toBe("翻译成英文\n\n第二段");
    expect(second.inputKey).not.toBe(first.inputKey);
    expect(source.input).toBe("  第一段  ");
  });

  it("uses populated native messages and keeps context on flat rows in the same import", () => {
    const source = {
      instruction: "翻译成英文",
      input: "第一段",
      output: "Paragraph 1",
      messages: "",
    };
    const options = { mapping: defaultMapping("sft", Object.keys(source)) };
    const messages = [
      { role: "user", content: "现成问题" },
      { role: "assistant", content: "现成回复" },
    ];
    const native = processRow({ ...source, input: 123, messages }, options);
    expect(native.value).toEqual({ messages });
    expect(native.issues).toEqual([]);
    const flat = processRow(source, options);
    expect(flat.value.messages[0].content).toBe("翻译成英文\n\n第一段");
  });

  it.each([undefined, null, "", " \r\n "])(
    "omits an absent or blank optional context (%j)",
    (input) => {
      const source = { instruction: "改写句子", input, output: "答复" };
      const row = processRow(source, { mapping: defaultMapping("sft", Object.keys(source)) });
      expect(row.value.messages[0].content).toBe("改写句子");
    },
  );

  it("rejects a nontext context and requires the primary instruction independently", () => {
    const options = { mapping: { user: "task", context: "reference", assistant: "answer" } };
    const nontext = processRow(
      { task: "归纳内容", reference: { item: "文本" }, answer: "答复" },
      options,
    );
    const noTask = processRow({ task: "  ", reference: "补充材料", answer: "答复" }, options);
    expect(nontext.value).toBeNull();
    expect(nontext.issues).toContain(INVALID_SFT_CONTEXT_ISSUE);
    expect(noTask.value).toBeNull();
    expect(noTask.input).toBe("");
  });

  it("cleanly masks context once and includes the joined prompt in length validation", () => {
    const source = {
      user: " 摘录 ",
      notes: " cafe\u0301\r\ndemo@example.test ",
      assistant: "答复",
    };
    const input = "摘录\n\ncafé\n[邮箱]";
    const options = {
      mapping: { context: "notes" },
      recipe: { redactEmail: true, maxLength: input.length - 1 },
    };
    const row = processRow(source, options);
    expect(row.input).toBe(input);
    expect(row.redactions).toEqual(redactionCounts({ email: 1 }));
    expect(row.value).toBeNull();
    expect(row.issues).toContain(
      `清洗后输入长度为 ${input.length}，超过上限 ${input.length - 1}。`,
    );
  });

  it("ignores context reused from another role and gives populated native messages precedence", () => {
    const source = { user: "问题 demo@example.test", system: "系统", assistant: "答复" };
    for (const context of ["user", "system", "assistant"]) {
      const row = processRow(source, { mapping: { context }, recipe: { redactEmail: true } });
      expect(row.input).toBe("问题 [邮箱]");
      expect(row.redactions.email).toBe(1);
    }

    const messages = [
      { role: "user", content: "现成问题" },
      { role: "assistant", content: "现成回复" },
    ];
    const native = processRow(
      { ...source, reference: 123, messages },
      { mapping: { context: "reference" } },
    );
    expect(native.value).toEqual({ messages });
  });

  it("keeps the native conversation and compares its full history and final answer separately", () => {
    const messages = [
      { role: "user", content: "问候" },
      { role: "assistant", content: "您好" },
      { role: "user", content: "如何修改密码？" },
      { role: "assistant", content: "请打开账户设置。" },
    ];
    const original = processRow({ messages });
    const alternate = processRow({
      messages: JSON.stringify([
        ...messages.slice(0, -1),
        { role: "assistant", content: "请打开登录页面。" },
      ]),
    });
    const differentPrompt = processRow({
      messages: [{ role: "system", content: "产品帮助" }, ...messages],
    });

    expect(original.value).toEqual({ messages });
    expect(original.input).toBe("如何修改密码？");
    expect(original.inputKey).toBe(alternate.inputKey);
    expect(original.groupKey).toBe(alternate.groupKey);
    expect(original.outputKey).not.toBe(alternate.outputKey);
    expect(original.inputKey).not.toBe(differentPrompt.inputKey);
  });

  it("retains an incomplete prompt as a draft for later review without making it exportable", () => {
    const row = processRow({ messages: [{ role: "user", content: "如何办理退货？" }] });
    expect(row.value).toBeNull();
    expect(row.input).toBe("如何办理退货？");
    expect(row.issues).toEqual(["对话缺少最后一条助手回复。"]);
    expect(row.draft.messages.at(-1)).toEqual({ role: "assistant", content: "" });
    const reviewed = validateValue({
      messages: [row.draft.messages[0], { role: "assistant", content: "请打开订单详情。" }],
    });
    expect(reviewed.value).toEqual(reviewed.draft);
    expect(reviewed.inputKey).toBe(row.inputKey);
  });

  it("preserves native assistant weights, with a shared prompt group for different weights", () => {
    const messages = [
      { role: "user", content: "问题" },
      { role: "assistant", content: "之前的回复", weight: 0 },
      { role: "user", content: "补充问题" },
      { role: "assistant", content: "最终回复" },
    ];
    const original = processRow({ messages });
    const alternate = processRow({
      messages: messages.map((message) =>
        message.weight === 0 ? { ...message, weight: 1 } : message,
      ),
    });
    expect(original.value).toEqual({ messages });
    expect(original.inputKey).toBe(alternate.inputKey);
    expect(original.outputKey).not.toBe(alternate.outputKey);
  });

  it("checks the cleaned prompt length, including system text and UTF-16 units", () => {
    const source = { system: " xy ", user: " 🙂 ", assistant: "较长的最终回复" };
    expect(processRow(source, { recipe: { minLength: 4, maxLength: 4 } }).value).not.toBeNull();
    const long = processRow(source, { recipe: { maxLength: 3 } });
    expect(long.value).toBeNull();
    expect(long.issues).toEqual(["清洗后输入长度为 4，超过上限 3。"]);
    expect(long.draft.messages.at(-1).content).toBe(source.assistant);
  });

  it.each([
    null,
    { messages: "[" },
    { user: 123, assistant: "回复" },
    { messages: [{ role: "assistant", content: "回复" }] },
    { messages: [{ role: "user", content: [{ type: "image" }] }] },
    {
      messages: [
        { role: "user", content: " " },
        { role: "assistant", content: "回复" },
      ],
    },
    {
      messages: [
        { role: "user", content: "问题" },
        { role: "system", content: "系统" },
      ],
    },
    {
      messages: [
        { role: "user", content: "问题" },
        { role: "assistant", content: "回复", tool_calls: [{ id: "example-tool-call" }] },
      ],
    },
    {
      messages: [
        { role: "user", content: "问题" },
        { role: "assistant", content: "回复", weight: 0 },
      ],
    },
  ])("rejects invalid roles, structure, and non-text content (%j)", (source) => {
    expect(processRow(source).value).toBeNull();
    expect(processRow(source).issues.length).toBeGreaterThan(0);
  });
});

describe("ShareGPT text conversations", () => {
  const conversations = [
    { from: "system", value: "  工单助手  " },
    { from: "human", value: " 联系 demo@example.test " },
    { from: "gpt", value: " 已记录 ", weight: 0 },
    { from: "human", value: " 后续步骤\r\n请列出 " },
    { from: "gpt", value: " 打开虚构工作台 ", weight: 1 },
  ];
  const expected = [
    { role: "system", content: "工单助手" },
    { role: "user", content: "联系 [邮箱]" },
    { role: "assistant", content: "已记录", weight: 0 },
    { role: "user", content: "后续步骤\n请列出" },
    { role: "assistant", content: "打开虚构工作台", weight: 1 },
  ];

  it("auto-maps the collection and normalizes ordered text turns and assistant weights", () => {
    const mapping = defaultMapping("sft", ["record_id", "Conversations"]);
    expect(mapping.messages).toBe("Conversations");
    const array = processRow(
      { Conversations: conversations },
      { mapping, recipe: { redactEmail: true } },
    );
    const quoted = processRow(
      { conversations: JSON.stringify(conversations) },
      { recipe: { redactEmail: true } },
    );
    expect(array.value).toEqual({ messages: expected });
    expect(quoted.value).toEqual(array.value);
    expect(array.redactions).toEqual(redactionCounts({ email: 1 }));
    expect(array.inputKey).toBe(processRow({ messages: expected }).inputKey);
    expect(conversations[1].value).toBe(" 联系 demo@example.test ");
  });

  it("keeps canonical message precedence and uses the alias only for an absent canonical value", () => {
    const mapping = defaultMapping("sft", ["conversations", "messages"]);
    expect(mapping.messages).toBe("messages");
    const original = [
      { role: "user", content: "现成问题", from: "human", value: "旧元数据" },
      { role: "assistant", content: "现成答案" },
    ];
    const canonical = processRow({ conversations, messages: original }, { mapping });
    expect(canonical.input).toBe("现成问题");
    expect(canonical.value.messages).toHaveLength(2);
    const alternate = processRow({ conversations, messages: "" }, { mapping });
    expect(alternate.value.messages).toHaveLength(5);
    const invalidArray = processRow({ conversations, messages: [] }, { mapping });
    expect(invalidArray.value).toBeNull();
    const brokenSource = processRow({ conversations, messages: "[" }, { mapping });
    expect(brokenSource.value).toBeNull();
    expect(brokenSource.issues).toContain("对话列包含无法解析的 JSON。");
  });

  it("rejects mixed encodings and malformed ShareGPT roles or non-text values", () => {
    const mixed = processRow({
      conversations: [conversations[1], { role: "assistant", content: "答复" }],
    });
    expect(mixed.value).toBeNull();
    expect(mixed.issues).toContain("同一对话的消息需要统一使用 role/content 或 from/value。");
    const malformed = processRow({
      conversations: [
        { from: "Human", value: "严格角色" },
        { from: "gpt", value: [{ text: "非文本载荷" }] },
      ],
    });
    expect(malformed.value).toBeNull();
    expect(hasUnsupportedSftToolMessages(malformed.issues)).toBe(false);
  });

  it.each(["function_call", "observation", "tool", "function_result"])(
    "reports ShareGPT tool aliases to the tool guard (%s)",
    (from) => {
      const row = processRow({
        conversations: [conversations[1], { from, value: "虚构工具数据" }],
      });
      expect(row.value).toBeNull();
      expect(hasUnsupportedSftToolMessages(row.issues)).toBe(true);
    },
  );

  it("preserves detection of native tool metadata through ShareGPT conversion", () => {
    const toolReply = { from: "gpt", value: "虚构回复", tool_calls: [{ id: "example" }] };
    const shareGpt = processRow({ conversations: [conversations[1], toolReply] });
    const canonical = processRow({
      messages: [
        { role: "user", content: "查询" },
        { role: "tool", content: "虚构工具数据" },
      ],
    });
    expect(shareGpt.value).toBeNull();
    expect(shareGpt.issues).toContain("第 2 条消息包含工具调用，无法导出为纯文本对话。");
    expect(hasUnsupportedSftToolMessages(shareGpt.issues)).toBe(true);
    expect(hasUnsupportedSftToolMessages(canonical.issues)).toBe(true);
  });
});

describe("single-turn preference records", () => {
  const options = { template: "preference" };
  const user = (content) => ({ role: "user", content });
  const assistant = (content) => ({ role: "assistant", content });

  it("maps explicit preference columns and makes canonical TRL conversational rows", () => {
    expect(defaultMapping("sft")).not.toHaveProperty("chosen");
    expect(defaultMapping("classification")).not.toHaveProperty("rejected");
    const source = {
      Instruction: "  如何查虚构工单？  ",
      Preferred_Response: "打开工单列表并按编号查询。",
      Rejected_Response: "请查看系统。",
      来源: "001",
    };
    const mapping = defaultMapping("preference", Object.keys(source));
    expect(mapping).toMatchObject({
      prompt: "Instruction",
      chosen: "Preferred_Response",
      rejected: "Rejected_Response",
      group: "来源",
    });
    const result = processRow(source, { ...options, mapping });
    expect(result.value).toEqual({
      prompt: [user("如何查虚构工单？")],
      chosen: [assistant(source.Preferred_Response)],
      rejected: [assistant(source.Rejected_Response)],
    });
    expect(result.target).toBe(source.Preferred_Response);
    expect(result.rejectedText).toBe(source.Rejected_Response);
    expect(result.groupKey).toBe('["source","001"]');
    expect(validateValue(result.value, options).value).toEqual(result.value);
  });

  it("strips verified user prefixes and counts redactions only in the canonical messages", () => {
    const prompt = "  cafe\u0301\r\n发送到 demo@example.test  ";
    const repeated = "café\n发送到 demo@example.test";
    const result = processRow(
      {
        prompt: [user(prompt)],
        chosen: [user(repeated), assistant("优选答案 demo@example.test")],
        rejected: [user(repeated), assistant("对照答案")],
      },
      { ...options, recipe: { redactEmail: true } },
    );
    expect(result.value).toEqual({
      prompt: [user("café\n发送到 [邮箱]")],
      chosen: [assistant("优选答案 [邮箱]")],
      rejected: [assistant("对照答案")],
    });
    expect(result.redactions).toEqual(redactionCounts({ email: 2 }));
  });

  it("leaves a mismatched branch blank even if its prompt becomes equal after masking", () => {
    const result = processRow(
      {
        prompt: "使用 first@example.test",
        chosen: "正确答案",
        rejected: [user("使用 second@example.test"), assistant("未校验答案")],
      },
      { ...options, recipe: { redactEmail: true } },
    );
    expect(result.value).toBeNull();
    expect(result.issues).toEqual(["对照分支的用户消息与偏好提示不一致。"]);
    expect(result.draft).toEqual({
      prompt: [user("使用 [邮箱]")],
      chosen: [assistant("正确答案")],
      rejected: [assistant("")],
    });
    expect(result.redactions).toEqual(redactionCounts({ email: 1 }));
    const reviewed = validateValue(
      { ...result.draft, rejected: [assistant("更换后的答案")] },
      options,
    );
    expect(reviewed.value.rejected).toEqual([assistant("更换后的答案")]);
  });

  it.each([
    [user("问题"), assistant("答复"), user("追问"), assistant("答复")],
    [user("错误角色")],
    [{ ...assistant("工具答复"), tool_calls: [{ id: "example" }] }],
    [{ role: "assistant", content: [{ type: "image" }] }],
  ])(
    "rejects an unsupported answer without surfacing its contents in the draft (%j)",
    (...chosen) => {
      const result = processRow({ prompt: "问题", chosen, rejected: "对照答案" }, options);
      expect(result.value).toBeNull();
      expect(result.target).toBe("");
      expect(result.draft.chosen).toEqual([assistant("")]);
      expect(result.issues).toEqual(["优选分支需要文本、单条助手消息或一组用户与助手消息。"]);
    },
  );

  it("requires a single user prompt and nonblank, distinct answers", () => {
    const missing = processRow({ prompt: "问题", chosen: " \n ", rejected: null }, options);
    expect(missing.value).toBeNull();
    expect(missing.issues).toEqual([
      MISSING_PREFERENCE_CHOSEN_ISSUE,
      MISSING_PREFERENCE_REJECTED_ISSUE,
    ]);
    const invalidPrompt = processRow(
      { prompt: [assistant("错误角色")], chosen: "甲", rejected: "乙" },
      options,
    );
    expect(invalidPrompt.value).toBeNull();
    expect(invalidPrompt.input).toBe("");
    expect(invalidPrompt.issues).toEqual(["偏好提示仅支持文本或一条用户消息。"]);
    const equal = processRow({ prompt: "问题", chosen: " cafe\u0301 ", rejected: "café" }, options);
    expect(equal.value).toBeNull();
    expect(equal.issues).toEqual(["优选与对照答案在清洗后相同。"]);
  });

  it("uses ordered pair signatures and measures the cleaned prompt length", () => {
    const original = processRow({ prompt: "  🙂  ", chosen: "甲", rejected: "乙" }, options);
    const reversed = processRow(
      { prompt: [user("🙂")], chosen: [assistant("乙")], rejected: "甲" },
      options,
    );
    expect(original.inputKey).toBe(reversed.inputKey);
    expect(original.outputKey).not.toBe(reversed.outputKey);
    const long = processRow(
      { prompt: "  🙂  ", chosen: "甲", rejected: "乙" },
      { ...options, recipe: { maxLength: 1 } },
    );
    expect(long.value).toBeNull();
    expect(long.issues).toEqual(["清洗后输入长度为 2，超过上限 1。"]);
  });
});

describe("classification records", () => {
  it("uses the normalized label allowlist and surfaces conflicting targets by input key", () => {
    const options = { template: "classification", allowedLabels: "订单，退换\n物流" };
    const first = processRow({ text: " 跟踪订单 ", label: " 订单 " }, options);
    const alternate = processRow({ text: "跟踪订单", label: "物流" }, options);
    const invalid = processRow({ text: "跟踪订单", label: "其它" }, options);
    expect(first.value).toEqual({ text: "跟踪订单", label: "订单" });
    expect(first.inputKey).toBe(alternate.inputKey);
    expect(first.outputKey).not.toBe(alternate.outputKey);
    expect(invalid.value).toBeNull();
    expect(invalid.issues).toEqual(["分类标签不在允许列表中。"]);
  });

  it("leaves classification input intact when it falls below the configured minimum", () => {
    const short = processRow(
      { text: " a ", label: "很长的标签" },
      { template: "classification", recipe: { minLength: 2 } },
    );
    expect(short.value).toBeNull();
    expect(short.issues).toEqual(["清洗后输入长度为 1，短于下限 2。"]);
    expect(short.draft.text).toBe("a");
  });

  it("masks configured email and mobile patterns only when enabled", () => {
    const data = { text: "邮箱 demo@example.test，手机号 +86 13800138000。", label: "账户" };
    const original = processRow(data, { template: "classification" });
    const masked = processRow(data, {
      template: "classification",
      recipe: { redactEmail: true, redactPhone: true },
    });
    expect(original.value.text).toBe(data.text);
    expect(original.redactions).toEqual(redactionCounts());
    expect(masked.value.text).toBe("邮箱 [邮箱]，手机号 [手机号]。");
    expect(masked.redactions).toEqual(redactionCounts({ email: 1, phone: 1 }));
  });

  it("keeps a literal input group separate from a matching source ID", () => {
    const options = { template: "classification" };
    const input = { text: "同一工单", label: "订单" };
    expect(processRow(input, options).groupKey).not.toBe(
      processRow({ ...input, source: input.text }, options).groupKey,
    );
  });
});

describe("inferring text redactions from explicit indicators", () => {
  it("keeps the extra rules disabled for existing recipes", () => {
    const text =
      '服务器 203.0.113.7。 Authorization: Bearer fixture-only; api_key="fixture example"';
    const result = processRow({ user: text, assistant: "答复" });
    expect(result.input).toBe(text);
    expect(result.redactions).toEqual(redactionCounts());
  });

  it("masks valid IPv4 through ports, CIDR and punctuation while checking full octets", () => {
    const result = processRow(
      {
        user: "源地址192.0.2.0/24，目的地 (203.0.113.7:8080)，另一个 198.51.100.255.",
        assistant:
          "保留 256.0.2.1、192.0.02.1、192.0.2.1.5、build192.0.2.1、192.0.2.1.example.test。",
      },
      { recipe: { redactIpv4: true } },
    );
    expect(result.input).toBe("源地址[IPv4]/24，目的地 ([IPv4]:8080)，另一个 [IPv4].");
    expect(result.target).toBe(
      "保留 256.0.2.1、192.0.02.1、192.0.2.1.5、build192.0.2.1、192.0.2.1.example.test。",
    );
    expect(result.redactions).toEqual(redactionCounts({ ipv4: 3 }));
  });

  it.each([
    ["Authorization: Bearer fixture-only.token.", "Authorization: Bearer [凭据]."],
    ['Authorization: "Bearer fixture-token"', 'Authorization: "Bearer [凭据]"'],
    [
      '{"Authorization": "Bearer fixture escaped \\"quote\\" with spaces"}',
      '{"Authorization": "Bearer [凭据]"}',
    ],
    ['Authorization: Bearer "fixture with spaces"', 'Authorization: Bearer "[凭据]"'],
    ['api_key = "fixture escaped \\"quote\\""', 'api_key = "[凭据]"'],
    ["'client_secret': 'fixture value'", "'client_secret': '[凭据]'"],
    ["DASHSCOPE_API_KEY=fixture-fake，", "DASHSCOPE_API_KEY=[凭据]，"],
    ["X-API-Key: fixture-only; more", "X-API-Key: [凭据]; more"],
    ["access_token=fixture-token&mode=offline", "access_token=[凭据]&mode=offline"],
  ])("masks the value of an explicit label and retains its delimiters (%s)", (raw, expected) => {
    const result = processRow(
      { user: raw, assistant: "答复" },
      { recipe: { redactCredentials: true } },
    );
    expect(result.input).toBe(expected);
    expect(result.redactions).toEqual(redactionCounts({ credentials: 1 }));
  });

  it("requires an explicit label boundary and supported separator", () => {
    const text =
      "api_key was set; not_password=fixture; dotted.api_key=fixture; Authorization: Basic fixture; Bearer fixture";
    const result = processRow(
      { user: text, assistant: "答复" },
      { recipe: { redactCredentials: true } },
    );
    expect(result.input).toBe(text);
    expect(result.redactions).toEqual(redactionCounts());
  });

  it("counts overlapping values once and preserves redacted output during revalidation", () => {
    const recipe = { redactCredentials: true, redactIpv4: true, redactEmail: true };
    const cleaned = processRow(
      {
        user: 'api_key="fixture 203.0.113.7 demo@example.test"；单独地址 192.0.2.4',
        assistant: "Authorization: Bearer fixture-only。",
      },
      { recipe },
    );
    expect(cleaned.input).toBe('api_key="[凭据]"；单独地址 [IPv4]');
    expect(cleaned.target).toBe("Authorization: Bearer [凭据]。");
    expect(cleaned.redactions).toEqual(redactionCounts({ ipv4: 1, credentials: 2 }));

    const repeated = validateValue(cleaned.value, { recipe });
    expect(repeated.value).toEqual(cleaned.value);
    expect(repeated.redactions).toEqual(redactionCounts());
  });
});

describe("training group hash", () => {
  it("returns a reproducible unsigned hash", () => {
    expect(hashString("a")).toBe(0xe40c292c);
    expect(hashString("seed:示例")).toBe(hashString("seed:示例"));
    expect(hashString("seed:示例")).not.toBe(hashString("other:示例"));
  });
});
