import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { cloudChanged, cloudCode, exportSave, fingerprint, linkCloud as linkCloudSave, migrated, sync, unlinkCloud as unlinkCloudSave, type CloudStatus, type LinkResult } from './cloud';
import { get, getAll, put, putMany, tx } from './db';
import { MUSCLES, PROGRAM_VERSION, normLift, snap, stepOf, seedCore, seedProgram, type Core, type Day, type Entry, type Lift, type Session } from './data';
import { mergeSave, type SaveShape } from './merge';

/* ---------- dates (local, not UTC) ---------- */

export const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const fromIso = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
export const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
/** monday of d's week */
export const weekStart = (d: Date) => addDays(new Date(d.getFullYear(), d.getMonth(), d.getDate()), -((d.getDay() + 6) % 7));
export const ddmm = (d: Date) => `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
/** `s` if it's a real date before `today` */
export const pastDate = (s: string | undefined, today: string) =>
  (s && /^\d{4}-\d\d-\d\d$/.test(s) && iso(fromIso(s)) === s && s < today ? s : null);
export const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const isoWeek = (d: Date) => {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - y0.getTime()) / 86400000 + 1) / 7);
};

/* ---------- derived helpers ---------- */

export const setsDoneIn = (s: Session, liftId: string) => s.entries[liftId]?.setsDone.filter(Boolean).length ?? 0;
export const hasWork = (s: Session) => s.sealed || Object.values(s.entries).some((e) => e.setsDone.some(Boolean));
/** any ab set ticked that day */
export const hasCore = (s: Session | undefined) => !!s && Object.values(s.core ?? {}).some((e) => e.setsDone.some(Boolean));
export const coreSetsDone = (s: Session, liftId: string) => s.core?.[liftId]?.setsDone.filter(Boolean).length ?? 0;

/** a workout that runs past midnight stays on the day it started, until it's been left alone this long */
const OVERRUN = 3 * 3600_000;
/** the day being trained: the calendar's, or yesterday's while its session is still going */
export function trainingDay(now: number, sessions: Record<string, Session>): string {
  const y = sessions[iso(addDays(new Date(now), -1))];
  return y && (hasWork(y) || hasCore(y)) && now - (y.live ?? 0) < OVERRUN ? y.date : iso(new Date(now));
}

interface Data {
  ready: boolean;
  lifts: Record<string, Lift>;
  days: Day[];
  daysAt?: number;
  sessions: Record<string, Session>;
  core: Core;
}

export interface Suggestion {
  weight: number | null;
  /** start: first time, from the programme. up: earned an increase. hold: same again. deload: three sessions stalled, −10% */
  why: 'start' | 'up' | 'hold' | 'deload' | 'none';
  from: number | null;
}

type Logged = Pick<Entry, 'setsDone' | 'reps'>;
/** the sets asked for when this was logged. changing the lift's set count later doesn't rewrite it */
export const setsAsked = (l: Lift, e: Logged | undefined) => e?.setsDone.length || l.sets;
export const allSets = (l: Lift, e: Logged) => e.setsDone.filter(Boolean).length >= setsAsked(l, e);

/**
 * reps on the last set, null when they weren't noted. a fixed count (3×5) goes without saying.
 * older builds filled in the top of the range and only stored a change, so no `reps` at all means the top was on screen
 */
export const repsIn = (l: Lift, e: Logged): number | null =>
  e.reps ?? (e.reps === undefined || l.repMin === l.repMax ? l.repMax : null);

/** did this entry earn the next increase: every set done and the last set reached the top of the range */
export const earned = (l: Lift, e: Logged) => allSets(l, e) && (repsIn(l, e) ?? 0) >= l.repMax;

/** how far a session that didn't earn it got: more sets first, then more reps on the last one. null when nobody noted the reps */
const reach = (l: Lift, e: Entry) => {
  const done = e.setsDone.filter(Boolean).length, reps = repsIn(l, e);
  return !allSets(l, e) ? done : reps == null ? null : done + reps / 100;
};

/** three in a row, newest first, at one weight: none earned the increase, and neither of the last two beat the first */
const stalled = (l: Lift, h: { w: number; e: Entry }[]) => {
  if (h.length < 3 || h.some((x) => x.w !== h[0].w || earned(l, x.e))) return false;
  const [a, b, c] = h.map((x) => reach(l, x.e));
  return a != null && b != null && c != null && Math.max(a, b) <= c;
};

/** next weight after a session at `w` with entry `e` */
export const nextAfter = (l: Lift, w: number, e: Logged) =>
  earned(l, e) && l.inc > 0 ? snap(w + l.inc, stepOf(l), 'up') : w;

interface Api extends Data {
  today: string;
  dayById: (id: string) => Day;
  sessionFor: (date: string) => Session;
  saveSession: (s: Session) => void;
  plannedDays: (from: string, n: number) => Day[];
  prevWeight: (liftId: string, before: string) => number | null;
  /** completed sets per muscle for the 7 days starting monday. primary = 1, secondary = 0.5 */
  weekVolume: (monday: Date) => Record<string, number>;
  sessionNumber: (date: string) => number;
  /** what to put on the bar for this lift on `date`, from the last time it was done */
  suggest: (liftId: string, date: string) => Suggestion;
  /** every session this lift was logged in (a weight or a set), oldest first */
  history: (liftId: string) => { date: string; dayId: string; e: Entry }[];
  /** days with ab work in the 7 days starting monday */
  coreWeek: (monday: Date) => number;
  saveLift: (l: Lift) => void;
  saveDays: (days: Day[]) => void;
  saveCore: (c: Core) => void;
  resetProgram: () => Promise<void>;
  cloudStatus: CloudStatus;
  cloudCode: string | null;
  linkCloud: (code?: string, create?: boolean) => Promise<LinkResult>;
  unlinkCloud: () => Promise<void>;
  syncNow: () => Promise<void>;
}

const Ctx = createContext<Api | null>(null);

export function useStore(): Api {
  const v = useContext(Ctx);
  if (!v) throw new Error('no store');
  return v;
}

/** the time, good to the minute */
function useNow() {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setT(Date.now());
    const iv = setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', tick); };
  }, []);
  return t;
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Data>({ ready: false, lifts: {}, days: [], sessions: {}, core: { perWeek: 4, lifts: [] } });
  const [cloudStatus, setCloudStatus] = useState<CloudStatus>('off');
  const [cloudCodeState, setCloudCodeState] = useState<string | null>(null);
  const now = useNow();
  const today = useMemo(() => trainingDay(now, data.sessions), [now, data.sessions]);

  /** a sync changed the save on disk. folded in rather than swapped, so a set ticked while it ran stays ticked */
  const adoptSave = useCallback((stored: SaveShape) => {
    setData((d) => {
      const s = !d.ready ? stored : mergeSave({
        app: 'myologia', v: 1, program: PROGRAM_VERSION, lifts: Object.values(d.lifts),
        days: d.days, daysAt: d.daysAt, sessions: Object.values(d.sessions), core: d.core,
      }, stored).save;
      return {
        ready: true,
        lifts: Object.fromEntries(s.lifts.map(normLift).map((l) => [l.id, l])),
        days: [...s.days].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
        daysAt: s.daysAt,
        sessions: Object.fromEntries(s.sessions.map((x) => [x.id, x])),
        core: s.core ?? d.core,
      };
    });
  }, []);

  useEffect(() => {
    (async () => {
      let [lifts, days, sessions] = await Promise.all([
        getAll<Lift>('lifts'), getAll<Day & { order?: number }>('days'), getAll<Session>('sessions'),
      ]);
      const ver = (await get<{ key: string; v: number }>('meta', 'program'))?.v ?? 0;
      if (ver < PROGRAM_VERSION) {
        // v1 → v2: install the PPL split from the sheet. history stays; lift ids that match carry over.
        const seed = seedProgram();
        const keep = lifts.filter((l) => !seed.lifts.some((x) => x.id === l.id));
        lifts = [...keep.map(normLift), ...seed.lifts];
        days = seed.days;
        const remap: Record<string, string> = { push: 'push-a', pull: 'pull-a', legs: 'legs-a' };
        sessions = sessions.map((s) => (remap[s.dayId] ? { ...s, dayId: remap[s.dayId] } : s));
        await tx(['days', 'lifts', 'sessions', 'meta'], 'readwrite', (s) => {
          s('days').clear();
          for (const d of days) s('days').put(d);
          for (const l of lifts) s('lifts').put(l);
          for (const x of sessions) s('sessions').put(x);
          s('meta').put({ key: 'program', v: PROGRAM_VERSION });
        });
      }
      let core = await get<Core & { key: string }>('meta', 'core');
      if (!core) {
        // ab work arrives: two ab lifts and a weekly quota, beside the rotation. lift ids already taken are left alone
        const before = fingerprint(await exportSave());
        const seed = seedCore();
        const add = seed.lifts.filter((l) => !lifts.some((x) => x.id === l.id));
        lifts = [...lifts, ...add];
        core = { key: 'core', ...seed.core };
        await putMany('lifts', add);
        await put('meta', core);
        await migrated(before);
      }
      lifts = lifts.map(normLift);
      days.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const daysAt = (await get<{ key: string; at: number }>('meta', 'days'))?.at;
      setData({
        ready: true,
        lifts: Object.fromEntries(lifts.map((l) => [l.id, l])),
        days,
        daysAt,
        sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
        core: { perWeek: core.perWeek, lifts: core.lifts, ...(core.at ? { at: core.at } : {}) },
      });
      navigator.storage?.persist?.().catch(() => {});
      const code = await cloudCode();
      setCloudCodeState(code);
      if (code) await sync(adoptSave, setCloudStatus);
    })();
  }, [adoptSave]);

  // coming back to the app: another device may have saved in the meantime
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') void sync(adoptSave, setCloudStatus); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [adoptSave]);

  const saveSession = useCallback((s: Session) => {
    setData((d) => ({ ...d, sessions: { ...d.sessions, [s.id]: s } }));
    put('sessions', s).catch((e) => console.error('save failed', e));
    cloudChanged(adoptSave, setCloudStatus);
  }, [adoptSave]);

  const saveLift = useCallback((lift: Lift) => {
    const l = { ...lift, at: Date.now() };
    setData((d) => ({ ...d, lifts: { ...d.lifts, [l.id]: l } }));
    put('lifts', l).catch((e) => console.error('save failed', e));
    cloudChanged(adoptSave, setCloudStatus);
  }, [adoptSave]);

  const saveDays = useCallback((days: Day[]) => {
    const ordered = days.map((d, i) => ({ ...d, order: i }));
    const daysAt = Date.now();
    setData((d) => ({ ...d, days: ordered, daysAt }));
    tx(['days', 'meta'], 'readwrite', (s) => {
      s('days').clear();
      for (const d of ordered) s('days').put(d);
      s('meta').put({ key: 'days', at: daysAt });
    }).catch((e) => console.error('save failed', e));
    cloudChanged(adoptSave, setCloudStatus);
  }, [adoptSave]);

  const saveCore = useCallback((core: Core) => {
    const c = { perWeek: core.perWeek, lifts: core.lifts, at: Date.now() };
    setData((d) => ({ ...d, core: c }));
    put('meta', { key: 'core', ...c }).catch((e) => console.error('save failed', e));
    cloudChanged(adoptSave, setCloudStatus);
  }, [adoptSave]);

  const resetProgram = useCallback(async () => {
    const { days, lifts: seeds } = seedProgram();
    const at = Date.now();
    const lifts = seeds.map((l) => ({ ...l, at }));
    await tx(['days', 'lifts', 'meta'], 'readwrite', (s) => {
      s('days').clear();
      for (const d of days) s('days').put(d);
      for (const l of lifts) s('lifts').put(l);
      s('meta').put({ key: 'days', at });
    });
    setData((d) => ({ ...d, days, daysAt: at, lifts: { ...d.lifts, ...Object.fromEntries(lifts.map((l) => [l.id, l])) } }));
    cloudChanged(adoptSave, setCloudStatus);
  }, [adoptSave]);

  const linkCloud = useCallback(async (code?: string, create = false) => {
    const r = await linkCloudSave(code, create, adoptSave, setCloudStatus);
    if (r === 'ok') setCloudCodeState(await cloudCode());
    return r;
  }, [adoptSave]);

  const unlinkCloud = useCallback(async () => {
    await unlinkCloudSave(setCloudStatus);
    setCloudCodeState(null);
  }, []);

  const syncNow = useCallback(async () => {
    await sync(adoptSave, setCloudStatus);
  }, [adoptSave]);

  const api = useMemo<Api>(() => {
    const { days, sessions, lifts, core } = data;
    const sorted = Object.values(sessions).filter(hasWork).sort((a, b) => a.date.localeCompare(b.date));
    const coreSorted = Object.values(sessions).filter(hasCore).sort((a, b) => a.date.localeCompare(b.date));
    /** where a lift's history lives: ab lifts in `core` on any day, the rest in `entries` on worked days */
    const historyOf = (liftId: string): [Session[], (s: Session) => Entry | undefined] =>
      core.lifts.includes(liftId) ? [coreSorted, (s) => s.core?.[liftId]] : [sorted, (s) => s.entries[liftId]];
    const dayById = (id: string) => days.find((d) => d.id === id) ?? days[0];
    const after = (id: string) => days[(days.findIndex((d) => d.id === id) + 1) % days.length];

    /** rotation: the day after the most recent worked session before `date` */
    const plannedDayId = (date: string) => {
      let last: Session | undefined;
      for (const s of sorted) if (s.date < date) last = s;
      return last ? after(last.dayId).id : days[0]?.id;
    };

    const sessionFor = (date: string): Session =>
      sessions[date] ?? { id: date, date, dayId: plannedDayId(date), entries: {}, sealed: false };

    const plannedDays = (from: string, n: number) => {
      const out: Day[] = [];
      let d = dayById(sessionFor(from).dayId);
      for (let i = 0; i < n; i++) { out.push(d); d = after(d.id); }
      return out;
    };

    const prevWeight = (liftId: string, before: string) => {
      const [pool, entryIn] = historyOf(liftId);
      for (let i = pool.length - 1; i >= 0; i--) {
        const s = pool[i];
        if (s.date >= before) continue;
        const w = entryIn(s)?.weight;
        if (w != null) return w;
      }
      return null;
    };

    const weekVolume = (monday: Date) => {
      const vol: Record<string, number> = Object.fromEntries(Object.keys(MUSCLES).map((k) => [k, 0]));
      const lo = iso(monday), hi = iso(addDays(monday, 7));
      for (const s of Object.values(sessions)) {
        if (s.date < lo || s.date >= hi) continue;
        for (const [liftId, e] of [...Object.entries(s.entries), ...Object.entries(s.core ?? {})]) {
          const l = lifts[liftId];
          if (!l) continue;
          const n = e.setsDone.filter(Boolean).length;
          l.hit.forEach((m, i) => { if (m in vol) vol[m] += i === 0 ? n : n * 0.5; });
        }
      }
      return vol;
    };

    const sessionNumber = (date: string) => sorted.filter((s) => s.date < date).length + 1;

    const suggest = (liftId: string, date: string): Suggestion => {
      const l = lifts[liftId];
      if (!l) return { weight: null, why: 'none', from: null };
      // past exposures, newest first: a weight and at least one set
      const hist: { w: number; e: Entry }[] = [];
      const [pool, entryIn] = historyOf(liftId);
      for (let i = pool.length - 1; i >= 0 && hist.length < 3; i--) {
        const s = pool[i];
        if (s.date >= date) continue;
        const e = entryIn(s);
        if (e?.weight != null && e.setsDone.some(Boolean)) hist.push({ w: e.weight, e });
      }
      if (!hist.length) return l.start != null ? { weight: l.start, why: 'start', from: null } : { weight: null, why: 'none', from: null };
      const { w, e } = hist[0];
      if (earned(l, e) && l.inc > 0) return { weight: snap(w + l.inc, stepOf(l), 'up'), why: 'up', from: w };
      // three sessions at the same weight and not gaining on it: back off 10%
      if (l.inc > 0 && stalled(l, hist))
        return { weight: snap(w * 0.9, stepOf(l), 'down'), why: 'deload', from: w };
      return { weight: w, why: 'hold', from: w };
    };

    const history = (liftId: string) => {
      const isCore = core.lifts.includes(liftId);
      return Object.values(sessions)
        .map((s) => ({ date: s.date, dayId: isCore ? 'core' : s.dayId, e: (isCore ? s.core?.[liftId] : s.entries[liftId]) as Entry | undefined }))
        .filter((x): x is { date: string; dayId: string; e: Entry } => !!x.e && (x.e.weight != null || x.e.setsDone.some(Boolean)))
        .sort((a, b) => a.date.localeCompare(b.date));
    };

    const coreWeek = (monday: Date) => {
      const lo = iso(monday), hi = iso(addDays(monday, 7));
      return coreSorted.filter((s) => s.date >= lo && s.date < hi).length;
    };

    return { ...data, today, dayById, sessionFor, saveSession, plannedDays, prevWeight, weekVolume, sessionNumber, suggest, history, coreWeek, saveLift, saveDays, saveCore, resetProgram, cloudStatus, cloudCode: cloudCodeState, linkCloud, unlinkCloud, syncNow };
  }, [data, today, saveSession, saveLift, saveDays, saveCore, resetProgram, cloudStatus, cloudCodeState, linkCloud, unlinkCloud, syncNow]);

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}
