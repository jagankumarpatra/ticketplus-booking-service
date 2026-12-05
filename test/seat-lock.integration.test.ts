import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError } from "../src/errors.js";
import { Seat } from "../src/models.js";
import { lockSeats, runInTransaction } from "../src/seat-lock.service.js";
import { app } from "../src/app.js";

describe("atomic seat locking", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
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
      const { token } = await registration.json() as { token: string };
      const eventResponse = await post("/api/events", { title: "Show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86_400_000).toISOString(), rowsCount: 1, seatsPerRow: 1, basePriceInr: 500 }, token);
      expect(eventResponse.status).toBe(201);
      const { event } = await eventResponse.json() as { event: { _id: string } };
      const seatsResponse = await fetch(`${url}/api/events/${event._id}/seats`);
      const { seats } = await seatsResponse.json() as { seats: { _id: string }[] };
      const results = await Promise.all(Array.from({ length: 50 }, () => post("/api/bookings/lock", { eventId: event._id, seatIds: [seats[0]._id] }, token)));
      expect(results.filter((result) => result.status === 200)).toHaveLength(1);
      expect(results.filter((result) => result.status === 409)).toHaveLength(49);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 120_000);
});
