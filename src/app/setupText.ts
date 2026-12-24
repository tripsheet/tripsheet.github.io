// The questions and confirmations of Vehicles and settings (design 0068, 5.2; REV-09). Pure, so Node tests run them.
// Returns plain text; the screen renders it as React text only (CLAUDE.md rule 7).

type Dates = { first: string; last: string | null };
type Fleet = { vehicles: readonly { id: string; name: string }[]; periods: readonly { id: string; vehicle: string }[] };

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
/** Local dates inside a sentence. */
export const datesText = (r: Dates): string => (r.last === null ? `from ${r.first} on` : r.last === r.first ? `on ${r.first}` : `from ${r.first} to ${r.last}`);
const MAY_CHANGE = 'may stop counting, move to another of your vehicles, or be asked about again';

/** VEH-04: the dates without a vehicle in use depend on the first and the last period of all, so drives outside the deleted dates can change too. */
const OTHER_DATES = 'Drives on other dates with no vehicle in use may be asked about too, and may count until you answer.';

/** VEH-02: which vehicle the app uses on dates that several share. */
export function sharedDatesQuestion(r: Dates, names: readonly string[]): string {
  const all = `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${all} are ${names.length === 2 ? 'both' : 'all'} in use ${datesText(r)}. Which one should the app use for drives on these dates?`;
}
/** VEH-02: the answer that stores no choice. */
export const ASK_EACH_DRIVE = 'Ask me about each drive';

/** VEH-01: deleting a vehicle, by what is left: other vehicles, one without periods (in use on every date), or none (the assumed car). */
export function deleteVehicleText(id: string, readings: number, { vehicles, periods }: Fleet): string {
  const left = vehicles.filter((v) => v.id !== id);
  const only = left.length === 0 ? 'the app assumes one car, "My car",' : left.length === 1 && !periods.some((p) => p.vehicle === left[0]!.id) ? `${left[0]!.name} counts as` : null;
  const effect = only === null ? `Its drives ${MAY_CHANGE}. ${OTHER_DATES}`
    : `Then ${only} in use on every date, so more drives may count. Drives you said were in the deleted vehicle may be asked about again.`;
  return `Delete ${vehicles.find((v) => v.id === id)?.name ?? 'this vehicle'}? Its ${plural(periods.filter((p) => p.vehicle === id).length, 'period')} and ${plural(readings, 'odometer reading')} are deleted, `
    + `and so are the choices of it for shared dates. ${effect} This cannot be undone.`;
}

/** VEH-02: deleting an in-use period. The only vehicle without a period is in use on every date (VEH-01). */
export function deletePeriodText(p: Dates & { id: string; vehicle: string }, { vehicles, periods }: Fleet): string {
  const name = vehicles.find((v) => v.id === p.vehicle)?.name ?? 'a deleted vehicle';
  const everyDate = vehicles.length === 1 && periods.every((x) => x.id === p.id);
  return `Delete this period of ${name}, ${datesText(p)}? ${everyDate ? `${name} then counts as in use on every date, so drives on other dates may start to count.` : `Drives on these dates ${MAY_CHANGE}. ${OTHER_DATES}`}`;
}

/** VEH-02: deleting the choice of a vehicle for shared dates; the latest choice that holds a date wins. */
export const deleteDefaultText = (d: Dates, name: string): string =>
  `Delete this choice, ${name} ${datesText(d)}? Drives on these dates then follow your other choices for them, if there are any. Where two vehicles are in use and no choice is left, the app asks about each drive.`;
