import cors from "cors";
import express from "express";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import { z, ZodError } from "zod";
import { createEventRequestSchema, createSplitSlots, lockSeatsRequestSchema, loginRequestSchema, paymentModeSchema, refundResultRequestSchema, registerRequestSchema, rowLabel, searchAdjacentSeatsRequestSchema, settlePaymentRequestSchema as baseSettlePaymentRequestSchema, validatePaymentTargetRequestSchema as baseValidatePaymentTargetRequestSchema } from "@ticketplus/contracts";
import { authenticate, hashPassword, signUser, verifyPassword } from "./auth.js";
import { HttpError } from "./errors.js";
import { Booking, Event, NotificationOutbox, PaymentOrder, PaymentRecord, ResaleListing, Seat, SoloHold, SplitRoom, TicketTransfer, User, WaitlistEntry, WalletEntry } from "./models.js";
import { lockSeats, runInTransaction } from "./seat-lock.service.js";
import { expireRoom, settleSplitPayment, validateSplitTarget } from "./split-pay.service.js";
import { settleSoloPayment, validateSoloTarget } from "./solo-pay.service.js";
import type { TrafficService } from "./traffic.js";
import { cancellationRefundPaise } from "./cancellation.js";
import { offerNextWaitlist } from "./waitlist.js";
import { queueNotification, triggerNotificationDelivery } from "./notifications.js";
import { applyWalletEntry } from "./wallet.js";
import { tierMultiplier } from "./pricing.js";
import { addGstToWholeRupeeSubtotal, allocateTaxForShares } from "./tax.js";
import { settleResalePayment, validateResaleTarget } from "./resale.js";
import { priceOffers } from "./offers.js";
import { eventTelemetry, recordSettlement } from "./telemetry.js";
import { findNearbySeats } from "./alternatives.js";

// Local extension until all services adopt the next shared-contracts release.
const paymentTargetSchema = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("SOLO_BOOKING"), targetId: z.string().regex(/^[a-fA-F0-9]{24}$/) }),
  z.object({ purpose: z.literal("RESALE_PURCHASE"), targetId: z.string().regex(/^[a-fA-F0-9]{24}$/) }),
  z.object({ purpose: z.literal("SPLIT_SHARE"), targetId: z.string().regex(/^[a-fA-F0-9]{24}$/), slotIndexes: z.array(z.number().int().min(0).max(1999)).min(1).max(2000).refine((values) => new Set(values).size === values.length) }),
]);
const validatePaymentTargetRequestSchema = baseValidatePaymentTargetRequestSchema.extend({ target: paymentTargetSchema });
const settlePaymentRequestSchema = baseSettlePaymentRequestSchema.extend({ target: paymentTargetSchema, source: z.enum(["CALLBACK", "WEBHOOK"]).optional() });
async function validateTarget(userId: string, target: z.infer<typeof paymentTargetSchema>) {
  if (target.purpose === "SPLIT_SHARE") return validateSplitTarget(userId, target.targetId, target.slotIndexes);
  if (target.purpose === "RESALE_PURCHASE") return validateResaleTarget(userId, target.targetId);
  return validateSoloTarget(userId, target.targetId);
}

let traffic: TrafficService | undefined;
export function setTrafficService(service: TrafficService) { traffic = service; }
async function publish(message: object) {
  if (!traffic) return;
  try { await traffic.publish(message); } catch (error) { console.error("Realtime publish failed", error); }
}
async function beginHold(eventId: Types.ObjectId, seatIds: Types.ObjectId[], userId: Types.ObjectId) {
  if (!traffic) return undefined;
  const seats = await Seat.find({ eventId, _id: { $in: seatIds } }).select("row").lean();
  return traffic.acquire(eventId.toString(), userId.toString(), seats.map((seat) => seat.row));
}
async function endHold(eventId: Types.ObjectId, seatIds: Types.ObjectId[], hold: Awaited<ReturnType<typeof beginHold>>, success: boolean) {
  if (!hold || !traffic) return;
  try { if (success) await traffic.success(eventId.toString(), seatIds.map(String), hold); }
  catch (error) { console.error("Traffic update failed after hold", error); }
  finally { try { await traffic.release(hold.leaseKey, hold.token); } catch (error) { console.error("Traffic lease release failed", error); } }
}

const route = (handler: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
  (req, res, next) => { void handler(req, res).catch(next); };
const optionalEventLink = z.string().url().max(2048).refine((value) => { try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; } }, "URL must use HTTP or HTTPS").nullable().optional();
const checkoutOptionsSchema = z.object({ comboItems: z.array(z.object({ comboId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), qty: z.number().int().min(1).max(20) }).strict()).max(40).default([]), promoCode: z.string().trim().max(30).optional() });
const userResponse = (user: { _id: Types.ObjectId; name: string; role: string; isGuest: boolean }) => {
  const identity = { id: user._id.toString(), name: user.name, role: user.role, isGuest: user.isGuest };
  return { token: signUser(identity), user: identity };
};
const seatResponse = (seat: { _id: Types.ObjectId; eventId: Types.ObjectId; row: string; number: number; basePriceInr: number; status: string; blocked?: boolean | null; lockedPriceInr?: number | null; lockedBy?: Types.ObjectId | null; lockExpiresAt?: Date | null }, now = new Date()) => {
  const expired = seat.status === "LOCKED" && seat.lockExpiresAt != null && seat.lockExpiresAt <= now;
  return { id: seat._id.toString(), eventId: seat.eventId.toString(), row: seat.row, number: seat.number,
    basePriceInr: seat.basePriceInr, status: seat.blocked ? "LOCKED" : expired ? "AVAILABLE" : seat.status, isBlocked: !!seat.blocked,
    lockedPriceInr: expired ? null : seat.lockedPriceInr ?? null,
    lockedBy: expired ? null : seat.lockedBy?.toString() ?? null,
    lockExpiresAt: expired ? null : seat.lockExpiresAt?.toISOString() ?? null };
};
const eventResponse = (event: { _id: Types.ObjectId; organizerId: Types.ObjectId; title: string; description: string; venue: string; city: string; eventDate: Date; rowsCount: number; seatsPerRow: number; basePriceInr: number; currentMultiplier: number; totalSeats: number; availableSeats: number; category?: string | null; venueMapUrl?: string | null; destinationUrl?: string | null; autoPricingTiers?: { minSoldPct: number; maxSoldPct: number; multiplier: number }[] | null; combos?: { id: string; title: string; priceInr: number }[] | null }) => ({
  id: event._id.toString(), organizerId: event.organizerId.toString(), title: event.title, description: event.description,
  venue: event.venue, city: event.city, eventDate: event.eventDate.toISOString(), rowsCount: event.rowsCount,
  seatsPerRow: event.seatsPerRow, basePriceInr: event.basePriceInr, currentMultiplier: event.currentMultiplier,
  totalSeats: event.totalSeats, availableSeats: event.availableSeats, status: event.eventDate > new Date() ? "UPCOMING" : "LIVE",
  category: event.category ?? "CONCERT", venueMapUrl: event.venueMapUrl ?? null, destinationUrl: event.destinationUrl ?? null, autoPricingTiers: event.autoPricingTiers ?? [], combos: event.combos ?? [],
});

