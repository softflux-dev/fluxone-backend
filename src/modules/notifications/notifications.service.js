import {
  createNotificationsForUsers,
  listTenantAdminUserIds,
  listBranchNotificationRecipients,
  listBranchManagerIdsForBranch,
  listInventoryManagerIdsForBranch,
  createNotification,
} from './notifications.model.js'
import { ROLE_IDS, ROLES } from '../../config/constants.js'
import { sendInventoryLeaveEmail } from '../../mail/mail.service.js'
import { z } from 'zod'

// PostgreSQL DATE values are calendar dates, including when parsed as local midnight.
function leaveDate(value) {
  if (typeof value === 'string') return value.slice(0, 10)
  return new Date(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()))
    .toISOString().slice(0, 10)
}

export async function notifyInventoryLeave(tenantId, leave, staff) {
  if (staff?.role !== ROLES.INVENTORY_MANAGER || !staff.userId ||
      !leave.branchId || staff.branchId !== leave.branchId || staff.id !== leave.staffId) return null
  const { status } = leave
  if (!['approved', 'rejected', 'cancelled'].includes(status)) return null

  const startDate = leaveDate(leave.startDate)
  const endDate = leaveDate(leave.endDate)
  const days = (Date.parse(endDate) - Date.parse(startDate)) / 86400000 + 1
  if (!(days >= 1)) return null
  const format = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  })
  const dates = format.formatRange(new Date(startDate), new Date(endDate))
  const title = `Leave ${status}`
  const body = `Your Branch Manager has ${status} your leave for ${dates} (${days} ${days === 1 ? 'day' : 'days'}).`
  const inbox = createNotification(tenantId, {
    recipientUserId: staff.userId,
    type: 'leave_decision',
    title,
    body,
    entityType: 'leave',
    entityId: leave.id,
    meta: { leaveId: leave.id, status, startDate, endDate, days },
  })
  const address = z.string().trim().email()
  const toEmail = [staff.email, staff.contactEmail].find(value => address.safeParse(value).success)
  if (toEmail) {
    void sendInventoryLeaveEmail({ toEmail: toEmail.trim(), title, body })
      .catch(error => console.error('[leaves] Email delivery failed:', error.message))
  }
  return inbox
}

// BM submitted personal leave → notify all tenant admins
export async function notifyAdminsOfLeaveRequest(tenantId, leave, { managerName, branchName }) {
  const adminIds = await listTenantAdminUserIds(tenantId)
  if (!adminIds.length) return []

  const name = managerName || 'Branch Manager'
  const branch = branchName || 'their branch'
  const dates = formatRange(leave.startDate, leave.endDate)

  // Short header + full detail body (bell / inbox)
  const title = 'New Leave Request From Employee'
  const body = `New leave request submitted by ${name} of branch (${branch}) for (${dates}) and awaiting your approval.`

  return createNotificationsForUsers(tenantId, adminIds, {
    type: 'leave_request',
    title,
    body,
    linkPath: `/admin/leaves?highlight=${leave.id}`,
    entityType: 'leave',
    entityId: leave.id,
    meta: {
      leaveId: leave.id,
      managerName: name,
      branchName: branch,
      startDate: leave.startDate,
      endDate: leave.endDate,
      reason: leave.reason || null,
    },
  })
}

// Admin decided BM leave → notify the requesting BM (in-app)
export async function notifyBmOfLeaveDecision(tenantId, leave, { status, decisionReason, decidedByName }) {
  if (!leave?.requestedBy) return null

  const approved = status === 'approved'
  const title = approved
    ? 'Your leave request was approved.'
    : 'Your leave request was rejected.'
  const reasonNote = decisionReason ? ` Reason: ${decisionReason}` : ''

  return createNotification(tenantId, {
    recipientUserId: leave.requestedBy,
    type: 'leave_decision',
    title,
    body: `Status: ${status}.${reasonNote}`,
    linkPath: `/branch/leaves?tab=mine&highlight=${leave.id}`,
    entityType: 'leave',
    entityId: leave.id,
    meta: {
      leaveId: leave.id,
      status,
      decisionReason: decisionReason || null,
      decidedByName: decidedByName || null,
      startDate: leave.startDate,
      endDate: leave.endDate,
    },
  })
}

