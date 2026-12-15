import { readFile } from "node:fs/promises";
import { expect, test } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/bailian/status", (route) =>
    route.fulfill({ json: { available: false } }),
  );
  await page.addInitScript(() =>
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined }),
  );
  await page.goto("./training.html");
  await expect(page.getByTestId("pipe-preview")).toContainText("订单");
});

test("edits a real canvas, rejects invalid wiring, reconnects a step and reloads its version", async ({
  page,
  consoleErrors,
}) => {
  const t = (id) => page.getByTestId("pipe-" + id);
  const source = t("node-source");
  await expect(source).toBeVisible();
  await page.getByRole("button", { name: "缩小", exact: true }).click();
  await page.getByRole("button", { name: "适应画布" }).click();
  await expect(t("link-source-mapping")).toHaveCount(1);
  await source.hover();
  const start = await source.boundingBox();
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2 + 40, start.y + start.height / 2 + 50, {
    steps: 10,
  });
  await page.mouse.up();
  await expect.poll(async () => (await source.boundingBox()).x).toBeGreaterThan(start.x + 20);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(async () => Math.abs((await source.boundingBox()).x - start.x)).toBeLessThan(2);
  await page.getByRole("button", { name: "重做", exact: true }).click();
  await expect.poll(async () => (await source.boundingBox()).x).toBeGreaterThan(start.x + 20);
  const link = t("link-source-mapping");
  await page.getByRole("button", { name: "自动布局" }).click();
  await source.hover();
  await expect.poll(async () => Math.abs((await source.boundingBox()).x - start.x)).toBeLessThan(2);
  const box = await link.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await t("disconnect").click();
  await expect(link).toHaveCount(0);
  await t("run").click();
  await expect(page.getByRole("alert")).toContainText("接入");
  await expect(page.getByTestId("training-review")).toBeDisabled();
  await t("out-review").dragTo(t("in-mapping"));
  await expect(page.getByRole("alert")).toContainText("次序");
  await t("out-source").dragTo(t("in-mapping"));
  await expect(link).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await t("add-replace").click();
  await expect(page.getByRole("alert")).toContainText("查找内容");
  await t("find").fill("订单");
  await t("replace").fill("工单");
  await expect(t("preview")).toContainText("在哪里查看工单进度");
  await t("save").click();
  await t("library").click();
  const [download] = await Promise.all([page.waitForEvent("download"), t("download").click()]);
  const doc = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(doc.revision).toBe(1);
  expect(doc.flow.payloads).toEqual([]);
  expect(JSON.stringify(doc)).not.toContain("在哪里查看");
  await page.getByRole("button", { name: "关闭模板库" }).click();
  await t("delete").click();
  await expect(t("node-replace")).toHaveCount(0);
  await t("library").click();
  await t("load").first().click();
  await page.reload();
  await t("node-replace").click();
  await expect(t("replace")).toHaveValue("工单");
  await expect(t("preview")).toContainText("在哪里查看工单进度");
  expect(consoleErrors).toEqual([]);
});

test("runs the edited path and enforces sampling before delivering reviewed results", async ({
  page,
  consoleErrors,
}) => {
  const t = (id) => page.getByTestId(id);
  await t("pipe-add-replace").click();
  await t("pipe-find").fill("订单");
  await t("pipe-replace").fill("工单");
  await t("pipe-node-quality").click();
  await t("pipe-limit").fill("1");
  await t("pipe-minPass").fill("1");
  await t("pipe-node-export").click();
  await t("pipe-validationPercent").fill("0");
  await t("pipe-run").click();
  await page.getByRole("button", { name: "进入人工审核" }).click();
  const rows = t("training-row");
  await expect(rows.first()).toContainText("在哪里查看工单进度");
  await rows.first().click();
  await t("training-approve").click();
  await expect(rows.first()).not.toContainText("在哪里查看工单进度");
  await t("training-export").click();
  await expect(t("training-validation-percent")).toHaveValue("0");
  await expect(t("training-delivery-blocked")).toBeVisible();
  await expect(t("training-download-train")).toBeDisabled();
  await t("training-quality").click();
  await t("training-qa-sample").click();
  await t("training-qa-pass").first().click();
  await expect(t("training-qa-stats")).toContainText("已复核 1 条");
  await t("training-pipeline").click();
  await t("pipe-run").click();
  await expect(page.getByRole("status").filter({ hasText: "预处理完成" })).toBeVisible();
  await t("training-export").click();
  await expect(t("training-delivery-blocked")).toHaveCount(0);
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    t("training-download-train").click(),
  ]);
  const data = JSON.parse(await readFile(await file.path(), "utf8"));
  expect(data.messages.find((m) => m.role === "user").content).toContain("在哪里查看工单进度");
  const [receipt] = await Promise.all([
    page.waitForEvent("download"),
    t("training-download-manifest").click(),
  ]);
  const manifest = JSON.parse(await readFile(await receipt.path(), "utf8"));
  expect(manifest.pipeline.steps).toContain("replace");
  expect(manifest.pipeline.quality.minPass).toBe(1);
  expect(manifest.quality.pass).toBe(1);
  expect(consoleErrors).toEqual([]);
});

test("keeps a customized graph when importing a new SFT file and computes a profile branch", async ({
  page,
  consoleErrors,
}) => {
  const t = (id) => page.getByTestId(id);
  await t("pipe-add-replace").click();
  await t("pipe-find").fill("订单");
  await t("pipe-replace").fill("工单");
  await t("pipe-node-source").click();
  await t("training-file").setInputFiles({
    name: "sample.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("user,assistant\n订单进度,查询记录\n订单邮箱,email@example.com"),
  });
  await expect(t("pipe-preview")).toContainText("订单邮箱");
  await t("pipe-node-replace").click();
  await expect(t("pipe-preview")).toContainText("工单进度");
  await t("pipe-add-profile").click();
  await page.getByRole("button", { name: "统计全部数据" }).click();
  await expect(t("pipe-profile-stats")).toContainText("2 条");
  await expect(t("pipe-profile-stats")).toContainText("脱敏 1 处");
  await t("pipe-run").click();
  await page.getByRole("button", { name: "进入人工审核" }).click();
  await expect(t("training-row")).toHaveCount(2);
  await t("training-dashboard").click();
  await expect(t("training-dashboard-panel")).toBeVisible();
  expect(consoleErrors).toEqual([]);
});
