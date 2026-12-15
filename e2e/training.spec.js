import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { expect, test } from "./fixtures.js";

const training = (page, key) => page.getByTestId(`training-${key}`);
const row = (page, content) => training(page, "row").filter({ hasText: content });
const api = "**/api/bailian";
const mockToken = "fixture-only-access-token";
const mockGateway = {
  available: true,
  model: "qwen-plus",
  models: ["qwen-plus"],
  maxRowsByFormat: { sft: 200, classification: 200 },
  maxTextLength: 6_000,
  maxRubricLength: 6_000,
  maxPayloadBytes: 5_000_000,
  region: "华北2（北京）",
};

async function openWorkbench(page, status = { available: false }) {
  // Exercise standard downloads under headless Chromium without opening a native file picker.
  await page.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined });
  });
  await page.route(`${api}/status`, (route) => route.fulfill({ json: status }));
  await page.goto("./training.html");
}

async function importText(page, name, content) {
  const input = training(page, "file");
  await expect(input).toBeEnabled();
  const extension = name.split(".").at(-1);
  const mimeType =
    { csv: "text/csv", json: "application/json", gz: "application/gzip" }[extension] ??
    "application/x-ndjson";
  await input.setInputFiles({
    name,
    mimeType,
    buffer: Buffer.from(content),
  });
  await expect(training(page, "import-summary")).toBeVisible();
}

async function createProject(page, name, template = "sft") {
  await training(page, "project-name").fill(name);
  await training(page, "template").selectOption(template);
  await training(page, "create").click();
}

async function download(page, key) {
  const [result] = await Promise.all([
    page.waitForEvent("download", { timeout: 12_000 }),
    training(page, `download-${key}`).click({ timeout: 12_000 }),
  ]);
  const bytes = await readFile(await result.path());
  return { name: result.suggestedFilename(), bytes };
}

const asJsonl = ({ bytes }) => bytes.toString("utf8").split("\n").filter(Boolean).map(JSON.parse);
const asJson = ({ bytes }) => JSON.parse(bytes.toString("utf8"));

