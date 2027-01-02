/*
 * Remembers when the portal last sent an e-mail and whether sending is broken
 * (mail.json in DATA_DIR). Written by sendMail, read by the keep-alive check
 * and the admin pages. Only times and the error are stored, no addresses of
 * guests.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { log } from '../utils/log'
import type { MailErrorKind } from './mail'
import { dataDir } from './runtime-settings'

export interface MailFailure {
  /** When sending first failed; kept until an e-mail goes through again */
  since: string
  kind: MailErrorKind
  detail: string
}

export interface MailStatus {
  /** Last e-mail the relay accepted */
  lastSentAt?: string
  /** Last automatic test e-mail, successful or not */
  lastCheckAt?: string
  failure?: MailFailure
}

const KINDS: MailErrorKind[] = ['auth', 'sender', 'recipient', 'unreachable', 'tls', 'other']

let status: MailStatus | undefined

function statusFile (): string {
  return join(dataDir(), 'mail.json')
}

function isDate (value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function sanitize (raw: unknown): MailStatus {
  const result: MailStatus = {}
  if (!raw || typeof raw !== 'object') return result
  const r = raw as Record<string, unknown>
  if (isDate(r.lastSentAt)) result.lastSentAt = r.lastSentAt
  if (isDate(r.lastCheckAt)) result.lastCheckAt = r.lastCheckAt
  const f = r.failure as Record<string, unknown> | undefined
  if (f && typeof f === 'object' && isDate(f.since) && KINDS.includes(f.kind as MailErrorKind)) {
    result.failure = { since: f.since, kind: f.kind as MailErrorKind, detail: String(f.detail ?? '').slice(0, 200) }
  }
  return result
}

export function mailStatus (): MailStatus {
  if (!status) {
    status = {}
    const file = statusFile()
    if (existsSync(file)) {
      try {
        status = sanitize(JSON.parse(readFileSync(file, 'utf8')))
      } catch (e) {
        log.warn('Ignoring ' + file + ': ' + (e instanceof Error ? e.message : String(e)))
      }
    }
  }
  return status
}

/** Returns whether the status survives a restart. Never throws: a full disk must not stop a mail. */
function save (next: MailStatus): boolean {
  status = next
  const file = statusFile()
  try {
    mkdirSync(dataDir(), { recursive: true })
    // Write-then-rename, so a crash never leaves a half-written file behind
    writeFileSync(file + '.tmp', JSON.stringify(next, null, 2) + '\n', 'utf8')
    renameSync(file + '.tmp', file)
    return true
  } catch (e) {
    log.warn('Could not save ' + file + ': ' + (e instanceof Error ? e.message : String(e)))
    return false
  }
}

export function recordMailSent (now = new Date()) {
  save({ ...mailStatus(), lastSentAt: now.toISOString(), failure: undefined })
}

export function recordMailFailure (kind: MailErrorKind, detail: string, now = new Date()) {
  // A rejected recipient is usually a guest's typo; the relay itself works
  if (kind === 'recipient') return
  const since = mailStatus().failure?.since ?? now.toISOString()
  save({ ...mailStatus(), failure: { since, kind, detail: detail.slice(0, 200) } })
}

export function recordMailCheck (now = new Date()): boolean {
  return save({ ...mailStatus(), lastCheckAt: now.toISOString() })
}

/** Tests start from the file again. */
export function resetMailStatusCache () {
  status = undefined
}
