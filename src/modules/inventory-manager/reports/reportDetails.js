const priorities = ['Out of stock','Low stock','Near threshold']
const sum = (rows,key) => rows.reduce((n,r)=>n+(r[key]||0),0)
const unique = (rows,key) => new Set(rows.map(r=>r[key])).size
const round = n => Math.round(n*100)/100

function nearThresholdUnits() {
  const units = Number(process.env.INVENTORY_NEAR_THRESHOLD_UNITS)
  return Number.isSafeInteger(units) && units > 0 ? units : 5
}

export function reorderDetails(items,history,q,nearUnits=nearThresholdUnits()) {
  const ratio = item => item.threshold > 0 ? item.stock / item.threshold : 0
  const orders = new Map(history.map(r=>[r.id,r]))
  const rows = items.filter(r=>r.active && (r.stock<=0 || (r.threshold>0 && r.stock<=r.threshold+nearUnits))).map(item=>{
    const priority = item.stock<=0 ? 1 : item.stock<=item.threshold ? 2 : 3
    const order = orders.get(item.id)
    return {...item,priority,status:priorities[priority-1],lastDate:order?.lastDate ?? null,
      lastUnits:order?.lastUnits ?? null,requested:order?.requested || 0}
  }).sort((a,b)=>a.priority-b.priority || ratio(a)-ratio(b) || (b.sold || 0)-(a.sold || 0) || a.name.localeCompare(b.name))
  const needs = priorities.map((label,i)=>{
    const group = rows.filter(r=>r.priority===i+1)
    return {label,total:group.length,open:group.filter(r=>orders.get(r.id)?.hasOpen ?? (r.requested>0)).length}
  })
  return {
    nearUnits, needs, rows:rows.filter(r=>!q.priority || r.priority===q.priority),
    cards:[['Items to reorder',rows.length,'Out of stock + low + near threshold'],
      ...needs.map((g,i)=>[g.label,g.total,['Nothing left to sell','At or below threshold','Up to '+nearUnits+' units above threshold'][i]])],
  }
}

function calendar(from,to) {
  const start = Date.parse(from)
  const end = Date.parse(to)
  const six = new Date(start)
  const day = six.getUTCDate()
  six.setUTCMonth(six.getUTCMonth()+7,0)
  six.setUTCDate(Math.min(day,six.getUTCDate()))
  const interval = end>=+six?'month':end-start>=31*86400000?'week':'day'
  const points = []
  for (let ms=start;ms<=end;) {
    const date = new Date(ms)
    const next = interval==='month' ? Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,1)
      : ms+(interval==='week'?7:1)*86400000
    points.push({date:date.toISOString().slice(0,10),end:new Date(Math.min(end,next-86400000)).toISOString().slice(0,10)})
    ms=next
  }
  return {interval,points}
}

function aggregate(records,byCategory=false) {
  const groups = new Map()
  for (const row of records) {
    const key = byCategory ? row.categoryId : row.id
    const group = groups.get(key) || {
      ...(byCategory ? {category:row.category || 'Uncategorised'} : row),
      date:row.date, units:0, damaged:0, expired:0, value:0,
    }
    group.units+=row.units
    group[row.movement]+=row.units
    group.value+=row.value
    if (row.date>group.date) group.date=row.date
    groups.set(key,group)
  }
  return [...groups.values()].map(r=>({...r,value:round(r.value)})).sort((a,b)=>b.value-a.value)
}

export function lossDetails(items,records,q,currency) {
  const {interval,points} = calendar(q.from,q.to)
  const daily = new Map()
  const affected = new Set()
  const losses = records.map(r=>{
    const point = daily.get(r.date) || {damaged:0,expired:0}
    point[r.movement]+=r.units
    daily.set(r.date,point)
    affected.add(r.id)
    return {...r,value:r.units*(r.unitCost ?? r.price ?? 0)}
  })
  let index=0
  for (const [date,units] of [...daily].sort(([a],[b])=>a.localeCompare(b))) {
    while (index<points.length-1 && date>points[index].end) index++
    const p=points[index]
    for (const key of ['damaged','expired']) p[key]=(p[key]||0)+units[key]
  }
  const types = ['single','variant','bundle'].map(kind=>{
    const group = aggregate(losses.filter(r=>r.kind===kind))
    const top = key=>group.filter(r=>r[key]>0).sort((a,b)=>b[key]-a[key])[0] || null
    return {kind,affected:group.length,total:items.filter(r=>r.kind===kind && (r.active || affected.has(r.id))).length,
      damaged:sum(group,'damaged'),expired:sum(group,'expired'),topDamaged:top('damaged'),topExpired:top('expired')}
  })
  const filtered = losses.filter(r=>(!q.kind || q.kind===r.kind) && (!q.lossType || q.lossType===r.movement)
    && (!q.focus || (r.date>=q.focus && r.date<=(q.until || q.focus))))
  const views = {items:aggregate(filtered),categories:aggregate(filtered,true),records:filtered}
  const range=q.rangeLabel || q.from+' – '+q.to
  return {
    interval,points:points.map(p=>({damaged:0,expired:0,...p})),types,
    counts:Object.fromEntries(Object.entries(views).map(([key,v])=>[key,v.length])),
    view:q.view || 'items',rows:views[q.view || 'items'],
    cards:[['Damaged',sum(points,'damaged'),range],['Expired',sum(points,'expired'),range],
      ['Value lost',currency+' '+round(sum(losses,'value')).toLocaleString('en-US'),'At purchase cost'],
      ['Items affected',affected.size,losses.length+' records']],
  }
}

