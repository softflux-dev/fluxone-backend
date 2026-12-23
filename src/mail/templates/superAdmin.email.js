import { MAIL_BRAND, emailButton, emailShell, escapeHtml } from './layout.js'

const b = MAIL_BRAND
const para = (s) => `<p style="margin:0 0 16px;color:#334155;">${s}</p>`
const heading = (s) => `<h1 style="margin:0 0 8px;font-size:22px;color:${b.deep};">${escapeHtml(s)}</h1>`

// Welcome (new company) and resend share one template — the link is the only secret.
export function buildSetPasswordEmail({ recipientName, companyName, link, expiresInHours, resend = false }) {
  const name = recipientName || 'there'
  const subject = resend ? `Your new FluxOne set-password link — ${companyName}` : `Welcome to FluxOne — set your password for ${companyName}`
  const text = [
    `Hi ${name},`,
    resend ? 'Here is a new link to set your password.' : `Your Company Admin account for ${companyName} is ready.`,
    `Set your password: ${link}`,
    `The link is valid for ${expiresInHours} hours and works once.`,
    'If you did not expect this email, you can ignore it.',
  ].join('\n\n')
  const bodyHtml = `${heading(resend ? 'Your new set-password link' : `Welcome, ${name}`)}
    ${para(resend ? 'Use the button below to set your password. Earlier links no longer work.' : `Your Company Admin account for <strong>${escapeHtml(companyName)}</strong> is ready. Set your own password to sign in.`)}
    ${emailButton(link, 'Set my password')}
    ${para(`<span style="font-size:13px;color:${b.muted};">This link is valid for ${expiresInHours} hours and can be used once.</span>`)}`
  const html = emailShell({ title: subject, preheader: 'Set your password to get started.', bodyHtml, companyName, footerNote: 'If you did not expect this email, you can ignore it. Never share this link.' })
  return { subject, text, html }
}

export function buildSuperAdminOtpEmail({ otp, expiresInMinutes }) {
  const subject = 'Your FluxOne Super Admin verification code'
  const text = `Your verification code is ${otp}. It is valid for ${expiresInMinutes} minutes. Do not share it.`
  const bodyHtml = `${heading('Verify your new email')}
    ${para('Enter this code in the Super Admin portal to confirm your new email address.')}
    <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:12px 0;color:${b.deep};">${escapeHtml(otp)}</p>
    ${para(`<span style="font-size:13px;color:${b.muted};">Valid for ${expiresInMinutes} minutes.</span>`)}`
  return { subject, text, html: emailShell({ title: subject, bodyHtml, footerNote: 'If you did not request this, ignore this email.' }) }
}

// Wording follows the Super Admin SRS (section 7.5). requestRef is set when the change came from a Change Request;
// without it (Super Admin edited the company directly) the text says "a platform administrator".
const sign = '— Flux One'
const mail = ({ subject, lines, html, companyName, footerNote }) => ({
  subject,
  text: [...lines, sign].join('\n\n'),
  html: emailShell({ title: subject, bodyHtml: html, companyName, footerNote }),
})

// audience: 'old' (security notice) | 'new' (confirmation)
export function buildAdminEmailChangedEmail({ recipientName, companyName, oldEmail, newEmail, audience, requestRef }) {
  const name = recipientName || 'there'
  const done = requestRef ? `your change request ${requestRef} has been completed.` : 'a platform administrator changed your login email.'
  if (audience === 'old') {
    const lines = [`Hello ${name},`, `${done[0].toUpperCase()}${done.slice(1)} The email address on your Flux One account has been changed to ${newEmail}. This email address can no longer be used to log in.`, 'If you did not make this request, please contact support immediately.']
    return mail({ subject: 'Your Account Email Has Been Changed', lines, companyName, footerNote: 'If you did not make this request, contact support immediately.',
      html: `${heading('Your account email has been changed')}${para(escapeHtml(lines[1]))}${para(escapeHtml(lines[2]))}` })
  }
  const lines = [`Hello ${name},`, requestRef ? `Your change request ${requestRef} has been approved and your account details have been updated.` : 'A platform administrator updated your account details.', 'Please use this email address to log in to Flux One from now on. You have been logged out of all devices for security.']
  return mail({ subject: 'Your Flux One Login Email Has Been Updated', lines, companyName,
    html: `${heading('Your login email has been updated')}${para(escapeHtml(lines[1]))}${para(escapeHtml(lines[2]))}` })
}

