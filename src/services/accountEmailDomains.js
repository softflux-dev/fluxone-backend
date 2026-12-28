import { readFile } from 'node:fs/promises'
import domains from 'disposable-email-domains' with { type: 'json' }

const defaultPath = new URL('../config/blocked-domains.json', import.meta.url)
const builtInDomains = new Set(domains)
const legacyDomains = new Set(
  (process.env.ACCOUNT_EMAIL_BLOCKED_DOMAINS || '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean),
)
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function parseCustomDomains(text) {
  const entries = JSON.parse(text)
  if (!Array.isArray(entries)) throw new Error('Expected an array of domains')
  return new Set(entries.map((entry) => {
    const domain = typeof entry === 'string' ? entry.trim().toLowerCase().replace(/\.$/, '') : ''
    if (domain.length > 253 || !domainPattern.test(domain)) throw new Error('Invalid domain entry')
    return domain
  }))
}

export function createAccountEmailDomainChecker(file = defaultPath) {
  // Preserve the previously hardcoded block if the file is unavailable on first use.
  let customDomains = new Set(['acebote.com'])
  let previousText
  let reload
  let reportedFailure = false

  async function refresh() {
    try {
      const text = await readFile(file, 'utf8')
      if (text !== previousText) {
        customDomains = parseCustomDomains(text)
        previousText = text
      }
      reportedFailure = false
    } catch {
      if (!reportedFailure) {
        console.warn('[account email] Could not load blocked-domains.json. Keeping the last valid list.')
        reportedFailure = true
      }
    }
  }

  return async function isBlocked(domain) {
    // Share an in-flight read. The next validation reads again and sees an atomic file replacement.
    reload ??= refresh().finally(() => { reload = undefined })
    await reload
    const labels = domain.toLowerCase().split('.')
    return labels.some((_, index) => {
      const suffix = labels.slice(index).join('.')
      return builtInDomains.has(suffix) || legacyDomains.has(suffix) || customDomains.has(suffix)
    })
  }
}

export const isBlockedAccountEmailDomain = createAccountEmailDomainChecker()