const delivery = (units,received)=>received>=units?'fully':received>0?'partly':'nothing'
const rate = (units,received)=>units ? round(100*received/units) : 0
const states = ['pending','approved','partially_received','received','rejected']
const labels = ['Pending','Approved','Partly received','Delivered','Rejected']
const notes = ['Waiting for Branch Manager','Nothing received yet','Some stock still to come','Request completed','By the Branch Manager']

function ratingLimits() {
  const good=Number(process.env.INVENTORY_RATING_GOOD || 75)
  const average=Number(process.env.INVENTORY_RATING_AVERAGE || 50)
  return average>=0 && good>average && good<=100 ? {good,average} : {good:75,average:50}
}

export function demandDetails(records,needs,q) {
  const limits=ratingLimits()
  const rows = records.filter(r=>states.includes(r.status))
  const cards = [['Total requests',unique(rows,'request'),q.rangeLabel || q.from+' – '+q.to],
    ...states.map((s,i)=>[labels[i],unique(rows.filter(r=>r.status===s),'request'),notes[i],s])]
  const {interval,points} = calendar(q.from,q.to)
  const suppliers = new Map()
  for (const r of rows) {
    if (!['approved','partially_received','received'].includes(r.status)) continue
    const group = suppliers.get(r.supplierId) || {supplier:r.supplier, supplierId:r.supplierId,
      code:r.supplierCode, imageUrl:r.supplierImage, orders:new Map(),events:[],wait:null}
    const order = group.orders.get(r.request) || {units:0,received:0,wait:r.wait}
    order.units+=r.units
    order.received+=r.received
    group.orders.set(r.request,order)
    suppliers.set(r.supplierId,group)
    if (!r.approved) {
      group.missingDates=true
      continue
    }
    group.events.push({date:r.approved,units:r.units,received:0})
    const receipts = r.receipts || []
    for (const event of receipts) group.events.push({date:event.date,units:0,received:event.units})
    const legacy = r.received-sum(receipts,'units')
    if (legacy>0 && r.receivedAt) group.events.push({date:r.receivedAt,units:0,received:legacy})
    else if (legacy>0) group.missingDates=true
  }
  const ratings = [...suppliers.values()].map(({orders,events,...supplier})=>{
    const list=[...orders.values()]
    const units=sum(list,'units'),received=sum(list,'received')
    const rating=rate(units,received)
    const counts={fully:0,partly:0,nothing:0}
    for (const order of list) {
      const state=delivery(order.units,order.received)
      counts[state]++
      if (state==='nothing' && order.wait!=null) supplier.wait=Math.max(supplier.wait ?? 0,order.wait)
    }
    events.sort((a,b)=>a.date.localeCompare(b.date))
    let i=0,ordered=0,delivered=0
    const series=points.map(p=>{
      while (i<events.length && events[i].date<=p.end) {
        ordered+=events[i].units
        delivered+=events[i++].received
      }
      return ordered && !supplier.missingDates ? rate(ordered,delivered) : null
    })
    return {...supplier,...counts,units,received,rating,series,requests:list.length,
      grade:rating>=limits.good?'Good':rating>=limits.average?'Average':'Poor'}
  }).sort((a,b)=>b.rating-a.rating || a.supplier.localeCompare(b.supplier))
  const counts={all:ratings.length}
  for (const key of ['fully','partly','nothing']) counts[key]=ratings.filter(r=>r[key]>0).length
  const filtered=ratings.filter(r=>!q.delivery || r[q.delivery]>0)
  if (q.delivery==='partly' || q.delivery==='nothing') {
    filtered.sort((a,b)=>b[q.delivery]/b.requests-a[q.delivery]/a.requests || b.rating-a.rating)
  }
  const visible = new Set(filtered.map(r=>r.supplierId))
  const orders=new Map()
  for (const [id,s] of suppliers) {
    if (!visible.has(id)) continue
    for (const [key,o] of s.orders) {
      const combined=orders.get(key)||{units:0,received:0}
      combined.units+=o.units
      combined.received+=o.received
      orders.set(key,combined)
    }
  }
  const donut={fully:0,partly:0,nothing:0}
  for (const o of orders.values()) donut[delivery(o.units,o.received)]++
  return {cards,counts,needs,interval,points,donut,limits,rows:filtered}
}
