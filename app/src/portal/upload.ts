/*
 * Guest uploads: guests of a share with "Allow public user to upload" switched
 * on in Immich can send their own photos and videos. Nothing reaches the
 * album directly. Every file goes to the inbox: one other shared link, chosen
 * on the admin page, that also allows uploads. The operator reviews the inbox
 * in Immich and adds the good photos to the event album.
 *
 * Each file is streamed straight through to Immich's `POST /assets` with the
 * inbox link's own key (plus its password token), so the portal's API key
 * still needs only `sharedLink.read`, and Immich itself checks that the inbox
 * accepts uploads. Nothing is buffered or written to disk.
 *
 * A guest sends one batch: `start` with name and e-mail address, then one
 * request per file, then `finish`. The operator gets one e-mail per batch.
 * The feature is off (no button, routes answer 404) unless e-mail works and
 * an inbox is set up.
 */

import crypto from 'crypto'
import { Readable } from 'stream'
import dayjs from 'dayjs'
import { Request, Response } from 'express-serve-static-core'
import { apiUrl, authHeaders, buildUrl } from '../immich'
import { title } from '../share'
import { KeyType, SharedLink } from '../types'
import { createIdleTimeoutStream } from '../utils/idleTimeoutStream'
import { log } from '../utils/log'
import { Lang, langOf, t } from './i18n'
import { isExpired, isUploadInbox, listSharedLinks, PortalLink } from './links'
import { isValidEmail, mailConfig, mailEnabled, mailErrorText, MAX_EMAIL, operatorLang, sendMail } from './mail'
import { uploadInboxId } from './runtime-settings'
import { clientIp, throttleKey } from './security'
import { LoginThrottle } from './throttle'

const MB = 1024 * 1024
const GB = 1024 * MB

export const MAX_FILES_PER_BATCH = 50
export const MAX_PHOTO_BYTES = 50 * MB
export const MAX_VIDEO_BYTES = 500 * MB
/** Per guest (IP address or IPv6 /64) and calendar day */
export const DAY_FILES_PER_GUEST = 200
export const DAY_BYTES_PER_GUEST = 5 * GB
/** All guests together per calendar day */
export const DAY_FILES_TOTAL = 2000
export const DAY_BYTES_TOTAL = 20 * GB
/** Files sent at the same time */
const PARALLEL_PER_GUEST = 3
const PARALLEL_TOTAL = 12
/** Batches (= e-mails to the operator) still open at once */
const MAX_OPEN_BATCHES = 200
/** A batch whose guest went quiet is closed (and reported) after this */
const BATCH_IDLE_MS = 15 * 60_000
/** A file body that stops arriving for this long is dropped */
const BODY_IDLE_MS = 60_000
export const MAX_NAME = 100

export const PHOTO_EXTENSIONS = ['jpg', 'jpeg', 'heic', 'heif', 'png', 'webp', 'gif', 'avif'] as const
export const VIDEO_EXTENSIONS = ['mp4', 'm4v', 'mov', '3gp', 'webm'] as const

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  heic: 'image/heic',
  heif: 'image/heif',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  '3gp': 'video/3gpp',
  webm: 'video/webm'
}

export type FileKind = 'photo' | 'video'

export function fileExtension (name: string): string {
  const match = name.match(/\.([A-Za-z0-9]{1,5})$/)
  return match ? match[1].toLowerCase() : ''
}

export function kindOf (name: string): FileKind | undefined {
  const ext = fileExtension(name)
  if ((PHOTO_EXTENSIONS as readonly string[]).includes(ext)) return 'photo'
  if ((VIDEO_EXTENSIONS as readonly string[]).includes(ext)) return 'video'
  return undefined
}

export function maxBytes (kind: FileKind): number {
  return kind === 'video' ? MAX_VIDEO_BYTES : MAX_PHOTO_BYTES
}

/**
 * Whether the first bytes of a file fit its extension, so a renamed file of
 * another type (an SVG, an HTML page, a program) never reaches Immich.
 */
