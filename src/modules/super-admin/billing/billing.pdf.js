// Invoice PDF (decision D26). One renderer for Super Admin and B2B so both show the same document.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import PDFDocument from 'pdfkit'

const LOGO = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../assets/fluxone-logo.png')

const INK = '#111827'
const MUTED = '#6B7280'
const LINE = '#E5E7EB'
const BAND = '#F3F4F6'
const PANEL = '#F9FAFB'
const M = 50            // page margin
const PAGE_W = 595      // A4 width in points
const RIGHT = PAGE_W - M
const W = RIGHT - M     // content width
const AMOUNT_W = 120

const STATUS_COLORS = {
  paid: ['#DCFCE7', '#166534'],
  unpaid: ['#FEF3C7', '#92400E'],
  overdue: ['#FEE2E2', '#991B1B'],
}

const money = (n) => `PKR ${Number(n || 0).toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`

function itemsOf(items) {
  if (!Array.isArray(items)) return []
  return items.map((i) => ({ description: String(i.description || ''), amount: Number(i.amount || 0) }))
}

// Small uppercase label with its value under it. Returns the y below the field.
function field(doc, x, y, label, value, width) {
  const text = value || '-'
  doc.fillColor(MUTED).fontSize(8).text(label.toUpperCase(), x, y, { width, characterSpacing: 0.4 })
  doc.fillColor(INK).fontSize(10)
  doc.text(text, x, y + 13, { width })
  return y + 13 + doc.heightOfString(text, { width }) + 12
}

// Rounded status badge. Returns its width.
function badge(doc, x, y, text, key) {
  const [bg, fg] = STATUS_COLORS[key] || ['#E5E7EB', '#374151']
  const label = String(text || '').toUpperCase()
  doc.font('Helvetica-Bold').fontSize(8)
  const w = doc.widthOfString(label, { characterSpacing: 0.4 }) + 20
  doc.roundedRect(x, y, w, 18, 9).fill(bg)
  doc.fillColor(fg).text(label, x, y + 5, { width: w, align: 'center', characterSpacing: 0.4 })
  doc.font('Helvetica')
  return w
}

