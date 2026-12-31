import { z } from 'zod'
import { SUPPORTED_CURRENCIES } from '../../utils/currency.util.js'

// A missing body (GET, bodyless POST) is validated as {} so required fields still report errors.
const wrap = (body = z.object({}), query = z.object({}), params = z.object({})) =>
  z.object({ body: body.prefault({}), query, params })

const text = (max, label) => z.string().trim().max(max, `${label} is too long`)
const email = z.string().trim().max(190).pipe(z.email('Enter a valid email address'))
const password = z.string().min(8, 'Password must be at least 8 characters').max(72)
const phone = z.string().trim().regex(/^\+\d{7,15}$/, 'Enter a valid phone number with country code').or(z.literal(''))
const currency = z.enum(SUPPORTED_CURRENCIES.map((c) => c.code), { error: 'Choose a supported currency' })
const idParams = z.object({ id: z.guid() })
const companyLookupParams = z.object({ id: z.guid().or(z.string().regex(/^[A-Z]{3}-CMP-00001$/)) })

export const loginSchema = wrap(z.object({ email, password }))
export const forgotPasswordSchema = wrap(z.object({ email }))
export const verifyOtpSchema = wrap(z.object({
  email,
  otp: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'),
}))
export const resetPasswordSchema = wrap(z.object({
  resetToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Request a new verification code'),
  newPassword: password.refine((value) => Buffer.byteLength(value) <= 72, 'Password must be at most 72 bytes'),
  confirmPassword: password,
}).refine((body) => body.newPassword === body.confirmPassword, {
  message: 'Passwords do not match',
  path: ['confirmPassword'],
}))

const companyFields = {
  name: text(100, 'Company name').min(1, 'Enter the company name'),
  industry: text(60, 'Industry').min(1, 'Choose an industry'),
  currency,
  country: text(60, 'Country').min(1, 'Choose a country'),
  state: text(80, 'State').optional().default(''),
  city: text(80, 'City').optional().default(''),
  address: text(160, 'Address').optional().default(''),
  description: text(300, 'Description').optional().default(''),
}
const adminFields = {
  adminName: text(120, 'Name').min(1, "Enter the Company Admin's full name"),
  adminEmail: email,
  adminPhone: phone.optional().default(''),
  adminDesignation: text(80, 'Designation').optional().default(''),
}

// Keep these options in sync with the Super Admin Add Company form.
const INDUSTRY_OPTIONS = ['Retail', 'F&B', 'Pharmacy', 'Electronics', 'Other']
const CURRENCY_OPTIONS = SUPPORTED_CURRENCIES.map(({ code }) => code)
const STATES_BY_COUNTRY = {
  Pakistan: ['Punjab', 'Sindh', 'Khyber Pakhtunkhwa', 'Balochistan', 'Islamabad Capital Territory'],
  UAE: ['Dubai', 'Abu Dhabi', 'Sharjah'],
  'Saudi Arabia': ['Riyadh Region', 'Makkah Region', 'Eastern Province'],
  'United Kingdom': ['England', 'Scotland'],
  'United States': ['California', 'Texas', 'New York'],
  India: ['Maharashtra', 'Delhi'],
}
const PHONE_LENGTHS = {
  '+92': 10, '+1': 10, '+44': 10, '+971': 9, '+966': 9, '+91': 10,
  '+61': 9, '+49': 11, '+90': 10, '+974': 8, '+968': 8,
}

const englishMessage = 'Only English characters are allowed.'
const english = (max, label) =>
  z.string().regex(/^[\x20-\x7E\r\n\t]*$/, englishMessage).trim().max(max, `${label} is too long.`)
const letters = (value) => (value.match(/[A-Za-z]/g) || []).length
const selection = (values, message) =>
  z.string().regex(/^[\x20-\x7E]*$/, englishMessage).refine((value) => values.includes(value), message)

const companyPhone = z.string().regex(/^[\x20-\x7E]*$/, englishMessage).superRefine((value, ctx) => {
  if (!value) return
  const dial = Object.keys(PHONE_LENGTHS).find((code) => value.startsWith(code))
  const issue = (message) => ctx.addIssue({ code: 'custom', message })
  if (!dial) return issue('Enter only digits after a valid country code.')
  const national = value.slice(dial.length)
  if (!national || /\D/.test(national)) return issue('Enter only digits after a valid country code.')
  if (national.length !== PHONE_LENGTHS[dial]) return issue(`Enter ${PHONE_LENGTHS[dial]} digits after ${dial}.`)
  if (dial === '+92' && !national.startsWith('3')) issue('Pakistan mobile numbers start with 3, for example 3001234567.')
}).default('')

