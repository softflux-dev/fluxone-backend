import { MemoryStore } from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'
import { getRedisClient, isRedisReady } from './redis.js'

// Rate-limit store: Redis while it is connected, in-memory while it is not.
// RedisStore.init() sends Lua script loads to Redis. Those must only run once Redis is ready and their errors
// must be caught, otherwise a Redis outage becomes an unhandled rejection and the server exits.
// Returns undefined when REDIS_URL is not set, so express-rate-limit uses its own memory store.
export function createRateLimitStore(prefix) {
  const client = getRedisClient()
  if (!client) return undefined

  const redisStore = new RedisStore({
    prefix,
    sendCommand: (...args) => client.call(...args),
  })
  const memory = new MemoryStore()
  let options = null
  let loaded = false
  let loading = false

  // Loads the Redis scripts once Redis is ready. Until then, and if loading fails, requests use memory.
  const ensureRedisLoaded = () => {
    if (loaded || loading || !options || !isRedisReady()) return
    loading = true
    redisStore.init(options)
      .then(() => { loaded = true })
      .catch((err) => console.warn('[rate-limit] Redis store not ready, using memory:', err.message))
      .finally(() => { loading = false })
  }

  const pick = () => {
    if (!isRedisReady()) return memory
    if (!loaded) {
      ensureRedisLoaded()
      return memory
    }
    return redisStore
  }

  return {
    localKeys: false,
    init(opts) {
      options = opts
      memory.init(opts)
      ensureRedisLoaded()
    },
    increment: (key) => pick().increment(key),
    decrement: (key) => pick().decrement(key),
    resetKey: (key) => pick().resetKey(key),
  }
}
