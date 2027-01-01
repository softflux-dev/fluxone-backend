import { normalizeImageUrl } from '../../../utils/uploadUrl.util.js'
import { reorderDetails, lossDetails, demandDetails } from './reportDetails.js'
import { z } from 'zod'
import { tenantQuery } from '../../../config/db.js'
import { success, failFromError } from '../../../utils/response.util.js'
import { resolveInventoryScope } from '../shared.access.js'
import { reportableLine, reportStatuses } from '../../../utils/salesReporting.sql.js'
import { summarizeStock } from './stockMetrics.js'
import { bundleCapacity } from '../bundleCapacity.sql.js'

const uuid = z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i)
const optionalId = z.preprocess(v => v || undefined, uuid.optional())
export const analyticsSchema = z.object({
  params: z.object({ tab:z.enum(['stock','reorder','losses','requests']) }),
  query: z.object({
    from:z.string().date().or(z.literal('')).optional(), to:z.string().date().or(z.literal('')).optional(),
    category_id:optionalId, subcategory_id:optionalId,
    variant:z.enum(['all','products','variants']).default('all'),
    bundle:z.enum(['include','only','exclude']).default('include'),
    q:z.string().trim().max(200).default(''),
    page:z.coerce.number().int().min(1).default(1),
    limit:z.coerce.number().pipe(z.union([z.literal(5), z.literal(8), z.literal(10), z.literal(25), z.literal(50)])).default(8),
    priority:z.coerce.number().int().min(1).max(3).optional(),
    kind:z.enum(['single','variant','bundle']).optional(),
    view:z.enum(['items','categories','records']).optional(),
    lossType:z.enum(['damaged','expired']).optional(),
    focus:z.string().date().optional(), until:z.string().date().optional(),
    delivery:z.enum(['fully','partly','nothing']).optional(),
    sort:z.enum(['priority','lastDate','requested','damaged','expired','value','supplier','rating','wait','fully','partly','nothing','name','category','stock','threshold','date','units','status','request','received','sold','reason']).optional(),
    direction:z.enum(['asc','desc']).default('asc'),
    download:z.enum(['csv','pdf']).optional(),
  }).strict().refine(q => !q.from || !q.to || q.from <= q.to, 'Invalid date range'),
})

const catalog = `
  SELECT p.id, coalesce(p.display_id,p.item_code) AS code, p.item_code AS "itemCode", p.barcode,p.scale,p.purchase_price::float8 AS price,
    concat_ws(' · ',p.name,nullif(p.variant_label,'')) AS name, p.image_url AS image,
    p.category_id AS "categoryId", c.name AS category, sc.name AS subcategory,
    CASE WHEN p.type='bundle' THEN 'bundle' WHEN p.parent_id IS NOT NULL THEN 'variant' ELSE 'single' END AS kind,
    CASE WHEN p.type='bundle' THEN coalesce(parts.capacity,0) ELSE p.quantity END::float8 AS stock,
    CASE WHEN p.type='bundle' THEN 10 ELSE coalesce(p.reorder_point,0) END::float8 AS threshold,
    coalesce(parts.units,0)::float8 AS "componentUnits", p.status='active' AS active
  FROM products p
  LEFT JOIN categories c ON c.tenant_id=p.tenant_id AND c.id=p.category_id AND c.branch_id=$2
  LEFT JOIN categories sc ON sc.tenant_id=p.tenant_id AND sc.id=p.subcategory_id AND sc.branch_id=$2
  ${bundleCapacity}
  WHERE p.tenant_id=$1 AND p.branch_id=$2 AND (p.type<>'variant' OR p.parent_id IS NOT NULL)
    AND ($3::uuid IS NULL OR p.category_id=$3) AND ($4::uuid IS NULL OR p.subcategory_id=$4)
    AND ($5='all' OR ($5='products' AND p.parent_id IS NULL) OR ($5='variants' AND p.parent_id IS NOT NULL))
    AND ($6='include' OR ($6='only' AND p.type='bundle') OR ($6='exclude' AND p.type<>'bundle'))
    AND ($7='' OR strpos(lower(concat_ws(' ',p.name,p.variant_label,p.barcode,p.item_code,p.display_id)),lower($7))>0)
  ORDER BY p.name,p.id`

const sales = `SELECT si.product_id AS id,sum(si.quantity)::float8 AS sold
  FROM sale_items si JOIN sales s ON s.id=si.sale_id AND s.tenant_id=si.tenant_id
  WHERE s.tenant_id=$1 AND s.branch_id=$2 AND s.sold_at::date BETWEEN $3::date AND $4::date
    AND s.status IN ${reportStatuses} AND ${reportableLine} AND NOT coalesce(si.is_returned,false)
  GROUP BY si.product_id`

