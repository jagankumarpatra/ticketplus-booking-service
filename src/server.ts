import "dotenv/config";
import mongoose from "mongoose";
import { app, setTrafficService } from "./app.js";
import { TrafficService } from "./traffic.js";
import { Booking, NotificationOutbox, PaymentOrder, PaymentRecord, ResaleListing, Seat, SplitRoom, User, WaitlistEntry, WalletEntry } from "./models.js";

const port = Number(process.env.PORT ?? 4001);
const uri = process.env.MONGODB_URI;
if (!uri) throw new Error("MONGODB_URI is required");
if (!process.env.REDIS_URL) throw new Error("REDIS_URL is required");
if (!process.env.JWT_SECRET || !process.env.QR_TOKEN_SECRET || !process.env.INTERNAL_SERVICE_TOKEN) throw new Error("JWT_SECRET, QR_TOKEN_SECRET, and INTERNAL_SERVICE_TOKEN are required");
if (process.env.JWT_SECRET === process.env.QR_TOKEN_SECRET) throw new Error("QR_TOKEN_SECRET must differ from JWT_SECRET");
const traffic = new TrafficService(process.env.REDIS_URL);
await traffic.ready();
setTrafficService(traffic);
await mongoose.connect(uri);
await Promise.all([Booking.init(), NotificationOutbox.init(), PaymentOrder.init(), PaymentRecord.init(), ResaleListing.init(), Seat.init(), SplitRoom.init(), User.init(), WaitlistEntry.init(), WalletEntry.init()]);
app.listen(port, () => console.info(`booking-service listening on :${port}`));
