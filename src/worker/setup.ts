// The vehicles and settings screen's data and writes (design 0032; VEH-01 to VEH-06, OUT-12, OUT-13, STO-02, STO-03).
// `readSetup` and `applySetup` take sqlite-wasm databases, so Node tests run them.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { haversineMeters, type LatLng } from '../core/geo';
import { HOME_MARGIN_MS, type HomeResult } from '../core/places';
import { utcFromLocal } from '../core/time';
import {
  checkOdometerOrder, checkRange, checkReading, checkVehicle, isId, isReadingInstant, isRealDate, isSettingYear, localText, overlapRanges,
  type OdometerReading, type OverlapDefault, type OverlapRange, type Vehicle, type VehiclePeriod,
} from '../core/vehicles';
import {
  deleteAnswer, deleteVehicle, putAnswer, putYearSetting, readAnswers, readVaultInputs, readYearSettings, type HomeOfficeSetting,
} from '../storage/vault';
import { computedAt, localDate, outputOf } from './days';
import type { SetupHome, SetupIndex, SetupOp, StorageStatus } from './protocol';
import { readStatus, recompute } from './recompute';

const HOME_RADIUS_METERS = 150; // LOC-01, OUT-12
const MAX_REQUEST_CHARS = 1_000_000;
const MAX_DEFAULTS = 100;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPos = (v: unknown): v is LatLng =>
  isObject(v) && typeof v.lat === 'number' && typeof v.lng === 'number' && Math.abs(v.lat) <= 90 && Math.abs(v.lng) <= 180;

/** OUT-08: the vault's time zone, then the local date and time of an instant as the form's inputs hold them. */
function localParts(ms: number, timeZone: string): { date: string; time: string } {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(ms)) p[x.type] = x.value;
  return { date: localDate(ms, timeZone), time: `${p.hour}:${p.minute}` };
}

/** OUT-12: the homes of the working DB, each named as the screen shows it. */
function readHomes(work: Database, timeZone: string): SetupHome[] {
  if (computedAt(work) === null) return [];
  const homes = outputOf<HomeResult>(work, 'home')?.homes ?? [];
  return homes.map((h) => ({
    position: h.value,
    // LOC-01: a Google home starts 30 days before its first HOME visit.
    name: h.source === 'google_home' && h.from !== undefined ? `Home (first seen ${localDate(h.from + HOME_MARGIN_MS, timeZone)})` : h.name,
    waiting: h.source === 'night_visits',
  }));
}

/** The screen's data: stored records, the tax years, the homes, and whether each "yes" office still lies at a home. */
export function readSetup(vault: Database, work: Database): SetupIndex {
  const inputs = readVaultInputs(vault);
  const timeZone = inputs.timeZone;
  const readings = readAnswers(vault, ['odometer']).reverse().map((r) => {
    const v = r.value as OdometerReading;
    return { ...v, ...localParts(v.at, timeZone), text: localText(v.at, timeZone) };
  });
  const homeOffice = readYearSettings(vault, 'homeOffice');
  const accepted = readYearSettings(vault, 'acceptedOrders');
  const years = new Set<number>([...homeOffice.keys(), ...accepted.keys()]);
  if (computedAt(work) !== null) {
    const r = work.selectObject('SELECT min(start_ms) AS a, max(end_ms) AS b FROM item');
    if (typeof r?.a === 'number' && typeof r.b === 'number') {
      for (let y = Number(localDate(r.a, timeZone).slice(0, 4)); y <= Number(localDate(r.b, timeZone).slice(0, 4)); y++) years.add(y);
    }
  }
  const homes = readHomes(work, timeZone);
  const officeFound: Record<number, boolean> = {};
  for (const [y, s] of homeOffice) {
    if (s.on) officeFound[y] = homes.some((h) => haversineMeters(h.position, s.office) <= HOME_RADIUS_METERS);
  }
  return {
    timeZone, vehicles: inputs.vehicles.vehicles, periods: inputs.vehicles.periods, defaults: inputs.vehicles.defaults, readings,
    years: [...years].sort((a, b) => b - a),
    homeOffice: Object.fromEntries(homeOffice), acceptedOrders: Object.fromEntries([...accepted].map(([y, s]) => [y, s.on])),
    officeFound, homes,
  };
}