export function sniffMatches (ext: string, head: Buffer): boolean {
  const ascii = (from: number, to: number) => head.subarray(from, to).toString('latin1')
  const box = ascii(4, 8)
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
    case 'png':
      return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    case 'gif':
      return ascii(0, 4) === 'GIF8'
    case 'webp':
      return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'
    case 'webm':
      return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3
    case 'heic':
    case 'heif':
    case 'avif':
    case 'mp4':
    case 'm4v':
    case '3gp':
      return box === 'ftyp'
    case 'mov':
      // Older QuickTime files start with another atom than ftyp
      return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(box)
    default:
      return false
  }
}
const SNIFF_BYTES = 12

/** Lowercase ASCII slug: "Anna Müller" -> "anna-mueller". */
export function slug (value: string, max: number): string {
  return value
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '')
}

/**
 * The name the file gets in Immich: album, guest and original name, so the
 * operator can tell in the inbox who sent what for which event.
 * "Wine hike 2026" + "Anna Müller" + "IMG_0042.HEIC" ->
 * "wine-hike-2026--anna-mueller--IMG_0042.heic"
 */
export function storedFilename (albumTitle: string, guestName: string, original: string): string {
  const ext = fileExtension(original)
  const base = original.slice(0, original.length - ext.length - 1)
    .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'file'
  const parts = [slug(albumTitle, 40) || 'album', slug(guestName, 30) || 'guest', base]
  return parts.join('--') + '.' + ext
}

/* ---------- Where uploads go ---------- */

export type InboxProblem = 'unset' | 'missing' | 'expired' | 'noUpload' | 'unavailable'

export type InboxState =
  | { ok: true, inbox: PortalLink, links: PortalLink[] }
  | { ok: false, problem: InboxProblem, links: PortalLink[] }

/** The inbox link chosen on the admin page, checked against Immich's list. */
export async function inboxState (maxAgeMs?: number): Promise<InboxState> {
  const id = uploadInboxId()
  const list = await listSharedLinks(maxAgeMs)
  const links = list.ok ? list.links : []
  if (!id) return { ok: false, problem: 'unset', links }
  if (!list.ok) return { ok: false, problem: 'unavailable', links }
  const inbox = links.find(link => link.id === id)
  if (!inbox) return { ok: false, problem: 'missing', links }
  if (isExpired(inbox)) return { ok: false, problem: 'expired', links }
  if (!inbox.allowUpload) return { ok: false, problem: 'noUpload', links }
  return { ok: true, inbox, links }
}

/** Receives one e-mail per batch: UPLOAD_NOTIFY_TO, else REMOVAL_REQUEST_TO, else the sender address. */
export function uploadNotifyAddress (): string {
  for (const value of [process.env.UPLOAD_NOTIFY_TO, process.env.REMOVAL_REQUEST_TO]) {
    const address = (value || '').trim()
    if (isValidEmail(address)) return address
  }
  return mailConfig().fromAddress
}

/** A share whose guests may send photos: marked in Immich, live, and not the inbox itself. */
export function isUploadShare (link: PortalLink | undefined): link is PortalLink {
  return !!link && link.allowUpload === true && !isExpired(link) && !isUploadInbox(link)
}

export interface UploadTarget {
  guest: PortalLink
  inbox: PortalLink
}

/** Where a guest of this share uploads to, or undefined when the share takes no uploads. */
export async function uploadTarget (shareKey: string): Promise<UploadTarget | undefined> {
  if (!mailEnabled()) return undefined
  const state = await inboxState()
  if (!state.ok) return undefined
  const guest = state.links.find(link => link.key === shareKey)
  return isUploadShare(guest) ? { guest, inbox: state.inbox } : undefined
}

/**
 * For the "share album" dialog of an upload share: another live link to the
 * same album that has a password and takes no uploads (newest first), so
 * guests pass on viewing access only.
 */
export function viewOnlySibling (links: PortalLink[], guest: PortalLink): PortalLink | undefined {
  const albumId = guest.album?.id
  if (!albumId) return undefined
  return links
    .filter(link => link.id !== guest.id && link.album?.id === albumId && !!link.password &&
      !link.allowUpload && !isExpired(link) && !isUploadInbox(link))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
}

