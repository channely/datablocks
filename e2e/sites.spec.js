import { expect, test } from "./fixtures.js";

test("the static homepage opens the canvas and excludes script and remote blocks", async ({
  page,
  consoleErrors,
  baseURL,
}) => {
  const remote = [];
  const origin = new URL(baseURL).origin;
  page.context().on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith("http") && url.origin !== origin) remote.push(url.hostname);
  });
  await page.goto("/");
  await page.getByTestId("training-projects").click();
  const [canvas] = await Promise.all([
    page.context().waitForEvent("page"),
    page.getByTestId("open-canvas").click(),
  ]);
  await expect(canvas.getByTestId("terminal__input")).toBeVisible();
  await canvas.getByTestId("addblock").click();
  await expect(canvas.getByTestId("blockitem-training")).toBeVisible();
  for (const kind of ["js", "request", "spreadsheet", "geocode"]) {
    await expect(canvas.getByTestId("blockitem-" + kind)).toHaveCount(0);
  }
  await canvas.keyboard.press("Escape");
  const blocked = { elements: [{ id: "script", type: "js", position: { x: 0, y: 0 }, data: {} }] };
  await canvas.getByTestId("flow-import-input").setInputFiles({
    name: "local-only.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(blocked)),
  });
  await expect(canvas.getByTestId("terminal__output")).toContainText("Importing the flow failed");
  expect(remote).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