test.describe("training workbench", () => {
  test("opens from the canvas without leaving the project base path", async ({ page }) => {
    await page.route(`${api}/status`, (route) => route.fulfill({ json: { available: false } }));
    await page.goto("./");
    await page.getByTestId("training-link").click();
    await expect(page).toHaveURL(/\/datablocks\/training\.html$/);
    await expect(page.getByRole("heading", { name: "训练数据工作台", exact: true })).toBeVisible();
  });

  test("cleans quoted CSV, surfaces conflicts, and exports reviewed data with a verifiable split", async ({
    page,
    consoleErrors,
  }) => {
    const groupNames = [
      "配送-华北",
      "账户-海外",
      "电子发票",
      "售后-3C",
      "活动-五月",
      "订单-自提",
      "退款-会员",
      "地址-华东",
      "物料-诊断",
      "帮助-夜间",
      "故障复盘",
      "资料迁移",
    ];
    const groupRows = groupNames.flatMap((group) => [
      `${group},${group}的申请入口,请打开虚构工作台并选择对应入口。`,
      `${group},${group}的进度查询,请从虚构工作台查看处理记录。`,
    ]);
    const csv = [
      "source,user,assistant",
      '000123," 虚构工单的第一行\n中文补充行 ",标准答复',
      '000123,"虚构工单的第一行\n中文补充行",标准答复',
      "000456,如何变更虚构服务,请走途径甲。",
      "000456,如何变更虚构服务,请走途径乙。",
      "000456,待审核样本不进入交付,等待审核。",
      `${groupNames[0]},跨来源复用的虚构对话,请查看虚构通知页面。`,
      `${groupNames[1]},跨来源复用的虚构对话,请查看虚构通知页面。`,
      ...groupRows,
    ].join("\n");

    await openWorkbench(page);
    await createProject(page, "虚构工单问答");
    await importText(page, "fixture.csv", csv);
    await expect(training(page, "table")).toContainText("000123");
    await expect(training(page, "table")).toContainText("中文补充行");
    await training(page, "apply").click();
    await training(page, "review").click();

    const status = training(page, "status-filter");
    await status.selectOption("duplicate");
    await expect(training(page, "row")).toHaveCount(2);
    await expect(row(page, "中文补充行")).toHaveCount(1);
    await expect(row(page, "跨来源复用的虚构对话")).toHaveCount(1);
    await status.selectOption("conflict");
    await expect(training(page, "row")).toHaveCount(2);
    await status.selectOption("pending");

    for (const prompt of [
      "虚构工单的第一行",
      ...groupNames.flatMap((group) => [`${group}的申请入口`, `${group}的进度查询`]),
    ]) {
      await row(page, prompt).click();
      await training(page, "approve").click();
      await expect(row(page, prompt)).toHaveCount(0);
    }

    await page.reload();
    await training(page, "review").click();
    await status.selectOption("approved");
    await expect(row(page, "虚构工单的第一行")).toHaveCount(1);
    await training(page, "quality").click();
    await training(page, "qa-sample").click();
    await training(page, "qa-pass").first().click();
    await expect(training(page, "qa-stats")).toContainText("已复核 1 条");

    await training(page, "export").click();
    await training(page, "validation-percent").fill("50");
    const train = await download(page, "train");
    const validation = await download(page, "validation");
    const manifest = asJson(await download(page, "manifest"));
    const trainRows = asJsonl(train);
    const validationRows = asJsonl(validation);
    const mergedRows = [...trainRows, ...validationRows];

    expect(trainRows.length).toBeGreaterThan(0);
    expect(validationRows.length).toBeGreaterThan(0);
    expect(mergedRows).toHaveLength(groupRows.length + 1);
    const prompts = (rows) =>
      rows.map(({ messages }) => messages.find(({ role }) => role === "user").content);
    expect(prompts(mergedRows)).toContain("虚构工单的第一行\n中文补充行");
    expect(prompts(mergedRows)).not.toContain("如何变更虚构服务");
    expect(prompts(mergedRows)).not.toContain("待审核样本不进入交付");
    for (const group of groupNames) {
      const inTrain = prompts(trainRows).filter((text) => text.startsWith(`${group}的`));
      const inValidation = prompts(validationRows).filter((text) => text.startsWith(`${group}的`));
      expect([inTrain.length, inValidation.length].sort()).toEqual([0, 2]);
    }
    expect(prompts(trainRows).some((text) => text.startsWith(groupNames[0]))).toBe(
      prompts(trainRows).some((text) => text.startsWith(groupNames[1])),
    );

    expect(manifest.version).toBeDefined();
    expect(manifest.quality).toMatchObject({ pass: 1 });
    expect(manifest.split).toMatchObject({ validationPercent: 50 });
    for (const [split, file, records] of [
      ["train", train, trainRows],
      ["validation", validation, validationRows],
    ]) {
      expect(manifest.files).toContainEqual(
        expect.objectContaining({
          split,
          rows: records.length,
          sha256: createHash("sha256").update(file.bytes).digest("hex"),
        }),
      );
    }
    expect(consoleErrors).toEqual([]);
  });

  test("keeps one review candidate per normalized answer without losing duplicate source groups", async ({
    page,
    consoleErrors,
  }) => {
    const prompt = "café 服务如何处理？";
    const firstAnswer = "请走虚构途径甲。";
    const secondAnswer = "请走虚构途径乙。";
    const repeatedFirst = Array.from({ length: 105 }, (_, index) =>
      index === 0
        ? `000100, cafe\u0301 服务如何处理？ , ${firstAnswer} `
        : `000200,${prompt},${firstAnswer}`,
    );
    const repeatedSecond = Array.from({ length: 4 }, () => `000300,${prompt},${secondAnswer}`);
    const related = ["来源甲的独立工单", "来源乙的独立工单"];
    const csv = [
      "source,user,assistant",
      ...repeatedFirst,
      ...repeatedSecond,
      `000100,${related[0]},请打开虚构工作台。`,
      `000200,${related[1]},请打开虚构工作台。`,
    ].join("\n");

    await openWorkbench(page);
    await createProject(page, "虚构客服冲突复核");
    await importText(page, "duplicate-lineage.csv", csv);
    await expect(training(page, "import-summary")).toContainText("111 条");
    await training(page, "apply").click();
    await training(page, "review").click();

    const status = training(page, "status-filter");
    await status.selectOption("conflict");
    await expect(row(page, prompt)).toHaveCount(2);
    await expect(row(page, firstAnswer)).toHaveCount(1);
    await expect(row(page, secondAnswer)).toHaveCount(1);
    await expect(training(page, "next")).toBeDisabled();
    await status.selectOption("duplicate");
    for (const [index, count] of [50, 50, 7].entries()) {
      if (index > 0) await training(page, "next").click();
      await expect(training(page, "table")).toHaveAttribute("aria-busy", "false");
      await expect(row(page, prompt)).toHaveCount(count);
    }
    await expect(training(page, "next")).toBeDisabled();

    await status.selectOption("conflict");
    await row(page, secondAnswer).click();
    await expect(training(page, "target")).toHaveValue(secondAnswer);
    await training(page, "approve").click();
    await expect(row(page, secondAnswer)).toHaveCount(0);
    await status.selectOption("pending");
    for (const question of related) {
      await row(page, question).click();
      await training(page, "approve").click();
      await expect(row(page, question)).toHaveCount(0);
    }

    await training(page, "export").click();
    await training(page, "validation-percent").fill("50");
    const exported = asJsonl(await download(page, "train"));
    const manifest = asJson(await download(page, "manifest"));
    expect(exported).toHaveLength(3);
    const matches = exported.filter(({ messages }) => messages[0].content === prompt);
    expect(matches).toEqual([
      {
        messages: [
          { role: "user", content: prompt },
          { role: "assistant", content: secondAnswer },
        ],
      },
    ]);
    expect(manifest.counts).toMatchObject({
      imported: 111,
      approved: 3,
      duplicate: 107,
      conflict: 1,
      train: 3,
      validation: 0,
    });
    expect(manifest.split).toMatchObject({ groups: 1, validationPercent: 50 });
    expect(consoleErrors).toEqual([]);
  });

  test("keeps a supervised SFT prefix in one split without dropping either conversation", async ({
    page,
    consoleErrors,
  }) => {
    const short = [
      { role: "user", content: "如何查虚构订单？" },
      { role: "assistant", content: "打开示例订单页面。" },
    ];
    const long = [
      ...short,
      { role: "user", content: "接着要输入什么？" },
      { role: "assistant", content: "填写虚构订单号。" },
    ];
    const input = [{ messages: short }, { messages: long }];

    await openWorkbench(page);
    await createProject(page, "合成多轮前缀隔离");
    await importText(
      page,
      "supervised-prefix.jsonl",
      input.map((record) => JSON.stringify(record)).join("\n"),
    );
    await expect(training(page, "import-summary")).toContainText("有效 2 条");
    await training(page, "apply").click();
    await training(page, "review").click();
    await expect(training(page, "row")).toHaveCount(2);
    for (const { content } of [short[0], long[2]]) {
      await row(page, content).click();
      await training(page, "approve").click();
      await expect(row(page, content)).toHaveCount(0);
    }

    await training(page, "export").click();
    await training(page, "export-seed").fill("1");
    await training(page, "validation-percent").fill("50");
    expect(asJsonl(await download(page, "train"))).toEqual(input);
    const manifest = asJson(await download(page, "manifest"));
    expect(manifest.counts).toMatchObject({
      imported: 2,
      approved: 2,
      duplicate: 0,
      conflict: 0,
      train: 2,
      validation: 0,
    });
    expect(manifest.split).toMatchObject({ groups: 1, seed: 1, validationPercent: 50 });
    expect(consoleErrors).toEqual([]);
  });

  test("excludes exact external holdout prompts from both exports without changing approvals", async ({
    page,
    consoleErrors,
  }) => {
    await page.route(`${api}/**`, (route) => route.abort());
    const overlap = "查询合成验证工单的用途。";
    const safeA = "查看另一份虚构工作台记录。";
    const safeB = "修改演示账号的通知方式。";
    const source = [
      "source,user,assistant",
      `safe-a,${safeA},打开演示记录。`,
      `safe-b,${safeB},更新演示设置。`,
      `overlap,${overlap},这条虚构工单专供验证。`,
    ].join("\n");
    const holdoutName = "private-synthetic-evaluation-marker.jsonl";
    const holdout = Buffer.from(
      `${JSON.stringify({ prompt: overlap })}\n${JSON.stringify({ prompt: `  ${overlap}  ` })}\n`,
    );
    const prompts = (records) => records.map(({ messages }) => messages[0].content);
    let downloads = 0;
    page.on("download", () => {
      downloads += 1;
    });

    await openWorkbench(page);
    await createProject(page, "虚构外部评测集隔离");
    await importText(page, "approved-example.csv", source);
    await expect(training(page, "import-summary")).toContainText("有效 3 条");
    await training(page, "apply").click();
    await training(page, "review").click();
    for (const prompt of [safeA, safeB, overlap]) {
      const candidate = row(page, prompt);
      await candidate.click();
      await training(page, "approve").click();
      await expect(candidate).toHaveCount(0);
    }

    await training(page, "export").click();
    await training(page, "export-seed").fill("1");
    await training(page, "validation-percent").fill("50");
    const picker = training(page, "holdout-file");
    const selectHoldout = (buffer) =>
      picker.setInputFiles({
        name: holdoutName,
        mimeType: "application/x-ndjson",
        buffer,
      });
    await expect(picker).toBeEnabled();
    await selectHoldout(Buffer.concat([holdout, Buffer.from('{"prompt":\n')]));
    await training(page, "holdout-preview").click();
    await expect(training(page, "holdout-error")).toBeVisible();
    for (const key of ["train", "validation", "manifest"]) {
      await expect(training(page, `download-${key}`)).toBeDisabled();
    }
    expect(downloads).toBe(0);

    await selectHoldout(holdout);
    await training(page, "holdout-preview").click();
    const summary = training(page, "holdout-summary");
    await expect(summary).toContainText("评测参考 2 条");
    await expect(summary).toContainText("唯一提示 1 条");
    await expect(summary).toContainText("排除已审核样本 1 条");
    expect(prompts(asJsonl(await download(page, "train")))).toEqual([safeA]);
    expect(prompts(asJsonl(await download(page, "validation")))).toEqual([safeB]);
    const manifestFile = await download(page, "manifest");
    const manifest = asJson(manifestFile);
    expect(manifest.counts).toMatchObject({ imported: 3, approved: 3, train: 1, validation: 1 });
    expect(manifest.holdout).toEqual({
      policy: "exact-normalized-user-turn-v1",
      referenceRows: 2,
      uniquePrompts: 1,
      sha256: createHash("sha256").update(holdout).digest("hex"),
      excludedRows: 1,
    });
    expect(manifest.exclusions.evaluationOverlap).toBe(1);
    expect(manifestFile.bytes.toString("utf8")).not.toContain(holdoutName);
    expect(manifestFile.bytes.toString("utf8")).not.toContain(overlap);

    await training(page, "review").click();
    await training(page, "status-filter").selectOption("approved");
    await expect(training(page, "row")).toHaveCount(3);
    await expect(row(page, overlap)).toHaveCount(1);
    await training(page, "export").click();
    await training(page, "holdout-preview").click();
    await expect(summary).toContainText("排除已审核样本 1 条");
    await training(page, "holdout-clear").click();
    await training(page, "validation-percent").fill("0");
    expect(prompts(asJsonl(await download(page, "train")))).toEqual([safeA, safeB, overlap]);
    expect(asJson(await download(page, "manifest")).holdout).toBeUndefined();
    expect(consoleErrors).toEqual([]);
  });

  test("imports Alpaca instruction and optional input without treating distinct contexts as conflicts", async ({
    page,
    consoleErrors,
  }) => {
    const instruction = "根据输入给出工单分类。";
    const records = [
      { instruction, input: "示例包裹没有收到。", output: "物流" },
      { instruction, input: "无法重置演示账号密码。", output: "账户" },
      { instruction, input: "", output: "请提供工单内容。" },
    ];

    await openWorkbench(page);
    await createProject(page, "虚构 Alpaca 工单");
    await importText(
      page,
      "alpaca-format.jsonl",
      records.map((record) => JSON.stringify(record)).join("\n"),
    );
    await expect(training(page, "import-summary")).toContainText("有效 3 条");
    await expect(training(page, "map-user")).toHaveValue("instruction");
    await expect(training(page, "map-context")).toHaveValue("input");
    await expect(training(page, "map-assistant")).toHaveValue("output");
    await training(page, "apply").click();
    await training(page, "review").click();

    const status = training(page, "status-filter");
    await status.selectOption("conflict");
    await expect(training(page, "table")).toHaveAttribute("aria-busy", "false");
    await expect(training(page, "row")).toHaveCount(0);
    await status.selectOption("pending");
    await expect(training(page, "row")).toHaveCount(3);
    for (const { input, output } of records) {
      const match = row(page, input || output);
      await match.click();
      await expect(training(page, "target")).toHaveValue(output);
      await training(page, "approve").click();
      await expect(match).toHaveCount(0);
    }

    await training(page, "export").click();
    await training(page, "validation-percent").fill("0");
    const exported = asJsonl(await download(page, "train"));
    const manifest = asJson(await download(page, "manifest"));
    expect(exported).toEqual(
      records.map(({ input, output }) => ({
        messages: [
          { role: "user", content: input ? `${instruction}\n\n${input}` : instruction },
          { role: "assistant", content: output },
        ],
      })),
    );
    expect(manifest.project.mapping).toMatchObject({
      user: "instruction",
      context: "input",
      assistant: "output",
    });
    expect(manifest.counts).toMatchObject({ approved: 3, conflict: 0, duplicate: 0, train: 3 });
    expect(consoleErrors).toEqual([]);
  });

  test("keeps valid JSONL records around bad rows and restores a classification project", async ({
    page,
    consoleErrors,
  }) => {
    await openWorkbench(page);
    await createProject(page, "虚构工单分类", "classification");
    const jsonl = [
      JSON.stringify({ source: "000007", text: "   怎么更新虚构账号？  ", label: "账号" }),
      '{"invalid":',
      "[7, 8]",
      JSON.stringify({ source: "000008", text: "   怎么查看虚构货运？  ", label: "物流" }),
    ].join("\n");
    await importText(page, "fixture.jsonl", jsonl);
    await expect(training(page, "import-summary")).toContainText(/(?:坏行|拒绝|拒收)\D*2/);
    await expect(training(page, "table")).toContainText("000007");
    await training(page, "view-rejected").click();
    await expect(training(page, "row")).toHaveCount(2);
    await expect(training(page, "table")).toContainText("不是有效的 JSON");
    await expect(training(page, "table")).toContainText("必须是一个对象");
    await training(page, "view-raw").click();
    await training(page, "apply").click();
    await training(page, "review").click();
    await row(page, "怎么更新虚构账号？").click();
    await expect(training(page, "target")).toHaveValue("账号");
    await training(page, "target").press("Control+Enter");
    await expect(row(page, "怎么更新虚构账号？")).toHaveCount(0);

    await page.reload();
    await training(page, "review").click();
    await training(page, "status-filter").selectOption("approved");
    await expect(training(page, "row")).toHaveCount(1);
    await expect(training(page, "row").first()).toContainText("怎么更新虚构账号？");
    await training(page, "export").click();
    await training(page, "validation-percent").fill("0");
    expect(asJsonl(await download(page, "train"))).toEqual([
      { text: "怎么更新虚构账号？", label: "账号" },
    ]);
    expect(consoleErrors).toEqual([]);
  });

  test("imports Dolma-style gzip JSONL and reports a truncated archive separately", async ({
    page,
    consoleErrors,
  }) => {
    await page.route(`${api}/**`, (route) => route.abort());
    const records = [
      { user: "如何查找演示文档？café 🧪", assistant: "打开虚构资料库。" },
      { user: "接着要看哪项示例？", assistant: "示例说明含中文、重音和表情 🌏。" },
    ];
    const compressed = gzipSync(
      `${JSON.stringify(records[0])}\n{"user":\n${JSON.stringify(records[1])}\n`,
    );

    await openWorkbench(page);
    await createProject(page, "合成压缩 JSONL 检查");
    await expect(training(page, "file")).toHaveAttribute("accept", /\.json\.gz(?:,|$)/u);
    await importText(page, "synthetic-dolma-format.json.gz", compressed);
    await expect(training(page, "import-summary")).toContainText("有效 2 条 · 拒收 1 条");
    await training(page, "view-rejected").click();
    await expect(training(page, "row")).toHaveCount(1);
    await expect(training(page, "row")).toContainText("第 2 行");
    await expect(training(page, "row")).toContainText("不是有效的 JSON");

    await training(page, "apply").click();
    await training(page, "review").click();
    for (const { user } of records) {
      const candidate = row(page, user);
      await candidate.click();
      await training(page, "approve").click();
      await expect(candidate).toHaveCount(0);
    }
    await training(page, "export").click();
    await training(page, "validation-percent").fill("0");
    expect(asJsonl(await download(page, "train"))).toEqual(
      records.map(({ user, assistant }) => ({
        messages: [
          { role: "user", content: user },
          { role: "assistant", content: assistant },
        ],
      })),
    );
    const manifest = asJson(await download(page, "manifest"));
    expect(manifest.sources).toMatchObject([
      { format: "jsonl-gzip", processed: 3, accepted: 2, rejected: 1 },
    ]);
    expect(manifest.counts).toMatchObject({
      imported: 2,
      importRejected: 1,
      approved: 2,
      train: 2,
    });

    await training(page, "prep").click();
    await importText(page, "synthetic-truncated.jsonl.gz", compressed.subarray(0, -8));
    await expect(
      page.getByRole("alert").filter({ hasText: /gzip|压缩|解压|损坏|截断/iu }),
    ).toBeVisible();
    await expect(
      page.getByRole("listitem").filter({ hasText: "synthetic-truncated.jsonl.gz" }),
    ).toContainText("导入失败");
    await expect(training(page, "import-summary")).toContainText("有效 2 条 · 拒收 1 条");
    expect(consoleErrors).toEqual([]);
  });

  test("imports JSON array conversations around a non-object item on the same line", async ({
    page,
    consoleErrors,
  }) => {
    const first = {
      messages: [
        { role: "user", content: '分析示例请求\n保留 "引号"、[数组] 和 {对象}。' },
        { role: "assistant", content: '已核对示例值 "A, B"。' },
      ],
      metadata: { tags: ["虚构", { label: "复核" }] },
    };
    const second = { instruction: "描述虚构工单的下一步。", output: "请打开演示记录。" };
    const array = `[\n  ${JSON.stringify(first)}, false, ${JSON.stringify(second)}\n]\n`;

    await openWorkbench(page);
    await createProject(page, "虚构 JSON 数组样本");
    await importText(page, "wizardlm-format.json", array);
    await expect(training(page, "import-summary")).toContainText("有效 2 条 · 拒收 1 条");
    await training(page, "view-rejected").click();
    await expect(training(page, "row")).toHaveCount(1);
    await expect(training(page, "row")).toContainText("第 2 项");
    await expect(training(page, "row")).toContainText("每条记录必须是一个对象");
    await expect(training(page, "row")).toContainText("false");

    await training(page, "apply").click();
    await training(page, "review").click();
    await expect(training(page, "row")).toHaveCount(2);
    for (const [prompt, index] of [
      ["分析示例请求", 1],
      [second.instruction, 3],
    ]) {
      const candidate = row(page, prompt);
      await candidate.getByRole("button", { name: `打开第 ${index} 项` }).click();
      await training(page, "approve").click();
      await expect(candidate).toHaveCount(0);
    }

    await training(page, "export").click();
    await training(page, "validation-percent").fill("0");
    expect(asJsonl(await download(page, "train"))).toEqual([
      { messages: first.messages },
      {
        messages: [
          { role: "user", content: second.instruction },
          { role: "assistant", content: second.output },
        ],
      },
    ]);
    const manifest = asJson(await download(page, "manifest"));
    expect(manifest.counts).toMatchObject({
      imported: 2,
      importRejected: 1,
      approved: 2,
      train: 2,
    });
    expect(manifest.sources).toMatchObject([
      { format: "json", processed: 3, accepted: 2, rejected: 1 },
    ]);
    expect(consoleErrors).toEqual([]);
  });

  test("rejects stale SFT approval from another tab without losing either draft", async ({
    page,
    consoleErrors,
  }) => {
    await openWorkbench(page);
    await createProject(page, "合成双标签复核");
    await importText(page, "stale.csv", "user,assistant\n虚构申请流程,最初答案");
    await training(page, "apply").click();
    await training(page, "review").click();
    await training(page, "row").click();
    const stale = await page.context().newPage();
    try {
      await openWorkbench(stale);
      await training(stale, "review").click();
      await training(stale, "row").click();
      await training(stale, "target").fill("旧标签页改稿");
      await training(page, "target").fill("先通过的新稿");
      await training(page, "target").press("Control+Enter");
      await expect(training(page, "row")).toHaveCount(0);
      await training(stale, "approve").click();
      await expect(stale.getByRole("alert")).toContainText("记录已更新");
      await expect(training(stale, "target")).toHaveValue("旧标签页改稿");
      await page.reload();
      await training(page, "review").click();
      await training(page, "status-filter").selectOption("approved");
      await training(page, "row").click();
      await expect(training(page, "target")).toHaveValue("先通过的新稿");
    } finally {
      await stale.close();
    }
    expect(consoleErrors).toEqual([]);
  });

  test("rejects stale QA samples and permits correcting a newly saved QA decision", async ({
    page,
    consoleErrors,
  }) => {
    await openWorkbench(page);
    await createProject(page, "合成抽检更正");
    await importText(page, "qa.csv", "user,assistant\n如何提交示例？,使用演示表单。");
    await training(page, "apply").click();
    await training(page, "review").click();
    await training(page, "row").click();
    await training(page, "approve").click();
    await expect(training(page, "row")).toHaveCount(0);
    await training(page, "quality").click();
    await training(page, "qa-sample").click();
    await expect(training(page, "qa-stats")).toContainText("种子 42");
    const stale = await page.context().newPage();
    try {
      await openWorkbench(stale);
      await training(stale, "quality").click();
      await expect(training(stale, "qa-stats")).toContainText("种子 42");
      await training(page, "qa-seed").fill("73");
      await training(page, "qa-sample").click();
      await expect(training(page, "qa-stats")).toContainText("种子 73");
      await training(stale, "qa-pass").click();
      await expect(stale.getByRole("alert")).toContainText("抽检样本已更新");
    } finally {
      await stale.close();
    }
    await training(page, "qa-pass").click();
    await expect(training(page, "qa-stats")).toContainText("通过率 100%");
    await training(page, "qa-fail").click();
    await expect(training(page, "qa-stats")).toContainText("通过率 0%");
    await expect(training(page, "qa-pass")).toBeDisabled();
    await training(page, "review").click();
    await expect(training(page, "row")).toHaveCount(1);
    expect(consoleErrors).toEqual([]);
  });

  test("keeps all ShareGPT turns in review, QA and export while blocking unsupported source roles", async ({
    page,
    consoleErrors,
  }) => {
    await page.route(`${api}/**`, (route) => route.abort());
    const first = [
      { from: "system", value: "只处理虚构服务。" },
      { from: "human", value: "怎样创建虚构工单？" },
      { from: "gpt", value: "请先打开演示表单。" },
      { from: "human", value: "应该填写哪些示例字段？" },
      { from: "gpt", value: "填写示例标题和说明。".repeat(60) + "长答结尾。" },
    ];
    const second = [
      { from: "human", value: "在哪里修改演示通知？" },
      { from: "gpt", value: "打开虚构通知设置。" },
    ];
    const unsupported = [
      { from: "human", value: "读取虚构设备状态。" },
      { from: "tool", value: "模拟工具文本。" },
      { from: "observation", value: "模拟观察文本。" },
      { from: "gpt", value: "这只是示例状态。" },
    ];
    const records = [first, second, unsupported].map((conversations) => ({ conversations }));

    await openWorkbench(page);
    await createProject(page, "合成 ShareGPT 会话");
    await importText(page, "synthetic-sharegpt.json", JSON.stringify(records));
    await expect(training(page, "import-summary")).toContainText("有效 3 条");
    await expect(training(page, "map-messages")).toHaveValue("conversations");
    await training(page, "apply").click();
    await training(page, "review").click();

    const status = training(page, "status-filter");
    await status.selectOption("invalid");
    await expect(training(page, "table")).toHaveAttribute("aria-busy", "false");
    await expect(training(page, "row")).toHaveCount(1);
    await training(page, "row").click();
    await training(page, "target").fill("仅替换最终的示例回答。");
    await expect(training(page, "approve")).toBeDisabled();

    await status.selectOption("pending");
    await expect(training(page, "row")).toHaveCount(2);
    const multiTurn = row(page, first[3].value);
    await multiTurn.click();
    const transcript = training(page, "sft-conversation");
    await training(page, "sft-conversation-toggle").click();
    for (const { value } of first) await expect(transcript).toContainText(value);
    const rendered = await transcript.innerText();
    const offsets = first.map(({ value }) => rendered.indexOf(value));
    expect(offsets.every((offset) => offset >= 0)).toBe(true);
    expect(offsets).toEqual([...offsets].sort((left, right) => left - right));
    await training(page, "approve").click();
    await expect(multiTurn).toHaveCount(0);

    const singleTurn = row(page, second[0].value);
    await singleTurn.click();
    await training(page, "approve").click();
    await expect(singleTurn).toHaveCount(0);
    await training(page, "quality").click();
    await training(page, "qa-sample").click();
    const toggles = training(page, "sft-conversation-toggle");
    await expect(toggles).toHaveCount(2);
    for (const toggle of await toggles.all()) await toggle.click();
    await expect(transcript).toContainText([first[2].value]);
    await expect(transcript).toContainText([first[4].value]);
    await training(page, "export").click();
    await training(page, "validation-percent").fill("0");
    const roles = { system: "system", human: "user", gpt: "assistant" };
    expect(asJsonl(await download(page, "train"))).toEqual(
      [first, second].map((conversation) => ({
        messages: conversation.map(({ from, value }) => ({ role: roles[from], content: value })),
      })),
    );
    const manifest = asJson(await download(page, "manifest"));
    expect(manifest.project.mapping.messages).toBe("conversations");
    expect(manifest.counts).toMatchObject({ imported: 3, approved: 2, invalid: 1, train: 2 });
    expect(consoleErrors).toEqual([]);
  });

  test("reviews flat and conversational preferences and exports canonical DPO pairs", async ({
    page,
    consoleErrors,
  }) => {
    const flat = {
      prompt: "如何查询虚构工单？",
      chosen: "不检查工单。",
      rejected: "打开演示记录查询。",
    };
    const native = {
      prompt: "如何更新示例通知？",
      chosen: "打开虚构通知设置。",
      rejected: "跳过设置，直接关闭示例。",
    };
    const same = {
      prompt: "如何给这个演示做记录？",
      chosen: "按表单登记。",
      rejected: " 按表单登记。 ",
    };
    const user = (content) => ({ role: "user", content });
    const assistant = (content) => ({ role: "assistant", content });
    const records = [
      flat,
      {
        prompt: native.prompt,
        chosen: [user(native.prompt), assistant(native.chosen)],
        rejected: [user(native.prompt), assistant(native.rejected)],
      },
      same,
    ];

    await openWorkbench(page);
    await createProject(page, "虚构偏好排序", "preference");
    await importText(
      page,
      "ultrafeedback-format.jsonl",
      records.map((record) => JSON.stringify(record)).join("\n"),
    );
    await expect(training(page, "import-summary")).toContainText("有效 3 条");
    for (const field of ["prompt", "chosen", "rejected"]) {
      await expect(training(page, `map-${field}`)).toHaveValue(field);
    }
    await training(page, "apply").click();
    await training(page, "review").click();
    const rubric = "优先选择能完成虚构操作、步骤准确的回答。";
    await training(page, "rubric-toggle").click();
    await training(page, "rubric-text").fill(rubric);
    await training(page, "rubric-save").click();
    await expect(training(page, "rubric-toggle")).toContainText("v2");

    const status = training(page, "status-filter");
    await status.selectOption("invalid");
    await expect(training(page, "row")).toHaveCount(1);
    await expect(row(page, same.prompt)).toHaveCount(1);
    await row(page, same.prompt).click();
    await expect(training(page, "target")).toHaveValue(same.chosen);
    await expect(training(page, "rejected-target")).toHaveValue(same.chosen);
    await expect(training(page, "approve")).toBeDisabled();

    await status.selectOption("pending");
    await expect(training(page, "row")).toHaveCount(2);
    await row(page, flat.prompt).click();
    await expect(training(page, "target")).toHaveValue(flat.chosen);
    await expect(training(page, "rejected-target")).toHaveValue(flat.rejected);
    await training(page, "swap-pair").click();
    await expect(training(page, "target")).toHaveValue(flat.rejected);
    await expect(training(page, "rejected-target")).toHaveValue(flat.chosen);
    await training(page, "approve").click();
    await expect(row(page, flat.prompt)).toHaveCount(0);

    await row(page, native.prompt).click();
    await expect(training(page, "target")).toHaveValue(native.chosen);
    await expect(training(page, "rejected-target")).toHaveValue(native.rejected);
    await training(page, "approve").click();
    await expect(row(page, native.prompt)).toHaveCount(0);

    await training(page, "quality").click();
    await training(page, "rubric-toggle").click();
    await expect(training(page, "rubric")).toContainText(rubric);
    await training(page, "qa-sample").click();
    await expect(training(page, "qa-chosen")).toHaveCount(2);
    await expect(training(page, "qa-rejected")).toHaveCount(2);
    await expect(training(page, "qa-chosen").filter({ hasText: flat.rejected })).toHaveCount(1);
    await expect(training(page, "qa-rejected").filter({ hasText: flat.chosen })).toHaveCount(1);

    await training(page, "export").click();
    await training(page, "validation-percent").fill("0");
    expect(asJsonl(await download(page, "train"))).toEqual([
      {
        prompt: [user(flat.prompt)],
        chosen: [assistant(flat.rejected)],
        rejected: [assistant(flat.chosen)],
      },
      {
        prompt: [user(native.prompt)],
        chosen: [assistant(native.chosen)],
        rejected: [assistant(native.rejected)],
      },
    ]);
    const manifest = asJson(await download(page, "manifest"));
    expect(manifest.project).toMatchObject({
      template: "preference",
      rubricSha256: createHash("sha256").update(rubric).digest("hex"),
      mapping: { prompt: "prompt", chosen: "chosen", rejected: "rejected" },
    });
    expect(manifest.counts).toMatchObject({ imported: 3, approved: 2, invalid: 1, train: 2 });
    expect(consoleErrors).toEqual([]);
  });

  test("masks synthetic IPv4 and credentials in AI previews, requests and opt-in local exports", async ({
    page,
    consoleErrors,
  }) => {
    await page.route("**/*", (route) => {
      const { hostname } = new URL(route.request().url());
      return hostname === "localhost" || hostname === "127.0.0.1"
        ? route.fallback()
        : route.abort();
    });
    await page.route(`${api}/**`, (route) => route.abort());
    const requests = [];
    await page.route(`${api}/annotate`, (route) => {
      const payload = route.request().postDataJSON();
      requests.push(payload);
      return route.fulfill({
        json: {
          format: "sft",
          model: "qwen-plus",
          suggestions: payload.rows.map(({ id }) => ({ id, answer: "合成建议。", reason: "测试" })),
          usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
        },
      });
    });

    const messages = [
      {
        role: "system",
        content: "历史地址 198.51.100.4；Authorization: Bearer fixture-only-history",
      },
      {
        role: "user",
        content:
          '示例请求来自 192.0.2.10，api_key="fixture-only-demo-value"，Authorization: Bearer fixture-only-bearer。',
      },
      {
        role: "assistant",
        content: '示例回复引用 203.0.113.8 和 api_key="fixture-only-target"。',
      },
    ];
    const originals = [
      "192.0.2.10",
      "198.51.100.4",
      "203.0.113.8",
      "fixture-only-demo-value",
      "fixture-only-bearer",
      "fixture-only-history",
      "fixture-only-target",
    ];
    const expectMasked = (value) => {
      for (const original of originals) expect(value).not.toContain(original);
      expect(value.match(/\[IPv4\]/gu) ?? []).toHaveLength(3);
      expect(value.match(/\[凭据\]/gu) ?? []).toHaveLength(4);
    };

    await openWorkbench(page, mockGateway);
    await createProject(page, "合成敏感字段保护验证");
    await importText(page, "synthetic-privacy.jsonl", JSON.stringify({ messages }));
    await expect(training(page, "redact-ipv4")).not.toBeChecked();
    await expect(training(page, "redact-credentials")).not.toBeChecked();
    await training(page, "apply").click();
    await training(page, "ai").click();
    await training(page, "ai-token").fill(mockToken);
    await page.getByRole("checkbox", { name: "包含此前的系统与多轮对话上下文" }).check();
    await page.getByRole("checkbox", { name: "包含现有参考回复，用于修订" }).check();
    const preview = page.getByRole("textbox", { name: "第一条发送预览" });
    await expect(preview).toHaveValue(/existingAssistant/u);
    const previewText = await preview.inputValue();
    expectMasked(previewText);
    expect(JSON.parse(previewText)).toMatchObject({
      messages: [{ role: "system" }, { role: "user" }],
      existingAssistant: expect.stringContaining("[IPv4]"),
    });
    expect(requests).toHaveLength(0);

    await training(page, "ai-confirm").check();
    await training(page, "ai-run").click();
    await expect(training(page, "ai-progress")).toContainText(/已完成 · 已保存 1\/1/);
    expect(requests).toHaveLength(1);
    expect(requests[0].rows[0].text).toBe(previewText);
    expectMasked(JSON.stringify(requests[0]));

    await training(page, "prep").click();
    await training(page, "view-raw").click();
    await expect(training(page, "table")).toContainText("fixture-only-demo-value");
    await training(page, "redact-ipv4").check();
    await training(page, "redact-credentials").check();
    await training(page, "apply").click();
    await training(page, "review").click();
    await row(page, "示例请求来自").click();
    await training(page, "approve").click();
    await expect(row(page, "示例请求来自")).toHaveCount(0);
    await training(page, "export").click();
    await training(page, "validation-percent").fill("0");
    const exported = asJsonl(await download(page, "train"));
    expect(exported).toHaveLength(1);
    expect(exported[0].messages.map(({ role }) => role)).toEqual(["system", "user", "assistant"]);
    expectMasked(JSON.stringify(exported[0]));
    const manifest = asJson(await download(page, "manifest"));
    expect(manifest.project.recipe).toMatchObject({ redactIpv4: true, redactCredentials: true });
    expect(consoleErrors).toEqual([]);
  });

  test("keeps mocked AI suggestions pending until a person applies and approves them", async ({
    page,
    consoleErrors,
  }) => {
    const submitted = [];
    const suggestedAnswer = "模拟回复。请从虚构系统的记录页面确认。";
    await page.route(`${api}/annotate`, (route) => {
      const payload = route.request().postDataJSON();
      submitted.push(payload);
      return route.fulfill({
        json: {
          format: "sft",
          model: "qwen-plus",
          suggestions: payload.rows.map(({ id }) => ({
            id,
            answer: suggestedAnswer,
            reason: "模拟依据",
          })),
          usage: { inputTokens: 40, outputTokens: 30, totalTokens: 70 },
        },
      });
    });

    await openWorkbench(page, mockGateway);
    await createProject(page, "虚构工单试标");
    await importText(
      page,
      "ai-fixture.csv",
      "source,user,assistant\nprivate-source,如何更新虚构记录？,原始回复",
    );
    await training(page, "apply").click();
    await training(page, "ai").click();
    await training(page, "ai-token").fill(mockToken);
    await training(page, "ai-confirm").check();
    await training(page, "ai-run").click();
    await expect.poll(() => submitted.length).toBe(1);
    await expect(training(page, "ai-progress")).toContainText("已保存 1/1");
    expect(JSON.stringify(submitted[0])).toContain("如何更新虚构记录？");
    expect(JSON.stringify(submitted[0])).not.toContain("private-source");

    await training(page, "review").click();
    await row(page, "如何更新虚构记录？").click();
    await expect(training(page, "ai-suggestion")).toContainText(suggestedAnswer);
    await expect(training(page, "target")).toHaveValue("原始回复");

    await page.reload();
    await training(page, "review").click();
    await training(page, "status-filter").selectOption("pending");
    await row(page, "如何更新虚构记录？").click();
    await expect(training(page, "ai-suggestion")).toContainText(suggestedAnswer);
    await training(page, "ai-apply").click();
    await expect(training(page, "target")).toHaveValue(suggestedAnswer);
    await training(page, "approve").click();
    await training(page, "status-filter").selectOption("approved");
    await expect(row(page, "如何更新虚构记录？")).toHaveCount(1);
    await row(page, "如何更新虚构记录？").click();
    await expect(training(page, "ai-apply")).toBeDisabled();
    await expect(training(page, "ai-suggestion")).toContainText("历史百炼建议");
    expect(consoleErrors).toEqual([]);
  });

  test("retains completed AI suggestions when a later batch hits its rate limit", async ({
    page,
    consoleErrors,
  }) => {
    const requests = [];
    await page.route(`${api}/annotate`, (route) => {
      const payload = route.request().postDataJSON();
      requests.push(payload.rows.map(({ text }) => text));
      if (requests.length === 2) {
        return route.fulfill({
          status: 429,
          json: { error: { code: "gateway_rate_limit", message: "模拟网关限流" } },
        });
      }
      return route.fulfill({
        json: {
          format: "sft",
          model: "qwen-plus",
          suggestions: payload.rows.map(({ id }) => ({
            id,
            answer: "独立示例建议。",
            reason: "示例",
          })),
          usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
        },
      });
    });
    await openWorkbench(page, { ...mockGateway, maxRowsByFormat: { sft: 1, classification: 200 } });
    await createProject(page, "虚构工单续跑");
    await importText(
      page,
      "ai-resume.csv",
      "source,user,assistant\nfirst,第一条虚构问题,第一条原始回复\nsecond,第二条虚构问题,第二条原始回复",
    );
    await training(page, "apply").click();
    await training(page, "ai").click();
    await training(page, "ai-token").fill(mockToken);
    await training(page, "ai-confirm").check();
    await training(page, "ai-run").click();
    await expect(training(page, "ai-progress")).toContainText(/已暂停 · 已保存 1\/2/);
    expect(requests).toEqual([["第一条虚构问题"], ["第二条虚构问题"]]);

    await page.reload();
    await training(page, "ai").click();
    await page.getByRole("button", { name: "预览剩余记录" }).click();
    await expect(training(page, "ai-token")).toHaveValue("");
    await training(page, "ai-token").fill(mockToken);
    await expect(training(page, "ai-run")).toBeDisabled();
    await training(page, "ai-confirm").check();
    await training(page, "ai-run").click();
    await expect(training(page, "ai-progress")).toContainText(/已完成 · 已保存 1\/1/);
    expect(requests).toEqual([["第一条虚构问题"], ["第二条虚构问题"], ["第二条虚构问题"]]);
    await expect(page.getByRole("button", { name: "预览剩余记录" })).toHaveCount(0);
    expect(consoleErrors.filter((message) => !message.includes("status of 429"))).toEqual([]);
  });
});
