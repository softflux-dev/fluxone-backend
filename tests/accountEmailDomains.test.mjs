import assert from 'node:assert/strict'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAccountEmailDomainChecker, isBlockedAccountEmailDomain } from '../src/services/accountEmailDomains.js'

test('the shipped JSON retains the custom block, including its subdomains', async () => {
  assert.equal(await isBlockedAccountEmailDomain('acebote.com'), true)
  assert.equal(await isBlockedAccountEmailDomain('mx.acebote.com'), true)
  assert.equal(await isBlockedAccountEmailDomain('acebote.com.company.example'), false)
})

test('reloads normalized domains and retains the last good list after invalid content or a missing file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fluxone-blocklist-'))
  const file = join(dir, 'blocked-domains.json')
  t.after(async () => {
    await unlink(file)
    await rmdir(dir)
  })
  const blocked = createAccountEmailDomainChecker(file)
  const setList = (entries) => writeFile(file, JSON.stringify(entries), 'utf8')

  await setList(['acebote.com', '  Temp.ONE.Example. ', 'temp.one.example'])
  assert.equal(await blocked('mail.temp.one.example'), true)
  assert.equal(await blocked('temp.two.example'), false)
  await setList(['ACEBOTE.COM', 'temp.two.example'])
  assert.deepEqual(await Promise.all([
    blocked('mail.temp.two.example'), blocked('temp.one.example'), blocked('mailinator.com'),
  ]), [true, false, true])

  await writeFile(file, '["incomplete"')
  assert.equal(await blocked('temp.two.example'), true)
  await setList(['would-be-new.example', 'https://invalid.example'])
  assert.equal(await blocked('would-be-new.example'), false)
  assert.equal(await blocked('mail.temp.two.example'), true)
  assert.equal(await blocked('sub.mailinator.com'), true)
  await unlink(file)
  assert.equal(await blocked('temp.two.example'), true)
  assert.equal(await blocked('acebote.com'), true)

  await setList([])
  assert.equal(await blocked('temp.two.example'), false)
  assert.equal(await blocked('mailinator.com'), true)
})
