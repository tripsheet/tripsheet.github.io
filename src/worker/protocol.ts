// Messages between the page and the storage worker (design 0020). Plain objects only.
import type { FuelPayment } from '../core/fuel';
import type { RegistryCandidate } from '../core/candidates';
import type { CleanupChanges } from '../core/cleanup';
import type { ClockQuestion, RetentionCheck } from '../core/dashcam';
import type { OrderEvent } from '../core/doordash';
import type { Category } from '../core/golden';
import type { LatLng } from '../core/geo';
import type { Evidence, Item, Review, Stop, OdometerReading } from '../core/items';
import type { Log } from '../core/log';
import type { Figure, Interval, YearReport } from '../core/report';
import type { RoadPlan } from '../core/road';
import type { OverlapDefault, OverlapRange, Vehicle, VehiclePeriod } from '../core/vehicles';
import type { DayRange } from '../core/timeline';
import type { AnswerKind, HistoryCutoff, HomeOfficeSetting, SourceKind } from '../storage/vault';
import type { RejectedSource, TrackPiece } from '../storage/work';
import type { ImportConfirm } from '../storage/vaultFile';
import type { CheckedCleanup, CleanupAction, CleanupCheck, CleanupMenu } from './cleanup';
import type { MapPage } from './mapPage';
import type { ReplacedSource } from './recompute';
import type { ServiceCall, ServiceReply } from './service';

export interface StorageStatus {
  vaultSchema: number;
  /** The version this app computes with. */
  pipelineVersion: number;
  /** The version of the stored working DB; null before the first run. */
  computedVersion: number | null;
  computedAt: number | null;
  rawSources: number;
  /** STO-11: the last recompute started and never ended (the tab was killed); no recompute ran at startup. */
  runCutOff: boolean;
  stops: number;
  trips: number;
  /** STO-01: stored files the current parser rejected. */
  rejected: number;
  /** STO-08: when the vault was last exported, backed up, imported or restored; null = never. */
  exportedAt: number | null;
  /** STO-08: an allowlisted table changed since then. */
  changedSinceExport: boolean;
  /** STO-16 (a): answers are saved that the working DB's run did not read, so its results and totals are out of date. */
  pending: boolean;
  /** STO-16 (c): a batched run is going. */
  applying: boolean;
  /** STO-16 (d): why the last batched run did not finish (a failure, or a page closed during one); cleared when the next run starts. */
  applyError: string | null;
  /** DIST-12: the release of the stored road map; null: none. */
  roadMap: string | null;
}

export type WorkerEvent =
  | { type: 'busy' }
  /** `error`: the startup recompute failed; storage is open, the previous working DB stays (STO-03). */
  | { type: 'ready'; status: StorageStatus; error?: string }
  | { type: 'failed'; error: string }
  /** STO-10: the share of a large file or of an archive read so far; `checking`: an archive's check pass; `id` is the addSource request. */
  | { type: 'progress'; id: number; read: number; size: number; checking?: true }
  /** STO-10, SRC-12: the file inside an archive just read, now checked and stored, counted from 1; `id` is the addSource request. */
  | { type: 'entry'; id: number; index: number; name: string }
  /** STO-12: the startup pass that compresses stored files, `done` of `total` rows. */
  | { type: 'migrating'; done: number; total: number }
  /** STO-16: a batched run started or ended (the status holds `applying`, `applyError` and the new `computedAt`). */
  | { type: 'status'; status: StorageStatus };

/** STO-08: which export or backup a "Yes" is about: when it was made, and the SHA-256 of the vault JSON it holds. */
export interface MadeFile { at: number; sha256: string }

