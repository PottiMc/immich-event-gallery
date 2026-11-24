#!/usr/bin/env node
/*
 * Prepares the local Immich from dev/docker-compose.yml for testing the
 * portal. Safe to run again: it reuses what already exists.
 *
 * - Immich admin admin@example.com / eg-dev-admin
 * - API key with only sharedLink.read for the portal
 * - Album "Weinwanderung Mosel" with sample photos and two shares:
 *     weinwanderung-4827         view only
 *     weinwanderung-4827-upload  view + "Add photos"
 * - Album "Sommerfest" with sample photos and only an upload share
 *   (sommerfest-5150-upload), so "Share album" is hidden there
 * - Album "Gäste-Uploads", shared with uploads allowed: the inbox
 * - dev/.env.dev for the portal and dev/data/settings.json with the inbox set
 *
 * Sample photos come from picsum.photos (Unsplash photos).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEV = dirname(fileURLToPath(import.meta.url))
const DATA = join(DEV, 'data')
const ENV_FILE = join(DEV, '.env.dev')
const STATE_FILE = join(DATA, 'dev-state.json')
const IMMICH = 'http://localhost:2285'
const ADMIN = { email: 'admin@example.com', password: 'eg-dev-admin', name: 'Admin' }

const EVENTS = [
  {
    album: 'Weinwanderung Mosel',
    photos: 12,
    day: '2026-11-14T13:00:00',
    shares: [
      { password: 'weinwanderung-4827', allowUpload: false },
      { password: 'weinwanderung-4827-upload', allowUpload: true }
    ]
  },
  {
    album: 'Sommerfest',
    photos: 6,
    day: '2026-07-18T17:00:00',
    shares: [{ password: 'sommerfest-5150-upload', allowUpload: true }]
  }
]
const INBOX_ALBUM = 'Gäste-Uploads'

const log = (...args) => console.log('[setup]', ...args)

async function api (path, { method = 'GET', token, apiKey, body, form } = {}) {
  const headers = { Accept: 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  if (apiKey) headers['x-api-key'] = apiKey
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(IMMICH + '/api' + path, {
    method,
    headers,
    body: form || (body !== undefined ? JSON.stringify(body) : undefined)
  })
  const text = await res.text()
  let data
  try { data = text ? JSON.parse(text) : undefined } catch { data = text }
  return { status: res.status, data }
}

async function waitForImmich () {
  log('Waiting for Immich at ' + IMMICH + ' ...')
  const until = Date.now() + 5 * 60_000
  while (Date.now() < until) {
    try {
      const res = await fetch(IMMICH + '/api/server/ping')
      if (res.ok) return
    } catch { }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw new Error('Immich did not start within 5 minutes (docker compose -f dev/docker-compose.yml logs immich-server)')
}

function readEnv () {
  const env = {}
  if (!existsSync(ENV_FILE)) return env
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z_]+)=(.*)$/)
    if (match) env[match[1]] = match[2]
  }
  return env
}

function readJson (file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} }
}

async function login () {
  const signUp = await api('/auth/admin-sign-up', { method: 'POST', body: ADMIN })
  if (signUp.status === 201) log('Created the Immich admin ' + ADMIN.email)
  const res = await api('/auth/login', { method: 'POST', body: { email: ADMIN.email, password: ADMIN.password } })
  if (res.status !== 201 || !res.data?.accessToken) {
    throw new Error('Immich login failed (' + res.status + '): ' + JSON.stringify(res.data))
  }
  return res.data.accessToken
}

async function apiKey (token, existing) {
  if (existing && (await api('/shared-links', { apiKey: existing })).status === 200) return existing
  const res = await api('/api-keys', { method: 'POST', token, body: { name: 'portal (local test)', permissions: ['sharedLink.read'] } })
  if (res.status !== 201 || !res.data?.secret) throw new Error('Could not create an API key: ' + JSON.stringify(res.data))
  log('Created an API key with only sharedLink.read')
  return res.data.secret
}

async function album (token, name) {
  const list = await api('/albums', { token })
  const found = Array.isArray(list.data) ? list.data.find(a => a.albumName === name) : undefined
  if (found) return found.id
  const res = await api('/albums', { method: 'POST', token, body: { albumName: name } })
  if (res.status !== 201) throw new Error('Could not create album ' + name + ': ' + JSON.stringify(res.data))
  log('Created album ' + name)
  return res.data.id
}

async function uploadPhoto (token, seed, filename, date) {
  const image = await fetch(`https://picsum.photos/seed/${seed}/1600/1067`)
  if (!image.ok) throw new Error('Could not download a sample photo from picsum.photos (' + image.status + ')')
  const bytes = Buffer.from(await image.arrayBuffer())
  const send = async (extra) => {
    const form = new FormData()
    form.append('fileCreatedAt', date)
    form.append('fileModifiedAt', date)
    for (const [key, value] of Object.entries(extra)) form.append(key, value)
    form.append('assetData', new Blob([bytes], { type: 'image/jpeg' }), filename)
    return api('/assets', { method: 'POST', token, form })
  }
  let res = await send({})
  // Older Immich versions want a device id
  if (res.status === 400) res = await send({ deviceAssetId: seed, deviceId: 'eg-dev-setup' })
  if (res.status !== 201 && res.status !== 200) throw new Error('Upload of ' + filename + ' failed: ' + JSON.stringify(res.data))
  return res.data.id
}

async function fillAlbum (token, albumId, event, state) {
  if (state.filled?.[albumId]) return
  log(`Uploading ${event.photos} sample photos to "${event.album}" ...`)
  const ids = []
  for (let n = 1; n <= event.photos; n++) {
    const date = new Date(new Date(event.day + 'Z').getTime() + n * 7 * 60_000).toISOString()
    const seed = 'eg-dev-' + event.album.toLowerCase().replace(/[^a-z]+/g, '-') + '-' + n
    ids.push(await uploadPhoto(token, seed, `IMG_${String(1000 + n)}.jpg`, date))
  }
  const res = await api(`/albums/${albumId}/assets`, { method: 'PUT', token, body: { ids } })
  if (res.status !== 200) throw new Error('Could not add the photos to ' + event.album + ': ' + JSON.stringify(res.data))
  state.filled = { ...state.filled, [albumId]: true }
}

async function share (token, links, albumId, description, password, allowUpload) {
  const found = links.find(l => l.album?.id === albumId && !!l.allowUpload === allowUpload && l.password === password)
  if (found) return found
  const res = await api('/shared-links', {
    method: 'POST',
    token,
    body: { type: 'ALBUM', albumId, password, allowUpload, allowDownload: true, showMetadata: true, description }
  })
  if (res.status !== 201) throw new Error('Could not share ' + description + ': ' + JSON.stringify(res.data))
  log(`Shared "${description}" with password ${password}` + (allowUpload ? ' (uploads allowed)' : ''))
  return res.data
}

async function main () {
  await waitForImmich()
  mkdirSync(DATA, { recursive: true })
  const env = readEnv()
  const state = readJson(STATE_FILE)
  const token = await login()
  const key = await apiKey(token, env.IMMICH_API_KEY)
  const links = (await api('/shared-links', { token })).data || []

  for (const event of EVENTS) {
    const albumId = await album(token, event.album)
    await fillAlbum(token, albumId, event, state)
    for (const s of event.shares) await share(token, links, albumId, event.album, s.password, s.allowUpload)
  }
  const inboxAlbumId = await album(token, INBOX_ALBUM)
  const existingInbox = links.find(l => l.album?.id === inboxAlbumId && l.allowUpload)
  const inbox = existingInbox || await share(token, links, inboxAlbumId, INBOX_ALBUM, randomBytes(18).toString('base64url'), true)
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n')

  // The inbox is set as if chosen on the admin page
  const settingsFile = join(DATA, 'settings.json')
  const settings = readJson(settingsFile)
  writeFileSync(settingsFile, JSON.stringify({ ...settings, uploadInboxId: inbox.id }, null, 2) + '\n')

  const values = {
    IMMICH_URL: IMMICH,
    IMMICH_API_KEY: key,
    IMMICH_ADMIN_URL: IMMICH,
    PORTAL_SECRET: env.PORTAL_SECRET || randomBytes(32).toString('base64url'),
    PUBLIC_BASE_URL: 'http://localhost:3200',
    IPP_PORT: '3200',
    PORTAL_ADMIN_PORT: '3201',
    PORTAL_ADMIN_PASSWORD: 'eg-dev-admin',
    DATA_DIR: DATA,
    SMTP_HOST: 'localhost',
    SMTP_PORT: '1025',
    SMTP_SECURITY: 'none',
    SMTP_FROM: 'Bilder-Portal <portal@example.com>',
    UPLOAD_NOTIFY_TO: 'betreiber@example.com',
    REMOVAL_REQUEST_TO: 'betreiber@example.com',
    REMOVAL_REQUEST_LANG: 'de',
    NODE_ENV: 'development'
  }
  writeFileSync(ENV_FILE, '# Written by dev/setup.mjs - local test values only\n' +
    Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  log('Done. Settings for the portal are in dev/.env.dev')
}

main().catch(e => {
  console.error('[setup] ' + (e instanceof Error ? e.message : String(e)))
  process.exit(1)
})
