import "dotenv/config";
import mongoose from "mongoose";
import { app, setTrafficService } from "./app.js";
import { TrafficService } from "./traffic.js";

const port = Number(process.env.PORT ?? 4001);
const uri = process.env.MONGODB_URI;
if (!uri) throw new Error("MONGODB_URI is required");
if (!process.env.REDIS_URL) throw new Error("REDIS_URL is required");
const traffic = new TrafficService(process.env.REDIS_URL);
await traffic.ready();
setTrafficService(traffic);
await mongoose.connect(uri);
app.listen(port, () => console.info(`booking-service listening on :${port}`));
