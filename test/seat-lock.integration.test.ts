import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError } from "../src/errors.js";
import { Booking, Seat, SplitRoom } from "../src/models.js";
import { lockSeats, runInTransaction } from "../src/seat-lock.service.js";
import { app } from "../src/app.js";
import { authResponseSchema, eventListResponseSchema, lockResponseSchema, seatMapResponseSchema } from "@ticketplus/contracts";

describe("atomic seat locking", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] });
    await mongoose.connect(replica.getUri());
    await Seat.init();
  }, 120_000);
  afterAll(async () => {
    await mongoose.disconnect();
    if (replica) await replica.stop();
  }, 30_000);

  it("allows exactly one of 50 concurrent transactions to lock the same seat", async () => {
    const eventId = new Types.ObjectId();
    const seat = await Seat.create({ eventId, row: "A", number: 1, basePriceInr: 101 });
    const outcomes = await Promise.all(Array.from({ length: 50 }, async () => {
      const session = await mongoose.startSession();
      try {
        await runInTransaction(session, () => lockSeats({
          eventId, seatIds: [seat._id], userId: new Types.ObjectId(), multiplier: 1,
          expiresAt: new Date(Date.now() + 300_000), session,
        }));
        return "success";
      } catch (error) {
        if (error instanceof ConflictError) return "conflict";
        throw error;
      } finally { await session.endSession(); }
    }));
    expect(outcomes.filter((outcome) => outcome === "success")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "conflict")).toHaveLength(49);
  }, 120_000);

  it("reclaims expired locks, clears split ownership, and freezes rounded INR", async () => {
    const eventId = new Types.ObjectId();
    const seat = await Seat.create({ eventId, row: "B", number: 1, basePriceInr: 10,
      status: "LOCKED", lockedBy: new Types.ObjectId(), splitRoomId: new Types.ObjectId(), lockExpiresAt: new Date(0) });
    const session = await mongoose.startSession();
    try {
      await runInTransaction(session, () => lockSeats({ eventId, seatIds: [seat._id], userId: new Types.ObjectId(),
        multiplier: 1.15, expiresAt: new Date(Date.now() + 300_000), session }));
      const updated = await Seat.findById(seat._id).lean();
      expect(updated?.lockedPriceInr).toBe(12);
      expect(updated?.splitRoomId).toBeNull();
    } finally { await session.endSession(); }
  });

  it("exposes authenticated event creation and returns one success and 49 HTTP conflicts", async () => {
    process.env.JWT_SECRET = "test-only-secret-at-least-32-characters";
    process.env.QR_TOKEN_SECRET = "different-test-qr-secret-at-least-32-chars";
    const server = app.listen(0);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server did not listen");
    const url = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: unknown, token?: string) => fetch(url + path, {
      method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    try {
      const registration = await post("/api/auth/register", { name: "Host", email: "host@example.test", password: "password123", role: "ORGANIZER" });
      expect(registration.status).toBe(201);
      const { token, user } = authResponseSchema.parse(await registration.json());
      const eventResponse = await post("/api/events", { title: "Show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86_400_000).toISOString(), rowsCount: 1, seatsPerRow: 1, basePriceInr: 500 }, token);
      expect(eventResponse.status).toBe(201);
      const { event } = await eventResponse.json() as { event: { id: string } };
      eventListResponseSchema.parse(await (await fetch(`${url}/api/events`)).json());
      const stressResponse = await post(`/api/events/${event.id}/stress-test`, {}, token);
      expect(stressResponse.status).toBe(200);
      expect(await stressResponse.json()).toMatchObject({ successes: 1, conflicts: 49 });
      const seatsResponse = await fetch(`${url}/api/events/${event.id}/seats`);
      const { seats } = seatMapResponseSchema.parse(await seatsResponse.json());
      expect(seats[0].status).toBe("AVAILABLE");
      const results = await Promise.all(Array.from({ length: 50 }, () => post("/api/bookings/lock", { eventId: event.id, seatIds: [seats[0].id] }, token)));
      expect(results.filter((result) => result.status === 200)).toHaveLength(1);
      expect(results.filter((result) => result.status === 409)).toHaveLength(49);
      lockResponseSchema.parse(await results.find((result) => result.status === 200)!.json());
      const bookingId = new Types.ObjectId();
      const qrToken = jwt.sign({ bookingId: bookingId.toString(), eventId: event.id, seatLabels: ["A1"] }, process.env.QR_TOKEN_SECRET, { algorithm: "HS256", expiresIn: "1d" });
      await Booking.create({ _id: bookingId, userId: user.id, eventId: event.id, seatIds: [seats[0].id], seatLabels: ["A1"], totalAmountInr: 500, qrToken });
      const scans = await Promise.all(Array.from({ length: 2 }, () => post(`/api/bookings/${bookingId}/checkin`, { qrToken }, token)));
      expect(scans.map((scan) => scan.status).sort()).toEqual([200, 409]);
      const groupEventResponse = await post("/api/events", { title: "Group show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86_400_000).toISOString(), rowsCount: 1, seatsPerRow: 3, basePriceInr: 333 }, token);
      const groupEvent = (await groupEventResponse.json() as { event: { id: string } }).event;
      const groupSeats = seatMapResponseSchema.parse(await (await fetch(`${url}/api/events/${groupEvent.id}/seats`)).json()).seats;
      const splitResponse = await post("/api/splits", { eventId: groupEvent.id, seatIds: groupSeats.map((seat) => seat.id) }, token);
      expect(splitResponse.status).toBe(201);
      const { roomCode } = await splitResponse.json() as { roomCode: string };
      const room = await SplitRoom.findOne({ roomCode }).lean();
      expect(room?.slots.map((slot) => slot.amountInr)).toEqual([333, 333, 333]);
      expect(await Seat.countDocuments({ eventId: groupEvent.id, splitRoomId: room?._id, status: "LOCKED" })).toBe(3);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 120_000);
});
