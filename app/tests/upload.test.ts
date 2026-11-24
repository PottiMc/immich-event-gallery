import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import http from 'http'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AddressInfo } from 'net'
import express from 'express'
import { h } from 'preact'
import {
  DailyBudget,
  handleUploadFile,
  handleUploadFinish,
  handleUploadStart,
  isInboxKey,
  kindOf,
  MAX_FILES_PER_BATCH,
  MAX_PHOTO_BYTES,
  ParallelLimit,
  resetUploads,
  sniffMatches,
  storedFilename,
  uploadMail,
  uploadTarget,
  uploadTimestamp,
  viewOnlySibling
} from '../src/portal/upload'
import { matchPassword, PortalLink } from '../src/portal/links'
import { setMailTransport } from '../src/portal/mail'
import { languageMiddleware } from '../src/portal/i18n'
import { loadRuntimeSettings, saveRuntimeSettings } from '../src/portal/runtime-settings'
import { resetBrandingCache } from '../src/portal/branding'
import { Gallery, GalleryProps } from '../src/view/gallery'
import { renderPage } from '../src/view/render'
import { KeyType, SharedLink } from '../src/types'

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 2)])

function link (id: string, extra: Partial<PortalLink> = {}): PortalLink {
  return {
    id,
    key: 'key-' + id,
    slug: null,
    password: 'pass-' + id + '-1234',
    description: null,
    type: 'ALBUM',
    createdAt: '2026-11-01T10:00:00.000Z',
    expiresAt: null,
    allowDownload: true,
    allowUpload: false,
    album: { id: 'album-event', albumName: 'Wine hike' },
    ...extra
  }
}

// The event album with a view-only and an upload share, plus the inbox album
const LINKS: PortalLink[] = [
  link('view', { password: 'riesling-karaffe-4827' }),
  link('upload', { password: 'riesling-karaffe-4827-plus', allowUpload: true, createdAt: '2026-11-02T10:00:00.000Z' }),
  link('inbox', { password: 'inbox-secret-9999', allowUpload: true, album: { id: 'album-inbox', albumName: 'Guest uploads' } }),
  link('other', { allowUpload: true, album: { id: 'album-other', albumName: 'Other' } })
]

let dataDir = ''

beforeAll(() => {
  process.env.PORTAL_SECRET = 'test-secret-test-secret-test-secret-123'
  process.env.BRANDING_DIR = 'tests/no-branding'
  dataDir = mkdtempSync(join(tmpdir(), 'eg-upload-'))
  process.env.DATA_DIR = dataDir
  loadRuntimeSettings()
  resetBrandingCache()
})

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true })
  delete process.env.DATA_DIR
})

describe('file checks', () => {
  it('knows photos and videos by their extension', () => {
    expect(kindOf('IMG_0001.JPG')).toBe('photo')
    expect(kindOf('IMG_0001.heic')).toBe('photo')
    expect(kindOf('clip.MOV')).toBe('video')
    expect(kindOf('drawing.svg')).toBeUndefined()
    expect(kindOf('archive.zip')).toBeUndefined()
    expect(kindOf('noextension')).toBeUndefined()
  })

  it('checks the first bytes against the extension', () => {
    expect(sniffMatches('jpg', JPEG)).toBe(true)
    expect(sniffMatches('png', PNG)).toBe(true)
    expect(sniffMatches('jpg', PNG)).toBe(false)
    expect(sniffMatches('jpg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'))).toBe(false)
    const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic')])
    expect(sniffMatches('heic', ftyp)).toBe(true)
    expect(sniffMatches('mp4', ftyp)).toBe(true)
    expect(sniffMatches('mov', Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('wide0000')]))).toBe(true)
    expect(sniffMatches('webp', Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'))).toBe(true)
  })

  it('names the stored file after album, guest and original name', () => {
    expect(storedFilename('Weinwanderung Mosel 2026', 'Anna Müller', 'IMG_0042.HEIC'))
      .toBe('weinwanderung-mosel-2026--anna-mueller--IMG_0042.heic')
    expect(storedFilename('Fest', '<script>', '../../etc/pass wd".jpg'))
      .toBe('fest--script--etc-pass-wd.jpg')
    expect(storedFilename('', '', '.jpg')).toBe('album--guest--file.jpg')
  })

  it('takes a plausible timestamp, else now', () => {
    expect(uploadTimestamp('2026-09-24T15:32:10.000Z')).toBe('2026-09-24T15:32:10.000Z')
    const now = Date.now()
    for (const value of ['nonsense', '1800-01-01T00:00:00Z', '2999-01-01T00:00:00Z', undefined]) {
      expect(Math.abs(Date.parse(uploadTimestamp(value)) - now)).toBeLessThan(5000)
    }
  })
})

