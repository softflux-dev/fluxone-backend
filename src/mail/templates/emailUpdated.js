import { MAIL_BRAND, emailButton, emailShell, escapeHtml } from './layout.js'

// Email-address-change notices. Never carries passwords or tokens.
// Template A → account holder's NEW address. Template B → tenant Admin(s).

function detailsTable({ rows }) {
  const b = MAIL_BRAND
  const cell = ([k, v]) => `<tr><td style="padding:8px 18px;">
      <div style="font-size:11px;font-weight:600;letter-spacing:1px;text-transform:uppercase;color:${b.muted};">${escapeHtml(k)}</div>
      <div style="margin-top:2px;font-size:15px;font-weight:600;color:${b.deep};word-break:break-all;">${escapeHtml(v)}</div>
    </td></tr>`
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${b.soft};border-left:4px solid ${b.purple};border-radius:10px;margin:0 0 22px;">${rows.map(cell).join('')}</table>`
}

const warnBox = (html) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:22px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;"><tr><td style="padding:12px 16px;font-size:13px;line-height:1.5;color:#92400e;">${html}</td></tr></table>`

export function buildEmailUpdatedEmail({
  recipientName,
  roleLabel = 'Branch Manager',
  branchName,
  oldEmail,
  newEmail,
  companyName,
  loginUrl,
  audience = 'new', // 'old' = notice to the previous address (no login link)
}) {
  const isOld = audience === 'old'
  const name = recipientName || 'there'
  const branch = branchName || '—'
  const subject = isOld
    ? `Your ${roleLabel} email address was changed — ${companyName || 'FluxOne'}`
    : `Your ${roleLabel} email address was updated — ${companyName || 'FluxOne'}`
  const lead = isOld
    ? `The email address on your ${roleLabel} account was changed. This address will no longer be used to sign in.`
    : `The email address on your ${roleLabel} account was successfully updated.`
  const notice =
    'If you did not authorize this change, contact your company admin immediately so your account can be secured.'

  const text = [
    `Hi ${name},`,
    '',
    lead,
    '',
    `Role: ${roleLabel}`,
    `Branch: ${branch}`,
    `Previous email: ${oldEmail}`,
    `New email: ${newEmail}`,
    !isOld && loginUrl ? `Sign in: ${loginUrl}` : null,
    '',
    `Security notice: ${notice}`,
    '',
    `— ${companyName || 'FluxOne Management System'}`,
  ].filter((l) => l !== null).join('\n')

  const bodyHtml = `
    <h1 style="margin:0 0 6px;font-size:22px;color:${MAIL_BRAND.deep};">${isOld ? 'Your email address was changed' : 'Your email address was updated'}</h1>
    <p style="margin:0 0 20px;color:#334155;">Hi ${escapeHtml(name)}, ${escapeHtml(lead)}${isOld ? '' : ' Use the new address to sign in.'}</p>
    ${detailsTable({ rows: [['Role', roleLabel], ['Branch', branch], ['Previous email', oldEmail], ['New email', newEmail]] })}
    ${!isOld && loginUrl ? emailButton(loginUrl, 'Sign in to FluxOne') : ''}
    ${warnBox(`<strong>Didn't make this change?</strong> ${escapeHtml(notice)}`)}`

  const html = emailShell({
    title: subject,
    preheader: isOld ? `Your ${roleLabel} email address was changed.` : `Your ${roleLabel} email address was updated.`,
    bodyHtml,
    footerNote: 'This is an automated security notice. Your password was not changed.',
    companyName,
  })
  return { subject, text, html }
}

export function buildAdminEmailUpdatedNotification({
  managerName,
  roleLabel = 'Branch Manager',
  branchName,
  oldEmail,
  newEmail,
  companyName,
}) {
  const name = managerName || roleLabel
  const branch = branchName || '—'
  const subject = `${roleLabel} email address changed — ${companyName || 'FluxOne'}`
  const notice =
    'For your awareness: if this change was not expected, review the account in Branch / Staff management and reset access if needed.'

  const text = [
    'Hello,',
    '',
    `The email address of ${name} (${roleLabel}, ${branch}) was successfully changed.`,
    '',
    `Name: ${name}`,
    `Role: ${roleLabel}`,
    `Branch: ${branch}`,
    `Previous email: ${oldEmail}`,
    `New email: ${newEmail}`,
    '',
    notice,
    '',
    `— ${companyName || 'FluxOne Management System'}`,
  ].join('\n')

  const bodyHtml = `
    <h1 style="margin:0 0 6px;font-size:22px;color:${MAIL_BRAND.deep};">${escapeHtml(roleLabel)} email changed</h1>
    <p style="margin:0 0 20px;color:#334155;">The email address of <strong>${escapeHtml(name)}</strong> was successfully changed.</p>
    ${detailsTable({ rows: [['Name', name], ['Role', roleLabel], ['Branch', branch], ['Previous email', oldEmail], ['New email', newEmail]] })}
    ${warnBox(escapeHtml(notice))}`

  const html = emailShell({
    title: subject,
    preheader: `${name} (${roleLabel}) changed their email address.`,
    bodyHtml,
    footerNote: 'This is an automated administrative notice.',
    companyName,
  })
  return { subject, text, html }
}
