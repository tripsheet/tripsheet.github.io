// LOC-08 (design 0075): the questions and notes about missed refuels, computed when the queue is read, after LOC-04's suggestions. No network here.
import type { FuelPayment } from '../core/fuel';
import { keptKeyMatches, type KeptAnswer, type Evidence, type Item } from '../core/items';
import type { GasYes } from '../core/places';
import { drivenBetween, readRefuels, refuelStretches, vehicleAt, type Stretch, type Visit } from '../core/refuels';
import type { Vehicle } from '../core/vehicles';
import { answerKey, type AnswerTypes, type StoredRow } from '../storage/vault';
import type { GasFound, GasIndex } from './gas';
import { isUnapplied, type AppliedSet } from './pending';
import type { Offer, QueueIndex, QueueItem, RefuelNear, RefuelsAround, RefuelSide, StoredAnswer } from './protocol';

export interface RefuelQuestions { items: QueueItem[]; notes: QueueIndex['refuelNotes'] }

const evidence = (note: string): Evidence => ({ rule: 'LOC-08', note });
const miles = (m: number): string => Math.round(m).toLocaleString('en-US');
const NONE = 'None of these';
type Row = { kind: Offer['kind']; value: unknown };
const rowsOf = (o: Offer): Row[] => [{ kind: o.kind, value: o.value }, ...(o.also ?? [])];
const idOf = (r: Row): string => `${r.kind}/${answerKey(r.kind, r.value as AnswerTypes[typeof r.kind])}`;