describe('limits', () => {
  it('counts files and bytes per guest and in total, per day', () => {
    let day = '2026-11-23'
    const budget = new DailyBudget({ guestFiles: 2, guestBytes: 100, totalFiles: 2, totalBytes: 1000 }, () => day)
    const first = budget.reserve('a', 40)
    expect(first.ok).toBe(true)
    expect(budget.reserve('a', 70)).toEqual({ ok: false, scope: 'guest' })
    expect(budget.reserve('a', 50).ok).toBe(true)
    expect(budget.reserve('a', 1)).toEqual({ ok: false, scope: 'guest' })
    // A failed file gives its share back
    if (first.ok) first.release()
    expect(budget.reserve('a', 10).ok).toBe(true)
    expect(budget.reserve('b', 10)).toEqual({ ok: false, scope: 'total' })
    day = '2026-11-24'
    expect(budget.reserve('a', 10).ok).toBe(true)
  })

  it('limits requests in flight', () => {
    const limit = new ParallelLimit(2, 3)
    const a1 = limit.acquire('a')
    const a2 = limit.acquire('a')
    expect(limit.acquire('a')).toBeUndefined()
    expect(limit.acquire('b')).toBeDefined()
    expect(limit.acquire('c')).toBeUndefined()
    a1?.()
    a1?.()
    expect(limit.acquire('c')).toBeDefined()
    a2?.()
  })
})

describe('share roles', () => {
  beforeEach(() => {
    saveRuntimeSettings({ uploadInboxId: 'inbox' })
  })
  afterEach(() => {
    saveRuntimeSettings({ uploadInboxId: '' })
  })

  it('passes on the newest view-only share of the same album', () => {
    const upload = LINKS[1]
    expect(viewOnlySibling(LINKS, upload)?.id).toBe('view')
    const newer = link('view2', { createdAt: '2026-11-05T10:00:00.000Z' })
    const expired = link('view3', { createdAt: '2026-11-06T10:00:00.000Z', expiresAt: '2020-01-01T00:00:00.000Z' })
    const open = link('view4', { createdAt: '2026-11-07T10:00:00.000Z', password: null })
    expect(viewOnlySibling([...LINKS, newer, expired, open], upload)?.id).toBe('view2')
    expect(viewOnlySibling(LINKS.filter(l => l.id !== 'view'), upload)).toBeUndefined()
  })

  it('keeps the inbox away from the password field', () => {
    expect(matchPassword(LINKS, 'inbox-secret-9999')).toBeUndefined()
    expect(matchPassword(LINKS, 'Riesling Karaffe 4827')?.id).toBe('view')
    expect(matchPassword(LINKS, 'riesling-karaffe-4827-plus')?.id).toBe('upload')
    saveRuntimeSettings({ uploadInboxId: '' })
    expect(matchPassword(LINKS, 'inbox-secret-9999')?.id).toBe('inbox')
  })

  it('writes one e-mail per batch with a link to the inbox', () => {
    process.env.IMMICH_ADMIN_URL = 'https://immich.example.com/'
    const mail = uploadMail({
      albumTitle: 'Wine hike',
      inboxAlbumId: 'album-inbox',
      name: 'Anna Müller',
      email: 'anna@example.com',
      lang: 'de',
      guest: '203.0.113.7',
      files: [
        { original: 'IMG_1.JPG', stored: 'x', size: 3.2 * 1024 * 1024, status: 'created' },
        { original: 'IMG_2.JPG', stored: 'y', size: 1024 * 1024, status: 'duplicate' }
      ],
      failed: 1,
      startedAt: new Date('2026-11-23T18:00:00Z')
    }, 'de')
    delete process.env.IMMICH_ADMIN_URL
    expect(mail.subject).toBe('Neue Gäste-Fotos: Wine hike (2)')
    expect(mail.text).toContain('Name: Anna Müller')
    expect(mail.text).toContain('E-Mail: anna@example.com')
    expect(mail.text).toContain('• IMG_1.JPG (3,2 MB)')
    expect(mail.text).toContain('IMG_2.JPG (1 MB) – war schon in Immich')
    expect(mail.text).toContain('1 Datei ist nicht angekommen.')
    expect(mail.text).toContain('https://immich.example.com/albums/album-inbox')
  })
})

/*
 * The upload routes against a fake Immich that lists the shares above and
 * takes uploads for the password-protected inbox.
 */
