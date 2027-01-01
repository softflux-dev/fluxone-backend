import { z } from 'zod'
import { empty } from '../shared.validator.js'

export const dashboardQuerySchema = z.object({
  body: empty,
  params: empty,
  query: z.object({}),
})
