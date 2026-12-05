import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError } from "../src/errors.js";
import { Seat } from "../src/models.js";
import { lockSeats, runInTransaction } from "../src/seat-lock.service.js";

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
});
