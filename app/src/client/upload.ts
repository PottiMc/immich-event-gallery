// Portal: "Add photos" dialog. The guest enters name and e-mail address and
// picks files; the page opens a batch (POST /share/<key>/upload), sends each
// file as its own request with the raw file as the body (two at a time, with
// progress), and closes the batch so the operator gets one e-mail. The files
// land in the inbox share, never directly in the album - see portal/upload.ts.

import { msg } from './i18n.js'

type RowState = 'waiting' | 'sending' | 'done' | 'duplicate' | 'failed' | 'skipped'

interface Row {
  file: File
  li: HTMLLIElement
  status: HTMLElement
  bar: HTMLElement
  state: RowState
  error?: string
}

const PARALLEL = 2
const ATTEMPTS = 3

export function initUploads () {
  const openBtn = document.getElementById('eg-upload-open')
  const dialog = document.getElementById('eg-upload-dialog') as HTMLDialogElement | null
  const form = document.getElementById('eg-upload-form') as HTMLFormElement | null
  const input = document.getElementById('eg-upload-files') as HTMLInputElement | null
  const list = document.getElementById('eg-upload-list')
  const done = document.getElementById('eg-upload-done')
  const countEl = document.getElementById('eg-upload-count')
  const submitBtn = document.getElementById('eg-upload-submit') as HTMLButtonElement | null
  const errorEl = document.getElementById('eg-upload-error')
  const summary = document.getElementById('eg-upload-summary')
  if (!openBtn || !dialog || !form || !input || !list || !done || !countEl || !submitBtn || !errorEl || !summary) return

  const endpoint = dialog.dataset.endpoint || ''
  const max = Number(dialog.dataset.max) || 50
  const maxPhoto = Number(dialog.dataset.maxPhoto) || 0
  const maxVideo = Number(dialog.dataset.maxVideo) || 0
  const photoExt = new Set((dialog.dataset.photoExt || '').split(','))
  const videoExt = new Set((dialog.dataset.videoExt || '').split(','))
  let rows: Row[] = []
  let busy = false
  // The list sits under the file picker; after sending it moves under the thank-you text
  const listHome = { parent: list.parentNode!, next: list.nextSibling }

  const extension = (name: string) => (name.match(/\.([A-Za-z0-9]{1,5})$/)?.[1] || '').toLowerCase()
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024))

  /** Why a file is skipped before sending, or undefined when it may go. */
  function skipReason (file: File): string | undefined {
    const ext = extension(file.name)
    const limit = photoExt.has(ext) ? maxPhoto : videoExt.has(ext) ? maxVideo : 0
    if (!limit) return msg.uploadSkipType
    if (file.size > limit) return msg.uploadSkipSize(mb(limit))
    return undefined
  }

  function setRow (row: Row, state: RowState, text: string, progress?: number) {
    row.state = state
    row.li.dataset.state = state
    row.status.textContent = text
    row.bar.style.width = progress === undefined ? '0' : Math.round(progress * 100) + '%'
    row.bar.parentElement!.hidden = progress === undefined
  }

  function buildRows () {
    list!.textContent = ''
    rows = Array.from(input!.files || []).map(file => {
      const li = document.createElement('li')
      const name = document.createElement('span')
      name.className = 'eg-upload-name'
      name.textContent = file.name
      const status = document.createElement('span')
      status.className = 'eg-upload-status'
      const track = document.createElement('span')
      track.className = 'eg-upload-track'
      const bar = document.createElement('span')
      bar.className = 'eg-upload-bar'
      track.appendChild(bar)
      li.append(name, status, track)
      list!.appendChild(li)
      const row: Row = { file, li, status, bar, state: 'waiting' }
      const reason = skipReason(file)
      if (reason) setRow(row, 'skipped', reason)
      else setRow(row, 'waiting', '')
      return row
    })
    list!.hidden = rows.length === 0
    const ready = rows.filter(r => r.state !== 'skipped').length
    countEl!.textContent = rows.length ? msg.uploadSelected(ready) : ''
  }

  function showError (text: string) {
    errorEl!.textContent = text
    errorEl!.hidden = false
  }

  function setBusy (value: boolean) {
    busy = value
    submitBtn!.disabled = value
    form!.querySelectorAll('input').forEach(el => { (el as HTMLInputElement).disabled = value })
  }

  function reset () {
    listHome.parent.insertBefore(list!, listHome.next)
    form!.reset()
    rows = []
    list!.textContent = ''
    list!.hidden = true
    countEl!.textContent = ''
    errorEl!.hidden = true
    form!.hidden = false
    done!.hidden = true
  }

  async function postJson (url: string, body: unknown): Promise<{ status: number, data: Record<string, unknown> }> {
    try {
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
      return { status: res.status, data: await res.json().catch(() => ({})) }
    } catch (e) {
      return { status: 0, data: {} }
    }
  }

  /** One file as one request, with upload progress. */
  function sendOnce (url: string, row: Row): Promise<{ status: number, data: Record<string, unknown>, retryAfter: number }> {
    return new Promise(resolve => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', url)
      xhr.setRequestHeader('Content-Type', row.file.type || 'application/octet-stream')
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) setRow(row, 'sending', Math.round(e.loaded / e.total * 100) + ' %', e.loaded / e.total)
      }
      xhr.onload = () => {
        let data: Record<string, unknown> = {}
        try { data = JSON.parse(xhr.responseText) } catch (e) { }
        resolve({ status: xhr.status, data, retryAfter: Number(xhr.getResponseHeader('Retry-After')) || 0 })
      }
      xhr.onerror = () => resolve({ status: 0, data: {}, retryAfter: 0 })
      xhr.send(row.file)
    })
  }

  async function sendFile (batchUrl: string, row: Row) {
    const created = new Date(row.file.lastModified || Date.now()).toISOString()
    const url = batchUrl + '?' + new URLSearchParams({ name: row.file.name, created }).toString()
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      setRow(row, 'sending', '0 %', 0)
      const result = await sendOnce(url, row)
      if (result.status === 200) {
        const duplicate = result.data.status === 'duplicate'
        setRow(row, duplicate ? 'duplicate' : 'done', duplicate ? msg.uploadDuplicate : msg.uploadDone)
        return
      }
      // Busy or the connection dropped: wait a moment and try again
      const retry = result.status === 0 || (result.status === 429 && result.retryAfter > 0)
      if (!retry || attempt === ATTEMPTS) {
        row.error = typeof result.data.error === 'string' ? result.data.error : msg.uploadFailed
        setRow(row, 'failed', row.error)
        return
      }
      setRow(row, 'waiting', msg.uploadWaiting)
      await new Promise(resolve => setTimeout(resolve, Math.min(result.retryAfter || 3, 30) * 1000 * attempt))
    }
  }

  openBtn.addEventListener('click', () => {
    if (!done.hidden) reset()
    errorEl.hidden = true
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
  })
  // Esc and backdrop clicks do nothing while files are on their way
  dialog.addEventListener('cancel', (e) => { if (busy) e.preventDefault() })
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog && !busy) dialog.close()
  })
  dialog.querySelector('.eg-dialog-close')?.addEventListener('click', (e) => {
    if (busy && !window.confirm(msg.uploadLeave)) e.preventDefault()
  })
  window.addEventListener('beforeunload', (e) => {
    if (!busy) return
    e.preventDefault()
    e.returnValue = ''
  })
  input.addEventListener('change', () => {
    errorEl.hidden = true
    buildRows()
  })
  document.getElementById('eg-upload-more')?.addEventListener('click', reset)
  document.getElementById('eg-upload-close')?.addEventListener('click', () => dialog.close())

  // Only runs once the browser's own checks (required, minlength, email) pass
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    errorEl.hidden = true
    const ready = rows.filter(row => row.state !== 'skipped')
    if (!rows.length) return showError(msg.uploadChooseFirst)
    if (!ready.length) return showError(msg.uploadSkipType)
    if (ready.length > max) return showError(msg.uploadTooMany(max))

    const data = new FormData(form)
    setBusy(true)
    try {
      const started = await postJson(endpoint, { name: data.get('name'), email: data.get('email'), count: ready.length })
      const id = typeof started.data.id === 'string' ? started.data.id : ''
      if (started.status !== 200 || !id) {
        showError(typeof started.data.error === 'string' ? started.data.error : msg.removalFailed)
        return
      }
      const batchUrl = endpoint + '/' + encodeURIComponent(id)
      ready.forEach(row => setRow(row, 'waiting', msg.uploadWaiting))
      const queue = [...ready]
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let row = queue.shift(); row; row = queue.shift()) await sendFile(batchUrl, row)
      }))
      await postJson(batchUrl + '/finish', {})

      const sent = ready.filter(row => row.state === 'done' || row.state === 'duplicate').length
      if (!sent) {
        showError(ready.find(row => row.error)?.error || msg.removalFailed)
        return
      }
      summary.textContent = msg.uploadSummary(sent, rows.length)
      summary.after(list)
      form.hidden = true
      done.hidden = false
      dialog.scrollTop = 0
    } finally {
      setBusy(false)
    }
  })
}
