// The original canvas and training entry may share an origin. Keep this explicit
// handoff out of both databases, autosaves, query strings and network requests.
const PREFIX = "#canvas-transfer=";
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_ROW_BYTES = 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MIME = "application/x-ndjson";
const EXPIRED = "画布交接已过期。请在原画布重新发送，或下载 JSONL 后导入。";

export function canvasFile(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error("Connect a non-empty dataset.");
  const encoder = new TextEncoder();
  const parts = [];
  let chunk = "";
  let total = 0;
  for (const [index, row] of rows.entries()) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`Row ${index + 1} must be a JSON object.`);
    }
    let line;
    try {
      line = JSON.stringify(row);
    } catch {
      throw new Error(`Row ${index + 1} cannot be converted to JSON.`);
    }
    if (!line?.startsWith("{")) throw new Error(`Row ${index + 1} must be a JSON object.`);
    const bytes = encoder.encode(line).length;
    if (bytes > MAX_ROW_BYTES) throw new Error(`Row ${index + 1} exceeds 1 MiB.`);
    total += bytes + 1;
    if (total > MAX_FILE_BYTES) {
      throw new Error("Canvas transfer exceeds 64 MiB. Split the dataset with Slice first.");
    }
    chunk += line + "\n";
    if (chunk.length >= 256 * 1024) {
      parts.push(chunk);
      chunk = "";
    }
  }
  if (chunk) parts.push(chunk);
  return new File(parts, `canvas-${Date.now()}.jsonl`, { type: MIME });
}

function openChannel(id) {
  if (typeof BroadcastChannel !== "function") {
    throw new Error("浏览器不支持跨页交接，请下载 JSONL 后导入。");
  }
  return new BroadcastChannel("datablocks-training:" + id);
}

export function sendCanvasTransfer(file, onFinish) {
  const url = new URL(import.meta.env.BASE_URL + "training.html", window.location.href);
  if (url.origin !== window.location.origin) throw new Error("Use JSONL for another origin.");
  const id = crypto.randomUUID();
  url.hash = PREFIX + id;
  const channel = openChannel(id);
  const expires = Date.now() + TIMEOUT_MS;
  const timer = setTimeout(() => finish(false), TIMEOUT_MS);
  function cancel() {
    clearTimeout(timer);
    channel.close();
  }
  function finish(sent) {
    cancel();
    onFinish(sent);
  }
  channel.onmessage = ({ data }) => {
    if (data !== "ready") return;
    if (Date.now() >= expires) return finish(false);
    channel.postMessage({ file, name: file.name });
    finish(true);
  };
  try {
    window.open(url.href, "_blank", "noopener,noreferrer");
  } catch (error) {
    cancel();
    throw error;
  }
  return cancel;
}

export async function takeCanvasTransfer() {
  const { hash } = window.location;
  if (!hash.startsWith(PREFIX)) return null;
  const id = hash.slice(PREFIX.length);
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, "", pathname + search);
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(id)) throw new Error(EXPIRED);
  const channel = openChannel(id);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(EXPIRED)), TIMEOUT_MS);
      channel.onmessage = ({ data }) => {
        if (
          !(data?.file instanceof Blob) ||
          !data.file.size ||
          data.file.size > MAX_FILE_BYTES ||
          !/^canvas-\d+\.jsonl$/u.test(data.name)
        ) {
          reject(new Error("画布交接文件格式无效，请重新发送。"));
          return;
        }
        resolve(new File([data.file], data.name, { type: MIME }));
      };
      channel.postMessage("ready");
    });
  } finally {
    clearTimeout(timer);
    channel.close();
  }
}
