import { Schema, model } from "mongoose";

const userSchema = new Schema({
  name: { type: String, required: true }, email: { type: String, required: true, unique: true, lowercase: true },
  passwordHash: { type: String, required: true }, role: { type: String, enum: ["USER", "ORGANIZER"], default: "USER" },
  isGuest: { type: Boolean, default: false }, expiresAt: { type: Date, default: null },
  googleId: { type: String, default: null },
  walletBalancePaise: { type: Number, default: 0, min: 0 },
}, { timestamps: true });
userSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
userSchema.index({ googleId: 1 }, { unique: true, partialFilterExpression: { googleId: { $type: "string" } } });
export const User = model("User", userSchema);

const walletEntrySchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true, index: true },
  idempotencyKey: { type: String, required: true, unique: true },
  deltaPaise: { type: Number, required: true }, balancePaise: { type: Number, required: true },
  reason: { type: String, required: true }, reference: { type: String, required: true },
}, { timestamps: true });
export const WalletEntry = model("WalletEntry", walletEntrySchema);

const notificationSchema = new Schema({
  key: { type: String, required: true, unique: true }, recipient: { type: String, required: true },
  type: { type: String, enum: ["BOOKING_CONFIRMED", "BOOKING_CANCELLED", "GIFT_RECEIVED", "RESALE_SOLD", "REFUND_PROCESSED", "WAITLIST_OFFERED", "SPLIT_INVITE"], required: true },
  eventTitle: { type: String, required: true }, linkPath: { type: String, default: "/my-tickets" },
  status: { type: String, enum: ["PENDING", "LEASED", "SENT", "REVIEW", "EXPIRED"], default: "PENDING" }, attempts: { type: Number, default: 0 },
  firstAttemptAt: { type: Date, default: null }, nextAttemptAt: { type: Date, default: Date.now }, providerId: { type: String, default: null },
  leaseToken: { type: String, default: null }, leaseExpiresAt: { type: Date, default: null },
  validUntil: { type: Date, default: null },
}, { timestamps: true });
notificationSchema.index({ status: 1, nextAttemptAt: 1 });
export const NotificationOutbox = model("NotificationOutbox", notificationSchema);

const comboItemSchema = new Schema({ comboId: { type: String, required: true }, title: { type: String, required: true }, qty: { type: Number, required: true }, unitPriceInr: { type: Number, required: true } }, { _id: false });
const bookingSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true }, eventId: { type: Schema.Types.ObjectId, required: true },
  splitRoomId: { type: Schema.Types.ObjectId, default: null }, seatIds: [{ type: Schema.Types.ObjectId }],
  seatLabels: [String], totalAmountInr: { type: Number, required: true }, razorpayPaymentId: { type: String, unique: true, sparse: true },
  subtotalInr: { type: Number, default: null }, gstInr: { type: Number, default: null },
  organizerValueInr: { type: Number, default: null },
  comboItems: { type: [comboItemSchema], default: [] }, discountInr: { type: Number, default: 0 }, promoCode: { type: String, default: null },
  qrToken: { type: String, required: true }, checkedIn: { type: Boolean, default: false }, checkedInAt: { type: Date, default: null },
  status: { type: String, enum: ["CONFIRMED", "CANCELLED", "RESALE_LISTED"], default: "CONFIRMED" }, cancelledAt: { type: Date, default: null },
  refundAmountPaise: { type: Number, default: null },
  refundDestination: { type: String, enum: ["SOURCE", "WALLET"], default: null },
  transferredFrom: { type: Schema.Types.ObjectId, default: null },
}, { timestamps: true });
bookingSchema.index({ userId: 1, createdAt: -1 });
export const Booking = model("Booking", bookingSchema);

