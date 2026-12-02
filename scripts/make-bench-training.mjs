import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_TRAINING_ROWS = 100_000;
export const TRAINING_ROW_BYTES = 1_048;
export const TRAINING_HEADER = "source,user,assistant\n";
export const TRAINING_CSV_PATH = fileURLToPath(
  new URL("../tmp/bench-training-v1.csv", import.meta.url),
);

const rowContent = (index) => {
  const source = String(Math.floor(index / 4)).padStart(8, "0");
  const item = String(index).padStart(8, "0");
  const prefix = `${source},工单 ${item} 的处理步骤是什么？`;
  const suffix = ",请在虚构系统中核对工单状态并记录处理结果。\n";
  const paddingBytes = TRAINING_ROW_BYTES - Buffer.byteLength(prefix + suffix);
  const note = "测试语料。";
  const noteBytes = Buffer.byteLength(note);
  const padding = note.repeat(Math.floor(paddingBytes / noteBytes));
  return `${prefix}${padding}${"x".repeat(paddingBytes % noteBytes)}${suffix}`;
};

export async function makeTrainingCsv({
  path = TRAINING_CSV_PATH,
  rows = DEFAULT_TRAINING_ROWS,
} = {}) {
  if (!Number.isSafeInteger(rows) || rows < 1 || rows > 100_000_000) {
    throw new Error("Row count must be an integer from 1 to 100,000,000.");
  }
  const bytes = Buffer.byteLength(TRAINING_HEADER) + TRAINING_ROW_BYTES * rows;
  const existing = await stat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing?.isFile() && existing.size === bytes) return { path, rows, bytes };

  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  const file = createWriteStream(temporary, { flags: "wx" });
  const closed = once(file, "close");
  closed.catch(() => {});
  try {
    file.write(TRAINING_HEADER);
    // Hold at most one batch in Node memory and honor stream backpressure.
    for (let start = 0; start < rows; start += 512) {
      const batch = [];
      for (let index = start; index < Math.min(start + 512, rows); index += 1) {
        batch.push(rowContent(index));
      }
      if (!file.write(batch.join(""))) await once(file, "drain");
    }
    file.end();
    await closed;
    await rename(temporary, path);
  } catch (error) {
    file.destroy();
    await closed.catch(() => {});
    await rm(temporary, { force: true });
    throw error;
  }
  return { path, rows, bytes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const path = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const rows = process.argv[3] ? Number(process.argv[3]) : undefined;
  console.log(JSON.stringify(await makeTrainingCsv({ path, rows })));
}
