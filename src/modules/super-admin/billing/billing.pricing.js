// Money for plan changes (decisions D39 to D42). Pure: no database, so it is tested alone.
// Nothing already paid for a period is refunded. A cheaper plan leaves a credit for the next invoice.

// Amount due now (upgrade) or credit kept (downgrade) when a plan changes inside a paid period.
export function changeAmounts({ oldPrice, newPrice }) {
  const diff = Number(newPrice) - Number(oldPrice)
  return diff > 0 ? { charge: diff, credit: 0 } : { charge: 0, credit: diff < 0 ? -diff : 0 }
}

// Takes a credit off an amount. `due` is what is still payable; `remaining` is credit left for later.
export function applyCredit({ amount, credit }) {
  const used = Math.min(Number(amount), Number(credit))
  return { due: Number(amount) - used, used, remaining: Number(credit) - used }
}
