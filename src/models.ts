import { Schema, model } from "mongoose";

const userSchema = new Schema({
  name: { type: String, required: true }, email: { type: String, required: true, unique: true, lowercase: true },
  passwordHash: { type: String, required: true }, role: { type: String, enum: ["USER", "ORGANIZER"], default: "USER" },
  isGuest: { type: Boolean, default: false }, expiresAt: { type: Date, default: null },
}, { timestamps: true });
userSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const User = model("User", userSchema);

const bookingSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true }, eventId: { type: Schema.Types.ObjectId, required: true },
  splitRoomId: { type: Schema.Types.ObjectId, default: null }, seatIds: [{ type: Schema.Types.ObjectId }],
  seatLabels: [String], totalAmountInr: { type: Number, required: true }, razorpayPaymentId: { type: String, unique: true, sparse: true },
  qrToken: { type: String, required: true }, checkedIn: { type: Boolean, default: false }, checkedInAt: { type: Date, default: null },
  status: { type: String, enum: ["CONFIRMED", "CANCELLED"], default: "CONFIRMED" }, cancelledAt: { type: Date, default: null },
  refundAmountPaise: { type: Number, default: null },
}, { timestamps: true });
bookingSchema.index({ userId: 1, createdAt: -1 });
export const Booking = model("Booking", bookingSchema);

const soloHoldSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true }, eventId: { type: Schema.Types.ObjectId, required: true },
  seatIds: [{ type: Schema.Types.ObjectId, required: true }], seatLabels: [String], totalAmountInr: { type: Number, required: true },
  expiresAt: { type: Date, required: true }, status: { type: String, enum: ["PENDING", "COMPLETED", "EXPIRED"], default: "PENDING" },
}, { timestamps: true });
export const SoloHold = model("SoloHold", soloHoldSchema);

const paymentOrderSchema = new Schema({
  razorpayOrderId: { type: String, required: true, unique: true }, userId: { type: Schema.Types.ObjectId, required: true },
  purpose: { type: String, enum: ["SOLO_BOOKING", "SPLIT_SHARE"], required: true }, targetId: { type: Schema.Types.ObjectId, required: true },
  slotIndexes: [{ type: Number }], amountInr: { type: Number, required: true }, mode: { type: String, enum: ["test", "live"], required: true },
  idempotencyKey: { type: String, required: true, unique: true },
}, { timestamps: true });
export const PaymentOrder = model("PaymentOrder", paymentOrderSchema);

const splitSlotSchema = new Schema({
  index: { type: Number, required: true }, amountInr: { type: Number, required: true },
  isLeaderSlot: { type: Boolean, required: true }, paidBy: { type: Schema.Types.ObjectId, default: null },
}, { _id: false });
const participantSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true }, userName: { type: String, required: true },
  slotIndexes: [{ type: Number, required: true }], amountPaidInr: { type: Number, required: true },
  razorpayOrderId: { type: String, required: true }, razorpayPaymentId: { type: String, required: true },
  status: { type: String, enum: ["PAID", "REFUND_PENDING", "REFUNDED"], required: true }, paidAt: { type: Date, required: true },
}, { _id: false });
const splitRoomSchema = new Schema({
  roomCode: { type: String, required: true, unique: true }, eventId: { type: Schema.Types.ObjectId, required: true },
  leaderId: { type: Schema.Types.ObjectId, required: true }, seatIds: [{ type: Schema.Types.ObjectId, required: true }],
  seatLabels: [String], totalAmountInr: { type: Number, required: true }, totalShares: { type: Number, required: true },
  slots: [splitSlotSchema], participants: [participantSchema], paidSharesCount: { type: Number, default: 0 },
  status: { type: String, enum: ["PENDING", "COMPLETED", "EXPIRED"], default: "PENDING" },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });
export const SplitRoom = model("SplitRoom", splitRoomSchema);

const paymentRecordSchema = new Schema({
  razorpayOrderId: { type: String, required: true }, razorpayPaymentId: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, required: true }, targetId: { type: Schema.Types.ObjectId, required: true },
  purpose: { type: String, enum: ["SOLO_BOOKING", "SPLIT_SHARE"], required: true }, amountInr: { type: Number, required: true },
  mode: { type: String, enum: ["test", "live"], required: true },
  status: { type: String, enum: ["CAPTURED", "REFUND_PENDING", "REFUNDED"], required: true },
  refundAmountPaise: { type: Number, default: null },
  refundAttempts: { type: Number, default: 0 }, nextRefundAt: { type: Date, default: Date.now }, refundId: String,
}, { timestamps: true });
paymentRecordSchema.index({ status: 1, nextRefundAt: 1 });
export const PaymentRecord = model("PaymentRecord", paymentRecordSchema);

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
