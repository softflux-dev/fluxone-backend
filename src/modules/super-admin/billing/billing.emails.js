// Billing email content (spec 6). Every billing email uses the shared FluxOne email shell (same design as the
// other transactional emails) and ends with a button to the page in the B2B portal where the change is shown.
import { MAIL_BRAND, emailButton, emailShell, escapeHtml } from '../../../mail/templates/layout.js'

const b = MAIL_BRAND
const money = (n) => `PKR ${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`

// Where the buttons point: the B2B portal (CLIENT_ORIGIN, first entry if it is a list). COMPANY_APP_URL overrides it.
// Without either, the email has no button and says where to look instead.
const portalUrl = (path) => {
  const origin = process.env.COMPANY_APP_URL || (process.env.CLIENT_ORIGIN || '').split(',')[0].trim()
  const base = origin.replace(/\/$/, '')
  return base ? `${base}${path}` : null
}
const INVOICES_PATH = '/admin/invoices' // the B2B billing page: plan, usage, banners and invoices

const para = (s) => `<p style="margin:0 0 16px;color:#334155;">${s}</p>`
const heading = (s) => `<h1 style="margin:0 0 8px;font-size:22px;color:${b.deep};">${escapeHtml(s)}</h1>`

// A small label/value table, used for invoice and plan details.
function detailsTable(rows) {
  if (!rows.length) return ''
  const cells = rows.map(([label, value]) => `<tr>
      <td style="padding:9px 14px;font-size:13px;color:${b.muted};border-bottom:1px solid ${b.line};">${escapeHtml(label)}</td>
      <td align="right" style="padding:9px 14px;font-size:14px;font-weight:600;color:${b.ink};border-bottom:1px solid ${b.line};">${escapeHtml(value)}</td>
    </tr>`).join('')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;border:1px solid ${b.line};border-radius:12px;border-collapse:separate;overflow:hidden;">${cells}</table>`
}

// A call-out box for the most important line (for example the grace-period deadline).
const notice = (s, tone = 'soft') => `<div style="margin:0 0 20px;padding:14px 16px;border-radius:12px;background:${tone === 'warn' ? '#fdf2f8' : b.soft};border:1px solid ${b.line};font-size:14px;line-height:1.55;color:${b.ink};">${s}</div>`

