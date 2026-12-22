type Sample = { at: string; durationMs: number; outcome: "success" | "failed" };
type Settlement = { at: string; source: "CALLBACK" | "WEBHOOK" | "UNKNOWN"; duplicate: boolean; status: string };
const events = new Map<string, { locks: Sample[]; settlements: Settlement[] }>();
function forEvent(id: string) {
  let item = events.get(id);
  if (!item) { if (events.size >= 100) events.delete(events.keys().next().value!); item = { locks: [], settlements: [] }; events.set(id, item); }
  return item;
}
export function recordLock(eventId: string, durationMs: number, outcome: Sample["outcome"]) {
  const values = forEvent(eventId).locks; values.push({ at: new Date().toISOString(), durationMs: Math.round(durationMs * 100) / 100, outcome }); if (values.length > 50) values.shift();
}
export function recordSettlement(eventId: string, source: Settlement["source"], duplicate: boolean, status: string) {
  const values = forEvent(eventId).settlements; values.push({ at: new Date().toISOString(), source, duplicate, status }); if (values.length > 50) values.shift();
}
export function eventTelemetry(eventId: string) { const item = events.get(eventId); return { locks: item?.locks ?? [], settlements: item?.settlements ?? [] }; }
