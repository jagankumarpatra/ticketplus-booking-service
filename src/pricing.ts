import type { ClientSession, Types } from "mongoose";
import { Event, Seat } from "./models.js";

type Tier = { minSoldPct: number; maxSoldPct: number; multiplier: number };
type PricedEvent = { _id: Types.ObjectId; totalSeats: number; autoPricingTiers?: Tier[] | null };

/** Serialize tier evaluation with inventory changes, while leaving untiered events unchanged. */
export async function tierMultiplier(event: PricedEvent, session?: ClientSession): Promise<number> {
  const tiers = event.autoPricingTiers ?? [];
  if (!tiers.length) return 1;
  if (session) await Event.updateOne({ _id: event._id }, { $inc: { pricingRevision: 1 } }, { session });
  const query = Seat.countDocuments({ eventId: event._id, status: "BOOKED" });
  if (session) query.session(session);
  const sold = await query;
  const percent = event.totalSeats > 0 ? sold * 100 / event.totalSeats : 0;
  return tiers.find((tier) => percent >= tier.minSoldPct && (percent < tier.maxSoldPct || (percent === 100 && tier.maxSoldPct === 100)))?.multiplier ?? 1;
}
