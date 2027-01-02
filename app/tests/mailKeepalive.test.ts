import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { h } from 'preact'
import { MailBrokenAlert } from '../src/portal/admin-views'
import { resetBrandingCache } from '../src/portal/branding'
import { sendMail, setMailTransport } from '../src/portal/mail'
import { IDLE_DAYS, keepaliveDue, runMailKeepalive } from '../src/portal/mail-keepalive'
import { mailStatus, resetMailStatusCache } from '../src/portal/mail-status'
import { renderPage } from '../src/view/render'

const DAY = 24 * 60 * 60_000
const ENV = ['DATA_DIR', 'SMTP_HOST', 'SMTP_FROM', 'REMOVAL_REQUEST_LANG']

let data: string
const sent: Array<Record<string, unknown>> = []
let failWith: Error | undefined

const inDays = (days: number) => new Date(Date.now() + days * DAY)
const saved = () => JSON.parse(readFileSync(join(data, 'mail.json'), 'utf8'))
const smtpError = (fields: object) => Object.assign(new Error('535 Authentication failed'), fields)

beforeAll(() => {
  process.env.BRANDING_DIR = 'tests/no-branding'
  resetBrandingCache()
})

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'eg-mail-'))
  process.env.DATA_DIR = data
  process.env.SMTP_HOST = 'smtp.example.com'
  process.env.SMTP_FROM = 'Portal <info@example.com>'
  process.env.REMOVAL_REQUEST_LANG = 'de'
  resetMailStatusCache()
  sent.length = 0
  failWith = undefined
  setMailTransport({
    sendMail: async (mail: Record<string, unknown>) => {
      if (failWith) throw failWith
      sent.push(mail)
      return {}
    }
  } as never)
})

afterEach(() => {
  for (const key of ENV) delete process.env[key]
  setMailTransport(undefined)
  rmSync(data, { recursive: true, force: true })
})

afterAll(() => { resetMailStatusCache() })

describe('automatic test e-mail', () => {
  it('sends one on the first start, then stays quiet until 60 days without e-mail', async () => {
    expect(await runMailKeepalive()).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'info@example.com', subject: 'Automatische Testmail vom Bilder-Portal' })
    expect(sent[0].text).toContain('60 Tage')

    // A restart reads the record from the file
    resetMailStatusCache()
    expect(await runMailKeepalive()).toBe(false)
    expect(keepaliveDue(inDays(IDLE_DAYS - 1).getTime())).toBe(false)
    expect(keepaliveDue(inDays(IDLE_DAYS + 1).getTime())).toBe(true)
  })

  it('starts the 60 days again after any other e-mail', async () => {
    writeFileSync(join(data, 'mail.json'), JSON.stringify({ lastSentAt: inDays(-70).toISOString() }))
    expect(keepaliveDue()).toBe(true)
    await sendMail({ to: 'guest@example.com', subject: 'x', text: 'x' })
    expect(keepaliveDue()).toBe(false)
    expect(JSON.stringify(saved())).not.toContain('guest@example.com')
  })

  it('retries once a day while sending is broken and clears the error afterwards', async () => {
    failWith = smtpError({ code: 'EAUTH' })
    expect(await runMailKeepalive()).toBe(false)
    const since = saved().failure.since
    expect(saved().failure.kind).toBe('auth')
    expect(keepaliveDue(inDays(0.5).getTime())).toBe(false)
    expect(await runMailKeepalive(inDays(1.1))).toBe(false)
    expect(saved().failure.since).toBe(since)

    failWith = undefined
    expect(await runMailKeepalive(inDays(2.2))).toBe(true)
    expect(saved().failure).toBeUndefined()
  })

  it('does not count a rejected guest address as broken e-mail', async () => {
    failWith = smtpError({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 })
    await expect(sendMail({ to: 'typo@example.com', subject: 'x', text: 'x' })).rejects.toThrow()
    expect(mailStatus().failure).toBeUndefined()
  })

  it('sends nothing without e-mail set up, or when the data folder is not writable', async () => {
    delete process.env.SMTP_HOST
    expect(await runMailKeepalive()).toBe(false)
    process.env.SMTP_HOST = 'smtp.example.com'
    writeFileSync(join(data, 'file'), '')
    process.env.DATA_DIR = join(data, 'file', 'data')
    expect(await runMailKeepalive()).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('ignores a damaged mail.json', () => {
    writeFileSync(join(data, 'mail.json'), '{"lastSentAt":"soon","failure":{"since":"x","kind":"constructor"}}')
    expect(mailStatus()).toEqual({})
  })

  it('shows the error in the admin in both languages until an e-mail goes through', async () => {
    failWith = smtpError({ code: 'EAUTH' })
    await runMailKeepalive()
    const de = renderPage(h(MailBrokenAlert, { lang: 'de', link: true }))
    expect(de).toContain('Der Mailversand klappt seit')
    expect(de).toContain('SMTP-Schlüssel')
    expect(de).toContain('href="/newsletter#einstellungen"')
    expect(renderPage(h(MailBrokenAlert, { lang: 'en' }))).toContain('E-mail has not been working since')
    failWith = undefined
    await sendMail({ to: 'info@example.com', subject: 'x', text: 'x' })
    expect(renderPage(h(MailBrokenAlert, { lang: 'de' }))).not.toContain('Mailversand')
  })
})
