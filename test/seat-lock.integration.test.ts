import mongoose, { Types } from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError } from "../src/errors.js";
import { Booking, PaymentOrder, PaymentRecord, Seat, SplitRoom, User } from "../src/models.js";
import { lockSeats, runInTransaction } from "../src/seat-lock.service.js";
import { app } from "../src/app.js";
import { authResponseSchema, bookingListResponseSchema, checkInResponseSchema, createEventResponseSchema, createSplitResponseSchema, errorResponseSchema, eventListResponseSchema, lockResponseSchema, pendingRefundsResponseSchema, seatMapResponseSchema, settlementResponseSchema, splitRoomResponseSchema, sweepResponseSchema, validatePaymentTargetResponseSchema } from "@ticketplus/contracts";

describe("atomic seat locking", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] });
    await mongoose.connect(replica.getUri());
    await Promise.all([Booking.init(), PaymentOrder.init(), PaymentRecord.init(), Seat.init(), SplitRoom.init(), User.init()]);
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

  it("exposes authenticated event creation and returns one success and 49 HTTP conflicts", async () => {
    process.env.JWT_SECRET = "test-only-secret-at-least-32-characters";
    process.env.QR_TOKEN_SECRET = "different-test-qr-secret-at-least-32-chars";
    process.env.INTERNAL_SERVICE_TOKEN = "test-internal-token";
    const server = app.listen(0);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server did not listen");
    const url = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: unknown, token?: string) => fetch(url + path, {
      method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    try {
      const registration = await post("/api/auth/register", { name: "Host", email: "host@example.test", password: "password123", role: "ORGANIZER" });
      expect(registration.status).toBe(201);
      const { token: organizerToken } = authResponseSchema.parse(await registration.json());
      const attendee = await post("/api/auth/register", { name: "Attendee", email: "attendee@example.test", password: "password123", role: "USER" });
      const { token, user } = authResponseSchema.parse(await attendee.json());
      const eventResponse = await post("/api/events", { title: "Show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86_400_000).toISOString(), rowsCount: 1, seatsPerRow: 1, basePriceInr: 500 }, organizerToken);
      expect(eventResponse.status).toBe(201);
      const { event } = createEventResponseSchema.parse(await eventResponse.json());
      eventListResponseSchema.parse(await (await fetch(`${url}/api/events`)).json());
      const stressResponse = await post(`/api/events/${event.id}/stress-test`, {}, organizerToken);
      expect(stressResponse.status).toBe(200);
      expect(await stressResponse.json()).toMatchObject({ successes: 1, conflicts: 49 });
      const seatsResponse = await fetch(`${url}/api/events/${event.id}/seats`);
      const { seats } = seatMapResponseSchema.parse(await seatsResponse.json());
      expect(seats[0].status).toBe("AVAILABLE");
      expect((await post("/api/bookings/lock", { eventId: event.id, seatIds: [seats[0].id] }, organizerToken)).status).toBe(403);
      expect((await post("/api/splits", { eventId: event.id, seatIds: [seats[0].id] }, organizerToken)).status).toBe(403);
      const results = await Promise.all(Array.from({ length: 50 }, () => post("/api/bookings/lock", { eventId: event.id, seatIds: [seats[0].id] }, token)));
      expect(results.filter((result) => result.status === 200)).toHaveLength(1);
      expect(results.filter((result) => result.status === 409)).toHaveLength(49);
      lockResponseSchema.parse(await results.find((result) => result.status === 200)!.json());
      const bookingId = new Types.ObjectId();
      const qrToken = jwt.sign({ bookingId: bookingId.toString(), eventId: event.id, seatLabels: ["A1"] }, process.env.QR_TOKEN_SECRET, { algorithm: "HS256", expiresIn: "1d" });
      await Booking.create({ _id: bookingId, userId: user.id, eventId: event.id, seatIds: [seats[0].id], seatLabels: ["A1"], totalAmountInr: 500, qrToken });
      const scans = await Promise.all(Array.from({ length: 2 }, () => post(`/api/bookings/${bookingId}/checkin`, { qrToken }, organizerToken)));
      expect(scans.map((scan) => scan.status).sort()).toEqual([200, 409]);
      checkInResponseSchema.parse(await scans.find((scan) => scan.status === 200)!.json());
      errorResponseSchema.parse(await scans.find((scan) => scan.status === 409)!.json());
      bookingListResponseSchema.parse(await (await fetch(`${url}/api/bookings/me`, { headers: { authorization: `Bearer ${token}` } })).json());
      const groupEventResponse = await post("/api/events", { title: "Group show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86_400_000).toISOString(), rowsCount: 1, seatsPerRow: 3, basePriceInr: 333 }, organizerToken);
      const groupEvent = (await groupEventResponse.json() as { event: { id: string } }).event;
      const groupSeats = seatMapResponseSchema.parse(await (await fetch(`${url}/api/events/${groupEvent.id}/seats`)).json()).seats;
      const splitResponse = await post("/api/splits", { eventId: groupEvent.id, seatIds: groupSeats.map((seat) => seat.id) }, token);
      expect(splitResponse.status).toBe(201);
      const { roomCode } = createSplitResponseSchema.parse(await splitResponse.json());
      const roomAuthUrl = `${url}/internal/realtime/authorize?kind=split&id=${roomCode}&userId=${user.id}`;
      expect((await fetch(roomAuthUrl)).status).toBe(401);
      expect((await fetch(roomAuthUrl, { headers: { "x-internal-service-token": "test-internal-token" } })).status).toBe(200);
      const room = await SplitRoom.findOne({ roomCode }).lean();
      expect(room?.slots.map((slot) => slot.amountInr)).toEqual([393, 393, 393]);
      expect(await Seat.countDocuments({ eventId: groupEvent.id, splitRoomId: room?._id, status: "LOCKED" })).toBe(3);
      splitRoomResponseSchema.parse(await (await fetch(`${url}/api/splits/${roomCode}`, { headers: { authorization: `Bearer ${token}` } })).json());
      const guest1 = authResponseSchema.parse(await (await post("/api/auth/guest", {})).json());
      const guest2 = authResponseSchema.parse(await (await post("/api/auth/guest", {})).json());
      const internalPost = (path: string, body: unknown) => fetch(url + path, { method: "POST", headers: {
        "content-type": "application/json", "x-internal-service-token": "test-internal-token" }, body: JSON.stringify(body) });
      const target = (slotIndexes: number[]) => ({ purpose: "SPLIT_SHARE", targetId: room!._id.toString(), slotIndexes });
      expect((await post("/internal/payments/settle", {})).status).toBe(401);
      expect((await internalPost("/internal/payments/validate-target", { userId: guest1.user.id, target: target([0]) })).status).toBe(403);
      expect(validatePaymentTargetResponseSchema.parse(await (await internalPost("/internal/payments/validate-target", { userId: user.id, target: target([0]) })).json()).amountInr).toBe(393);
      for (const [paymentId, payerId, index] of [["leader-payment", user.id, 0], ["guest-payment-1", guest1.user.id, 1], ["guest-payment-2", guest2.user.id, 1], ["late-payment", guest2.user.id, 2]] as const) {
        await PaymentOrder.create({ razorpayOrderId: `order_${paymentId}`, userId: payerId, purpose: "SPLIT_SHARE", targetId: room!._id,
          slotIndexes: [index], amountInr: 393, mode: "test", idempotencyKey: `test-${paymentId}` });
      }
      const settle = (userId: string, paymentId: string, slot: number) => internalPost("/internal/payments/settle", {
        razorpayOrderId: `order_${paymentId}`, razorpayPaymentId: paymentId, userId, amountInr: 393, mode: "test", target: target([slot]),
      });
      expect(settlementResponseSchema.parse(await (await settle(user.id, "leader-payment", 0)).json())).toMatchObject({ status: "CAPTURED", duplicate: false });
      expect(await (await settle(user.id, "leader-payment", 0)).json()).toMatchObject({ status: "CAPTURED", duplicate: true });
      const race = await Promise.all([settle(guest1.user.id, "guest-payment-1", 1), settle(guest2.user.id, "guest-payment-2", 1)]);
      const statuses = await Promise.all(race.map(async (response) => (await response.json() as { status: string }).status));
      expect(statuses.sort()).toEqual(["CAPTURED", "REFUND_PENDING"]);
      await SplitRoom.updateOne({ _id: room!._id }, { $set: { expiresAt: new Date(0) } });
      await Seat.updateMany({ splitRoomId: room!._id }, { $set: { lockExpiresAt: new Date(0) } });
      const expired = splitRoomResponseSchema.parse(await (await fetch(`${url}/api/splits/${roomCode}`, { headers: { authorization: `Bearer ${token}` } })).json());
      expect(expired.status).toBe("EXPIRED");
      expect(await Seat.countDocuments({ eventId: groupEvent.id, status: "AVAILABLE" })).toBe(3);
      expect(await (await settle(guest2.user.id, "late-payment", 2)).json()).toMatchObject({ status: "REFUND_PENDING" });
      const pending = pendingRefundsResponseSchema.parse(await (await fetch(`${url}/internal/refunds/pending`, { headers: { "x-internal-service-token": "test-internal-token" } })).json());
      expect(pending.refunds.map((refund) => refund.paymentId)).toContain("leader-payment");
      expect((await internalPost("/internal/refunds/leader-payment/result", { success: true, refundId: "refund_1" })).status).toBe(200);
      const newRoomResponse = await post("/api/splits", { eventId: groupEvent.id, seatIds: groupSeats.slice(0, 2).map((seat) => seat.id) }, token);
      expect(newRoomResponse.status).toBe(201);
      const newRoomCode = (await newRoomResponse.json() as { roomCode: string }).roomCode;
      const newRoom = await SplitRoom.findOne({ roomCode: newRoomCode }).lean();
      for (const [paymentId, payerId, index] of [["new-leader", user.id, 0], ["last-slot-one", guest1.user.id, 1], ["last-slot-two", guest2.user.id, 1]] as const) {
        await PaymentOrder.create({ razorpayOrderId: `order_${paymentId}`, userId: payerId, purpose: "SPLIT_SHARE", targetId: newRoom!._id,
          slotIndexes: [index], amountInr: 393, mode: "test", idempotencyKey: `test-${paymentId}` });
      }
      const settleNew = (userId: string, paymentId: string, index: number) => internalPost("/internal/payments/settle", {
        razorpayOrderId: `order_${paymentId}`, razorpayPaymentId: paymentId, userId, amountInr: 393, mode: "test",
        target: { purpose: "SPLIT_SHARE", targetId: newRoom!._id.toString(), slotIndexes: [index] } });
      expect(await (await settleNew(user.id, "new-leader", 0)).json()).toMatchObject({ status: "CAPTURED" });
      const finalRace = await Promise.all([settleNew(guest1.user.id, "last-slot-one", 1), settleNew(guest2.user.id, "last-slot-two", 1)]);
      const finalStatuses = await Promise.all(finalRace.map(async (response) => (await response.json() as { status: string }).status));
      expect(finalStatuses.sort()).toEqual(["CAPTURED", "REFUND_PENDING"]);
      expect((await SplitRoom.findById(newRoom!._id))?.status).toBe("COMPLETED");
      expect(await Seat.countDocuments({ eventId: groupEvent.id, status: "BOOKED" })).toBe(2);
      expect(await Booking.countDocuments({ splitRoomId: newRoom!._id })).toBe(2);
      const splitBookings = await Booking.find({ splitRoomId: newRoom!._id }).lean();
      expect(splitBookings.reduce((sum, booking) => sum + (booking.subtotalInr ?? 0), 0)).toBe(666);
      expect(splitBookings.reduce((sum, booking) => sum + (booking.gstInr ?? 0), 0)).toBe(120);
      sweepResponseSchema.parse(await (await internalPost("/internal/sweep", {})).json());
      const soloLock = await post("/api/bookings/lock", { eventId: groupEvent.id, seatIds: [groupSeats[2].id] }, token);
      expect(soloLock.status).toBe(200);
      const { holdId } = await soloLock.json() as { holdId: string };
      const soloTarget = { purpose: "SOLO_BOOKING", targetId: holdId };
      const validation = await internalPost("/internal/payments/validate-target", { userId: user.id, target: soloTarget });
      expect(await validation.json()).toMatchObject({ amountInr: 393, isGuest: false });
      const order = { razorpayOrderId: "order_solo", userId: user.id, target: soloTarget, amountInr: 393, mode: "test", idempotencyKey: "solo_order_123" };
      expect((await internalPost("/internal/payments/orders", order)).status).toBe(201);
      expect((await internalPost("/internal/payments/orders", { ...order, amountInr: 1 })).status).toBe(409);
      const payment = { razorpayOrderId: "order_solo", razorpayPaymentId: "pay_solo", userId: user.id, amountInr: 393, mode: "test", target: soloTarget };
      const duplicates = await Promise.all(Array.from({ length: 2 }, () => internalPost("/internal/payments/settle", payment)));
      expect(duplicates.map((response) => response.status)).toEqual([200, 200]);
      const duplicateResults = await Promise.all(duplicates.map(async (response) => await response.json() as { status: string; duplicate: boolean }));
      expect(duplicateResults.map((result) => result.duplicate).sort()).toEqual([false, true]);
      expect(duplicateResults.every((result) => result.status === "CAPTURED")).toBe(true);
      expect(await Booking.countDocuments({ razorpayPaymentId: "pay_solo" })).toBe(1);
      expect(await Booking.findOne({ razorpayPaymentId: "pay_solo" }).lean()).toMatchObject({ subtotalInr: 333, gstInr: 60, totalAmountInr: 393 });
      const aiEvent = createEventResponseSchema.parse(await (await post("/api/events", { title: "AI show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86_400_000).toISOString(), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100 }, organizerToken)).json()).event;
      const aiSearch = await internalPost("/internal/ai/search-adjacent-seats", { eventId: aiEvent.id, count: 2, maxTotalInr: 236 });
      expect(aiSearch.status).toBe(200);
      const aiSeats = (await aiSearch.json() as { seats: { id: string }[]; totalAmountInr: number });
      expect(aiSeats.totalAmountInr).toBe(236); expect(aiSeats.seats).toHaveLength(2);
      expect((await internalPost("/internal/ai/create-split-hold", { userId: user.id, eventId: aiEvent.id, seatIds: [groupSeats[0].id] })).status).toBe(409);
      const aiHold = await internalPost("/internal/ai/create-split-hold", { userId: user.id, eventId: aiEvent.id, seatIds: aiSeats.seats.map((seat) => seat.id) });
      expect(aiHold.status).toBe(201);
      const aiRoom = await SplitRoom.findOne({ roomCode: createSplitResponseSchema.parse(await aiHold.json()).roomCode }).lean();
      expect(aiRoom?.leaderId.toString()).toBe(user.id);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 120_000);
});