export function refuelQuestions(input: {
  items: readonly Item[]; payments: readonly FuelPayment[]; vehicles: readonly Vehicle[]; stored: readonly StoredRow[]; applied: AppliedSet | undefined;
  gas: GasIndex; from: number | null; timeZone: string; dayOf: (seq: number) => string | null;
}): RefuelQuestions {
  const { items, stored, applied, gas, timeZone } = input;
  const waits = (s: StoredRow): boolean => applied !== undefined && isUnapplied(applied, s);
  const read = stored.filter((s) => !waits(s)), pending = new Map(stored.filter(waits).map((s) => [`${s.kind}/${s.key}`, s]));
  const kept = read.filter((s) => s.kind === 'kept').map((s) => s.value as KeptAnswer);
  const stretches = refuelStretches({ items, payments: input.payments, vehicles: input.vehicles, yes: read.filter((s) => s.kind === 'gas').map((s) => s.value as GasYes), kept, from: input.from });
  const out: RefuelQuestions = { items: [], notes: [] };
  if (stretches.length === 0) return out;

  const date = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' });
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const when = (t: number): string => `${date.format(t)}, ${clock.format(t)}`;
  const settled = kept.filter((k) => k.rule === 'LOC-08');
  const refueled = new Set(stretches.flatMap((s) => [...s.a.seqs, ...s.b.seqs]));

  /** Issue #487: two cars can be in use in the same weeks, so a waiting "No" on a stop of the other car is not this question's. */
  const onOther = (k: KeptAnswer, vehicle: string): boolean => {
    const seq = items.findIndex((it) => it.kind === 'stop' && keptKeyMatches(k, { start: it.start, end: it.end, position: it.position.value }));
    return seq >= 0 && vehicleAt(items, seq) !== vehicle;
  };

  for (const s of stretches) {
    if (s.kind === null) continue;
    const key = { start: s.a.time, end: s.b.time };
    if (settled.some((k) => keptKeyMatches(k, key))) continue; // (f)
    const name = input.vehicles.find((v) => v.id === s.vehicle)!.name;
    const plain: KeptAnswer = { rule: 'LOC-08', ...key };
    const unsure: Offer = { label: "I don't know", kind: 'kept', value: { ...plain, unsure: true } };
    const why = [visitLine('first', s.a, when), visitLine('second', s.b, when), evidence(`${miles(s.miles)} mi between them in ${s.drives} ${s.drives === 1 ? 'drive' : 'drives'} of ${name}`)];
    if (s.kind === 'short') {
      const not = (v: Visit, label: string): Offer[] => {
        if (v.confirmed || v.denials === null) return [];
        const [first, ...also] = v.denials.map((value) => ({ kind: 'kept' as const, value }));
        return [{ label, ...first!, ...(also.length > 0 ? { also } : {}) }];
      };
      const denials = [...not(s.a, 'The first was not'), ...not(s.b, 'The second was not')];
      if (denials.length === 0) continue; // (e)
      const question = `You ${s.a.paid && s.b.paid ? 'paid for fuel' : 'refueled'} twice only ${s.miles < 1 ? 'about a mile or less' : `${miles(s.miles)} mi`} apart. Was one of them not a refuel?`;
      push(s, question, [{ label: 'Both were refuels', kind: 'kept', value: plain }, ...denials, unsure], why, [s.a, s.b].map((v) => ({ seq: v.seqs[0]!, at: v.time })));
      continue;
    }
    // (d): the open suggestions strictly inside the stretch, on this vehicle.
    const inside = (seq: number): boolean => { const it = items[seq]!; return it.start > s.a.last && it.end < s.b.time && !refueled.has(seq) && vehicleAt(items, seq) === s.vehicle; };
    const candidates = [...gas.found.values()].filter((g) => inside(g.stop.seq)).sort((a, b) => a.stop.start - b.stop.start);
    const unread = gas.waitingStops.some(inside);
    const limit = s.limit!;
    const pick = (g: GasFound): Offer => ({ label: `${when(g.stop.start)}, ${Math.round((g.stop.end - g.stop.start) / 60_000)} min${g.station === undefined ? '' : `, near ${g.station ?? 'a gas station'}`}`,
      kind: 'gas', value: { start: g.stop.start, end: g.stop.end, position: g.stop.position, placeId: g.stop.placeId } });
    if ((candidates.length === 0 || unread) && !pending.has(idOf({ kind: 'kept', value: plain })) && !candidates.some((g) => pending.has(idOf(pick(g))))) {
      out.notes.push({ seq: s.b.seqs[0]!, text: `${miles(s.miles)} mi in ${name} since the refuel before, on ${date.format(s.a.time)}: a refuel may be missing here. ${
        unread ? 'The map is still being checked for gas stations at the stops in between; this goes on while the Review page is open.' : 'No stop in between looks like a gas station.'}` });
      continue;
    }
    const no = candidates.map((g) => ({ kind: 'kept' as const, value: { rule: 'LOC-04', start: g.stop.start, end: g.stop.end, position: g.stop.position } }));
    why.push(evidence(limit.entered ? `your number for ${name}: at most ${miles(limit.miles)} mi between two refuels` : `usual limit ${miles(limit.miles)} mi: 1.5 times the median of ${limit.from} stretches of ${name}`));
    push(s, `You drove ${miles(s.miles)} mi in ${name} between these two refuels, more than ${limit.entered ? `the ${miles(limit.miles)} mi you entered` : `usual (up to ${miles(limit.miles)} mi)`}. Did you refuel at one of these stops? A refuel between orders counts as business.`,
      [...candidates.map(pick), { label: NONE, kind: 'kept', value: plain, ...(no.length > 0 ? { also: no } : {}) }, unsure],
      [...why, ...candidates.flatMap((g) => g.evidence.map((e) => ({ ...e, note: `${e.note} (the stop on ${when(g.stop.start)})` })))], candidates.map((g) => ({ seq: g.stop.seq, at: g.stop.start })));
  }
  return out;

  function push(s: Stretch, question: string, offers: Offer[], why: Evidence[], stops: { seq: number; at: number }[]): void {
    // STO-16 (e): the button whose answer waits, the newest one when several do (`pending` runs newest first).
    const order = [...pending.keys()];
    const own = (o: Offer): boolean => { const p = pending.get(idOf(o)); return p !== undefined && (p.value as KeptAnswer).unsure === (o.value as KeptAnswer).unsure; };
    const given = offers.filter(own).sort((x, y) => order.indexOf(idOf(x)) - order.indexOf(idOf(y)))[0];
    let answered: StoredAnswer | null = null;
    if (given !== undefined) {
      const rows = rowsOf(given).flatMap((r) => { const p = pending.get(idOf(r)); return p === undefined ? [] : [{ kind: p.kind, key: p.key }]; });
      // "None of these" on a stop that is no candidate any more: its "No" goes too.
      if (given.label === NONE) for (const p of pending.values()) {
        const v = p.value as KeptAnswer;
        if (p.kind === 'kept' && v.rule === 'LOC-04' && v.start > s.a.last && v.end < s.b.time && !onOther(v, s.vehicle) && !rows.some((r) => r.key === p.key)) rows.push({ kind: p.kind, key: p.key });
      }
      const p = pending.get(idOf(given))!;
      answered = { kind: p.kind, key: p.key, value: p.value, day: null, pending: true, undo: { put: [], remove: rows } };
      // Another button replaces it. A picked stop stays: a stretch can miss two refuels, and the stop's own question may have given the answer.
      if (given.kind !== 'gas') for (const o of offers) if (o !== given) o.remove = rows;
    }
    out.items.push({
      day: null, seq: null, rule: 'LOC-08', question, key: { start: s.a.time, end: s.b.time }, evidence: why, offers, approve: null, undo: [], noAnswer: null, road: null, low: [], answered,
      stops: stops.flatMap(({ seq, at }) => { const day = input.dayOf(seq); return day === null ? [] : [{ day, seq, at }]; }),
    });
  }
}

