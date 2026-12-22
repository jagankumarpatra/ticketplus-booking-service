import type { ClientSession, Types } from "mongoose";
import { ConflictError } from "./errors.js";
import { Seat } from "./models.js";
import { recordLock } from "./telemetry.js";

const WRITE_CONFLICT = 112;

/** Converts Mongo transient write conflicts and conditional-update misses into deterministic HTTP 409s. */
export async function runInTransaction<T>(session: ClientSession, operation: () => Promise<T>): Promise<T> {
  try {
    let result!: T;
    await session.withTransaction(async () => { result = await operation(); });
    return result;
  } catch (error: unknown) {
    const code = (error as { code?: number }).code;
    if (code === WRITE_CONFLICT || error instanceof ConflictError) throw new ConflictError();
    throw error;
  }
}

export async function lockSeats(input: {
  eventId: Types.ObjectId;
  seatIds: Types.ObjectId[];
  userId: Types.ObjectId;
  multiplier: number;
  expiresAt: Date;
  session: ClientSession;
}) {
  const now = new Date();
  const started = performance.now();
  try {
  const result = await Seat.updateMany(
    {
      _id: { $in: input.seatIds }, eventId: input.eventId, blocked: { $ne: true },
      $or: [
        { status: "AVAILABLE" },
        { status: "LOCKED", lockExpiresAt: { $lte: now } },
      ],
    },
    [{ $set: {
      status: "LOCKED", lockedBy: input.userId, lockExpiresAt: input.expiresAt, splitRoomId: null,
      lockedPriceInr: { $floor: { $add: [{ $multiply: ["$basePriceInr", input.multiplier] }, 0.5] } },
    } }],
    { session: input.session },
  );
  if (result.modifiedCount !== input.seatIds.length) throw new ConflictError();
  recordLock(String(input.eventId), performance.now() - started, "success");
  } catch (error) { recordLock(String(input.eventId), performance.now() - started, "failed"); throw error; }
}