const createCompanyBody = z.object({
  name: english(100, 'Company name')
    .refine((value) => letters(value) >= 3, 'Company name must include at least 3 letters.')
    .regex(/^[A-Za-z0-9 &'\-.]*$/, 'Use only letters, numbers, spaces, and the symbols &, apostrophe, hyphen, and period.'),
  industry: selection(INDUSTRY_OPTIONS, 'Choose an industry.'),
  currency: selection(CURRENCY_OPTIONS, 'Choose a supported currency.'),
  country: selection(Object.keys(STATES_BY_COUNTRY), 'Choose a country.'),
  state: english(80, 'State / province').default(''),
  city: english(80, 'City').default(''),
  address: english(160, 'Address').default(''),
  description: english(300, 'Description').default(''),
  adminName: english(100, 'Full name')
    .refine((value) => letters(value) > 0, 'Must include letters.')
    .refine((value) => letters(value) >= 2, 'Full name must include at least 2 letters.')
    .regex(/^[A-Za-z '\-.]*$/, 'Use only letters, spaces, hyphens, apostrophes, and periods.'),
  emailVerificationId: z.uuid().optional(),
  adminEmail: english(190, 'Email').pipe(z.email('Enter a valid email address.')),
  adminPhone: companyPhone,
  adminDesignation: english(80, 'Designation').default(''),
}).refine(({ country, state }) => {
  const states = STATES_BY_COUNTRY[country]
  return !Object.hasOwn(STATES_BY_COUNTRY, country) ? !state : states.includes(state)
}, {
  path: ['state'],
  message: 'Choose a state or province for the selected country.',
})

// Add Company may save an Enterprise White-Label License with the company, in the same transaction (Flow 8.1).
// The licence is checked by the billing service, so its fields are passed through here.
export const createCompanySchema = wrap(createCompanyBody.extend({ enterpriseLicense: z.record(z.string(), z.any()).nullish(), requirement: z.record(z.string(), z.any()).nullish() }))
export const updateCompanySchema = wrap(z.object({ ...companyFields, ...adminFields }), z.object({}), idParams)
export const companyIdSchema = wrap(z.object({}), z.object({}), idParams)
export const companyLookupSchema = wrap(z.object({}), z.object({}), companyLookupParams)
export const blockSchema = wrap(z.object({ reason: text(200, 'Reason').optional().default('') }), z.object({}), idParams)

export const listCompaniesSchema = wrap(
  z.object({}),
  z.object({
    q: z.string().trim().max(100).optional(),
    status: z.enum(['active', 'blocked']).optional(),
    industry: z.string().trim().min(1).max(100).optional(),
    country: z.string().trim().min(1).max(100).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
)

export const updateProfileSchema = wrap(z.object({
  name: text(120, 'Name').min(1, 'Enter your name'),
  phone,
  designation: text(80, 'Designation').optional().default(''),
}))
export const emailOtpSchema = wrap(z.object({ email, password: z.string().min(1, 'Enter your password') }))
export const emailVerifySchema = wrap(z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') }))
export const changePasswordSchema = wrap(z
  .object({ currentPassword: z.string().min(1, 'Enter your current password'), newPassword: password })
  .refine((d) => d.currentPassword !== d.newPassword, { message: 'New password must be different from the current password', path: ['newPassword'] }))

export const setPasswordSchema = wrap(z.object({ token: z.string().min(20).max(100), password }))
export const setPasswordTokenSchema = wrap(z.object({}), z.object({}), z.object({ token: z.string().min(20).max(100) }))

const reqId = z.object({ id: z.guid() })
const reqField = z.object({ to: z.string().trim().min(1, 'Enter the new value').max(500), reason: z.string().trim().min(5, 'Give a short reason (5+ characters)').max(500) })

export const listRequestsSchema = wrap(
  z.object({}),
  z.object({
    q: z.string().trim().max(100).optional(),
    status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
    field: z.enum(['name', 'email', 'phone', 'designation', 'image']).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
)
export const requestIdSchema = wrap(z.object({}), z.object({}), reqId)
export const rejectRequestSchema = wrap(z.object({ reason: z.string().trim().min(5, 'Give the Company Admin a reason (5+ characters)').max(500) }), z.object({}), reqId)

// Company Admin side. Currency is not requestable: only the Super Admin sets it.
export const submitRequestSchema = wrap(z.object({
  fields: z.object({
    name: reqField.optional(),
    email: reqField.extend({ to: email }).optional(),
    phone: reqField.extend({ to: z.string().trim().regex(/^\+\d{7,15}$/, 'Enter a valid phone number with country code') }).optional(),
    designation: reqField.optional(),
    image: reqField.extend({ to: z.string().trim().max(500).refine((u) => u.startsWith('/') || /^https?:\/\//.test(u), 'Upload an image first') }).optional(),
  }).strict().refine((f) => Object.keys(f).length > 0, 'Choose at least one detail to change'),
}))