// BM replenishment / low-stock request → notify IMs on the SAME branch only
export async function notifyInventoryManagersOfStockRequest(
  tenantId,
  request,
  { managerName, branchName } = {},
) {
  const branchId = request?.branchId || null
  if (!branchId) {
    console.warn('[notifications] stock_request missing branchId — skipping IM notify')
    return []
  }

  const imIds = await listInventoryManagerIdsForBranch(tenantId, branchId)
  if (!imIds.length) return []

  const name = managerName || 'Branch Manager'
  const branch = branchName || request.branchName || 'a branch'
  const product = request.productName || 'a product'
  const qty = Number(request.remainingQuantity)
  const qtyLabel = Number.isFinite(qty) ? String(Math.floor(qty)) : '—'
  const isAlert = request.kind === 'alert'
  const title = isAlert
    ? 'Low Stock Alert From Branch'
    : 'New Replenishment Request'
  const body = isAlert
    ? `${name} flagged low stock for ${product}. Required quantity: ${qtyLabel}. Open Inventory Overview → Stock Alerts, then add stock via Control → Stock In or Generate Order.`
    : `${name} requested ${qtyLabel} unit(s) of ${product}. Open Inventory Overview → Stock Alerts, then add stock via Control → Stock In or Generate Order.`

  // Deep-link: IM Dashboard → Stock Alerts & Requests (highlight row)
  return createNotificationsForUsers(tenantId, imIds, {
    type: 'stock_request',
    title,
    body,
    linkPath: `/inventory?focus=alerts&requestId=${request.id}`,
    entityType: 'stock_request',
    entityId: request.id,
    meta: {
      stockRequestId: request.id,
      productId: request.productId || null,
      productName: product,
      branchId,
      branchName: branch,
      managerName: name,
      kind: request.kind,
      requiredQuantity: Number.isFinite(qty) ? Math.floor(qty) : null,
    },
  })
}

// Daily-price item hit 0 stock → IMs of that branch restock (no price reminder; see D1/D2/D10)
export async function notifyInventoryManagersOfDailyItemOutOfStock(
  tenantId,
  { branchId, productId, productName },
) {
  if (!branchId) return []
  const imIds = await listInventoryManagerIdsForBranch(tenantId, branchId)
  if (!imIds.length) return []
  const name = productName || 'A daily price item'
  return createNotificationsForUsers(tenantId, imIds, {
    type: 'daily_item_out_of_stock',
    title: 'Daily Price Item Out of Stock',
    body: `${name} is out of stock. Please update stock via Control → Stock In.`,
    linkPath: '/inventory/control',
    entityType: 'product',
    entityId: productId,
    meta: { productId, productName: name, branchId },
  })
}

// POS (Local Admin) changed a selling price → IM + BM of that branch are informed (D5/D6, awareness only)
export async function notifyImAndBmOfPosPriceChange(
  tenantId,
  { branchId, productId, productName, oldPrice, newPrice, deviceId, changedBy, changedAt },
) {
  if (!branchId) return []
  const [imIds, bmIds] = await Promise.all([
    listInventoryManagerIdsForBranch(tenantId, branchId),
    listBranchManagerIdsForBranch(tenantId, branchId),
  ])
  const recipients = [...new Set([...imIds, ...bmIds])]
  if (!recipients.length) return []
  const when = changedAt ? new Date(changedAt).toISOString() : new Date().toISOString()
  return createNotificationsForUsers(tenantId, recipients, {
    type: 'pos_price_change',
    title: 'Price Changed From POS',
    body: `${productName}: ${oldPrice} → ${newPrice}. Changed by ${changedBy || 'POS user'} on ${deviceId || 'unknown device'} at ${when}. Waiting for IM approval.`,
    linkPath: '/inventory/pricing-approvals',
    entityType: 'product',
    entityId: productId,
    meta: { productId, productName, oldPrice, newPrice, deviceId: deviceId || null, changedBy: changedBy || null, changedAt: when, branchId },
  })
}

async function notifyImAndBm(tenantId, branchId, payload) {
  if (!branchId) return []
  const [imIds, bmIds] = await Promise.all([
    listInventoryManagerIdsForBranch(tenantId, branchId),
    listBranchManagerIdsForBranch(tenantId, branchId),
  ])
  const recipients = [...new Set([...imIds, ...bmIds])]
  if (!recipients.length) return []
  return createNotificationsForUsers(tenantId, recipients, payload)
}

