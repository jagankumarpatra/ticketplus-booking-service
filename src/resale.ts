import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { Booking, Event, PaymentRecord, ResaleListing, User } from "./models.js";
import { HttpError } from "./errors.js";
import { applyWalletEntry } from "./wallet.js";
import { queueNotification } from "./notifications.js";

type ResalePayment = { userId: string; targetId: string; amountInr: number; razorpayOrderId: string; razorpayPaymentId: string; mode: "test" | "live" | "wallet" };

export async function validateResaleTarget(userId: string, listingId: string) {
  const buyer = await User.exists({ _id: userId, role: "USER", isGuest: false });
  if (!buyer) throw new HttpError(403, "A customer account is required");
  const listing = await ResaleListing.findOne({ _id: listingId, status: "ACTIVE", sellerId: { $ne: userId } }).lean();
  if (!listing) throw new HttpError(404, "Resale listing not found");
  const [booking, event] = await Promise.all([
    Booking.exists({ _id: listing.bookingId, userId: listing.sellerId, status: "RESALE_LISTED", checkedIn: { $ne: true } }),
    Event.findOne({ _id: listing.eventId, eventDate: { $gt: new Date() } }).select("eventDate").lean(),
  ]);
  if (!booking || !event) throw new HttpError(409, "Resale listing is no longer available");
  return { amountInr: listing.totalAmountInr, expiresAt: event.eventDate.toISOString(), serverNow: new Date().toISOString() };
}

export async function settleResalePayment(input: ResalePayment) {
  const prior = await PaymentRecord.findOne({ razorpayPaymentId: input.razorpayPaymentId }).lean();
  const matches = (payment: { userId: Types.ObjectId; targetId: Types.ObjectId; purpose: string; amountInr: number; razorpayOrderId: string; mode: string }) => String(payment.userId) === input.userId && String(payment.targetId) === input.targetId && payment.purpose === "RESALE_PURCHASE" && payment.amountInr === input.amountInr && payment.razorpayOrderId === input.razorpayOrderId && payment.mode === input.mode;
  if (prior) { if (!matches(prior)) throw new HttpError(409, "Payment already belongs to another purchase"); return { paymentId: prior.razorpayPaymentId, status: prior.status, duplicate: true }; }
  const session = await mongoose.startSession();
  try {
    let result: { paymentId: string; status: string; duplicate: boolean } | undefined;
    await session.withTransaction(async () => {
      const buyerId = new Types.ObjectId(input.userId), listingId = new Types.ObjectId(input.targetId), now = new Date();
      const listing = await ResaleListing.findById(listingId).session(session);
      const buyer = await User.findOne({ _id: buyerId, role: "USER", isGuest: false }).session(session);
      const seller = listing ? await User.findOne({ _id: listing.sellerId, role: "USER", isGuest: false }).session(session) : null;
      const booking = listing ? await Booking.findOne({ _id: listing.bookingId, userId: listing.sellerId, status: "RESALE_LISTED", checkedIn: { $ne: true } }).session(session) : null;
      const event = listing ? await Event.findOne({ _id: listing.eventId, eventDate: { $gt: now } }).session(session) : null;
      const eligible = !!listing && listing.status === "ACTIVE" && !!buyer && !!seller && !listing.sellerId.equals(buyerId) && !!booking && !!event && listing.totalAmountInr === input.amountInr && listing.priceInr <= (booking.subtotalInr ?? booking.totalAmountInr);
      if (input.mode === "wallet" && !eligible) throw new HttpError(409, "Resale listing is no longer available");
      const status = eligible ? "CAPTURED" : "REFUND_PENDING";
      await PaymentRecord.create([{ razorpayOrderId: input.razorpayOrderId, razorpayPaymentId: input.razorpayPaymentId, userId: buyerId, targetId: listingId, purpose: "RESALE_PURCHASE", amountInr: input.amountInr, mode: input.mode, method: input.mode === "wallet" ? "WALLET" : "RAZORPAY", status }], { session });
      if (eligible && listing && booking && event && buyer && seller) {
        if (input.mode === "wallet") await applyWalletEntry({ userId: buyerId, deltaPaise: -input.amountInr * 100, idempotencyKey: `payment:${input.razorpayPaymentId}`, reason: "RESALE_PURCHASE", reference: input.targetId }, session);
        await applyWalletEntry({ userId: listing.sellerId, deltaPaise: listing.priceInr * 100, idempotencyKey: `resale:${input.targetId}`, reason: "RESALE_SALE", reference: input.targetId }, session);
        const secret = process.env.QR_TOKEN_SECRET;
        if (!secret) throw new Error("QR_TOKEN_SECRET is required");
        booking.organizerValueInr ??= booking.subtotalInr ?? booking.totalAmountInr;
        booking.userId = buyerId; booking.status = "CONFIRMED"; booking.transferredFrom = null;
        booking.subtotalInr = listing.priceInr; booking.gstInr = listing.gstInr; booking.totalAmountInr = listing.totalAmountInr;
        booking.discountInr = 0; booking.promoCode = null;
        booking.razorpayPaymentId = input.razorpayPaymentId;
        booking.qrToken = jwt.sign({ bookingId: String(booking._id), eventId: String(event._id), seatLabels: booking.seatLabels, exp: Math.floor(event.eventDate.getTime() / 1000) + 86400 }, secret, { algorithm: "HS256", jwtid: randomUUID() });
        await booking.save({ session });
        listing.status = "SOLD"; listing.buyerId = buyerId; listing.paymentId = input.razorpayPaymentId; await listing.save({ session });
        await queueNotification({ key: `resale-booking:${listing._id}`, recipient: buyer.email, type: "BOOKING_CONFIRMED", eventTitle: event.title }, session);
        await queueNotification({ key: `resale-sold:${listing._id}`, recipient: seller.email, type: "RESALE_SOLD", eventTitle: event.title }, session);
      }
      result = { paymentId: input.razorpayPaymentId, status, duplicate: false };
    });
    return result!;
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const duplicate = await PaymentRecord.findOne({ razorpayPaymentId: input.razorpayPaymentId }).lean();
      if (duplicate && matches(duplicate)) return { paymentId: duplicate.razorpayPaymentId, status: duplicate.status, duplicate: true };
    }
    throw error;
  } finally { await session.endSession(); }
}
