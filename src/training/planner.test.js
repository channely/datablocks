import { describe, expect, it } from "vitest";
import { parsePlan, describePlan } from "./planner.js";
import { MAX_PLAN_STEPS, validatePlan } from "./planSchema.js";

describe("pipeline assistant", () => {
  it("preserves the requested order and does not parse instructions inside literals", () => {
    const plan = parsePlan(
      "先清洗文本，将“订单，抽检 22 条”替换为“订单”，排除“AI 标注”，对手机号和邮箱脱敏，然后抽检 8 条，验证集 12%",
    );
    expect(plan).toEqual({
      operations: [
        { type: "clean", trim: true, normalizeUnicode: true, normalizeNewlines: true },
        { type: "replace", find: "订单，抽检 22 条", replace: "订单" },
        { type: "filter", match: "excludes", text: "AI 标注" },
        {
          type: "mask",
          redactPhone: true,
          redactEmail: true,
          redactCredentials: false,
          redactIpv4: false,
        },
      ],
      sampleSize: 8,
      validationPercent: 12,
    });
    expect(describePlan(plan)).toHaveLength(6);
  });

  it("recognizes literal filters, empty replacements, range and AI opt-in", () => {
    const plan = parsePlan(
      'replace "?" with "", keep rows that start with "Hello", length 10-500, AI labeling, sample 40, 10% validation.',
    );
    expect(plan).toEqual({
      operations: [
        { type: "replace", find: "?", replace: "" },
        { type: "filter", match: "startsWith", text: "Hello" },
      ],
      sampleSize: 40,
      validationPercent: 10,
      minLength: 10,
      maxLength: 500,
      ai: true,
    });
    expect(parsePlan("去掉首尾空白，保留以「号」结尾的输入，不要AI标注")).toEqual({
      operations: [
        { type: "clean", trim: true, normalizeUnicode: false, normalizeNewlines: false },
        { type: "filter", match: "endsWith", text: "号" },
      ],
      ai: false,
    });
    expect(parsePlan("抽检 50 条，留出 0% 作为验证集")).toEqual({
      operations: [],
      sampleSize: 50,
      validationPercent: 0,
    });
  });

  it("separates common connected instructions and accepts named email and IP addresses", () => {
    expect(parsePlan("先清洗再脱敏邮箱地址和 IP 地址再抽检 20 条")).toEqual({
      operations: [
        { type: "clean", trim: true, normalizeUnicode: true, normalizeNewlines: true },
        {
          type: "mask",
          redactPhone: false,
          redactEmail: true,
          redactCredentials: false,
          redactIpv4: true,
        },
      ],
      sampleSize: 20,
    });
  });

  it.each([
    "不要清洗数据",
    "生成一个网页",
    "筛选订单",
    "脱敏身份证",
    "脱敏身份证和邮箱",
    "排除以“测试”开头的记录",
    "不脱敏",
    "抽检 20 %",
    "长度 100–10",
    "样本清洗，抽检 201 条",
    "验证集 100%",
    "抽样 1.5 条",
    "抽检 -2 条",
    "抽检 50，抽检 51",
    "去重",
    "掩码邮箱，执行一段脚本",
  ])("rejects an unsupported or ambiguous request: %s", (input) => {
    expect(() => parsePlan(input)).toThrow();
  });

  it.each([
    { operations: [{ type: "script", code: "test" }] },
    { operations: [{ type: "filter", text: "message", match: "arbitrary" }] },
    { operations: [{ type: "replace", find: "", replace: "message" }] },
    { operations: [{ type: "mask", redactEmail: true }] },
    {
      operations: [
        {
          type: "clean",
          trim: true,
          normalizeNewlines: true,
          normalizeUnicode: true,
          url: "https://example.test",
        },
      ],
    },
    {
      operations: Array(MAX_PLAN_STEPS + 1).fill({
        type: "filter",
        text: "text",
        match: "includes",
      }),
    },
    { operations: [], ai: "true" },
    { operations: [], edges: [] },
    { operations: [], sampleSize: -1 },
  ])("rejects malformed generated data %#", (value) => {
    expect(() => validatePlan(value)).toThrow();
  });
});