/** Whether `key` belongs to the inbox, which guests must never open. */
export async function isInboxKey (key: string): Promise<boolean> {
  const id = uploadInboxId()
  if (!id) return false
  const list = await listSharedLinks()
  return list.ok && list.links.some(link => link.id === id && link.key === key)
}

/** Settings the gallery hands to the upload dialog. */
export interface UploadClientConfig {
  endpoint: string
  maxFiles: number
  maxPhotoBytes: number
  maxVideoBytes: number
  photoExtensions: string[]
  videoExtensions: string[]
}

export function uploadClientConfig (path: string): UploadClientConfig {
  return {
    endpoint: path + '/upload',
    maxFiles: MAX_FILES_PER_BATCH,
    maxPhotoBytes: MAX_PHOTO_BYTES,
    maxVideoBytes: MAX_VIDEO_BYTES,
    photoExtensions: [...PHOTO_EXTENSIONS],
    videoExtensions: [...VIDEO_EXTENSIONS]
  }
}

/* ---------- Limits ---------- */

interface Usage { files: number, bytes: number }

/**
 * Files and bytes per guest and in total, per calendar day. Bytes are
 * reserved from the declared size before a file streams, so parallel
 * uploads cannot overshoot together, and given back if the file fails.
 */
export class DailyBudget {
  private day = ''
  private perGuest = new Map<string, Usage>()
  private total: Usage = { files: 0, bytes: 0 }
  private limits: { guestFiles: number, guestBytes: number, totalFiles: number, totalBytes: number }
  private today: () => string

  constructor (limits = {
    guestFiles: DAY_FILES_PER_GUEST,
    guestBytes: DAY_BYTES_PER_GUEST,
    totalFiles: DAY_FILES_TOTAL,
    totalBytes: DAY_BYTES_TOTAL
  }, today = () => dayjs().format('YYYY-MM-DD')) {
    this.limits = limits
    this.today = today
  }

  private roll () {
    const day = this.today()
    if (day !== this.day) {
      this.day = day
      this.perGuest.clear()
      this.total = { files: 0, bytes: 0 }
    }
  }

  reserve (guest: string, bytes: number): { ok: true, release: () => void } | { ok: false, scope: 'guest' | 'total' } {
    this.roll()
    const usage = this.perGuest.get(guest) || { files: 0, bytes: 0 }
    if (usage.files + 1 > this.limits.guestFiles || usage.bytes + bytes > this.limits.guestBytes) {
      return { ok: false, scope: 'guest' }
    }
    if (this.total.files + 1 > this.limits.totalFiles || this.total.bytes + bytes > this.limits.totalBytes) {
      return { ok: false, scope: 'total' }
    }
    usage.files += 1
    usage.bytes += bytes
    this.perGuest.set(guest, usage)
    this.total.files += 1
    this.total.bytes += bytes
    const day = this.day
    let released = false
    return {
      ok: true,
      release: () => {
        if (released || day !== this.day) return
        released = true
        usage.files -= 1
        usage.bytes -= bytes
        this.total.files -= 1
        this.total.bytes -= bytes
      }
    }
  }
}

/** Requests in flight per guest and in total. */
export class ParallelLimit {
  private perGuest = new Map<string, number>()
  private total = 0
  private maxPerGuest: number
  private maxTotal: number

  constructor (maxPerGuest = PARALLEL_PER_GUEST, maxTotal = PARALLEL_TOTAL) {
    this.maxPerGuest = maxPerGuest
    this.maxTotal = maxTotal
  }

  acquire (guest: string): (() => void) | undefined {
    const current = this.perGuest.get(guest) || 0
    if (current >= this.maxPerGuest || this.total >= this.maxTotal) return undefined
    this.perGuest.set(guest, current + 1)
    this.total += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.total -= 1
      const left = (this.perGuest.get(guest) || 1) - 1
      if (left > 0) this.perGuest.set(guest, left)
      else this.perGuest.delete(guest)
    }
  }
}

