import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { Booking, Event, PaymentRecord, Seat, SoloHold, User } from "./models.js";
import { HttpError } from "./errors.js";
import { queueNotification } from "./notifications.js";
import { applyWalletEntry } from "./wallet.js";

export async function validateSoloTarget(userId: string, holdId: string) {
  const hold = await SoloHold.findOne({ _id: holdId, userId }).lean();
  if (!hold) throw new HttpError(404, "Hold not found");
  if (hold.status !== "PENDING" || hold.expiresAt <= new Date()) throw new HttpError(409, "Hold expired or completed");
  return { amountInr: hold.totalAmountInr, expiresAt: hold.expiresAt.toISOString(), serverNow: new Date().toISOString() };
}

export async function settleSoloPayment(input: { razorpayOrderId: string; razorpayPaymentId: string; userId: string; amountInr: number; mode: "test" | "live" | "wallet"; targetId: string }) {
  const prior = await PaymentRecord.findOne({ razorpayPaymentId: input.razorpayPaymentId }).lean();
  if (prior) {
    if (input.mode === "wallet" && (String(prior.userId) !== input.userId || String(prior.targetId) !== input.targetId || prior.method !== "WALLET")) throw new HttpError(409, "Wallet payment key already used");
    return { paymentId: prior.razorpayPaymentId, status: prior.status, duplicate: true };
  }
  const session = await mongoose.startSession();
  try {
    let result: { paymentId: string; status: string; duplicate: boolean } | undefined;
    await session.withTransaction(async () => {
      const now = new Date(), userId = new Types.ObjectId(input.userId), targetId = new Types.ObjectId(input.targetId);
      const hold = await SoloHold.findOne({ _id: targetId, userId }).session(session);
      const active = !!hold && hold.status === "PENDING" && hold.expiresAt > now && hold.totalAmountInr === input.amountInr;
      if (input.mode === "wallet" && !active) throw new HttpError(409, "Hold expired or completed");
      const status = active ? "CAPTURED" : "REFUND_PENDING";
      if (input.mode === "wallet") await applyWalletEntry({ userId, deltaPaise: -input.amountInr * 100, idempotencyKey: `payment:${input.razorpayPaymentId}`, reason: "BOOKING", reference: input.targetId }, session);
      await PaymentRecord.create([{ razorpayOrderId: input.razorpayOrderId, razorpayPaymentId: input.razorpayPaymentId,
        userId, targetId, purpose: "SOLO_BOOKING", amountInr: input.amountInr, mode: input.mode, method: input.mode === "wallet" ? "WALLET" : "RAZORPAY", status }], { session });
      if (active && hold) {
        const event = await Event.findById(hold.eventId).session(session);
        if (!event) throw new Error("Hold event missing");
        const seats = await Seat.updateMany({ _id: { $in: hold.seatIds }, eventId: hold.eventId, status: "LOCKED", lockedBy: userId,
          splitRoomId: null, lockExpiresAt: hold.expiresAt }, { $set: { status: "BOOKED", lockExpiresAt: null } }, { session });
        if (seats.modifiedCount !== hold.seatIds.length) throw new Error("Hold seats no longer match");
        const updated = await Event.updateOne({ _id: event._id, availableSeats: { $gte: hold.seatIds.length } }, { $inc: { availableSeats: -hold.seatIds.length } }, { session });
        if (updated.modifiedCount !== 1) throw new Error("Invalid event inventory");
        const secret = process.env.QR_TOKEN_SECRET;
        if (!secret) throw new Error("QR_TOKEN_SECRET is required");
        const bookingId = new Types.ObjectId();
        const qrToken = jwt.sign({ bookingId: bookingId.toString(), eventId: event._id.toString(), seatLabels: hold.seatLabels,
          exp: Math.floor(event.eventDate.getTime() / 1000) + 86400 }, secret, { algorithm: "HS256" });
        await Booking.create([{ _id: bookingId, userId, eventId: event._id, seatIds: hold.seatIds, seatLabels: hold.seatLabels,
          totalAmountInr: hold.totalAmountInr, subtotalInr: hold.subtotalInr, gstInr: hold.gstInr, organizerValueInr: hold.subtotalInr ?? hold.totalAmountInr, comboItems: hold.comboItems, discountInr: hold.discountInr, promoCode: hold.promoCode, razorpayPaymentId: input.razorpayPaymentId, qrToken }], { session });
        const account = await User.findById(userId).select("email isGuest").session(session);
        if (account && !account.isGuest) await queueNotification({ key: `booking:${bookingId}`, recipient: account.email, type: "BOOKING_CONFIRMED", eventTitle: event.title }, session);
        hold.status = "COMPLETED";
        await hold.save({ session });
      }
      result = { paymentId: input.razorpayPaymentId, status, duplicate: false };
    });
    return result!;
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const duplicate = await PaymentRecord.findOne({ razorpayPaymentId: input.razorpayPaymentId }).lean();
      if (duplicate && (input.mode !== "wallet" || (String(duplicate.userId) === input.userId && String(duplicate.targetId) === input.targetId && duplicate.method === "WALLET"))) return { paymentId: duplicate.razorpayPaymentId, status: duplicate.status, duplicate: true };
    }
    throw error;
  } finally { await session.endSession(); }
}
