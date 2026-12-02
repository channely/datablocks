import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  DEFAULT_TRAINING_ROWS,
  TRAINING_CSV_PATH,
  makeTrainingCsv,
} from "./make-bench-training.mjs";

const BASE = process.argv[2] || "http://localhost:4173/datablocks/training.html";
const RUNS = Number(process.argv[3] || 3);
const ROWS = Number(process.env.TRAINING_BENCH_ROWS || DEFAULT_TRAINING_ROWS);
const TIMEOUT = 180_000;
const TARGET = { firstPreviewMs: 5_000, medianImportMs: 120_000, interactionP95Ms: 300 };

function pageSampling() {
  Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined });
  const samples = { mainJsHeapPeak: null, longTasks: [] };
  window.trainingBenchSamples = samples;
  const observer = new MutationObserver(() => {
    if (
      performance.getEntriesByName("training:import:start", "mark").length &&
      document.querySelector('[data-testid="training-row"]')
    ) {
      performance.mark("training:import:visible-preview");
      observer.disconnect();
    }
  });
  observer.observe(document, { childList: true, subtree: true });
  if (performance.memory) {
    setInterval(() => {
      samples.mainJsHeapPeak = Math.max(
        samples.mainJsHeapPeak ?? 0,
        performance.memory.usedJSHeapSize,
      );
    }, 100);
  }
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        samples.longTasks.push({ start: entry.startTime, duration: entry.duration });
      }
    }).observe({ type: "longtask" });
  }
}

async function chromiumMemorySampling(browser) {
  if (process.platform !== "linux") return async () => null;
  const session = await browser.newBrowserCDPSession();
  let peak = null;
  const sample = async () => {
    const info = await session.send("SystemInfo.getProcessInfo").catch(() => null);
    const memory = await Promise.all(
      (info?.processInfo ?? []).map(async ({ id }) => {
        const status = await readFile(`/proc/${id}/status`, "utf8").catch(() => "");
        return Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0) * 1024;
      }),
    );
    const total = memory.reduce((sum, value) => sum + value, 0);
    if (total) peak = Math.max(peak ?? 0, total);
  };
  let pending;
  const timer = setInterval(() => {
    if (!pending) pending = sample().finally(() => (pending = undefined));
  }, 150);
  return async () => {
    clearInterval(timer);
    await pending;
    await session.detach().catch(() => {});
    return peak;
  };
}

const waitForMark = async (page, name, timeout = TIMEOUT) => {
  let handle;
  try {
    handle = await page.waitForFunction(
      (name) => performance.getEntriesByName(name, "mark").at(-1)?.startTime,
      name,
      { timeout },
    );
  } catch (error) {
    const status = await page
      .getByRole("alert")
      .allTextContents()
      .catch(() => []);
    throw new Error(`Waiting for ${name}${status.length ? ` (${status.join(" · ")})` : ""}`, {
      cause: error,
    });
  }
  const timestamp = await handle.jsonValue();
  await handle.dispose();
  return timestamp;
};

const round = (duration) => Math.round(duration * 10) / 10;
const percentile = (values, fraction) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
};

async function pageInteraction(page, trigger) {
  await page.evaluate(() => {
    performance.clearMarks("training:page:request");
    performance.clearMarks("training:page:render");
  });
  await trigger();
  const request = await waitForMark(page, "training:page:request", 10_000);
  const render = await waitForMark(page, "training:page:render", 10_000);
  return round(render - request);
}

async function measureExport(page) {
  let approved = 0;
  for (; approved < 5; approved += 1) {
    await expect(page.getByTestId("training-table")).toHaveAttribute("aria-busy", "false");
    const pending = page.getByTestId("training-row").first();
    if (!(await pending.isVisible())) break;
    const previous = await pending.innerText();
    await pending.click();
    await page.getByTestId("training-approve").click();
    await page.waitForFunction(
      (previous) => document.querySelector('[data-testid="training-row"]')?.innerText !== previous,
      previous,
    );
  }
  await page.getByTestId("training-export").click();
  await page.getByTestId("training-validation-percent").fill("0");
  const started = performance.now();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("training-download-train").click(),
  ]);
  const file = await download.path();
  const ms = round(performance.now() - started);
  const rows = (await readFile(file, "utf8")).split("\n").filter(Boolean).length;
  if (rows !== approved) throw new Error(`Expected ${approved} approved rows, exported ${rows}.`);
  return { rows, ms, bytes: (await stat(file)).size };
}