export type StorageRequest = { id: number } & (
  | { type: 'recompute' } | { type: 'exportVault' } | { type: 'backup' }
  /** STO-08: the user said that this export or backup was saved. */
  | { type: 'fileSaved'; file: MadeFile }
  /** STO-16 (b): ask for a batched run now ("Apply now", leaving the day, opening the report or the log); the reply does not wait for the run. */
  | { type: 'apply'; /** A button press (Apply now, Try again): starts a run even after a cut-off run's mark (D-56); anything else does not. */ explicit?: boolean }
  | { type: 'import'; bytes: ArrayBuffer; replace: boolean } // bytes transferred
  /** SRC-10, SRC-11, STO-10: one file of an import action; the worker reads it (a large Timeline export as a stream). */
  | { type: 'addSource'; fileName: string; file: Blob }
  | { type: 'finishImport' }
  /** Design 0026: the work-day index, and one day by its seq range (the page got `computedAt` from the index). */
  | { type: 'workDays' }
  | { type: 'workDay'; computedAt: number; first: number; last: number }
  /** Design 0027 (REV-05, REV-06): the open review items, and answers: one vault transaction, no run (STO-16). */
  | { type: 'queue' }
  | { type: 'answer'; computedAt: number; put: { kind: AnswerKind; value: unknown }[]; remove: { kind: AnswerKind; key: string }[] }
  /** Design 0032: the vehicles and settings screen's data, and one change to it. */
  | { type: 'setup' }
  | { type: 'setupWrite'; op: SetupOp }
  /** Design 0034: the yearly report, and one page of the trips behind one figure (`computedAt` from the report). */
  | { type: 'report' }
  | { type: 'reportTrace'; computedAt: number; figure: string; offset: number }
  /** Design 0035: the IRS log of one tax year. */
  | { type: 'log'; year: number }
  /** Design 0041 (STO-13): what each year's removal frees; the removal of everything before January 1 of `year`; the cutoff's reset. */
  | { type: 'planHistory' } | { type: 'removeHistory'; year: number } | { type: 'resetHistoryCutoff' }
  /** Design 0051 (STO-15): the check of an advanced cleanup (read-only), and its commit with the changes the check showed. */
  | { type: 'cleanupMenu' } | { type: 'checkCleanup'; action: CleanupAction } | { type: 'runCleanup'; action: CleanupAction; checked: CheckedCleanup }
  /** Design 0004 (DIST-09): a trip's road request plan; accepting its routed distance, or keeping its current one (`keep`, design 0072); D-78: clearing the saved map answers. */
  | { type: 'roadPlan'; computedAt: number; seq: number } | { type: 'acceptRoad'; computedAt: number; seq: number; keep: boolean } | { type: 'clearServiceCache' }
  /** Design 0079, section 5: what the Road map page shows; storing a downloaded map (`bytes` transferred) and removing the stored one, each followed by a batched run. */
  | { type: 'mapPage' } | { type: 'storeRoadMap'; release: string; area: string[]; bytes: ArrayBuffer } | { type: 'removeRoadMap' }
  /** Design 0055 (NET-03, NET-04): the shared service client's cache and budget in the vault. */
  | ServiceCall);

// ---- Report (design 0034; OUT-01 to OUT-13, VEH-07 to VEH-09) ----
/** A figure with its trip list replaced by the length; the trips come by `reportTrace`. */
export interface FigureCount { id: string; miles: number; trips: number }
type Slim<T> = T extends Figure ? FigureCount : T extends readonly (infer U)[] ? Slim<U>[] : T extends object ? { [K in keyof T]: Slim<T[K]> } : T;
export type ReportYearIndex = Slim<Omit<YearReport, 'taxi'>> & { taxi: { count: number; noVehicle: number; id: string } };
export interface ReportIndex {
  /** 0 when nothing was computed yet. */
  computedAt: number; timeZone: string;
  vehicles: { id: string; name: string }[];
  /** The readings, so a total can name the ones it used. */
  readings: OdometerReading[];
  years: ReportYearIndex[];
  intervals: Slim<Interval>[];
  /** Open review items by the local year of their start. */
  openReviews: Record<number, number>;
  /** STO-13 (i): the history cutoff in force; no year before it is listed. */
  history: HistoryCutoff | null;
}
/** Design 0035: the IRS log of a year, or null when nothing was computed for it. */
export interface LogPage { computedAt: number; log: Log | null; /** STO-13 (i): the history cutoff in force. */ history: HistoryCutoff | null }
/** One trip of a figure, with what the trace row shows. */
export interface TraceRow {
  seq: number; day: string | null; date: string; time: string;
  mode: string; vehicle: string | null; category: string | null;
  miles: number; rule: string; factor: number | null; rate: number | null; dollars: number | null;
  /** Rules of the trip's open review items. */
  open: string[];
  evidence: Evidence[];
}
export interface TracePage {
  id: string; miles: number; total: number;
  byRule: { rule: string; miles: number; trips: number }[];
  rows: TraceRow[];
}

