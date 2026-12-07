import { HttpError } from "./errors.js";

// TicketPlus events are currently operated in India; compare calendar days in IST.
function indiaDate(value: Date): string {
  const fields = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const part = (type: string) => fields.find((field) => field.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
export function cancellationRefundPaise(amountInr: number, eventDate: Date, now = new Date()): number {
  if (!Number.isSafeInteger(amountInr) || amountInr <= 0 || !Number.isSafeInteger(amountInr * 100)) throw new HttpError(409, "Invalid booking amount");
  const today = indiaDate(now), eventDay = indiaDate(eventDate);
  if (today > eventDay) throw new HttpError(409, "Cancellation is unavailable after the event date");
  return today === eventDay ? amountInr * 10 : amountInr * 100;
}