async function run(browser, path) {
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width: 1440, height: 1000 },
  });
  await context.addInitScript(pageSampling);
  const page = await context.newPage();
  const stopMemorySampling = await chromiumMemorySampling(browser);
  try {
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.getByTestId("training-project-name").fill("合成性能基准");
    await page.getByTestId("training-create").click();
    const input = page.getByTestId("training-file");
    await expect(input).toBeEnabled();
    await input.setInputFiles(path);
    const started = await waitForMark(page, "training:import:start", 10_000);
    const preview = await waitForMark(page, "training:import:visible-preview");
    const firstBatch = await waitForMark(page, "training:import:preview");
    const imported = await waitForMark(page, "training:import:done");

    const applyStart = await page.evaluate(() => performance.now());
    await page.getByTestId("training-apply").click();
    const applied = await waitForMark(page, "training:recipe:done");
    await page.getByTestId("training-review").click();
    await page.getByTestId("training-row").first().waitFor();

    const pageMs = [];
    const next = page.getByTestId("training-next");
    for (let step = 0; step < 20 && (await next.isEnabled()); step += 1) {
      pageMs.push(await pageInteraction(page, () => next.click()));
    }
    const filter = page.getByTestId("training-status-filter");
    const filterMs = [];
    for (let index = 0; index < 10; index += 1) {
      const value = (await filter.inputValue()) === "pending" ? "" : "pending";
      filterMs.push(await pageInteraction(page, () => filter.selectOption(value)));
    }
    if ((await filter.inputValue()) !== "pending") await filter.selectOption("pending");
    const exported = await measureExport(page);

    const sampled = await page.evaluate(
      ({ started, imported }) => {
        const { mainJsHeapPeak, longTasks } = window.trainingBenchSamples;
        const importing = longTasks.filter(({ start }) => start >= started && start < imported);
        return {
          mainJsHeapPeakBytes: mainJsHeapPeak,
          importLongTaskCount: importing.length,
          importLongestTaskMs: Math.max(0, ...importing.map(({ duration }) => duration)),
        };
      },
      { started, imported },
    );
    return {
      firstPreviewMs: round(preview - started),
      firstBatchMs: round(firstBatch - started),
      importMs: round(imported - started),
      applyMs: round(applied - applyStart),
      pageMs,
      filterMs,
      exported,
      ...sampled,
      chromiumProcessRssPeakBytes: await stopMemorySampling(),
    };
  } catch (error) {
    await stopMemorySampling();
    throw error;
  } finally {
    await context.close();
  }
}

if (!Number.isInteger(RUNS) || RUNS < 1 || RUNS > 10) {
  throw new Error("Pass a run count from 1 to 10 after the workbench URL.");
}

const sample = await makeTrainingCsv({
  rows: ROWS,
  path:
    ROWS === DEFAULT_TRAINING_ROWS
      ? TRAINING_CSV_PATH
      : TRAINING_CSV_PATH.replace(/\.csv$/, `-${ROWS}.csv`),
});
const fixtureHash = createHash("sha256");
for await (const chunk of createReadStream(sample.path)) fixtureHash.update(chunk);
sample.sha256 = fixtureHash.digest("hex");
const browser = await chromium.launch({
  executablePath: process.env.TRAINING_CHROMIUM_EXEC_PATH || undefined,
  args: ["--enable-precise-memory-info"],
});
try {
  const measurements = [];
  for (let index = 0; index < RUNS; index += 1) {
    const measurement = await run(browser, sample.path);
    measurements.push(measurement);
    console.log(JSON.stringify({ run: index + 1, ...measurement }));
  }
  const summary = {
    firstPreviewMaxMs: Math.max(...measurements.map((value) => value.firstPreviewMs)),
    medianImportMs: percentile(
      measurements.map((value) => value.importMs),
      0.5,
    ),
    pageP95Ms: percentile(
      measurements.flatMap((value) => value.pageMs),
      0.95,
    ),
    filterP95Ms: percentile(
      measurements.flatMap((value) => value.filterMs),
      0.95,
    ),
  };
  const metTargets = {
    firstPreview: summary.firstPreviewMaxMs <= TARGET.firstPreviewMs,
    medianImport: summary.medianImportMs <= TARGET.medianImportMs,
    paging: summary.pageP95Ms !== null && summary.pageP95Ms <= TARGET.interactionP95Ms,
    filtering: summary.filterP95Ms !== null && summary.filterP95Ms <= TARGET.interactionP95Ms,
  };
  const report = {
    url: BASE,
    chromium: browser.version(),
    node: process.version,
    cpu: cpus()[0]?.model ?? null,
    logicalCpuCount: cpus().length,
    systemMemoryBytes: totalmem(),
    dataset: sample,
    target: TARGET,
    summary,
    metTargets,
    measurements,
    memoryNote:
      "100ms main-renderer JS heap samples and 150ms sum of Chromium process RSS on Linux. RSS may count shared pages more than once.",
  };
  const output = resolve("tmp/bench-training.json");
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ output, summary, metTargets }));
  if (process.env.TRAINING_BENCH_CHECK === "1" && !Object.values(metTargets).every(Boolean)) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