// ---- Vehicles and settings (design 0032; VEH-01 to VEH-06, OUT-12, OUT-13) ----
export type { OverlapRange };
/** What the page may send; the worker checks every field again. A missing `id` makes a new record. */
export type SetupOp =
  /** `firstPeriod`: the only vehicle's in-use period, answering the FirstCarQuestion when a second vehicle is added (VEH-01, D-59). */
  | { op: 'vehicle'; vehicle: { id?: string; name: string; ownership: 'owned' | 'rented'; inService: string | null; line34: 'yes' | 'no' | null; line35: 'yes' | 'no' | null; line36: 'yes' | 'no' | null; refuelMiles?: number }; firstPeriod?: { first: string; last: string | null } | null }
  | { op: 'deleteVehicle'; id: string }
  /** `defaults`: null asks the worker to check for overlaps first; a list (possibly empty, "Not now") stores them with the period. */
  | { op: 'period'; period: { id?: string; vehicle: string; first: string; last: string | null }; defaults: { first: string; last: string | null; vehicle: string }[] | null }
  | { op: 'deletePeriod'; id: string }
  | { op: 'deleteDefault'; id: string }
  | { op: 'reading'; reading: { id?: string; vehicle: string; date: string; time: string; miles: number; source: OdometerReading['source']; note: string } }
  | { op: 'deleteReading'; id: string }
  | { op: 'homeOffice'; year: number; on: boolean; office: LatLng | null }
  | { op: 'acceptedOrders'; year: number; on: boolean };
/** VEH-01 (D-59): a second vehicle was sent while the only one has no period; nothing was written. `first`: the first date with data. */
export interface FirstCarQuestion { vehicle: string; name: string; first: string | null }
/** OUT-12: a home the user can pick as the office. */
export interface SetupHome { position: LatLng; name: string; /** A night home still waiting for its LOC-01 answer: never preselected. */ waiting: boolean }
/** A stored reading with its time in the vault's time zone, for the form and the list. */
export interface SetupReading extends OdometerReading { date: string; time: string; text: string }
export interface SetupIndex {
  timeZone: string;
  /** STO-13: the history cutoff in force, or null. */
  history: HistoryCutoff | null;
  /** With no vehicle stored, the assumed car alone (VEH-01), and `assumed` is true. */
  vehicles: readonly Vehicle[]; assumed: boolean; periods: readonly VehiclePeriod[]; defaults: readonly OverlapDefault[]; readings: SetupReading[];
  /** Local years of the data and of stored settings, newest first. */
  years: number[];
  homeOffice: Record<number, HomeOfficeSetting>;
  acceptedOrders: Record<number, boolean>;
  /** OUT-12: per year with "yes", whether a home lies within 150 m of the stored position. */
  officeFound: Record<number, boolean>;
  homes: SetupHome[];
}