// Every started batch counts: 10 per guest and hour, 60 in total
function newBatchThrottle () {
  return new LoginThrottle({
    maxFailures: 10,
    windowMs: 60 * 60_000,
    blockMs: 60 * 60_000,
    maxBlockMs: 24 * 60 * 60_000,
    globalMaxFailures: 60,
    globalBlockMs: 30 * 60_000
  })
}

let batchThrottle = newBatchThrottle()
let budget = new DailyBudget()
let parallel = new ParallelLimit()

/* ---------- Batches ---------- */

export interface StoredFile {
  original: string
  stored: string
  size: number
  status: 'created' | 'duplicate'
}

interface Batch {
  id: string
  shareKey: string
  guestLinkId: string
  albumTitle: string
  inboxAlbumId?: string
  name: string
  email: string
  lang: Lang
  guest: string
  announced: number
  accepted: number
  failed: number
  active: number
  files: StoredFile[]
  finishRequested: boolean
  timer?: NodeJS.Timeout
  startedAt: Date
}

const batches = new Map<string, Batch>()

/** For tests: forget all state. */
export function resetUploads () {
  for (const batch of batches.values()) clearTimeout(batch.timer)
  batches.clear()
  batchThrottle = newBatchThrottle()
  budget = new DailyBudget()
  parallel = new ParallelLimit()
}

function touch (batch: Batch) {
  clearTimeout(batch.timer)
  batch.timer = setTimeout(() => {
    log('Portal: upload batch from ' + batch.guest + ' went quiet, closing it')
    closeBatch(batch).catch(() => undefined)
  }, BATCH_IDLE_MS)
  batch.timer.unref?.()
}

/** Close a batch and tell the operator about its files (once). */
async function closeBatch (batch: Batch) {
  if (batches.get(batch.id) !== batch) return
  batches.delete(batch.id)
  clearTimeout(batch.timer)
  if (!batch.files.length) return
  const mail = uploadMail(batch, operatorLang())
  try {
    await sendMail({ to: uploadNotifyAddress(), replyTo: batch.email, subject: mail.subject, text: mail.text })
  } catch (e) {
    log.error('Upload notification could not be sent: ' + mailErrorText(e, 'en'))
  }
  log('Portal: ' + batch.files.length + ' guest upload(s) for link ' + batch.guestLinkId + ' from ' + batch.guest)
}

function formatSize (bytes: number, lang: Lang): string {
  const value = bytes >= GB ? bytes / GB : bytes / MB
  const unit = bytes >= GB ? 'GB' : 'MB'
  return value.toLocaleString(lang === 'de' ? 'de-DE' : 'en-GB', { maximumFractionDigits: 1 }) + ' ' + unit
}

/** Plain-text e-mail to the operator about one batch. */
export function uploadMail (batch: Pick<Batch, 'albumTitle' | 'inboxAlbumId' | 'name' | 'email' | 'lang' | 'guest' | 'files' | 'failed' | 'startedAt'>, lang: Lang) {
  const m = t(lang).upload
  const immichUrl = (process.env.IMMICH_ADMIN_URL || '').replace(/\/+$/, '')
  const lines = [
    m.mailIntro,
    '',
    `${m.mailAlbum}: ${batch.albumTitle}`,
    `${m.mailName}: ${batch.name}`,
    `${m.mailEmail}: ${batch.email} ${m.mailReplyHint}`,
    '',
    `${m.mailFiles} (${batch.files.length}):`,
    ...batch.files.map(file => '  • ' + file.original + ' (' + formatSize(file.size, lang) + ')' +
      (file.status === 'duplicate' ? ' – ' + m.mailDuplicate : '')),
    ...(batch.failed ? ['', m.mailFailed(batch.failed)] : []),
    '',
    m.mailReview,
    immichUrl && batch.inboxAlbumId ? '  ' + immichUrl + '/albums/' + batch.inboxAlbumId : '  ' + m.mailInboxFallback,
    '',
    '--',
    `${m.mailSent}: ${dayjs(batch.startedAt).format(t(lang).dateFormat + ' HH:mm')} · ` +
      `${m.mailGuestLang}: ${batch.lang} · IP: ${batch.guest}`
  ]
  return { subject: m.mailSubject(batch.albumTitle, batch.files.length), text: lines.join('\n') }
}

