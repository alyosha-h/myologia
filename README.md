# myologia

weightlifting tracker as an 1851 anatomical atlas. each workout is a plate. built from `../myologia-handoff`.

```
npm i
npm run dev        # http://<lan-ip>:5173 — open on the phone on the same wifi
npm run build      # dist/ — static, deploy anywhere (cloudflare pages / vercel / netlify)
```

routes (hash): `#/` home · `#/plate` today's workout (`#/plate/2026-12-15` a past one, `/deadlift` on the end for one lift) · `#/week` survey (`#/week/2026-12-15`) · `#/edit` lifts · `#/lift/deadlift` history · `#/masks` mask debug

## shape

- `src/data.ts` — plates, muscles, palette, seed PPL program (from `plates.json`), crop math (`posFor`)
- `src/db.ts` — indexeddb wrapper (lifts, days, sessions, meta)
- `src/cloud.ts`, `src/merge.ts` — sync: read the cloud copy, fold it into this device's, write back if that's news. merging never drops anything logged
- `src/store.tsx` — in-memory state, write-through to idb; rotation, prev weight, weekly volume
- `src/ui.tsx` — `PlateLayers` (img + multiply mask tints, shared position), chips, rails, page turn, nav
- `src/screens/*` — Home, Workout, Week, MaskTest
- `src/sw.js` — offline: precaches the whole built app + plates + masks on the first visit, cache-first after. pages are network-first, but an error or 3s of nothing opens the cached one. `vite.config.ts` writes the build's file list into it

## art direction

pastel print-ware over an 1851 atlas. the rules:

- three voices. serif italic = the engraver (names, titles, roman numerals). archivo expanded black = the machine (every arabic number: weights, sets, counts). plex mono = the ledger (metadata chips)
- plates are never shown as scans. `PlateLayers` knocks the scan back to line and multiplies it onto a `field` colour, so the figure is printed on the page, riso-style. each plate owns a field (I coral, II lavender, III chartreuse, IV mint)
- tints are flat colour laid *under* the line work, not multiplied over it, so they stay clean on any field. on the plate screen the field is the day's colour and `palFor(field)` picks lift colours that still read on it
- motion: the home screen is the poster and may loop (ticking ring, flicker, drift). the plate screen only moves in answer to you: plate pans, tint lands out of register and snaps in, ring stamps, leader draws, tag unrolls. everything is stepped, nothing eases
- page turns live in `App.tsx` (`Turn` in `ui.tsx`), not in the screens: slats in the destination's colours shut over the old screen, its name is stamped on, the screens swap underneath, the slats pull off the far side. later pages sweep one way, earlier pages the other. sealing a plate stamps SEALED and holds a beat longer
- the atlas's leader lines are the hud: `Callout` drops a ring on the primary mover (`ANCHOR` in `data.ts`) and elbows out to a tag
- furniture is print furniture: registration marks, tick rulers, barcodes, segmented meters. nothing decorative that doesn't look like it came off a press

## decisions made

- one session per calendar day, except that a workout still going at midnight stays on the day it started until it's been left alone for 3 hours. today's day = the one after the last worked session (push → pull → legs); `↻` on the plate screen overrides it
- weekly heat: primary mover counts 1 set, other `hit` muscles ½
- weight: blank → first `+` gives last session's weight (or 45) → +5; the number is also typeable. ticking a set with no weight carries last session's weight
- two devices: sessions merge lift by lift, and where both changed the same thing the later edit wins (`at`). it only asks when two programmes differ and there's no telling which is newer
- a typed sync code has to exist already; starting a new log under it is a separate button
- reps on the last set start blank. blank never earns an increase and never counts toward a deload; a fixed count (3×5) is taken as read
- past days open on the same plate screen from the week, the home strip or a lift's history, to fix or fill in. they show whatever was logged, even lifts since dropped from the day, with the set counts of the time. a fix re-dates nothing: rotation and suggestions just follow from the corrected log
- deload: three sessions at one weight with no gain (more sets, or more reps on the last) → −10%. adding reps under the top of the range is progress, so it holds
- "seal the plate" marks the session sealed and opens the week
- ab work is a weekly quota (default 4×, set under Lifts → `Abs ×4`), not a rotation day. its lifts ride after every day's lifts on the plate (dotted `Ab` tabs) and log to `session.core`, so an ab-only rest day never advances push → pull → legs. any ab set ticked counts the day; weeks run mon–sun
- while the week still owes ab days, the day's last lift hands on to the abs instead of sealing. ab work alone ends in "note the abdomen", which files nothing
- fonts self-hosted via @fontsource so offline works

## not yet

rest timer, PR flags, export/backup
