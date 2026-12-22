import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Booking, Event, PaymentRecord, ResaleListing, Seat, User, WalletEntry } from "../src/models.js";
import { settleResalePayment } from "../src/resale.js";
import { app } from "../src/app.js";
import { signUser } from "../src/auth.js";

describe("resale settlement", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => {
    process.env.QR_TOKEN_SECRET = "resale-test-qr-secret-at-least-32-characters";
    process.env.JWT_SECRET = "resale-test-jwt-secret-at-least-32-characters";
    process.env.INTERNAL_SERVICE_TOKEN = "resale-internal-test-token";
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] });
    await mongoose.connect(replica.getUri()); await Promise.all([ResaleListing.init(), PaymentRecord.init(), WalletEntry.init(), Booking.init()]);
  }, 120_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); }, 30_000);
  it("credits the seller once and sends a racing captured payment for refund", async () => {
    const users = await User.create([{ name: "Seller", email: "resale-seller@example.test", passwordHash: "test" }, { name: "Buyer one", email: "resale-one@example.test", passwordHash: "test" }, { name: "Buyer two", email: "resale-two@example.test", passwordHash: "test" }]);
    const event = await Event.create({ organizerId: new Types.ObjectId(), title: "Resale event", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 0 });
    const seat = await Seat.create({ eventId: event._id, row: "A", number: 1, basePriceInr: 100, status: "BOOKED" });
    const bookingId = new Types.ObjectId(), oldQr = jwt.sign({ bookingId: String(bookingId), eventId: String(event._id), seatLabels: ["A1"] }, process.env.QR_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "1d" });
    const booking = await Booking.create({ _id: bookingId, userId: users[0]._id, eventId: event._id, seatIds: [seat._id], seatLabels: ["A1"], subtotalInr: 100, gstInr: 18, totalAmountInr: 118, status: "RESALE_LISTED", razorpayPaymentId: "resale-original-payment", qrToken: oldQr });
    const listing = await ResaleListing.create({ bookingId: booking._id, eventId: event._id, sellerId: users[0]._id, priceInr: 100, gstInr: 18, totalAmountInr: 118 });
    const pay = (index: number) => settleResalePayment({ userId: String(users[index]._id), targetId: String(listing._id), amountInr: 118, razorpayOrderId: `resale-order-${index}`, razorpayPaymentId: `resale-payment-${index}`, mode: "test" });
    const result = await Promise.all([pay(1), pay(2)]);
    expect(result.map((item) => item.status).sort()).toEqual(["CAPTURED", "REFUND_PENDING"]);
    const winner = result.findIndex((item) => item.status === "CAPTURED") + 1;
    expect((await User.findById(users[0]._id))?.walletBalancePaise).toBe(10000);
    expect(await WalletEntry.countDocuments({ userId: users[0]._id, reason: "RESALE_SALE" })).toBe(1);
    const sold = await Booking.findById(bookingId); expect(String(sold?.userId)).toBe(String(users[winner]._id)); expect(sold?.qrToken).not.toBe(oldQr);
    expect(sold).toMatchObject({ status: "CONFIRMED", subtotalInr: 100, gstInr: 18, totalAmountInr: 118 });
    expect((await ResaleListing.findById(listing._id))?.status).toBe("SOLD");
    expect(await pay(winner)).toMatchObject({ status: "CAPTURED", duplicate: true });
    expect((await User.findById(users[0]._id))?.walletBalancePaise).toBe(10000);
  }, 30_000);
  it("caps listing price and transfers a wallet purchase atomically", async () => {
    const users = await User.create([{ name: "Wallet seller", email: "resale-wallet-seller@example.test", passwordHash: "test" }, { name: "Wallet buyer", email: "resale-wallet-buyer@example.test", passwordHash: "test", walletBalancePaise: 11700 }]);
    const organizer = new Types.ObjectId();
    const event = await Event.create({ organizerId: organizer, title: "Wallet resale", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 3 * 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 0 });
    const seat = await Seat.create({ eventId: event._id, row: "A", number: 1, basePriceInr: 100, status: "BOOKED" });
    const bookingId = new Types.ObjectId(), qrToken = jwt.sign({ bookingId: String(bookingId), eventId: String(event._id), seatLabels: ["A1"] }, process.env.QR_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "1d" });
    await Booking.create({ _id: bookingId, userId: users[0]._id, eventId: event._id, seatIds: [seat._id], seatLabels: ["A1"], subtotalInr: 100, gstInr: 18, totalAmountInr: 118, razorpayPaymentId: "resale-wallet-original", qrToken });
    await PaymentRecord.create({ razorpayOrderId: "resale-wallet-original-order", razorpayPaymentId: "resale-wallet-original", userId: users[0]._id, targetId: new Types.ObjectId(), purpose: "SOLO_BOOKING", amountInr: 118, mode: "test", status: "CAPTURED" });
    const sellerToken = signUser({ id: String(users[0]._id), role: "USER", isGuest: false }), buyerToken = signUser({ id: String(users[1]._id), role: "USER", isGuest: false }), hostToken = signUser({ id: String(organizer), role: "ORGANIZER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const post = (path: string, bearer: string, body: object) => fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
    try {
      expect((await post(`/api/bookings/${bookingId}/resale`, sellerToken, { priceInr: 101 })).status).toBe(400);
      const listed = await post(`/api/bookings/${bookingId}/resale`, sellerToken, { priceInr: 100 }); expect(listed.status).toBe(201);
      const { listingId } = await listed.json() as { listingId: string };
      expect((await post(`/api/bookings/${bookingId}/checkin`, hostToken, { qrToken })).status).toBe(409);
      expect((await post(`/api/bookings/${bookingId}/cancel`, sellerToken, {})).status).toBe(409);
      expect((await post(`/api/wallet/pay/resale/${listingId}`, buyerToken, {})).status).toBe(409);
      expect((await ResaleListing.findById(listingId))?.status).toBe("ACTIVE");
      expect((await User.findById(users[0]._id))?.walletBalancePaise).toBe(0);
      await User.updateOne({ _id: users[1]._id }, { $set: { walletBalancePaise: 11800 } });
      const paid = await post(`/api/wallet/pay/resale/${listingId}`, buyerToken, {}); expect(paid.status).toBe(200); expect(await paid.json()).toMatchObject({ status: "CAPTURED", duplicate: false });
      expect(await (await post(`/api/wallet/pay/resale/${listingId}`, buyerToken, {})).json()).toMatchObject({ duplicate: true });
      expect((await User.findById(users[0]._id))?.walletBalancePaise).toBe(10000);
      expect((await User.findById(users[1]._id))?.walletBalancePaise).toBe(0);
      expect(String((await Booking.findById(bookingId))?.userId)).toBe(String(users[1]._id));
      expect((await post(`/api/bookings/${bookingId}/checkin`, hostToken, { qrToken })).status).toBe(409);
      const cancelled = await post(`/api/bookings/${bookingId}/cancel`, buyerToken, {}); expect(cancelled.status).toBe(200);
      expect(await cancelled.json()).toMatchObject({ refundDestination: "WALLET", refundAmountPaise: 11800 });
      expect((await User.findById(users[1]._id))?.walletBalancePaise).toBe(11800);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("validates, records and settles a resale order through the internal payment API", async () => {
    const users = await User.create([{ name: "API seller", email: "resale-api-seller@example.test", passwordHash: "test" }, { name: "API buyer", email: "resale-api-buyer@example.test", passwordHash: "test" }]);
    const event = await Event.create({ organizerId: new Types.ObjectId(), title: "API resale", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 0 });
    const seat = await Seat.create({ eventId: event._id, row: "A", number: 1, basePriceInr: 100, status: "BOOKED" });
    const booking = await Booking.create({ userId: users[0]._id, eventId: event._id, seatIds: [seat._id], seatLabels: ["A1"], subtotalInr: 100, gstInr: 18, totalAmountInr: 118, status: "RESALE_LISTED", razorpayPaymentId: "resale-api-original", qrToken: "original" });
    const listing = await ResaleListing.create({ bookingId: booking._id, eventId: event._id, sellerId: users[0]._id, priceInr: 100, gstInr: 18, totalAmountInr: 118 });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const internal = (path: string, body: object) => fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-internal-service-token": "resale-internal-test-token" }, body: JSON.stringify(body) });
    const target = { purpose: "RESALE_PURCHASE", targetId: String(listing._id) }, userId = String(users[1]._id);
    try {
      const valid = await internal("/internal/payments/validate-target", { userId, target }); expect(valid.status).toBe(200); expect(await valid.json()).toMatchObject({ amountInr: 118, isGuest: false });
      const order = { razorpayOrderId: "resale-api-order", userId, target, amountInr: 118, mode: "test", idempotencyKey: "resale-api-key" };
      expect((await internal("/internal/payments/orders", order)).status).toBe(201);
      const payment = { razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: "resale-api-payment", userId, target, amountInr: 118, mode: "test" };
      const result = await internal("/internal/payments/settle", payment); expect(result.status).toBe(200); expect(await result.json()).toMatchObject({ status: "CAPTURED" });
      expect((await User.findById(users[0]._id))?.walletBalancePaise).toBe(10000);
      expect(String((await Booking.findById(booking._id))?.userId)).toBe(userId);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
});
