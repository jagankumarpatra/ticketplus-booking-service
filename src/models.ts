import { Schema, model } from "mongoose";

const userSchema = new Schema({
  name: { type: String, required: true }, email: { type: String, required: true, unique: true, lowercase: true },
  passwordHash: { type: String, required: true }, role: { type: String, enum: ["USER", "ORGANIZER"], default: "USER" },
  isGuest: { type: Boolean, default: false }, expiresAt: { type: Date, default: null },
}, { timestamps: true });
userSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const User = model("User", userSchema);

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
  description: { type: String, default: "" }, venue: { type: String, required: true }, city: { type: String, required: true },
  eventDate: { type: Date, required: true }, rowsCount: { type: Number, required: true }, seatsPerRow: { type: Number, required: true },
  basePriceInr: { type: Number, required: true }, currentMultiplier: { type: Number, default: 1 },
  totalSeats: { type: Number, required: true }, availableSeats: { type: Number, required: true },
}, { timestamps: true }));
