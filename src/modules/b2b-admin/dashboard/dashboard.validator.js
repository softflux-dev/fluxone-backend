import { z } from 'zod'
import { empty } from '../../branch-manager/shared.validator.js'
import { looseUuidWithMessage } from '../../../utils/zodFields.util.js'

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD')
  .optional()

const looseUuid = looseUuidWithMessage('Invalid branch id')

// Accept UUID branch id, or "all" / empty for consolidated.
const branchIdQuery = z.preprocess((value) => {
  if (value === '' || value === null || value === undefined || value === 'all') {
    return undefined
  }
  return value
}, looseUuid.optional())

// Comma-separated branch ids (several branches); empty = all branches.
const branchIdsQuery = z.preprocess((value) => {
  if (value === '' || value === null || value === undefined || value === 'all') {
    return undefined
  }
  return String(value).split(',').map((id) => id.trim()).filter(Boolean)
}, z.array(looseUuid).max(50).optional())

export const adminDashboardQuerySchema = z.object({
  body: empty,
  params: empty,
  query: z
    .object({
      // Prefer from/to range; legacy `date` still accepted as single-day (from=to).
      date: dateString,
      from: dateString,
      to: dateString,
      branchId: branchIdQuery,
      branch_ids: branchIdsQuery,
      year: z.coerce.number().int().min(2000).max(2100).optional(),
    })
    .superRefine((query, ctx) => {
      const from = query.from || query.date
      const to = query.to || query.date
      if (from && to && from > to) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['to'],
          message: 'to must be on or after from',
        })
      }
    }),
})

// One branch: GET /admin/dashboard/branch/:branchId?from=&to=
export const adminBranchDetailSchema = z.object({
  body: empty,
  params: z.object({ branchId: looseUuid }),
  query: z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'from must be YYYY-MM-DD'),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'to must be YYYY-MM-DD'),
  }),
})

// All branches extras: GET /admin/dashboard/company?from=&to=&branch_ids=
export const adminCompanyQuerySchema = z.object({
  body: empty,
  params: empty,
  query: z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'from must be YYYY-MM-DD'),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'to must be YYYY-MM-DD'),
    branch_ids: branchIdsQuery,
  }),
})
