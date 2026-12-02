import Papa from "papaparse";

const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_BATCH_BYTES = 2 * MAX_RECORD_BYTES;
const MAX_BATCH_ROWS = 256;
const MAX_COLUMNS = 200;

const CR = 13;
const LF = 10;
const COMMA = 44;
const QUOTE = 34;

function importError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function getTrainingFormat(file) {
  const name = file.name?.toLowerCase() ?? "";
  if (name.endsWith(".csv")) return "csv";
  if (/\.(?:jsonl|ndjson)$/.test(name)) return "jsonl";
  if (file.type === "text/csv") return "csv";
  if (["application/jsonl", "application/ndjson", "application/x-ndjson"].includes(file.type)) {
    return "jsonl";
  }
  throw importError("unsupported_file", "请选择 UTF-8 CSV 或 JSONL 文件。");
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

async function* frameRecords(file, format, signal) {
  const prefix = new Uint8Array(await file.slice(0, 3).arrayBuffer());
  const bom = prefix[0] === 239 && prefix[1] === 187 && prefix[2] === 191;
  const reader = file
    .slice(bom ? 3 : 0)
    .stream()
    .getReader();
  let position = bom ? 3 : 0;
  let line = 1;
  let record = { parts: [], size: 0, line };
  let previousCR = false;
  let skipLF = false;
  const csv = { quoted: false, pendingQuote: false, fieldStart: true };

  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value: chunk, done } = await reader.read();
      if (done) break;

      let start = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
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
          yield { ...record, bytesRead: position + index + 1 };
          record = { parts: [], size: 0, line };
          start = index + 1;
          skipLF = byte === CR;
        }
      }
      appendRecordPart(record, chunk, start, chunk.length);
      position += chunk.length;
    }

    if (record.size) {
      yield { ...record, bytesRead: position };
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

function parseJsonValue(text, columns) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw importError("invalid_jsonl", "JSONL 记录不是有效的 JSON。");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw importError("invalid_jsonl_object", "JSONL 中每条记录必须是一个对象。");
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

/** Streams UTF-8 CSV and JSONL into bounded, independently committable batches. */
export async function* readTrainingFile(file, { signal } = {}) {
  const format = getTrainingFormat(file);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let csvColumns;
  const jsonColumns = new Set();
  const columns = () => csvColumns ?? Array.from(jsonColumns);
  let rows = [];
  let rejects = [];
  let processed = 0;
  let batchBytes = 0;

  for await (const record of frameRecords(file, format, signal)) {
    if (record.size === 0) continue;
    let text;
    try {
      text = decodeRecord(decoder, record);
      if (format === "csv" && !csvColumns) {
        csvColumns = readHeader(parseCsvRecord(text));
        continue;
      }
      if (format === "jsonl" && !text.trim()) continue;

      rows.push({
        line: record.line,
        original:
          format === "csv" ? parseCsvValue(text, csvColumns) : parseJsonValue(text, jsonColumns),
      });
    } catch (error) {
      if (format === "csv" && !csvColumns) throw error;
      if (!error.code) throw error;
      rejects.push({ line: record.line, reason: error.message, sample: text?.slice(0, 160) ?? "" });
    }

    batchBytes += Math.min(record.size, MAX_RECORD_BYTES);
    processed += 1;
    if (rows.length + rejects.length >= MAX_BATCH_ROWS || batchBytes >= MAX_BATCH_BYTES) {
      yield { rows, rejects, columns: columns(), processed, bytesRead: record.bytesRead };
      rows = [];
      rejects = [];
      batchBytes = 0;
    }
  }

  if (format === "csv" && !csvColumns) {
    throw importError("missing_csv_header", "CSV 文件缺少表头。");
  }
  if (rows.length || rejects.length || (csvColumns && !processed)) {
    yield { rows, rejects, columns: columns(), processed, bytesRead: file.size };
  }
}
