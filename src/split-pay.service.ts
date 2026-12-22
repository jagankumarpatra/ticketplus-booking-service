import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { Booking, Event, PaymentRecord, Seat, SplitRoom, User } from "./models.js";
import { HttpError } from "./errors.js";
import { queueNotification } from "./notifications.js";
import { applyWalletEntry } from "./wallet.js";

export type SplitPayment = {
  razorpayOrderId: string; razorpayPaymentId: string; userId: string; amountInr: number;
  mode: "test" | "live" | "wallet"; target: { purpose: "SPLIT_SHARE"; targetId: string; slotIndexes: number[] };
};

export async function validateSplitTarget(userId: string, roomId: string, indexes: number[]) {
  const room = await SplitRoom.findById(roomId).lean();
  if (!room) throw new HttpError(404, "Split room not found");
  if (room.status === "PENDING" && room.expiresAt <= new Date()) await expireRoom(room._id);
  if (room.status !== "PENDING" || room.expiresAt <= new Date()) throw new HttpError(409, "Split room expired or completed");
  const isLeader = room.leaderId.toString() === userId;
  if (!isLeader && (indexes.length !== 1 || indexes.includes(0))) throw new HttpError(403, "Members may pay one base slot");
  if (!isLeader && room.participants.some((participant) => participant.userId.toString() === userId)) throw new HttpError(409, "Member already paid");
  const slots = indexes.map((index) => room.slots.find((slot) => slot.index === index));
  if (slots.some((slot) => !slot || slot.paidBy)) throw new HttpError(409, "Slot unavailable");
  return { amountInr: slots.reduce((sum, slot) => sum + slot!.amountInr, 0), expiresAt: room.expiresAt.toISOString(), serverNow: new Date().toISOString() };
}

