import { createSha256 } from "./sha256.js";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 25_000;
const POLICY = "exact-normalized-user-turn-v1";

function holdoutError(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizePrompt(prompt) {
  return prompt
    .normalize("NFC")
    .replace(/[\s\p{White_Space}]+/gu, " ")
    .trim();
}

function readPrompt(line, lineNumber) {
  let prompt;
  try {
    const row = JSON.parse(line);
    if (
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      Object.hasOwn(row, "prompt") &&
      typeof row.prompt === "string"
    ) {
      prompt = normalizePrompt(row.prompt);
    }
  } catch {
    // The parser's error can include excerpts of the reference prompts.
  }
  if (!prompt) {
    throw holdoutError(
      "invalid_holdout_row",
      `评测清单第 ${lineNumber} 行必须是含有非空 prompt 文本的 JSON 对象。`,
    );
  }
  return prompt;
}

/** Load an all-or-nothing reference set without exposing its contents in the summary. */
export async function readEvaluationHoldout(file, { signal } = {}) {
  signal?.throwIfAborted();
  if (
    typeof file?.name !== "string" ||
    !/\.jsonl$/iu.test(file.name) ||
    typeof file.arrayBuffer !== "function"
  ) {
    throw holdoutError("invalid_holdout_format", "请选择 UTF-8 JSONL 格式的评测清单。");
  }
  if (file.size > MAX_BYTES) {
    throw holdoutError("holdout_too_large", "评测清单不能超过 5 MiB。");
  }

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    signal?.throwIfAborted();
    throw holdoutError("invalid_holdout_format", "无法读取评测清单。");
  }
  signal?.throwIfAborted();
  if (bytes.byteLength > MAX_BYTES) {
    throw holdoutError("holdout_too_large", "评测清单不能超过 5 MiB。");
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw holdoutError("invalid_holdout_utf8", "评测清单包含无法解码的 UTF-8 字节。");
  }
  if (!text.trim()) {
    throw holdoutError("empty_holdout", "评测清单没有可用记录。");
  }

  let referenceRows = 0;
  const prompts = new Set();
  function addLine(line) {
    signal?.throwIfAborted();
    if (referenceRows >= MAX_ROWS) {
      throw holdoutError("holdout_too_many_rows", "评测清单不能超过 25,000 条记录。");
    }
    referenceRows += 1;
    prompts.add(readPrompt(line, referenceRows));
  }

  let start = 0;
  for (const ending of text.matchAll(/\r?\n/gu)) {
    addLine(text.slice(start, ending.index));
    start = ending.index + ending[0].length;
  }
  if (start < text.length) addLine(text.slice(start));

  const hash = createSha256();
  hash.update(bytes);
  signal?.throwIfAborted();
  return {
    matches(messages) {
      return (
        Array.isArray(messages) &&
        messages.some(
          (message) =>
            message?.role === "user" &&
            typeof message.content === "string" &&
            prompts.has(normalizePrompt(message.content)),
        )
      );
    },
    summary: {
      policy: POLICY,
      referenceRows,
      uniquePrompts: prompts.size,
      sha256: hash.digestHex(),
    },
  };
}
