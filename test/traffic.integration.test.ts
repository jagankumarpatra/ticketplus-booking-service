import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { TrafficService } from "../src/traffic.js";

describe.skipIf(!process.env.TEST_REDIS_URL)("Redis demand and velocity", () => {
  const traffic = new TrafficService(process.env.TEST_REDIS_URL!);
  const eventId = randomBytes(12).toString("hex"), userId = randomBytes(12).toString("hex");
  afterAll(async () => traffic.close());
  it("surges after 50 successful holds and blocks excessive row velocity", async () => {
    for (let index = 0; index < 50; index++) {
      const hold = await traffic.acquire(eventId, userId, ["A"]);
      await traffic.success(eventId, [randomBytes(12).toString("hex")], hold);
      await traffic.release(hold.leaseKey, hold.token);
    }
    expect(await traffic.multiplier(eventId)).toBe(1.15);
    const multi = await traffic.acquire(eventId, userId, ["B", "C", "D"]);
    await traffic.success(eventId, [], multi); await traffic.release(multi.leaseKey, multi.token);
    await expect(traffic.acquire(eventId, userId, ["E"])).rejects.toMatchObject({ status: 429 });
  }, 30_000);
});