// ---- Day view (design 0026; OUT-11, OUT-08) ----
export type { TrackPiece };
/** OUT-11: why a work day begins. */
export type Opened = 'start' | 'home' | 'longest' | 'calendar';
/** Meters, summed before converting. */
export interface Totals {
  /** Clear drive trips only. */
  byCategory: Partial<Record<Category, number>>;
  /** Awaiting an answer, or with a review item (OUT-05). */
  inReview: { trips: number; meters: number };
  /** Walk, cycle, taxi, other trips. */
  notCounted: number;
}
export interface WorkDaySummary {
  key: string; date: string; opened: Opened; first: number; last: number;
  /** STO-16 (f): the start of the day's first item and the end of its last, epoch ms. */
  start: number; end: number;
  stops: number; trips: number; reviews: number; totals: Totals;
}
export interface WeekSummary { week: string; monday: string; keys: string[]; /** Open review items of its days. */ reviews: number; totals: Totals }
export interface WorkDayIndex { computedAt: number; timeZone: string; days: WorkDaySummary[]; weeks: WeekSummary[] }
export interface WorkDayDetail {
  items: Item[];
  /** AI-04: the items just before the day that an answer on its opening stop can be about: the drive into it, or every part of the whole drive (`Stop.cancels`). */
  earlier: Item[];
  /** The next day's opening stop, shown greyed. */
  next: Stop | null;
  tracks: Record<number, TrackPiece[]>;
  /** Place id to a home's name or a label's name. */
  names: Record<string, string>;
  /** SRC-04: order id to store. */
  stores: Record<string, string>;
  /** D-39: order events inside the day's span that are on no stop. */
  unattached: OrderEvent[];
  /** FLX-01: the vault's marks that overlap the day's span, by start. */
  marks: StoredAnswer[];
  /** EVT-08 d, CAN-06 (design 0037): the day's DoorDash texts, in time order. */
  texts: DayText[];
  /** VEH-03 (a) (design 0038): seq of a drive trip to its per-trip vehicle answers and the stored answer it follows. */
  vehicleRows: Record<number, TripAnswers>;
  /** CLS-13 (design 0045): seq of a drive trip not awaiting an answer to its category answers and the stored answer it follows. */
  categoryRows: Record<number, TripAnswers>;
  /** REV-05 (designs 0048, 0052, 0066): seq of a row to the stored answers no other row control shows ("No stop here", "Leave as computed", gas station, gap, file choice), each with Undo. */
  undoRows: Record<number, StoredAnswer[]>;
  /** CAN-07, REV-05 (design 0050): seq of an unexplained stop to its four answers and the stored ones it follows, each with Undo. */
  stopAnswerRows: Record<number, StopAnswers>;
  /** VEN-07 (design 0055): seq of a stop that can be placed by hand (interpolated, pickups name one store) to the store and its stored `venues` row. */
  placeRows: Record<number, { store: string; placed: StoredAnswer | null }>;
  /** LOC-07 (design 0065): the fuel payments on the day's items, in time order. */
  fuel: FuelPayment[];
  /** DIST-09 (design 0004): seq of a drive trip that offers the road check (`plan`) or has an answer (`answer`, with Undo): the applied one, or with a plan the one waiting to be applied. */
  roadRows: Record<number, { plan: boolean; answer: StoredAnswer | null }>;
  /** DIST-09 (issue #266): seq of a trip with an accepted road distance to the matched route of its saved answer, [lat, lng] lines; absent when the answer is not saved (D-78). */
  roadRoutes: Record<number, [number, number][][]>;
}
/** CAN-07 (design 0050): the answers a stop's row offers and the stored ones it follows. */
export interface StopAnswers { offers: Offer[]; answers: StoredAnswer[]; /** VEN-06; null when the row offers no answers. */ places: StopPlaces | null }
/** VEN-06 (design 0063): the stop's position and its registry candidates; the page adds the map's places and ranks. */
export interface StopPlaces { at: LatLng; stores: RegistryCandidate[] }
/** VEH-03 (a), CLS-13 (designs 0038, 0045): the per-trip answers a row offers; `text` names the stored answer. */
export interface TripAnswers { offers: Offer[]; answer: { stored: StoredAnswer; text: string } | null }
/** EVT-08 d, CAN-06 (design 0037): one DoorDash text of a day. */
export interface DayText {
  time: number;
  /** 'offered': a paired offer (EVT-08); the rest are information (CAN-06). */
  kind: 'offered' | 'offer' | 'cancel' | 'removed';
  /** Untrusted text (CLAUDE.md rule 7); null for a removed text. */
  store: string | null;
  /** A stacked offer's n of "and n other stores"; 0 otherwise. */
  others: number;
  /** The map marker's position; null for a text with no store. */
  position: LatLng | null;
  /** The day's item holding the text's time (a paired offer's own stop first). */
  seq: number;
}