const ticketTransferSchema = new Schema({
  bookingId: { type: Schema.Types.ObjectId, required: true, index: true },
  fromUserId: { type: Schema.Types.ObjectId, required: true }, toUserId: { type: Schema.Types.ObjectId, required: true },
}, { timestamps: true });
export const TicketTransfer = model("TicketTransfer", ticketTransferSchema);

const resaleListingSchema = new Schema({
  bookingId: { type: Schema.Types.ObjectId, required: true }, eventId: { type: Schema.Types.ObjectId, required: true, index: true },
  sellerId: { type: Schema.Types.ObjectId, required: true }, priceInr: { type: Number, required: true },
  gstInr: { type: Number, required: true }, totalAmountInr: { type: Number, required: true },
  status: { type: String, enum: ["ACTIVE", "SOLD", "CANCELLED"], default: "ACTIVE" },
  buyerId: { type: Schema.Types.ObjectId, default: null }, paymentId: { type: String, default: null },
}, { timestamps: true });
resaleListingSchema.index({ bookingId: 1 }, { unique: true, partialFilterExpression: { status: "ACTIVE" } });
resaleListingSchema.index({ eventId: 1, status: 1, createdAt: 1 });
export const ResaleListing = model("ResaleListing", resaleListingSchema);

const soloHoldSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true }, eventId: { type: Schema.Types.ObjectId, required: true },
  seatIds: [{ type: Schema.Types.ObjectId, required: true }], seatLabels: [String], totalAmountInr: { type: Number, required: true },
  subtotalInr: { type: Number, default: null }, gstInr: { type: Number, default: null },
  comboItems: { type: [comboItemSchema], default: [] }, discountInr: { type: Number, default: 0 }, promoCode: { type: String, default: null },
  expiresAt: { type: Date, required: true }, status: { type: String, enum: ["PENDING", "COMPLETED", "EXPIRED"], default: "PENDING" },
}, { timestamps: true });
export const SoloHold = model("SoloHold", soloHoldSchema);

const waitlistEntrySchema = new Schema({
  eventId: { type: Schema.Types.ObjectId, required: true, index: true }, userId: { type: Schema.Types.ObjectId, required: true },
  requestedSeats: { type: Number, required: true, min: 1, max: 2000 },
  status: { type: String, enum: ["WAITING", "OFFERED", "FULFILLED", "EXPIRED"], default: "WAITING" },
  offeredSeatIds: [{ type: Schema.Types.ObjectId }], holdId: { type: Schema.Types.ObjectId, default: null },
  offerExpiresAt: { type: Date, default: null },
}, { timestamps: true });
waitlistEntrySchema.index({ eventId: 1, status: 1, createdAt: 1, _id: 1 });
waitlistEntrySchema.index({ eventId: 1, userId: 1 }, { unique: true, partialFilterExpression: { status: { $in: ["WAITING", "OFFERED"] } } });
export const WaitlistEntry = model("WaitlistEntry", waitlistEntrySchema);

const paymentOrderSchema = new Schema({
  razorpayOrderId: { type: String, required: true, unique: true }, userId: { type: Schema.Types.ObjectId, required: true },
  purpose: { type: String, enum: ["SOLO_BOOKING", "SPLIT_SHARE", "RESALE_PURCHASE"], required: true }, targetId: { type: Schema.Types.ObjectId, required: true },
  slotIndexes: [{ type: Number }], amountInr: { type: Number, required: true }, mode: { type: String, enum: ["test", "live"], required: true },
  idempotencyKey: { type: String, required: true, unique: true },
}, { timestamps: true });
export const PaymentOrder = model("PaymentOrder", paymentOrderSchema);

