import { z } from 'zod'
import { empty, paginationQuery } from '../shared.validator.js'

// Single IM dashboard query: alert page (page/limit) plus optional stock-graph date range (from/to)
export const dashboardQuerySchema = z.object({
  body: empty,
  params: empty,
  query: paginationQuery.extend({
    allAlerts: z.enum(['0', '1']).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  }),
})
