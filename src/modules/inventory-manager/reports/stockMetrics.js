const inbound = ['Demand request orders','Manual stock in','Sale return']
const outbound = ['Sale','Damaged','Expired','Other (count shortage)']
const bins = labels => labels.map(label => ({ label,entries:0,units:0 }))
const sum = (list,field) => list.reduce((n,r) => n + r[field],0)
const round = n => Math.round(n * 1000) / 1000
const percent = (n,total) => total ? Math.round(n / total * 1000) / 10 : 0

function reasonIndex(e) {
  switch (e.movement) {
    case 'in': return e.ordered ? 0 : e.refund ? 2 : 1
    case 'out': return e.manual || /^Assembled into bundle:|^Bundle disassembled:/i.test(e.reason || '') ? 6 : 3
    case 'damaged': return 4
    case 'expired': return 5
    default: return e.units > 0 ? 1 : 6
  }
}

export function summarizeStock(items,events,from,to) {
  const byId = new Map(items.map(item => [item.id,item]))
  const reasons = bins([...inbound,...outbound])
  const days = new Map()
  const adjustments = { count:0, added:0, removed:0 }
  for (const event of events) {
    const item = byId.get(event.id)
    if (!item) continue
    const index = reasonIndex(event)
    const units = Math.abs(event.units)
    reasons[index].entries++
    reasons[index].units += units
    if (['adjustment','other'].includes(event.movement) ||
        (event.manual && ['in','out'].includes(event.movement))) {
      adjustments.count++
      adjustments[index < 3 ? 'added' : 'removed'] += units
    }
    const key = event.date + ':' + item.categoryId
    const point = days.get(key) || { date:event.date, categoryId:item.categoryId,
      category:item.category || 'Uncategorised', incoming:0, outgoing:0 }
    point[index < 3 ? 'incoming' : 'outgoing'] += units
    days.set(key,point)
  }
  const incoming = reasons.slice(0,3)
  const outgoing = reasons.slice(3)
  for (const group of [incoming,outgoing]) {
    const total = sum(group,'units')
    for (const bin of group) {
      bin.share = percent(bin.units,total)
      bin.units = round(bin.units)
    }
  }
  const active = items.filter(i => i.active)
  const skus = active.filter(i => i.kind !== 'bundle')
  const out = skus.filter(i => i.stock <= 0).length
  const variants = skus.filter(i => i.kind === 'variant').length
  const cards = [
    ['Total SKUs',skus.length,(skus.length-variants) + ' products · ' + variants + ' variants'],
    ['Out of stock',out,percent(out,skus.length) + '% of SKUs'],
    ['Low stock',skus.filter(i => i.stock > 0 && i.stock <= i.threshold).length,'At or below threshold'],
    ['Stock in',round(sum(incoming,'units')),'Units in range'],
    ['Stock out',round(sum(outgoing,'units')),'Units in range'],
    ['Adjustments',adjustments.count,'+' + round(adjustments.added) + ' / −' + round(adjustments.removed) + ' units'],
  ]
  const kinds = ['variant','single','bundle'].map(kind => {
    const current = active.filter(i => i.kind === kind)
    const ranked = items.filter(i => i.kind === kind && (i.active || i.sold > 0))
      .sort((a,b) => b.sold - a.sold || a.name.localeCompare(b.name))
    const units = round(ranked.reduce((n,i) => n + i.sold * (kind === 'bundle' ? i.componentUnits : 1),0))
    const counts = ['In stock','Low','Out of stock'].map(status => current.filter(i => i.status === status).length)
    return { kind, units, counts, total:current.length, sold:round(sum(ranked,'sold')),
      top:ranked.filter(i => i.sold > 0).slice(0,4),
      lowest:ranked.filter(i => i.active).reverse().slice(0,4) }
  })
  for (const row of kinds) row.share = percent(row.units,sum(kinds,'units'))
  const sixMonths = new Date(from)
  const day = sixMonths.getUTCDate()
  sixMonths.setUTCMonth(sixMonths.getUTCMonth()+7,0)
  sixMonths.setUTCDate(Math.min(day,sixMonths.getUTCDate()))
  const interval = Date.parse(to) >= +sixMonths ? 'month' :
    Date.parse(to) - Date.parse(from) >= 31*86400000 ? 'week' : 'day'
  return { cards,kinds,incoming,outgoing,interval,days:[...days.values()] }
}
