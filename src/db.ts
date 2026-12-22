// tiny promise wrapper over IndexedDB. stores: lifts, days, sessions, meta.
const NAME = 'myologia';
const VER = 1;
export type StoreName = 'lifts' | 'days' | 'sessions' | 'meta';
export type Stores = (name: StoreName) => IDBObjectStore;

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('lifts')) db.createObjectStore('lifts', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('days')) db.createObjectStore('days', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

const done = (t: IDBTransaction) =>
  new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });

export const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

/**
 * one transaction over several stores: all of it lands or none of it does, and nothing else writes in between.
 * inside `fn`, only await requests on these stores (via `req`), or the transaction closes early
 */
export async function tx<T>(names: StoreName[], mode: IDBTransactionMode, fn: (s: Stores) => T | Promise<T>): Promise<T> {
  const db = await open();
  const t = db.transaction(names, mode);
  const fin = done(t);
  try {
    const out = await fn((n) => t.objectStore(n));
    await fin;
    return out;
  } catch (e) {
    fin.catch(() => {});
    try { t.abort(); } catch { /* already over */ }
    throw e;
  }
}

export const getAll = <T>(store: StoreName): Promise<T[]> => tx([store], 'readonly', (s) => req(s(store).getAll() as IDBRequest<T[]>));

export const get = <T>(store: StoreName, key: string): Promise<T | undefined> =>
  tx([store], 'readonly', (s) => req(s(store).get(key) as IDBRequest<T | undefined>));

export const putMany = (store: StoreName, vals: unknown[]): Promise<void> =>
  tx([store], 'readwrite', (s) => { for (const v of vals) s(store).put(v); });

export const put = (store: StoreName, val: unknown) => putMany(store, [val]);