const splitSlotSchema = new Schema({
  index: { type: Number, required: true }, amountInr: { type: Number, required: true },
  subtotalInr: { type: Number, default: null }, gstInr: { type: Number, default: null },
  comboItems: { type: [comboItemSchema], default: [] }, discountInr: { type: Number, default: 0 },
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
  subtotalInr: { type: Number, default: null }, gstInr: { type: Number, default: null },
  comboItems: { type: [comboItemSchema], default: [] }, discountInr: { type: Number, default: 0 }, promoCode: { type: String, default: null },
  slots: [splitSlotSchema], participants: [participantSchema], paidSharesCount: { type: Number, default: 0 },
  status: { type: String, enum: ["PENDING", "COMPLETED", "EXPIRED"], default: "PENDING" },
  inviteCount: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });
export const SplitRoom = model("SplitRoom", splitRoomSchema);

const paymentRecordSchema = new Schema({
  razorpayOrderId: { type: String, required: true }, razorpayPaymentId: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, required: true }, targetId: { type: Schema.Types.ObjectId, required: true },
  purpose: { type: String, enum: ["SOLO_BOOKING", "SPLIT_SHARE", "RESALE_PURCHASE"], required: true }, amountInr: { type: Number, required: true },
  mode: { type: String, enum: ["test", "live", "wallet"], required: true },
  method: { type: String, enum: ["RAZORPAY", "WALLET"], default: "RAZORPAY" },
  status: { type: String, enum: ["CAPTURED", "REFUND_PENDING", "REFUNDED"], required: true },
  refundAmountPaise: { type: Number, default: null },
  refundAttempts: { type: Number, default: 0 }, nextRefundAt: { type: Date, default: Date.now }, refundId: String,
  refundUserId: { type: Schema.Types.ObjectId, default: null },
}, { timestamps: true });
paymentRecordSchema.index({ status: 1, nextRefundAt: 1 });
export const PaymentRecord = model("PaymentRecord", paymentRecordSchema);

export const Seat = model("Seat", new Schema({
  eventId: { type: Schema.Types.ObjectId, required: true, index: true },
  row: { type: String, required: true }, number: { type: Number, required: true },
  basePriceInr: { type: Number, required: true }, lockedPriceInr: Number,
  blocked: { type: Boolean, default: false },
  status: { type: String, enum: ["AVAILABLE", "LOCKED", "BOOKED"], default: "AVAILABLE" },
  lockedBy: Schema.Types.ObjectId, splitRoomId: Schema.Types.ObjectId, lockExpiresAt: Date,
}, { timestamps: true }));
Seat.schema.index({ eventId: 1, row: 1, number: 1 }, { unique: true });
Seat.schema.index({ eventId: 1, status: 1, lockExpiresAt: 1 });

export const Event = model("Event", new Schema({
  organizerId: { type: Schema.Types.ObjectId, required: true }, title: { type: String, required: true },
  description: { type: String, default: "" }, venue: { type: String, required: true }, city: { type: String, required: true },
  category: { type: String, enum: ["CONCERT", "SPORTS", "COMEDY", "MOVIE", "WORKSHOP"], default: "CONCERT" },
  venueMapUrl: { type: String, default: null }, destinationUrl: { type: String, default: null },
  eventDate: { type: Date, required: true }, rowsCount: { type: Number, required: true }, seatsPerRow: { type: Number, required: true },
  basePriceInr: { type: Number, required: true }, currentMultiplier: { type: Number, default: 1 },
  autoPricingTiers: { type: [{ minSoldPct: { type: Number, required: true }, maxSoldPct: { type: Number, required: true }, multiplier: { type: Number, required: true }, _id: false }], default: [] },
  combos: { type: [{ id: { type: String, required: true }, title: { type: String, required: true }, priceInr: { type: Number, required: true }, _id: false }], default: [] },
  promos: { type: [{ code: { type: String, required: true }, type: { type: String, enum: ["BOGO", "FLAT_INR", "PERCENT"], required: true }, value: { type: Number, required: true }, active: { type: Boolean, required: true }, _id: false }], default: [] },
  pricingRevision: { type: Number, default: 0 },
  totalSeats: { type: Number, required: true }, availableSeats: { type: Number, required: true },
}, { timestamps: true }));
