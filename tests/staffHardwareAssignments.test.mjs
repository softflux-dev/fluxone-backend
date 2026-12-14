import assert from 'node:assert/strict'
import test from 'node:test'
import { replaceStaffHardwareAllocations } from '../src/modules/branch-manager/staff/hardwareAllocation.model.js'
import { updateStaffSchema } from '../src/modules/branch-manager/staff/staff.validator.js'

const staffId = '22bcd79b-5671-4df1-a270-b9b578d68e8d'
const assignments = Array.from({ length: 5 }, (_, index) => ({
  hardwareDeviceId: `4fc66c48-cea7-43ae-9b5a-a700df8c27d${index}`,
  allocationStart: index % 2 ? '13:00' : '09:00',
  allocationEnd: index % 2 ? '17:00' : '13:00',
}))

function parseUpdate(body) {
  return updateStaffSchema.safeParse({ body, query: {}, params: { id: staffId } })
}

test('staff hardware updates accept multiple devices in JSON and multipart', () => {
  for (const role of ['inventory_manager', 'cashier', 'production_staff', 'delivery_staff', 'website_manager']) {
    for (const hardwareAssignments of [assignments, JSON.stringify(assignments)]) {
      const result = parseUpdate({ role, hardwareAssignments })
      assert.equal(result.success, true)
      assert.deepEqual(result.data.body.hardwareAssignments, assignments)
    }
  }
})

test('staff hardware updates reject duplicate devices and preserve clear versus omit', () => {
  const first = assignments[0]
  const duplicate = { ...first, hardwareDeviceId: first.hardwareDeviceId.toUpperCase() }
  assert.equal(parseUpdate({ hardwareAssignments: [first, duplicate] }).success, false)
  assert.deepEqual(parseUpdate({ hardwareAssignments: '[]' }).data.body.hardwareAssignments, [])
  assert.equal(parseUpdate({ fullName: 'Staff Member' }).data.body.hardwareAssignments, undefined)
})

test('replacing hardware saves each cashier device with its own slot and clears an empty set', async () => {
  const calls = []
  const client = {
    async query(sql, params) {
      calls.push({ sql, params })
      return { rowCount: 1 }
    },
  }
  const context = {
    branchId: 'branch',
    staffId,
    role: 'cashier',
    workingDays: ['mon'],
    scheduleStart: '09:00',
    scheduleEnd: '17:00',
  }

  await replaceStaffHardwareAllocations(client, 'tenant', { ...context, assignments })
  assert.equal(calls.length, 2)
  assert.match(calls[0].sql, /SET status = 'released'/)
  assert.deepEqual(calls[0].params, ['tenant', staffId])
  assert.match(calls[1].sql, /INSERT INTO hardware_allocations/)
  assert.deepEqual(JSON.parse(calls[1].params[3]), assignments.map((assignment) => ({
    id: assignment.hardwareDeviceId,
    start_time: assignment.allocationStart,
    end_time: assignment.allocationEnd,
  })))

  calls.length = 0
  await replaceStaffHardwareAllocations(client, 'tenant', { ...context, assignments: [] })
  assert.equal(calls.length, 1)
  assert.match(calls[0].sql, /SET status = 'released'/)
})
