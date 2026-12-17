// PGlite serves one connection at a time, so pin the API's pool to one.
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const { default: pg } = await import(pathToFileURL(path.join(root, 'node_modules/pg/lib/index.js')).href)
const Orig = pg.Pool
pg.Pool = class extends Orig { constructor(o) { super({ ...o, max: 1 }) } }
