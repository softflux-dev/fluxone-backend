// Single pricing rule for every FluxOne app (cloud, web, POS). Keep this file identical in all copies.
//   discounted = selling × (1 − discount%)           → 2 decimals
//   taxAmount  = selling × (1 − discount%) × tax%    → 2 decimals
//   final      = selling × (1 − discount%) × (1+tax%) → whole units (half up), per UNIT
//   rounding   = final − (discounted + taxAmount)    → so every breakdown reconciles exactly
// Integer (BigInt) arithmetic: no float drift, ties round the same way as Postgres numeric round().
const clampPct = (v) => Math.min(100, Math.max(0, Number(v) || 0))
const halfUp = (n, d) => (n * 2n + d) / (2n * d)

export function priceBreakdown(selling, discountPercent = 0, taxPercent = 0) {
  const s = BigInt(Math.max(0, Math.round((Number(selling) || 0) * 100))) // cents
  const d = BigInt(Math.round(clampPct(discountPercent) * 100)) // 1/100 of a percent
  const t = BigInt(Math.round(clampPct(taxPercent) * 100))
  const net = s * (10000n - d)
  const discountedCents = halfUp(net, 10000n)
  const taxCents = halfUp(net * t, 100000000n)
  const final = halfUp(net * (10000n + t), 10000000000n) // whole units
  return {
    discounted: Number(discountedCents) / 100,
    taxAmount: Number(taxCents) / 100,
    final: Number(final),
    rounding: Number(final * 100n - discountedCents - taxCents) / 100,
  }
}

export const finalUnitPrice = (selling, discountPercent, taxPercent) =>
  priceBreakdown(selling, discountPercent, taxPercent).final