export const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: (process.env.CORS_ORIGINS ?? "").split(",").filter(Boolean) }));
app.use(express.json());
app.get("/health", (_req, res) => res.json({ ok: true, serverNow: new Date().toISOString() }));
app.post("/api/auth/register", route(async (req, res) => {
  const input = registerRequestSchema.parse(req.body);
  const user = await User.create({ ...input, email: input.email.toLowerCase(), password: undefined, passwordHash: await hashPassword(input.password) });
  res.status(201).json(userResponse(user));
}));
app.post("/api/auth/login", route(async (req, res) => {
  const input = loginRequestSchema.parse(req.body);
  const user = await User.findOne({ email: input.email.toLowerCase(), isGuest: false });
  if (!user || !(await verifyPassword(input.password, user.passwordHash))) throw new HttpError(401, "Invalid email or password");
  res.json(userResponse(user));
}));
app.post("/api/auth/google", route(async (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) throw new HttpError(503, "Google sign-in is not configured");
  const { credential } = z.object({ credential: z.string().min(1).max(10000) }).strict().parse(req.body);
  let identity: { sub?: string; email?: string; email_verified?: boolean; name?: string } | undefined;
  try { identity = (await new OAuth2Client(clientId).verifyIdToken({ idToken: credential, audience: clientId })).getPayload(); }
  catch { throw new HttpError(401, "Invalid Google sign-in"); }
  if (!identity?.sub || !identity.email || !identity.email_verified) throw new HttpError(401, "A verified Google email is required");
  const email = identity.email.toLowerCase();
  let user = await User.findOne({ googleId: identity.sub, isGuest: false });
  if (!user) {
    if (await User.exists({ email })) throw new HttpError(409, "An account already uses this email. Sign in with your existing password.");
    user = await User.create({ googleId: identity.sub, email, name: identity.name?.slice(0, 100) || "Guest", passwordHash: await hashPassword(randomUUID()), role: "USER", isGuest: false });
  }
  res.json(userResponse(user));
}));
app.post("/api/auth/guest", route(async (_req, res) => {
  const user = await User.create({ name: "Guest", email: `${randomUUID()}@guest.invalid`, passwordHash: await hashPassword(randomUUID()),
    role: "USER", isGuest: true, expiresAt: new Date(Date.now() + 86_400_000) });
  res.status(201).json(userResponse(user));
}));
app.post("/api/events", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  const input = createEventRequestSchema.parse(req.body);
  const details = z.object({ category: z.enum(["CONCERT", "SPORTS", "COMEDY", "MOVIE", "WORKSHOP"]).default("CONCERT"), venueMapUrl: optionalEventLink, destinationUrl: optionalEventLink }).parse(req.body);
  const eventDate = new Date(input.eventDate);
  if (eventDate.getTime() <= Date.now()) throw new HttpError(400, "Event date must be in the future");
  const session = await mongoose.startSession();
  try {
    const event = await runInTransaction(session, async () => {
      const totalSeats = input.rowsCount * input.seatsPerRow;
      const [created] = await Event.create([{ ...input, ...details, eventDate, organizerId: actor.id, totalSeats, availableSeats: totalSeats }], { session });
      const seats = Array.from({ length: totalSeats }, (_, index) => ({ eventId: created._id,
        row: rowLabel(Math.floor(index / input.seatsPerRow)), number: index % input.seatsPerRow + 1, basePriceInr: input.basePriceInr }));
      await Seat.insertMany(seats, { session });
      return created;
    });
    res.status(201).json({ event: eventResponse(event), serverNow: new Date().toISOString() });
  } finally { await session.endSession(); }
}));
app.get("/api/events", route(async (_req, res) => {
  // Show events through their India calendar day, including events that have already started.
  const now = Date.now(), indiaOffset = 330 * 60_000;
  const todayStart = new Date(Math.floor((now + indiaOffset) / 86_400_000) * 86_400_000 - indiaOffset);
  const events = await Event.find({ eventDate: { $gte: todayStart } }).sort({ eventDate: 1 }).lean();
  const current = await Promise.all(events.map(async (event) => ({ ...eventResponse(event),
    currentMultiplier: (traffic ? await traffic.multiplier(event._id.toString()) : event.currentMultiplier) * await tierMultiplier(event) })));
  res.json({ events: current, serverNow: new Date().toISOString() });
}));
app.post("/api/events/:id/waitlist", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER") throw new HttpError(403, "Only attendees can join a waitlist");
  const eventId = req.params.id;
  if (typeof eventId !== "string" || !Types.ObjectId.isValid(eventId)) throw new HttpError(400, "Invalid event ID");
  const { requestedSeats } = z.object({ requestedSeats: z.number().int().min(1).max(2000) }).strict().parse(req.body);
  const event = await Event.findOne({ _id: eventId, eventDate: { $gt: new Date() } }).lean();
  if (!event) throw new HttpError(404, "Upcoming event not found");
  if (requestedSeats > event.totalSeats) throw new HttpError(400, "Requested seats exceed the event capacity");
  if (!(await User.exists({ _id: actor.id, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }))) throw new HttpError(401, "User unavailable");
  const now = new Date();
  if (await Seat.exists({ eventId, blocked: { $ne: true }, $or: [{ status: "AVAILABLE" }, { status: "LOCKED", lockExpiresAt: { $lte: now } }] })) throw new HttpError(409, "Seats are currently available. Please select them on the seat map.");
  const entry = await WaitlistEntry.create({ eventId, userId: actor.id, requestedSeats, status: "WAITING" });
  try { const offer = await offerNextWaitlist(new Types.ObjectId(eventId)); if (offer) await triggerNotificationDelivery(); } catch (error) { console.error("Waitlist offer or notification deferred", error); }
  const current = await WaitlistEntry.findById(entry._id).lean();
  res.status(201).json({ id: entry._id.toString(), status: current?.status ?? "WAITING", requestedSeats, serverNow: new Date().toISOString() });
}));
app.get("/api/waitlist/me", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const entries = await WaitlistEntry.find({ userId: actor.id }).sort({ createdAt: -1 }).limit(100).lean();
  const holds = await SoloHold.find({ _id: { $in: entries.flatMap((entry) => entry.holdId ? [entry.holdId] : []) }, userId: actor.id }).lean();
  const holdById = new Map(holds.map((hold) => [String(hold._id), hold]));
  res.json({ entries: entries.map((entry) => { const hold = entry.holdId ? holdById.get(String(entry.holdId)) : undefined; return { id: entry._id.toString(), eventId: entry.eventId.toString(), status: entry.status, requestedSeats: entry.requestedSeats, holdId: entry.holdId?.toString() ?? null, offerExpiresAt: entry.offerExpiresAt?.toISOString() ?? null, subtotalInr: hold?.subtotalInr ?? null, gstInr: hold?.gstInr ?? null, totalAmountInr: hold?.totalAmountInr ?? null }; }), serverNow: new Date().toISOString() });
}));
app.patch("/api/organizer/events/:id/controls", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  const eventId = req.params.id;
  if (typeof eventId !== "string" || !Types.ObjectId.isValid(eventId)) throw new HttpError(400, "Invalid event ID");
  const idList = z.array(z.string().regex(/^[a-f\d]{24}$/i)).max(2000).refine((values) => new Set(values.map((value) => value.toLowerCase())).size === values.length);
  const tiers = z.array(z.object({ minSoldPct: z.number().finite().min(0).max(100), maxSoldPct: z.number().finite().min(0).max(100), multiplier: z.number().finite().min(0.5).max(10) }).strict()).max(20).refine((items) => !items.length || (items[0].minSoldPct === 0 && items[items.length - 1].maxSoldPct === 100 && items.every((item, index) => item.minSoldPct < item.maxSoldPct && (index === 0 || items[index - 1].maxSoldPct === item.minSoldPct))), "Pricing tiers must cover 0 to 100% without gaps or overlaps");
  const combos = z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), title: z.string().trim().min(1).max(100), priceInr: z.number().int().positive().safe().max(10_000_000) }).strict()).max(40).refine((items) => new Set(items.map((item) => item.id)).size === items.length, "Duplicate add-on ID");
  const promos = z.array(z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,30}$/), type: z.enum(["BOGO", "FLAT_INR", "PERCENT"]), value: z.number().int().nonnegative().safe().max(10_000_000), active: z.boolean() }).strict().refine((item) => item.type === "BOGO" ? item.value === 0 : item.type === "PERCENT" ? item.value >= 1 && item.value <= 100 : item.value >= 1)).max(40).refine((items) => new Set(items.map((item) => item.code)).size === items.length, "Duplicate promo code");
  const input = z.object({ basePriceInr: z.number().int().positive().safe().optional(), venueMapUrl: optionalEventLink, destinationUrl: optionalEventLink, autoPricingTiers: tiers.optional(), combos: combos.optional(), promos: promos.optional(), blockSeatIds: idList.default([]), unblockSeatIds: idList.default([]) }).strict().parse(req.body);
  if (input.blockSeatIds.some((id) => input.unblockSeatIds.some((other) => other.toLowerCase() === id.toLowerCase()))) throw new HttpError(400, "A seat cannot be blocked and unblocked together");
  const session = await mongoose.startSession();
  try {
    await runInTransaction(session, async () => {
      const event = await Event.findOne({ _id: eventId, organizerId: actor.id, eventDate: { $gt: new Date() } }).session(session);
      if (!event) throw new HttpError(404, "Upcoming event not found");
      if (input.blockSeatIds.length) {
        const result = await Seat.updateMany({ _id: { $in: input.blockSeatIds }, eventId: event._id, status: "AVAILABLE", blocked: { $ne: true } }, { $set: { blocked: true } }, { session });
        if (result.modifiedCount !== input.blockSeatIds.length) throw new HttpError(409, "Only available seats can be blocked");
      }
      if (input.unblockSeatIds.length) {
        const result = await Seat.updateMany({ _id: { $in: input.unblockSeatIds }, eventId: event._id, status: "AVAILABLE", blocked: true }, { $set: { blocked: false } }, { session });
        if (result.modifiedCount !== input.unblockSeatIds.length) throw new HttpError(409, "Only blocked seats can be unblocked");
      }
      const delta = input.unblockSeatIds.length - input.blockSeatIds.length;
      if (event.availableSeats + delta < 0 || event.availableSeats + delta > event.totalSeats) throw new HttpError(409, "Event inventory needs review");
      event.availableSeats += delta;
      if (input.venueMapUrl !== undefined) event.venueMapUrl = input.venueMapUrl;
      if (input.destinationUrl !== undefined) event.destinationUrl = input.destinationUrl;
      if (input.autoPricingTiers !== undefined) event.set("autoPricingTiers", input.autoPricingTiers);
      if (input.combos !== undefined) event.set("combos", input.combos);
      if (input.promos !== undefined) event.set("promos", input.promos);
      if (input.basePriceInr !== undefined) {
        event.basePriceInr = input.basePriceInr;
        await Seat.updateMany({ eventId: event._id, status: { $in: ["AVAILABLE", "LOCKED"] } }, { $set: { basePriceInr: input.basePriceInr } }, { session });
      }
      await event.save({ session });
    });
  } finally { await session.endSession(); }
  await publish({ event: "seats:updated", eventId, seatIds: [...input.blockSeatIds, ...input.unblockSeatIds] });
  res.json({ ok: true, serverNow: new Date().toISOString() });
}));
app.get("/api/organizer/events/:id/offers", route(async (req, res) => {
  const actor = authenticate(req.header("authorization")), id = req.params.id;
  if (actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  const event = await Event.findOne({ _id: id, organizerId: actor.id }).select("combos promos").lean();
  if (!event) throw new HttpError(404, "Event not found");
  res.json({ combos: event.combos ?? [], promos: event.promos ?? [] });
}));
app.get("/api/organizer/events/:id/telemetry", route(async (req, res) => {
  const actor = authenticate(req.header("authorization")), id = req.params.id;
  if (actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  if (!await Event.exists({ _id: id, organizerId: actor.id })) throw new HttpError(404, "Event not found");
  const now = Date.now(), holds = await Seat.find({ eventId: id, status: "LOCKED", lockExpiresAt: { $gt: new Date(now) } }).select("lockExpiresAt").lean();
  let redisTtlMs: number | null = null;
  try { if (traffic) redisTtlMs = await traffic.demandTtlMs(id); } catch { /* Report unavailable metrics as null. */ }
  res.json({ ...eventTelemetry(id), activeHolds: holds.length, nextHoldExpiryMs: holds.length ? Math.max(0, Math.min(...holds.map((seat) => seat.lockExpiresAt!.getTime() - now))) : null, redisTtlMs, serverNow: new Date(now).toISOString() });
}));
app.get("/api/organizer/events/:id/analytics", route(async (req, res) => {
  const actor = authenticate(req.header("authorization")), eventId = req.params.id;
  if (actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  if (typeof eventId !== "string" || !Types.ObjectId.isValid(eventId)) throw new HttpError(400, "Invalid event ID");
  if (!await Event.exists({ _id: eventId, organizerId: actor.id })) throw new HttpError(404, "Event not found");
  const rows = await Booking.aggregate<{ activeTicketValueInr: number }>([{ $match: { eventId: new Types.ObjectId(eventId), status: { $ne: "CANCELLED" } } }, { $group: { _id: null, activeTicketValueInr: { $sum: { $ifNull: ["$organizerValueInr", { $ifNull: ["$subtotalInr", "$totalAmountInr"] }] } } } }]);
  res.json({ activeTicketValueInr: rows[0]?.activeTicketValueInr ?? 0, serverNow: new Date().toISOString() });
}));
app.get("/api/organizer/events/:id/bookings", route(async (req, res) => {
  const actor = authenticate(req.header("authorization")), eventId = req.params.id;
  if (actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  if (typeof eventId !== "string" || !Types.ObjectId.isValid(eventId)) throw new HttpError(400, "Invalid event ID");
  if (!(await Event.exists({ _id: eventId, organizerId: actor.id }))) throw new HttpError(404, "Event not found");
  const bookings = await Booking.find({ eventId }).sort({ createdAt: -1 }).limit(500).lean();
  const users = await User.find({ _id: { $in: bookings.map((booking) => booking.userId) } }).select("name").lean();
  const names = new Map(users.map((user) => [user._id.toString(), user.name]));
  res.json({ bookings: bookings.map((booking) => ({ id: booking._id.toString(), attendeeName: names.get(booking.userId.toString()) ?? "Attendee", seatLabels: booking.seatLabels, totalAmountInr: booking.totalAmountInr, status: booking.status ?? "CONFIRMED", checkedIn: booking.checkedIn, createdAt: booking.createdAt.toISOString() })), serverNow: new Date().toISOString() });
}));
app.get("/api/events/:id/seats", route(async (req, res) => {
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  const event = await Event.findById(id).lean();
  if (!event) throw new HttpError(404, "Event not found");
  const now = new Date();
  const seats = await Seat.find({ eventId: event._id }).lean();
  const multiplier = (traffic ? await traffic.multiplier(event._id.toString()) : event.currentMultiplier) * await tierMultiplier(event);
  res.json({ eventId: event._id, multiplier, seats: seats.map((seat) => seatResponse(seat, now)), serverNow: now.toISOString() });
}));
app.post("/api/events/:id/alternatives", route(async (req, res) => {
  const actor = authenticate(req.header("authorization")), eventId = req.params.id;
  if (actor.role !== "USER") throw new HttpError(403, "Attendee access required");
  if (typeof eventId !== "string" || !Types.ObjectId.isValid(eventId)) throw new HttpError(400, "Invalid event ID");
  const { seatIds } = lockSeatsRequestSchema.parse({ eventId, seatIds: req.body?.seatIds });
  if (!await Event.exists({ _id: eventId, eventDate: { $gt: new Date() } })) throw new HttpError(404, "Upcoming event not found");
  const now = new Date(), seats = (await Seat.find({ eventId }).lean()).map((seat) => seatResponse(seat, now));
  res.json({ seats: findNearbySeats(seats, seatIds), serverNow: now.toISOString() });
}));
app.post("/api/events/:id/stress-test", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  const event = await Event.findOne({ _id: id, organizerId: actor.id, eventDate: { $gt: new Date() } }).lean();
  if (!event) throw new HttpError(403, "Only the organizer can test an upcoming event");
  const seat = await Seat.findOne({ eventId: event._id, status: "AVAILABLE", blocked: { $ne: true } }).lean();
  if (!seat) throw new HttpError(409, "No available seat to test");
  const syntheticIds = Array.from({ length: 50 }, () => new Types.ObjectId());
  const started = Date.now();
  try {
    const attempts = await Promise.allSettled(syntheticIds.map(async (userId) => {
      const session = await mongoose.startSession();
      try {
        await runInTransaction(session, () => lockSeats({ eventId: event._id, seatIds: [seat._id], userId,
          multiplier: event.currentMultiplier, expiresAt: new Date(Date.now() + 300_000), session }));
        return "success";
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) return "conflict";
        throw error;
      } finally { await session.endSession(); }
    }));
    const failure = attempts.find((attempt) => attempt.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    const successes = attempts.filter((attempt) => attempt.status === "fulfilled" && attempt.value === "success").length;
    const conflicts = attempts.filter((attempt) => attempt.status === "fulfilled" && attempt.value === "conflict").length;
    await Seat.updateOne({ _id: seat._id, status: "LOCKED", lockedBy: { $in: syntheticIds } },
      { $set: { status: "AVAILABLE", lockedBy: null, lockedPriceInr: null, lockExpiresAt: null, splitRoomId: null } });
    res.json({ successes, conflicts, durationMs: Date.now() - started });
  } finally {
    await Seat.updateOne({ _id: seat._id, status: "LOCKED", lockedBy: { $in: syntheticIds } },
      { $set: { status: "AVAILABLE", lockedBy: null, lockedPriceInr: null, lockExpiresAt: null, splitRoomId: null } });
  }
}));
app.post("/api/bookings/lock", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER") throw new HttpError(403, "Only attendee accounts can book tickets");
  const input = lockSeatsRequestSchema.parse(req.body);
  const options = checkoutOptionsSchema.parse(req.body);
  const eventId = new Types.ObjectId(input.eventId), seatIds = input.seatIds.map((id) => new Types.ObjectId(id));
  const hold = await beginHold(eventId, seatIds, actor.id);
  const session = await mongoose.startSession();
  let locked = false;
  try {
    const expiresAt = new Date(Date.now() + 300_000);
    const { seats, holdId, subtotalInr, gstInr, totalAmountInr, offer } = await runInTransaction(session, async () => {
      const event = await Event.findById(eventId).session(session);
      if (!event) throw new HttpError(404, "Event not found");
      if (event.eventDate <= new Date()) throw new HttpError(409, "Event has started");
      if (!event.autoPricingTiers?.length && (options.comboItems.length || options.promoCode?.trim())) await Event.updateOne({ _id: event._id }, { $inc: { pricingRevision: 1 } }, { session });
      await lockSeats({ eventId, seatIds, userId: actor.id, multiplier: (hold?.multiplier ?? event.currentMultiplier) * await tierMultiplier(event, session), expiresAt, session });
      const seats = await Seat.find({ _id: { $in: seatIds } }).session(session).lean();
      const byId = new Map(seats.map((seat) => [seat._id.toString(), seat]));
      const offer = priceOffers(seats.map((seat) => seat.lockedPriceInr ?? 0), event.combos, event.promos, options.comboItems, options.promoCode);
      const { subtotalInr, taxInr: gstInr, totalInr: totalAmountInr } = addGstToWholeRupeeSubtotal(offer.subtotalInr);
      const [created] = await SoloHold.create([{ userId: actor.id, eventId, seatIds,
        seatLabels: seatIds.map((id) => { const seat = byId.get(id.toString())!; return `${seat.row}${seat.number}`; }), comboItems: offer.comboItems, discountInr: offer.discountInr, promoCode: offer.promoCode, subtotalInr, gstInr, totalAmountInr, expiresAt }], { session });
      return { seats, holdId: created._id.toString(), subtotalInr, gstInr, totalAmountInr, offer };
    });
    locked = true;
    res.json({ holdId, eventId, seats: seats.map((seat) => seatResponse(seat)), seatSubtotalInr: offer.seatSubtotalInr, comboItems: offer.comboItems, comboTotalInr: offer.comboTotalInr, discountInr: offer.discountInr, promoCode: offer.promoCode, subtotalInr, gstInr, totalAmountInr, expiresAt: expiresAt.toISOString(), serverNow: new Date().toISOString() });
  } finally { await session.endSession(); await endHold(eventId, seatIds, hold, locked); }
}));
async function createSplitHold(userId: Types.ObjectId, input: z.infer<typeof lockSeatsRequestSchema>, options: z.infer<typeof checkoutOptionsSchema> = { comboItems: [] }) {
  const user = await User.findById(userId).select("role").lean();
  if (!user || user.role !== "USER") throw new HttpError(403, "Only attendee accounts can book tickets");
  const eventId = new Types.ObjectId(input.eventId), seatIds = input.seatIds.map((id) => new Types.ObjectId(id));
  const hold = await beginHold(eventId, seatIds, userId);
  const session = await mongoose.startSession();
  let locked = false;
  try {
    const expiresAt = new Date(Date.now() + 420_000);
    const room = await runInTransaction(session, async () => {
      const event = await Event.findById(eventId).session(session);
      if (!event) throw new HttpError(404, "Event not found");
      if (event.eventDate <= new Date()) throw new HttpError(409, "Event has started");
      if (!event.autoPricingTiers?.length && (options.comboItems.length || options.promoCode?.trim())) await Event.updateOne({ _id: event._id }, { $inc: { pricingRevision: 1 } }, { session });
      await lockSeats({ eventId, seatIds, userId, multiplier: (hold?.multiplier ?? event.currentMultiplier) * await tierMultiplier(event, session), expiresAt, session });
      const seats = await Seat.find({ _id: { $in: seatIds }, eventId }).session(session).lean();
      const offer = priceOffers(seats.map((seat) => seat.lockedPriceInr ?? 0), event.combos, event.promos, options.comboItems, options.promoCode);
      const { subtotalInr, taxInr: gstInr, totalInr: totalAmountInr } = addGstToWholeRupeeSubtotal(offer.subtotalInr);
      if (totalAmountInr < seats.length) throw new HttpError(400, "Each split share must be at least one rupee");
      const shares = createSplitSlots(totalAmountInr, seats.length);
      const taxShares = allocateTaxForShares(shares.map((slot) => slot.amountInr), gstInr);
      const discounts = createSplitSlots(offer.discountInr, seats.length);
      const combosBySlot = shares.map(() => [] as typeof offer.comboItems);
      let nextSlot = 0;
      for (const item of offer.comboItems) for (let count = 0; count < item.qty; count++) {
        const bucket = combosBySlot[nextSlot % shares.length], existing = bucket.find((entry) => entry.comboId === item.comboId);
        if (existing) existing.qty++; else bucket.push({ ...item, qty: 1 });
        nextSlot++;
      }
      const slots = shares.map((slot, index) => ({ ...slot, gstInr: taxShares[index], subtotalInr: slot.amountInr - taxShares[index], discountInr: discounts[index].amountInr, comboItems: combosBySlot[index] }));
      const seatsById = new Map(seats.map((seat) => [seat._id.toString(), seat]));
      const [created] = await SplitRoom.create([{ roomCode: `SPLIT-${randomBytes(6).toString("hex").toUpperCase()}`,
        eventId, leaderId: userId, seatIds, seatLabels: seatIds.map((id) => { const seat = seatsById.get(id.toString())!; return `${seat.row}${seat.number}`; }),
        subtotalInr, gstInr, totalAmountInr, comboItems: offer.comboItems, discountInr: offer.discountInr, promoCode: offer.promoCode, totalShares: seats.length, slots, expiresAt }], { session });
      await Seat.updateMany({ _id: { $in: seatIds }, eventId, lockedBy: userId, status: "LOCKED" }, { $set: { splitRoomId: created._id } }, { session });
      return created;
    });
    locked = true;
    return { roomCode: room.roomCode, expiresAt: room.expiresAt.toISOString(), serverNow: new Date().toISOString() };
  } finally { await session.endSession(); await endHold(eventId, seatIds, hold, locked); }
}
app.post("/api/splits", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  res.status(201).json(await createSplitHold(actor.id, lockSeatsRequestSchema.parse(req.body), checkoutOptionsSchema.parse(req.body)));
}));
app.post("/api/splits/:roomCode/invite", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER" || !await User.exists({ _id: actor.id, isGuest: false })) throw new HttpError(403, "A customer account is required to send invitations");
  const roomCode = z.string().regex(/^SPLIT-[A-Z0-9]{4,}$/).parse(req.params.roomCode);
  const { email } = z.object({ email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()) }).strict().parse(req.body);
  const digest = createHash("sha256").update(email).digest("hex");
  const session = await mongoose.startSession();
  try {
    await runInTransaction(session, async () => {
      const room = await SplitRoom.findOne({ roomCode, leaderId: actor.id, status: "PENDING", expiresAt: { $gt: new Date() } }).session(session);
      if (!room) throw new HttpError(404, "Active split room not found");
      const key = `invite:${room._id}:${digest}`;
      if (await NotificationOutbox.exists({ key }).session(session)) return;
      const updated = await SplitRoom.updateOne({ _id: room._id, status: "PENDING", expiresAt: { $gt: new Date() }, $or: [{ inviteCount: { $lt: 10 } }, { inviteCount: { $exists: false } }] }, { $inc: { inviteCount: 1 } }, { session });
      if (!updated.modifiedCount) throw new HttpError(409, "This room has reached its invitation limit");
      const event = await Event.findById(room.eventId).select("title").session(session);
      if (!event) throw new HttpError(404, "Event not found");
      await queueNotification({ key, recipient: email, type: "SPLIT_INVITE", eventTitle: event.title, linkPath: `/split/${roomCode}`, validUntil: room.expiresAt }, session);
    });
  } finally { await session.endSession(); }
  try { await triggerNotificationDelivery(); } catch (error) { console.error("Notification delivery deferred", error); }
  res.json({ queued: true });
}));
app.get("/api/splits/:roomCode", route(async (req, res) => {
  authenticate(req.header("authorization"));
  const room = await SplitRoom.findOne({ roomCode: req.params.roomCode });
  if (!room) throw new HttpError(404, "Split room not found");
  if (room.status === "PENDING" && room.expiresAt <= new Date() && await expireRoom(room._id)) {
    await publish({ event: "split:expired", roomCode: room.roomCode });
    await publish({ event: "seats:updated", eventId: room.eventId.toString(), seatIds: room.seatIds.map(String) });
  }
  const current = await SplitRoom.findById(room._id).lean();
  if (!current) throw new HttpError(404, "Split room not found");
  res.json({ id: current._id.toString(), roomCode: current.roomCode, eventId: current.eventId.toString(), leaderId: current.leaderId.toString(),
    seatLabels: current.seatLabels, totalAmountInr: current.totalAmountInr, subtotalInr: current.subtotalInr ?? null, gstInr: current.gstInr ?? null, comboItems: current.comboItems ?? [], discountInr: current.discountInr ?? 0, promoCode: current.promoCode ?? null, totalShares: current.totalShares,
    slots: current.slots.map((slot) => ({ index: slot.index, amountInr: slot.amountInr, subtotalInr: slot.subtotalInr ?? null, gstInr: slot.gstInr ?? null, comboItems: slot.comboItems ?? [], discountInr: slot.discountInr ?? 0, isLeaderSlot: slot.isLeaderSlot, paidBy: slot.paidBy?.toString() ?? null })),
    participants: current.participants.map((participant) => ({ userId: participant.userId.toString(), userName: participant.userName,
      slotIndexes: participant.slotIndexes, amountPaidInr: participant.amountPaidInr, status: participant.status })),
    status: current.status, expiresAt: current.expiresAt.toISOString(), serverNow: new Date().toISOString() });
}));
app.use("/internal", (req, _res, next) => {
  const expected = process.env.INTERNAL_SERVICE_TOKEN;
  const actual = req.header("x-internal-service-token");
  if (!expected || !actual || Buffer.byteLength(expected) !== Buffer.byteLength(actual) || !timingSafeEqual(Buffer.from(expected), Buffer.from(actual))) {
    next(new HttpError(401, "Invalid internal service token")); return;
  }
  next();
});
app.get("/internal/realtime/authorize", route(async (req, res) => {
  const { kind, id, userId } = req.query;
  if (typeof kind !== "string" || typeof id !== "string" || typeof userId !== "string" || !Types.ObjectId.isValid(userId)) throw new HttpError(400, "Invalid room request");
  if (!(await User.exists({ _id: userId, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }))) throw new HttpError(403, "User unavailable");
  const exists = kind === "event" && Types.ObjectId.isValid(id) ? await Event.exists({ _id: id }) : kind === "organizer" && Types.ObjectId.isValid(id) ? await Event.exists({ _id: id, organizerId: userId }) : kind === "split" ? await SplitRoom.exists({ roomCode: id }) : null;
  if (!exists) throw new HttpError(404, "Room not found");
  res.json({ ok: true });
}));
app.post("/internal/ai/search-adjacent-seats", route(async (req, res) => {
  const input = searchAdjacentSeatsRequestSchema.parse(req.body);
  const event = await Event.findOne({ _id: input.eventId, eventDate: { $gt: new Date() } }).lean();
  if (!event) throw new HttpError(404, "Upcoming event not found");
  const now = new Date(), multiplier = (traffic ? await traffic.multiplier(input.eventId) : event.currentMultiplier) * await tierMultiplier(event);
  const seats = await Seat.find({ eventId: event._id, blocked: { $ne: true }, $or: [{ status: "AVAILABLE" }, { status: "LOCKED", lockExpiresAt: { $lte: now } }] }).lean();
  const rows = new Map<string, typeof seats>();
  for (const seat of seats) rows.set(seat.row, [...(rows.get(seat.row) ?? []), seat]);
  for (const row of rows.values()) {
    row.sort((a, b) => a.number - b.number);
    for (let start = 0; start + input.count <= row.length; start++) {
      const group = row.slice(start, start + input.count);
      if (group.some((seat, index) => index > 0 && seat.number !== group[index - 1].number + 1)) continue;
      const subtotal = group.reduce((sum, seat) => sum + Math.floor(seat.basePriceInr * multiplier + 0.5), 0);
      const totalAmountInr = addGstToWholeRupeeSubtotal(subtotal).totalInr;
      if (totalAmountInr <= input.maxTotalInr) { res.json({ seats: group.map((seat) => seatResponse(seat, now)), totalAmountInr }); return; }
    }
  }
  res.json({ seats: [], totalAmountInr: 0 });
}));
app.post("/internal/ai/create-split-hold", route(async (req, res) => {
  const userId = z.string().regex(/^[a-fA-F0-9]{24}$/).parse(req.body?.userId);
  if (!(await User.exists({ _id: userId, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }))) throw new HttpError(401, "User unavailable");
  res.status(201).json(await createSplitHold(new Types.ObjectId(userId), lockSeatsRequestSchema.parse(req.body)));
}));
app.get("/internal/ai/demand-status", route(async (req, res) => {
  const eventId = z.string().regex(/^[a-fA-F0-9]{24}$/).parse(req.query.eventId);
  const event = await Event.findById(eventId).lean();
  if (!event) throw new HttpError(404, "Event not found");
  const multiplier = traffic ? await traffic.multiplier(eventId) : event.currentMultiplier;
  res.json({ eventId, multiplier, serverNow: new Date().toISOString() });
}));
app.get("/internal/bookings/:id/receipt", route(async (req, res) => {
  const bookingId = req.params.id, userId = req.query.userId;
  if (typeof bookingId !== "string" || !Types.ObjectId.isValid(bookingId) || typeof userId !== "string" || !Types.ObjectId.isValid(userId)) throw new HttpError(400, "Invalid receipt request");
  const booking = await Booking.findOne({ _id: bookingId, userId }).lean();
  if (!booking) throw new HttpError(404, "Booking not found");
  if (booking.status === "CANCELLED") throw new HttpError(409, "A cancelled ticket cannot be downloaded");
  if (booking.status === "RESALE_LISTED") throw new HttpError(409, "Remove the resale listing before downloading the ticket");
  const event = await Event.findById(booking.eventId).lean();
  if (!event) throw new HttpError(404, "Event not found");
  res.json({ bookingId: booking._id.toString(), eventTitle: event.title, venue: event.venue, city: event.city, eventDate: event.eventDate.toISOString(), seatLabels: booking.seatLabels, comboItems: (booking.comboItems ?? []).map((item) => ({ title: item.title, qty: item.qty })), amountInr: booking.totalAmountInr, ...(booking.subtotalInr != null && booking.gstInr != null ? { subtotalInr: booking.subtotalInr, gstInr: booking.gstInr } : {}), qrToken: booking.qrToken, venueMapUrl: event.venueMapUrl ?? null, destinationUrl: event.destinationUrl ?? null });
}));
app.post("/internal/payments/validate-target", route(async (req, res) => {
  const input = validatePaymentTargetRequestSchema.parse(req.body);
  const user = await User.findById(input.userId).lean();
  if (!user || (user.expiresAt && user.expiresAt <= new Date())) throw new HttpError(401, "User unavailable");
  if (user.role !== "USER") throw new HttpError(403, "Only attendee accounts can book tickets");
  const target = await validateTarget(input.userId, input.target);
  res.json({ ...target, isGuest: user.isGuest });
}));
const orderInput = z.object({ razorpayOrderId: z.string().min(1).max(100), userId: z.string().regex(/^[a-fA-F0-9]{24}$/),
  target: paymentTargetSchema, amountInr: z.number().int().positive().safe(), mode: paymentModeSchema, idempotencyKey: z.string().min(8).max(128) });
