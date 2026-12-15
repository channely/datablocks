import { expect, test } from "./fixtures.js";

const mockGateway = {
  available: true,
  model: "qwen-plus",
  models: ["qwen-plus", "qwen-flash"],
  maxRowsByFormat: { sft: 1, classification: 5 },
};

async function openAssistant(page, available = false) {
  await page.route("**/api/bailian/status", (route) =>
    route.fulfill({ json: available ? mockGateway : { available: false } }),
  );
  await page.goto("./training.html");
  await page.getByTestId("pipeline-assistant").click();
  await expect(page.getByRole("dialog", { name: "用文字编排管线" })).toBeVisible();
}

test("applies a local instruction to the graph only after explicit preview", async ({
  page,
  consoleErrors,
}) => {
  const calls = [];
  page.on("request", (request) => {
    if (request.method() === "POST") calls.push(request.url());
  });
  await openAssistant(page);
  const prompt = page.getByTestId("plan-prompt");
  const generate = page.getByTestId("plan-generate");
  await prompt.fill("清洗文本，抽检 210 条");
  await generate.click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("抽检");
  await expect(page.getByTestId("plan-apply")).toHaveCount(0);

  await prompt.fill("保留包含“订单”的记录");
  await generate.click();
  await expect(page.getByTestId("plan-preview")).toContainText("订单");
  await expect(page.getByTestId("pipe-node-filter")).toHaveCount(0);

  await prompt.fill("将“订单”替换为“工单”，保留包含“工单”的记录，AI 试标，抽检 3 条，验证集 15%");
  await expect(page.getByTestId("plan-apply")).toHaveCount(0);
  await generate.click();
  await page.getByTestId("plan-apply").click();
  await page.getByTestId("pipe-node-filter").click();
  await expect(page.getByTestId("pipe-text")).toHaveValue("工单");
  await expect(page.getByTestId("pipe-preview")).toContainText("在哪里查看工单进度");
  await page.getByTestId("pipe-node-quality").click();
  await expect(page.getByTestId("pipe-limit")).toHaveValue("3");
  await page.getByTestId("pipe-node-export").click();
  await expect(page.getByTestId("pipe-validationPercent")).toHaveValue("15");
  await page.getByTestId("pipe-node-ai").click();
  await page.getByTestId("pipe-limit").fill("2");
  await page.getByTestId("pipe-run").click();
  await page.getByTestId("training-ai").click();
  await expect(page.getByRole("spinbutton", { name: "最多处理条数" })).toHaveValue("2");
  await expect(page.getByTestId("training-ai-run")).toBeDisabled();
  expect(calls).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("uses only task instructions for mocked Bailian generation and rejects executable nodes", async ({
  page,
  consoleErrors,
}) => {
  const calls = [];
  const instruction = "验证集占 25%，保留包含“工单”的文本";
  await page.route("**/api/bailian/plan", (route) => {
    calls.push(route.request().postDataJSON());
    const plan =
      calls.length === 1
        ? { operations: [{ type: "script", code: "unauthorized code" }] }
        : {
            operations: [{ type: "filter", match: "includes", text: "工单" }],
            validationPercent: 25,
          };
    return route.fulfill({ json: { plan } });
  });
  await openAssistant(page, true);
  await page.getByTestId("plan-mode").selectOption("bailian");
  await page.getByTestId("plan-model").selectOption("qwen-flash");
  await page.getByTestId("plan-token").fill("synthetic-only-gateway-token");
  await page.getByTestId("plan-prompt").fill(instruction);
  await page.getByTestId("plan-generate").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("不支持");
  await expect(page.getByTestId("plan-apply")).toHaveCount(0);
  await page.getByTestId("plan-generate").click();
  await expect(page.getByTestId("plan-preview")).toContainText("25%");
  await page.getByTestId("plan-apply").click();
  await page.getByTestId("pipe-node-filter").click();
  await expect(page.getByTestId("pipe-text")).toHaveValue("工单");
  const payload = { instruction, model: "qwen-flash" };
  expect(calls).toEqual([payload, payload]);
  expect(consoleErrors).toEqual([]);
});

test("previews every outgoing batch including the rubric before sending", async ({
  page,
  consoleErrors,
}) => {
  await page.route("**/api/bailian/status", (route) => route.fulfill({ json: mockGateway }));
  await page.goto("./training.html");
  await page.getByTestId("training-project-name").fill("合成预览");
  await page.getByTestId("training-create").click();
  await page.getByTestId("training-file").setInputFiles({
    name: "synthetic.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("user,assistant\n虚构问题甲,答复甲\n虚构问题乙 demo@example.test,答复乙"),
  });
  await expect(page.getByTestId("training-import-summary")).toContainText("有效 2 条");
  await page.getByTestId("training-apply").click();
  await page.getByTestId("training-ai").click();
  const batches = page.getByTestId("training-ai-batches");
  await page.getByTestId("training-ai-batches-toggle").click();
  await batches.getByRole("combobox").selectOption("1");
  const body = JSON.parse(await batches.getByRole("textbox").inputValue());
  expect(body.rows).toEqual([{ id: "2", text: "虚构问题乙 [邮箱]" }]);
  expect(body.rubric).toBeTruthy();
  expect(consoleErrors).toEqual([]);
});
