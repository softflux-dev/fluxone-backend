import { tenantClientQuery, tenantQuery, withTransaction } from '../../../config/db.js'
import {
  HARDWARE_MODES,
  hardwareModeForRole,
  isExclusiveHardwareMode,
} from './hardwarePolicy.js'
import {
  assertSlotInFreeList,
  computeFreeSlotsForCandidate,
  slotWithinShift,
} from './hardwareAvailability.js'
import {
  formatAllocatedSlot,
  normalizeWorkingDays,
  schedulesConflict,
} from './schedule.validation.js'
import { ROLES } from '../../../config/constants.js'

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

// Shared conflict copy for concurrent / stale slot picks (QA G3–G4).
export const HARDWARE_SLOT_UNAVAILABLE_MSG =
  'This hardware slot is no longer available. Please select another available slot.'

function hasShift(start, end) {
  return Boolean(start) && Boolean(end) && String(start).trim() && String(end).trim()
}

// Reject assign when schedule is incomplete (any role that picks a device).
export function assertScheduleReadyForHardware({
  workingDays,
  scheduleStart,
  scheduleEnd,
  hardwareDeviceId,
}) {
  if (!hardwareDeviceId) return

  const days = normalizeWorkingDays(workingDays)
  if (!days.length) {
    throw httpError(400, 'Select working days before assigning hardware')
  }
  if (!hasShift(scheduleStart, scheduleEnd)) {
    throw httpError(400, 'Set shift start and end before assigning hardware')
  }
}

function mapAllocationRow(row) {
  if (!row) return null
  const workingDays = Array.isArray(row.workingDays) ? row.workingDays : []
  return {
    id: row.id,
    staffId: row.staffId,
    hardwareId: row.hardwareId,
    workingDays,
    startTime: row.startTime,
    endTime: row.endTime,
    mode: row.mode,
    status: row.status,
    staffName: row.staffName || null,
    staffRole: row.staffRole || null,
    slotLabel: formatAllocatedSlot({
      workingDays,
      scheduleStart: row.startTime,
      scheduleEnd: row.endTime,
    }),
  }
}

// Active allocations for devices in a branch (availability / conflict).
// When `client` is set (inside a write tx), lock rows so concurrent saves serialize.
export async function listActiveAllocationsForDevices(
  tenantId,
  { branchId, hardwareIds, excludeStaffId = null, forUpdate = false },
  client = null,
) {
  if (!hardwareIds?.length) return []
  const lockClause = forUpdate && client ? ' FOR UPDATE OF a' : ''
  const sql = `
    SELECT
      a.id,
      a.staff_id AS "staffId",
      a.hardware_id AS "hardwareId",
      a.working_days AS "workingDays",
      a.start_time AS "startTime",
      a.end_time AS "endTime",
      a.mode,
      a.status,
      u.full_name AS "staffName",
      r.slug AS "staffRole"
    FROM hardware_allocations a
    JOIN staff s ON s.id = a.staff_id AND s.tenant_id = a.tenant_id
    JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
    JOIN roles r ON r.id = u.role_id
    WHERE a.tenant_id = $1
      AND a.branch_id = $2
      AND a.status = 'active'
      AND a.hardware_id = ANY($3::uuid[])
      AND s.status NOT IN ('inactive', 'blocked')
      AND ($4::uuid IS NULL OR a.staff_id <> $4)
    ${lockClause}
  `
  const params = [branchId, hardwareIds, excludeStaffId || null]
  const { rows } = client
    ? await tenantClientQuery(client, tenantId, sql, params)
    : await tenantQuery(tenantId, sql, params)
  return rows.map(mapAllocationRow)
}

export async function getActiveAllocationForStaff(client, tenantId, staffId, hardwareId = null) {
  const { rows } = await tenantClientQuery(
    client,
    tenantId,
    `
      SELECT
        a.id,
        a.staff_id AS "staffId",
        a.hardware_id AS "hardwareId",
        a.working_days AS "workingDays",
        a.start_time AS "startTime",
        a.end_time AS "endTime",
        a.mode,
        a.status
      FROM hardware_allocations a
      WHERE a.tenant_id = $1
        AND a.staff_id = $2
        AND a.status = 'active'
        AND ($3::uuid IS NULL OR a.hardware_id = $3)
      ORDER BY a.created_at DESC
      LIMIT 1
    `,
    [staffId, hardwareId],
  )
  return mapAllocationRow(rows[0] || null)
}

