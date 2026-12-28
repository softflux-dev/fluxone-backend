import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyCredit, changeAmounts } from './billing.pricing.js'

test('upgrade charges the difference now and keeps no credit', () => {
  assert.deepEqual(changeAmounts({ oldPrice: 59, newPrice: 150 }), { charge: 91, credit: 0 })
})

test('downgrade charges nothing now and keeps the difference as credit', () => {
  assert.deepEqual(changeAmounts({ oldPrice: 150, newPrice: 59 }), { charge: 0, credit: 91 })
})

test('same price changes nothing', () => {
  assert.deepEqual(changeAmounts({ oldPrice: 59, newPrice: 59 }), { charge: 0, credit: 0 })
})

test('free to paid charges the full price and keeps no credit', () => {
  assert.deepEqual(changeAmounts({ oldPrice: 0, newPrice: 59 }), { charge: 59, credit: 0 })
})

test('paid to free keeps the whole old price as credit', () => {
  assert.deepEqual(changeAmounts({ oldPrice: 59, newPrice: 0 }), { charge: 0, credit: 59 })
})

test('credit smaller than the next invoice pays part of it and nothing carries', () => {
  assert.deepEqual(applyCredit({ amount: 150, credit: 40 }), { due: 110, used: 40, remaining: 0 })
})

test('credit equal to the next invoice pays it fully', () => {
  assert.deepEqual(applyCredit({ amount: 59, credit: 59 }), { due: 0, used: 59, remaining: 0 })
})

test('credit larger than the next invoice carries the rest forward', () => {
  assert.deepEqual(applyCredit({ amount: 59, credit: 91 }), { due: 0, used: 59, remaining: 32 })
})

test('no credit leaves the invoice unchanged', () => {
  assert.deepEqual(applyCredit({ amount: 59, credit: 0 }), { due: 59, used: 0, remaining: 0 })
})
