/*
 * Overleaf Search & Replace
 *
 * Adds a "Replace with" box to Overleaf's project search panel. Runs in the
 * page's own JavaScript world so it can use the hooks Overleaf exposes for
 * browser extensions:
 *   - window.overleaf.unstable.store       (open doc id, the CodeMirror view)
 *   - the "UNSTABLE_editor:extensions" event (tells us when a file has loaded)
 *   - React context values                  (project file list, openDocWithId)
 *
 * Every edit is made through the normal editor, one file at a time, so it is
 * synced to Overleaf like typing would be, respects track changes, and can be
 * undone per file with Ctrl/Cmd+Z.
 */
(() => {
  'use strict'

  if (window.__overleafSearchReplace) return
  window.__overleafSearchReplace = true

  const TAG = '[Overleaf Replace]'
  const MAX_SHOWN_PER_FILE = 200
  const MAX_OPEN_MATCHES = 300
  const OPEN_TIMEOUT_MS = 20000
  const SAVE_TIMEOUT_MS = 30000

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  // ---------------------------------------------------------------------------
  // Overleaf access
  // ---------------------------------------------------------------------------

  const store = () => window.overleaf?.unstable?.store

  function storeGet(key) {
    try {
      return store()?.get(key)
    } catch {
      return undefined
    }
  }

  const currentView = () => storeGet('editor.view') || tracker.view
  const currentDocId = () => storeGet('editor.open_doc_id') || null

  function projectId() {
    const meta = document.querySelector('meta[name="ol-project_id"]')
    if (meta?.content) return meta.content
    return location.pathname.split('/')[2]
  }

  function csrfToken() {
    return document.querySelector('meta[name="ol-csrfToken"]')?.content || ''
  }

  /**
   * Tracks when CodeMirror gets a new document. Overleaf builds a fresh editor
   * state each time a file is opened and asks browser extensions for extra
   * CodeMirror extensions while doing so; the plugin below is created with
   * that new state. A plugin created for an unchanged document (a reconfigure)
   * is not counted as a new file.
   */
  const tracker = { hooked: false, gen: 0, docId: null, view: null, lastDoc: null }

  window.addEventListener('UNSTABLE_editor:extensions', evt => {
    const { CodeMirror, extensions } = evt.detail || {}
    if (!CodeMirror?.ViewPlugin || !Array.isArray(extensions)) return
    extensions.push(
      CodeMirror.ViewPlugin.define(view => {
        tracker.hooked = true
        tracker.view = view
        if (view.state.doc !== tracker.lastDoc) {
          tracker.gen++
          tracker.docId = currentDocId()
        }
        tracker.lastDoc = view.state.doc
        return {
          update(update) {
            tracker.view = update.view
            tracker.lastDoc = update.state.doc
          },
        }
      })
    )
  })

  /** Walks up the React tree from a few deep elements to find a context value. */
  function findReactContext(predicate) {
    const starts = [
      document.querySelector('.full-project-search'),
      document.querySelector('.cm-content'),
      document.querySelector('[data-file-id]'),
      document.querySelector('.ide-react-main'),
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

  /** All editable text files in the project: [{ id, name, path }]. */
  function listDocs() {
    const ctx = findReactContext(v => v.fileTreeData && 'docs' in v)
    if (!ctx) throw new Error("Couldn't read the project's file list.")

    if (Array.isArray(ctx.docs) && ctx.docs.length && ctx.docs[0]?.doc) {
      return ctx.docs.map(({ doc, path }) => ({
        id: doc.id || doc._id,
        name: doc.name,
        path: (path || doc.name).replace(/^\//, ''),
      }))
    }

    const out = []
    const walk = (folder, prefix) => {
      for (const doc of folder.docs || []) {
        out.push({ id: doc._id, name: doc.name, path: prefix + doc.name })
      }
      for (const sub of folder.folders || []) walk(sub, prefix + sub.name + '/')
    }
    walk(ctx.fileTreeData, '')
    return out
  }

  const editorManager = () => findReactContext(v => typeof v.openDocWithId === 'function')

  /**
   * Overleaf's object for the open file (its live copy and the link to the
   * server). While a new file is loading it still points at the previous one.
   */
  function openDocument() {
    return findReactContext(v => 'currentDocument' in v && 'currentDocumentId' in v)
      ?.currentDocument
  }

  /** Thrown when Overleaf's editor has broken and the page needs a refresh. */
  class EditorBroken extends Error {}

  /** True when Overleaf shows "Sorry, something went wrong… refresh the page" instead of the editor. */
  function editorBroken() {
    const view = storeGet('editor.view')
    if (view?.dom && !view.dom.isConnected && !document.querySelector('.cm-editor')) return true
    for (const el of document.querySelectorAll('[role="alert"], .alert, .notification')) {
      const text = el.textContent || ''
      if (/something went wrong/i.test(text) && /refresh/i.test(text)) return true
    }
    return false
  }

  function assertEditorWorks() {
    if (editorBroken()) throw new EditorBroken('Overleaf’s editor stopped working.')
  }

  /**
   * Waits until the file is fully loaded: Overleaf has joined it, nothing is
   * still loading, and the editor text has stopped changing for a moment.
   */
  async function waitUntilSettled(docId, deadline) {
    let lastDoc = null
    let stableSince = 0
    while (Date.now() < deadline) {
      await sleep(50)
      assertEditorWorks()
      if (currentDocId() !== docId) throw new Error('A different file was opened.')
      const container = openDocument()
      if (container && (container.doc_id !== docId || container.joined === false)) continue
      if (editorManager()?.isLoading) continue
      const doc = currentView()?.state.doc
      if (!doc) continue
      if (doc !== lastDoc) {
        lastDoc = doc
        stableSince = Date.now()
      } else if (Date.now() - stableSince >= 250) {
        return
      }
    }
    throw new Error('Timed out opening the file.')
  }

  /** Waits until Overleaf has sent every edit in the open file to its server. */
  async function waitUntilSaved(docId) {
    const deadline = Date.now() + SAVE_TIMEOUT_MS
    await sleep(100)
    while (Date.now() < deadline) {
      assertEditorWorks()
      const container = openDocument()
      if (!container || container.doc_id !== docId || typeof container.hasBufferedOps !== 'function') {
        // Can't see Overleaf's save state: fall back to a pause like a person would take.
        await sleep(1500)
        return
      }
      if (!container.hasBufferedOps()) return
      await sleep(100)
    }
    throw new Error('Overleaf did not finish saving it in time.')
  }

  /** Opens a file in the editor and resolves with the editor view once its text has loaded. */
  async function openDoc(docId) {
    assertEditorWorks()
    const deadline = Date.now() + OPEN_TIMEOUT_MS
    const view = currentView()
    if (currentDocId() === docId && view && (!tracker.hooked || tracker.docId === docId)) {
      await waitUntilSettled(docId, deadline)
      return currentView()
    }

    const startGen = tracker.gen
    let afterOpened = false
    const onAfterOpened = e => {
      if (e.detail?.docId === docId) afterOpened = true
    }
    window.addEventListener('doc:after-opened', onAfterOpened)

    try {
      const manager = editorManager()
      if (manager) {
        Promise.resolve(manager.openDocWithId(docId)).catch(() => {})
      } else {
        window.dispatchEvent(new CustomEvent('entity:opened', { detail: docId }))
      }

      while (Date.now() < deadline) {
        await sleep(50)
        assertEditorWorks()
        if (currentDocId() !== docId) continue
        if (tracker.hooked) {
          if (tracker.gen > startGen && tracker.docId === docId) break
        } else if (afterOpened) {
          // No extension hook: give React a moment to swap the editor state.
          await sleep(500)
          break
        }
      }
      if (currentDocId() !== docId) throw new Error('Timed out opening the file.')
      await waitUntilSettled(docId, deadline)
      const v = currentView()
      if (!v) throw new Error('The editor is not available.')
      return v
    } finally {
      window.removeEventListener('doc:after-opened', onAfterOpened)
    }
  }

  /** Makes Overleaf save pending edits, so downloaded file text is current. */
  async function flushProject() {
    try {
      await fetch(`/project/${projectId()}/flush`, {
        method: 'POST',
        headers: { 'X-Csrf-Token': csrfToken() },
        credentials: 'same-origin',
      })
    } catch {
      /* not fatal: the replace step re-reads each file in the editor anyway */
    }
  }

  async function downloadDoc(docId) {
    const res = await fetch(`/Project/${projectId()}/doc/${docId}/download`, {
      credentials: 'same-origin',
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  }

  // ---------------------------------------------------------------------------
  // Matching (same rules as Overleaf's search: case, regex, whole word)
  // ---------------------------------------------------------------------------

  const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const WORD = /[\p{L}\p{N}_]/u
  const isWord = ch => !!ch && WORD.test(ch)

  function buildRegExp({ query, regex, caseSensitive }) {
    const source = regex ? query : escapeRegExp(query)
    const flags = 'gm' + (caseSensitive ? '' : 'i')
    try {
      return new RegExp(source, flags + 'u')
    } catch {
      return new RegExp(source, flags) // throws for an invalid pattern
    }
  }

  function charBefore(text, i) {
    if (i <= 0) return ''
    const cp = text.codePointAt(i - 2)
    return cp > 0xffff ? String.fromCodePoint(cp) : text[i - 1]
  }

  function wholeWordOk(text, from, to) {
    const first = String.fromCodePoint(text.codePointAt(from))
    const last = charBefore(text, to)
    const before = charBefore(text, from)
    const after = to < text.length ? String.fromCodePoint(text.codePointAt(to)) : ''
    const startOk = !isWord(before) || !isWord(first)
    const endOk = !isWord(last) || !isWord(after)
    return startOk && endOk
  }

  /** Expands $1, $&, $<name>, $$ (regex mode) like String.prototype.replace, plus \n \t \\ like Overleaf's own replace. */
  function expandReplacement(template, m, text) {
    const unescaped = template.replace(/\\([nrt\\])/g, (_, c) =>
      c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : '\\'
    )
    return unescaped.replace(/\$(\$|&|`|'|\d{1,2}|<([^>]*)>)/g, (all, tok, name) => {
      if (tok === '$') return '$'
      if (tok === '&') return m[0]
      if (tok === '`') return text.slice(0, m.index)
      if (tok === "'") return text.slice(m.index + m[0].length)
      if (name !== undefined) return m.groups ? (m.groups[name] ?? '') : all
      const n = Number(tok)
      if (n > 0 && n < m.length) return m[n] ?? ''
      if (tok.length === 2) {
        const n1 = Number(tok[0])
        if (n1 > 0 && n1 < m.length) return (m[n1] ?? '') + tok[1]
      }
      return all
    })
  }

  function findMatches(text, opts) {
    const re = buildRegExp(opts)
    const matches = []
    let m
    re.lastIndex = 0
    while ((m = re.exec(text)) !== null) {
      const from = m.index
      const to = from + m[0].length
      if (m[0].length === 0) {
        // Step past empty matches (e.g. "^") without looping forever.
        re.lastIndex = from + (text.codePointAt(from) > 0xffff ? 2 : 1)
        if (from > text.length) break
      }
      if (opts.wholeWord && m[0].length && !wholeWordOk(text, from, to)) continue
      const insert = opts.regex ? expandReplacement(opts.replacement, m, text) : opts.replacement
      matches.push({ from, to, insert, text: m[0] })
      if (matches.length > 100000) break
    }
    return matches
  }

  // ---------------------------------------------------------------------------
  // Reading Overleaf's search panel
  // ---------------------------------------------------------------------------

  const panelEl = () => document.querySelector('.full-project-search')

  function searchInput() {
    const panel = panelEl()
    return (
      panel?.querySelector('form[role="search"] input[type="search"]') ||
      panel?.querySelector('input[type="search"]') ||
      panel?.querySelector('input[aria-label="Search"]')
    )
  }

  function toggle(id, label) {
    const panel = panelEl()
    const el =
      document.getElementById(id) || panel?.querySelector(`input[aria-label="${label}"]`)
    return !!el?.checked
  }

  function readSearchOptions(replacement) {
    return {
      query: searchInput()?.value ?? '',
      caseSensitive: toggle('project-search-caseSensitive', 'Match case'),
      regex: toggle('project-search-regexp', 'Regular expression'),
      wholeWord: toggle('project-search-wholeWord', 'Whole word'),
      replacement,
    }
  }

  let rerunning = false

  function rerunOverleafSearch() {
    const button = panelEl()?.querySelector('form[role="search"] button[type="submit"]')
    rerunning = true
    button?.click()
    rerunning = false
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'class') el.className = v
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
      else if (k in el && typeof v !== 'string') el[k] = v
      else el.setAttribute(k, v === true ? '' : v)
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue
      el.append(c instanceof Node ? c : document.createTextNode(String(c)))
    }
    return el
  }

  const state = {
    busy: false,
    preview: null, // { opts, files: [{ doc, text, matches, checked: boolean[] }] }
    view: null, // what the panel shows, see replace.css: null | 'status' | 'note' | 'preview'
    hint: false, // the status line is only about the current input: typing clears it
  }

  let ui = null

  const icon = (name, cls = '') =>
    h('span', { class: `material-symbols ${cls}`, 'aria-hidden': 'true', translate: 'no' }, name)

  const ICONS = { ok: 'check_circle', warn: 'warning', error: 'error' }

  function buildUi() {
    const input = h('input', {
      class: 'form-control form-control-sm olsr-input',
      type: 'text',
      placeholder: 'Replace with…',
      'aria-label': 'Replace with',
      spellcheck: 'false',
      autocomplete: 'off',
      onkeydown: e => {
        if (e.key === 'Enter') {
          e.preventDefault()
          onPreview()
        } else {
          onEscape(e)
        }
      },
      oninput: () => onOptionsChanged(),
    })
    const previewBtn = h(
      'button',
      { class: 'btn btn-secondary btn-sm olsr-preview-btn', type: 'button', onclick: () => onPreview() },
      'Replace…'
    )
    const root = h(
      'div',
      { class: 'olsr', role: 'group', 'aria-label': 'Replace in all project files' },
      input,
      previewBtn
    )

    const statusIcon = h('span', { class: 'olsr-status-icon' })
    const statusText = h('span', { class: 'olsr-status-text', role: 'status' })
    const closeBtn = h(
      'button',
      { class: 'olsr-close', type: 'button', 'aria-label': 'Close message', onclick: () => close() },
      icon('close')
    )
    const status = h('div', { class: 'olsr-status' }, statusIcon, statusText, closeBtn)
    const notices = h('div', { role: 'status' })
    const list = h('div', { class: 'olsr-files' })
    const cancelBtn = h(
      'button',
      { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => close() },
      'Cancel'
    )
    const applyBtn = h('button', {
      class: 'btn btn-primary btn-sm olsr-apply',
      type: 'button',
      onclick: () => (isStale() ? onPreview() : onApply()),
    })
    const pane = h(
      'div',
      { class: 'olsr-pane', role: 'group', 'aria-label': 'Replace preview', onkeydown: onEscape },
      status,
      notices,
      list,
      h('div', { class: 'olsr-footer' }, cancelBtn, applyBtn)
    )
    return {
      root, input, previewBtn, pane, status, statusIcon, statusText, closeBtn, notices, list,
      cancelBtn, applyBtn,
    }
  }

  function mount() {
    const formWrap = document.querySelector('.full-project-search-form')
    if (!formWrap) return
    const panel = formWrap.closest('.full-project-search') || formWrap.parentElement
    if (ui && formWrap.contains(ui.root) && panel.contains(ui.pane)) return
    if (!ui) ui = buildUi()

    // Directly under the search box, above the Aa / [.*] / W toggles that apply to both.
    const modifiers = formWrap.querySelector('.full-project-search-modifiers')
    if (modifiers) modifiers.before(ui.root)
    else formWrap.append(ui.root)

    // Where Overleaf shows its result count and results.
    const counts = panel.querySelector(':scope > .match-counts')
    if (counts) counts.after(ui.pane)
    else panel.append(ui.pane)

    if (!formWrap.dataset.olsrWatched) {
      formWrap.dataset.olsrWatched = '1'
      // Any change to the search text or the Aa / [.*] / W toggles makes an open preview out of date.
      for (const type of ['input', 'change']) {
        formWrap.addEventListener(type, e => {
          if (!ui.root.contains(e.target)) onOptionsChanged()
        })
      }
      // A new Overleaf search: show its results.
      formWrap.addEventListener('submit', () => {
        if (!rerunning && !state.busy) close(false)
      })
    }
    setView(state.view)
    refresh()
  }

  function setView(view) {
    state.view = view
    const panel = ui?.pane.parentElement
    if (!panel) return
    if (view) panel.dataset.olsr = view
    else delete panel.dataset.olsr
  }

  /** Back to Overleaf's own results. */
  function close(focus = true) {
    if (state.busy || !state.view) return
    state.preview = null
    state.hint = false
    setView(null)
    ui.list.replaceChildren()
    ui.notices.replaceChildren()
    if (focus) ui.input.focus()
  }

  function onEscape(e) {
    if (e.key !== 'Escape' || !state.view) return
    // Overleaf closes the whole search panel on Escape: only close the preview.
    e.preventDefault()
    e.stopPropagation()
    close()
  }

  /** True when the search, the toggles or the replacement no longer match the preview. */
  function isStale() {
    if (!state.preview) return false
    const { opts } = state.preview
    const now = readSearchOptions(ui.input.value)
    return Object.keys(now).some(k => now[k] !== opts[k])
  }

  function onOptionsChanged() {
    if (state.busy) return
    if (state.preview) {
      ui.notices.replaceChildren()
      refresh()
    } else if (state.hint) {
      close(false)
    }
  }

  /** kind: 'info' | 'progress' | 'ok' | 'warn' | 'error' */
  function setMessage(text, kind = 'info') {
    if (!ui) return
    ui.status.dataset.kind = kind
    ui.statusText.textContent = text
    ui.statusText.title = kind === 'progress' ? text : ''
    ui.statusIcon.replaceChildren(...(ICONS[kind] ? [icon(ICONS[kind])] : []))
    ui.statusIcon.hidden = !ICONS[kind]
    // The preview has its own Cancel button.
    ui.closeBtn.hidden = kind === 'progress' || !!state.preview
  }

  const notice = (kind, text) => h('div', { class: 'olsr-notice', 'data-kind': kind }, text)

  /** busy: false | 'preview' (reading files) | 'apply' (editing files) */
  function setBusy(busy) {
    state.busy = busy
    if (!ui) return
    // Read-only rather than disabled, so the box keeps the cursor and its look.
    ui.input.readOnly = !!busy
    ui.previewBtn.setAttribute('aria-disabled', String(!!busy))
    refresh()
  }

  function lineInfo(text, from, to) {
    const lineStart = text.lastIndexOf('\n', from - 1) + 1
    let lineEnd = text.indexOf('\n', to)
    if (lineEnd === -1) lineEnd = text.length
    let line = 1
    for (let i = text.indexOf('\n'); i !== -1 && i < from; i = text.indexOf('\n', i + 1)) line++
    return { line, lineStart, lineEnd }
  }

  /** Line number and text of one match. lineWidth lines the texts of a file up. */
  function snippet({ line, lineStart, lineEnd }, text, match, lineWidth) {
    // Start a few words before the match, like Overleaf's own results.
    let before = text.slice(lineStart, match.from).trimStart().slice(-100)
    while (before.length > 10) {
      const shorter = before.replace(/^\S+\s+/, '')
      if (shorter === before) break
      before = shorter
    }
    if (before.length > 14) before = `…${before.slice(-14)}`
    const after = text.slice(match.to, Math.max(lineEnd, match.to)).split('\n')[0].slice(0, 100)
    const show = s => s.replace(/\n/g, '⏎').replace(/\t/g, '→')
    // One line per match, unless that would hide part of what is being replaced.
    const long = match.text.length + match.insert.length > 24
    return [
      h('span', { class: 'olsr-line', style: `min-width: ${lineWidth}ch` }, String(line)),
      h(
        'span',
        {
          class: `olsr-text${long ? ' olsr-text-long' : ''}`,
          title: `${match.text} → ${match.insert || '(removed)'}`,
        },
        show(before),
        h('del', {}, show(match.text)),
        match.insert ? h('ins', {}, show(match.insert)) : null,
        show(long ? after.slice(0, 30) : after)
      ),
    ]
  }

  function plural(n, word) {
    const many = word === 'match' ? 'matches' : `${word}s`
    return `${n} ${n === 1 ? word : many}`
  }

  /** Updates counts, checkboxes, buttons and the status line without rebuilding the list. */
  function refresh() {
    const preview = state.preview
    if (!ui || !preview) return
    const stale = !state.busy && isStale()
    const matches = preview.files.reduce((n, f) => n + f.checked.filter(Boolean).length, 0)

    ui.list.inert = !!state.busy || stale
    ui.cancelBtn.disabled = !!state.busy
    ui.applyBtn.disabled = !!state.busy || (!stale && matches === 0)
    if (state.busy === 'apply') ui.applyBtn.textContent = 'Replacing…'
    else if (stale) ui.applyBtn.textContent = 'Update preview'
    else ui.applyBtn.textContent = matches ? `Replace ${plural(matches, 'match')}` : 'Nothing selected'

    if (!state.busy) {
      const total = preview.files.reduce((n, f) => n + f.matches.length, 0)
      setMessage(
        stale
          ? 'Search or replacement changed'
          : `${plural(total, 'match')} in ${plural(preview.files.length, 'file')}`
      )
    }

    for (const file of preview.files) {
      const selected = file.checked.filter(Boolean).length
      file.box.checked = selected > 0
      file.box.indeterminate = selected > 0 && selected < file.matches.length
      file.countEl.textContent = `${selected}/${file.matches.length}`
      file.matchBoxes.forEach((box, i) => (box.checked = file.checked[i]))
    }
  }

  /** Builds the list of files and matches for a new preview. */
  function renderPreview() {
    const { files } = state.preview
    const list = []
    for (const file of files) {
      file.box = h('input', {
        type: 'checkbox',
        class: 'form-check-input',
        'aria-label': `Replace in ${file.doc.path}`,
        onclick: e => e.stopPropagation(),
        onchange: () => {
          file.checked.fill(file.box.checked)
          refresh()
        },
      })
      const digits = String(file.matches.length).length
      // Wide enough for "12/12", so ticking doesn't change its size.
      file.countEl = h('span', { class: 'olsr-count', style: `min-width: ${digits * 2 + 0.75}ch` })

      const details = h(
        'details',
        { class: 'olsr-file', open: file.open },
        h(
          'summary',
          {},
          icon('keyboard_arrow_right', 'olsr-arrow'),
          // A label stops the checkbox click from also opening/closing the file.
          h('label', { class: 'olsr-file-check', onclick: e => e.stopPropagation() }, file.box),
          // <bdi>: the path is cut off at the start with direction: rtl, but still reads left to right.
          h('span', { class: 'olsr-path', title: file.doc.path }, h('bdi', {}, file.doc.path)),
          file.countEl
        )
      )
      details.addEventListener('toggle', () => {
        file.open = details.open
      })

      const shown = file.matches.slice(0, MAX_SHOWN_PER_FILE)
      const lines = shown.map(match => lineInfo(file.text, match.from, match.to))
      const lineWidth = Math.max(...lines.map(l => String(l.line).length))
      const rows = h('div', { class: 'olsr-matches' })
      file.matchBoxes = shown.map((match, i) => {
        const box = h('input', {
          type: 'checkbox',
          class: 'form-check-input',
          'aria-label': 'Replace this match',
          onchange: () => {
            file.checked[i] = box.checked
            refresh()
          },
        })
        rows.append(
          h('label', { class: 'olsr-match' }, box, snippet(lines[i], file.text, match, lineWidth))
        )
        return box
      })
      if (file.matches.length > MAX_SHOWN_PER_FILE) {
        rows.append(
          h(
            'div',
            { class: 'olsr-more' },
            `…and ${file.matches.length - MAX_SHOWN_PER_FILE} more (included unless you untick the file)`
          )
        )
      }
      details.append(rows)
      list.push(details)
    }
    ui.list.replaceChildren(...list)
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  async function onPreview() {
    if (state.busy) return
    const opts = readSearchOptions(ui.input.value)
    const previous = state.preview
    ui.notices.replaceChildren()
    // An open preview stays where it is (dimmed) until the new one is ready;
    // otherwise only the count line above Overleaf's results changes.
    state.hint = true
    setView(previous ? 'preview' : 'status')
    if (!opts.query) {
      setMessage('Type what to search for first.', 'warn')
      searchInput()?.focus()
      return
    }
    try {
      buildRegExp(opts)
    } catch (e) {
      setMessage(`That regular expression is not valid: ${e.message}`, 'error')
      return
    }

    const sameSearch = !!previous && !isStale()
    setBusy('preview')
    setMessage('Looking through all files…', 'progress')
    let problem = null
    try {
      const docs = listDocs()
      await flushProject()

      const openId = currentDocId()
      const view = currentView()
      const files = []
      let done = 0
      const failed = []

      const queue = [...docs]
      const worker = async () => {
        while (queue.length) {
          const doc = queue.shift()
          try {
            const text =
              doc.id === openId && view ? view.state.doc.toString() : await downloadDoc(doc.id)
            const matches = findMatches(text, opts)
            if (matches.length) {
              const before = previous?.files.find(f => f.doc.id === doc.id)
              // Pressing Replace… twice shouldn't tick matches again that were unticked.
              const keep = sameSearch && before?.text === text
              files.push({
                doc,
                text,
                matches,
                checked: keep ? before.checked : matches.map(() => true),
                open: before?.open,
              })
            }
          } catch (e) {
            failed.push(doc.path)
            console.warn(TAG, 'could not read', doc.path, e)
          }
          done++
          setMessage(`Looking through all files… ${done}/${docs.length}`, 'progress')
        }
      }
      await Promise.all([worker(), worker(), worker(), worker()])

      files.sort((a, b) => a.doc.path.localeCompare(b.doc.path))
      // Open like Overleaf's own results, unless there are too many to scroll past.
      const total = files.reduce((n, f) => n + f.matches.length, 0)
      for (const f of files) f.open ??= total <= MAX_OPEN_MATCHES
      const scrollTop = sameSearch ? ui.list.scrollTop : 0
      state.preview = files.length ? { opts, files } : null
      if (state.preview) {
        renderPreview()
        setView('preview')
        ui.list.scrollTop = scrollTop
      } else {
        ui.list.replaceChildren()
        setView('note')
      }
      if (failed.length) {
        ui.notices.replaceChildren(notice('warn', `Couldn't read: ${failed.join(', ')}`))
      }
    } catch (e) {
      console.error(TAG, e)
      problem = e
    } finally {
      setBusy(false)
    }
    if (problem) setMessage(`Couldn't search the project: ${problem.message}`, 'error')
    else if (!state.preview) setMessage('No matches in any file.')
  }

  async function onApply() {
    const preview = state.preview
    if (state.busy || !preview || isStale()) return

    const targets = preview.files.filter(f => f.checked.some(Boolean))
    if (!targets.length) return

    setBusy('apply')
    ui.notices.replaceChildren()
    const originalDocId = currentDocId()
    let replaced = 0
    const changedFiles = []
    const skipped = []
    const failed = []
    let notReached = []

    try {
      for (let i = 0; i < targets.length; i++) {
        const file = targets[i]
        setMessage(`${i + 1}/${targets.length} Replacing in ${file.doc.path}`, 'progress')
        try {
          const view = await openDoc(file.doc.id)
          if (currentDocId() !== file.doc.id) throw new Error('Could not open the file.')
          if (view.state.readOnly) throw new Error("You don't have permission to edit it.")

          const live = view.state.doc.toString()
          let changes
          if (live === file.text) {
            // Unchanged since the preview: apply exactly the ticked matches.
            changes = file.matches.filter((_, j) => file.checked[j])
          } else if (file.checked.every(Boolean)) {
            // Text changed (e.g. a collaborator typed), but every match was wanted: search again.
            changes = findMatches(live, preview.opts)
          } else {
            skipped.push(file.doc.path)
            continue
          }
          if (!changes.length) continue

          view.dispatch({
            changes: changes.map(c => ({ from: c.from, to: c.to, insert: c.insert })),
            userEvent: 'input.replace.all',
          })
          replaced += changes.length
          changedFiles.push(file.doc.path)
          // Let Overleaf save this file before switching away: switching files
          // while edits are still being sent can break Overleaf's editor.
          setMessage(`${i + 1}/${targets.length} Saving ${file.doc.path}`, 'progress')
          await waitUntilSaved(file.doc.id)
        } catch (e) {
          console.error(TAG, file.doc.path, e)
          if (e instanceof EditorBroken || editorBroken()) {
            // Don't touch more files: the page needs a refresh first.
            notReached = targets.slice(i + 1).map(f => f.doc.path)
            if (!changedFiles.includes(file.doc.path)) notReached.unshift(file.doc.path)
            break
          }
          failed.push(`${file.doc.path} (${e.message})`)
        }
      }

      if (!notReached.length && originalDocId && currentDocId() !== originalDocId) {
        try {
          await openDoc(originalDocId)
        } catch {
          /* staying on the last file is fine */
        }
      }
    } finally {
      state.preview = null
      setBusy(false)
    }

    state.hint = false
    setView('note')
    ui.list.replaceChildren()
    const undo = /Mac/i.test(navigator.platform) ? '⌘Z' : 'Ctrl+Z'
    if (replaced) {
      setMessage(
        `Replaced ${plural(replaced, 'match')} in ${plural(changedFiles.length, 'file')}. To undo, open a file and press ${undo} (once per file).`,
        'ok'
      )
    } else {
      setMessage('Nothing was replaced.')
    }

    const notices = []
    if (skipped.length) {
      notices.push(
        notice(
          'warn',
          `Skipped because the file changed after the preview: ${skipped.join(', ')}. Press Replace… again.`
        )
      )
    }
    if (failed.length) notices.push(notice('error', `Failed: ${failed.join('; ')}`))
    if (notReached.length) {
      notices.push(
        notice(
          'error',
          `Overleaf’s editor stopped working, so the replace was stopped. Refresh the page, then press Replace… again to finish: ${notReached.join(', ')}.`
        )
      )
    }
    ui.notices.replaceChildren(...notices)
    if (notReached.length) return

    // Refresh Overleaf's own result list once the edits have been sent, then
    // show it under the message (until then it still lists the old text).
    setTimeout(() => {
      rerunOverleafSearch()
      if (state.view === 'note' && !state.hint) setView('status')
    }, 1500)
  }

  // ---------------------------------------------------------------------------
  // Start-up
  // ---------------------------------------------------------------------------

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

    // If the editor was created before this script ran, ask Overleaf to
    // re-collect extensions so the load tracker gets attached.
    const kick = setInterval(() => {
      if (tracker.hooked) return clearInterval(kick)
      if (currentView()) {
        window.dispatchEvent(new Event('editor:extension-loaded'))
        clearInterval(kick)
      }
    }, 1000)
  }

  if (document.body) start()
  else document.addEventListener('DOMContentLoaded', start, { once: true })
})()