describe('upload routes', () => {
  let immich: http.Server
  let app: http.Server
  let base = ''
  const uploads: Array<{ url: string, cookie: string, body: Buffer }> = []
  const sent: Array<Record<string, unknown>> = []
  let immichStatus = 201

  const guestShare: SharedLink = {
    id: 'upload',
    key: 'key-upload',
    keyType: KeyType.key,
    type: 'ALBUM',
    description: 'Wine hike',
    assets: [],
    album: { id: 'album-event', albumName: 'Wine hike' },
    expiresAt: null
  }

  beforeAll(async () => {
    immich = http.createServer((req, res) => {
      const url = req.url || ''
      if (url === '/api/shared-links' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(LINKS))
      } else if (url === '/api/shared-links/login?key=key-inbox' && req.method === 'POST') {
        let body = ''
        req.on('data', c => { body += c })
        req.on('end', () => {
          if (JSON.parse(body).password !== 'inbox-secret-9999') {
            res.statusCode = 401
            res.end('{}')
            return
          }
          res.statusCode = 201
          res.setHeader('Set-Cookie', 'immich_shared_link_token=inbox-token; Path=/; HttpOnly')
          res.end('{}')
        })
      } else if (url.startsWith('/api/assets?') && req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', c => chunks.push(c))
        req.on('end', () => {
          uploads.push({ url, cookie: String(req.headers.cookie || ''), body: Buffer.concat(chunks) })
          res.statusCode = immichStatus
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ id: 'asset-' + uploads.length, status: 'created' }))
        })
      } else {
        res.statusCode = 404
        res.end()
      }
    })
    await new Promise<void>(resolve => immich.listen(0, '127.0.0.1', resolve))
    process.env.IMMICH_URL = 'http://127.0.0.1:' + (immich.address() as AddressInfo).port
    process.env.IMMICH_API_KEY = 'test-api-key'

    const server = express()
    server.use(express.json())
    server.use(languageMiddleware)
    // The real routes resolve and unlock the share first (index.ts)
    server.post('/share/:key/upload', (req, res, next) => {
      handleUploadStart(req, res, { ...guestShare, key: req.params.key }).catch(next)
    })
    server.post('/share/:key/upload/:batch/finish', (req, res, next) => { handleUploadFinish(req, res).catch(next) })
    server.post('/share/:key/upload/:batch', (req, res, next) => { handleUploadFile(req, res).catch(next) })
    app = server.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => app.once('listening', resolve))
    base = 'http://127.0.0.1:' + (app.address() as AddressInfo).port
  })

  afterAll(() => {
    immich.close()
    app.close()
    delete process.env.IMMICH_URL
    delete process.env.IMMICH_API_KEY
  })

  beforeEach(() => {
    process.env.SMTP_HOST = 'smtp.example.com'
    process.env.SMTP_FROM = 'portal@example.com'
    process.env.UPLOAD_NOTIFY_TO = 'owner@example.com'
    saveRuntimeSettings({ uploadInboxId: 'inbox' })
    resetUploads()
    uploads.length = 0
    sent.length = 0
    immichStatus = 201
    setMailTransport({ sendMail: async (mail: Record<string, unknown>) => { sent.push(mail); return {} } } as never)
  })

  afterEach(() => {
    for (const key of ['SMTP_HOST', 'SMTP_FROM', 'UPLOAD_NOTIFY_TO']) delete process.env[key]
    saveRuntimeSettings({ uploadInboxId: '' })
    setMailTransport(undefined)
  })

  function start (key = 'key-upload', body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    return fetch(`${base}/share/${key}/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en', ...headers },
      body: JSON.stringify({ name: 'Anna Müller', email: 'anna@example.com', count: 2, ...body })
    })
  }

  function file (batch: string, name: string, data: Buffer, key = 'key-upload') {
    return fetch(`${base}/share/${key}/upload/${batch}?` + new URLSearchParams({ name, created: '2026-09-24T15:32:10.000Z' }), {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', 'Accept-Language': 'en' },
      body: data
    })
  }

  function finish (batch: string, key = 'key-upload') {
    return fetch(`${base}/share/${key}/upload/${batch}/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })
  }

  it('knows which shares take uploads', async () => {
    expect(await uploadTarget('key-upload')).toMatchObject({ guest: { id: 'upload' }, inbox: { id: 'inbox' } })
    expect(await uploadTarget('key-view')).toBeUndefined()
    expect(await uploadTarget('key-inbox')).toBeUndefined()
    expect(await isInboxKey('key-inbox')).toBe(true)
    expect(await isInboxKey('key-upload')).toBe(false)
    delete process.env.SMTP_HOST
    expect(await uploadTarget('key-upload')).toBeUndefined()
  })

  it('streams the files into the inbox and mails the operator once', async () => {
    const started = await start()
    expect(started.status).toBe(200)
    const { id } = await started.json() as { id: string }
    expect(id).toMatch(/^[0-9a-f]{32}$/)

    const one = await file(id, 'IMG_0001.JPG', JPEG)
    expect(one.status).toBe(200)
    expect(await one.json()).toEqual({ status: 'created' })
    expect((await file(id, 'IMG_0002.jpeg', JPEG)).status).toBe(200)
    expect(sent).toHaveLength(0)

    const finished = await finish(id)
    expect(await finished.json()).toEqual({ ok: true, files: 2 })

    expect(uploads).toHaveLength(2)
    expect(uploads[0].url).toBe('/api/assets?key=key-inbox')
    expect(uploads[0].cookie).toBe('immich_shared_link_token=inbox-token')
    const body = uploads[0].body.toString('latin1')
    expect(body).toContain('filename="wine-hike--anna-mueller--IMG_0001.jpg"')
    expect(body).toContain('Content-Type: image/jpeg')
    expect(body).toContain('name="fileCreatedAt"\r\n\r\n2026-09-24T15:32:10.000Z')
    expect(uploads[0].body.includes(JPEG)).toBe(true)

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'owner@example.com', replyTo: 'anna@example.com' })
    expect(String(sent[0].subject)).toContain('Wine hike (2)')
    // The batch is closed
    expect((await file(id, 'IMG_0003.jpg', JPEG)).status).toBe(404)
  })

  it('refuses shares without uploads, bad contact details and cross-site requests', async () => {
    expect((await start('key-view')).status).toBe(404)
    expect((await start('key-upload', { email: 'not-an-email' })).status).toBe(400)
    expect((await start('key-upload', { name: 'A' })).status).toBe(400)
    expect((await start('key-upload', { count: MAX_FILES_PER_BATCH + 1 })).status).toBe(400)
    expect((await start('key-upload', {}, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(400)
  })

  it('refuses files that are not what they claim, too large, or too many', async () => {
    const { id } = await (await start('key-upload', { count: 1 })).json() as { id: string }
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const fake = await file(id, 'photo.jpg', svg)
    expect(fake.status).toBe(415)
    expect((await file(id, 'notes.txt', JPEG)).status).toBe(415)
    expect(uploads).toHaveLength(0)

    const big = await fetch(`${base}/share/key-upload/upload/${id}?name=big.jpg`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(MAX_PHOTO_BYTES + 1) },
      body: JPEG,
      duplex: 'half'
    } as RequestInit).catch(() => undefined)
    // Either refused with 413 or the connection is cut before the body is sent
    if (big) expect(big.status).toBe(413)

    expect((await file(id, 'IMG_1.jpg', JPEG)).status).toBe(200)
    // One file announced, one sent
    expect((await file(id, 'IMG_2.jpg', JPEG)).status).toBe(400)
    // A batch belongs to its share
    expect((await file(id, 'IMG_3.jpg', JPEG, 'key-other')).status).toBe(404)
    expect((await file('0'.repeat(32), 'IMG_4.jpg', JPEG)).status).toBe(404)
  })

  it('reports Immich refusing a file and sends no mail without files', async () => {
    immichStatus = 400
    const { id } = await (await start('key-upload', { count: 1 })).json() as { id: string }
    expect((await file(id, 'IMG_1.png', PNG)).status).toBe(415)
    await finish(id)
    expect(sent).toHaveLength(0)
  })

  it('limits batches per guest', async () => {
    for (let i = 0; i < 10; i++) expect((await start()).status).toBe(200)
    const blocked = await start()
    expect(blocked.status).toBe(429)
  })
})