// IM approved/rejected POS price changes → IM + BM (sales keep a price-dispute tag in Sales Management)
export async function notifyPriceApprovalResolved(
  tenantId,
  { branchId, productId, productName, status, originalPrice, posPrice },
) {
  const approved = status === 'approved'
  return notifyImAndBm(tenantId, branchId, {
    type: 'pos_price_resolved',
    title: approved ? 'POS Price Approved' : 'POS Price Rejected',
    body: approved
      ? `${productName}: POS price ${posPrice} approved and now official.`
      : `${productName}: POS price ${posPrice} rejected. Price reverted to ${originalPrice}. Sales made at ${posPrice} are kept and tagged as price disputes.`,
    linkPath: '/inventory/pricing-approvals',
    entityType: 'product',
    entityId: productId,
    meta: { productId, productName, status, originalPrice, posPrice, branchId },
  })
}

// IM set a newer price than a pending POS change → Last Write Wins, both are informed
export async function notifyPosPriceSuperseded(
  tenantId,
  { branchId, productId, productName, posPrice, newPrice },
) {
  return notifyImAndBm(tenantId, branchId, {
    type: 'pos_price_superseded',
    title: 'POS Price Overridden',
    body: `${productName}: POS price ${posPrice} was replaced by the newer price ${newPrice}. Sales made at ${posPrice} stay tagged as price disputes.`,
    linkPath: '/inventory/pricing-approvals',
    entityType: 'product',
    entityId: productId,
    meta: { productId, productName, posPrice, newPrice, branchId },
  })
}

function formatRange(start, end) {
  const opts = { weekday: 'short', month: 'short', day: 'numeric' }
  const a = start ? new Date(start) : null
  const b = end ? new Date(end) : null
  if (!a || Number.isNaN(a.getTime()) || !b || Number.isNaN(b.getTime())) return '—'
  const left = a.toLocaleDateString('en-US', opts)
  const right = b.toLocaleDateString('en-US', opts)
  return left === right ? left : `${left} – ${right}`
}

// BM created a holiday → notify all tenant admins
function holidayAudience(holiday, assignedEmployees) {
  if (holiday?.isAllEmployees !== false || !assignedEmployees.length) return ''

  const names = assignedEmployees.map((employee) => employee.fullName?.trim()).filter(Boolean)
  if (!names.length) return ` for ${assignedEmployees.length} specific ${assignedEmployees.length === 1 ? 'employee' : 'employees'}`

  const shown = names.slice(0, 5)
  const more = assignedEmployees.length - shown.length
  return ` for specific employees: ${shown.join(', ')}${more ? ` and ${more} more` : ''}`
}

export async function notifyAdminsOfHoliday(
  tenantId,
  holiday,
  { managerName, branchName, assignedEmployees = [] } = {},
) {
  const adminIds = await listTenantAdminUserIds(tenantId)
  if (!adminIds.length) return []

  const name = holiday?.name || 'Holiday'
  const branch = branchName || 'a branch'
  const audience = holidayAudience(holiday, assignedEmployees)
  const manager = managerName || 'Branch Manager'
  const dates = formatRange(holiday.startDate, holiday.endDate || holiday.startDate)

  return createNotificationsForUsers(tenantId, adminIds, {
    type: 'holiday_created',
    title: 'New Holiday Scheduled',
    body: `Branch: ${branch}. Holiday: ${name}${audience}. Date(s): ${dates}. Created by: ${manager}.`,
    linkPath: '/admin/notifications',
    entityType: 'holiday',
    entityId: holiday.id,
    meta: {
      holidayId: holiday.id,
      holidayName: name,
      branchName: branch,
      managerName: manager,
      startDate: holiday.startDate,
      endDate: holiday.endDate || holiday.startDate,
    },
  })
}

