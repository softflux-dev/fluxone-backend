import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

const db = await PGlite.create() // in memory: gone when this process exits
await new PGLiteSocketServer({ db, port: Number(process.env.PG_PORT || 54329), host: '127.0.0.1' }).start()
console.log('pglite ready')
