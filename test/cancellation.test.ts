import { describe, expect, it } from "vitest";
import { cancellationRefundPaise } from "../src/cancellation.js";

describe("cancellation policy in India time", () => {
  const event = new Date("2030-07-10T14:00:00.000Z");
  it("returns a full refund before the event date", () => expect(cancellationRefundPaise(101, event, new Date("2030-07-09T12:00:00.000Z"))).toBe(10100));
  it("returns exactly ten percent on the event date, including paise", () => expect(cancellationRefundPaise(101, event, new Date("2030-07-09T19:00:00.000Z"))).toBe(1010));
  it("rejects cancellation after the event date", () => expect(() => cancellationRefundPaise(101, event, new Date("2030-07-10T19:00:00.000Z"))).toThrow("after the event date"));
});
