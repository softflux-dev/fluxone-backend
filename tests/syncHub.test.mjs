import test from 'node:test'
import assert from 'node:assert/strict'
import { addSyncClient, broadcastTenantBlock } from '../src/modules/sync/syncHub.js'

test("block/unblock events reach only the blocked company's open POS streams", () => {
  const frames = []
  const closers = []
  const res = () => ({ set() {}, flushHeaders() {}, write: (x) => frames.push(x) })
  const req = { on: (_event, fn) => closers.push(fn) }
  addSyncClient(req, res(), { tenantId: 'company-a', branchId: 'b1' })
  addSyncClient(req, res(), { tenantId: 'company-b', branchId: 'b2' })
  broadcastTenantBlock('company-a', true)
  broadcastTenantBlock('company-a', false)
  const events = frames.filter((f) => f.includes('tenant-'))
  assert.equal(events.length, 2)
  assert.match(events[0], /^event: tenant-blocked/)
  assert.match(events[1], /^event: tenant-unblocked/)
  closers.forEach((close) => close()) // stops the keep-alive timers so the process can exit
})
