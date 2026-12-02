import Papa from "papaparse";

const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_BATCH_BYTES = 2 * MAX_RECORD_BYTES;
const MAX_BATCH_ROWS = 256;
const MAX_COLUMNS = 200;
const MAX_GZIP_FEED_BYTES = 4 * 1024;

const CR = 13;
const LF = 10;
const COMMA = 44;
const QUOTE = 34;
const BACKSLASH = 92;
const OPEN_ARRAY = 91;
const CLOSE_ARRAY = 93;
const OPEN_OBJECT = 123;
const CLOSE_OBJECT = 125;

function importError(code, message) {
  return Object.assign(new Error(message), { code });
}

function unsupportedFile() {
  return importError(
    "unsupported_file",
    "请选择 UTF-8 CSV、JSONL、JSON 数组文件或含 JSONL 的 .gz 文件。",
  );
}

export function getTrainingFormat(file) {
  const name = file.name?.toLowerCase() ?? "";
  if (/\.(?:jsonl|ndjson|json)\.gz$/u.test(name)) return "jsonl-gzip";
  if (/\.(?:gz|gzip|zip)$/u.test(name)) throw unsupportedFile();
  if (name.endsWith(".csv")) return "csv";
  if (/\.(?:jsonl|ndjson)$/.test(name)) return "jsonl";
  if (name.endsWith(".json")) return "json";
  if (file.type === "text/csv") return "csv";
  if (["application/jsonl", "application/ndjson", "application/x-ndjson"].includes(file.type)) {
    return "jsonl";
  }
  if (file.type === "application/json" && !name.includes(".")) return "json";
  throw unsupportedFile();
}

function appendRecordPart(record, chunk, from, to) {
  const length = to - from;
  if (!length) return;
  record.size += length;
  if (record.size > MAX_RECORD_BYTES) {
    record.parts = [];
  } else {
    record.parts.push(chunk.subarray(from, to));
  }
}

