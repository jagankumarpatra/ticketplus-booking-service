import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../src/app.js";
import { signUser } from "../src/auth.js";
import { Booking, Event, NotificationOutbox, PaymentOrder, Seat, SoloHold, SplitRoom, User } from "../src/models.js";
import { settleSplitPayment } from "../src/split-pay.service.js";

describe("combo and promo checkout", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => { process.env.JWT_SECRET = "offers-test-jwt-secret-at-least-32-characters"; process.env.QR_TOKEN_SECRET = "offers-test-qr-secret-at-least-32-characters"; process.env.INTERNAL_SERVICE_TOKEN = "offers-internal-token"; replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] }); await mongoose.connect(replica.getUri()); }, 120_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); }, 30_000);
  it("freezes a solo discount and add-on before GST and keeps it after organizer edits", async () => {
    const organizer = new Types.ObjectId(), customer = await User.create({ name: "Offer buyer", email: "offers-buyer@example.test", passwordHash: "test" });
    const event = await Event.create({ organizerId: organizer, title: "Offer event", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 2 });
    const seats = await Seat.create([1, 2].map((number) => ({ eventId: event._id, row: "A", number, basePriceInr: 100, status: "AVAILABLE" })));
    const host = signUser({ id: String(organizer), role: "ORGANIZER", isGuest: false }), token = signUser({ id: String(customer._id), role: "USER", isGuest: false });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const request = (path: string, method: string, body: object, bearer?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : { "x-internal-service-token": "offers-internal-token" }) }, body: JSON.stringify(body) });
    const combo = { id: "meal", title: "Meal", priceInr: 50 }, promo = { code: "PAIR", type: "BOGO", value: 0, active: true };
    try {
      expect((await request(`/api/organizer/events/${event._id}/controls`, "PATCH", { combos: [combo], promos: [promo] }, host)).status).toBe(200);
      const listed = await (await fetch(`http://127.0.0.1:${address.port}/api/events`)).json() as { events: Record<string, unknown>[] };
      const publicEvent = listed.events.find((item) => item.id === String(event._id)); expect(publicEvent?.combos).toBeDefined(); expect(publicEvent).not.toHaveProperty("promos");
      const input = { eventId: String(event._id), seatIds: seats.map((seat) => String(seat._id)), comboItems: [{ comboId: "meal", qty: 1 }], promoCode: "PAIR" };
      expect((await request("/api/bookings/lock", "POST", { ...input, promoCode: "INVALID" }, token)).status).toBe(400);
      expect(await Seat.countDocuments({ eventId: event._id, status: "AVAILABLE" })).toBe(2);
      const response = await request("/api/bookings/lock", "POST", input, token); expect(response.status).toBe(200);
      const hold = await response.json() as { holdId: string; subtotalInr: number; gstInr: number; totalAmountInr: number; discountInr: number };
      expect(hold).toMatchObject({ subtotalInr: 150, gstInr: 27, totalAmountInr: 177, discountInr: 100 });
      expect((await request(`/api/organizer/events/${event._id}/controls`, "PATCH", { combos: [], promos: [] }, host)).status).toBe(200);
      expect(await SoloHold.findById(hold.holdId).lean()).toMatchObject({ totalAmountInr: 177, discountInr: 100, comboItems: [{ comboId: "meal", qty: 1, unitPriceInr: 50 }] });
      const target = { purpose: "SOLO_BOOKING", targetId: hold.holdId }, userId = String(customer._id);
      const validated = await request("/internal/payments/validate-target", "POST", { userId, target }); expect(await validated.json()).toMatchObject({ amountInr: 177 });
      await PaymentOrder.create({ razorpayOrderId: "offer-order", userId: customer._id, purpose: "SOLO_BOOKING", targetId: hold.holdId, slotIndexes: [], amountInr: 177, mode: "test", idempotencyKey: "offer-order-key" });
      const settled = await request("/internal/payments/settle", "POST", { razorpayOrderId: "offer-order", razorpayPaymentId: "offer-payment", userId, target, amountInr: 177, mode: "test" }); expect(settled.status).toBe(200);
      expect(await Booking.findOne({ razorpayPaymentId: "offer-payment" }).lean()).toMatchObject({ subtotalInr: 150, gstInr: 27, totalAmountInr: 177, discountInr: 100, comboItems: [{ comboId: "meal", qty: 1 }] });
      const analyticsUrl = `http://127.0.0.1:${address.port}/api/organizer/events/${event._id}/analytics`;
      const analytics = await fetch(analyticsUrl, { headers: { authorization: `Bearer ${host}` } }); expect(analytics.status).toBe(200); expect(await analytics.json()).toMatchObject({ activeTicketValueInr: 150 });
      expect((await fetch(analyticsUrl, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("allocates group add-ons and rounded tax across completed split tickets", async () => {
    const customers = await User.create([0, 1, 2].map((index) => ({ name: `Split ${index}`, email: `offers-split-${index}@example.test`, passwordHash: "test" })));
    const event = await Event.create({ organizerId: new Types.ObjectId(), title: "Group offers", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 3, basePriceInr: 100, totalSeats: 3, availableSeats: 3, combos: [{ id: "meal", title: "Meal", priceInr: 50 }], promos: [{ code: "PAIR", type: "BOGO", value: 0, active: true }] });
    const seats = await Seat.create([1, 2, 3].map((number) => ({ eventId: event._id, row: "A", number, basePriceInr: 100, status: "AVAILABLE" })));
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    try {
      const token = signUser({ id: String(customers[0]._id), role: "USER", isGuest: false });
      const response = await fetch(`http://127.0.0.1:${address.port}/api/splits`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ eventId: String(event._id), seatIds: seats.map((seat) => String(seat._id)), comboItems: [{ comboId: "meal", qty: 2 }], promoCode: "PAIR" }) });
      expect(response.status).toBe(201);
      const { roomCode } = await response.json() as { roomCode: string }, room = await SplitRoom.findOne({ roomCode }).lean();
      expect(room).toMatchObject({ subtotalInr: 300, gstInr: 54, totalAmountInr: 354, discountInr: 100 });
      expect(room?.slots.map((slot) => slot.amountInr)).toEqual([118, 118, 118]);
      for (let index = 0; index < 3; index++) await settleSplitPayment({ userId: String(customers[index]._id), amountInr: 118, mode: "test", razorpayOrderId: `offer-split-order-${index}`, razorpayPaymentId: `offer-split-payment-${index}`, target: { purpose: "SPLIT_SHARE", targetId: String(room!._id), slotIndexes: [index] } });
      const bookings = await Booking.find({ splitRoomId: room!._id }).lean();
      expect(bookings).toHaveLength(3);
      expect(bookings.reduce((sum, item) => sum + (item.gstInr ?? 0), 0)).toBe(54);
      expect(bookings.reduce((sum, item) => sum + (item.discountInr ?? 0), 0)).toBe(100);
      expect(bookings.flatMap((item) => item.comboItems ?? []).reduce((sum, item) => sum + item.qty, 0)).toBe(2);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("allows only the leader to queue one invitation per recipient", async () => {
    const users = await User.create([{ name: "Invite leader", email: "invite-leader@example.test", passwordHash: "test" }, { name: "Invite stranger", email: "invite-stranger@example.test", passwordHash: "test" }]);
    const event = await Event.create({ organizerId: new Types.ObjectId(), title: "Invite show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 1 });
    const room = await SplitRoom.create({ roomCode: "SPLIT-INVITE1", eventId: event._id, leaderId: users[0]._id, seatIds: [new Types.ObjectId()], seatLabels: ["A1"], totalAmountInr: 118, totalShares: 1, slots: [{ index: 0, amountInr: 118, isLeaderSlot: true }], participants: [], expiresAt: new Date(Date.now() + 300000) });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const post = (user: typeof users[number]) => fetch(`http://127.0.0.1:${address.port}/api/splits/${room.roomCode}/invite`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${signUser({ id: String(user._id), role: "USER", isGuest: false })}` }, body: JSON.stringify({ email: "friend@example.test" }) });
    try {
      expect((await post(users[1])).status).toBe(404);
      expect((await post(users[0])).status).toBe(200); expect((await post(users[0])).status).toBe(200);
      expect(await NotificationOutbox.countDocuments({ type: "SPLIT_INVITE", recipient: "friend@example.test" })).toBe(1);
      expect((await SplitRoom.findById(room._id))?.inviteCount).toBe(1);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
  it("restricts event telemetry to its organizer and returns aggregate data only", async () => {
    const organizer = new Types.ObjectId(), event = await Event.create({ organizerId: organizer, title: "Telemetry show", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 100, totalSeats: 1, availableSeats: 1 });
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const get = (id: Types.ObjectId) => fetch(`http://127.0.0.1:${address.port}/api/organizer/events/${event._id}/telemetry`, { headers: { authorization: `Bearer ${signUser({ id: String(id), role: "ORGANIZER", isGuest: false })}` } });
    try {
      expect((await get(new Types.ObjectId())).status).toBe(404);
      const response = await get(organizer); expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ activeHolds: 0, redisTtlMs: null, locks: [], settlements: [] });
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
});
