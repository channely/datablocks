const DATABASE_NAME = "datablocks-training";
const DATABASE_VERSION = 1;

const schema = {
  projects: { keyPath: "id" },
  raw: { keyPath: ["projectId", "ordinal"] },
  rejected: { keyPath: ["projectId", "ordinal"] },
  processed: {
    keyPath: ["projectId", "version", "ordinal"],
    indexes: {
      status: ["projectId", "version", "status", "ordinal"],
      input: ["projectId", "version", "inputHash", "ordinal"],
    },
  },
  aiJobs: {
    keyPath: ["projectId", "id"],
    indexes: { created: ["projectId", "createdAt", "id"] },
  },
};

export function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function openTrainingDb(name = DATABASE_NAME) {
  const request = indexedDB.open(name, DATABASE_VERSION);
  request.onupgradeneeded = () => {
    for (const [name, { keyPath, indexes }] of Object.entries(schema)) {
      const store = request.result.createObjectStore(name, { keyPath });
      Object.entries(indexes ?? {}).forEach(([index, path]) => store.createIndex(index, path));
    }
  };
  request.onblocked = () => console.warn("训练数据存储正在等待其他标签页关闭。");
  const db = await requestResult(request);
  db.onversionchange = () => db.close();
  return db;
}

export async function transact(db, names, mode, operation) {
  const transaction = db.transaction(names, mode);
  const settled = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error ?? new Error("存储操作已取消。"));
    transaction.onerror = () => reject(transaction.error);
  });
  // Promise rejection is observed even when operation fails before the transaction settles.
  settled.catch(() => {});
  try {
    const stores = Object.fromEntries(names.map((name) => [name, transaction.objectStore(name)]));
    const value = await operation(stores);
    await settled;
    return value;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // A failed request may have already closed the transaction.
    }
    await settled.catch(() => {});
    throw error;
  }
}

export function ordinalRange(prefix, after = 0) {
  return IDBKeyRange.bound([...prefix, after], [...prefix, Number.MAX_SAFE_INTEGER], true);
}

export function prefixRange(prefix) {
  return IDBKeyRange.bound(prefix, [...prefix, []]);
}

export const getRecord = (db, name, key) =>
  transact(db, [name], "readonly", (stores) => requestResult(stores[name].get(key)));

export const writeRecords = (db, name, records) =>
  transact(db, [name], "readwrite", (stores) => {
    for (const record of records) stores[name].put(record);
  });

export function readRecords(db, name, { prefix, after, index, limit, projectId, snapshot }) {
  const names = snapshot === undefined ? [name] : [name, "projects"];
  return transact(db, names, "readonly", async (stores) => {
    if (snapshot !== undefined) {
      const project = await requestResult(stores.projects.get(projectId));
      if (project?.snapshot !== snapshot) {
        const error = new Error("项目已更新，请重新生成导出。");
        error.code = "stale_export";
        throw error;
      }
    }
    const source = index ? stores[name].index(index) : stores[name];
    const range = after === undefined ? prefixRange(prefix) : ordinalRange(prefix, after);
    return requestResult(source.getAll(range, limit));
  });
}

export const deletePrefix = (db, name, prefix) =>
  transact(db, [name], "readwrite", (stores) =>
    requestResult(stores[name].delete(prefixRange(prefix))),
  );