// Core conflict rules:
// 1) Exclusive (IM) lock on device → nobody else may take it.
// 2) Shared/optional → block only when working days + times overlap.
export async function assertHardwareAllocationAvailable(
  client,
  tenantId,
  {
    branchId,
    hardwareDeviceId,
    role,
    workingDays,
    scheduleStart,
    scheduleEnd,
    allocationStart = null,
    allocationEnd = null,
    excludeStaffId = null,
  },
) {
  if (!hardwareDeviceId) return

  assertScheduleReadyForHardware({
    workingDays,
    scheduleStart,
    scheduleEnd,
    hardwareDeviceId,
  })

  const mode = hardwareModeForRole(role)
  const days = normalizeWorkingDays(workingDays)

  // Cashier with a device must send an explicit allocation window (full shift or sub-slot).
  if (role === ROLES.CASHIER) {
    if (!hasShift(allocationStart, allocationEnd)) {
      throw httpError(
        400,
        'Cashier hardware assignment requires hardwareAllocationStart and hardwareAllocationEnd',
      )
    }
    if (!slotWithinShift(allocationStart, allocationEnd, scheduleStart, scheduleEnd)) {
      throw httpError(400, 'Hardware allocation must stay within the employee shift')
    }
  }

  const windowStart =
    role === ROLES.CASHIER ? allocationStart : scheduleStart
  const windowEnd = role === ROLES.CASHIER ? allocationEnd : scheduleEnd

  // Device must belong to this branch and be active
  const { rows: hwRows } = await tenantClientQuery(
    client,
    tenantId,
    `
      SELECT id, name, COALESCE(is_active, true) AS "isActive"
      FROM branch_hardware
      WHERE tenant_id = $1
        AND id = $2::uuid
        AND branch_id = $3
      LIMIT 1
      FOR UPDATE
    `,
    [hardwareDeviceId, branchId],
  )
  const hardware = hwRows[0]
  if (!hardware) {
    throw httpError(400, 'Hardware does not belong to this branch')
  }
  if (hardware.isActive === false) {
    throw httpError(400, 'Hardware is inactive and cannot be assigned')
  }

  const holders = await listActiveAllocationsForDevices(
    tenantId,
    {
      branchId,
      hardwareIds: [hardwareDeviceId],
      excludeStaffId,
      forUpdate: true,
    },
    client,
  )

  // Claiming exclusive: device must have zero active holders
  if (isExclusiveHardwareMode(mode) && holders.length) {
    const name = holders[0].staffName || 'another staff member'
    throw httpError(
      409,
      `This device is already allocated to ${name}. Inventory Manager hardware must be exclusive.`,
    )
  }

  const candidate = { workingDays: days, scheduleStart, scheduleEnd }
  const { freeSlots, availability } = computeFreeSlotsForCandidate(candidate, holders)

  if (availability === 'locked_exclusive' || availability === 'fully_occupied') {
    throw httpError(409, HARDWARE_SLOT_UNAVAILABLE_MSG)
  }

  const slotProbe = {
    workingDays: days,
    scheduleStart: windowStart,
    scheduleEnd: windowEnd,
  }

  if (role === ROLES.CASHIER) {
    if (!assertSlotInFreeList(freeSlots, allocationStart, allocationEnd)) {
      throw httpError(409, HARDWARE_SLOT_UNAVAILABLE_MSG)
    }
  } else if (!isExclusiveHardwareMode(mode)) {
    for (const holder of holders) {
      const conflicts = schedulesConflict(slotProbe, {
        workingDays: holder.workingDays,
        scheduleStart: holder.startTime,
        scheduleEnd: holder.endTime,
      })
      if (conflicts) {
        throw httpError(409, HARDWARE_SLOT_UNAVAILABLE_MSG)
      }
    }
  }
}

export async function releaseActiveAllocationsForStaff(client, tenantId, staffId) {
  await tenantClientQuery(
    client,
    tenantId,
    `
      UPDATE hardware_allocations
      SET status = 'released',
          released_at = now(),
          updated_at = now()
      WHERE tenant_id = $1
        AND staff_id = $2
        AND status = 'active'
    `,
    [staffId],
  )
}