function recordBytes(record) {
  if (record.parts.length <= 1) return record.parts[0] ?? new Uint8Array();
  const bytes = new Uint8Array(record.size);
  let offset = 0;
  for (const part of record.parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function endsCsvRecord(byte, newline, state) {
  if (state.quoted) {
    if (!state.pendingQuote) {
      state.pendingQuote = byte === QUOTE;
      return false;
    }
    state.pendingQuote = false;
    // Adjacent quotes inside a quoted field encode an escaped quote.
    if (byte === QUOTE) return false;
    state.quoted = false;
  } else if (state.fieldStart && byte === QUOTE) {
    state.quoted = true;
    state.fieldStart = false;
    return false;
  }
  state.fieldStart = newline || byte === COMMA;
  return newline;
}

const hasUtf8Bom = (bytes) => bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;

async function utf8Reader(file, signal) {
  signal?.throwIfAborted();
  const prefix = new Uint8Array(await file.slice(0, 3).arrayBuffer());
  const offset = hasUtf8Bom(prefix) ? 3 : 0;
  return { reader: file.slice(offset).stream().getReader(), offset };
}

function stripStreamBom() {
  const prefix = new Uint8Array(3);
  let observed = 0;
  return new TransformStream({
    transform(chunk, output) {
      if (observed === prefix.length) {
        output.enqueue(chunk);
        return;
      }
      const count = Math.min(prefix.length - observed, chunk.length);
      prefix.set(chunk.subarray(0, count), observed);
      observed += count;
      if (observed < prefix.length) return;
      if (!hasUtf8Bom(prefix)) output.enqueue(prefix);
      if (count < chunk.length) output.enqueue(chunk.subarray(count));
    },
    flush(output) {
      if (observed && observed < prefix.length) output.enqueue(prefix.subarray(0, observed));
    },
  });
}

function gzipReader(file, signal) {
  signal?.throwIfAborted();
  let decompress;
  try {
    decompress = new DecompressionStream("gzip");
  } catch {
    throw importError("gzip_unavailable", "当前浏览器不支持 gzip 解压。请先解压文件并导入 JSONL。");
  }
  let compressedBytes = 0;
  const boundedInput = new TransformStream({
    transform(chunk, output) {
      compressedBytes += chunk.byteLength;
      // Limit the output a native transform can queue for each highly compressible input slice.
      for (let start = 0; start < chunk.byteLength; start += MAX_GZIP_FEED_BYTES) {
        output.enqueue(chunk.subarray(start, start + MAX_GZIP_FEED_BYTES));
      }
    },
  });
  const reader = file
    .stream()
    .pipeThrough(boundedInput, { signal })
    .pipeThrough(decompress, { signal })
    .pipeThrough(stripStreamBom(), { signal })
    .getReader();
  return { reader, offset: 0, compressedBytesRead: () => compressedBytes };
}

async function readFrameChunk(reader, compressed, signal) {
  try {
    return await reader.read();
  } catch (error) {
    if (!compressed) throw error;
    signal?.throwIfAborted();
    throw importError("invalid_gzip", "gzip 文件无法解压或完整性校验失败。请检查文件并重新导入。");
  }
}

async function* frameRecords(file, format, signal) {
  const compressed = format === "jsonl-gzip";
  const { reader, offset, compressedBytesRead } = compressed
    ? gzipReader(file, signal)
    : await utf8Reader(file, signal);
  let checkJsonRoot = compressed && file.name.toLowerCase().endsWith(".json.gz");
  let position = offset;
  let line = 1;
  let record = { parts: [], size: 0, line };
  let previousCR = false;
  let skipLF = false;
  const csv = { quoted: false, pendingQuote: false, fieldStart: true };

  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value: chunk, done } = await readFrameChunk(reader, compressed, signal);
      if (done) break;

      let start = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
        if (checkJsonRoot && !jsonSpace(byte)) {
          checkJsonRoot = false;
          if (byte === OPEN_ARRAY) {
            throw importError(
              "unsupported_gzip_json_array",
              "此压缩文件包含 JSON 数组。请先解压后按 JSON 数组导入，或转为每行一个对象的 JSONL。",
            );
          }
        }
        if (skipLF) {
          skipLF = false;
          if (byte === LF) {
            previousCR = false;
            start = index + 1;
            continue;
          }
        }

        const newline = byte === LF || byte === CR;
        const endsRecord = format === "csv" ? endsCsvRecord(byte, newline, csv) : newline;
        if (newline && !(previousCR && byte === LF)) line += 1;
        previousCR = byte === CR;

        if (endsRecord) {
          appendRecordPart(record, chunk, start, index);
          yield { ...record, bytesRead: compressedBytesRead?.() ?? position + index + 1 };
          record = { parts: [], size: 0, line };
          start = index + 1;
          skipLF = byte === CR;
        }
      }
      appendRecordPart(record, chunk, start, chunk.length);
      position += chunk.length;
    }

    if (record.size) {
      yield { ...record, bytesRead: compressedBytesRead?.() ?? position };
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function arrayError(line, description) {
  return importError("invalid_json_array", `JSON 数组在第 ${line} 行遇到问题。${description}`);
}

const jsonSpace = (byte) => byte === 32 || byte === 9 || byte === CR || byte === LF;

async function* frameArrayRecords(file, signal) {
  const { reader, offset } = await utf8Reader(file, signal);
  let position = offset;
  let line = 1;
  let previousCR = false;
  let recordNumber = 0;
  let state = "root";
  let record;
  let primitive;
  let quoted;
  let escaped;
  let depth;
  // Track matching bracket types for all items within the byte limit. For
  // larger items, only track excess depth while scanning to their separator.
  const closers = new Uint8Array(Math.min(MAX_RECORD_BYTES, file.size));

  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value: chunk, done } = await reader.read();
      if (done) break;
      let start = state === "item" ? 0 : -1;
      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
        const currentLine = line;
        if (byte === CR || (byte === LF && !previousCR)) line += 1;
        previousCR = byte === CR;

        if (state === "root") {
          if (jsonSpace(byte)) continue;
          if (byte !== OPEN_ARRAY) {
            throw arrayError(currentLine, "顶层须为 [...]。单独的对象可改用 JSONL。");
          }
          state = "first";
          continue;
        }
        if (state === "closed") {
          if (jsonSpace(byte)) continue;
          throw arrayError(currentLine, "结束括号后仍有内容，请保留一个顶层数组。");
        }
        if (state === "first" || state === "value") {
          if (jsonSpace(byte)) continue;
          if (byte === CLOSE_ARRAY && state === "first") {
            state = "closed";
            continue;
          }
          if (byte === CLOSE_ARRAY || byte === COMMA || byte === CLOSE_OBJECT) {
            throw arrayError(currentLine, "缺少数组元素，请检查多余的逗号或括号。");
          }
          state = "item";
          record = { parts: [], size: 0, line: currentLine };
          start = index;
          depth = byte === OPEN_OBJECT || byte === OPEN_ARRAY ? 1 : 0;
          if (depth) closers[0] = byte === OPEN_ARRAY ? CLOSE_ARRAY : CLOSE_OBJECT;
          quoted = byte === QUOTE;
          escaped = false;
          primitive = !depth && !quoted;
          continue;
        }

        if (state === "item" && primitive) {
          if (!jsonSpace(byte) && byte !== COMMA && byte !== CLOSE_ARRAY) {
            if (
              byte === OPEN_ARRAY ||
              byte === OPEN_OBJECT ||
              byte === CLOSE_OBJECT ||
              byte === QUOTE
            ) {
              throw arrayError(currentLine, "元素之间须用逗号分隔，请检查相邻值。");
            }
            continue;
          }
          appendRecordPart(record, chunk, start, index);
          start = -1;
          state = "delimiter";
        }
        if (state === "delimiter") {
          if (jsonSpace(byte)) continue;
          if (byte !== COMMA && byte !== CLOSE_ARRAY) {
            throw arrayError(currentLine, "元素后需要逗号或数组结束括号。");
          }
          recordNumber += 1;
          state = byte === COMMA ? "value" : "closed";
          yield { ...record, recordNumber, bytesRead: position + index + 1 };
          record = undefined;
          continue;
        }

        if (quoted) {
          if (escaped) escaped = false;
          else if (byte === BACKSLASH) escaped = true;
          else if (byte === QUOTE) quoted = false;
        } else if (byte === QUOTE) {
          quoted = true;
        } else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) {
          if (depth < closers.length) {
            closers[depth] = byte === OPEN_ARRAY ? CLOSE_ARRAY : CLOSE_OBJECT;
          }
          depth += 1;
        } else if (byte === CLOSE_ARRAY || byte === CLOSE_OBJECT) {
          if (depth <= closers.length && byte !== closers[depth - 1]) {
            throw arrayError(currentLine, "记录中的括号不匹配，请修复后重新导入。");
          }
          depth -= 1;
        }
        if (depth === 0 && !quoted) {
          appendRecordPart(record, chunk, start, index + 1);
          start = -1;
          state = "delimiter";
        }
      }
      if (start >= 0) appendRecordPart(record, chunk, start, chunk.length);
      position += chunk.length;
    }

    if (state !== "closed") {
      const description =
        state === "root" ? "文件须包含一个顶层数组 [...]。" : "数组未完整关闭，请检查括号或引号。";
      throw arrayError(line, description);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseCsvRecord(text) {
  // Papa strips a leading BOM for whole files. Preserve literal BOM characters in later records.
  const literalBom = text.startsWith("\uFEFF");
  const { data, errors } = Papa.parse(literalBom ? `,${text}` : text, {
    delimiter: ",",
    newline: "\n",
    dynamicTyping: false,
  });
  if (errors.length || data.length !== 1) {
    throw importError("invalid_csv_row", "CSV 记录的引号或分隔符不符合格式。");
  }
  return literalBom ? data[0].slice(1) : data[0];
}

function readHeader(cells) {
  const columns = cells.map((cell) => cell.trim());
  if (columns.includes("") || new Set(columns).size !== columns.length) {
    throw importError("invalid_csv_header", "CSV 表头必须包含非空且不重复的列名。");
  }
  if (columns.length > MAX_COLUMNS) {
    throw importError("too_many_csv_columns", `CSV 表头最多支持 ${MAX_COLUMNS} 列。`);
  }
  return columns;
}

function parseCsvValue(text, columns) {
  const cells = parseCsvRecord(text);
  if (cells.length !== columns.length) {
    throw importError("invalid_csv_width", "CSV 记录的字段数与表头不一致。");
  }
  return Object.fromEntries(columns.map((column, index) => [column, cells[index]]));
}

function parseJsonValue(text, columns, format) {
  const array = format === "json";
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw array
      ? importError("invalid_json_array_item", "JSON 数组中的记录不是有效的 JSON。")
      : importError("invalid_jsonl", "JSONL 记录不是有效的 JSON。");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw array
      ? importError("invalid_json_array_object", "JSON 数组中的每条记录必须是一个对象。")
      : importError("invalid_jsonl_object", "JSONL 中每条记录必须是一个对象。");
  }

  for (const key of Object.keys(value)) {
    if (columns.size >= MAX_COLUMNS) break;
    columns.add(key);
  }
  return value;
}

