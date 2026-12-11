import { findAdminSession } from './superAdmin.model.js'
import { hashToken } from '../../utils/sessionToken.util.js'
import { error } from '../../utils/response.util.js'

// Separate from the tenant authMiddleware: Super Admins have no tenant and their own session table.
export async function superAdminAuth(req, res, next) {
  try {
    const header = req.headers.authorization || ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null
    if (!token) return error(res, 'Authentication required', 401)

    const tokenHash = hashToken(token)
    const s = await findAdminSession(tokenHash)
    const now = Date.now()
    if (!s || s.revokedAt || !s.isActive || new Date(s.expiresAt) <= now || new Date(s.absoluteExpiresAt) <= now) {
      return error(res, 'Invalid or expired token', 401)
    }
    req.superAdmin = { id: s.adminId }
    req.superAdminTokenHash = tokenHash
    next()
  } catch (err) {
    next(err)
  }
}
