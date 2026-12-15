import { readFile } from "node:fs/promises";
import { expect, test } from "./fixtures.js";

test("a connected classic canvas passes exactly the displayed rows to a new training project", async ({
  app,
}) => {
  const { page } = app;
  const source = await app.addBlock("paste");
  await app.dragNode(source, -420, -140);
  const slice = await app.addBlock("slice");
  await app.dragNode(slice, -30, -140);
  const training = await app.addBlock("training");
  await app.dragNode(training, 340, -140);
  const input = source.getByRole("textbox");
  const send = training.getByTestId("canvas-send-training");
  await expect(training.getByTestId("canvas-training-need-data")).toBeVisible();
  await input.fill(JSON.stringify(["one", "two", "three"]));
  await app.connect(source, slice);
  await expect(slice.getByRole("spinbutton").last()).toHaveValue("3");
  await app.connect(slice, training);
  await expect(app.warningEdges()).toHaveCount(1);
  await expect(send).toHaveCount(0);

  const rows = ["甲", "乙", "丙"].map((suffix) => ({
    messages: [
      { role: "user", content: "虚构画布\n问题" + suffix },
      { role: "assistant", content: "答案" + suffix },
    ],
  }));
  await input.fill(JSON.stringify(rows));
  await expect(send).toBeVisible();
  await expect(app.warningEdges()).toHaveCount(0);
  await slice.getByRole("spinbutton").last().fill("2");
  await app.selectNode(training);
  await expect(page.getByTestId("output-view")).toContainText("答案甲");
  await expect(page.getByTestId("output-view")).not.toContainText("答案丙");
  await page.reload();
  await expect(send).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    training.getByTestId("canvas-download-training").click(),
  ]);
  const text = await readFile(await download.path(), "utf8");
  expect(text.trim().split("\n").map(JSON.parse)).toEqual(rows.slice(0, 2));

  const [target] = await Promise.all([page.context().waitForEvent("page"), send.click()]);
  const accept = target.getByTestId("training-transfer-accept");
  await expect(accept).toBeVisible();
  await expect(target).toHaveURL(/\/datablocks\/training\.html$/);
  await accept.click();
  await expect(target.getByTestId("training-import-summary")).toContainText("有效 2 条");
  await expect(target.getByTestId("training-table")).toContainText("答案乙");
  await target.reload();
  await target.getByTestId("training-prep").click();
  await expect(accept).toHaveCount(0);
  await expect(target.getByTestId("training-import-summary")).toContainText("有效 2 条");
});
