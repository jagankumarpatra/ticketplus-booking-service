import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../src/app.js";
import { signUser } from "../src/auth.js";
import { Booking, Event, PaymentRecord, Seat, TicketTransfer, User, WalletEntry } from "../src/models.js";
import { lockSeats, runInTransaction } from "../src/seat-lock.service.js";
import { tierMultiplier } from "../src/pricing.js";

describe("booking cancellation and check-in", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => { process.env.JWT_SECRET = "test-jwt-secret-at-least-32-characters"; process.env.QR_TOKEN_SECRET = "different-test-qr-secret-32-characters"; process.env.INTERNAL_SERVICE_TOKEN = "test-internal-token"; replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] }); await mongoose.connect(replica.getUri()); }, 120_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); }, 30_000);
  it("transfers a ticket with a new QR and credits the recipient if they cancel", async () => {
    const sender = await User.create({ name: "Gift sender", email: "gift-sender@example.test", passwordHash: "test" });
    const recipient = await User.create({ name: "Gift recipient", email: "gift-recipient@example.test", passwordHash: "test" });
    const organizer = new Types.ObjectId(), eventId = new Types.ObjectId(), bookingId = new Types.ObjectId(), seatId = new Types.ObjectId();
    await Event.create({ _id: eventId, organizerId: organizer, title: "Gift event", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 3 * 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 101, totalSeats: 1, availableSeats: 0 });
    await Seat.create({ _id: seatId, eventId, row: "A", number: 1, basePriceInr: 101, status: "BOOKED" });
    const oldQr = jwt.sign({ bookingId: String(bookingId), eventId: String(eventId), seatLabels: ["A1"] }, process.env.QR_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "1d" });
    await Booking.create({ _id: bookingId, userId: sender._id, eventId, seatIds: [seatId], seatLabels: ["A1"], totalAmountInr: 101, razorpayPaymentId: "gift-source-payment", qrToken: oldQr });
    await PaymentRecord.create({ razorpayOrderId: "gift-source-order", razorpayPaymentId: "gift-source-payment", userId: sender._id, targetId: new Types.ObjectId(), purpose: "SOLO_BOOKING", amountInr: 101, mode: "test", status: "CAPTURED" });
    const senderToken = signUser({ id: String(sender._id), role: "USER", isGuest: false }), recipientToken = signUser({ id: String(recipient._id), role: "USER", isGuest: false }), organizerToken = signUser({ id: String(organizer), role: "ORGANIZER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const post = (path: string, bearer: string, body: object) => fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
    try {
      expect((await post(`/api/bookings/${bookingId}/transfer`, recipientToken, { email: recipient.email })).status).toBe(404);
      expect((await post(`/api/bookings/${bookingId}/transfer`, senderToken, { email: "missing@example.test" })).status).toBe(404);
      expect((await post(`/api/bookings/${bookingId}/transfer`, senderToken, { email: recipient.email })).status).toBe(200);
      const transferred = await Booking.findById(bookingId); expect(String(transferred?.userId)).toBe(String(recipient._id)); expect(transferred?.qrToken).not.toBe(oldQr);
      expect(await TicketTransfer.countDocuments({ bookingId })).toBe(1);
      expect((await post(`/api/bookings/${bookingId}/checkin`, organizerToken, { qrToken: oldQr })).status).toBe(409);
      expect((await post(`/api/bookings/${bookingId}/cancel`, senderToken, {})).status).toBe(404);
      const response = await post(`/api/bookings/${bookingId}/cancel`, recipientToken, { refundDestination: "SOURCE" }); expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ refundDestination: "WALLET", refundAmountPaise: 10100 });
      expect((await User.findById(recipient._id))?.walletBalancePaise).toBe(10100);
      expect((await User.findById(sender._id))?.walletBalancePaise).toBe(0);
      expect(await WalletEntry.countDocuments({ userId: recipient._id, reason: "REFUND" })).toBe(1);
      expect((await PaymentRecord.findOne({ razorpayPaymentId: "gift-source-payment" }))?.status).toBe("REFUNDED");
      const history = async (bearer: string) => (await fetch(`http://127.0.0.1:${address.port}/api/bookings/me`, { headers: { authorization: `Bearer ${bearer}` } })).json() as Promise<{ refunds: { paymentId: string }[] }>;
      expect((await history(recipientToken)).refunds.map((item) => item.paymentId)).toContain("gift-source-payment");
      expect((await history(senderToken)).refunds.map((item) => item.paymentId)).not.toContain("gift-source-payment");
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("allows only the event organizer to cancel an attendee booking and queues its refund once", async () => {
    const owner = new Types.ObjectId(), organizer = new Types.ObjectId(), eventId = new Types.ObjectId(), bookingId = new Types.ObjectId(), seatId = new Types.ObjectId();
    await Event.create({ _id: eventId, organizerId: organizer, title: "Organizer cancel", venue: "Test", city: "Pune", eventDate: new Date(Date.now() + 3 * 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 101, totalSeats: 1, availableSeats: 0 });
    await Seat.create({ _id: seatId, eventId, row: "A", number: 1, basePriceInr: 101, status: "BOOKED" });
    await Booking.create({ _id: bookingId, userId: owner, eventId, seatIds: [seatId], seatLabels: ["A1"], totalAmountInr: 101, razorpayPaymentId: "organizer-cancel-payment", qrToken: "test-qr" });
    await PaymentRecord.create({ razorpayOrderId: "organizer-cancel-order", razorpayPaymentId: "organizer-cancel-payment", userId: owner, targetId: new Types.ObjectId(), purpose: "SOLO_BOOKING", amountInr: 101, mode: "test", status: "CAPTURED" });
    const host = signUser({ id: String(organizer), role: "ORGANIZER", isGuest: false }), stranger = signUser({ id: String(new Types.ObjectId()), role: "ORGANIZER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const url = `http://127.0.0.1:${address.port}/api/organizer/bookings/${bookingId}/cancel`;
    const post = (token: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}" });
    try {
      expect((await post(stranger)).status).toBe(404);
      const response = await post(host); expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ status: "CANCELLED", refundAmountPaise: 10100, alreadyCancelled: false });
      expect(await (await post(host)).json()).toMatchObject({ alreadyCancelled: true });
      expect((await PaymentRecord.findOne({ razorpayPaymentId: "organizer-cancel-payment" }))?.status).toBe("REFUND_PENDING");
      expect((await Event.findById(eventId))?.availableSeats).toBe(1);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("lets only the organizer block available seats and change prices without altering held prices", async () => {
    const organizer = new Types.ObjectId(), eventId = new Types.ObjectId(), availableId = new Types.ObjectId(), heldId = new Types.ObjectId();
    await Event.create({ _id: eventId, organizerId: organizer, title: "Controls", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 2 });
    await Seat.create([{ _id: availableId, eventId, row: "A", number: 1, basePriceInr: 100, status: "AVAILABLE" }, { _id: heldId, eventId, row: "A", number: 2, basePriceInr: 100, lockedPriceInr: 100, status: "LOCKED", lockExpiresAt: new Date(Date.now() + 300000) }]);
    const host = signUser({ id: String(organizer), role: "ORGANIZER", isGuest: false }), stranger = signUser({ id: String(new Types.ObjectId()), role: "ORGANIZER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const change = (bearer: string, body: object) => fetch(`http://127.0.0.1:${address.port}/api/organizer/events/${eventId}/controls`, { method: "PATCH", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
    try {
      expect((await change(stranger, { blockSeatIds: [String(availableId)] })).status).toBe(404);
      expect((await change(host, { blockSeatIds: [String(heldId)] })).status).toBe(409);
      expect((await change(host, { blockSeatIds: [String(availableId)], basePriceInr: 200 })).status).toBe(200);
      expect((await Seat.findById(availableId))?.blocked).toBe(true);
      expect((await Seat.findById(heldId))?.lockedPriceInr).toBe(100);
      const session = await mongoose.startSession();
      try { await expect(runInTransaction(session, () => lockSeats({ eventId, seatIds: [availableId], userId: new Types.ObjectId(), multiplier: 1, expiresAt: new Date(Date.now() + 300000), session }))).rejects.toThrow(); }
      finally { await session.endSession(); }
      expect((await Event.findById(eventId))?.availableSeats).toBe(1);
      expect((await change(host, { unblockSeatIds: [String(availableId)] })).status).toBe(200);
      expect((await Event.findById(eventId))?.availableSeats).toBe(2);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("uses sold seats for pricing tiers and preserves a previously held price", async () => {
    const event = await Event.create({ organizerId: new Types.ObjectId(), title: "Tier pricing", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 2, autoPricingTiers: [{ minSoldPct: 0, maxSoldPct: 50, multiplier: 0.85 }, { minSoldPct: 50, maxSoldPct: 100, multiplier: 1.15 }] });
    const seats = await Seat.create([{ eventId: event._id, row: "A", number: 1, basePriceInr: 100, status: "AVAILABLE" }, { eventId: event._id, row: "A", number: 2, basePriceInr: 100, status: "AVAILABLE" }]);
    const session = await mongoose.startSession();
    try {
      await runInTransaction(session, async () => {
        const snapshot = await Event.findById(event._id).session(session); if (!snapshot) throw new Error("Missing event");
        await lockSeats({ eventId: event._id, seatIds: [seats[0]._id], userId: new Types.ObjectId(), multiplier: await tierMultiplier(snapshot, session), expiresAt: new Date(Date.now() + 300000), session });
      });
      expect((await Seat.findById(seats[0]._id))?.lockedPriceInr).toBe(85);
      await Seat.updateOne({ _id: seats[1]._id }, { $set: { status: "BOOKED" } });
      expect(await tierMultiplier(event)).toBe(1.15);
      expect((await Seat.findById(seats[0]._id))?.lockedPriceInr).toBe(85);
    } finally { await session.endSession(); }
  }, 30_000);
  it("rejects gaps in organizer pricing tiers and accepts a complete schedule", async () => {
    const organizer = new Types.ObjectId();
    const event = await Event.create({ organizerId: organizer, title: "Tier controls", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 1 });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const token = signUser({ id: String(organizer), role: "ORGANIZER", isGuest: false });
    const change = (autoPricingTiers: object[]) => fetch(`http://127.0.0.1:${address.port}/api/organizer/events/${event._id}/controls`, { method: "PATCH", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ autoPricingTiers }) });
    try {
      expect((await change([{ minSoldPct: 0, maxSoldPct: 20, multiplier: 0.85 }, { minSoldPct: 21, maxSoldPct: 100, multiplier: 1 }])).status).toBe(400);
      expect((await change([{ minSoldPct: 0, maxSoldPct: 20, multiplier: 0.85 }, { minSoldPct: 20, maxSoldPct: 100, multiplier: 1.15 }])).status).toBe(200);
      expect((await Event.findById(event._id))?.autoPricingTiers).toHaveLength(2);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("keeps both independent holds valid when tier calculations race", async () => {
    const event = await Event.create({ organizerId: new Types.ObjectId(), title: "Tier concurrency", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 2, autoPricingTiers: [{ minSoldPct: 0, maxSoldPct: 100, multiplier: 0.85 }] });
    const seats = await Seat.create([1, 2].map((number) => ({ eventId: event._id, row: "A", number, basePriceInr: 100, status: "AVAILABLE" })));
    await Promise.all(seats.map(async (seat) => {
      const session = await mongoose.startSession();
      try { await runInTransaction(session, async () => { const snapshot = await Event.findById(event._id).session(session); if (!snapshot) throw new Error("Missing event"); await lockSeats({ eventId: event._id, seatIds: [seat._id], userId: new Types.ObjectId(), multiplier: await tierMultiplier(snapshot, session), expiresAt: new Date(Date.now() + 300000), session }); }); }
      finally { await session.endSession(); }
    }));
    expect(await Seat.countDocuments({ eventId: event._id, status: "LOCKED", lockedPriceInr: 85 })).toBe(2);
  }, 30_000);
  it("preserves event details in the owner's wallet after the event begins", async () => {
    const owner = new Types.ObjectId(), eventId = new Types.ObjectId();
    const eventDate = new Date(Date.now() - 60_000);
    await Event.create({ _id: eventId, organizerId: new Types.ObjectId(), title: "Show in progress", venue: "Main Hall", city: "Pune", eventDate, rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 0 });
    const booking = await Booking.create({ userId: owner, eventId, seatIds: [new Types.ObjectId()], seatLabels: ["A1"], totalAmountInr: 100, qrToken: "test-qr" });
    const token = signUser({ id: String(owner), role: "USER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/bookings/me`, { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ bookings: [{ eventId: String(eventId), event: { title: "Show in progress", venue: "Main Hall", city: "Pune", eventDate: eventDate.toISOString() } }] });
      const receiptUrl = `http://127.0.0.1:${address.port}/internal/bookings/${booking._id}/receipt`;
      expect((await fetch(`${receiptUrl}?userId=${owner}`)).status).toBe(401);
      expect((await fetch(`${receiptUrl}?userId=${new Types.ObjectId()}`, { headers: { "x-internal-service-token": "test-internal-token" } })).status).toBe(404);
      const receipt = await fetch(`${receiptUrl}?userId=${owner}`, { headers: { "x-internal-service-token": "test-internal-token" } });
      expect(receipt.status).toBe(200); expect(await receipt.json()).toMatchObject({ bookingId: String(booking._id), qrToken: "test-qr" });
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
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