/* ---------- Routes ---------- */

function text (value: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : ''
}

function sameOrigin (req: Request): boolean {
  const site = req.get('sec-fetch-site')
  return !site || site === 'same-origin'
}

/** Answer and stop reading a body that is still on its way. */
function refuse (res: Response, status: number, error: string) {
  res.set('Connection', 'close')
  res.status(status).json({ error })
}

function messages (res: Response) {
  return t(langOf(res)).upload
}

/**
 * [ROUTE] POST /share/:key/upload (JSON: name, email, count). The share is
 * already resolved and unlocked by the caller. Answers with the batch id.
 */
export async function handleUploadStart (req: Request, res: Response, link: SharedLink) {
  res.header('Cache-Control', 'no-store')
  const m = messages(res)
  const target = await uploadTarget(link.key)
  if (!target) {
    res.status(404).json({ error: m.errorUnavailable })
    return
  }
  if (!req.is('application/json') || !sameOrigin(req)) {
    res.status(400).json({ error: m.errorInvalid })
    return
  }
  const guest = throttleKey(clientIp(req))
  const gate = batchThrottle.check(guest)
  if (!gate.allowed) {
    res.status(429).json({ error: t(langOf(res)).throttled(t(langOf(res)).wait(gate.retryAfterSec)) })
    return
  }
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
  const name = text(body.name, MAX_NAME)
  const email = text(body.email, MAX_EMAIL)
  const count = Number(body.count)
  if (name.length < 2 || !isValidEmail(email)) {
    res.status(400).json({ error: m.errorInvalid })
    return
  }
  if (!Number.isInteger(count) || count < 1 || count > MAX_FILES_PER_BATCH) {
    res.status(400).json({ error: m.errorTooMany(MAX_FILES_PER_BATCH) })
    return
  }
  if (batches.size >= MAX_OPEN_BATCHES) {
    res.status(503).json({ error: m.errorBusy })
    return
  }
  batchThrottle.fail(guest)
  const batch: Batch = {
    id: crypto.randomBytes(16).toString('hex'),
    shareKey: link.key,
    guestLinkId: target.guest.id,
    albumTitle: title(link),
    inboxAlbumId: target.inbox.album?.id,
    name,
    email,
    lang: langOf(res),
    guest,
    announced: count,
    accepted: 0,
    failed: 0,
    active: 0,
    files: [],
    finishRequested: false,
    startedAt: new Date()
  }
  batches.set(batch.id, batch)
  touch(batch)
  res.json({ id: batch.id })
}

function findBatch (req: Request): Batch | undefined {
  const id = String(req.params.batch || '')
  const batch = /^[0-9a-f]{32}$/.test(id) ? batches.get(id) : undefined
  return batch && batch.shareKey === req.params.key ? batch : undefined
}

/** [ROUTE] POST /share/:key/upload/:batch/finish - the guest's last file is through. */
export async function handleUploadFinish (req: Request, res: Response) {
  res.header('Cache-Control', 'no-store')
  const batch = findBatch(req)
  if (!batch || !sameOrigin(req)) {
    res.status(404).json({ error: messages(res).errorUnavailable })
    return
  }
  batch.finishRequested = true
  if (batch.active === 0) await closeBatch(batch)
  res.json({ ok: true, files: batch.files.length })
}

/** Thrown inside the body generator when a body grows past its declared size. */
class TooLargeError extends Error {}
/** Thrown when a body ends before its declared size (connection lost). */
class TooShortError extends Error {}

type ForwardResult =
  | { ok: true, status: 'created' | 'duplicate', bytes: number }
  | { ok: false, status: number }

