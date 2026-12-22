import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Booking, Event, PaymentRecord, Seat, SoloHold, SplitRoom, User, WalletEntry } from "../src/models.js";
import { applyWalletEntry } from "../src/wallet.js";
import { settleSoloPayment } from "../src/solo-pay.service.js";
import { app } from "../src/app.js";
import { signUser } from "../src/auth.js";
import { expireRoom, settleSplitPayment } from "../src/split-pay.service.js";

describe("wallet ledger", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => { replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] }); await mongoose.connect(replica.getUri()); await WalletEntry.init(); }, 120_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); }, 30_000);
  it("preserves paise, deduplicates credits and refuses an overdraft", async () => {
    const user = await User.create({ name: "Wallet", email: "wallet@example.test", passwordHash: "test", role: "USER" });
    const session = await mongoose.startSession();
    const input = { userId: user._id, deltaPaise: 1010, idempotencyKey: "refund:test-1", reason: "REFUND", reference: "booking-1" };
    try {
      await session.withTransaction(async () => { expect(await applyWalletEntry(input, session)).toEqual({ balancePaise: 1010, duplicate: false }); });
      await session.withTransaction(async () => { expect(await applyWalletEntry(input, session)).toEqual({ balancePaise: 1010, duplicate: true }); });
      await expect(session.withTransaction(() => applyWalletEntry({ ...input, deltaPaise: 1000 }, session))).rejects.toThrow("already used");
      await expect(session.withTransaction(() => applyWalletEntry({ ...input, deltaPaise: -1011, idempotencyKey: "spend:test-1" }, session))).rejects.toThrow("Insufficient");
      expect((await User.findById(user._id))?.walletBalancePaise).toBe(1010);
      expect(await WalletEntry.countDocuments({ userId: user._id })).toBe(1);
    } finally { await session.endSession(); }
  }, 30_000);
  it("settles a held seat and wallet debit atomically, and does not debit twice", async () => {
    process.env.QR_TOKEN_SECRET = "wallet-test-qr-secret-at-least-32-characters";
    const user = await User.create({ name: "Wallet buyer", email: "buyer-wallet@example.test", passwordHash: "test", walletBalancePaise: 15000 });
    const event = await Event.create({ organizerId: new mongoose.Types.ObjectId(), title: "Wallet show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 1 });
    const expiresAt = new Date(Date.now() + 300000);
    const seat = await Seat.create({ eventId: event._id, row: "A", number: 1, basePriceInr: 100, status: "LOCKED", lockedBy: user._id, lockExpiresAt: expiresAt });
    const hold = await SoloHold.create({ userId: user._id, eventId: event._id, seatIds: [seat._id], seatLabels: ["A1"], totalAmountInr: 100, expiresAt });
    const paymentId = `wallet:solo:${hold._id}`;
    const input = { userId: String(user._id), targetId: String(hold._id), amountInr: 100, mode: "wallet" as const, razorpayOrderId: paymentId, razorpayPaymentId: paymentId };
    expect(await settleSoloPayment(input)).toMatchObject({ status: "CAPTURED", duplicate: false });
    expect(await settleSoloPayment(input)).toMatchObject({ status: "CAPTURED", duplicate: true });
    expect((await User.findById(user._id))?.walletBalancePaise).toBe(5000);
    expect(await WalletEntry.countDocuments({ userId: user._id, reason: "BOOKING" })).toBe(1);
    expect(await Booking.countDocuments({ userId: user._id })).toBe(1);
    expect((await Seat.findById(seat._id))?.status).toBe("BOOKED");
    expect((await PaymentRecord.findOne({ razorpayPaymentId: paymentId }))?.method).toBe("WALLET");
  }, 30_000);
  it("rolls back the wallet debit if a held seat cannot be booked", async () => {
    const user = await User.create({ name: "Rollback buyer", email: "rollback-wallet@example.test", passwordHash: "test", walletBalancePaise: 15000 });
    const event = await Event.create({ organizerId: new mongoose.Types.ObjectId(), title: "Rollback show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 1 });
    const expiresAt = new Date(Date.now() + 300000);
    const seat = await Seat.create({ eventId: event._id, row: "A", number: 1, basePriceInr: 100, status: "AVAILABLE" });
    const hold = await SoloHold.create({ userId: user._id, eventId: event._id, seatIds: [seat._id], seatLabels: ["A1"], totalAmountInr: 100, expiresAt });
    const paymentId = `wallet:solo:${hold._id}`;
    await expect(settleSoloPayment({ userId: String(user._id), targetId: String(hold._id), amountInr: 100, mode: "wallet", razorpayOrderId: paymentId, razorpayPaymentId: paymentId })).rejects.toThrow("Hold seats no longer match");
    expect((await User.findById(user._id))?.walletBalancePaise).toBe(15000);
    expect(await WalletEntry.countDocuments({ userId: user._id })).toBe(0);
    expect(await PaymentRecord.countDocuments({ razorpayPaymentId: paymentId })).toBe(0);
  }, 30_000);
  it("credits a wallet refund once when its owner cancels a booking", async () => {
    process.env.JWT_SECRET = "wallet-test-jwt-secret-at-least-32-characters";
    const user = await User.create({ name: "Refund buyer", email: "refund-wallet@example.test", passwordHash: "test" });
    const event = await Event.create({ organizerId: new mongoose.Types.ObjectId(), title: "Refund show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 3 * 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 101, totalSeats: 1, availableSeats: 0 });
    const seat = await Seat.create({ eventId: event._id, row: "A", number: 1, basePriceInr: 101, status: "BOOKED" });
    const booking = await Booking.create({ userId: user._id, eventId: event._id, seatIds: [seat._id], seatLabels: ["A1"], totalAmountInr: 101, razorpayPaymentId: "wallet-refund-source-payment", qrToken: "test" });
    await PaymentRecord.create({ razorpayOrderId: "wallet-refund-source-order", razorpayPaymentId: "wallet-refund-source-payment", userId: user._id, targetId: new mongoose.Types.ObjectId(), purpose: "SOLO_BOOKING", amountInr: 101, mode: "test", status: "CAPTURED" });
    const token = signUser({ id: String(user._id), role: "USER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const cancel = () => fetch(`http://127.0.0.1:${address.port}/api/bookings/${booking._id}/cancel`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ refundDestination: "WALLET" }) });
    try {
      const first = await cancel(); expect(first.status).toBe(200); expect(await first.json()).toMatchObject({ refundDestination: "WALLET", refundAmountPaise: 10100, alreadyCancelled: false });
      expect(await (await cancel()).json()).toMatchObject({ alreadyCancelled: true });
      expect((await User.findById(user._id))?.walletBalancePaise).toBe(10100);
      expect(await WalletEntry.countDocuments({ userId: user._id, reason: "REFUND" })).toBe(1);
      expect((await PaymentRecord.findOne({ razorpayPaymentId: "wallet-refund-source-payment" }))?.status).toBe("REFUNDED");
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("returns a wallet-funded split share once when the room expires", async () => {
    const user = await User.create({ name: "Split buyer", email: "split-wallet@example.test", passwordHash: "test", walletBalancePaise: 12000 });
    const event = await Event.create({ organizerId: new mongoose.Types.ObjectId(), title: "Split show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 2 });
    const roomId = new mongoose.Types.ObjectId(), expiresAt = new Date(Date.now() + 300000);
    const seats = await Seat.create([1, 2].map((number) => ({ eventId: event._id, row: "A", number, basePriceInr: 100, status: "LOCKED", splitRoomId: roomId, lockExpiresAt: expiresAt })));
    await SplitRoom.create({ _id: roomId, roomCode: "SPLIT-WALLET", eventId: event._id, leaderId: user._id, seatIds: seats.map((seat) => seat._id), seatLabels: ["A1", "A2"], totalAmountInr: 200, totalShares: 2, slots: [{ index: 0, amountInr: 100, isLeaderSlot: true }, { index: 1, amountInr: 100, isLeaderSlot: false }], participants: [], expiresAt });
    const payment = { userId: String(user._id), amountInr: 100, mode: "wallet" as const, razorpayOrderId: "wallet-split-order", razorpayPaymentId: "wallet-split-payment", target: { purpose: "SPLIT_SHARE" as const, targetId: String(roomId), slotIndexes: [0] } };
    expect(await settleSplitPayment(payment)).toMatchObject({ status: "CAPTURED", duplicate: false });
    expect(await settleSplitPayment(payment)).toMatchObject({ duplicate: true });
    expect((await User.findById(user._id))?.walletBalancePaise).toBe(2000);
    const past = new Date(Date.now() - 1000);
    await SplitRoom.updateOne({ _id: roomId }, { $set: { expiresAt: past } });
    await Seat.updateMany({ splitRoomId: roomId }, { $set: { lockExpiresAt: past } });
    expect(await expireRoom(roomId)).toBe(true);
    expect(await expireRoom(roomId)).toBe(false);
    expect((await User.findById(user._id))?.walletBalancePaise).toBe(12000);
    expect((await PaymentRecord.findOne({ razorpayPaymentId: payment.razorpayPaymentId }))?.status).toBe("REFUNDED");
    expect(await WalletEntry.countDocuments({ userId: user._id, reason: "SPLIT_EXPIRY_REFUND" })).toBe(1);
  }, 30_000);
  it("restricts wallet balance to its account owner", async () => {
    process.env.JWT_SECRET = "wallet-test-jwt-secret-at-least-32-characters";
    const user = await User.create({ name: "Owner", email: "wallet-owner@example.test", passwordHash: "test", walletBalancePaise: 9876 });
    const other = await User.create({ name: "Other", email: "wallet-other@example.test", passwordHash: "test", walletBalancePaise: 123 });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const get = (id: string) => fetch(`http://127.0.0.1:${address.port}/api/wallet`, { headers: { authorization: `Bearer ${signUser({ id, role: "USER", isGuest: false })}` } });
    try {
      expect(await (await get(String(user._id))).json()).toMatchObject({ balancePaise: 9876 });
      expect(await (await get(String(other._id))).json()).toMatchObject({ balancePaise: 123 });
      expect((await fetch(`http://127.0.0.1:${address.port}/api/wallet`)).status).toBe(401);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("issues tickets to both customers after wallet-funded split shares complete", async () => {
    process.env.QR_TOKEN_SECRET = "wallet-test-qr-secret-at-least-32-characters";
    const users = await User.create([{ name: "Leader", email: "wallet-leader@example.test", passwordHash: "test", walletBalancePaise: 10000 }, { name: "Member", email: "wallet-member@example.test", passwordHash: "test", walletBalancePaise: 10000 }]);
    const event = await Event.create({ organizerId: new mongoose.Types.ObjectId(), title: "Complete split", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 2 });
    const roomId = new mongoose.Types.ObjectId(), expiresAt = new Date(Date.now() + 300000);
    const seats = await Seat.create([1, 2].map((number) => ({ eventId: event._id, row: "A", number, basePriceInr: 100, status: "LOCKED", splitRoomId: roomId, lockExpiresAt: expiresAt })));
    await SplitRoom.create({ _id: roomId, roomCode: "SPLIT-WALLET2", eventId: event._id, leaderId: users[0]._id, seatIds: seats.map((seat) => seat._id), seatLabels: ["A1", "A2"], totalAmountInr: 200, totalShares: 2, slots: [{ index: 0, amountInr: 100, isLeaderSlot: true }, { index: 1, amountInr: 100, isLeaderSlot: false }], participants: [], expiresAt });
    for (let index = 0; index < 2; index++) {
      const paymentId = `wallet-complete-${index}`;
      await settleSplitPayment({ userId: String(users[index]._id), amountInr: 100, mode: "wallet", razorpayOrderId: paymentId, razorpayPaymentId: paymentId, target: { purpose: "SPLIT_SHARE", targetId: String(roomId), slotIndexes: [index] } });
    }
    expect((await SplitRoom.findById(roomId))?.status).toBe("COMPLETED");
    expect(await Booking.countDocuments({ splitRoomId: roomId })).toBe(2);
    expect(await Seat.countDocuments({ eventId: event._id, status: "BOOKED" })).toBe(2);
    expect((await Event.findById(event._id))?.availableSeats).toBe(0);
    expect((await User.findById(users[0]._id))?.walletBalancePaise).toBe(0);
    expect((await User.findById(users[1]._id))?.walletBalancePaise).toBe(0);
  }, 30_000);
});
