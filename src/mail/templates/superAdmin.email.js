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

// audience: 'old' (security notice) | 'new' (confirmation)
export function buildAdminEmailChangedEmail({ recipientName, companyName, oldEmail, newEmail, audience }) {
  const name = recipientName || 'there'
  const subject = audience === 'old' ? `Your FluxOne login email was changed — ${companyName}` : `Your FluxOne login email is now ${newEmail}`
  const lead = audience === 'old'
    ? `The login email for your Company Admin account at ${companyName} was changed from ${oldEmail} to ${newEmail} by a platform administrator.`
    : `A platform administrator changed the login email for your Company Admin account at ${companyName} to this address (it was ${oldEmail}).`
  const text = [`Hi ${name},`, lead, 'You were signed out of every device. Sign in again with the new email.', 'If this looks wrong, contact support.'].join('\n\n')
  const bodyHtml = `${heading('Your login email changed')}${para(escapeHtml(lead))}${para('You were signed out of every device. Sign in again with the new email.')}`
  return { subject, text, html: emailShell({ title: subject, bodyHtml, companyName, footerNote: 'If this looks wrong, contact support.' }) }
}

export function buildAdminDetailsUpdatedEmail({ recipientName, companyName, changed }) {
  const name = recipientName || 'there'
  const subject = `Your FluxOne account details were updated — ${companyName}`
  const text = [`Hi ${name},`, `A platform administrator updated your account details: ${changed.join(', ')}.`, 'If this looks wrong, contact support.'].join('\n\n')
  const bodyHtml = `${heading('Your account details were updated')}${para(`A platform administrator updated: <strong>${escapeHtml(changed.join(', '))}</strong>.`)}`
  return { subject, text, html: emailShell({ title: subject, bodyHtml, companyName, footerNote: 'If this looks wrong, contact support.' }) }
}