export function buildAdminDetailsUpdatedEmail({ recipientName, companyName, changed, requestRef }) {
  const name = recipientName || 'there'
  const lead = requestRef
    ? `Your change request ${requestRef} has been approved and your details have been updated as requested.`
    : 'A platform administrator updated your account details.'
  const lines = [`Hello ${name},`, lead, `Updated fields: ${changed.join(', ')}.`, 'If you did not make this request, please contact support immediately.']
  return mail({ subject: requestRef ? 'Your Change Request Has Been Approved' : 'Your Flux One Account Details Were Updated', lines, companyName,
    footerNote: 'If you did not make this request, contact support immediately.',
    html: `${heading(requestRef ? 'Your change request was approved' : 'Your account details were updated')}${para(escapeHtml(lead))}${para(`Updated fields: <strong>${escapeHtml(changed.join(', '))}</strong>.`)}${para('If you did not make this request, please contact support immediately.')}` })
}

export function buildChangeRejectedEmail({ recipientName, companyName, requestRef, reason }) {
  const name = recipientName || 'there'
  const lines = [`Hello ${name},`, `Your change request ${requestRef} was reviewed by the Flux One administrator and was not approved.`, `Reason: ${reason}`, 'Your details have not been changed. You can submit a new request from your Profile page.']
  return mail({ subject: 'Your Change Request Was Not Approved', lines, companyName,
    html: `${heading('Your change request was not approved')}${para(escapeHtml(lines[1]))}${para(`<strong>Reason:</strong> ${escapeHtml(reason)}`)}${para(escapeHtml(lines[3]))}` })
}

// Sent to the Company Admin when the Super Admin blocks or restores the company (SRS 5.5).
export function buildCompanyAccessEmail({ recipientName, companyName, blocked, resetLink, expiresInHours }) {
  const name = recipientName || 'there'
  if (!blocked && resetLink) {
    const subject = 'Your Flux One Account Has Been Restored'
    const message = 'Your Flux One account has been restored. Reset your password before signing in.'
    const expiry = `This link is valid for ${expiresInHours} hours and can be used once.`
    return mail({
      subject,
      companyName,
      lines: [`Hello ${name},`, message, `Reset your password: ${resetLink}`, expiry],
      html: `${heading('Your account has been restored')}${para(message)}${emailButton(resetLink, 'Reset Password')}${para(expiry)}`,
    })
  }
  const msg = blocked ? 'Your Flux One account has been suspended. Please contact support.' : 'Your Flux One account has been restored. You can now log in.'
  const subject = blocked ? 'Your Flux One Account Has Been Suspended' : 'Your Flux One Account Has Been Restored'
  return mail({ subject, lines: [`Hello ${name},`, `${msg} (Company: ${companyName})`], companyName,
    html: `${heading(blocked ? 'Your account has been suspended' : 'Your account has been restored')}${para(escapeHtml(msg))}${para(`<span style="font-size:13px;color:${b.muted};">Company: ${escapeHtml(companyName)}</span>`)}` })
}

// Sent to the Super Admin when a Company Admin submits a request.
export function buildNewChangeRequestEmail({ companyName, adminName, requestRef, fields, link }) {
  const subject = `New change request from ${companyName}`
  const lines = [`${adminName} (${companyName}) submitted change request ${requestRef}.`, `Fields requested: ${fields.join(', ')}.`, link ? `Review it: ${link}` : 'Review it in the Super Admin portal under Change Requests.']
  return mail({ subject, lines, footerNote: 'You receive this because you are a Flux One Super Admin.',
    html: `${heading('New change request')}${para(escapeHtml(lines[0]))}${para(`Fields requested: <strong>${escapeHtml(fields.join(', '))}</strong>.`)}${link ? emailButton(link, 'Review request') : para('Review it in the Super Admin portal under Change Requests.')}` })
}
