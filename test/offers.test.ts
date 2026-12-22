import { describe, expect, it } from "vitest";
import { priceOffers } from "../src/offers.js";

const combos = [{ id: "meal", title: "Meal", priceInr: 75 }];
const promos = [{ code: "PAIR", type: "BOGO" as const, value: 0, active: true }, { code: "TEN", type: "PERCENT" as const, value: 10, active: true }, { code: "FLAT", type: "FLAT_INR" as const, value: 500, active: true }];
describe("ticket offers", () => {
  it("makes the cheaper ticket in each pair free and keeps add-ons outside the discount", () => {
    expect(priceOffers([200, 100, 300], combos, promos, [{ comboId: "meal", qty: 2 }], "pair")).toMatchObject({ seatSubtotalInr: 600, comboTotalInr: 150, discountInr: 100, subtotalInr: 650 });
  });
  it("rounds percentage discounts and rejects inactive codes and unsafe selection", () => {
    expect(priceOffers([101], combos, promos, [], "TEN").discountInr).toBe(10);
    expect(() => priceOffers([100], combos, promos, [], "unknown")).toThrow("invalid or inactive");
    expect(() => priceOffers([100], combos, promos, [{ comboId: "meal", qty: 1 }, { comboId: "meal", qty: 1 }])).toThrow("Invalid combo selection");
    expect(() => priceOffers([100], combos, promos, [], "FLAT")).toThrow("at least one rupee");
  });
});