// BM created a holiday → notify branch staff / cashiers (exclude creator + admins)
export async function notifyBranchUsersOfHoliday(
  tenantId,
  holiday,
  { managerName, branchName, excludeUserId, assignedEmployees = [] } = {},
) {
  const branchId = holiday?.branchId || null
  if (!branchId) return []

  const recipients = await listBranchNotificationRecipients(tenantId, branchId, {
    excludeUserIds: excludeUserId ? [excludeUserId] : [],
  })
  if (!recipients.length) return []

  const name = holiday?.name || 'Holiday'
  const branch = branchName || 'your branch'
  const manager = managerName || 'Branch Manager'
  const dates = formatRange(holiday.startDate, holiday.endDate || holiday.startDate)

  const payload = {
    type: 'holiday_created',
    title: 'Holiday Announced',
    body: `${name} at ${branch} on ${dates}. Created by ${manager}.`,
    linkPath: '/branch/holidays',
    entityType: 'holiday',
    entityId: holiday.id,
    meta: {
      holidayId: holiday.id,
      holidayName: name,
      branchName: branch,
      managerName: manager,
      startDate: holiday.startDate,
      endDate: holiday.endDate || holiday.startDate,
    },
  }
  const audience = holidayAudience(holiday, assignedEmployees)
  if (!audience) return createNotificationsForUsers(tenantId, recipients.map(({ id }) => id), payload)

  const inventoryManagerIds = []
  const otherIds = []
  for (const { id, roleId } of recipients) {
    const group = roleId === ROLE_IDS[ROLES.INVENTORY_MANAGER] ? inventoryManagerIds : otherIds
    group.push(id)
  }
  const named = await createNotificationsForUsers(tenantId, inventoryManagerIds, {
    ...payload,
    body: `${name}${audience}. ${branch}, ${dates}. Created by ${manager}.`,
  })
  const generic = await createNotificationsForUsers(tenantId, otherIds, payload)
  return [...named, ...generic]
}

// IM submitted order request → notify Branch Managers (Demand Requests)
export async function notifyBranchManagersOfOrderRequest(
  tenantId,
  order,
  { inventoryManagerName, itemCount, companyCount } = {},
) {
  const branchId = order?.branchId || null
  const bmIds = await listBranchManagerIdsForBranch(tenantId, branchId)
  if (!bmIds.length) return []

  const imName = inventoryManagerName || 'Inventory Manager'
  const orderRef = order?.orderNumber || order?.id || '—'
  const items = Number(itemCount) || 0
  const companies = Number(companyCount) || 0

  return createNotificationsForUsers(tenantId, bmIds, {
    type: 'order_request_submitted',
    title: 'New Order Request',
    body: `${imName} has submitted a new order request (Order #${orderRef}) containing ${items} items from ${companies} supplier(s). Please review in Inventory Monitoring → Demand Requests.`,
    linkPath: `/branch/inventory?tab=demand&highlight=${order.id}`,
    entityType: 'purchase_order',
    entityId: order.id,
    meta: {
      purchaseOrderId: order.id,
      orderNumber: orderRef,
      inventoryManagerName: imName,
      itemCount: items,
      companyCount: companies,
      branchId,
      branchName: order?.branchName || null,
    },
  })
}

// BM approved order → notify submitting Inventory Manager
export async function notifyInventoryManagerOfOrderApproved(
  tenantId,
  order,
  { branchManagerName } = {},
) {
  if (!order?.createdBy) return null
  const bmName = branchManagerName || 'Branch Manager'
  const orderRef = order?.orderNumber || order?.id || '—'

  return createNotification(tenantId, {
    recipientUserId: order.createdBy,
    type: 'order_request_approved',
    title: 'Order Request Approved',
    body: `Your order request (Order #${orderRef}) has been approved by ${bmName}. You can now proceed with receiving the items.`,
    linkPath: `/inventory/orders/${order.id}`,
    entityType: 'purchase_order',
    entityId: order.id,
    meta: {
      purchaseOrderId: order.id,
      orderNumber: orderRef,
      branchManagerName: bmName,
      status: 'approved',
    },
  })
}