const ledger = `SELECT l.product_id AS id,to_char(l.created_at,'YYYY-MM-DD') AS date,
    l.movement_type AS movement, l.control_source='adjustment' AS manual,
    l.pos_event_id IS NOT NULL OR l.reason ILIKE 'POS refund%' AS refund,
    l.purchase_order_id IS NOT NULL AS ordered, l.quantity::float8 AS units, l.reason, l.unit_cost::float8 AS "unitCost"
  FROM inventory_ledger l JOIN products p ON p.id=l.product_id AND p.tenant_id=l.tenant_id
  WHERE l.tenant_id=$1 AND p.branch_id=$2 AND l.created_at::date BETWEEN $3::date AND $4::date
    AND l.movement_type IN ('in','out','adjustment','other','expired','damaged')
    AND (l.movement_type<>'in' OR l.to_branch_id IS NULL OR l.to_branch_id=$2)
    AND (l.movement_type='in' OR l.from_branch_id IS NULL OR l.from_branch_id=$2)
    AND (NOT $5::boolean OR l.movement_type IN ('expired','damaged'))
  ORDER BY l.created_at DESC,l.id`

// Reorder balances include outstanding orders from before the selected reporting period.
const history = `WITH orders AS (
    SELECT i.product_id AS id,o.id AS order_id,o.created_at,sum(i.quantity) AS units,
      bool_or(o.status IN ('pending','approved','partially_received')) AS is_open,
      sum(CASE WHEN o.status IN ('pending','approved','partially_received')
        THEN greatest(i.quantity-coalesce(i.received_quantity,0),0) ELSE 0 END) AS outstanding
    FROM purchase_order_items i JOIN purchase_orders o ON o.id=i.purchase_order_id AND o.tenant_id=i.tenant_id
    WHERE o.tenant_id=$1 AND o.branch_id=$2
    GROUP BY i.product_id,o.id,o.created_at
  )
  SELECT DISTINCT ON (id) id,to_char(created_at,'YYYY-MM-DD') AS "lastDate",units::float8 AS "lastUnits",
    bool_or(is_open) OVER (PARTITION BY id) AS "hasOpen",
    (sum(outstanding) OVER (PARTITION BY id))::float8 AS requested
  FROM orders ORDER BY id,created_at DESC,order_id`

const requests = `SELECT i.product_id AS id, o.id AS request,coalesce(o.display_id,o.order_number) AS "requestCode",
    i.supplier_id AS "supplierId",s.company_name AS supplier,s.display_id AS "supplierCode",s.image_url AS "supplierImage",
    to_char(o.approved_at,'YYYY-MM-DD') AS approved,to_char(o.received_at,'YYYY-MM-DD') AS "receivedAt",
    CASE WHEN o.approved_at IS NOT NULL THEN greatest(0,current_date-o.approved_at::date) END AS wait,
    (SELECT json_agg(json_build_object('date',to_char(pr.created_at,'YYYY-MM-DD'),'units',ri.quantity))
     FROM purchase_order_receival_items ri JOIN purchase_order_receivals pr
       ON pr.tenant_id=ri.tenant_id AND pr.id=ri.receival_id
     WHERE ri.tenant_id=i.tenant_id AND ri.purchase_order_item_id=i.id AND pr.purchase_order_id=o.id) AS receipts,
    o.order_number AS "orderNumber",to_char(o.created_at,'YYYY-MM-DD') AS date,o.status,
    i.quantity::float8 AS units,coalesce(i.received_quantity,0)::float8 AS received
  FROM purchase_order_items i JOIN purchase_orders o ON o.id=i.purchase_order_id AND o.tenant_id=i.tenant_id
  JOIN suppliers s ON s.id=i.supplier_id AND s.tenant_id=o.tenant_id
  WHERE o.tenant_id=$1 AND o.branch_id=$2 AND o.created_at::date BETWEEN $3::date AND $4::date
  ORDER BY o.created_at DESC,i.id`

function stockState(item) {
  if (item.stock <= 0) return 'Out of stock'
  if (item.stock <= item.threshold) return 'Low'
  return 'In stock'
}