app.get("/internal/payments/orders/by-key", route(async (req, res) => {
  const { userId, key } = req.query;
  if (typeof userId !== "string" || !Types.ObjectId.isValid(userId) || typeof key !== "string" || key.length > 128) throw new HttpError(400, "Invalid order lookup");
  const order = await PaymentOrder.findOne({ idempotencyKey: `${userId}:${key}`, userId }).lean();
  if (!order) throw new HttpError(404, "Order not found");
  res.json(order);
}));
app.get("/internal/payments/orders/:orderId", route(async (req, res) => {
  const order = await PaymentOrder.findOne({ razorpayOrderId: req.params.orderId }).lean();
  if (!order) throw new HttpError(404, "Order not found");
  res.json(order);
}));
app.post("/internal/payments/orders", route(async (req, res) => {
  const input = orderInput.parse(req.body);
  const user = await User.findById(input.userId).lean();
  if (!user || (user.expiresAt && user.expiresAt <= new Date())) throw new HttpError(401, "User unavailable");
  if (user.isGuest && input.mode !== "test") throw new HttpError(403, "Guest payments must use test mode");
  const existing = await PaymentOrder.findOne({ idempotencyKey: `${input.userId}:${input.idempotencyKey}` }).lean();
  if (existing) {
    if (existing.targetId.toString() !== input.target.targetId || existing.purpose !== input.target.purpose ||
        existing.amountInr !== input.amountInr || existing.mode !== input.mode || JSON.stringify(existing.slotIndexes) !== JSON.stringify(input.target.purpose === "SPLIT_SHARE" ? input.target.slotIndexes : [])) throw new HttpError(409, "Idempotency key already used for another order");
    res.json(existing); return;
  }
  const validated = await validateTarget(input.userId, input.target);
  if (validated.amountInr !== input.amountInr) throw new HttpError(409, "Order amount changed");
  const order = await PaymentOrder.create({ razorpayOrderId: input.razorpayOrderId, userId: input.userId, purpose: input.target.purpose,
    targetId: input.target.targetId, slotIndexes: input.target.purpose === "SPLIT_SHARE" ? input.target.slotIndexes : [],
    amountInr: input.amountInr, mode: input.mode, idempotencyKey: `${input.userId}:${input.idempotencyKey}` });
  res.status(201).json(order);
}));
app.post("/internal/payments/settle", route(async (req, res) => {
  const input = settlePaymentRequestSchema.parse(req.body);
  const order = await PaymentOrder.findOne({ razorpayOrderId: input.razorpayOrderId }).lean();
  const expectedSlots = input.target.purpose === "SPLIT_SHARE" ? input.target.slotIndexes : [];
  if (!order || order.userId.toString() !== input.userId || order.purpose !== input.target.purpose ||
      order.targetId.toString() !== input.target.targetId || order.amountInr !== input.amountInr || order.mode !== input.mode ||
      JSON.stringify(order.slotIndexes) !== JSON.stringify(expectedSlots)) throw new HttpError(409, "Payment does not match a recorded order");
  const result = input.target.purpose === "SPLIT_SHARE" ? await settleSplitPayment({ ...input, target: input.target }) : input.target.purpose === "RESALE_PURCHASE" ? await settleResalePayment({ ...input, targetId: input.target.targetId }) :
    await settleSoloPayment({ ...input, targetId: input.target.targetId });
  try {
    const telemetryTarget = input.target.purpose === "SPLIT_SHARE" ? await SplitRoom.findById(input.target.targetId).select("eventId").lean() : input.target.purpose === "RESALE_PURCHASE" ? await ResaleListing.findById(input.target.targetId).select("eventId").lean() : await SoloHold.findById(input.target.targetId).select("eventId").lean();
    if (telemetryTarget) recordSettlement(String(telemetryTarget.eventId), input.source ?? "UNKNOWN", result.duplicate, result.status);
  } catch { /* Telemetry must not alter settlement outcomes. */ }
  if (!result.duplicate && input.target.purpose === "SPLIT_SHARE") {
    const room = await SplitRoom.findById(input.target.targetId).lean();
    if (room) { await publish({ event: room.status === "COMPLETED" ? "split:completed" : room.status === "EXPIRED" ? "split:expired" : "split:updated", roomCode: room.roomCode });
      if (room.status !== "PENDING") await publish({ event: "seats:updated", eventId: room.eventId.toString(), seatIds: room.seatIds.map(String) });
      if (room.status === "COMPLETED") for (const booking of await Booking.find({ splitRoomId: room._id }).select("eventId seatLabels").lean()) await publish({ event: "organizer:booking", eventId: booking.eventId.toString(), bookingId: booking._id.toString(), action: "BOOKED", seatLabels: booking.seatLabels }); }
  }
  if (!result.duplicate && input.target.purpose === "SOLO_BOOKING") {
    const hold = await SoloHold.findById(input.target.targetId).lean();
    if (hold) await publish({ event: "seats:updated", eventId: hold.eventId.toString(), seatIds: hold.seatIds.map(String) });
    if (hold?.status === "COMPLETED") await WaitlistEntry.updateOne({ holdId: hold._id, status: { $in: ["OFFERED", "EXPIRED"] } }, { $set: { status: "FULFILLED" } });
    const booking = await Booking.findOne({ razorpayPaymentId: input.razorpayPaymentId }).select("eventId seatLabels").lean();
    if (booking) await publish({ event: "organizer:booking", eventId: booking.eventId.toString(), bookingId: booking._id.toString(), action: "BOOKED", seatLabels: booking.seatLabels });
  }
  if (!result.duplicate && input.target.purpose === "RESALE_PURCHASE" && result.status === "CAPTURED") {
    const listing = await ResaleListing.findById(input.target.targetId).lean();
    const booking = listing ? await Booking.findById(listing.bookingId).select("seatIds seatLabels").lean() : null;
    if (listing && booking) {
      await publish({ event: "seats:updated", eventId: String(listing.eventId), seatIds: booking.seatIds.map(String) });
      await publish({ event: "organizer:booking", eventId: String(listing.eventId), bookingId: String(booking._id), action: "BOOKED", seatLabels: booking.seatLabels });
    }
  }
  if (!result.duplicate && result.status === "CAPTURED") try { await triggerNotificationDelivery(); } catch (error) { console.error("Notification delivery deferred", error); }
  res.json(result);
}));
app.post("/internal/sweep", route(async (_req, res) => {
  const now = new Date();
  const expiredOffers = await WaitlistEntry.find({ status: "OFFERED", offerExpiresAt: { $lte: now } }).lean();
  for (const entry of expiredOffers) {
    const hold = entry.holdId ? await SoloHold.findById(entry.holdId).select("status").lean() : null;
    await WaitlistEntry.updateOne({ _id: entry._id, status: "OFFERED" }, { $set: { status: hold?.status === "COMPLETED" ? "FULFILLED" : "EXPIRED" } });
  }
  const rooms = await SplitRoom.find({ status: "PENDING", expiresAt: { $lte: now } }).lean();
  let expiredRooms = 0;
  for (const room of rooms) if (await expireRoom(room._id, now)) {
    expiredRooms++;
    await publish({ event: "split:expired", roomCode: room.roomCode });
    await publish({ event: "seats:updated", eventId: room.eventId.toString(), seatIds: room.seatIds.map(String) });
  }
  const expiredSeats = await Seat.find({ status: "LOCKED", lockExpiresAt: { $lte: now } }).select("_id eventId").lean();
  const releasedByEvent = new Map<string, string[]>();
  for (const seat of expiredSeats) {
    const released = await Seat.updateOne({ _id: seat._id, status: "LOCKED", lockExpiresAt: { $lte: now } },
      { $set: { status: "AVAILABLE", lockedBy: null, lockedPriceInr: null, lockExpiresAt: null, splitRoomId: null } });
    if (released.modifiedCount) {
      const eventId = seat.eventId.toString();
      releasedByEvent.set(eventId, [...(releasedByEvent.get(eventId) ?? []), seat._id.toString()]);
    }
  }
  for (const [eventId, seatIds] of releasedByEvent) await publish({ event: "seats:updated", eventId, seatIds });
  const waitingEvents = await WaitlistEntry.distinct("eventId", { status: "WAITING" });
  for (const eventId of waitingEvents) {
    for (let count = 0; count < 20; count++) {
      try { const offer = await offerNextWaitlist(eventId, now); if (!offer) break; await publish({ event: "seats:updated", eventId: eventId.toString(), seatIds: offer.seatIds }); }
      catch (error) { console.error("Waitlist offer deferred", error); break; }
    }
  }
  const refundsPending = await PaymentRecord.countDocuments({ status: "REFUND_PENDING" });
  res.json({ releasedSeats: [...releasedByEvent.values()].reduce((total, seats) => total + seats.length, 0), expiredRooms, refundsPending, serverNow: now.toISOString() });
}));
app.get("/internal/refunds/pending", route(async (_req, res) => {
  const records = await PaymentRecord.find({ status: "REFUND_PENDING", nextRefundAt: { $lte: new Date() } }).limit(100).lean();
  res.json({ refunds: records.map((record) => ({ paymentId: record.razorpayPaymentId, amountInr: record.amountInr, refundAmountPaise: record.refundAmountPaise ?? record.amountInr * 100, mode: record.mode, refundAttempts: record.refundAttempts })) });
}));
app.post("/internal/notifications/claim", route(async (_req, res) => {
  const now = new Date(), cutoff = new Date(now.getTime() - 23 * 60 * 60_000), leaseToken = randomUUID();
  // Do not send time-limited offers with less than 30 seconds left to act.
  await NotificationOutbox.updateMany({ $or: [{ status: "PENDING" }, { status: "LEASED", leaseExpiresAt: { $lte: now } }], validUntil: { $lte: new Date(now.getTime() + 30_000) } }, { $set: { status: "EXPIRED", leaseToken: null, leaseExpiresAt: null } });
  await NotificationOutbox.updateMany({ status: { $in: ["PENDING", "LEASED"] }, firstAttemptAt: { $lte: cutoff } }, { $set: { status: "REVIEW", leaseToken: null, leaseExpiresAt: null } });
  const item = await NotificationOutbox.findOneAndUpdate({ $or: [{ status: "PENDING", nextAttemptAt: { $lte: now } }, { status: "LEASED", leaseExpiresAt: { $lte: now } }] }, [{ $set: { status: "LEASED", leaseToken, leaseExpiresAt: new Date(now.getTime() + 45_000), firstAttemptAt: { $ifNull: ["$firstAttemptAt", now] }, attempts: { $add: [{ $ifNull: ["$attempts", 0] }, 1] } } }], { sort: { createdAt: 1 }, new: true });
  if (!item) { res.json({ notification: null }); return; }
  res.json({ notification: { id: item._id.toString(), key: item.key, recipient: item.recipient, type: item.type, eventTitle: item.eventTitle, linkPath: item.linkPath, leaseToken } });
}));
app.post("/internal/notifications/:id/result", route(async (req, res) => {
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid notification ID");
  const input = z.object({ leaseToken: z.string().uuid(), success: z.boolean(), providerId: z.string().max(200).optional() }).strict().parse(req.body);
  if (input.success && !input.providerId) throw new HttpError(400, "Provider ID is required");
  const item = await NotificationOutbox.findOne({ _id: id, status: "LEASED", leaseToken: input.leaseToken }).lean();
  if (!item) throw new HttpError(409, "Notification lease expired or was already handled");
  const update = input.success ? { status: "SENT", providerId: input.providerId, leaseToken: null, leaseExpiresAt: null } : { status: "PENDING", nextAttemptAt: new Date(Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(item.attempts - 1, 6))), leaseToken: null, leaseExpiresAt: null };
  const saved = await NotificationOutbox.updateOne({ _id: id, status: "LEASED", leaseToken: input.leaseToken }, { $set: update });
  if (!saved.modifiedCount) throw new HttpError(409, "Notification lease changed");
  res.json({ ok: true });
}));
app.post("/internal/refunds/:paymentId/result", route(async (req, res) => {
  const result = refundResultRequestSchema.parse(req.body);
  const paymentId = req.params.paymentId;
  if (typeof paymentId !== "string") throw new HttpError(400, "Invalid payment ID");
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const record = await PaymentRecord.findOne({ razorpayPaymentId: paymentId }).session(session);
      if (!record) throw new HttpError(404, "Payment not found");
      if (record.status === "REFUNDED") return;
      if (record.status !== "REFUND_PENDING") throw new HttpError(409, "Payment is not awaiting refund");
      record.refundAttempts += 1;
      if (result.success) { record.status = "REFUNDED"; record.refundId = result.refundId; }
      else record.nextRefundAt = new Date(Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(record.refundAttempts - 1, 6)));
      await record.save({ session });
      if (result.success) {
        await SplitRoom.updateOne({ _id: record.targetId }, { $set: { "participants.$[participant].status": "REFUNDED" } }, { session, arrayFilters: [{ "participant.razorpayPaymentId": paymentId }] });
        const account = await User.findById(record.userId).select("email isGuest").session(session);
        const booking = await Booking.findOne({ razorpayPaymentId: paymentId }).select("eventId").session(session);
        const target = booking ? null : record.purpose === "SPLIT_SHARE" ? await SplitRoom.findById(record.targetId).select("eventId").session(session) : record.purpose === "RESALE_PURCHASE" ? await ResaleListing.findById(record.targetId).select("eventId").session(session) : await SoloHold.findById(record.targetId).select("eventId").session(session);
        const event = booking || target ? await Event.findById(booking?.eventId ?? target?.eventId).select("title").session(session) : null;
        if (account && !account.isGuest && event) await queueNotification({ key: `refund:${paymentId}`, recipient: account.email, type: "REFUND_PROCESSED", eventTitle: event.title }, session);
      }
    });
    res.json({ ok: true });
  } finally { await session.endSession(); }
}));
app.get("/api/bookings/me", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const bookings = await Booking.find({ userId: actor.id }).sort({ createdAt: -1 }).lean();
  const eventDetails = await Event.find({ _id: { $in: bookings.map((booking) => booking.eventId) } }).select("title venue city eventDate").lean();
  const eventsById = new Map(eventDetails.map((event) => [event._id.toString(), event]));
  const refunds = await PaymentRecord.find({ status: { $in: ["REFUND_PENDING", "REFUNDED"] }, $or: [{ refundUserId: actor.id }, { refundUserId: null, userId: actor.id }] }).lean();
  res.json({ bookings: bookings.map((booking) => { const event = eventsById.get(booking.eventId.toString()); return { id: booking._id.toString(), eventId: booking.eventId.toString(), seatLabels: booking.seatLabels,
    totalAmountInr: booking.totalAmountInr, subtotalInr: booking.subtotalInr ?? null, gstInr: booking.gstInr ?? null, comboItems: (booking.comboItems ?? []).map((item) => ({ title: item.title, qty: item.qty })), discountInr: booking.discountInr ?? 0, qrToken: booking.qrToken, checkedIn: booking.checkedIn, createdAt: booking.createdAt.toISOString(), status: booking.status ?? "CONFIRMED", refundAmountPaise: booking.refundAmountPaise ?? null,
    event: event ? { title: event.title, venue: event.venue, city: event.city, eventDate: event.eventDate.toISOString() } : null }; }),
    refunds: refunds.map((payment) => ({ paymentId: payment.razorpayPaymentId, amountInr: payment.amountInr, refundAmountPaise: payment.refundAmountPaise ?? payment.amountInr * 100, status: payment.status })), serverNow: new Date().toISOString() });
}));
app.post("/api/bookings/:id/resale", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER" || !await User.exists({ _id: actor.id, isGuest: false })) throw new HttpError(403, "A customer account is required");
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid booking ID");
  const { priceInr } = z.object({ priceInr: z.number().int().positive().safe() }).strict().parse(req.body);
  if (!Number.isSafeInteger(priceInr * 100)) throw new HttpError(400, "Resale price is too large");
  const session = await mongoose.startSession();
  let listingId = "";
  try {
    await runInTransaction(session, async () => {
      const booking = await Booking.findOne({ _id: id, userId: actor.id, status: { $in: ["CONFIRMED", null] }, checkedIn: { $ne: true } }).session(session);
      if (!booking) throw new HttpError(404, "Eligible booking not found");
      if (!await Event.exists({ _id: booking.eventId, eventDate: { $gt: new Date() } }).session(session)) throw new HttpError(409, "Resale is unavailable after the event starts");
      if (!booking.razorpayPaymentId || !await PaymentRecord.exists({ razorpayPaymentId: booking.razorpayPaymentId, status: "CAPTURED" }).session(session)) throw new HttpError(409, "Payment needs review before resale");
      if (priceInr > (booking.subtotalInr ?? booking.totalAmountInr)) throw new HttpError(400, "Resale price cannot exceed the ticket's original face value");
      const { taxInr: gstInr, totalInr: totalAmountInr } = addGstToWholeRupeeSubtotal(priceInr);
      if (!Number.isSafeInteger(totalAmountInr * 100)) throw new HttpError(400, "Resale price is too large");
      booking.status = "RESALE_LISTED"; await booking.save({ session });
      const [listing] = await ResaleListing.create([{ bookingId: booking._id, eventId: booking.eventId, sellerId: actor.id, priceInr, gstInr, totalAmountInr }], { session });
      listingId = String(listing._id);
    });
  } finally { await session.endSession(); }
  res.status(201).json({ listingId, status: "ACTIVE" });
}));
app.delete("/api/bookings/:id/resale", route(async (req, res) => {
  const actor = authenticate(req.header("authorization")), id = req.params.id;
  if (actor.role !== "USER") throw new HttpError(403, "A customer account is required");
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid booking ID");
  const session = await mongoose.startSession();
  try {
    await runInTransaction(session, async () => {
      const booking = await Booking.findOne({ _id: id, userId: actor.id, status: "RESALE_LISTED" }).session(session);
      if (!booking) throw new HttpError(404, "Active listing not found");
      const listing = await ResaleListing.findOneAndUpdate({ bookingId: booking._id, sellerId: actor.id, status: "ACTIVE" }, { $set: { status: "CANCELLED" } }, { session, new: true });
      if (!listing) throw new HttpError(409, "Listing is no longer available");
      booking.status = "CONFIRMED"; await booking.save({ session });
    });
  } finally { await session.endSession(); }
  res.json({ bookingId: id, status: "CONFIRMED" });
}));
app.get("/api/events/:id/resale", route(async (req, res) => {
  const actor = authenticate(req.header("authorization")), id = req.params.id;
  if (actor.role !== "USER") throw new HttpError(403, "A customer account is required");
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  if (!await Event.exists({ _id: id, eventDate: { $gt: new Date() } })) throw new HttpError(404, "Upcoming event not found");
  const listings = await ResaleListing.find({ eventId: id, status: "ACTIVE" }).sort({ createdAt: 1 }).limit(100).lean();
  const bookings = await Booking.find({ _id: { $in: listings.map((listing) => listing.bookingId) }, status: "RESALE_LISTED", checkedIn: { $ne: true } }).select("seatLabels comboItems").lean();
  const byId = new Map(bookings.map((booking) => [String(booking._id), booking]));
  res.json({ listings: listings.flatMap((listing) => { const booking = byId.get(String(listing.bookingId)); return booking ? [{ id: String(listing._id), seatLabels: booking.seatLabels, comboItems: (booking.comboItems ?? []).map((item) => ({ title: item.title, qty: item.qty })), priceInr: listing.priceInr, gstInr: listing.gstInr, totalAmountInr: listing.totalAmountInr, isOwn: listing.sellerId.equals(actor.id) }] : []; }) });
}));
app.post("/api/bookings/:id/transfer", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER" || !await User.exists({ _id: actor.id, isGuest: false })) throw new HttpError(403, "A customer account is required");
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid booking ID");
  const { email } = z.object({ email: z.string().trim().email().max(254) }).strict().parse(req.body);
  const secret = process.env.QR_TOKEN_SECRET;
  if (!secret) throw new Error("QR_TOKEN_SECRET is required");
  const session = await mongoose.startSession();
  try {
    await runInTransaction(session, async () => {
      const booking = await Booking.findOne({ _id: id, userId: actor.id, status: { $in: ["CONFIRMED", null] }, checkedIn: { $ne: true } }).session(session);
      if (!booking) throw new HttpError(404, "Transferable booking not found");
      const event = await Event.findOne({ _id: booking.eventId, eventDate: { $gt: new Date() } }).session(session);
      if (!event) throw new HttpError(409, "Tickets cannot be transferred after the event starts");
      const recipient = await User.findOne({ email: email.toLowerCase(), role: "USER", isGuest: false }).session(session);
      if (!recipient) throw new HttpError(404, "Recipient needs a TicketPlus customer account");
      if (recipient._id.equals(actor.id)) throw new HttpError(400, "Choose another customer account");
      if (!booking.razorpayPaymentId || !await PaymentRecord.exists({ razorpayPaymentId: booking.razorpayPaymentId, status: "CAPTURED" }).session(session)) throw new HttpError(409, "Payment needs review before transfer");
      booking.transferredFrom = actor.id;
      booking.userId = recipient._id;
      booking.qrToken = jwt.sign({ bookingId: String(booking._id), eventId: String(event._id), seatLabels: booking.seatLabels, exp: Math.floor(event.eventDate.getTime() / 1000) + 86400 }, secret, { algorithm: "HS256", jwtid: randomUUID() });
      await booking.save({ session });
      const [transfer] = await TicketTransfer.create([{ bookingId: booking._id, fromUserId: actor.id, toUserId: recipient._id }], { session });
      await queueNotification({ key: `gift:${transfer._id}`, recipient: recipient.email, type: "GIFT_RECEIVED", eventTitle: event.title }, session);
    });
  } finally { await session.endSession(); }
  try { await triggerNotificationDelivery(); } catch (error) { console.error("Notification delivery deferred", error); }
  res.json({ bookingId: id, transferred: true });
}));
app.get("/api/wallet", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER") throw new HttpError(403, "A customer account is required");
  const account = await User.findOne({ _id: actor.id, isGuest: false }).select("walletBalancePaise").lean();
  if (!account) throw new HttpError(403, "A customer account is required");
  const entries = await WalletEntry.find({ userId: actor.id }).sort({ createdAt: -1 }).limit(50).lean();
  res.json({ balancePaise: account.walletBalancePaise ?? 0, entries: entries.map((entry) => ({ id: String(entry._id), deltaPaise: entry.deltaPaise, balancePaise: entry.balancePaise, reason: entry.reason, createdAt: entry.createdAt.toISOString() })) });
}));
app.post("/api/wallet/pay/solo/:id", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER" || !await User.exists({ _id: actor.id, isGuest: false })) throw new HttpError(403, "A customer account is required");
  const targetId = req.params.id;
  if (typeof targetId !== "string" || !Types.ObjectId.isValid(targetId)) throw new HttpError(400, "Invalid hold ID");
  const hold = await SoloHold.findOne({ _id: targetId, userId: actor.id }).lean();
  if (!hold) throw new HttpError(404, "Hold not found");
  const paymentId = `wallet:solo:${targetId}`;
  const result = await settleSoloPayment({ razorpayOrderId: paymentId, razorpayPaymentId: paymentId, userId: String(actor.id), targetId, amountInr: hold.totalAmountInr, mode: "wallet" });
  if (!result.duplicate) {
    await publish({ event: "seats:updated", eventId: String(hold.eventId), seatIds: hold.seatIds.map(String) });
    await WaitlistEntry.updateOne({ holdId: hold._id, status: { $in: ["OFFERED", "EXPIRED"] } }, { $set: { status: "FULFILLED" } });
    const booking = await Booking.findOne({ razorpayPaymentId: paymentId }).select("eventId seatLabels").lean();
    if (booking) await publish({ event: "organizer:booking", eventId: String(booking.eventId), bookingId: String(booking._id), action: "BOOKED", seatLabels: booking.seatLabels });
    try { await triggerNotificationDelivery(); } catch (error) { console.error("Notification delivery deferred", error); }
  }
  res.json(result);
}));
app.post("/api/wallet/pay/split/:id", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER" || !await User.exists({ _id: actor.id, isGuest: false })) throw new HttpError(403, "A customer account is required");
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid split room ID");
  const { slotIndexes } = z.object({ slotIndexes: z.array(z.number().int().nonnegative()).min(1).max(2000) }).strict().parse(req.body);
  if (new Set(slotIndexes).size !== slotIndexes.length) throw new HttpError(400, "Duplicate split share");
  slotIndexes.sort((a, b) => a - b);
  const targetId = new Types.ObjectId(id).toString();
  const room = await SplitRoom.findById(targetId).lean();
  if (!room) throw new HttpError(404, "Split room not found");
  const selected = slotIndexes.map((index) => room.slots.find((slot) => slot.index === index));
  if (selected.some((slot) => !slot)) throw new HttpError(400, "Invalid split share");
  const amountInr = selected.reduce((sum, slot) => sum + (slot?.amountInr ?? 0), 0);
  const digest = createHash("sha256").update(`${targetId}:${actor.id}:${slotIndexes.join(",")}`).digest("hex");
  const paymentId = `wallet:split:${digest}`;
  const result = await settleSplitPayment({ razorpayOrderId: paymentId, razorpayPaymentId: paymentId, userId: String(actor.id), amountInr, mode: "wallet", target: { purpose: "SPLIT_SHARE", targetId, slotIndexes } });
  if (!result.duplicate) {
    const updated = await SplitRoom.findById(targetId).lean();
    if (updated) {
      await publish({ event: updated.status === "COMPLETED" ? "split:completed" : "split:updated", roomCode: updated.roomCode });
      if (updated.status === "COMPLETED") {
        await publish({ event: "seats:updated", eventId: String(updated.eventId), seatIds: updated.seatIds.map(String) });
        for (const booking of await Booking.find({ splitRoomId: updated._id }).select("eventId seatLabels").lean()) await publish({ event: "organizer:booking", eventId: String(booking.eventId), bookingId: String(booking._id), action: "BOOKED", seatLabels: booking.seatLabels });
      }
    }
    try { await triggerNotificationDelivery(); } catch (error) { console.error("Notification delivery deferred", error); }
  }
  res.json(result);
}));
app.post("/api/wallet/pay/resale/:id", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "USER" || !await User.exists({ _id: actor.id, isGuest: false })) throw new HttpError(403, "A customer account is required");
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid resale listing ID");
  const targetId = new Types.ObjectId(id).toString();
  const listing = await ResaleListing.findById(targetId).lean();
  if (!listing) throw new HttpError(404, "Resale listing not found");
  const paymentId = `wallet:resale:${targetId}:${actor.id}`;
  const result = await settleResalePayment({ userId: String(actor.id), targetId, amountInr: listing.totalAmountInr, razorpayOrderId: paymentId, razorpayPaymentId: paymentId, mode: "wallet" });
  if (!result.duplicate && result.status === "CAPTURED") {
    const booking = await Booking.findById(listing.bookingId).select("seatIds seatLabels").lean();
    if (booking) {
      await publish({ event: "seats:updated", eventId: String(listing.eventId), seatIds: booking.seatIds.map(String) });
      await publish({ event: "organizer:booking", eventId: String(listing.eventId), bookingId: String(booking._id), action: "BOOKED", seatLabels: booking.seatLabels });
    }
    try { await triggerNotificationDelivery(); } catch (error) { console.error("Notification delivery deferred", error); }
  }
  res.json(result);
}));
async function cancelBooking(req: express.Request, res: express.Response, organizerInitiated: boolean) {
  const actor = authenticate(req.header("authorization"));
  if (organizerInitiated && actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  const request = z.object({ refundDestination: z.enum(["SOURCE", "WALLET"]).default("SOURCE") }).strict().parse(req.body ?? {});
  const bookingId = req.params.id;
  if (typeof bookingId !== "string" || !Types.ObjectId.isValid(bookingId)) throw new HttpError(400, "Invalid booking ID");
  const session = await mongoose.startSession();
  let result: { bookingId: string; status: string; refundAmountPaise: number; refundDestination: "SOURCE" | "WALLET"; alreadyCancelled: boolean; eventId: string; seatIds: string[] } | undefined;
  try {
    await runInTransaction(session, async () => {
      const booking = await Booking.findOne({ _id: bookingId, ...(organizerInitiated ? {} : { userId: actor.id }) }).session(session);
      if (!booking) throw new HttpError(404, "Booking not found");
      const event = await Event.findById(booking.eventId).session(session);
      if (!event || (organizerInitiated && !event.organizerId.equals(actor.id))) throw new HttpError(404, "Booking not found");
      if (booking.status === "CANCELLED") { result = { bookingId, status: "CANCELLED", refundAmountPaise: booking.refundAmountPaise ?? 0, refundDestination: booking.refundDestination ?? "SOURCE", alreadyCancelled: true, eventId: booking.eventId.toString(), seatIds: [] }; return; }
      if (booking.status === "RESALE_LISTED") {
        if (!organizerInitiated) throw new HttpError(409, "Remove the resale listing before cancelling");
        const listing = await ResaleListing.updateOne({ bookingId: booking._id, sellerId: booking.userId, status: "ACTIVE" }, { $set: { status: "CANCELLED" } }, { session });
        if (listing.modifiedCount !== 1) throw new HttpError(409, "Resale listing changed; try again");
      }
      if (booking.checkedIn) throw new HttpError(409, "A checked-in ticket cannot be cancelled");
      const refundAmountPaise = cancellationRefundPaise(booking.totalAmountInr, event.eventDate);
      if (!booking.razorpayPaymentId) throw new HttpError(409, "Payment is not available for cancellation; contact support");
      const payment = await PaymentRecord.findOne({ razorpayPaymentId: booking.razorpayPaymentId, ...(booking.transferredFrom ? {} : { userId: booking.userId }), status: "CAPTURED" }).session(session);
      if (!payment) throw new HttpError(409, "Payment is not available for cancellation; contact support");
      const refundDestination = booking.transferredFrom || payment.method === "WALLET" ? "WALLET" : request.refundDestination;
      if (refundDestination === "WALLET" && !await User.exists({ _id: booking.userId, isGuest: false }).session(session)) throw new HttpError(409, "A customer account is required for wallet refunds");
      const seats = await Seat.updateMany({ _id: { $in: booking.seatIds }, eventId: event._id, status: "BOOKED" }, { $set: { status: "AVAILABLE", lockedBy: null, lockedPriceInr: null, lockExpiresAt: null, splitRoomId: null } }, { session });
      if (seats.modifiedCount !== booking.seatIds.length) throw new HttpError(409, "Seat state changed; contact support");
      const inventory = await Event.updateOne({ _id: event._id, $expr: { $lte: [{ $add: ["$availableSeats", booking.seatIds.length] }, "$totalSeats"] } }, { $inc: { availableSeats: booking.seatIds.length } }, { session });
      if (inventory.modifiedCount !== 1) throw new HttpError(409, "Event inventory needs review; contact support");
      booking.status = "CANCELLED"; booking.cancelledAt = new Date(); booking.refundAmountPaise = refundAmountPaise; booking.refundDestination = refundDestination; await booking.save({ session });
      const cancelAccount = await User.findById(booking.userId).select("email isGuest").session(session);
      if (cancelAccount && !cancelAccount.isGuest) await queueNotification({ key: `cancel:${bookingId}`, recipient: cancelAccount.email, type: "BOOKING_CANCELLED", eventTitle: event.title }, session);
      payment.refundAmountPaise = refundAmountPaise; payment.refundUserId = booking.userId;
      if (refundDestination === "WALLET") {
        await applyWalletEntry({ userId: booking.userId, deltaPaise: refundAmountPaise, idempotencyKey: `refund:${bookingId}`, reason: "REFUND", reference: bookingId }, session);
        payment.status = "REFUNDED"; payment.refundId = `wallet:${bookingId}`;
        const account = await User.findById(booking.userId).select("email isGuest").session(session);
        if (account && !account.isGuest) await queueNotification({ key: `refund:${payment.razorpayPaymentId}`, recipient: account.email, type: "REFUND_PROCESSED", eventTitle: event.title }, session);
      } else { payment.status = "REFUND_PENDING"; payment.nextRefundAt = new Date(); }
      await payment.save({ session });
      result = { bookingId, status: "CANCELLED", refundAmountPaise, refundDestination, alreadyCancelled: false, eventId: event._id.toString(), seatIds: booking.seatIds.map(String) };
    });
  } finally { await session.endSession(); }
  if (!result) throw new Error("Cancellation did not complete");
  if (!result.alreadyCancelled) {
    await publish({ event: "seats:updated", eventId: result.eventId, seatIds: result.seatIds });
    const booking = await Booking.findById(bookingId).select("seatLabels").lean();
    if (booking) await publish({ event: "organizer:booking", eventId: result.eventId, bookingId, action: "CANCELLED", seatLabels: booking.seatLabels });
    try { const offer = await offerNextWaitlist(new Types.ObjectId(result.eventId)); if (offer) await publish({ event: "seats:updated", eventId: result.eventId, seatIds: offer.seatIds }); await triggerNotificationDelivery(); }
    catch (error) { console.error("Waitlist offer deferred", error); }
  }
  res.json({ bookingId: result.bookingId, status: result.status, refundAmountPaise: result.refundAmountPaise, refundDestination: result.refundDestination, alreadyCancelled: result.alreadyCancelled });
}
app.post("/api/bookings/:id/cancel", route((req, res) => cancelBooking(req, res, false)));
app.post("/api/organizer/bookings/:id/cancel", route((req, res) => cancelBooking(req, res, true)));
app.post("/api/bookings/:id/checkin", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const bookingId = req.params.id;
  if (typeof bookingId !== "string" || !Types.ObjectId.isValid(bookingId) || typeof req.body?.qrToken !== "string") throw new HttpError(400, "Invalid booking ID or QR token");
  const secret = process.env.QR_TOKEN_SECRET;
  if (!secret) throw new Error("QR_TOKEN_SECRET is required");
  let payload: jwt.JwtPayload;
  try {
    const decoded = jwt.verify(req.body.qrToken, secret, { algorithms: ["HS256"] });
    if (typeof decoded === "string") throw new Error("Invalid QR payload");
    payload = decoded;
  } catch { throw new HttpError(401, "Invalid or expired QR token"); }
  if (payload.bookingId !== bookingId || typeof payload.eventId !== "string" || !Types.ObjectId.isValid(payload.eventId)) throw new HttpError(400, "QR token does not match booking");
  const event = await Event.findOne({ _id: payload.eventId, organizerId: actor.id });
  if (!event) throw new HttpError(403, "Only the event organizer can check in tickets");
  const now = new Date();
  const booking = await Booking.findOneAndUpdate({ _id: bookingId, eventId: event._id, qrToken: req.body.qrToken, checkedIn: false, status: { $in: ["CONFIRMED", null] } }, { $set: { checkedIn: true, checkedInAt: now } }, { new: true });
  if (!booking) {
    const existing = await Booking.findOne({ _id: bookingId, eventId: event._id }).select("status qrToken checkedIn").lean();
    throw new HttpError(existing ? 409 : 404, existing?.status === "CANCELLED" ? "Ticket was cancelled" : existing?.status === "RESALE_LISTED" ? "Remove the resale listing before check-in" : existing && existing.qrToken !== req.body.qrToken ? "Ticket QR is no longer valid" : existing ? "Ticket already used" : "Booking not found");
  }
  res.json({ bookingId: booking._id, checkedInAt: now.toISOString() });
}));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (error instanceof ZodError) { res.status(400).json({ code: "VALIDATION_ERROR", message: "Invalid request", issues: error.issues }); return; }
  if (error instanceof HttpError) {
    const code = ({ 400: "VALIDATION_ERROR", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CONFLICT" } as Record<number, string>)[error.status] ?? "INTERNAL_ERROR";
    res.status(error.status).json({ code, message: error.message }); return;
  }
  if ((error as { code?: number })?.code === 11000) { res.status(409).json({ code: "CONFLICT", message: "A record already exists" }); return; }
  console.error(error);
  res.status(500).json({ code: "INTERNAL_ERROR", message: "Internal server error" });
});