// ---- Review queue (design 0027; REV-05, REV-06) ----
/** The refusal of an answer made on an old `computedAt`; the screens show their own wording for it. */
export const MSG_CHANGED = 'The results changed; the list was reloaded.';
/** STO-16 (d): `applyError` after a page closed during a batched run (not STO-11's memory notice); the pages offer "Apply now" with it. */
export const MSG_BATCH_CUT = 'Applying your latest changes did not finish last time.';
/** STO-07: how the error begins when an import was stored and its run failed. */
export const MSG_IMPORT_RUN_FAILED = 'The file was imported, but recomputing failed: ';
/** One answer a button stores. `label` is fixed text (or a file name, shown as text). */
export interface Offer { label: string; kind: AnswerKind; value: unknown; /** D-107 (3): shown under "Something else". */ more?: true; /** FLX-02 (D-106): the stored answers this one deletes in the same request. */ remove?: { kind: AnswerKind; key: string }[]; /** Design 0071: further answers stored in the same request. */ also?: { kind: AnswerKind; value: unknown }[] }
/** LOC-04 (b): the refuels of the stop's vehicle around it. */
export interface RefuelsAround {
  /** The vehicle's name when the user has several, else null. */
  vehicle: string | null;
  before: RefuelSide; after: RefuelSide;
}
export interface RefuelSide {
  /** The nearest known refuel (LOC-08 a) on this side, or null. */
  known: RefuelNear & { paid: boolean; confirmed: boolean } | null;
  /** The nearest stops between it and this one that the app also asks about, in time order; `more`: how many farther ones are left out. */
  maybe: (RefuelNear & { /** Untrusted text from OpenStreetMap. */ station: string | null })[]; more: number;
  /** LOC-04 (c): the map of a stop in between is not read yet, so the list can grow. */
  unread: boolean;
}
/** `miles`: what the vehicle drove between it and the stop; `unknown`: a drive in between has no distance or vehicle or waits for an answer, so it is at least that. */
export interface RefuelNear { seq: number; day: string | null; start: number; end: number; miles: number; unknown: boolean }
export interface QueueItem {
  /** Work day key; null for an item outside every work day. */
  day: string | null;
  /** Position in the day's items; null for home and venue items. */
  seq: number | null;
  rule: string; question: string; key: Review['key'];
  /** The item's "Why" lines. */
  evidence: Evidence[];
  /** Exactly the answers the item's rule defines (REV-05); empty when it defines none. */
  offers: Offer[];
  /** REV-06: the answer equal to what the app computed or suggested, marked "suggested" on its button; null when none exists. */
  approve: Offer | null;
  /** CLS-13 (design 0027, Q3): stored category answers that overlap the item, each of which can be undone. */
  undo: StoredAnswer[];
  /** Design 0071: the stored denial a lost question is about; its "Yes" replaces it, so it has no Undo here. */
  lost?: StoredAnswer;
  /** REV-05 (design 0045, D-67): why the item has no answer yet, in plain words; null when it has one. */
  noAnswer: string | null;
  /** DIST-09, D-32: the trip's seq when the item doubts its distance and the trip offers the road check; else null. */
  road: number | null;
  /** DIST-04 (D-110, D-114): what the one answer for many drives stores for the drive of this item (`meters` is its distance now); both parts' when one item stands for a split drive (EVT-08); [] when the item is not part of it. */
  low: Offer[];
  /** VEN-06 (design 0063): only on an item that asks "What was this stop?" (CAN-07, CAN-01, CAN-02, CAN-05). */
  places?: StopPlaces;
  /** SRC-06 (e), design 0039: the clock period of this item; the page builds the typed offset answer from it. */
  clock?: ClockQuestion;
  /** VEH-09: only on an interval with more drive miles than odometer miles, which the user checks: its first drive, or null when no day shows one. */
  check?: { day: string; seq: number } | null;
  /** LOC-08 (design 0075): the stops the question is about, for their links. VEH-09 (design 0087): the first drive of each round trip it names. */
  stops?: { day: string; seq: number; at: number }[];
  /** LOC-04 (b): only on "Did you refuel here?", when the car at the stop is known. */
  around?: RefuelsAround;
  /** STO-16 (e): a stored answer not applied yet of the kind and key of one of the offers; the item stays until a run applies it. */
  answered: StoredAnswer | null;
}
/** `pending`: STO-16 (e), not applied yet (present only when true). `file` (SRC-07): the chosen file in the words of its button, shown as text. */
export interface StoredAnswer { kind: AnswerKind; key: string; value: unknown; day: string | null; /** STO-02: when it was last saved, in "Your answers" only; absent when unknown. */ savedAt?: number; pending?: true; file?: string; /** DIST-04 (design 0073): a kept distance the last run read and that closes no question now. */ unused?: true; /** Design 0071: what Undo sends where removing this one answer is not enough. */ undo?: { put: { kind: AnswerKind; value: unknown }[]; remove: { kind: AnswerKind; key: string }[] } }
export interface QueueIndex {
  computedAt: number; timeZone: string; items: QueueItem[];
  /** REV-10: what the day view says on a stop's row without asking; its offers, if any, correct the stop. */
  notes: QueueItem[];
  /** The kinds this screen writes, newest first. */
  answers: StoredAnswer[];
  weeks: { week: string; monday: string; open: number }[];
  /** Design 0033: the vehicles in save order, so "Your answers" can name the vehicle of a trip answer. */
  vehicles: { id: string; name: string }[];
  /** Design 0039: open items outside every work day. */
  unplaced: number;
  /** LOC-04 (c), design 0062: the Overpass request paths of the map tiles still to look up for gas stations, newest stop first. */
  gasTiles: string[];
  /** LOC-08 (d): the rows of the day view that say a refuel may be missing before them. */
  refuelNotes: { seq: number; text: string }[];
}

