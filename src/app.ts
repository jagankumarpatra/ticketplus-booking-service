import cors from "cors";
import express from "express";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { z, ZodError } from "zod";
import { createEventRequestSchema, createSplitSlots, lockSeatsRequestSchema, loginRequestSchema, paymentModeSchema, paymentTargetSchema, refundResultRequestSchema, registerRequestSchema, rowLabel, searchAdjacentSeatsRequestSchema, settlePaymentRequestSchema, validatePaymentTargetRequestSchema } from "@ticketplus/contracts";
import { authenticate, hashPassword, signUser, verifyPassword } from "./auth.js";
import { HttpError } from "./errors.js";
import { Booking, Event, PaymentOrder, PaymentRecord, Seat, SoloHold, SplitRoom, User } from "./models.js";
import { lockSeats, runInTransaction } from "./seat-lock.service.js";
import { expireRoom, settleSplitPayment, validateSplitTarget } from "./split-pay.service.js";
import { settleSoloPayment, validateSoloTarget } from "./solo-pay.service.js";
import type { TrafficService } from "./traffic.js";
import { cancellationRefundPaise } from "./cancellation.js";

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
const userResponse = (user: { _id: Types.ObjectId; name: string; role: string; isGuest: boolean }) => {
  const identity = { id: user._id.toString(), name: user.name, role: user.role, isGuest: user.isGuest };
  return { token: signUser(identity), user: identity };
};
const seatResponse = (seat: { _id: Types.ObjectId; eventId: Types.ObjectId; row: string; number: number; basePriceInr: number; status: string; lockedPriceInr?: number | null; lockedBy?: Types.ObjectId | null; lockExpiresAt?: Date | null }, now = new Date()) => {
  const expired = seat.status === "LOCKED" && seat.lockExpiresAt != null && seat.lockExpiresAt <= now;
  return { id: seat._id.toString(), eventId: seat.eventId.toString(), row: seat.row, number: seat.number,
    basePriceInr: seat.basePriceInr, status: expired ? "AVAILABLE" : seat.status,
    lockedPriceInr: expired ? null : seat.lockedPriceInr ?? null,
    lockedBy: expired ? null : seat.lockedBy?.toString() ?? null,
    lockExpiresAt: expired ? null : seat.lockExpiresAt?.toISOString() ?? null };
};
const eventResponse = (event: { _id: Types.ObjectId; organizerId: Types.ObjectId; title: string; description: string; venue: string; city: string; eventDate: Date; rowsCount: number; seatsPerRow: number; basePriceInr: number; currentMultiplier: number; totalSeats: number; availableSeats: number }) => ({
  id: event._id.toString(), organizerId: event.organizerId.toString(), title: event.title, description: event.description,
  venue: event.venue, city: event.city, eventDate: event.eventDate.toISOString(), rowsCount: event.rowsCount,
  seatsPerRow: event.seatsPerRow, basePriceInr: event.basePriceInr, currentMultiplier: event.currentMultiplier,
  totalSeats: event.totalSeats, availableSeats: event.availableSeats, status: event.eventDate > new Date() ? "UPCOMING" : "LIVE",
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
app.post("/api/auth/guest", route(async (_req, res) => {
  const user = await User.create({ name: "Guest", email: `${randomUUID()}@guest.invalid`, passwordHash: await hashPassword(randomUUID()),
    role: "USER", isGuest: true, expiresAt: new Date(Date.now() + 86_400_000) });
  res.status(201).json(userResponse(user));
}));
app.post("/api/events", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  if (actor.role !== "ORGANIZER") throw new HttpError(403, "Organizer access required");
  const input = createEventRequestSchema.parse(req.body);
  const eventDate = new Date(input.eventDate);
  if (eventDate.getTime() <= Date.now()) throw new HttpError(400, "Event date must be in the future");
  const session = await mongoose.startSession();
  try {
    const event = await runInTransaction(session, async () => {
      const totalSeats = input.rowsCount * input.seatsPerRow;
      const [created] = await Event.create([{ ...input, eventDate, organizerId: actor.id, totalSeats, availableSeats: totalSeats }], { session });
      const seats = Array.from({ length: totalSeats }, (_, index) => ({ eventId: created._id,
        row: rowLabel(Math.floor(index / input.seatsPerRow)), number: index % input.seatsPerRow + 1, basePriceInr: input.basePriceInr }));
      await Seat.insertMany(seats, { session });
      return created;
    });
    res.status(201).json({ event: eventResponse(event), serverNow: new Date().toISOString() });
  } finally { await session.endSession(); }
}));
app.get("/api/events", route(async (_req, res) => {
  const events = await Event.find({ eventDate: { $gt: new Date() } }).sort({ eventDate: 1 }).lean();
  const current = await Promise.all(events.map(async (event) => ({ ...eventResponse(event),
    currentMultiplier: traffic ? await traffic.multiplier(event._id.toString()) : event.currentMultiplier })));
  res.json({ events: current, serverNow: new Date().toISOString() });
}));
app.get("/api/events/:id/seats", route(async (req, res) => {
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  const event = await Event.findById(id).lean();
  if (!event) throw new HttpError(404, "Event not found");
  const now = new Date();
  const seats = await Seat.find({ eventId: event._id }).lean();
  const multiplier = traffic ? await traffic.multiplier(event._id.toString()) : event.currentMultiplier;
  res.json({ eventId: event._id, multiplier, seats: seats.map((seat) => seatResponse(seat, now)), serverNow: now.toISOString() });
}));
app.post("/api/events/:id/stress-test", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  const event = await Event.findOne({ _id: id, organizerId: actor.id, eventDate: { $gt: new Date() } }).lean();
  if (!event) throw new HttpError(403, "Only the organizer can test an upcoming event");
  const seat = await Seat.findOne({ eventId: event._id, status: "AVAILABLE" }).lean();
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
  const eventId = new Types.ObjectId(input.eventId), seatIds = input.seatIds.map((id) => new Types.ObjectId(id));
  const hold = await beginHold(eventId, seatIds, actor.id);
  const session = await mongoose.startSession();
  let locked = false;
  try {
    const expiresAt = new Date(Date.now() + 300_000);
    const { seats, holdId } = await runInTransaction(session, async () => {
      const event = await Event.findById(eventId).session(session);
      if (!event) throw new HttpError(404, "Event not found");
      if (event.eventDate <= new Date()) throw new HttpError(409, "Event has started");
      await lockSeats({ eventId, seatIds, userId: actor.id, multiplier: hold?.multiplier ?? event.currentMultiplier, expiresAt, session });
      const seats = await Seat.find({ _id: { $in: seatIds } }).session(session).lean();
      const byId = new Map(seats.map((seat) => [seat._id.toString(), seat]));
      const totalAmountInr = seats.reduce((sum, seat) => sum + (seat.lockedPriceInr ?? 0), 0);
      if (!Number.isSafeInteger(totalAmountInr) || totalAmountInr < 1) throw new HttpError(400, "A hold must cost at least one rupee");
      const [created] = await SoloHold.create([{ userId: actor.id, eventId, seatIds,
        seatLabels: seatIds.map((id) => { const seat = byId.get(id.toString())!; return `${seat.row}${seat.number}`; }), totalAmountInr, expiresAt }], { session });
      return { seats, holdId: created._id.toString() };
    });
    locked = true;
    res.json({ holdId, eventId, seats: seats.map((seat) => seatResponse(seat)), expiresAt: expiresAt.toISOString(), serverNow: new Date().toISOString() });
  } finally { await session.endSession(); await endHold(eventId, seatIds, hold, locked); }
}));
async function createSplitHold(userId: Types.ObjectId, input: z.infer<typeof lockSeatsRequestSchema>) {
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
      await lockSeats({ eventId, seatIds, userId, multiplier: hold?.multiplier ?? event.currentMultiplier, expiresAt, session });
      const seats = await Seat.find({ _id: { $in: seatIds }, eventId }).session(session).lean();
      const totalAmountInr = seats.reduce((sum, seat) => sum + (seat.lockedPriceInr ?? 0), 0);
      if (!Number.isSafeInteger(totalAmountInr) || totalAmountInr < seats.length) throw new HttpError(400, "Each split share must be at least one rupee");
      const seatsById = new Map(seats.map((seat) => [seat._id.toString(), seat]));
      const [created] = await SplitRoom.create([{ roomCode: `SPLIT-${randomBytes(6).toString("hex").toUpperCase()}`,
        eventId, leaderId: userId, seatIds, seatLabels: seatIds.map((id) => { const seat = seatsById.get(id.toString())!; return `${seat.row}${seat.number}`; }),
        totalAmountInr, totalShares: seats.length, slots: createSplitSlots(totalAmountInr, seats.length), expiresAt }], { session });
      await Seat.updateMany({ _id: { $in: seatIds }, eventId, lockedBy: userId, status: "LOCKED" }, { $set: { splitRoomId: created._id } }, { session });
      return created;
    });
    locked = true;
    return { roomCode: room.roomCode, expiresAt: room.expiresAt.toISOString(), serverNow: new Date().toISOString() };
  } finally { await session.endSession(); await endHold(eventId, seatIds, hold, locked); }
}
app.post("/api/splits", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  res.status(201).json(await createSplitHold(actor.id, lockSeatsRequestSchema.parse(req.body)));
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
    seatLabels: current.seatLabels, totalAmountInr: current.totalAmountInr, totalShares: current.totalShares,
    slots: current.slots.map((slot) => ({ index: slot.index, amountInr: slot.amountInr, isLeaderSlot: slot.isLeaderSlot, paidBy: slot.paidBy?.toString() ?? null })),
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
  const exists = kind === "event" && Types.ObjectId.isValid(id) ? await Event.exists({ _id: id }) : kind === "split" ? await SplitRoom.exists({ roomCode: id }) : null;
  if (!exists) throw new HttpError(404, "Room not found");
  res.json({ ok: true });
}));
app.post("/internal/ai/search-adjacent-seats", route(async (req, res) => {
  const input = searchAdjacentSeatsRequestSchema.parse(req.body);
  const event = await Event.findOne({ _id: input.eventId, eventDate: { $gt: new Date() } }).lean();
  if (!event) throw new HttpError(404, "Upcoming event not found");
  const now = new Date(), multiplier = traffic ? await traffic.multiplier(input.eventId) : event.currentMultiplier;
  const seats = await Seat.find({ eventId: event._id, $or: [{ status: "AVAILABLE" }, { status: "LOCKED", lockExpiresAt: { $lte: now } }] }).lean();
  const rows = new Map<string, typeof seats>();
  for (const seat of seats) rows.set(seat.row, [...(rows.get(seat.row) ?? []), seat]);
  for (const row of rows.values()) {
    row.sort((a, b) => a.number - b.number);
    for (let start = 0; start + input.count <= row.length; start++) {
      const group = row.slice(start, start + input.count);
      if (group.some((seat, index) => index > 0 && seat.number !== group[index - 1].number + 1)) continue;
      const totalAmountInr = group.reduce((sum, seat) => sum + Math.floor(seat.basePriceInr * multiplier + 0.5), 0);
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
app.post("/internal/payments/validate-target", route(async (req, res) => {
  const input = validatePaymentTargetRequestSchema.parse(req.body);
  const user = await User.findById(input.userId).lean();
  if (!user || (user.expiresAt && user.expiresAt <= new Date())) throw new HttpError(401, "User unavailable");
  if (user.role !== "USER") throw new HttpError(403, "Only attendee accounts can book tickets");
  const target = input.target.purpose === "SPLIT_SHARE" ? await validateSplitTarget(input.userId, input.target.targetId, input.target.slotIndexes) : await validateSoloTarget(input.userId, input.target.targetId);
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
  const validated = input.target.purpose === "SPLIT_SHARE" ? await validateSplitTarget(input.userId, input.target.targetId, input.target.slotIndexes) : await validateSoloTarget(input.userId, input.target.targetId);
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
  const result = input.target.purpose === "SPLIT_SHARE" ? await settleSplitPayment({ ...input, target: input.target }) :
    await settleSoloPayment({ ...input, targetId: input.target.targetId });
  if (!result.duplicate && input.target.purpose === "SPLIT_SHARE") {
    const room = await SplitRoom.findById(input.target.targetId).lean();
    if (room) { await publish({ event: room.status === "COMPLETED" ? "split:completed" : room.status === "EXPIRED" ? "split:expired" : "split:updated", roomCode: room.roomCode });
      if (room.status !== "PENDING") await publish({ event: "seats:updated", eventId: room.eventId.toString(), seatIds: room.seatIds.map(String) }); }
  }
  if (!result.duplicate && input.target.purpose === "SOLO_BOOKING") {
    const hold = await SoloHold.findById(input.target.targetId).lean();
    if (hold) await publish({ event: "seats:updated", eventId: hold.eventId.toString(), seatIds: hold.seatIds.map(String) });
  }
  res.json(result);
}));
app.post("/internal/sweep", route(async (_req, res) => {
  const now = new Date();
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
  const refundsPending = await PaymentRecord.countDocuments({ status: "REFUND_PENDING" });
  res.json({ releasedSeats: [...releasedByEvent.values()].reduce((total, seats) => total + seats.length, 0), expiredRooms, refundsPending, serverNow: now.toISOString() });
}));
app.get("/internal/refunds/pending", route(async (_req, res) => {
  const records = await PaymentRecord.find({ status: "REFUND_PENDING", nextRefundAt: { $lte: new Date() } }).limit(100).lean();
  res.json({ refunds: records.map((record) => ({ paymentId: record.razorpayPaymentId, amountInr: record.amountInr, refundAmountPaise: record.refundAmountPaise ?? record.amountInr * 100, mode: record.mode, refundAttempts: record.refundAttempts })) });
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
      if (result.success) await SplitRoom.updateOne({ _id: record.targetId }, { $set: { "participants.$[participant].status": "REFUNDED" } },
        { session, arrayFilters: [{ "participant.razorpayPaymentId": paymentId }] });
    });
    res.json({ ok: true });
  } finally { await session.endSession(); }
}));
app.get("/api/bookings/me", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const bookings = await Booking.find({ userId: actor.id }).sort({ createdAt: -1 }).lean();
  const refunds = await PaymentRecord.find({ userId: actor.id, status: { $in: ["REFUND_PENDING", "REFUNDED"] } }).lean();
  res.json({ bookings: bookings.map((booking) => ({ id: booking._id.toString(), eventId: booking.eventId.toString(), seatLabels: booking.seatLabels,
    totalAmountInr: booking.totalAmountInr, qrToken: booking.qrToken, checkedIn: booking.checkedIn, createdAt: booking.createdAt.toISOString(), status: booking.status ?? "CONFIRMED", refundAmountPaise: booking.refundAmountPaise ?? null })),
    refunds: refunds.map((payment) => ({ paymentId: payment.razorpayPaymentId, amountInr: payment.amountInr, refundAmountPaise: payment.refundAmountPaise ?? payment.amountInr * 100, status: payment.status })), serverNow: new Date().toISOString() });
}));
app.post("/api/bookings/:id/cancel", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const bookingId = req.params.id;
  if (typeof bookingId !== "string" || !Types.ObjectId.isValid(bookingId)) throw new HttpError(400, "Invalid booking ID");
  const session = await mongoose.startSession();
  let result: { bookingId: string; status: string; refundAmountPaise: number; alreadyCancelled: boolean; eventId: string; seatIds: string[] } | undefined;
  try {
    await runInTransaction(session, async () => {
      const booking = await Booking.findOne({ _id: bookingId, userId: actor.id }).session(session);
      if (!booking) throw new HttpError(404, "Booking not found");
      if (booking.status === "CANCELLED") { result = { bookingId, status: "CANCELLED", refundAmountPaise: booking.refundAmountPaise ?? 0, alreadyCancelled: true, eventId: booking.eventId.toString(), seatIds: [] }; return; }
      if (booking.checkedIn) throw new HttpError(409, "A checked-in ticket cannot be cancelled");
      const event = await Event.findById(booking.eventId).session(session);
      if (!event) throw new HttpError(404, "Event not found");
      const refundAmountPaise = cancellationRefundPaise(booking.totalAmountInr, event.eventDate);
      const payment = await PaymentRecord.findOne({ razorpayPaymentId: booking.razorpayPaymentId, userId: actor.id, status: "CAPTURED" }).session(session);
      if (!payment) throw new HttpError(409, "Payment is not available for cancellation; contact support");
      const seats = await Seat.updateMany({ _id: { $in: booking.seatIds }, eventId: event._id, status: "BOOKED" }, { $set: { status: "AVAILABLE", lockedBy: null, lockedPriceInr: null, lockExpiresAt: null, splitRoomId: null } }, { session });
      if (seats.modifiedCount !== booking.seatIds.length) throw new HttpError(409, "Seat state changed; contact support");
      const inventory = await Event.updateOne({ _id: event._id, $expr: { $lte: [{ $add: ["$availableSeats", booking.seatIds.length] }, "$totalSeats"] } }, { $inc: { availableSeats: booking.seatIds.length } }, { session });
      if (inventory.modifiedCount !== 1) throw new HttpError(409, "Event inventory needs review; contact support");
      booking.status = "CANCELLED"; booking.cancelledAt = new Date(); booking.refundAmountPaise = refundAmountPaise; await booking.save({ session });
      payment.status = "REFUND_PENDING"; payment.refundAmountPaise = refundAmountPaise; payment.nextRefundAt = new Date(); await payment.save({ session });
      result = { bookingId, status: "CANCELLED", refundAmountPaise, alreadyCancelled: false, eventId: event._id.toString(), seatIds: booking.seatIds.map(String) };
    });
  } finally { await session.endSession(); }
  if (!result) throw new Error("Cancellation did not complete");
  if (!result.alreadyCancelled) await publish({ event: "seats:updated", eventId: result.eventId, seatIds: result.seatIds });
  res.json({ bookingId: result.bookingId, status: result.status, refundAmountPaise: result.refundAmountPaise, alreadyCancelled: result.alreadyCancelled });
}));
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
  const booking = await Booking.findOneAndUpdate({ _id: bookingId, eventId: event._id, checkedIn: false, status: { $ne: "CANCELLED" } }, { $set: { checkedIn: true, checkedInAt: now } }, { new: true });
  if (!booking) {
    const existing = await Booking.findOne({ _id: bookingId, eventId: event._id }).select("status").lean();
    throw new HttpError(existing ? 409 : 404, existing?.status === "CANCELLED" ? "Ticket was cancelled" : existing ? "Ticket already used" : "Booking not found");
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
