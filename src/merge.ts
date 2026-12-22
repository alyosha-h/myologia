// folding two copies of the save into one. nothing logged is ever dropped: sessions and lifts are never deleted
// in the app, so one that's missing on one side just hasn't got there yet. where both sides have a thing and
// disagree, the later edit wins (`at`, ms). records from builds before `at` existed count as oldest.
import type { Core, Day, Entry, Lift, Session } from './data';

export interface SaveShape {
  app: 'myologia';
  v: 1;
  program: number;
  lifts: Lift[];
  days: Day[];
  /** when the rotation was last edited. it moves as one piece: its order matters, and days can be removed */
  daysAt?: number;
  sessions: Session[];
  /** ab work. absent in saves from builds before it existed */
  core?: Core;
}

/** whose programme (lifts, days, ab quota) wins where they disagree. the log always merges */
export type Prefer = 'newest' | 'cloud' | 'device';

type Stamped = { at?: number };

/** json with the keys in order, so the same content always reads the same */
const canon = (x: unknown): string => JSON.stringify(x, (_, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const body = (x: Stamped) => canon({ ...x, at: undefined });
const atOf = (x: Stamped) => x.at ?? 0;
/** indexeddb's own key order, so a merged save reads back exactly as written */
const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

export const same = (a: SaveShape, b: SaveShape) =>
  canon({ ...a, lifts: byId(a.lifts), days: byId(a.days), sessions: byId(a.sessions) })
  === canon({ ...b, lifts: byId(b.lifts), days: byId(b.days), sessions: byId(b.sessions) });

function union<T extends { id: string }>(dev: T[], cloud: T[], both: (d: T, c: T) => T): T[] {
  const out = new Map(cloud.map((x) => [x.id, x]));
  for (const d of dev) { const c = out.get(d.id); out.set(d.id, c ? both(d, c) : d); }
  return byId([...out.values()]);
}

const ticked = (e: Entry) => e.setsDone.filter(Boolean).length;

function mergeEntries(dev: Record<string, Entry>, cloud: Record<string, Entry>): Record<string, Entry> {
  const out = { ...cloud };
  for (const [id, d] of Object.entries(dev)) {
    const c = out[id];
    if (!c || atOf(d) > atOf(c) || (atOf(d) === atOf(c) && ticked(d) > ticked(c))) out[id] = d;
  }
  return out;
}

function mergeSession(d: Session, c: Session): Session {
  const out: Session = { ...(atOf(d) > atOf(c) ? d : c), entries: mergeEntries(d.entries, c.entries) };
  if (atOf(d) === atOf(c)) out.sealed = d.sealed || c.sealed;
  if (d.live || c.live) out.live = Math.max(d.live ?? 0, c.live ?? 0);
  if (d.core || c.core) out.core = mergeEntries(d.core ?? {}, c.core ?? {});
  return out;
}

export interface Merged {
  save: SaveShape;
  /** the two programmes disagreed somewhere */
  differs: boolean;
  /** …and somewhere neither side says when, so 'newest' had to fall back on the cloud's */
  undated: boolean;
}

export function mergeSave(dev: SaveShape, cloud: SaveShape, prefer: Prefer = 'newest', now = Date.now()): Merged {
  let differs = false, undated = false;
  const pick = <T extends Stamped>(d: T, c: T): T => {
    const later = atOf(d) > atOf(c);
    if (body(d) === body(c)) return later ? d : c;
    differs = true;
    if (atOf(d) === atOf(c)) undated = true;
    // a side chosen over a later edit is dated now, or the edit it beat would win again next time
    if (prefer === 'cloud') return later ? { ...c, at: now } : c;
    if (prefer === 'device') return later ? d : { ...d, at: now };
    return later ? d : c;
  };

  const rota = !dev.days.length ? { days: cloud.days, at: cloud.daysAt }
    : !cloud.days.length ? { days: dev.days, at: dev.daysAt }
    : pick({ days: byId(dev.days), at: dev.daysAt }, { days: byId(cloud.days), at: cloud.daysAt });
  const save: SaveShape = {
    app: 'myologia', v: 1, program: Math.max(dev.program, cloud.program),
    lifts: union(dev.lifts, cloud.lifts, pick),
    days: rota.days,
    sessions: union(dev.sessions, cloud.sessions, mergeSession),
  };
  if (rota.at) save.daysAt = rota.at;
  const core = dev.core && cloud.core ? pick(dev.core, cloud.core) : dev.core ?? cloud.core;
  if (core) save.core = core;
  return { save, differs, undated };
}
