import { MAIL_BRAND, emailShell, escapeHtml } from './layout.js'

export function buildAccountCreationOtpEmail({ otp, expiresInMinutes = 10 }) {
  const subject = 'Verify your email for FluxOne'
  const instructions = 'Enter this code in the FluxOne account creation form to verify the email address.'
  const validity = `Valid for ${expiresInMinutes} minutes.`
  const footerNote = 'If you did not expect this email, you can ignore it.'
  const text = ['Verify your email', instructions, otp, validity, footerNote].join('\n\n')
  const bodyHtml = `
    <h1 style="margin:0 0 8px;font-size:22px;color:${MAIL_BRAND.deep};">Verify your email</h1>
    <p style="margin:0 0 16px;color:#334155;">${instructions}</p>
    <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:12px 0;color:${MAIL_BRAND.deep};">${escapeHtml(otp)}</p>
    <p style="margin:0 0 16px;font-size:13px;color:${MAIL_BRAND.muted};">${escapeHtml(validity)}</p>`
  return { subject, text, html: emailShell({ title: subject, bodyHtml, footerNote }) }
}
