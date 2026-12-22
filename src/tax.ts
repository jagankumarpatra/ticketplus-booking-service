/** Keep in sync with the shared contracts helper until its next release is installed. */
export function addGstToWholeRupeeSubtotal(subtotalInr: number) {
  if (!Number.isSafeInteger(subtotalInr) || subtotalInr < 0) throw new RangeError("Subtotal must be a non-negative whole-rupee amount");
  const subtotal = BigInt(subtotalInr), tax = (subtotal * 18n + 50n) / 100n, total = subtotal + tax;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Total exceeds safe whole-rupee amounts");
  return { subtotalInr, taxInr: Number(tax), totalInr: Number(total) };
}

/** Allocate the actual GST total proportionally, preserving whole rupees and the exact total. */
export function allocateTaxForShares(amounts: number[], taxInr: number): number[] {
  if (!amounts.length || amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0) || !Number.isSafeInteger(taxInr) || taxInr < 0) throw new RangeError("Invalid split amounts");
  const total = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n);
  if (total === 0n || BigInt(taxInr) > total) throw new RangeError("Invalid split tax");
  const parts = amounts.map((amount, index) => { const scaled = BigInt(amount) * BigInt(taxInr); return { index, tax: Number(scaled / total), remainder: scaled % total }; });
  const remaining = taxInr - parts.reduce((sum, part) => sum + part.tax, 0);
  const ranked = [...parts].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (let index = 0; index < remaining; index++) ranked[index].tax++;
  return parts.map((part) => part.tax);
}
