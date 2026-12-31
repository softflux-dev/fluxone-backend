import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import compression from 'compression'
import morgan from 'morgan'
import path from 'path'
import { fileURLToPath } from 'url'
import { pool } from './config/db.js'
// Redis before rate-limit middleware so REDIS_URL client exists at store create
import './config/redis.js'
import { authMiddleware } from './middlewares/auth.middleware.js'
import { resolveWebRecordRequest, webRecordResponses } from './middlewares/webRecordIds.middleware.js'
import { errorMiddleware, notFoundMiddleware } from './middlewares/error.middleware.js'
import {
  authLimiter,
  branchLimiter,
  globalLimiter,
  inventoryLimiter,
  syncLimiter,
  adminLimiter,
  notificationsLimiter,
} from './middlewares/rateLimit.middleware.js'
import authRoutes from './modules/auth/auth.routes.js'
import inventoryRoutes from './modules/inventory-manager/inventory.routes.js'
import branchRoutes from './modules/branch-manager/branch.routes.js'
import syncRoutes from './modules/sync/sync.routes.js'
import adminRoutes from './modules/b2b-admin/admin.routes.js'
import superAdminRoutes from './modules/super-admin/superAdmin.routes.js'
import notificationsRoutes from './modules/notifications/notifications.routes.js'

export const app = express()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const localUploadsDir = path.resolve(__dirname, '../uploads')

const origin = process.env.CLIENT_ORIGIN || 'http://localhost:5173'
const isProd = process.env.NODE_ENV === 'production'

const allowedOrigins = new Set(
  [origin, 'http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5174', 'http://127.0.0.1:5174', 'https://staging-fluxone.sprintexa.com']
    .filter(Boolean)
    .flatMap((value) => value.split(',').map((part) => part.trim())),
)

app.set('trust proxy', 1)
// Prevent browser/proxy 304 reuse of stale JSON after DELETE/PATCH (e.g. categories)
app.set('etag', false)
app.use(helmet())
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private')
    res.set('Pragma', 'no-cache')
  }
  next()
})
app.use(
  cors({
    origin(requestOrigin, callback) {
      if (!requestOrigin || allowedOrigins.has(requestOrigin)) {
        callback(null, true)
        return
      }
      callback(null, false)
    },
    credentials: true,
  }),
)
app.use(compression())
// 8 MB covers a 5 MB licence PDF sent as base64 (Flow 8 contract upload).
// Creating a company and the requirement routes can carry 10 MB files as base64, so they get a larger limit.
const jsonSmall = express.json({ limit: '8mb' })
const jsonLarge = express.json({ limit: '50mb' })
const LARGE_BODY_PATH = /^\/api\/super-admin\/(companies$|companies\/[^/]+\/requirements)/
app.use((req, res, next) => (LARGE_BODY_PATH.test(req.path) ? jsonLarge : jsonSmall)(req, res, next))
// Cap urlencoded bodies (was unlimited — DoS vector)
app.use(express.urlencoded({ extended: true, limit: '2mb' }))
app.use(morgan(isProd ? 'combined' : 'dev'))
app.use('/uploads', express.static(localUploadsDir))
app.use(globalLimiter)
app.use(webRecordResponses)

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1')
    return res.json({ success: true, data: { status: 'ok' }, error: null })
  } catch {
    return res.status(503).json({ success: false, data: null, error: 'Database unreachable' })
  }
})

app.use('/api/auth', authLimiter, authRoutes)
app.use('/api/inventory', inventoryLimiter, authMiddleware, resolveWebRecordRequest, inventoryRoutes)
app.use('/api/branch', branchLimiter, authMiddleware, resolveWebRecordRequest, branchRoutes)
app.use('/api/sync', syncLimiter, authMiddleware, syncRoutes)
app.use('/api/admin', adminLimiter, authMiddleware, resolveWebRecordRequest, adminRoutes)
app.use('/api/super-admin', adminLimiter, superAdminRoutes)
app.use('/api/notifications', notificationsLimiter, authMiddleware, resolveWebRecordRequest, notificationsRoutes)

app.use(notFoundMiddleware)
app.use(errorMiddleware)