describe('gallery', () => {
  const props: GalleryProps = {
    lang: 'de',
    items: [],
    title: 'Wine hike',
    description: '',
    publicBaseUrl: 'https://photos.example.com',
    path: '/share/key-upload',
    showDownloadZip: true,
    showTitle: true,
    lightboxConfig: { showArrows: true, showDownload: true, mobileArrows: false, autoPlayVideos: false },
    metadataConfig: { descriptionInCaption: false, descriptionInSidebar: false, sidebarHasContent: false, locationWebLink: false },
    groupByDate: false,
    portal: {
      accessUrl: '',
      qrSvg: '',
      shareTemplate: '',
      shareUrl: '',
      albumShareText: '',
      removalEnabled: false,
      uploadEnabled: true
    }
  }

  it('shows "Add photos" for upload shares, even in an empty album', () => {
    const page = renderPage(h(Gallery, props))
    expect(page).toContain('id="eg-upload-open"')
    expect(page).toContain('Fotos hinzufügen')
    expect(page).toContain('data-endpoint="/share/key-upload/upload"')
    expect(page).toContain('Bitte schick nur Fotos, die du selbst gemacht hast.')
  })

  it('hides "Share album" when there is no link to pass on', () => {
    const page = renderPage(h(Gallery, props))
    expect(page).not.toContain('id="eg-album-share"')
    expect(page).not.toContain('eg-share-dialog')
    const viewer = renderPage(h(Gallery, {
      ...props,
      portal: { ...props.portal!, accessUrl: 'https://photos.example.com/z/x', qrSvg: '<svg></svg>', uploadEnabled: false }
    }))
    expect(viewer).toContain('id="eg-album-share"')
    expect(viewer).not.toContain('eg-upload')
  })
})