// `inv` fields: displayId, companyName, planName, type, periodStart, periodEnd, issueDate, dueDate,
// status, paidAt, paymentMethod, paymentReference, amount, currency, items, support { supportEmail, supportPhone }
export function invoicePdf(inv) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: M, info: { Title: inv.displayId || 'Invoice', Author: 'Flux One' } })
    const chunks = []
    doc.on('data', (c) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    // Header: title on the left, logo top right. A missing logo file must not stop the invoice from being produced.
    try {
      doc.image(LOGO, RIGHT - 78, M, { width: 78 })
    } catch (err) {
      console.error('[billing] invoice logo not drawn:', err.message)
    }
    doc.fillColor(MUTED).fontSize(9).text('INVOICE', M, M + 4, { characterSpacing: 0.6 })
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(22).text(inv.displayId || '', M, M + 18)
    doc.font('Helvetica')
    const statusKey = String(inv.status || '').toLowerCase()
    badge(doc, M, M + 52, inv.status, statusKey)

    const top = 160
    doc.moveTo(M, top).lineTo(RIGHT, top).strokeColor(LINE).lineWidth(1).stroke()

    // Details in two columns.
    const gap = 30
    const colW = (W - gap) / 2
    const colR = M + colW + gap
    const planLine = inv.type ? `${inv.planName || '-'} (${inv.type})` : inv.planName
    let yL = top + 18
    let yR = top + 18
    yL = field(doc, M, yL, 'Billed to', inv.companyName, colW)
    yL = field(doc, M, yL, 'Plan', planLine, colW)
    yR = field(doc, colR, yR, 'Issue date', inv.issueDate, colW)
    yR = field(doc, colR, yR, 'Due date', inv.dueDate, colW)
    yR = field(doc, colR, yR, 'Billing period', inv.periodStart ? `${inv.periodStart} to ${inv.periodEnd}` : 'One-time license', colW)

    // Items table.
    let y = Math.max(yL, yR) + 10
    const descW = W - AMOUNT_W
    doc.rect(M, y, W, 24).fill(BAND)
    doc.fillColor(MUTED).fontSize(8).font('Helvetica-Bold')
    doc.text('DESCRIPTION', M + 10, y + 9, { width: descW - 10, characterSpacing: 0.4 })
    doc.text('AMOUNT', RIGHT - AMOUNT_W, y + 9, { width: AMOUNT_W - 10, align: 'right', characterSpacing: 0.4 })
    doc.font('Helvetica')
    y += 24

    const items = itemsOf(inv.items)
    if (!items.length) items.push({ description: inv.planName || 'Plan', amount: inv.amount })
    for (const it of items) {
      doc.fillColor(INK).fontSize(10)
      const textH = doc.heightOfString(it.description, { width: descW - 10 })
      const rowH = Math.max(textH, 12) + 14
      doc.text(it.description, M + 10, y + 7, { width: descW - 10 })
      doc.text(money(it.amount), RIGHT - AMOUNT_W, y + 7, { width: AMOUNT_W - 10, align: 'right' })
      y += rowH
      doc.moveTo(M, y).lineTo(RIGHT, y).strokeColor(LINE).lineWidth(0.5).stroke()
    }

    // Total.
    y += 12
    doc.fillColor(MUTED).fontSize(10).text('Total due', RIGHT - AMOUNT_W - 130, y + 3, { width: 120, align: 'right' })
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(13)
    doc.text(money(inv.amount), RIGHT - AMOUNT_W, y, { width: AMOUNT_W - 10, align: 'right' })
    doc.font('Helvetica')
    y += 34

    // Enterprise licence: the full payment schedule, so every milestone and its price is visible (Flow 8.1).
    const schedule = inv.licenseSchedule
    if (schedule?.milestones?.length) {
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(10).text(`Payment schedule for ${schedule.name}`, M, y)
      y += 18
      doc.rect(M, y, W, 22).fill(BAND)
      doc.fillColor(MUTED).fontSize(8).font('Helvetica-Bold')
      doc.text('MILESTONE', M + 10, y + 8, { width: 200, characterSpacing: 0.4 })
      doc.text('SEND DATE', M + 220, y + 8, { width: 90, characterSpacing: 0.4 })
      doc.text('DUE DATE', M + 320, y + 8, { width: 90, characterSpacing: 0.4 })
      doc.text('STATUS', M + 420, y + 8, { width: 70, characterSpacing: 0.4 })
      doc.text('AMOUNT', RIGHT - AMOUNT_W, y + 8, { width: AMOUNT_W - 10, align: 'right', characterSpacing: 0.4 })
      doc.font('Helvetica')
      y += 22
      const LABEL = { scheduled: 'Not issued', unpaid: 'Unpaid', overdue: 'Overdue', paid: 'Paid', cancelled: 'Cancelled' }
      for (const m of schedule.milestones) {
        doc.fillColor(INK).fontSize(9)
        doc.text(`${m.seq}. ${m.name}`, M + 10, y + 7, { width: 200 })
        doc.text(m.sendOn || '-', M + 220, y + 7, { width: 90 })
        doc.text(m.dueDate || '-', M + 320, y + 7, { width: 90 })
        doc.text(LABEL[m.status] || m.status, M + 420, y + 7, { width: 70 })
        doc.text(money(m.amount), RIGHT - AMOUNT_W, y + 7, { width: AMOUNT_W - 10, align: 'right' })
        y += 22
        doc.moveTo(M, y).lineTo(RIGHT, y).strokeColor(LINE).lineWidth(0.5).stroke()
      }
      doc.fillColor(MUTED).fontSize(9).text(`Licence fee ${money(schedule.fee)}. Licence issue date ${schedule.issueDate}.`, M, y + 6, { width: W })
      if (schedule.notes) doc.fillColor(INK).fontSize(9).text(`Notes: ${schedule.notes}`, M, doc.y + 4, { width: W })
      y = doc.y + 16
    }

    // Payment record, once paid.
    const hasPayment = statusKey === 'paid' && (inv.paidAt || inv.paymentMethod || inv.paymentReference)
    if (hasPayment) {
      const boxH = 62
      doc.roundedRect(M, y, W, boxH, 6).fill(PANEL)
      const cw = (W - 40) / 3
      field(doc, M + 16, y + 12, 'Paid on', inv.paidAt, cw)
      field(doc, M + 16 + cw, y + 12, 'Payment method', inv.paymentMethod, cw)
      field(doc, M + 16 + cw * 2, y + 12, 'Reference', inv.paymentReference, cw)
      y += boxH + 14
    }
    if (statusKey === 'paid' && Number(inv.amount) === 0) {
      doc.fillColor(INK).fontSize(10).text('No payment is needed for this plan.', M, y)
      y += 24
    }

    // Footer notes.
    const footY = 740
    doc.moveTo(M, footY).lineTo(RIGHT, footY).strokeColor(LINE).lineWidth(1).stroke()
    doc.fillColor(MUTED).fontSize(8)
    doc.text('No refunds are issued for unused time. Plan changes are adjusted as shown above.', M, footY + 10, { width: W })
    const contact = [inv.support?.supportEmail, inv.support?.supportPhone].filter(Boolean).join('  ·  ')
    if (contact) doc.text(`For payment questions, contact ${contact}`, M, doc.y + 4, { width: W })
    doc.end()
  })
}

export function invoiceFileName(displayId) {
  return `${String(displayId || 'invoice').replace(/[^A-Za-z0-9-]/g, '')}.pdf`
}
