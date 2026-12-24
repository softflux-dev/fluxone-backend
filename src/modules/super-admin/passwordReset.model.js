import { query } from '../../config/db.js'

export async function saveOtp({ adminId, email, otpHash, ttlMinutes, resendSeconds }) {
  const { rowCount } = await query(
    `INSERT INTO super_admin_password_resets
       (super_admin_id, otp_email, otp_hash, otp_expires_at, otp_sent_at)
     SELECT id, lower(email), $3, clock_timestamp() + make_interval(mins => $4), clock_timestamp()
       FROM super_admins WHERE id = $1 AND lower(email) = lower($2) AND is_active FOR SHARE
     ON CONFLICT (super_admin_id) DO UPDATE SET
       otp_email = EXCLUDED.otp_email, otp_hash = EXCLUDED.otp_hash,
       otp_expires_at = EXCLUDED.otp_expires_at, otp_sent_at = EXCLUDED.otp_sent_at, failed_attempts = 0
     WHERE super_admin_password_resets.otp_sent_at <= clock_timestamp() - make_interval(secs => $5)`,
    [adminId, email, otpHash, ttlMinutes, resendSeconds],
  )
  return rowCount === 1
}

export async function findOtpForUpdate(run, email, maxAttempts) {
  const { rows } = await run(
    `SELECT r.super_admin_id AS "adminId", r.otp_hash AS "otpHash"
       FROM super_admin_password_resets r JOIN super_admins a ON a.id = r.super_admin_id
      WHERE lower(a.email) = lower($1) AND a.is_active AND r.otp_email = lower(a.email)
        AND r.otp_hash IS NOT NULL AND r.otp_expires_at > clock_timestamp() AND r.failed_attempts < $2
      FOR UPDATE OF r`,
    [email, maxAttempts],
  )
  return rows[0]
}

export const recordFailedAttempt = (run, adminId) =>
  run('UPDATE super_admin_password_resets SET failed_attempts = failed_attempts + 1 WHERE super_admin_id = $1', [adminId])

export async function exchangeOtp(run, adminId, tokenHash, ttlMinutes) {
  const { rowCount } = await run(
    `UPDATE super_admin_password_resets
        SET otp_hash = NULL, reset_token_hash = $2, reset_email = otp_email,
            reset_expires_at = clock_timestamp() + make_interval(mins => $3), used_at = NULL
      WHERE super_admin_id = $1 AND otp_expires_at > clock_timestamp()`,
    [adminId, tokenHash, ttlMinutes],
  )
  return rowCount === 1
}

export async function findTokenAdminForUpdate(run, tokenHash) {
  const { rows } = await run(
    `SELECT a.id, lower(a.email) AS email
       FROM super_admin_password_resets r JOIN super_admins a ON a.id = r.super_admin_id
      WHERE r.reset_token_hash = $1 AND r.used_at IS NULL AND r.reset_expires_at > clock_timestamp()
        AND a.is_active AND lower(a.email) = r.reset_email
      FOR UPDATE OF a`,
    [tokenHash],
  )
  return rows[0]
}

export async function consumeToken(run, adminId, tokenHash) {
  const { rowCount } = await run(
    `UPDATE super_admin_password_resets SET used_at = clock_timestamp(), reset_token_hash = NULL, otp_hash = NULL
      WHERE super_admin_id = $1 AND reset_token_hash = $2 AND used_at IS NULL AND reset_expires_at > clock_timestamp()`,
    [adminId, tokenHash],
  )
  return rowCount === 1
}
