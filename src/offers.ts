import { HttpError } from "./errors.js";

type Combo = { id: string; title: string; priceInr: number };
type Promo = { code: string; type: "BOGO" | "FLAT_INR" | "PERCENT"; value: number; active: boolean };
type Selection = { comboId: string; qty: number };

/** A single promo applies to ticket prices only; add-ons are priced separately before GST. */
export function priceOffers(seatPrices: number[], combos: Combo[], promos: Promo[], selection: Selection[], requestedCode?: string) {
  if (!seatPrices.length || seatPrices.some((price) => !Number.isSafeInteger(price) || price < 1)) throw new HttpError(400, "Invalid seat prices");
  const seatSubtotalInr = seatPrices.reduce((sum, price) => sum + price, 0);
  if (!Number.isSafeInteger(seatSubtotalInr)) throw new HttpError(400, "Seat amount is too large");
  const seen = new Set<string>();
  const comboItems = selection.map(({ comboId, qty }) => {
    if (seen.has(comboId) || !Number.isSafeInteger(qty) || qty < 1 || qty > 20) throw new HttpError(400, "Invalid combo selection");
    seen.add(comboId);
    const combo = combos.find((item) => item.id === comboId);
    if (!combo || !Number.isSafeInteger(combo.priceInr) || combo.priceInr < 1) throw new HttpError(409, "An add-on is no longer available");
    return { comboId, title: combo.title, qty, unitPriceInr: combo.priceInr };
  });
  const comboTotalInr = comboItems.reduce((sum, item) => sum + item.qty * item.unitPriceInr, 0);
  if (!Number.isSafeInteger(comboTotalInr)) throw new HttpError(400, "Add-on amount is too large");
  const code = requestedCode?.trim().toUpperCase();
  let discountInr = 0;
  if (code) {
    const promo = promos.find((item) => item.active && item.code === code);
    if (!promo) throw new HttpError(400, "Promo code is invalid or inactive");
    if (!Number.isSafeInteger(promo.value) || (promo.type === "FLAT_INR" && promo.value < 1) || (promo.type === "PERCENT" && (promo.value < 1 || promo.value > 100))) throw new HttpError(409, "Promo configuration needs review");
    if (promo.type === "BOGO") {
      if (seatPrices.length < 2) throw new HttpError(400, "This promo requires at least two tickets");
      discountInr = [...seatPrices].sort((a, b) => a - b).slice(0, Math.floor(seatPrices.length / 2)).reduce((sum, price) => sum + price, 0);
    }
    if (promo.type === "FLAT_INR") discountInr = Math.min(promo.value, seatSubtotalInr);
    if (promo.type === "PERCENT") discountInr = Number((BigInt(seatSubtotalInr) * BigInt(promo.value) + 50n) / 100n);
  }
  const subtotalInr = seatSubtotalInr - discountInr + comboTotalInr;
  if (!Number.isSafeInteger(subtotalInr) || subtotalInr < 1) throw new HttpError(400, "The payable amount must be at least one rupee");
  return { seatSubtotalInr, comboItems, comboTotalInr, discountInr, promoCode: code ?? null, subtotalInr };
}
