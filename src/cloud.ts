// Cloud save via the myologia-saves worker — the same vault system as the
// other apps (Lantern Days, Seat at the Table, A Minister in Your Sleeve).
// One record per sync code in a Cloudflare KV namespace; the code is the
// password, so anyone holding it can read and overwrite the save.
// IndexedDB stays the source of truth while you train. Every sync reads the
// cloud copy, folds it together with this device's (merge.ts), and writes the
// result back if it's news to the cloud: when the app opens / returns to the
// foreground, and a few seconds after real changes. The vault can't refuse a
// stale write, so two devices can still cross; because a merge never drops
// what a device has, the next sync from either one puts it right.
// Hourly checkpoints are kept server-side.
import { get, put, req, tx, type StoreName, type Stores } from './db';
import { PROGRAM_VERSION, type Core, type Day, type Lift, type Session } from './data';
import { mergeSave, same, type Prefer, type SaveShape } from './merge';

const VAULT = 'https://myologia-saves.alex-c-hartke.workers.dev';
const CODE_RE = /^[A-Za-z0-9-]{6,64}$/;

export type CloudStatus = 'off' | 'syncing' | 'synced' | 'offline';
/** missing: nothing is saved under that code. offline: couldn't look */
export type LinkResult = 'ok' | 'bad' | 'missing' | 'offline';

interface CloudMeta {
  code?: string;
  device: string;
  syncedAt?: number;
  fp?: string;
}
interface CloudRecord { save: string; savedAt: number }

type AdoptFn = (s: SaveShape) => void;
type StatusFn = (s: CloudStatus) => void;

const newDevice = () => Math.random().toString(36).slice(2, 10);
export const newCode = () =>
  'myologia-' + Math.random().toString(36).slice(2, 7) + Math.random().toString(36).slice(2, 7);

async function meta(): Promise<CloudMeta> {
  const row = await get<CloudMeta & { key: string }>('meta', 'cloud').catch(() => undefined);
  if (row?.device) return row;
  const fresh: CloudMeta = { device: newDevice() };
  if (row?.code) fresh.code = row.code;
  return fresh;
}

async function saveMeta(m: CloudMeta): Promise<void> {
  await put('meta', { key: 'cloud', ...m }).catch(() => {});
}

/* ---------- this device's copy ---------- */

const ALL: StoreName[] = ['lifts', 'days', 'sessions', 'meta'];

async function readSave(s: Stores): Promise<SaveShape> {
  const [lifts, days, sessions, prog, rota, core] = await Promise.all([
    req(s('lifts').getAll() as IDBRequest<Lift[]>),
    req(s('days').getAll() as IDBRequest<Day[]>),
    req(s('sessions').getAll() as IDBRequest<Session[]>),
    req(s('meta').get('program') as IDBRequest<{ v: number } | undefined>),
    req(s('meta').get('days') as IDBRequest<{ at: number } | undefined>),
    req(s('meta').get('core') as IDBRequest<(Core & { key?: string }) | undefined>),
  ]);
  const save: SaveShape = { app: 'myologia', v: 1, program: prog?.v ?? PROGRAM_VERSION, lifts, days, sessions };
  if (rota) save.daysAt = rota.at;
  if (core) { delete core.key; save.core = core; }
  return save;
}

function writeSave(s: Stores, save: SaveShape) {
  s('days').clear(); // the only store things are ever removed from
  for (const l of save.lifts) s('lifts').put(l);
  for (const d of save.days) s('days').put(d);
  for (const x of save.sessions) s('sessions').put(x);
  s('meta').put({ key: 'program', v: save.program });
  if (save.daysAt) s('meta').put({ key: 'days', at: save.daysAt });
  if (save.core) s('meta').put({ key: 'core', ...save.core });
}

export const exportSave = () => tx(ALL, 'readonly', readSave);

/** progress-bearing fingerprint: the lifts, the rotation, the log (and the ab quota, once there is one) */
export const fingerprint = (s: SaveShape) =>
  JSON.stringify(s.core ? [s.lifts, s.days, s.sessions, s.core] : [s.lifts, s.days, s.sessions]);

const looksFresh = (s: SaveShape) =>
  !s.sessions.some((x) => x.sealed || [...Object.values(x.entries), ...Object.values(x.core ?? {})].some((e) => e.setsDone.some(Boolean)));

/**
 * call after a local, deterministic migration. if this device was in sync just before it (`before` = its fingerprint then),
 * it still is: the migration isn't a local edit, and shouldn't read as one against another device's newer save.
 */
export async function migrated(before: string): Promise<void> {
  const m = await meta();
  if (m.fp === undefined || m.fp !== before) return;
  m.fp = fingerprint(await exportSave());
  await saveMeta(m);
}

/* ---------- the vault's copy ---------- */

function parseSave(text: string): SaveShape | null {
  try {
    const o = JSON.parse(text) as SaveShape;
    if (o?.app !== 'myologia' || !Array.isArray(o.lifts) || !Array.isArray(o.days) || !Array.isArray(o.sessions)) return null;
    return o;
  } catch { return null; }
}