// Replace the validated set in the caller's transaction.
export async function replaceStaffHardwareAllocations(
  client,
  tenantId,
  {
    branchId,
    staffId,
    role,
    assignments,
    workingDays,
    scheduleStart,
    scheduleEnd,
  },
) {
  await releaseActiveAllocationsForStaff(client, tenantId, staffId)

  if (!assignments.length) return

  const mode = hardwareModeForRole(role)
  const days = normalizeWorkingDays(workingDays)

  await tenantClientQuery(
    client,
    tenantId,
    `
      INSERT INTO hardware_allocations (
        tenant_id, branch_id, staff_id, hardware_id,
        working_days, start_time, end_time, mode, status
      )
      SELECT $1, $2, $3, device.id, $5::text[], device.start_time, device.end_time, $6, 'active'
      FROM jsonb_to_recordset($4::jsonb) AS device(id uuid, start_time time, end_time time)
    `,
    [
      branchId,
      staffId,
      JSON.stringify(assignments.map((assignment) => ({
        id: assignment.hardwareDeviceId,
        start_time: role === ROLES.CASHIER ? assignment.allocationStart : scheduleStart,
        end_time: role === ROLES.CASHIER ? assignment.allocationEnd : scheduleEnd,
      }))),
      days,
      mode,
    ],
  )
}

// Swap the holder's device in place. The old device stays assigned until the replacement is saved.
export async function reallocateStaffHardware(
  tenantId,
  staffId,
  { hardwareDeviceId, sourceHardwareDeviceId, hardwareAllocationStart = null, hardwareAllocationEnd = null },
) {
  return withTransaction(async (client) => {
    const { rows } = await tenantClientQuery(
      client,
      tenantId,
      `
        SELECT
          s.id,
          s.branch_id AS "branchId",
          s.hardware_device_id AS "primaryHardwareId",
          s.schedule_start AS "scheduleStart",
          s.schedule_end AS "scheduleEnd",
          s.working_days AS "workingDays",
          r.slug AS role
        FROM staff s
        JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
        JOIN roles r ON r.id = u.role_id
        WHERE s.tenant_id = $1 AND s.id = $2
        FOR UPDATE OF s
      `,
      [staffId],
    )
    const staff = rows[0]
    if (!staff) throw httpError(404, 'Staff not found')

    const current = await getActiveAllocationForStaff(
      client, tenantId, staffId, sourceHardwareDeviceId || staff.primaryHardwareId || null,
    )
    if (!current) {
      throw httpError(409, 'This employee has no active hardware to reallocate')
    }
    const alreadyAssigned = await getActiveAllocationForStaff(client, tenantId, staffId, hardwareDeviceId)
    if (alreadyAssigned) throw httpError(400, 'Choose a device not already assigned to this employee')

    await assertHardwareAllocationAvailable(client, tenantId, {
      branchId: staff.branchId,
      hardwareDeviceId,
      role: staff.role,
      workingDays: staff.workingDays,
      scheduleStart: staff.scheduleStart,
      scheduleEnd: staff.scheduleEnd,
      allocationStart: hardwareAllocationStart,
      allocationEnd: hardwareAllocationEnd,
      excludeStaffId: staffId,
    })

    const mode = hardwareModeForRole(staff.role)
    const persistStart =
      staff.role === ROLES.CASHIER ? hardwareAllocationStart : staff.scheduleStart
    const persistEnd = staff.role === ROLES.CASHIER ? hardwareAllocationEnd : staff.scheduleEnd

    const { rowCount } = await tenantClientQuery(
      client,
      tenantId,
      `
        UPDATE hardware_allocations
        SET hardware_id = $3::uuid,
            start_time = $4::time,
            end_time = $5::time,
            mode = $6,
            updated_at = now()
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'
      `,
      [current.id, hardwareDeviceId, persistStart, persistEnd, mode],
    )
    if (!rowCount) throw httpError(409, 'Could not reallocate hardware')

    await tenantClientQuery(
      client,
      tenantId,
      `
        UPDATE staff
        SET hardware_device_id = $3
        WHERE tenant_id = $1 AND id = $2
          AND (hardware_device_id IS NULL OR hardware_device_id = $4)
      `,
      [staffId, String(hardwareDeviceId), String(current.hardwareId)],
    )

    return {
      staffId,
      hardwareDeviceId,
      releasedHardwareId: current.hardwareId,
    }
  })
}

// Availability for listHardware (partial slots + IM lock).
export function classifyDeviceAvailability(candidate, holders) {
  const detail = computeFreeSlotsForCandidate(candidate, holders)
  return {
    availability: detail.availability,
    available: detail.available,
    occupiedBy: detail.occupiedBy,
    occupiedSlot: detail.occupiedSlot,
    mode: detail.mode,
    freeSlots: detail.freeSlots,
    occupiedIntervals: detail.occupiedIntervals,
    holder: detail.holder || null,
  }
}

export { HARDWARE_MODES, hardwareModeForRole }