export async function loadAnalytics({ tenantId, branchId, userId }, tab, q) {
  if (!branchId || !tenantId) throw Object.assign(new Error('Branch assignment required'), { status:403 })
  const read = async (sql, ...args) => (await tenantQuery(tenantId, sql, [branchId,...args])).rows
  const period = [q.from || '-infinity',q.to || 'infinity']
  const [header] = await read(`SELECT b.name AS branch,u.full_name AS author,t.default_currency AS currency
    FROM branches b JOIN tenants t ON t.id=b.tenant_id JOIN users u ON u.id=$3 AND u.tenant_id=b.tenant_id
    WHERE b.tenant_id=$1 AND b.id=$2`, userId)
  if (!header) throw Object.assign(new Error('Branch unavailable'), { status:403 })
  const categories = await read(`SELECT id,name,parent_id AS "parentId" FROM categories
    WHERE tenant_id=$1 AND branch_id=$2 ORDER BY name,id`)
  const items = await read(catalog,q.category_id || null,q.subcategory_id || null,q.variant,q.bundle,
    tab === 'requests' ? '' : q.q)
  const byId = new Map(items.map(item => [item.id,item]))
  const active = items.filter(item => item.active)
  const result = { ...header, categories, tab }
  // Only charts need finite bounds. The ledger queries above accept open ends.
  function chartQuery(rows) {
    const today=new Date().toISOString().slice(0,10)
    let from=q.from || q.to || today
    let to=q.to || (from>today ? from : today)
    for (const row of rows) {
      if (!q.from && row.date<from) from=row.date
      if (!q.to && row.date>to) to=row.date
    }
    result.chartRange={from,to}
    const rangeLabel=q.from && q.to ? q.from+' – '+q.to :
      q.from ? 'From '+q.from : q.to ? 'Through '+q.to : 'All dates'
    return {...q,from,to,rangeLabel}
  }
  if (tab === 'stock') {
    const sold = new Map((await read(sales,...period)).map(row => [row.id,row.sold]))
    for (const item of items) {
      item.sold = sold.get(item.id) || 0
      item.status = stockState(item)
    }
    const events = (await read(ledger,...period,false)).filter(e => byId.has(e.id))
    const bounds=chartQuery(events)
    Object.assign(result, summarizeStock(items,events,bounds.from,bounds.to))
    if (q.download === 'csv') result.rows = active
  } else if (tab === 'reorder') {
    const [previous, salesRows, suppliers] = await Promise.all([
      read(history), read(sales,...period),
      read('SELECT id, company_name AS name FROM suppliers WHERE tenant_id=$1 AND branch_id=$2 AND is_active=true ORDER BY company_name,id')
    ])
    const sold = new Map(salesRows.map(r=>[r.id,r.sold]))
    for (const item of items) item.sold = sold.get(item.id) || 0
    Object.assign(result,reorderDetails(items,previous,q),{suppliers})
  } else if (tab === 'losses') {
    const events = (await read(ledger,...period,true)).filter(e=>byId.has(e.id))
      .map(e=>({...byId.get(e.id),...e,units:Math.abs(e.units),status:e.movement}))
    Object.assign(result,lossDetails(items,events,chartQuery(events),header.currency || 'PKR'))
  } else {
    const matches = v=>String(v || '').toLowerCase().includes(q.q.toLowerCase())
    const matchingItems = items.filter(i=>[i.name,i.code,i.barcode,i.itemCode].some(matches))
    const ids = new Set(matchingItems.map(i=>i.id))
    const orders = (await read(requests,...period)).filter(o=>byId.has(o.id) &&
      (ids.has(o.id) || matches(o.requestCode) || matches(o.orderNumber)))
    const {needs}=reorderDetails(matchingItems,await read(history),{})
    Object.assign(result,demandDetails(orders,needs,chartQuery(orders)))
  }
  if (tab!=='stock') {
    const rows = result.rows
    if (q.sort) {
      const collator = new Intl.Collator('en',{ numeric:true,sensitivity:'base' })
      rows.sort((a,b) => {
        const left = a[q.sort], right = b[q.sort]
        const order = typeof left === 'number' ? left-right : collator.compare(left ?? '',right ?? '')
        return q.direction === 'desc' ? -order : order
      })
    }
    result.total = rows.length
    const limit = tab==='requests' ? 5 : q.limit
    const offset = (q.page-1)*limit
    result.rows = q.download ? rows : rows.slice(offset,offset+limit)
    if (tab==='requests') for (const row of result.rows) row.imageUrl=normalizeImageUrl(row.imageUrl)
  }
  return { ...result, generated_at:new Date().toISOString() }
}

export async function inventoryAnalytics(req,res) {
  try {
    const scope = resolveInventoryScope(req)
    const { params,query } = req.validated
    return success(res,await loadAnalytics({ ...scope,userId:req.user.id },params.tab,query))
  } catch (err) {
    return failFromError(res,err)
  }
}
