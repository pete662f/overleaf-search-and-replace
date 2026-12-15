/*
 * Overleaf: download the PDF with review comments
 *
 * Adds a button to the PDF toolbar that downloads the compiled PDF with every
 * open comment from Overleaf's Review panel attached as a PDF comment
 * (a highlight on the text it belongs to, with the whole thread as its note),
 * the way comments look when someone reviews a PDF in Adobe Acrobat.
 *
 * Where each comment goes in the PDF comes from Overleaf's own SyncTeX lookup
 * (the same one behind "go to location in PDF"). Comments whose text can't be
 * found in the PDF are added as notes in the top-left corner of page 1.
 *
 * Needs vendor/pdf-lib.min.js (window.PDFLib) to be loaded first.
 */
(() => {
  'use strict'

  if (window.__overleafPdfComments) return
  window.__overleafPdfComments = true

  const TAG = '[Overleaf PDF comments]'
  const COMPILE_TIMEOUT_MS = 4 * 60 * 1000
  const HIGHLIGHT_COLOR = [1, 0.82, 0.24]
  const QUOTE_MAX = 80

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  // ---------------------------------------------------------------------------
  // Overleaf access
  // ---------------------------------------------------------------------------

  function findReactContext(predicate) {
    const starts = [
      document.querySelector('.cm-content'),
      document.querySelector('[data-file-id]'),
      document.querySelector('.pdf-viewer'),
      document.querySelector('.ide-react-main'),
      document.querySelector('.full-project-search'),
    ].filter(Boolean)
    for (const el of starts) {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'))
      let fiber = key ? el[key] : null
      for (let i = 0; fiber && i < 3000; i++, fiber = fiber.return) {
        const value = fiber.memoizedProps?.value
        if (value && typeof value === 'object') {
          try {
            if (predicate(value)) return value
          } catch {
            /* ignore odd values */
          }
        }
      }
    }
    return null
  }

  const compileContext = () =>
    findReactContext(v => 'pdfFile' in v && 'clsiServerId' in v && 'startCompile' in v)
  const projectContext = () => findReactContext(v => v.project && v.projectId)
  const fileTreeContext = () => findReactContext(v => v.fileTreeData && 'docs' in v)

  function projectId() {
    return (
      document.querySelector('meta[name="ol-project_id"]')?.content ||
      location.pathname.split('/')[2]
    )
  }

  const csrfToken = () => document.querySelector('meta[name="ol-csrfToken"]')?.content || ''

  function projectName() {
    return (
      projectContext()?.project?.name ||
      document.querySelector('meta[name="ol-projectName"]')?.content ||
      'project'
    )
  }

  async function getJSON(url) {
    const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    if (!res.ok) throw new Error(`${url.split('?')[0]} → HTTP ${res.status}`)
    return await res.json()
  }

  async function flushProject() {
    try {
      await fetch(`/project/${projectId()}/flush`, {
        method: 'POST',
        headers: { 'X-Csrf-Token': csrfToken() },
        credentials: 'same-origin',
      })
    } catch {
      /* not fatal */
    }
  }

  async function downloadDoc(docId) {
    const res = await fetch(`/Project/${projectId()}/doc/${docId}/download`, {
      credentials: 'same-origin',
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  }

  function listDocs() {
    const ctx = fileTreeContext()
    if (!ctx) throw new Error("Couldn't read the project's file list.")
    if (Array.isArray(ctx.docs) && ctx.docs[0]?.doc) {
      return ctx.docs.map(({ doc, path }) => ({
        id: doc.id || doc._id,
        path: (path || doc.name).replace(/^\//, ''),
      }))
    }
    const out = []
    const walk = (folder, prefix) => {
      for (const doc of folder.docs || []) out.push({ id: doc._id, path: prefix + doc.name })
      for (const sub of folder.folders || []) walk(sub, prefix + sub.name + '/')
    }
    walk(ctx.fileTreeData, '')
    return out
  }

  /** Makes sure there is an up-to-date PDF, compiling if the project changed since the last compile. */
  async function ensureCompiled(status) {
    let ctx = compileContext()
    if (!ctx) throw new Error("Couldn't find Overleaf's PDF preview.")

    const needsCompile = !ctx.pdfFile?.pdfUrl || ctx.hasChanges || ctx.isPartialPdf
    if (!needsCompile && !ctx.compiling) return ctx

    status('Compiling the PDF first…')
    if (!ctx.compiling) ctx.startCompile()

    const deadline = Date.now() + COMPILE_TIMEOUT_MS
    // wait for the compile to start, then to finish
    for (let i = 0; i < 40 && !compileContext()?.compiling; i++) await sleep(100)
    while (Date.now() < deadline) {
      await sleep(400)
      ctx = compileContext()
      if (ctx && !ctx.compiling) break
    }
    if (!ctx || ctx.compiling) throw new Error('The compile took too long.')
    if (!ctx.pdfFile?.pdfUrl) throw new Error('The project did not compile, so there is no PDF.')
    return ctx
  }

  /** Overleaf passes paths to SyncTeX as "folder/./file.tex" when the main file is in "folder". */
  function synctexPath(path, rootPath) {
    const slash = rootPath ? rootPath.lastIndexOf('/') : -1
    if (slash <= 0) return path
    const dir = rootPath.slice(0, slash)
    return path.startsWith(dir + '/') ? `${dir}/.${path.slice(dir.length)}` : path
  }

  const syncCache = new Map()

  /** SyncTeX: where a source line ends up in the PDF. Cached per file and line. */
  function syncToPdf(ctx, file, line, column) {
    const key = `${file}:${line}`
    if (!syncCache.has(key)) {
      const params = new URLSearchParams({ file, line: String(line), column: String(column) })
      if (ctx.clsiServerId) params.set('clsiserverid', ctx.clsiServerId)
      if (ctx.pdfFile?.editorId) params.set('editorId', ctx.pdfFile.editorId)
      if (ctx.pdfFile?.build) params.set('buildId', ctx.pdfFile.build)
      syncCache.set(
        key,
        getJSON(`/project/${projectId()}/sync/code?${params}`)
          .then(data => cleanBoxes(Array.isArray(data?.pdf) ? data.pdf : []))
          .catch(e => {
            console.warn(TAG, 'sync failed', file, line, e)
            return []
          })
      )
    }
    return syncCache.get(key)
  }

  /** Drops duplicate boxes and keeps only those on the first page reported. */
  function cleanBoxes(boxes) {
    const seen = new Set()
    const out = []
    for (const b of boxes) {
      if (!b || !(b.page >= 1)) continue
      const key = [b.page, b.h, b.v, b.width, b.height].map(n => Math.round(n)).join(',')
      if (seen.has(key)) continue
      seen.add(key)
      out.push(b)
    }
    return out.filter(b => b.page === out[0]?.page)
  }

  // ---------------------------------------------------------------------------
  // Finding the exact words in the PDF (via the PDF Overleaf already shows)
  // ---------------------------------------------------------------------------

  /** pdf.js document of Overleaf's PDF preview, if it is open. */
  function previewPdfDocument() {
    const scan = fiber => {
      let hook = fiber.memoizedState
      for (let i = 0; hook && typeof hook === 'object' && i < 60; i++, hook = hook.next) {
        const s = hook.memoizedState
        for (const cand of [s, s?.current]) {
          try {
            if (cand?.viewer?.pdfDocument) return cand.viewer.pdfDocument
            if (cand?.pdfDocument?.getPage) return cand.pdfDocument
          } catch {
            /* ignore */
          }
        }
      }
      return null
    }
    const els = document.querySelectorAll('.pdfjs-viewer, .pdfjs-viewer *, .pdf-viewer')
    for (const el of [...els].slice(0, 80)) {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'))
      let fiber = key ? el[key] : null
      for (let i = 0; fiber && i < 40; i++, fiber = fiber.return) {
        const doc = scan(fiber)
        if (doc) return doc
      }
    }
    return null
  }

  const ALNUM = /[\p{L}\p{N}]/u

  /** Letters and digits only, lower case: makes PDF text and LaTeX source comparable. */
  function compactChars(str) {
    const out = []
    for (let k = 0; k < str.length; k++) {
      const n = str[k].normalize('NFKC').toLowerCase()
      for (const ch of n) if (ALNUM.test(ch)) out.push({ ch, k })
    }
    return out
  }

  /** Roughly the visible text of a LaTeX snippet. */
  function latexToPlain(src) {
    return src
      .replace(/(^|[^\\])%.*$/gm, '$1') // comments
      .replace(/\\(?:cite|ref|eqref|autoref|cref|Cref|label|pageref|url|href|input|include)\*?(?:\[[^\]]*\])*\{[^}]*\}/g, ' ')
      .replace(/\\[a-zA-Z@]+\*?/g, ' ') // command names (their {arguments} stay)
      .replace(/\\./g, ' ')
  }

  const pageTextCache = new Map()

  async function pageText(pdfDoc, pageNumber) {
    if (!pageTextCache.has(pageNumber)) {
      pageTextCache.set(
        pageNumber,
        (async () => {
          const page = await pdfDoc.getPage(pageNumber)
          const content = await page.getTextContent()
          const chars = []
          content.items.forEach((item, index) => {
            if (!item.str) return
            for (const c of compactChars(item.str)) chars.push({ ch: c.ch, item: index, k: c.k })
          })
          return { items: content.items, chars, text: chars.map(c => c.ch).join(''), view: page.view }
        })().catch(() => null)
      )
    }
    return pageTextCache.get(pageNumber)
  }

  function allIndexes(haystack, needle) {
    const out = []
    if (!needle) return out
    for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) out.push(i)
    return out
  }

  /**
   * Finds the comment's text on the page near where SyncTeX says it is and
   * returns highlight quads (PDF coordinates) for exactly those words.
   */
  function findWords(page, source, boxes) {
    const key = compactChars(latexToPlain(source)).map(c => c.ch).join('')
    if (key.length < 2) return null

    const top = page.view[3] + 10
    const targetY = boxes.length
      ? boxes.reduce((s, b) => s + (top - b.v - b.height / 2), 0) / boxes.length
      : null
    const yOf = idx => page.items[page.chars[idx].item].transform[5]
    const pick = starts => {
      if (!starts.length) return -1
      if (targetY === null) return starts[0]
      let best = -1
      let bestDist = Infinity
      for (const s of starts) {
        const d = Math.abs(yOf(s) - targetY)
        if (d < bestDist) {
          bestDist = d
          best = s
        }
      }
      return bestDist <= 150 ? best : -1
    }

    let start = -1
    let end = -1
    const whole = pick(allIndexes(page.text, key))
    if (whole !== -1) {
      start = whole
      end = whole + key.length
    } else {
      // Source and PDF differ somewhere (e.g. \cite{...} became "[3]"): match both ends.
      for (const n of [40, 24, 12, 6]) {
        if (key.length < n * 2) continue
        const s = pick(allIndexes(page.text, key.slice(0, n)))
        if (s === -1) continue
        const tail = key.slice(-n)
        const area = page.text.slice(s, s + key.length * 2 + 60)
        const t = area.lastIndexOf(tail)
        start = s
        end = t !== -1 ? s + t + n : Math.min(page.text.length, s + key.length)
        break
      }
      if (start === -1) {
        const short = key.slice(0, Math.min(key.length, 24))
        const s = pick(allIndexes(page.text, short))
        if (s !== -1) {
          start = s
          end = Math.min(page.text.length, s + key.length)
        }
      }
    }
    if (start === -1) return null

    // Turn the matched characters into one rectangle per text item, then merge per line.
    const segments = []
    for (let i = start; i < end; i++) {
      const { item, k } = page.chars[i]
      const last = segments[segments.length - 1]
      if (last && last.item === item) last.k1 = k
      else segments.push({ item, k0: k, k1: k })
    }
    const lines = []
    for (const seg of segments) {
      const it = page.items[seg.item]
      const [, , , d, e, f] = it.transform
      const size = it.height || Math.abs(d) || 10
      const len = it.str.length || 1
      const x0 = e + (it.width * seg.k0) / len
      const x1 = e + (it.width * (seg.k1 + 1)) / len
      const yBottom = f - size * 0.22
      const yTop = f + size * 0.82
      const line = lines.find(l => Math.abs(l.base - f) < size * 0.5)
      if (line) {
        line.x0 = Math.min(line.x0, x0)
        line.x1 = Math.max(line.x1, x1)
        line.yBottom = Math.min(line.yBottom, yBottom)
        line.yTop = Math.max(line.yTop, yTop)
      } else {
        lines.push({ base: f, x0, x1, yBottom, yTop })
      }
    }
    lines.sort((a, b) => b.base - a.base)
    return lines.map(l => [l.x0, l.yTop, l.x1, l.yTop, l.x0, l.yBottom, l.x1, l.yBottom]).flat()
  }

  // ---------------------------------------------------------------------------
  // Collecting comments
  // ---------------------------------------------------------------------------

  function lineCol(text, offset) {
    const before = text.slice(0, offset)
    const line = before.split('\n').length
    const column = offset - (before.lastIndexOf('\n') + 1)
    return { line, column }
  }

  function userName(msg) {
    const u = msg.user || {}
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
    return name || u.email || 'Unknown'
  }

  const formatDate = ts =>
    new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

  function threadText(thread, comment, path, line) {
    const parts = thread.messages.map((msg, i) =>
      `${i ? '↳ ' : ''}${userName(msg)} (${formatDate(msg.timestamp)}):\n${msg.content}`
    )
    let quote = comment.op.c.replace(/\s+/g, ' ').trim()
    if (quote.length > QUOTE_MAX) quote = quote.slice(0, QUOTE_MAX - 1) + '…'
    parts.push(`[${path}, line ${line}${quote ? `: “${quote}”` : ''}]`)
    return parts.join('\n\n')
  }

  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length)
    let next = 0
    const worker = async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i], i)
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return out
  }

  /**
   * Returns one entry per open comment thread:
   *   { id, author, date, text, page, quads }  (quads in PDF coordinates), or
   *   { ..., page, boxes }                     (SyncTeX line boxes), or
   *   { ..., page: null }                      (not found in the PDF)
   */
  async function collectComments(ctx, status, pageCount) {
    status('Reading comments…')
    syncCache.clear()
    pageTextCache.clear()
    const pid = projectId()
    const [threads, ranges] = await Promise.all([
      getJSON(`/project/${pid}/threads`),
      getJSON(`/project/${pid}/ranges`),
    ])

    const docs = new Map(listDocs().map(d => [d.id, d]))
    const rootDocId = projectContext()?.project?.rootDocId || ctx.pdfFile?.rootDocId
    const rootPath = docs.get(rootDocId)?.path || ''

    const items = []
    for (const entry of ranges) {
      const doc = docs.get(entry.id)
      const comments = entry.ranges?.comments || []
      if (!doc || !comments.length) continue
      for (const comment of comments) {
        const thread = threads[comment.op?.t]
        if (!thread || thread.resolved || !thread.messages?.length) continue
        items.push({ doc, comment, thread })
      }
    }
    if (!items.length) return []

    // Only use the preview's text if it is the same PDF we are annotating.
    let pdfDoc = previewPdfDocument()
    if (pdfDoc && pageCount && pdfDoc.numPages !== pageCount) pdfDoc = null

    // Download each file once to turn comment offsets into line numbers.
    const texts = new Map()
    const docIds = [...new Set(items.map(i => i.doc.id))]
    await mapLimit(docIds, 4, async id => texts.set(id, await downloadDoc(id).catch(() => null)))

    let done = 0
    return await mapLimit(items, 6, async ({ doc, comment, thread }) => {
      const text = texts.get(doc.id)
      const startOffset = Math.max(0, comment.op.p)
      const endOffset = startOffset + Math.max(0, comment.op.c.length - 1)
      const start = text ? lineCol(text, startOffset) : { line: 1, column: 0 }
      const end = text ? lineCol(text, endOffset) : start
      const file = synctexPath(doc.path, rootPath)

      const first = thread.messages[0]
      const result = {
        id: comment.op.t,
        author: userName(first),
        date: new Date(first.timestamp),
        text: threadText(thread, comment, doc.path, start.line),
        page: null,
      }

      let boxes = await syncToPdf(ctx, file, start.line, start.column)
      if (boxes.length) {
        result.page = boxes[0].page
        const page = pdfDoc ? await pageText(pdfDoc, result.page) : null
        const quads = page ? findWords(page, comment.op.c, boxes) : null
        if (quads?.length) {
          result.quads = quads
        } else {
          if (end.line !== start.line) {
            const endBoxes = await syncToPdf(ctx, file, end.line, end.column)
            boxes = cleanBoxes(boxes.concat(endBoxes))
          }
          const usable = boxes.filter(b => b.width > 1 && b.height > 1)
          if (usable.length) result.boxes = usable
          else result.point = { h: boxes[0].h, v: boxes[0].v } // e.g. a figure or title: no text box
        }
      }

      status(`Finding comments in the PDF… ${++done}/${items.length}`)
      return result
    })
  }

  // ---------------------------------------------------------------------------
  // Writing the PDF
  // ---------------------------------------------------------------------------

  const fmt = n => (Math.round(n * 100) / 100).toString()

  /** A form XObject in page coordinates, used as an annotation's look (/AP /N). */
  function appearance(pdf, rect, ops, resources = {}) {
    return pdf.context.register(
      pdf.context.stream(ops, { Type: 'XObject', Subtype: 'Form', BBox: rect, Resources: resources })
    )
  }

  /** Yellow highlight drawn with "multiply" so the text stays readable. */
  function highlightAppearance(pdf, rect, quads) {
    const [r, g, b] = HIGHLIGHT_COLOR
    let ops = `/GS0 gs ${r} ${g} ${b} rg\n`
    for (let i = 0; i < quads.length; i += 8) {
      const [x1, y1, x2, y2, x3, y3, x4, y4] = quads.slice(i, i + 8).map(fmt)
      ops += `${x1} ${y1} m ${x2} ${y2} l ${x4} ${y4} l ${x3} ${y3} l h f\n`
    }
    const gs = pdf.context.obj({ Type: 'ExtGState', BM: 'Multiply', ca: 1, CA: 1 })
    return appearance(pdf, rect, ops, { ExtGState: { GS0: gs } })
  }

  /** A small speech-bubble note icon. */
  function noteAppearance(pdf, rect) {
    const [x, y] = rect.map(fmt).map(Number)
    const ops = [
      '1 0.82 0.24 rg 0.55 0.4 0 RG 1 w',
      `${x + 1.5} ${y + 5} m ${x + 18.5} ${y + 5} l ${x + 18.5} ${y + 18.5} l ${x + 1.5} ${y + 18.5} l h`,
      `${x + 5} ${y + 5} m ${x + 5} ${y + 1} l ${x + 9} ${y + 5} l`,
      'B',
      `${x + 5} ${y + 14.5} m ${x + 15} ${y + 14.5} l ${x + 5} ${y + 11.5} m ${x + 15} ${y + 11.5} l ${x + 5} ${y + 8.5} m ${x + 12} ${y + 8.5} l S`,
    ].join('\n')
    return appearance(pdf, rect, ops)
  }

  async function annotatePdf(pdf, comments) {
    const { PDFHexString, PDFString } = window.PDFLib
    const pages = pdf.getPages()
    let unplaced = 0

    const addNote = (page, x, y, c, contents) => {
      const rect = [x, y, x + 20, y + 20]
      const annot = pdf.context.obj({
        ...common(c, contents),
        Subtype: 'Text',
        Name: 'Comment',
        Open: false,
        Rect: rect,
        AP: { N: noteAppearance(pdf, rect) },
      })
      page.node.addAnnot(pdf.context.register(annot))
    }

    function common(c, contents = c.text) {
      return {
        Type: 'Annot',
        F: 4, // print
        Contents: PDFHexString.fromText(contents),
        T: PDFHexString.fromText(c.author),
        M: PDFString.fromDate(c.date),
        CreationDate: PDFString.fromDate(c.date),
        NM: PDFString.of(`overleaf-${c.id}`),
        C: HIGHLIGHT_COLOR,
      }
    }

    for (const c of comments) {
      const page = c.page ? pages[c.page - 1] : null
      const crop = page?.getCropBox()
      const top = crop ? crop.y + crop.height + 10 : 0 // page geometry Overleaf uses for SyncTeX boxes

      let quads = c.quads
      if (page && !quads && c.boxes) {
        quads = []
        for (const b of c.boxes) {
          const yTop = top - b.v + 1.5
          const yBottom = top - b.v - b.height - 1.5
          quads.push(b.h, yTop, b.h + b.width, yTop, b.h, yBottom, b.h + b.width, yBottom)
        }
      }

      if (page && quads?.length) {
        const xs = quads.filter((_, i) => i % 2 === 0)
        const ys = quads.filter((_, i) => i % 2 === 1)
        const rect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
        const annot = pdf.context.obj({
          ...common(c),
          Subtype: 'Highlight',
          Rect: rect,
          QuadPoints: quads,
          AP: { N: highlightAppearance(pdf, rect, quads) },
        })
        page.node.addAnnot(pdf.context.register(annot))
      } else if (page && c.point) {
        // A spot without text (e.g. a figure): a note icon there.
        const x = Math.max(crop.x, Math.min(c.point.h, crop.x + crop.width - 20))
        const y = Math.max(crop.y, Math.min(top - c.point.v, crop.y + crop.height - 20))
        addNote(page, x, y, c)
      } else {
        // Not found in the PDF (e.g. in the preamble): stack notes down the left edge of page 1.
        const first = pages[0]
        const box = first.getCropBox()
        const y = box.y + box.height - 28 - (unplaced % 30) * 22
        unplaced++
        addNote(first, box.x + 6, y, c, `(Not found in the PDF)\n\n${c.text}`)
      }
    }

    return { bytes: await pdf.save(), unplaced }
  }

  /**
   * Downloads the compiled PDF. Uses the browser's default credentials mode:
   * Overleaf's PDF server allows the request, but refuses it (CORS) when
   * cookies are forced with credentials: 'include'. Falls back to the
   * overleaf.com download link.
   */
  async function fetchPdf(ctx) {
    const urls = [ctx.pdfFile?.pdfUrl, ctx.pdfFile?.pdfDownloadUrl, ctx.pdfDownloadUrl].filter(Boolean)
    let lastError = null
    for (const url of [...new Set(urls)]) {
      try {
        const res = await fetch(url)
        if (res.ok) return await res.arrayBuffer()
        lastError = new Error(`HTTP ${res.status}`)
      } catch (e) {
        lastError = e
      }
      console.warn(TAG, 'PDF download failed, trying next link', lastError)
    }
    throw new Error(`Couldn't download the PDF (${lastError?.message || 'no PDF link'}).`)
  }

  function saveFile(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  let toastUi = null
  let toastTimer = null

  function materialIcon(name, cls = '') {
    const el = document.createElement('span')
    el.className = `material-symbols ${cls}`
    el.setAttribute('aria-hidden', 'true')
    el.setAttribute('translate', 'no')
    el.textContent = name
    return el
  }

  const TOAST_ICONS = { info: 'info', ok: 'check_circle', error: 'error' }

  function toast(text, kind = 'info', sticky = true) {
    if (!toastUi) {
      const el = document.createElement('div')
      el.className = 'olpc-toast'
      const icon = materialIcon('info', 'olpc-toast-icon')
      const message = document.createElement('div')
      message.className = 'olpc-toast-text'
      message.setAttribute('role', 'status')
      const close = document.createElement('button')
      close.type = 'button'
      close.className = 'olpc-toast-close'
      close.setAttribute('aria-label', 'Close message')
      close.append(materialIcon('close'))
      close.addEventListener('click', () => (el.hidden = true))
      el.append(icon, message, close)
      document.body.append(el)
      toastUi = { el, icon, message, close }
    }
    clearTimeout(toastTimer)
    toastUi.message.textContent = text
    toastUi.icon.textContent = TOAST_ICONS[kind]
    toastUi.el.dataset.kind = kind
    toastUi.el.hidden = false
    // Progress can't be closed, but the button keeps its space so the text doesn't re-wrap.
    toastUi.close.style.visibility = sticky ? 'hidden' : 'visible'
    if (!sticky) toastTimer = setTimeout(() => (toastUi.el.hidden = true), 8000)
  }

  let running = false

  async function exportWithComments(button) {
    if (running) return
    if (!window.PDFLib) {
      toast('The PDF library did not load. Reload the page and try again.', 'error', false)
      return
    }
    running = true
    button?.classList.add('olpc-busy')
    button?.setAttribute('aria-disabled', 'true')
    try {
      await flushProject()
      const ctx = await ensureCompiled(toast)

      toast('Downloading the PDF…')
      const pdf = await window.PDFLib.PDFDocument.load(await fetchPdf(ctx), {
        updateMetadata: false,
      })

      const comments = await collectComments(ctx, toast, pdf.getPageCount())

      toast(`Adding ${comments.length} comment${comments.length === 1 ? '' : 's'} to the PDF…`)
      const { bytes, unplaced } = await annotatePdf(pdf, comments)
      const safeName = projectName().replace(/[\\/:*?"<>|]+/g, '-').trim() || 'project'
      saveFile(bytes, `${safeName} (with comments).pdf`)

      const notFound = unplaced ? ` ${unplaced} couldn't be placed and are notes on page 1.` : ''
      toast(
        comments.length
          ? `Downloaded with ${comments.length} comment${comments.length === 1 ? '' : 's'}.${notFound}`
          : 'Downloaded. There were no open comments to add.',
        'ok',
        false
      )
    } catch (e) {
      console.error(TAG, e)
      toast(`Couldn't make the PDF: ${e.message}`, 'error', false)
    } finally {
      running = false
      button?.removeAttribute('aria-disabled')
      button?.classList.remove('olpc-busy')
    }
  }

  function makeButton(template) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = template.className
    button.classList.remove('disabled') // Overleaf's button is disabled until there is a PDF; ours compiles first
    button.classList.add('olpc-button')
    button.title = 'Download PDF with review comments'
    button.setAttribute('aria-label', 'Download PDF with review comments')
    const content = document.createElement('span')
    content.className = 'button-content'
    content.append(materialIcon('rate_review', 'olpc-icon'))
    button.append(content)
    button.addEventListener('click', () => exportWithComments(button))
    return button
  }

  /**
   * Keeps the button right after Overleaf's "Download PDF" button in the PDF toolbar.
   * Overleaf takes its button away while the logs are open and then puts it back,
   * so ours is hidden and moved along with it.
   */
  function mount() {
    const existing = document.querySelector('.olpc-button')
    const download =
      document.querySelector('.pdf-toolbar a[aria-label*="Download" i]') ||
      document.querySelector('.pdf-toolbar button[aria-label*="Download" i]') ||
      document.querySelector('.toolbar-pdf a[aria-label*="Download" i]') ||
      document.querySelector('a[aria-label="Download PDF"], button[aria-label="Download PDF"]')
    if (!download) {
      if (existing) existing.hidden = true
      return
    }
    const anchor = download.closest('.toolbar-pdf-left > *, .pdf-toolbar > *') || download
    const button = existing || makeButton(download)
    button.hidden = false
    if (anchor.nextElementSibling !== button) anchor.after(button)
  }

  function start() {
    let queued = false
    new MutationObserver(() => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        mount()
      })
    }).observe(document.body, { childList: true, subtree: true })
    mount()
  }

  // Also reachable from the console or other scripts.
  window.overleafDownloadPdfWithComments = () => exportWithComments(document.querySelector('.olpc-button'))

  if (document.body) start()
  else document.addEventListener('DOMContentLoaded', start, { once: true })
})()