/** the record under a code, null when there isn't one. throws when the vault can't be reached */
async function fetchRecord(code: string): Promise<CloudRecord | null> {
  const res = await fetch(`${VAULT}/save/${encodeURIComponent(code)}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as CloudRecord;
}

async function putRecord(code: string, save: SaveShape, savedAt: number, device: string): Promise<void> {
  const res = await fetch(`${VAULT}/save/${encodeURIComponent(code)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ save: JSON.stringify(save), savedAt, v: 1, device }),
  });
  if (!res.ok) throw new Error(String(res.status));
}

/* ---------- syncing ---------- */

let status: CloudStatus = 'off';
let pushTimer: number | undefined;
let running: Promise<void> | null = null;
let again = false;

/** whose programme to keep. the later edit, unless there's no telling, and then you're asked */
function preferFor(local: SaveShape, cloud: SaveShape, m: CloudMeta, savedAt: number): Prefer {
  const { differs, undated } = mergeSave(local, cloud);
  const first = m.fp === undefined; // never synced: "later" may just mean this device was set up later
  if (first && looksFresh(local)) return 'cloud';
  if (first ? !differs : !undated || fingerprint(local) === m.fp) return 'newest';
  const when = new Date(savedAt).toLocaleString();
  return window.confirm(
    `This device and the cloud copy (saved ${when}) have different lifts or days.\n\nOK — use the cloud's.\nCancel — use this device's.\n\nYour logged sessions are kept from both, either way.`,
  ) ? 'cloud' : 'device';
}

/** fold the cloud copy into this device's, in one transaction. null if the device was unlinked (or relinked) meanwhile */
const mergeIn = (code: string, cloud: SaveShape, prefer: Prefer) => tx(ALL, 'readwrite', async (s) => {
  const row = await req(s('meta').get('cloud') as IDBRequest<CloudMeta | undefined>);
  if (row?.code !== code) return null;
  const local = await readSave(s);
  const { save } = mergeSave(local, cloud, prefer);
  const changed = !same(local, save);
  if (changed) writeSave(s, save);
  return { save, changed };
});

/** note what the cloud now holds. false if the device was unlinked (or relinked) meanwhile */
const markSynced = (code: string, syncedAt: number, fp: string) => tx(['meta'], 'readwrite', async (s) => {
  const row = await req(s('meta').get('cloud') as IDBRequest<CloudMeta | undefined>);
  if (row?.code !== code) return false;
  s('meta').put({ ...row, syncedAt, fp });
  return true;
});

async function syncOnce(onAdopt: AdoptFn, set: StatusFn): Promise<void> {
  const m = await meta();
  const code = m.code;
  if (!code || !CODE_RE.test(code)) return set('off');
  set('syncing');
  try {
    const rec = await fetchRecord(code);
    const cloud = rec && parseSave(rec.save);
    let save: SaveShape;
    let savedAt = rec?.savedAt ?? 0;
    if (cloud) {
      const prefer = preferFor(await exportSave(), cloud, m, savedAt);
      const merged = await mergeIn(code, cloud, prefer);
      if (!merged) return;
      save = merged.save;
      if (merged.changed) onAdopt(save);
    } else save = await exportSave(); // nothing there yet, or unreadable: this device's save becomes the cloud copy
    if (!cloud || !same(save, cloud)) {
      savedAt = Date.now();
      await putRecord(code, save, savedAt, m.device);
    }
    if (await markSynced(code, savedAt, fingerprint(save))) set('synced');
  } catch {
    if ((await meta()).code === code) set('offline');
  }
}

/** Bring this device and the cloud copy level. One at a time; a call that lands mid-sync gets another round after it. */
export function sync(onAdopt: AdoptFn, onStatus: StatusFn): Promise<void> {
  if (running) { again = true; return running; }
  const set: StatusFn = (s) => { status = s; onStatus(s); };
  running = (async () => {
    do { again = false; await syncOnce(onAdopt, set); } while (again);
  })().finally(() => { running = null; });
  return running;
}

/** Call after every local save; syncs a few seconds after the last real change. */
export function cloudChanged(onAdopt: AdoptFn, onStatus: StatusFn): void {
  void (async () => {
    const m = await meta();
    if (!m.code) return;
    const fp = fingerprint(await exportSave());
    if (fp === m.fp && status === 'synced') return;
    window.clearTimeout(pushTimer);
    pushTimer = window.setTimeout(() => { void sync(onAdopt, onStatus); }, 2500);
  })();
}

/**
 * Link this device to a sync code, then sync. With no code a new one is made. A typed code has to exist already,
 * so a typo can't quietly start an empty log; `create` starts one under it on purpose.
 */
export async function linkCloud(typed: string | undefined, create: boolean, onAdopt: AdoptFn, onStatus: StatusFn): Promise<LinkResult> {
  const code = (typed ?? '').trim() || newCode();
  if (!CODE_RE.test(code)) return 'bad';
  if (typed && !create) {
    try { if (!(await fetchRecord(code))) return 'missing'; } catch { return 'offline'; }
  }
  const m = await meta();
  m.code = code;
  delete m.syncedAt;
  delete m.fp;
  await saveMeta(m);
  await sync(onAdopt, onStatus);
  return 'ok';
}

export async function unlinkCloud(onStatus: StatusFn): Promise<void> {
  const m = await meta();
  delete m.code;
  delete m.syncedAt;
  delete m.fp;
  await saveMeta(m);
  onStatus('off');
  status = 'off';
}

export async function cloudCode(): Promise<string | null> {
  const m = await meta();
  return m.code ?? null;
}
