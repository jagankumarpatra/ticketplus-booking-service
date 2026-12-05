import { Schema, model } from "mongoose";

export const Seat = model("Seat", new Schema({
  eventId: { type: Schema.Types.ObjectId, required: true, index: true },
  row: { type: String, required: true }, number: { type: Number, required: true },
  basePriceInr: { type: Number, required: true }, lockedPriceInr: Number,
  status: { type: String, enum: ["AVAILABLE", "LOCKED", "BOOKED"], default: "AVAILABLE" },
  lockedBy: Schema.Types.ObjectId, splitRoomId: Schema.Types.ObjectId, lockExpiresAt: Date,
}, { timestamps: true }));
Seat.schema.index({ eventId: 1, row: 1, number: 1 }, { unique: true });
Seat.schema.index({ eventId: 1, status: 1, lockExpiresAt: 1 });

export const Event = model("Event", new Schema({
  organizerId: { type: Schema.Types.ObjectId, required: true }, title: { type: String, required: true },
  venue: { type: String, required: true }, eventDate: { type: Date, required: true },
  basePriceInr: { type: Number, required: true }, currentMultiplier: { type: Number, default: 1 },
  totalSeats: { type: Number, required: true }, availableSeats: { type: Number, required: true },
}, { timestamps: true }));