/** Read the first bytes of a stream and hand back the rest as a continuation. */
async function readHead (source: AsyncIterator<Buffer>, bytes: number): Promise<{ head: Buffer, done: boolean }> {
  const chunks: Buffer[] = []
  let length = 0
  while (length < bytes) {
    const next = await source.next()
    if (next.done) return { head: Buffer.concat(chunks), done: true }
    chunks.push(next.value)
    length += next.value.length
  }
  return { head: Buffer.concat(chunks), done: false }
}

/**
 * Stream one file to Immich as the inbox link. Only the two timestamps and
 * the file are sent, so fields a guest could abuse (visibility, live photo
 * links, sidecars) never reach Immich.
 */
async function forwardToImmich (inbox: PortalLink, file: {
  filename: string
  mimeType: string
  createdAt: string
  head: Buffer
  rest: AsyncIterator<Buffer>
  restDone: boolean
  declared: number
}, signal: AbortSignal): Promise<ForwardResult> {
  const boundary = '----EventGalleryUpload' + crypto.randomBytes(16).toString('hex')
  const counter = { bytes: 0 }
  const part = (headers: string) => Buffer.from(`--${boundary}\r\n${headers}\r\n\r\n`)

  async function * generate () {
    for (const name of ['fileCreatedAt', 'fileModifiedAt']) {
      yield part(`Content-Disposition: form-data; name="${name}"`)
      yield Buffer.from(file.createdAt + '\r\n')
    }
    yield part(`Content-Disposition: form-data; name="assetData"; filename="${file.filename}"\r\n` +
      `Content-Type: ${file.mimeType}`)
    counter.bytes += file.head.length
    if (counter.bytes > file.declared) throw new TooLargeError()
    yield file.head
    if (!file.restDone) {
      for (;;) {
        const next = await file.rest.next()
        if (next.done) break
        counter.bytes += next.value.length
        if (counter.bytes > file.declared) throw new TooLargeError()
        yield next.value
      }
    }
    // Shorter than declared: the guest's connection broke off. Leave the
    // multipart body unfinished, so Immich drops the cut file.
    if (counter.bytes < file.declared) throw new TooShortError()
    yield Buffer.from(`\r\n--${boundary}--\r\n`)
  }

  let res: globalThis.Response
  try {
    res = await fetch(buildUrl(apiUrl() + '/assets', { key: inbox.key }), {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        ...(await authHeaders(KeyType.key, inbox.key, inbox.password ?? undefined))
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      body: Readable.toWeb(Readable.from(generate())) as any,
      duplex: 'half',
      signal
    } as RequestInit)
  } catch (e) {
    if (causedBy(e, TooLargeError)) return { ok: false, status: 413 }
    if (causedBy(e, TooShortError) || signal.aborted) return { ok: false, status: 499 }
    log.warn('Upload to Immich failed for ' + file.filename + ': ' + (e instanceof Error ? e.message : String(e)))
    return { ok: false, status: 502 }
  }
  const answer = await res.json().catch(() => null) as { status?: string, message?: string } | null
  if (res.status === 200 || res.status === 201) {
    return { ok: true, status: answer?.status === 'duplicate' ? 'duplicate' : 'created', bytes: counter.bytes }
  }
  log.warn('Immich refused upload ' + file.filename + ' with status ' + res.status + (answer?.message ? ': ' + answer.message : ''))
  return { ok: false, status: res.status === 400 ? 415 : 502 }
}