// ---- STO-13: removing old history (design 0041) ----
/** What removing everything before January 1 of `year` frees ("about", in stored bytes), and how many files it cuts and removes. */
export interface HistoryChoice { year: number; date: string; frees: number; cut: number; removed: number }
/** `cutoff`: the setting now in force, or null. `ok: false`: not offered now (for example "Recompute from scratch first."). */
export type HistoryPlan = { ok: true; cutoff: HistoryCutoff | null; timeZone: string; choices: HistoryChoice[] } | { ok: false; cutoff: HistoryCutoff | null; timeZone: string; reason: string };
/** A refused removal changed nothing (`message` says why); a done one lists the files cut and removed by name (untrusted text). */
export type HistoryResult =
  | { ok: true; status: StorageStatus; freed: number; cut: string[]; removed: string[]; date: string; changes: CleanupChanges }
  | { ok: false; status: StorageStatus; message: string };

/** STO-10: the outcome of one file. `warnings` are the parser's fixed texts (the first five). */
export type SourceResult =
  | { fileName: string; outcome: 'added' | 'already' | 'refilled'; kind: SourceKind; warnings: string[]; moreWarnings: number;
      /** SRC-09: messages left out; SRC-11: Timeline segments before the cutoff left out. */
      dropped: number;
      /** SRC-11: the cutoff's local date (Timeline only). */
      keptFrom: string | null }
  /** SRC-11, STO-01 (D-54): a stored version-1 Timeline copy got its raw positions added in place. */
  | { fileName: string; outcome: 'updated'; kind: 'timeline'; warnings: string[]; moreWarnings: number; dropped: 0; keptFrom: null; positions: number }
  | { fileName: string; outcome: 'refused'; reason: string }
  /** SRC-12 (D-65, Q1): how many files in this archive were not source files. */
  | { fileName: string; outcome: 'skipped'; count: number };