export async function settleSplitPayment(input: SplitPayment) {
  const existing = await PaymentRecord.findOne({ razorpayPaymentId: input.razorpayPaymentId }).lean();
  if (existing) {
    if (input.mode === "wallet" && (String(existing.userId) !== input.userId || String(existing.targetId) !== input.target.targetId || existing.method !== "WALLET")) throw new HttpError(409, "Wallet payment key already used");
    return { paymentId: existing.razorpayPaymentId, status: existing.status, duplicate: true };
  }
  const staleRoom = await SplitRoom.findOne({ _id: input.target.targetId, status: "PENDING", expiresAt: { $lte: new Date() } }).select("_id").lean();
  if (staleRoom) await expireRoom(staleRoom._id);
  const session = await mongoose.startSession();
  try {
    let result: { paymentId: string; status: string; duplicate: boolean } | undefined;
    await session.withTransaction(async () => {
      const now = new Date();
      const userId = new Types.ObjectId(input.userId), roomId = new Types.ObjectId(input.target.targetId);
      const room = await SplitRoom.findById(roomId).session(session);
      const user = await User.findById(userId).session(session);
      const isLeader = room?.leaderId.equals(userId) ?? false;
      const indexes = input.target.slotIndexes;
      const selected = indexes.map((index) => room?.slots.find((slot) => slot.index === index));
      const eligible = !!room && !!user && room.status === "PENDING" && room.expiresAt > now &&
        (isLeader || (indexes.length === 1 && indexes[0] !== 0 && !room.participants.some((participant) => participant.userId.equals(userId)))) &&
        selected.every((slot) => slot && !slot.paidBy) &&
        selected.reduce((sum, slot) => sum + (slot?.amountInr ?? 0), 0) === input.amountInr;
      if (input.mode === "wallet" && !eligible) throw new HttpError(409, "Split share is unavailable");
      const status = eligible ? "CAPTURED" : "REFUND_PENDING";
      if (input.mode === "wallet") await applyWalletEntry({ userId, deltaPaise: -input.amountInr * 100, idempotencyKey: `payment:${input.razorpayPaymentId}`, reason: "SPLIT_BOOKING", reference: input.target.targetId }, session);
      await PaymentRecord.create([{ razorpayOrderId: input.razorpayOrderId, razorpayPaymentId: input.razorpayPaymentId,
        userId, targetId: roomId, purpose: "SPLIT_SHARE", amountInr: input.amountInr, mode: input.mode, method: input.mode === "wallet" ? "WALLET" : "RAZORPAY", status }], { session });
      if (eligible && room && user) {
        const claimed = await SplitRoom.findOneAndUpdate({ _id: roomId, status: "PENDING", expiresAt: { $gt: now },
          $and: indexes.map((index) => ({ slots: { $elemMatch: { index, paidBy: null } } })),
          ...(!isLeader ? { "participants.userId": { $ne: userId } } : {}),
        }, { $set: { "slots.$[slot].paidBy": userId }, $inc: { paidSharesCount: indexes.length },
          $push: { participants: { userId, userName: user.name, slotIndexes: indexes, amountPaidInr: input.amountInr,
            razorpayOrderId: input.razorpayOrderId, razorpayPaymentId: input.razorpayPaymentId, status: "PAID", paidAt: now } },
        }, { session, new: true, arrayFilters: [{ "slot.index": { $in: indexes } }] });
        if (!claimed) throw new Error("Split slot claim changed during settlement");
        if (claimed.paidSharesCount === claimed.totalShares) {
          const event = await Event.findById(claimed.eventId).session(session);
          if (!event) throw new Error("Split room event missing");
          const updated = await Seat.updateMany({ _id: { $in: claimed.seatIds }, eventId: claimed.eventId, status: "LOCKED", splitRoomId: claimed._id, lockExpiresAt: { $gt: now } },
            { $set: { status: "BOOKED", lockExpiresAt: null } }, { session });
          if (updated.modifiedCount !== claimed.seatIds.length) throw new Error("Split room holds are no longer valid");
          const eventUpdate = await Event.updateOne({ _id: event._id, availableSeats: { $gte: claimed.totalShares } }, { $inc: { availableSeats: -claimed.totalShares } }, { session });
          if (eventUpdate.modifiedCount !== 1) throw new Error("Invalid event inventory");
          const secret = process.env.QR_TOKEN_SECRET;
          if (!secret) throw new Error("QR_TOKEN_SECRET is required");
          for (const participant of claimed.participants) {
            const bookingId = new Types.ObjectId();
            const labels = participant.slotIndexes.map((index) => claimed.seatLabels[index]);
            const paidSlots = participant.slotIndexes.map((index) => claimed.slots.find((slot) => slot.index === index));
            const hasTaxBreakdown = paidSlots.every((slot) => slot && slot.subtotalInr != null && slot.gstInr != null);
            const subtotalInr = hasTaxBreakdown ? paidSlots.reduce((sum, slot) => sum + (slot?.subtotalInr ?? 0), 0) : null;
            const gstInr = hasTaxBreakdown ? paidSlots.reduce((sum, slot) => sum + (slot?.gstInr ?? 0), 0) : null;
            const discountInr = paidSlots.reduce((sum, slot) => sum + (slot?.discountInr ?? 0), 0);
            const comboItems = paidSlots.flatMap((slot) => slot?.comboItems ?? []).reduce((items, item) => {
              const existing = items.find((entry) => entry.comboId === item.comboId);
              if (existing) existing.qty += item.qty; else items.push({ comboId: item.comboId, title: item.title, qty: item.qty, unitPriceInr: item.unitPriceInr });
              return items;
            }, [] as { comboId: string; title: string; qty: number; unitPriceInr: number }[]);
            const qrToken = jwt.sign({ bookingId: bookingId.toString(), eventId: event._id.toString(), seatLabels: labels,
              exp: Math.floor(event.eventDate.getTime() / 1000) + 86400 }, secret, { algorithm: "HS256" });
            await Booking.create([{ _id: bookingId, userId: participant.userId, eventId: claimed.eventId, splitRoomId: claimed._id,
              seatIds: participant.slotIndexes.map((index) => claimed.seatIds[index]), seatLabels: labels,
              totalAmountInr: participant.amountPaidInr, subtotalInr, gstInr, organizerValueInr: subtotalInr ?? participant.amountPaidInr, comboItems, discountInr, promoCode: claimed.promoCode, razorpayPaymentId: participant.razorpayPaymentId, qrToken }], { session });
            const account = await User.findById(participant.userId).select("email isGuest").session(session);
            if (account && !account.isGuest) await queueNotification({ key: `booking:${bookingId}`, recipient: account.email, type: "BOOKING_CONFIRMED", eventTitle: event.title }, session);
          }
          await SplitRoom.updateOne({ _id: claimed._id, status: "PENDING" }, { $set: { status: "COMPLETED" } }, { session });
        }
      }
      result = { paymentId: input.razorpayPaymentId, status, duplicate: false };
    });
    return result!;
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const duplicate = await PaymentRecord.findOne({ razorpayPaymentId: input.razorpayPaymentId }).lean();
      if (duplicate && (input.mode !== "wallet" || (String(duplicate.userId) === input.userId && String(duplicate.targetId) === input.target.targetId && duplicate.method === "WALLET"))) return { paymentId: duplicate.razorpayPaymentId, status: duplicate.status, duplicate: true };
    }
    throw error;
  } finally { await session.endSession(); }
}

