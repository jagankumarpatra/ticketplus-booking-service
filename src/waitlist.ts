import mongoose, { Types } from "mongoose";
import { Event, Seat, SoloHold, User, WaitlistEntry } from "./models.js";
import { lockSeats, runInTransaction } from "./seat-lock.service.js";
import { queueNotification } from "./notifications.js";
import { addGstToWholeRupeeSubtotal } from "./tax.js";

/** Offers the first waiting user a five-minute hold at base price; caller may retry safely. */
export async function offerNextWaitlist(eventId: Types.ObjectId, now = new Date()) {
  const session = await mongoose.startSession();
  try {
    return await runInTransaction(session, async () => {
      const event = await Event.findOne({ _id: eventId, eventDate: { $gt: now } }).session(session);
      if (!event) return null;
      let entry = await WaitlistEntry.findOne({ eventId, status: "WAITING" }).sort({ createdAt: 1, _id: 1 }).session(session);
      for (let skipped = 0; entry && skipped < 20; skipped++) {
        if (await User.exists({ _id: entry.userId, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }).session(session)) break;
        entry.status = "EXPIRED"; await entry.save({ session });
        entry = await WaitlistEntry.findOne({ eventId, status: "WAITING" }).sort({ createdAt: 1, _id: 1 }).session(session);
      }
      if (!entry || !(await User.exists({ _id: entry.userId, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }).session(session))) return null;
      const seats = await Seat.find({ eventId, blocked: { $ne: true }, $or: [{ status: "AVAILABLE" }, { status: "LOCKED", lockExpiresAt: { $lte: now } }] }).sort({ row: 1, number: 1 }).limit(entry.requestedSeats).session(session);
      if (seats.length !== entry.requestedSeats) return null;
      const expiresAt = new Date(now.getTime() + 300_000), seatIds = seats.map((seat) => seat._id);
      await lockSeats({ eventId, seatIds, userId: entry.userId, multiplier: 1, expiresAt, session });
      const subtotal = seats.reduce((total, seat) => total + seat.basePriceInr, 0);
      const { subtotalInr, taxInr: gstInr, totalInr: totalAmountInr } = addGstToWholeRupeeSubtotal(subtotal);
      const [hold] = await SoloHold.create([{ userId: entry.userId, eventId, seatIds, seatLabels: seats.map((seat) => `${seat.row}${seat.number}`), subtotalInr, gstInr, totalAmountInr, expiresAt }], { session });
      entry.status = "OFFERED"; entry.offeredSeatIds = seatIds; entry.holdId = hold._id; entry.offerExpiresAt = expiresAt; await entry.save({ session });
      const account = await User.findById(entry.userId).select("email isGuest").session(session);
      if (account && !account.isGuest) await queueNotification({ key: `waitlist:${entry._id}`, recipient: account.email, type: "WAITLIST_OFFERED", eventTitle: event.title, validUntil: expiresAt }, session);
      return { entryId: entry._id.toString(), userId: entry.userId.toString(), holdId: hold._id.toString(), seatIds: seatIds.map(String), expiresAt: expiresAt.toISOString() };
    });
  } finally { await session.endSession(); }
}
