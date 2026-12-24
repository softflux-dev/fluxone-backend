// Live push to open Super Admin portals (SSE).
// shortcut: in-memory, so it only reaches clients on this process; use Redis pub/sub if the API ever runs as more than one instance.
const clients = new Set()

export function addClient(res) {
  clients.add(res)
  res.on('close', () => clients.delete(res))
}

export function broadcast(event, data = {}) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const res of clients) res.write(frame)
}