export async function expireRoom(roomId: Types.ObjectId, now = new Date()): Promise<boolean> {
  const session = await mongoose.startSession();
  try {
    let expired = false;
    await session.withTransaction(async () => {
      const room = await SplitRoom.findOneAndUpdate({ _id: roomId, status: "PENDING", expiresAt: { $lte: now } }, { $set: { status: "EXPIRED", "participants.$[paid].status": "REFUND_PENDING" } },
        { new: true, session, arrayFilters: [{ "paid.status": "PAID" }] });
      if (!room) return;
      await Seat.updateMany({ splitRoomId: room._id, status: "LOCKED", lockExpiresAt: { $lte: now } },
        { $set: { status: "AVAILABLE", lockedBy: null, lockedPriceInr: null, lockExpiresAt: null, splitRoomId: null } }, { session });
      const walletPayments = await PaymentRecord.find({ targetId: room._id, status: "CAPTURED", method: "WALLET" }).session(session);
      const event = walletPayments.length ? await Event.findById(room.eventId).select("title").session(session) : null;
      for (const payment of walletPayments) {
        await applyWalletEntry({ userId: payment.userId, deltaPaise: payment.amountInr * 100, idempotencyKey: `expiry-refund:${payment.razorpayPaymentId}`, reason: "SPLIT_EXPIRY_REFUND", reference: String(room._id) }, session);
        payment.status = "REFUNDED"; payment.refundAmountPaise = payment.amountInr * 100; payment.refundId = `wallet:expiry:${payment._id}`; await payment.save({ session });
        await SplitRoom.updateOne({ _id: room._id }, { $set: { "participants.$[participant].status": "REFUNDED" } }, { session, arrayFilters: [{ "participant.razorpayPaymentId": payment.razorpayPaymentId }] });
        const account = await User.findById(payment.userId).select("email isGuest").session(session);
        if (event && account && !account.isGuest) await queueNotification({ key: `refund:${payment.razorpayPaymentId}`, recipient: account.email, type: "REFUND_PROCESSED", eventTitle: event.title }, session);
      }
      await PaymentRecord.updateMany({ targetId: room._id, status: "CAPTURED", method: { $ne: "WALLET" } }, { $set: { status: "REFUND_PENDING", nextRefundAt: now } }, { session });
      expired = true;
    });
    return expired;
  } finally { await session.endSession(); }
}
