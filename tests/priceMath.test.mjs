import test from 'node:test'
import assert from 'node:assert/strict'
import { priceBreakdown } from '../src/utils/priceMath.js'

test('known cases (ties round half up, no float drift)', () => {
  assert.equal(priceBreakdown(2350, 0, 15).final, 2703) // 2702.50
  assert.equal(priceBreakdown(3125, 0, 10).final, 3438) // 3437.50
  assert.equal(priceBreakdown(150, 13, 15).final, 150) // 150.075
  assert.equal(priceBreakdown(150, 30, 15).final, 121) // 120.75
  assert.equal(priceBreakdown(2450, 10, 10).final, 2426) // 2425.50
  assert.equal(priceBreakdown(999, 13.5, 0).discounted, 864.14) // 864.135 tie
})

test('every breakdown reconciles: discounted + tax + rounding = final', () => {
  for (let i = 0; i < 5000; i++) {
    const s = Math.round(Math.random() * 1e7) / 100
    const d = Math.round(Math.random() * 10000) / 100
    const t = Math.round(Math.random() * 3000) / 100
    const b = priceBreakdown(s, d, t)
    assert.equal(Math.round((b.discounted + b.taxAmount + b.rounding) * 100), b.final * 100, `${s} ${d} ${t}`)
    assert.ok(Math.abs(b.rounding) <= 0.5 + 1e-9, `rounding too big ${s} ${d} ${t}`)
  }
})