/** LOC-04 (b): at most this many unconfirmed stops on each side of the question's stop, and how far they reach while the vehicle has no LOC-08 (c) limit. */
const MAX_MAYBE = 10, REACH_MILES = 600;

/**
 * LOC-04 (b): what a "Did you refuel here?" question shows about the refuels around its stop. Every saved answer counts, also one that no run applied
 * yet: the user answers these questions one after another. Null when the vehicle at the stop is not known.
 */
export function refuelsAround(input: {
  items: readonly Item[]; payments: readonly FuelPayment[]; vehicles: readonly Vehicle[]; stored: readonly StoredRow[];
  gas: GasIndex; from: number | null; dayOf: (seq: number) => string | null;
}): (seq: number) => RefuelsAround | null {
  const { items, vehicles, gas } = input;
  const yes = input.stored.filter((s) => s.kind === 'gas').map((s) => s.value as GasYes), kept = input.stored.filter((s) => s.kind === 'kept').map((s) => s.value as KeptAnswer);
  const { refuels, stretches } = readRefuels({ items, payments: input.payments, vehicles, yes, kept, from: input.from });
  const refueled = new Set(refuels.map((r) => r.seq)), no = kept.filter((k) => k.rule === 'LOC-04');
  const open = (seq: number): boolean => { const it = items[seq]!; return !refueled.has(seq) && it.kind === 'stop' && !no.some((k) => keptKeyMatches(k, { start: it.start, end: it.end, position: it.position.value })); };
  const maybe = [...gas.found.values()].filter((g) => open(g.stop.seq))
    .map((g) => ({ ...g, vehicle: vehicleAt(items, g.stop.seq) })).sort((a, b) => a.stop.start - b.stop.start);
  const unread = gas.waitingStops.filter(open).map((seq) => ({ start: items[seq]!.start, vehicle: vehicleAt(items, seq) }));
  const driven = drivenBetween(items);

  return (seq) => {
    const vehicle = vehicleAt(items, seq), own = vehicles.find((v) => v.id === vehicle), at = items[seq]!;
    if (own === undefined) return null;
    const near = (s: number, start: number, end: number): RefuelNear => {
      const { miles, unknown } = start < at.start ? driven(own.id, end, at.start) : driven(own.id, at.end, start);
      return { seq: s, day: input.dayOf(s), start, end, miles, unknown };
    };
    const reach = stretches.find((s) => s.vehicle === own.id)?.limit?.miles ?? own.refuelMiles ?? REACH_MILES;
    const side = (before: boolean): RefuelSide => {
      const on = (t: number): boolean => (before ? t < at.start : t > at.start);
      // Single refuels, not LOC-08's visits: a visit can join one here with one at another stop.
      const known = refuels.filter((r) => r.vehicle === own.id && r.seq !== seq && on(r.time)).at(before ? -1 : 0);
      const inside = (t: number): boolean => on(t) && (known === undefined || (before ? t > known.time : t < known.time));
      const all = maybe.filter((g) => g.vehicle === own.id && g.stop.seq !== seq && inside(g.stop.start));
      // D-135: those the car could have reached since a usual refuel; when none is that near, the nearest one alone.
      const shown: RefuelSide['maybe'] = [];
      for (const g of before ? all.reverse() : all) {
        const n = near(g.stop.seq, g.stop.start, g.stop.end);
        if (shown.length === MAX_MAYBE || (shown.length > 0 && n.miles > reach)) break;
        shown.push({ ...n, station: g.station ?? null });
      }
      if (before) shown.reverse();
      return {
        known: known === undefined ? null : { ...near(known.seq, known.time, known.time), paid: known.paid, confirmed: known.confirmed },
        maybe: shown, more: all.length - shown.length,
        unread: unread.some((u) => u.vehicle === own.id && inside(u.start)),
      };
    };
    return { vehicle: vehicles.length > 1 ? own.name : null, before: side(true), after: side(false) };
  };
}

const visitLine = (which: string, v: Visit, when: (t: number) => string): Evidence =>
  evidence(`the ${which} refuel: ${when(v.time)}, ${[...(v.paid ? ['a fuel payment (LOC-07)'] : []), ...(v.confirmed ? ['your answer'] : [])].join(' and ')}`);
