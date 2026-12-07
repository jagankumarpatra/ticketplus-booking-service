import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../src/app.js";
import { signUser } from "../src/auth.js";
import { Booking, Event, PaymentRecord, Seat } from "../src/models.js";

describe("booking cancellation and check-in", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => { process.env.JWT_SECRET = "test-jwt-secret-at-least-32-characters"; process.env.QR_TOKEN_SECRET = "different-test-qr-secret-32-characters"; replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] }); await mongoose.connect(replica.getUri()); }, 120_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); }, 30_000);
  it("restricts cancellation to the owner, releases the seat once, queues the refund and rejects its QR", async () => {
    const owner = new Types.ObjectId(), organizer = new Types.ObjectId(), eventId = new Types.ObjectId(), bookingId = new Types.ObjectId(), seatId = new Types.ObjectId();
    await Event.create({ _id: eventId, organizerId: organizer, title: "Cancellation test", venue: "Test", city: "Test", eventDate: new Date(Date.now() + 3 * 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 101, totalSeats: 1, availableSeats: 0 });
    await Seat.create({ _id: seatId, eventId, row: "A", number: 1, basePriceInr: 101, lockedPriceInr: 101, status: "BOOKED" });
    const qrToken = jwt.sign({ bookingId: String(bookingId), eventId: String(eventId), seatLabels: ["A1"] }, process.env.QR_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "1d" });
    await Booking.create({ _id: bookingId, userId: owner, eventId, seatIds: [seatId], seatLabels: ["A1"], totalAmountInr: 101, razorpayPaymentId: "cancel-test-payment", qrToken });
    await PaymentRecord.create({ razorpayOrderId: "cancel-test-order", razorpayPaymentId: "cancel-test-payment", userId: owner, targetId: new Types.ObjectId(), purpose: "SOLO_BOOKING", amountInr: 101, mode: "test", status: "CAPTURED" });
    const token = signUser({ id: String(owner), role: "USER", isGuest: false }), other = signUser({ id: String(new Types.ObjectId()), role: "USER", isGuest: false }), host = signUser({ id: String(organizer), role: "ORGANIZER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const url = `http://127.0.0.1:${address.port}`;
    const post = (path: string, bearer: string, body: object = {}) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
    try {
      expect((await post(`/api/bookings/${bookingId}/cancel`, other)).status).toBe(404);
      const first = await post(`/api/bookings/${bookingId}/cancel`, token); expect(first.status).toBe(200); expect(await first.json()).toMatchObject({ status: "CANCELLED", refundAmountPaise: 10100, alreadyCancelled: false });
      const repeat = await post(`/api/bookings/${bookingId}/cancel`, token); expect(await repeat.json()).toMatchObject({ alreadyCancelled: true });
      expect((await Event.findById(eventId))?.availableSeats).toBe(1);
      expect((await Seat.findById(seatId))?.status).toBe("AVAILABLE");
      expect(await PaymentRecord.findOne({ razorpayPaymentId: "cancel-test-payment" }).lean()).toMatchObject({ status: "REFUND_PENDING", refundAmountPaise: 10100 });
      const scan = await post(`/api/bookings/${bookingId}/checkin`, host, { qrToken }); expect(scan.status).toBe(409); expect(await scan.json()).toMatchObject({ message: "Ticket was cancelled" });
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("cancels one split participant without releasing another participant's seat or refunding their payment", async () => {
    const owner = new Types.ObjectId(), other = new Types.ObjectId(), eventId = new Types.ObjectId(), roomId = new Types.ObjectId();
    const firstSeat = new Types.ObjectId(), secondSeat = new Types.ObjectId(), bookingId = new Types.ObjectId(), otherBookingId = new Types.ObjectId();
    await Event.create({ _id: eventId, organizerId: new Types.ObjectId(), title: "Split cancellation", venue: "Test", city: "Test", eventDate: new Date(Date.now() + 3 * 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 0 });
    await Seat.create([{ _id: firstSeat, eventId, row: "A", number: 1, basePriceInr: 100, status: "BOOKED", splitRoomId: roomId }, { _id: secondSeat, eventId, row: "A", number: 2, basePriceInr: 100, status: "BOOKED", splitRoomId: roomId }]);
    await Booking.create([{ _id: bookingId, userId: owner, eventId, splitRoomId: roomId, seatIds: [firstSeat], seatLabels: ["A1"], totalAmountInr: 100, razorpayPaymentId: "split-cancel-payment-1", qrToken: "first" }, { _id: otherBookingId, userId: other, eventId, splitRoomId: roomId, seatIds: [secondSeat], seatLabels: ["A2"], totalAmountInr: 100, razorpayPaymentId: "split-cancel-payment-2", qrToken: "second" }]);
    await PaymentRecord.create([{ razorpayOrderId: "split-cancel-order-1", razorpayPaymentId: "split-cancel-payment-1", userId: owner, targetId: roomId, purpose: "SPLIT_SHARE", amountInr: 100, mode: "test", status: "CAPTURED" }, { razorpayOrderId: "split-cancel-order-2", razorpayPaymentId: "split-cancel-payment-2", userId: other, targetId: roomId, purpose: "SPLIT_SHARE", amountInr: 100, mode: "test", status: "CAPTURED" }]);
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    try {
      const token = signUser({ id: String(owner), role: "USER", isGuest: false });
      const response = await fetch(`http://127.0.0.1:${address.port}/api/bookings/${bookingId}/cancel`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}" });
      expect(response.status).toBe(200);
      expect((await Event.findById(eventId))?.availableSeats).toBe(1);
      expect((await Seat.findById(firstSeat))?.status).toBe("AVAILABLE");
      expect((await Seat.findById(secondSeat))?.status).toBe("BOOKED");
      expect((await Booking.findById(otherBookingId))?.status).toBe("CONFIRMED");
      expect((await PaymentRecord.findOne({ razorpayPaymentId: "split-cancel-payment-1" }))?.status).toBe("REFUND_PENDING");
      expect((await PaymentRecord.findOne({ razorpayPaymentId: "split-cancel-payment-2" }))?.status).toBe("CAPTURED");
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
});
