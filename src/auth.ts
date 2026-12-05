import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import jwt from "jsonwebtoken";
import { Types } from "mongoose";
import { HttpError } from "./errors.js";

const scrypt = promisify(scryptCallback);
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const hash = await scrypt(password, salt, 64) as Buffer;
  return `${salt}:${hash.toString("hex")}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, encoded] = stored.split(":");
  if (!salt || !encoded || !/^[a-f0-9]{128}$/.test(encoded)) return false;
  const actual = await scrypt(password, salt, 64) as Buffer;
  return timingSafeEqual(actual, Buffer.from(encoded, "hex"));
}
export function signUser(user: { id: string; role: string; isGuest: boolean }): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is required");
  return jwt.sign({ role: user.role, isGuest: user.isGuest }, secret, { subject: user.id, expiresIn: "24h", algorithm: "HS256" });
}
export function authenticate(header?: string): { id: Types.ObjectId; role: "USER" | "ORGANIZER" } {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is required");
  if (!header?.startsWith("Bearer ")) throw new HttpError(401, "Bearer token required");
  try {
    const payload = jwt.verify(header.slice(7), secret, { algorithms: ["HS256"] });
    if (typeof payload === "string" || !payload.sub || !Types.ObjectId.isValid(payload.sub) || !["USER", "ORGANIZER"].includes(payload.role)) throw new Error("Invalid token");
    return { id: new Types.ObjectId(payload.sub), role: payload.role };
  } catch { throw new HttpError(401, "Invalid or expired token"); }
}
