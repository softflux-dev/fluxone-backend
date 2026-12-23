// Invoice PDF (decision D26). One renderer for Super Admin and B2B so both show the same document.
import PDFDocument from 'pdfkit'

const money = (n) => `PKR ${Number(n || 0).toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`

function itemsOf(items) {
  if (!Array.isArray(items)) return []
  return items.map((i) => ({ description: String(i.description || ''), amount: Number(i.amount || 0) }))
}

// `inv` fields: displayId, companyName, planName, type, periodStart, periodEnd, issueDate, dueDate,
// status, paidAt, paymentMethod, paymentReference, amount, currency, items, support { supportEmail, supportPhone }
export function invoicePdf(inv) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 })
    const chunks = []
    doc.on('data', (c) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    doc.fontSize(20).text('Flux One', { continued: false })
    doc.fontSize(10).fillColor('#555').text('Invoice')
    doc.moveDown()
    doc.fillColor('#000').fontSize(14).text(inv.displayId || '')
    doc.fontSize(10).text(`Status: ${String(inv.status || '').toUpperCase()}`)
    doc.moveDown()

    const row = (label, value) => doc.fontSize(10).text(`${label}: ${value || '-'}`)
    row('Company', inv.companyName)
    row('Plan', inv.planName)
    row('Type', inv.type)
    row('Billing period', inv.periodStart ? `${inv.periodStart} to ${inv.periodEnd}` : 'One-time license')
    row('Issue date', inv.issueDate)
    row('Due date', inv.dueDate)
    if (inv.paidAt) row('Paid on', inv.paidAt)
    if (inv.paymentMethod) row('Payment method', inv.paymentMethod)
    if (inv.paymentReference) row('Payment reference', inv.paymentReference)
    doc.moveDown()

    doc.fontSize(11).text('Pricing breakdown')
    doc.moveDown(0.3)
    const items = itemsOf(inv.items)
    if (!items.length) items.push({ description: inv.planName || 'Plan', amount: inv.amount })
    for (const it of items) {
      doc.fontSize(10).text(it.description, { continued: true, width: 380 })
      doc.text(money(it.amount), { align: 'right' })
    }
    doc.moveDown(0.5)
    doc.fontSize(11).text(`Total due: ${money(inv.amount)}`, { align: 'right' })
    if (inv.status === 'paid' && Number(inv.amount) === 0) {
      doc.moveDown().fontSize(10).text('No payment is needed for this plan.')
    }
    doc.moveDown()
    doc.fontSize(9).fillColor('#555').text('No refunds are issued for unused time. Plan changes are adjusted as shown above.')
    if (inv.support?.supportEmail || inv.support?.supportPhone) {
      doc.text(`For payment questions contact ${inv.support.supportEmail || ''} ${inv.support.supportPhone || ''}`.trim())
    }
    doc.end()
  })
}

export function invoiceFileName(displayId) {
  return `${String(displayId || 'invoice').replace(/[^A-Za-z0-9-]/g, '')}.pdf`
}