function decodeRecord(decoder, record) {
  if (record.size > MAX_RECORD_BYTES) {
    throw importError("record_too_large", "记录超过 1 MiB 上限。");
  }
  try {
    return decoder.decode(recordBytes(record));
  } catch {
    throw importError("invalid_utf8", "记录包含无法解码为 UTF-8 的字节。");
  }
}

/** Streams UTF-8 CSV, JSONL (plain or gzip), and JSON arrays into committable batches. */
export async function* readTrainingFile(file, { signal } = {}) {
  const sourceFormat = getTrainingFormat(file);
  const format = sourceFormat === "jsonl-gzip" ? "jsonl" : sourceFormat;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let csvColumns;
  const jsonColumns = new Set();
  const columns = () => csvColumns ?? Array.from(jsonColumns);
  let rows = [];
  let rejects = [];
  let processed = 0;
  let batchBytes = 0;
  let bytesRead = 0;
  const frames =
    format === "json" ? frameArrayRecords(file, signal) : frameRecords(file, sourceFormat, signal);

  try {
    for await (const record of frames) {
      signal?.throwIfAborted();
      if (record.size === 0) continue;
      const sizeInBatch = Math.min(record.size, MAX_RECORD_BYTES);
      if (batchBytes && batchBytes + sizeInBatch > MAX_BATCH_BYTES) {
        yield { rows, rejects, columns: columns(), processed, bytesRead };
        rows = [];
        rejects = [];
        batchBytes = 0;
      }
      const identity = {
        line: record.line,
        ...(record.recordNumber === undefined ? {} : { recordNumber: record.recordNumber }),
      };
      let text;
      try {
        text = decodeRecord(decoder, record);
        if (format === "csv" && !csvColumns) {
          csvColumns = readHeader(parseCsvRecord(text));
          continue;
        }
        if (format === "jsonl" && !text.trim()) continue;

        rows.push({
          ...identity,
          original:
            format === "csv"
              ? parseCsvValue(text, csvColumns)
              : parseJsonValue(text, jsonColumns, format),
        });
      } catch (error) {
        if (format === "csv" && !csvColumns) throw error;
        if (!error.code) throw error;
        rejects.push({ ...identity, reason: error.message, sample: text?.slice(0, 160) ?? "" });
      }

      batchBytes += sizeInBatch;
      bytesRead = record.bytesRead;
      processed += 1;
      if (rows.length + rejects.length >= MAX_BATCH_ROWS || batchBytes >= MAX_BATCH_BYTES) {
        yield { rows, rejects, columns: columns(), processed, bytesRead };
        rows = [];
        rejects = [];
        batchBytes = 0;
      }
    }
  } catch (error) {
    if (error.code === "invalid_json_array" && (rows.length || rejects.length)) {
      yield { rows, rejects, columns: columns(), processed, bytesRead };
    }
    throw error;
  }

  if (format === "csv" && !csvColumns) {
    throw importError("missing_csv_header", "CSV 文件缺少表头。");
  }
  if (
    rows.length ||
    rejects.length ||
    (csvColumns && !processed) ||
    (format === "json" && !processed)
  ) {
    yield { rows, rejects, columns: columns(), processed, bytesRead: file.size };
  }
}
