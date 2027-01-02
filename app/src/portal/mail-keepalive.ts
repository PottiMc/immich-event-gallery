/*
 * Automatic test e-mail. Mail providers such as Brevo deactivate SMTP keys
 * that have not sent anything for 90 days, and nobody notices until a guest's
 * request is lost. So the portal sends the operator a short e-mail when it
 * has not sent any for 60 days, or has no record of ever sending one. While
 * sending is broken it tries again once a day; the admin page shows the error,
 * because an e-mail cannot report that e-mail is broken.
 */

import { log } from '../utils/log'
import { t } from './i18n'
import { mailConfig, mailEnabled, mailErrorText, operatorLang, sendMail } from './mail'
import { mailStatus, recordMailCheck } from './mail-status'

export const IDLE_DAYS = 60
const DAY_MS = 24 * 60 * 60_000
const RETRY_MS = DAY_MS
const FIRST_CHECK_MS = 60_000
const INTERVAL_MS = 60 * 60_000

/** Whether an automatic test e-mail should go out now. */
export function keepaliveDue (now = Date.now()): boolean {
  if (!mailEnabled()) return false
  const { lastSentAt, lastCheckAt, failure } = mailStatus()
  if (lastCheckAt && now - Date.parse(lastCheckAt) < RETRY_MS) return false
  return !!failure || !lastSentAt || now - Date.parse(lastSentAt) >= IDLE_DAYS * DAY_MS
}

let running = false

/** One check. Returns whether an e-mail was sent. */
export async function runMailKeepalive (now = new Date()): Promise<boolean> {
  if (running || !keepaliveDue(now.getTime())) return false
  running = true
  try {
    // Without a writable data folder every restart would send another e-mail
    if (!recordMailCheck(now)) return false
    const m = t(operatorLang()).mail
    await sendMail({ to: mailConfig().fromAddress, subject: m.keepaliveSubject, text: m.keepaliveText(IDLE_DAYS) })
    log('E-mail: automatic test e-mail sent')
    return true
  } catch (e) {
    log.warn('E-mail: automatic test e-mail failed: ' + mailErrorText(e, 'en'))
    return false
  } finally {
    running = false
  }
}

/** Check shortly after startup and then every hour. */
export function startMailKeepalive () {
  setTimeout(runMailKeepalive, FIRST_CHECK_MS).unref()
  setInterval(runMailKeepalive, INTERVAL_MS).unref()
}
