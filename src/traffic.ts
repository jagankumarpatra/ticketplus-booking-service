import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { HttpError } from "./errors.js";

/** Redis tracks successful holds only; each user's short lease serializes velocity decisions. */
export class TrafficService {
  private readonly redis: Redis;
  private readonly readyPromise: Promise<void>;
  private readonly surgeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(url: string) {
    this.redis = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: true });
    this.redis.on("error", (error) => console.error("Redis error", error.message));
    this.readyPromise = this.redis.connect();
  }
  async ready() { await this.readyPromise; }
  async acquire(eventId: string, userId: string, rows: string[]) {
    await this.ready();
    const key = `ticketplus:velocity:${eventId}:${userId}`, leaseKey = `${key}:lease`, token = randomUUID();
    const acquired = await this.redis.set(leaseKey, token, "PX", 15_000, "NX");
    if (!acquired) throw new HttpError(429, "Another seat request is in progress");
    try {
      const now = Date.now();
      await this.redis.zremrangebyscore(key, "-inf", now - 60_000);
      const recent = await this.redis.zrange(key, 0, -1);
      if (new Set([...recent, ...rows]).size > 4) throw new HttpError(429, "Too many different rows selected recently");
      const demandKey = `ticketplus:demand:${eventId}`;
      await this.redis.zremrangebyscore(demandKey, "-inf", now - 60_000);
      const multiplier = (await this.redis.zcard(demandKey)) >= 50 ? 1.15 : 1;
      return { multiplier, key, leaseKey, token, rows };
    } catch (error) { await this.release(leaseKey, token); throw error; }
  }
  async multiplier(eventId: string) {
    await this.ready();
    const key = `ticketplus:demand:${eventId}`;
    await this.redis.zremrangebyscore(key, "-inf", Date.now() - 60_000);
    return (await this.redis.zcard(key)) >= 50 ? 1.15 : 1;
  }
  async demandTtlMs(eventId: string) {
    await this.ready();
    const ttl = await this.redis.pttl(`ticketplus:demand:${eventId}`);
    return ttl >= 0 ? ttl : null;
  }
  async success(eventId: string, seatIds: string[], hold: { key: string; rows: string[]; multiplier: number }) {
    const now = Date.now(), demandKey = `ticketplus:demand:${eventId}`;
    const pipeline = this.redis.multi();
    for (const row of new Set(hold.rows)) pipeline.zadd(hold.key, now, row);
    pipeline.pexpire(hold.key, 60_000);
    pipeline.zadd(demandKey, now, randomUUID());
    pipeline.zremrangebyscore(demandKey, "-inf", now - 60_000);
    pipeline.pexpire(demandKey, 60_000);
    await pipeline.exec();
    const multiplier = (await this.redis.zcard(demandKey)) >= 50 ? 1.15 : 1;
    await this.publish({ event: "seats:updated", eventId, seatIds });
    if (multiplier !== hold.multiplier) await this.publish({ event: "event:surge", eventId, multiplier });
    if (multiplier > 1) this.scheduleSurgeCheck(eventId, 60_000);
  }
  private scheduleSurgeCheck(eventId: string, delay: number) {
    if (this.surgeTimers.has(eventId)) return;
    const timer = setTimeout(() => {
      this.surgeTimers.delete(eventId);
      void this.multiplier(eventId).then(async (multiplier) => {
        if (multiplier === 1) await this.publish({ event: "event:surge", eventId, multiplier });
        else this.scheduleSurgeCheck(eventId, 15_000);
      }).catch((error) => { console.error("Surge status refresh failed", error); this.scheduleSurgeCheck(eventId, 15_000); });
    }, delay);
    timer.unref();
    this.surgeTimers.set(eventId, timer);
  }
  async release(key: string, token: string) {
    await this.redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", 1, key, token);
  }
  async publish(message: object) { await this.ready(); await this.redis.publish("ticketplus:events", JSON.stringify(message)); }
  async close() { for (const timer of this.surgeTimers.values()) clearTimeout(timer); this.surgeTimers.clear(); await this.redis.quit(); }
}
