import { describe, expect, it } from "vitest";
import { addGstToWholeRupeeSubtotal, allocateTaxForShares } from "../src/tax.js";

describe("GST rounding for split payments", () => {
  it("allocates the exact added tax without a negative subtotal", () => {
    const amount = addGstToWholeRupeeSubtotal(9);
    expect(amount).toEqual({ subtotalInr: 9, taxInr: 2, totalInr: 11 });
    const shares = [3, 2, 2, 2, 2], tax = allocateTaxForShares(shares, amount.taxInr);
    expect(tax.reduce((sum, item) => sum + item, 0)).toBe(2);
    expect(tax.every((item, index) => item >= 0 && item <= shares[index])).toBe(true);
  });
  it("rejects invalid or unsafe values", () => {
    expect(() => addGstToWholeRupeeSubtotal(-1)).toThrow();
    expect(() => addGstToWholeRupeeSubtotal(Number.MAX_SAFE_INTEGER)).toThrow();
    expect(() => allocateTaxForShares([1, 1], 3)).toThrow();
  });
});