function causedBy (e: unknown, type: new () => Error): boolean {
  let current: unknown = e
  while (current instanceof Error) {
    if (current instanceof type) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function abortOnClose (res: Response): AbortSignal {
  const controller = new AbortController()
  res.once('close', () => { if (!res.writableFinished) controller.abort() })
  return controller.signal
}

/**
 * [ROUTE] POST /share/:key/upload/:batch?name=IMG_0042.jpg&created=<ISO>
 * with the raw file as the body. The share is already resolved and unlocked
 * by the caller.
 */
export async function handleUploadFile (req: Request, res: Response) {
  res.header('Cache-Control', 'no-store')
  const m = messages(res)
  const batch = findBatch(req)
  if (!batch || !sameOrigin(req)) {
    refuse(res, 404, m.errorUnavailable)
    return
  }
  const target = await uploadTarget(batch.shareKey)
  if (!target) {
    refuse(res, 404, m.errorUnavailable)
    return
  }
  // Sent or on their way; a failed file may be tried again, but not endlessly
  if (batch.accepted >= batch.announced || batch.failed >= 2 * batch.announced + 5) {
    refuse(res, 400, m.errorTooMany(MAX_FILES_PER_BATCH))
    return
  }

  const original = text(req.query.name, 200).replace(/[/\\]/g, '_')
  const ext = fileExtension(original)
  const kind = kindOf(original)
  if (!kind) {
    refuse(res, 415, m.errorType)
    return
  }
  const header = req.headers['content-length'] || ''
  const declared = /^\d+$/.test(header) ? Number(header) : NaN
  if (!Number.isFinite(declared)) {
    refuse(res, 411, m.errorFailed)
    return
  }
  if (declared < SNIFF_BYTES) {
    refuse(res, 400, m.errorFailed)
    return
  }
  if (declared > maxBytes(kind)) {
    refuse(res, 413, m.errorTooLarge(Math.round(maxBytes(kind) / MB)))
    return
  }

  const release = parallel.acquire(batch.guest)
  if (!release) {
    res.set('Retry-After', '5')
    refuse(res, 429, m.errorBusy)
    return
  }
  const reserved = budget.reserve(batch.guest, declared)
  if (!reserved.ok) {
    release()
    refuse(res, 429, reserved.scope === 'guest' ? m.errorGuestLimit : m.errorDayLimit)
    return
  }

  batch.accepted += 1
  batch.active += 1
  touch(batch)
  let result: ForwardResult = { ok: false, status: 502 }
  try {
    const body = req.pipe(createIdleTimeoutStream(BODY_IDLE_MS))
    body.on('error', () => undefined)
    req.on('error', () => body.destroy())
    const source = body[Symbol.asyncIterator]() as AsyncIterator<Buffer>
    const { head, done } = await readHead(source, SNIFF_BYTES)
    if (!sniffMatches(ext, head)) {
      log('Portal: upload ' + original + ' from ' + batch.guest + ' does not look like a .' + ext + ' file')
      result = { ok: false, status: 415 }
    } else {
      result = await forwardToImmich(target.inbox, {
        filename: storedFilename(batch.albumTitle, batch.name, original),
        mimeType: MIME[ext] || 'application/octet-stream',
        createdAt: uploadTimestamp(req.query.created),
        head,
        rest: source,
        restDone: done,
        declared
      }, abortOnClose(res))
    }
  } catch (e) {
    log.warn('Upload ' + original + ' failed: ' + (e instanceof Error ? e.message : String(e)))
    result = { ok: false, status: 400 }
  } finally {
    release()
    batch.active -= 1
  }

  if (result.ok) {
    batch.files.push({ original, stored: storedFilename(batch.albumTitle, batch.name, original), size: result.bytes, status: result.status })
    res.json({ status: result.status })
  } else {
    reserved.release()
    batch.accepted -= 1
    batch.failed += 1
    // 499: the guest hung up, nobody is left to answer
    if (!res.headersSent && !res.destroyed) {
      refuse(res, result.status, result.status === 415 ? m.errorType : result.status === 413 ? m.errorTooLarge(Math.round(maxBytes(kind) / MB)) : m.errorFailed)
    }
  }
  if (batch.finishRequested && batch.active === 0) await closeBatch(batch)
}

/** A guest-supplied timestamp, or now. Immich prefers the date in the file's EXIF data anyway. */
export function uploadTimestamp (raw: unknown): string {
  const parsed = typeof raw === 'string' && raw.length <= 40 ? dayjs(raw) : undefined
  const value = parsed?.isValid() && parsed.year() > 1900 && parsed.isBefore(dayjs().add(1, 'day')) ? parsed : dayjs()
  return value.toISOString()
}
