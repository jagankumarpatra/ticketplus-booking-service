import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Event, Seat, SoloHold, User, WaitlistEntry } from "../src/models.js";
import { offerNextWaitlist } from "../src/waitlist.js";

let replica: MongoMemoryReplSet;
beforeAll(async () => { replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] }); await mongoose.connect(replica.getUri()); await WaitlistEntry.init(); }, 120_000);
afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); }, 30_000);
it("offers available seats to the oldest waiting user at base price for five minutes", async () => {
  const owner = await User.create({ name: "First", email: "wait-first@example.test", passwordHash: "test", role: "USER" });
  const next = await User.create({ name: "Second", email: "wait-second@example.test", passwordHash: "test", role: "USER" });
  const event = await Event.create({ organizerId: owner._id, title: "Waitlist", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 2, basePriceInr: 100, totalSeats: 2, availableSeats: 2 });
  await Seat.create([{ eventId: event._id, row: "A", number: 1, basePriceInr: 100, status: "AVAILABLE" }, { eventId: event._id, row: "A", number: 2, basePriceInr: 100, status: "AVAILABLE" }]);
  const first = await WaitlistEntry.create({ eventId: event._id, userId: owner._id, requestedSeats: 2, status: "WAITING", createdAt: new Date("2020-01-01T00:00:00Z") });
  const second = await WaitlistEntry.create({ eventId: event._id, userId: next._id, requestedSeats: 1, status: "WAITING", createdAt: new Date("2020-01-02T00:00:00Z") });
  const now = new Date(); const offer = await offerNextWaitlist(event._id, now);
  expect(offer).toMatchObject({ entryId: first._id.toString(), userId: owner._id.toString(), expiresAt: new Date(now.getTime() + 300000).toISOString() });
  expect((await SoloHold.findById(offer?.holdId))?.totalAmountInr).toBe(236);
  expect(await SoloHold.findById(offer?.holdId).lean()).toMatchObject({ subtotalInr: 200, gstInr: 36, totalAmountInr: 236 });
  expect(await Seat.countDocuments({ eventId: event._id, status: "LOCKED", lockedBy: owner._id })).toBe(2);
  expect((await WaitlistEntry.findById(second._id))?.status).toBe("WAITING");
  expect(await offerNextWaitlist(event._id, now)).toBeNull();
}, 30_000);

it("does not offer one available seat twice when sweepers race", async () => {
  const first = await User.create({ name: "Race first", email: "wait-race-first@example.test", passwordHash: "test", role: "USER" });
  const second = await User.create({ name: "Race second", email: "wait-race-second@example.test", passwordHash: "test", role: "USER" });
  const event = await Event.create({ organizerId: first._id, title: "Race", venue: "Hall", city: "Pune", eventDate: new Date(Date.now() + 86400000), rowsCount: 1, seatsPerRow: 1, basePriceInr: 125, totalSeats: 1, availableSeats: 1 });
  await Seat.create({ eventId: event._id, row: "A", number: 1, basePriceInr: 125, status: "AVAILABLE" });
  await WaitlistEntry.create([{ eventId: event._id, userId: first._id, requestedSeats: 1, createdAt: new Date("2020-01-01T00:00:00Z") }, { eventId: event._id, userId: second._id, requestedSeats: 1, createdAt: new Date("2020-01-02T00:00:00Z") }]);
  await Promise.allSettled([offerNextWaitlist(event._id), offerNextWaitlist(event._id)]);
  expect(await WaitlistEntry.countDocuments({ eventId: event._id, status: "OFFERED" })).toBe(1);
  expect(await SoloHold.countDocuments({ eventId: event._id, status: "PENDING" })).toBe(1);
  expect((await WaitlistEntry.findOne({ eventId: event._id, status: "OFFERED" }))?.userId.toString()).toBe(first._id.toString());
}, 30_000);
