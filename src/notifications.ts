import type { ClientSession } from "mongoose";
import { NotificationOutbox } from "./models.js";

/** Store an immutable email request alongside its business transaction. */
export async function queueNotification(input: { key: string; recipient: string; type: "BOOKING_CONFIRMED" | "BOOKING_CANCELLED" | "GIFT_RECEIVED" | "RESALE_SOLD" | "REFUND_PROCESSED" | "WAITLIST_OFFERED" | "SPLIT_INVITE"; eventTitle: string; linkPath?: string; validUntil?: Date }, session: ClientSession) {
  if (!input.recipient || input.recipient.endsWith("@guest.invalid")) return;
  await NotificationOutbox.updateOne({ key: input.key }, { $setOnInsert: input }, { upsert: true, session });
}

/** Request an immediate signed sweep when QStash is configured; the regular sweep is the fallback. */
export async function triggerNotificationDelivery(request: typeof fetch = fetch) {
  const token = process.env.QSTASH_TOKEN, destination = process.env.QSTASH_SWEEPER_URL;
  if (!token || !destination) return false;
  const target = new URL(destination);
  if (target.protocol !== "https:" || target.username || target.password || target.search || target.hash) throw new Error("Invalid QStash destination");
  const response = await request(`https://qstash.upstash.io/v2/publish/${target.toString()}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error("Could not schedule notification delivery");
  return true;
}