// BM rejected order → notify submitting Inventory Manager
export async function notifyInventoryManagerOfOrderRejected(
  tenantId,
  order,
  { branchManagerName, rejectionNotes } = {},
) {
  if (!order?.createdBy) return null
  const bmName = branchManagerName || 'Branch Manager'
  const orderRef = order?.orderNumber || order?.id || '—'
  const notes = rejectionNotes ? ` Notes: ${rejectionNotes}` : ''

  return createNotification(tenantId, {
    recipientUserId: order.createdBy,
    type: 'order_request_rejected',
    title: 'Order Request Rejected',
    body: `Your order request (Order #${orderRef}) has been rejected by ${bmName}. Please create a new order request if needed.${notes}`,
    linkPath: `/inventory/orders/${order.id}`,
    entityType: 'purchase_order',
    entityId: order.id,
    meta: {
      purchaseOrderId: order.id,
      orderNumber: orderRef,
      branchManagerName: bmName,
      rejectionNotes: rejectionNotes || null,
      status: 'rejected',
    },
  })
}

// IM recorded a receival round → notify Branch Managers (TL §6 / §7)
export async function notifyBranchManagersOfItemsReceived(
  tenantId,
  order,
  { inventoryManagerName, lineCount, totalUnits, completed = false } = {},
) {
  const branchId = order?.branchId || null
  const bmIds = await listBranchManagerIdsForBranch(tenantId, branchId)
  if (!bmIds.length) return []

  const imName = inventoryManagerName || 'Inventory Manager'
  const orderRef = order?.orderNumber || order?.id || '—'
  const lines = Number(lineCount) || 0
  const units = Number(totalUnits) || 0

  if (completed) {
    return createNotificationsForUsers(tenantId, bmIds, {
      type: 'order_receival_completed',
      title: 'Order Receival Completed',
      body: `${imName} marked Order #${orderRef} as fully received. Stock is in the ledger.`,
      linkPath: `/branch/inventory?tab=demand&highlight=${order.id}`,
      entityType: 'purchase_order',
      entityId: order.id,
      meta: {
        purchaseOrderId: order.id,
        orderNumber: orderRef,
        inventoryManagerName: imName,
        status: 'received',
        branchId,
      },
    })
  }

  return createNotificationsForUsers(tenantId, bmIds, {
    type: 'order_items_received',
    title: 'Order Items Received',
    body: `${imName} recorded a receival on Order #${orderRef}: ${lines} line(s), ${units} unit(s) stocked in.`,
    linkPath: `/branch/inventory?tab=demand&highlight=${order.id}`,
    entityType: 'purchase_order',
    entityId: order.id,
    meta: {
      purchaseOrderId: order.id,
      orderNumber: orderRef,
      inventoryManagerName: imName,
      lineCount: lines,
      totalUnits: units,
      status: 'partially_received',
      branchId,
    },
  })
}

// TL §10.3 — supplier invoice emailed → notify Branch Managers (in-app)
export async function notifyBranchManagersOfInvoiceEmailed(
  tenantId,
  order,
  { invoiceNumber, supplierName, sentTo, stubbed = false, actorName } = {},
) {
  const branchId = order?.branchId || null
  const bmIds = await listBranchManagerIdsForBranch(tenantId, branchId)
  if (!bmIds.length) return []

  const orderRef = order?.orderNumber || order?.id || '—'
  const inv = invoiceNumber || '—'
  const who = actorName || 'A team member'
  const title = stubbed ? 'Invoice email stubbed (SMTP off)' : 'Invoice emailed to supplier'
  const body = stubbed
    ? `${who} prepared invoice ${inv} for order #${orderRef} (${supplierName || 'supplier'}) to ${sentTo || '—'}, but SMTP is not configured.`
    : `${who} emailed invoice ${inv} for order #${orderRef} to ${sentTo || 'the supplier'} (${supplierName || 'supplier'}).`

  return createNotificationsForUsers(tenantId, bmIds, {
    type: 'order_invoice_emailed',
    title,
    body,
    linkPath: `/branch/inventory?tab=demand&highlight=${order.id}`,
    entityType: 'purchase_order',
    entityId: order.id,
    meta: {
      purchaseOrderId: order.id,
      orderNumber: orderRef,
      invoiceNumber: inv,
      supplierName: supplierName || null,
      sentTo: sentTo || null,
      stubbed: Boolean(stubbed),
      actorName: who,
    },
  })
}