export type SetupReply = { status: StorageStatus; setup: SetupIndex } | { status: StorageStatus; overlap: OverlapRange[] };

const MSG_BAD = 'Not a change this screen can save.';
const MSG_GONE = 'This record no longer exists.';
const yesNo = (v: unknown): v is 'yes' | 'no' | null => v === null || v === 'yes' || v === 'no';

/**
 * Checks the request (VEH-05, VEH-06; refusals write nothing), writes it in one vault transaction, and recomputes after a
 * vehicle, period or default write (STO-03). A period that overlaps another vehicle's, sent without `defaults`, writes
 * nothing and returns the ranges (VEH-02). `newId` makes a record's id.
 */
export async function applySetup(vault: Database, work: Database, now: number, newId: () => string, req: { op: unknown }): Promise<SetupReply> {
  const op = req.op;
  if (!isObject(op) || JSON.stringify(op).length > MAX_REQUEST_CHARS) throw new Error(MSG_BAD);
  const input = readVaultInputs(vault);
  const { vehicles, periods, defaults } = input.vehicles;
  const idOf = (v: unknown): string => { if (!isId(v)) throw new Error(MSG_BAD); return v; };
  const known = (list: readonly { id: string }[], id: string | undefined): void => { if (id !== undefined && !list.some((x) => x.id === id)) throw new Error(MSG_GONE); };
  const refuse = (m: string | null): void => { if (m !== null) throw new Error(m); };
  let recomputes = false;

  switch (op.op) {
    case 'vehicle': {
      const v = op.vehicle;
      if (!isObject(v) || typeof v.name !== 'string' || !(v.ownership === 'owned' || v.ownership === 'rented') || !yesNo(v.line34) || !yesNo(v.line35) || !yesNo(v.line36)
        || !(v.inService === null || typeof v.inService === 'string') || (v.id !== undefined && typeof v.id !== 'string')) throw new Error(MSG_BAD);
      known(vehicles, v.id);
      refuse(checkVehicle({ id: v.id, name: v.name, inService: v.inService }, vehicles));
      const record: Vehicle = { id: v.id ?? newId(), name: v.name.trim(), ownership: v.ownership, inService: v.inService, line34: v.line34, line35: v.line35, line36: v.line36 };
      vault.transaction(() => putAnswer(vault, 'vehicles', record));
      recomputes = true;
      break;
    }
    case 'deleteVehicle': {
      const id = idOf(op.id);
      known(vehicles, id);
      deleteVehicle(vault, id);
      recomputes = true;
      break;
    }
    case 'period': {
      const p = op.period, picks = op.defaults;
      if (!isObject(p) || typeof p.vehicle !== 'string' || (p.id !== undefined && typeof p.id !== 'string') || (p.last !== null && typeof p.last !== 'string')
        || typeof p.first !== 'string' || !(picks === null || (Array.isArray(picks) && picks.length <= MAX_DEFAULTS))) throw new Error(MSG_BAD);
      known(periods, p.id);
      refuse(checkRange({ vehicle: p.vehicle, first: p.first, last: p.last }, vehicles));
      const record: VehiclePeriod = { id: p.id ?? newId(), vehicle: p.vehicle, first: p.first, last: p.last };
      const overlap = overlapRanges(record, periods, defaults);
      if (overlap.length > 0 && picks === null) return { status: readStatus(vault, work), overlap }; // VEH-02: nothing written, ask first
      // VEH-02: a pick must be for one of the ranges worked out here, name a vehicle of that range, and differ from the
      // default already in force there (an equal pick would only add a row that shadows a later default).
      const picked: OverlapDefault[] = [];
      for (const d of picks ?? []) {
        if (!isObject(d) || typeof d.vehicle !== 'string' || (d.last !== null && typeof d.last !== 'string') || typeof d.first !== 'string') throw new Error(MSG_BAD);
        const range = overlap.find((r) => r.first === d.first && r.last === d.last);
        if (range === undefined || !range.vehicles.includes(d.vehicle)) throw new Error(MSG_BAD);
        if (range.default !== d.vehicle) picked.push({ id: newId(), vehicle: d.vehicle, first: d.first, last: d.last });
      }
      vault.transaction(() => {
        putAnswer(vault, 'vehiclePeriods', record);
        for (const d of picked) putAnswer(vault, 'overlapDefaults', d); // a later default wins where defaults overlap (VEH-02)
      });
      recomputes = true;
      break;
    }
    case 'deletePeriod': case 'deleteDefault': {
      const id = idOf(op.id);
      known(op.op === 'deletePeriod' ? periods : defaults, id);
      deleteAnswer(vault, op.op === 'deletePeriod' ? 'vehiclePeriods' : 'overlapDefaults', id); // a default stays when a period goes (VEH-02)
      recomputes = true;
      break;
    }
    case 'reading': {
      const r = op.reading;
      if (!isObject(r) || typeof r.vehicle !== 'string' || typeof r.date !== 'string' || typeof r.time !== 'string' || (r.id !== undefined && typeof r.id !== 'string')) throw new Error(MSG_BAD);
      const stored = readAnswers(vault, ['odometer']).map((x) => x.value as OdometerReading);
      known(stored, r.id);
      refuse(checkReading({ vehicle: r.vehicle, miles: r.miles, source: r.source, note: r.note }, vehicles));
      if (!isRealDate(r.date) || !/^\d{2}:\d{2}$/.test(r.time)) throw new Error('Enter a real date and time.');
      const at = utcFromLocal(r.date, r.time, input.timeZone); // VEH-05: entered in local time, stored in UTC
      if (at === null) throw new Error('This time does not exist on that date (clocks moved forward).');
      if (!isReadingInstant(at)) throw new Error('Enter a date between 1900 and 2100.');
      const record: OdometerReading = { id: r.id ?? newId(), vehicle: r.vehicle, at, miles: r.miles as number, source: r.source as OdometerReading['source'], note: r.note as string };
      refuse(checkOdometerOrder(record, stored, vehicles.find((x) => x.id === r.vehicle)!.name, input.timeZone)); // VEH-06
      vault.transaction(() => putAnswer(vault, 'odometer', record));
      break;
    }
    case 'deleteReading': {
      const id = idOf(op.id);
      known(readAnswers(vault, ['odometer']).map((x) => x.value as OdometerReading), id);
      deleteAnswer(vault, 'odometer', id);
      break;
    }
    case 'homeOffice': {
      if (!isSettingYear(op.year) || typeof op.on !== 'boolean') throw new Error(MSG_BAD);
      let value: HomeOfficeSetting = { on: false };
      if (op.on) {
        const o = op.office;
        if (!isPos(o)) throw new Error('Pick your home office.');
        // OUT-12: the office is one of the homes the screen lists.
        const home = readHomes(work, input.timeZone).find((h) => haversineMeters(h.position, o) < 1);
        if (home === undefined) throw new Error('Pick your home office from the list of homes.');
        value = { on: true, office: { lat: home.position.lat, lng: home.position.lng } };
      }
      vault.transaction(() => putYearSetting(vault, 'homeOffice', op.year as number, value));
      break;
    }
    case 'acceptedOrders': {
      if (!isSettingYear(op.year) || typeof op.on !== 'boolean') throw new Error(MSG_BAD);
      const year = op.year, on = op.on;
      vault.transaction(() => putYearSetting(vault, 'acceptedOrders', year, { on }));
      break;
    }
    default:
      throw new Error(MSG_BAD);
  }
  let status = readStatus(vault, work);
  if (recomputes) {
    try {
      status = await recompute(vault, work, now);
    } catch (e) {
      throw new Error(`Your change was saved, but recomputing failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { status, setup: readSetup(vault, work) };
}
