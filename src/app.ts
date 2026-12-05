import cors from "cors";
import express from "express";
import { randomUUID } from "node:crypto";
import mongoose, { Types } from "mongoose";
import { ZodError } from "zod";
import { createEventRequestSchema, lockSeatsRequestSchema, loginRequestSchema, registerRequestSchema, rowLabel } from "@ticketplus/contracts";
import { authenticate, hashPassword, signUser, verifyPassword } from "./auth.js";
import { HttpError } from "./errors.js";
import { Event, Seat, User } from "./models.js";
import { lockSeats, runInTransaction } from "./seat-lock.service.js";

const route = (handler: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler =>
  (req, res, next) => { void handler(req, res).catch(next); };
const userResponse = (user: { _id: Types.ObjectId; name: string; role: string; isGuest: boolean }) => {
  const identity = { id: user._id.toString(), name: user.name, role: user.role, isGuest: user.isGuest };
  return { token: signUser(identity), user: identity };
};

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
    res.status(201).json({ event, serverNow: new Date().toISOString() });
  } finally { await session.endSession(); }
}));
app.get("/api/events", route(async (_req, res) => {
  const events = await Event.find({ eventDate: { $gt: new Date() } }).sort({ eventDate: 1 }).lean();
  res.json({ events, serverNow: new Date().toISOString() });
}));
app.get("/api/events/:id/seats", route(async (req, res) => {
  const id = req.params.id;
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) throw new HttpError(400, "Invalid event ID");
  const event = await Event.findById(id).lean();
  if (!event) throw new HttpError(404, "Event not found");
  const now = new Date();
  const seats = await Seat.find({ eventId: event._id }).lean();
  res.json({ eventId: event._id, multiplier: event.currentMultiplier, seats: seats.map((seat) =>
    seat.status === "LOCKED" && seat.lockExpiresAt && seat.lockExpiresAt <= now ? { ...seat, status: "AVAILABLE", lockedBy: null, lockedPriceInr: null, lockExpiresAt: null } : seat), serverNow: now.toISOString() });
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
    res.json({ eventId, seats, expiresAt: expiresAt.toISOString(), serverNow: new Date().toISOString() });
  } finally { await session.endSession(); }
}));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (error instanceof ZodError) { res.status(400).json({ error: "Invalid request", issues: error.issues }); return; }
  if (error instanceof HttpError) { res.status(error.status).json({ error: error.message }); return; }
  if ((error as { code?: number })?.code === 11000) { res.status(409).json({ error: "A record already exists" }); return; }
  console.error(error);
  res.status(500).json({ error: "Internal server error" });
});