// IM added custom variant → notify BMs on the SAME branch only
export async function notifyBranchManagersOfCustomVariants(
  tenantId,
  { productId, productName, creatorName, additions, branchId = null } = {},
) {
  const rows = Array.isArray(additions) ? additions : []
  const actionable = rows.filter(
    (row) =>
      row?.typeCreated ||
      (Array.isArray(row?.values) && row.values.some((v) => v?.created)),
  )
  if (!actionable.length) return []

  const bmIds = await listBranchManagerIdsForBranch(tenantId, branchId)
  if (!bmIds.length) return []

  const product = productName || 'a product'
  const creator = creatorName || 'Inventory Manager'
  const summary = actionable
    .map((row) => {
      const newValues = (row.values || [])
        .filter((v) => v?.created)
        .map((v) => v.name)
      const typeLabel = row.typeCreated ? `${row.typeName} (new type)` : row.typeName
      if (!newValues.length && row.typeCreated) return typeLabel
      if (!newValues.length) return null
      return `${typeLabel}: ${newValues.join(', ')}`
    })
    .filter(Boolean)
    .join('; ')

  const title = 'New Custom Variant Added to Catalog'
  const body = `${creator} added custom variant data on “${product}”. ${summary}.`

  return createNotificationsForUsers(tenantId, bmIds, {
    type: 'custom_variant_catalog',
    title,
    body,
    linkPath: '/branch/logs',
    entityType: 'product',
    entityId: productId || null,
    meta: {
      productId: productId || null,
      productName: product,
      creatorName: creator,
      branchId: branchId || null,
      additions: actionable,
    },
  })
}

// Email changed → in-app notification (no email sent).
// role = branch_manager -> notify all tenant admins.
// role = inventory_manager -> notify that branch's Branch Manager(s).
// Other roles: do nothing. The actor is skipped as a recipient.
export async function notifyEmailChanged(tenantId, {
  userName,
  role,
  branchId,
  branchName,
  oldEmail,
  newEmail,
  actorUserId,
} = {}) {
  const norm = (v) => String(v || '').trim().toLowerCase()
  const o = norm(oldEmail)
  const n = norm(newEmail)
  if (!o || !n || o === n) return []

  let recipientIds
  let type
  let title
  let body
  let linkPath

  if (role === ROLES.BRANCH_MANAGER) {
    recipientIds = await listTenantAdminUserIds(tenantId)
    type = 'branch_manager_email_changed'
    title = 'Branch Manager email changed'
    body = `Branch Manager "${userName || 'Branch Manager'}" of branch "${branchName || 'a branch'}" changed their email from ${oldEmail} to ${newEmail}.`
    linkPath = '/admin/branches'
  } else if (role === ROLES.INVENTORY_MANAGER) {
    recipientIds = await listBranchManagerIdsForBranch(tenantId, branchId)
    type = 'inventory_manager_email_changed'
    title = 'Inventory Manager email changed'
    body = `Inventory Manager "${userName || 'Inventory Manager'}" changed their email from ${oldEmail} to ${newEmail}.`
    linkPath = '/branch/staff'
  } else {
    return []
  }

  if (!recipientIds || !recipientIds.length) return []

  // Skip the actor as a recipient.
  const filtered = actorUserId ? recipientIds.filter((id) => id !== actorUserId) : recipientIds
  if (!filtered.length) return []

  return createNotificationsForUsers(tenantId, filtered, {
    type,
    title,
    body,
    linkPath,
    entityType: null,
    entityId: null,
    meta: {
      userName,
      role,
      branchId: branchId || null,
      branchName: branchName || null,
      oldEmail,
      newEmail,
      actorUserId: actorUserId || null,
    },
  })
}

export async function notifyInventoryProfileChanged(tenantId, user, changes) {
  if (user.role !== ROLES.INVENTORY_MANAGER || !user.branchId || !changes.length) return []

  const managers = await listBranchManagerIdsForBranch(tenantId, user.branchId)
  const recipients = managers.filter((id) => id !== user.id)
  if (!recipients.length) return []

  const fields = new Intl.ListFormat('en').format(changes)
  return createNotificationsForUsers(tenantId, recipients, {
    type: 'inventory_manager_profile_changed',
    title: 'Inventory Manager profile updated',
    body: (user.fullName || 'Inventory Manager') + ' changed their ' + fields + '.',
    linkPath: '/branch/staff',
    meta: { actorUserId: user.id, branchId: user.branchId, changes },
  })
}