/** STO-10: information only, read from the working DB and the vault. */
export interface ImportSummary {
  timeZone: string;
  stored: Record<SourceKind, number>;
  range: { first: string; last: string } | null;
  stops: number; trips: number; orders: number;
  outsideData: { orders: number; days: string[] };
  dashcam: RetentionCheck;
  newestDashcamDay: string | null;                    // local date of dashcam.newestFix
  /** STO-10 (D-57): the local dates the kept raw positions cover; empty when there are none, null when a working DB older than D-57 lacks them. */
  positionDays: DayRange[] | null;
  rejected: RejectedSource[];
  replaced: ReplacedSource[];
  trimmed: ReplacedSource[];
  /** STO-13 (f): new dashcam files cut at the history cutoff after the run, and those removed whole. */
  cutAtCutoff: { cut: ReplacedSource[]; removed: ReplacedSource[] };
}
export type StorageReply =
  /** `parts`: a file to save, transferred. */
  | { id: number; ok: true; status: StorageStatus; parts?: ArrayBuffer[]; /** STO-08: goes with `parts`. */ file?: MadeFile }
  /** An import that would replace data and was not confirmed: nothing was written (STO-06). */
  | { id: number; ok: true; status: StorageStatus; confirm: ImportConfirm }
  | { id: number; ok: true; status: StorageStatus; sources: SourceResult[] }
  | { id: number; ok: true; status: StorageStatus; summary: ImportSummary }
  | { id: number; ok: true; status: StorageStatus; days: WorkDayIndex }
  /** `null`: a recompute ran since the index was read. */
  | { id: number; ok: true; status: StorageStatus; day: WorkDayDetail | null }
  | { id: number; ok: true; status: StorageStatus; queue: QueueIndex }
  | { id: number; ok: true; status: StorageStatus; setup: SetupIndex }
  | { id: number; ok: true; status: StorageStatus; report: ReportIndex }
  /** `null`: a recompute ran since the report was read, or the figure is gone. */
  | { id: number; ok: true; status: StorageStatus; trace: TracePage | null }
  /** Design 0035: `log` is null when the year has no report. */
  | { id: number; ok: true; status: StorageStatus; log: LogPage }
  | { id: number; ok: true; status: StorageStatus; plan: HistoryPlan }
  | { id: number; ok: true; status: StorageStatus; history: HistoryResult }
  | { id: number; ok: true; status: StorageStatus; cleanup: CleanupCheck }
  | { id: number; ok: true; status: StorageStatus; menu: CleanupMenu }
  | { id: number; ok: true; status: StorageStatus; service: ServiceReply }
  /** DIST-09: null when the trip has no plan now. */
  | { id: number; ok: true; status: StorageStatus; road: RoadPlan | null }
  /** D-78: how many saved map answers were cleared. */
  | { id: number; ok: true; status: StorageStatus; cleared: number }
  | { id: number; ok: true; status: StorageStatus; mapPage: MapPage }
  /** A period overlaps another vehicle's: nothing was written; the page asks for the defaults (VEH-02). */
  | { id: number; ok: true; status: StorageStatus; overlap: OverlapRange[] }
  /** A second vehicle while the only one has no period: nothing was written; the page asks for the first car's dates (VEH-01). */
  | { id: number; ok: true; status: StorageStatus; firstCar: FirstCarQuestion }
  /** `status`: the state after a failure that kept a change (STO-07: restored, but recompute failed). */
  | { id: number; ok: false; error: string; status?: StorageStatus };