// Each template returns the parts of the email. buildBillingEmail turns them into text and HTML.
const TEMPLATES = {
  issued: (v) => ({
    subject: `Your Flux One invoice ${v.invoiceId}`,
    heading: 'Your new invoice is ready',
    paragraphs: [`Your invoice for ${v.plan} (${v.period}) has been issued.`],
    details: [['Invoice', v.invoiceId], ['Plan', v.plan], ['Period', v.period], ['Amount', money(v.amount)], ['Due date', v.dueDate]],
    footer: `For payment details, contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View invoice',
  }),
  upcoming: (v) => ({
    subject: `Invoice ${v.invoiceId} is due on ${v.dueDate}`,
    heading: 'Payment reminder',
    paragraphs: [`Invoice ${v.invoiceId} is due on ${v.dueDate}.`],
    details: [['Invoice', v.invoiceId], ['Amount', money(v.amount)], ['Due date', v.dueDate]],
    cta: 'View invoice',
  }),
  due_today: (v) => ({
    subject: `Invoice ${v.invoiceId} is due today`,
    heading: 'Payment due today',
    paragraphs: [`Invoice ${v.invoiceId} is due today, ${v.dueDate}.`],
    details: [['Invoice', v.invoiceId], ['Amount', money(v.amount)]],
    cta: 'View invoice',
  }),
  overdue: (v) => ({
    subject: `Invoice ${v.invoiceId} is overdue`,
    heading: 'Invoice overdue',
    paragraphs: [`Invoice ${v.invoiceId} was due on ${v.dueDate} and has not been received.`],
    details: [['Invoice', v.invoiceId], ['Amount', money(v.amount)], ['Was due', v.dueDate]],
    footer: `Please contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View invoice',
  }),
  paid: (v) => ({
    subject: `Payment received for invoice ${v.invoiceId}`,
    heading: 'Payment received',
    paragraphs: [`Thank you. We have received your payment for invoice ${v.invoiceId}.`],
    details: [['Invoice', v.invoiceId], ['Amount', money(v.amount)], ['Paid on', v.paidDate]],
    cta: 'View invoice',
  }),
  cancelled: (v) => ({
    subject: `Invoice ${v.invoiceId} has been cancelled`,
    heading: 'Invoice cancelled',
    paragraphs: [`Invoice ${v.invoiceId} has been cancelled. No payment is needed for it.`],
    details: [['Invoice', v.invoiceId], ['Amount', money(v.amount)], ['Reason', v.reason]],
    cta: 'View invoices',
  }),
  // Flow 8.4: the licence issue date has come with milestones still unpaid. Sent once per licence. Nothing is blocked.
  licence_incomplete: (v) => ({
    subject: `Payment for ${v.plan} is incomplete`,
    heading: 'A licence payment is outstanding',
    paragraphs: [`The licence issue date for ${v.plan} has been reached, and not all of its milestone payments have been received.`, 'Please clear the outstanding milestones.'],
    notice: 'Your access is not affected by this reminder.',
    footer: `Contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View invoices',
  }),
  // Flow 8.3: the last milestone has been paid.
  licence_fully_paid: (v) => ({
    subject: `${v.plan} is fully paid`,
    heading: 'Your licence is fully paid',
    paragraphs: [`All milestone payments for ${v.plan} have been received. Thank you.`],
    footer: `Contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View invoices',
  }),
  plan_changed: (v) => ({
    subject: `Your plan has been changed to ${v.plan}`,
    heading: 'Your plan has changed',
    paragraphs: [`Your plan is now ${v.plan}, effective ${v.effectiveOn}.`, v.detail || ''].filter(Boolean),
    details: [['New plan', v.plan], ['Effective', v.effectiveOn]],
    footer: `For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View my plan',
  }),
  // Flow 6: a tier edit reaches the company at its next billing cycle (v.effectiveOn).
  tier_changed: (v) => ({
    subject: v.good ? `Good news! Your ${v.plan} plan now includes more` : `Your ${v.plan} plan is changing on ${v.effectiveOn}`,
    heading: v.good ? 'Good news: your plan now includes more' : 'Your plan is changing',
    paragraphs: [
      `Your ${v.plan} plan changes from ${v.effectiveOn}. Until then your current plan and prices apply.`,
      v.lines || '',
      v.overNote || '',
    ].filter(Boolean),
    footer: `For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View my plan',
  }),
  // Spec 8 (48-hour rule): the grace period after a downgrade, and when the system blocks the excess.
  over_limit_started: (v) => ({
    subject: 'Action needed: your company is over its plan limit',
    heading: 'Your company is over its plan limit',
    paragraphs: [
      `The number of ${v.item} on your plan ${v.plan} is above its limit.`,
      `Please reduce it within ${v.hours} hours${v.blockAt ? `, by ${v.blockAt}` : ''}. New items cannot be added while you are over the limit.`,
      'If you do not get back within the limit in time, the system will automatically block the extra items until they match your plan. Nothing is deleted, and you can unblock items again once there is room.',
    ],
    notice: v.blockAt ? `Deadline: the system blocks the extra items after ${v.blockAt}.` : `Deadline: the system blocks the extra items after ${v.hours} hours.`,
    footer: `For help, contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'Fix usage now',
    warn: true,
  }),
  over_limit_reminder: (v) => ({
    subject: 'Reminder: your company is still over its plan limit',
    heading: 'Still over your plan limit',
    paragraphs: [`About ${v.hours} hours are left before the system blocks the extra items on your plan.`, 'Reduce your items now, or contact support to change your plan.'],
    footer: `Contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'Fix usage now',
    warn: true,
  }),
  free_plan: (v) => ({
    subject: `Your Flux One plan ${v.plan} is free`,
    heading: 'Your plan is free',
    paragraphs: [`Your plan ${v.plan} is free. No payment is needed.`, `Invoice ${v.invoiceId} of PKR 0 is recorded as Paid.`],
    footer: `For questions, contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View invoices',
  }),
  usage_warning: (v) => ({
    subject: `You have used ${v.percent}% of your ${v.item} limit`,
    heading: `You have used ${v.percent}% of your limit`,
    paragraphs: [`Your company has used ${v.used} of ${v.limit} ${v.item} on the ${v.plan} plan.`, 'To upgrade, contact support.'],
    footer: `Contact ${v.supportEmail} or ${v.supportPhone}.`,
    cta: 'View my plan',
  }),
}

// Builds { subject, text, html } for a billing template. `vars` are the queued values plus name and support contact.
export function buildBillingEmail(template, vars) {
  const render = TEMPLATES[template]
  if (!render) return null
  const c = render(vars)
  const url = portalUrl(INVOICES_PATH)
  const text = [
    `Hello ${vars.name},`,
    c.heading,
    ...c.paragraphs,
    ...(c.details || []).map(([label, value]) => `${label}: ${value}`),
    c.notice,
    c.footer,
    url ? `${c.cta}: ${url}` : `Sign in to the Flux One portal to ${c.cta.toLowerCase()}.`,
    '— Flux One',
  ].filter(Boolean).join('\n\n')
  const bodyHtml = `${heading(c.heading)}
    ${para(`Hello ${escapeHtml(vars.name)},`)}
    ${c.paragraphs.map((p) => para(escapeHtml(p))).join('')}
    ${c.notice ? notice(escapeHtml(c.notice), c.warn ? 'warn' : 'soft') : ''}
    ${detailsTable(c.details || [])}
    ${url ? emailButton(url, c.cta) : para(`<span style="font-size:13px;color:${b.muted};">Sign in to the Flux One portal to ${escapeHtml(c.cta.toLowerCase())}.</span>`)}
    ${c.footer ? para(`<span style="font-size:13px;color:${b.muted};">${escapeHtml(c.footer)}</span>`) : ''}`
  const html = emailShell({
    title: c.subject,
    preheader: c.paragraphs[0],
    bodyHtml,
    companyName: vars.name,
    footerNote: 'You receive this because you are the Company Admin of this account.',
  })
  return { subject: c.subject, text, html }
}

export const BILLING_TEMPLATE_KEYS = Object.keys(TEMPLATES)
