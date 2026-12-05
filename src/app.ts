import cors from "cors";
import express from "express";
import { randomBytes, randomUUID } from "node:crypto";
import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { ZodError } from "zod";
import { createEventRequestSchema, createSplitSlots, lockSeatsRequestSchema, loginRequestSchema, registerRequestSchema, rowLabel } from "@ticketplus/contracts";
import { authenticate, hashPassword, signUser, verifyPassword } from "./auth.js";
import { HttpError } from "./errors.js";
import { Booking, Event, Seat, SplitRoom, User } from "./models.js";
import { lockSeats, runInTransaction } from "./seat-lock.service.js";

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
  res.json({ events: events.map(eventResponse), serverNow: new Date().toISOString() });
}));
app.get("/api/events/:id/seats", route(async (req, res) => {
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  const event = await Event.findById(id).lean();
  if (!event) throw new HttpError(404, "Event not found");
  const now = new Date();
  const seats = await Seat.find({ eventId: event._id }).lean();
  res.json({ eventId: event._id, multiplier: event.currentMultiplier, seats: seats.map((seat) => seatResponse(seat, now)), serverNow: now.toISOString() });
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
  const input = lockSeatsRequestSchema.parse(req.body);
  const eventId = new Types.ObjectId(input.eventId), seatIds = input.seatIds.map((id) => new Types.ObjectId(id));
  const session = await mongoose.startSession();
  try {
    const expiresAt = new Date(Date.now() + 300_000);
    const seats = await runInTransaction(session, async () => {
      const event = await Event.findById(eventId).session(session);
      if (!event) throw new HttpError(404, "Event not found");
      if (event.eventDate <= new Date()) throw new HttpError(409, "Event has started");
      await lockSeats({ eventId, seatIds, userId: actor.id, multiplier: event.currentMultiplier, expiresAt, session });
      return Seat.find({ _id: { $in: seatIds } }).session(session).lean();
    });
    res.json({ eventId, seats: seats.map((seat) => seatResponse(seat)), expiresAt: expiresAt.toISOString(), serverNow: new Date().toISOString() });
  } finally { await session.endSession(); }
}));
app.post("/api/splits", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const input = lockSeatsRequestSchema.parse(req.body);
  const eventId = new Types.ObjectId(input.eventId), seatIds = input.seatIds.map((id) => new Types.ObjectId(id));
  const session = await mongoose.startSession();
  try {
    const expiresAt = new Date(Date.now() + 420_000);
    const room = await runInTransaction(session, async () => {
      const event = await Event.findById(eventId).session(session);
      if (!event) throw new HttpError(404, "Event not found");
      if (event.eventDate <= new Date()) throw new HttpError(409, "Event has started");
      await lockSeats({ eventId, seatIds, userId: actor.id, multiplier: event.currentMultiplier, expiresAt, session });
      const seats = await Seat.find({ _id: { $in: seatIds }, eventId }).session(session).lean();
      const totalAmountInr = seats.reduce((sum, seat) => sum + (seat.lockedPriceInr ?? 0), 0);
      const [created] = await SplitRoom.create([{ roomCode: `SPLIT-${randomBytes(6).toString("hex").toUpperCase()}`,
        eventId, leaderId: actor.id, seatIds, seatLabels: seats.map((seat) => `${seat.row}${seat.number}`),
        totalAmountInr, totalShares: seats.length, slots: createSplitSlots(totalAmountInr, seats.length), expiresAt }], { session });
      await Seat.updateMany({ _id: { $in: seatIds }, eventId, lockedBy: actor.id, status: "LOCKED" }, { $set: { splitRoomId: created._id } }, { session });
      return created;
    });
    res.status(201).json({ roomCode: room.roomCode, expiresAt: room.expiresAt.toISOString(), serverNow: new Date().toISOString() });
  } finally { await session.endSession(); }
}));
app.get("/api/bookings/me", route(async (req, res) => {
  const actor = authenticate(req.header("authorization"));
  const bookings = await Booking.find({ userId: actor.id }).sort({ createdAt: -1 }).lean();
  res.json({ bookings, refunds: [], serverNow: new Date().toISOString() });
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
  const booking = await Booking.findOneAndUpdate({ _id: bookingId, eventId: event._id, checkedIn: false }, { $set: { checkedIn: true, checkedInAt: now } }, { new: true });
  if (!booking) {
    const exists = await Booking.exists({ _id: bookingId, eventId: event._id });
    throw new HttpError(exists ? 409 : 404, exists ? "Ticket already used" : "Booking not found");
  }
  res.json({ bookingId: booking._id, checkedInAt: now.toISOString() });
}));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (error instanceof ZodError) { res.status(400).json({ error: "Invalid request", issues: error.issues }); return; }
  if (error instanceof HttpError) { res.status(error.status).json({ error: error.message }); return; }
  if ((error as { code?: number })?.code === 11000) { res.status(409).json({ error: "A record already exists" }); return; }
  console.error(error);
  res.status(500).json({ error: "Internal server error" });
});
