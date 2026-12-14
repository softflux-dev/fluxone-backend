import rateLimit from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'
import { getRedisClient } from '../../config/redis.js'

const emailKey = (req) => req.validated.body.email.toLowerCase()

function limit(prefix, max, keyGenerator) {
  const redis = getRedisClient()
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(keyGenerator && { keyGenerator }),
    store: redis ? new RedisStore({
      prefix: `rl:sa-recovery:${prefix}:`,
      sendCommand: (...args) => redis.call(...args),
    }) : undefined,
    message: { success: false, data: null, error: 'Too many password reset requests. Please try again later.' },
  })
}

export const recoveryLimits = {
  sendIp: limit('send-ip', 30),
  sendEmail: limit('send-email', 5, emailKey),
  verifyIp: limit('verify-ip', 30),
  verifyEmail: limit('verify-email', 10, emailKey),
  resetIp: limit('reset-ip', 20),
}
