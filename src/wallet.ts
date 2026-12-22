import type { ClientSession, Types } from "mongoose";
import { HttpError } from "./errors.js";
import { User, WalletEntry } from "./models.js";

/** Caller must execute inside a Mongo transaction. All balances use paise to preserve partial refunds. */
export async function applyWalletEntry(input: { userId: Types.ObjectId; deltaPaise: number; idempotencyKey: string; reason: string; reference: string }, session: ClientSession) {
  if (!Number.isSafeInteger(input.deltaPaise) || input.deltaPaise === 0 || !input.idempotencyKey || !input.reason || !input.reference) throw new HttpError(400, "Invalid wallet transaction");
  const existing = await WalletEntry.findOne({ idempotencyKey: input.idempotencyKey }).session(session);
  if (existing) {
    if (!existing.userId.equals(input.userId) || existing.deltaPaise !== input.deltaPaise || existing.reason !== input.reason || existing.reference !== input.reference) throw new HttpError(409, "Wallet transaction key already used");
    return { balancePaise: existing.balancePaise, duplicate: true };
  }
  const maxBalance = Number.MAX_SAFE_INTEGER - Math.max(input.deltaPaise, 0);
  const minimumBalance = Math.max(-input.deltaPaise, 0);
  const user = await User.findOneAndUpdate({ _id: input.userId, $expr: { $and: [{ $gte: [{ $ifNull: ["$walletBalancePaise", 0] }, minimumBalance] }, { $lte: [{ $ifNull: ["$walletBalancePaise", 0] }, maxBalance] }] } }, { $inc: { walletBalancePaise: input.deltaPaise } }, { session, new: true });
  if (!user) throw new HttpError(409, "Insufficient wallet balance or account unavailable");
  await WalletEntry.create([{ ...input, balancePaise: user.walletBalancePaise }], { session });
  return { balancePaise: user.walletBalancePaise, duplicate: false };
}
