/**
 * v0.16.371：分集版本/一致性只读检查（不写盘、不迁移）。
 * 新 items code 统一 epv- 前缀，并入既有 consistency issue 数组。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import * as store from './store.js'
import { ARCHIVE_ROOT, ARCHIVE_INDEX, EPISODES_DIR, episodeJsonRel, episodeMdRel, episodeStem, parseEpisodeMarkdown, renderEpisodeMarkdown, stripLeadingHeading } from './episodes-versioning.js'
import { GLOSSARY_KINDS } from './glossary.js'

const sha = (value) => createHash('sha256').update(value).digest('hex')

async function readText(file) {
  return fs.readFile(file, 'utf8').catch(() => null)
}

async function readJson(file) {
  const text = await readText(file)
  if (text === null) return null
  try { return JSON.parse(text) } catch { return null }
}

function orderFromValue(value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value)
  const matched = /(\d{1,4})/.exec(text)
  const order = matched ? Number(matched[1]) : Number(value)
  if (!Number.isInteger(order) || order < 0 || order > 9999) throw Object.assign(new Error('episode 必须是 0..9999 的整数或集号'), { code: 'invalid-args' })
  return order
}

function archiveOrder(entry) {
  const text = String(entry && (entry.path || entry.jsonPath) || '').replace(/\\/g, '/')
  const matched = /\/第(\d+)集\//.exec(text)
  return matched ? Number(matched[1]) : null
}

function refsOf(...values) {
  return values.filter((value) => typeof value === 'string' && value)
}

function parseExcerptTable(markdown) {
  const lines = String(markdown || '').split(/\r?\n/)
  const start = lines.findIndex((line) => /^##\s*剧本摘录\s*$/.test(line.trim()))
  if (start < 0) return []
  const values = []
  for (let i = start + 1; i < lines.length && !/^##\s+/.test(lines[i]); i += 1) {
    const line = lines[i].trim()
    if (!line.startsWith('|') || /^\|\s*-+/.test(line) || /镜号/.test(line)) continue
    const cells = line.split('|').map((cell) => cell.trim())
    if (cells.length >= 4 && cells[2]) values.push(cells[2])
  }
  return values
}

function glossaryEntries(terms) {
  const entries = []
  for (const term of Array.isArray(terms) ? terms : []) {
    if (!term || typeof term.term !== 'string' || !term.term.trim()) continue
    const kind = GLOSSARY_KINDS.includes(term.kind) ? term.kind : 'term'
    const names = [term.term, ...(Array.isArray(term.aliases) ? term.aliases : [])].filter((name) => typeof name === 'string' && name.trim())
    for (const name of names) entries.push({ name: name.trim(), kind, deprecated: term.deprecated === true, term, replacedBy: term.replacedBy })
  }
  return entries
}

function longestMatchAt(text, pos, entries) {
  let best = null
  for (const entry of entries) {
    if (!entry.name || !text.startsWith(entry.name, pos)) continue
    if (!best || entry.name.length > best.name.length) best = entry
  }
  return best
}

async function listNoteFiles(dir, rel = '构想') {
  const out = []
  async function walk(currentRel) {
    const names = await fs.readdir(path.join(dir, ...currentRel.split('/')), { withFileTypes: true }).catch(() => [])
    for (const entry of names) {
      const child = `${currentRel}/${entry.name}`
      if (entry.isDirectory()) await walk(child)
      else if (/\.(md|txt|json)$/i.test(entry.name)) out.push(child)
    }
  }
  await walk(rel)
  return out
}

/**
 * 返回 { checkedEpisodes, items, glossary, summary }；全程只读。
 */
export async function checkEpisodeVersionConsistency(root, title, options = {}) {
  const dir = store.projectDir(root, title)
  const episodeFilter = orderFromValue(options.episode)
  const includeVersions = options.includeVersions !== false
  const items = []
  const add = (code, severity, episode, message, refs, extra = {}) => {
    items.push({ code, severity, episode, order: episode, message, refs: Array.isArray(refs) ? refs : [], ...extra })
  }
  const mdNames = await fs.readdir(path.join(dir, '分集剧本')).catch(() => [])
  const mdOrders = mdNames.filter((name) => /^第\d+集\.md$/.test(name)).map((name) => Number(name.match(/^第(\d+)集/)[1]))
  const jsonNames = await fs.readdir(path.join(dir, EPISODES_DIR)).catch(() => [])
  const jsonOrders = jsonNames.filter((name) => /^第\d+集\.json$/.test(name)).map((name) => Number(name.match(/^第(\d+)集/)[1]))
  const orders = episodeFilter !== null ? [episodeFilter] : [...new Set([...mdOrders, ...jsonOrders])].sort((a, b) => a - b)
  if (!includeVersions) {
    return { checkedEpisodes: 0, items: [], glossary: 'skipped', summary: { errors: 0, warns: 0, infos: 0, total: 0 } }
  }
  const outlineRaw = await readJson(path.join(dir, '.aidrama', 'outline.json'))
  const outline = Array.isArray(outlineRaw) ? outlineRaw : []
  const outlineByOrder = new Map(outline.map((row) => [Number(row.order), String(row.title == null ? '' : row.title)]))
  const archiveIndex = await readJson(path.join(dir, ...ARCHIVE_INDEX.split('/')))
  const indexEntries = Array.isArray(archiveIndex && archiveIndex.entries) ? archiveIndex.entries : []
  const glossaryRaw = await readJson(path.join(dir, '.aidrama', 'glossary.json'))
  const glossary = glossaryRaw && Array.isArray(glossaryRaw.terms) ? glossaryRaw.terms : null
  const glossaryState = glossary ? 'present' : 'absent'
  let checked = 0
  for (const order of orders) {
    const stem = episodeStem(order)
    const mdRel = episodeMdRel(order)
    const jsonRel = episodeJsonRel(order)
    const mdText = await readText(path.join(dir, ...mdRel.split('/')))
    const jsonText = await readText(path.join(dir, ...jsonRel.split('/')))
    let json = null
    if (jsonText !== null) { try { json = JSON.parse(jsonText) } catch { json = null } }
    if (mdText === null && json === null) continue
    checked += 1
    const mdParsed = mdText === null ? null : parseEpisodeMarkdown(mdText)
    const mdHeading = mdText === null ? { hasHeading: false } : stripLeadingHeading(mdText)
    const outlineTitle = order === 0 ? null : (outlineByOrder.has(order) ? outlineByOrder.get(order) : '')
    const mdTitle = mdParsed ? mdParsed.title : null
    const jsonTitle = json ? String(json.title == null ? '' : json.title) : null
    // 1) title three-way
    let titleBad = false
    if (order !== 0 && outlineTitle !== null && outlineTitle !== '') {
      titleBad = (mdTitle !== null && mdTitle !== outlineTitle) || (jsonTitle !== null && jsonTitle !== outlineTitle)
    }
    if (mdTitle !== null && jsonTitle !== null && mdTitle !== jsonTitle) titleBad = true
    if (titleBad) add('epv-title-mismatch', 'warn', order, `第 ${order} 集标题不一致（outline/md/json）`, refsOf('.aidrama/outline.json', mdRel, jsonRel), { values: { outline: outlineTitle, md: mdTitle, json: jsonTitle } })
    // 2) body order
    if (mdHeading.hasHeading && Number(mdHeading.order) !== order) add('epv-body-order-mismatch', 'error', order, `第 ${order} 集 md 首行集号为 ${mdHeading.order}`, refsOf(mdRel), { values: { md: mdHeading.order, order } })
    if (json && Number(json.order) !== order) add('epv-body-order-mismatch', 'error', order, `第 ${order} 集 JSON order 为 ${json.order}`, refsOf(jsonRel), { values: { json: json.order, order } })
    // 3) md drift
    if (json) {
      const expected = renderEpisodeMarkdown(order, String(json.title == null ? '' : json.title), String(json.body == null ? '' : json.body))
      if (mdText === null || mdText !== expected) add('epv-md-drift', 'warn', order, `第 ${order} 集 md 与 canonical JSON 重渲染不一致`, refsOf(mdRel, jsonRel))
    }
    // 4) archive completeness
    const prefix = `${ARCHIVE_ROOT}/${stem}/`
    const entries = [...(json && Array.isArray(json.archive) ? json.archive : []), ...indexEntries]
      .filter((entry) => entry && [entry.path, entry.jsonPath].some((rel) => rel && String(rel).replace(/\\/g, '/').startsWith(prefix)))
    const seenPaths = new Set()
    const refPaths = new Set()
    for (const entry of entries) {
      const rel = entry.path ? String(entry.path).replace(/\\/g, '/') : ''
      if (!rel || seenPaths.has(rel)) continue
      seenPaths.add(rel)
      refPaths.add(rel)
      if (entry.jsonPath) refPaths.add(String(entry.jsonPath).replace(/\\/g, '/'))
      if (!(await fs.stat(path.join(dir, ...rel.split('/'))).then((st) => st.isFile(), () => false))) {
        add('epv-archive-missing', 'error', order, `第 ${order} 集归档 md 缺失：${rel}`, refsOf(rel))
      }
      if (entry.jsonPath == null) add('epv-archive-json-missing', 'warn', order, `第 ${order} 集归档条目缺 jsonPath（revision ${entry.revision}）`, refsOf(rel))
      else if (!(await fs.stat(path.join(dir, ...String(entry.jsonPath).replace(/\\/g, '/').split('/'))).then((st) => st.isFile(), () => false))) {
        add('epv-archive-missing', 'error', order, `第 ${order} 集归档 JSON 缺失：${entry.jsonPath}`, refsOf(String(entry.jsonPath)))
      }
    }
    const archiveDir = path.join(dir, ...(`${ARCHIVE_ROOT}/${stem}`).split('/'))
    for (const name of await fs.readdir(archiveDir).catch(() => [])) {
      const rel = `${ARCHIVE_ROOT}/${stem}/${name}`
      if (!refPaths.has(rel)) add('epv-archive-orphan', 'warn', order, `第 ${order} 集归档文件未被引用：${rel}`, refsOf(rel))
    }
    // 5) storyboard excerpt suspect
    const storyboardMdRel = `分镜/${stem}.分镜.md`
    const storyboardMd = await readText(path.join(dir, ...storyboardMdRel.split('/')))
    if (storyboardMd !== null) {
      const storyboardJson = await readJson(path.join(dir, '.aidrama', 'storyboard', `${stem}.md.json`))
      let excerpts = Array.isArray(storyboardJson) ? storyboardJson.map((shot) => String(shot && shot.scriptExcerpt || '')).filter(Boolean) : []
      if (!excerpts.length) excerpts = parseExcerptTable(storyboardMd)
      const excerpt = excerpts.join('\n').trim()
      const body = String((json && json.body) || (mdParsed && mdParsed.body) || '').trim()
      if (excerpt && body && !body.includes(excerpt.slice(0, 20)) && !excerpt.includes(body.slice(0, 20))) {
        add('epv-storyboard-body-suspect', 'info', order, `第 ${order} 集分镜剧本摘录与正文无交集（粗检）`, refsOf(storyboardMdRel, mdRel))
      }
    }
    // 6) deprecated glossary terms：按 kind 作用域 + 最长匹配优先
    if (glossary) {
      const allEntries = glossaryEntries(glossary)
      const deprecated = allEntries.filter((entry) => entry.deprecated)
      const messageExtra = (entry) => (entry.replacedBy ? `；建议改用「${entry.replacedBy}」` : '')
      // 6a) episode-title：只查标题类位置，不在正文里找道具/术语。
      for (const entry of deprecated.filter((item) => item.kind === 'episode-title')) {
        const titleSpots = [
          { value: mdTitle, ref: mdRel, severity: 'warn', where: 'md 标题' },
          { value: jsonTitle, ref: jsonRel, severity: 'warn', where: 'canonical JSON title' },
          { value: outlineTitle || '', ref: '.aidrama/outline.json', severity: 'warn', where: 'outline title' },
        ]
        let reported = false
        for (const spot of titleSpots) {
          if (!spot.value || reported) continue
          let pos = spot.value.indexOf(entry.name)
          while (pos >= 0) {
            const best = longestMatchAt(spot.value, pos, allEntries.filter((item) => item.kind === 'episode-title'))
            if (best && best.deprecated && best.kind === 'episode-title') {
              add('epv-deprecated-term', spot.severity, order, `第 ${order} 集${spot.where}出现废弃标题名「${entry.name}」${messageExtra(entry)}`, refsOf('.aidrama/glossary.json', spot.ref), { term: entry.name, line: 1, kind: entry.kind })
              reported = true
              break
            }
            pos = spot.value.indexOf(entry.name, pos + entry.name.length)
          }
        }
        for (const noteRel of await listNoteFiles(dir)) {
          const noteText = await readText(path.join(dir, ...noteRel.split('/')))
          if (!noteText) continue
          let pos = noteText.indexOf(entry.name)
          let noteReported = false
          while (pos >= 0) {
            const best = longestMatchAt(noteText, pos, allEntries.filter((item) => item.kind === 'episode-title'))
            if (best && best.deprecated && best.kind === 'episode-title') {
              const line = noteText.slice(0, pos).split(/\r?\n/).length
              add('epv-deprecated-term', 'info', order, `第 ${order} 集构想笔记出现废弃标题名「${entry.name}」（低置信，第 ${line} 行）${messageExtra(entry)}`, refsOf('.aidrama/glossary.json', noteRel), { term: entry.name, line, kind: entry.kind })
              noteReported = true
              break
            }
            pos = noteText.indexOf(entry.name, pos + entry.name.length)
          }
          if (noteReported) break
        }
      }
      // 6b) prop/term：只查正文；最长匹配优先，避免「灰苔粉末」被「灰苔」误伤。
      const body = String((json && json.body) || (mdParsed && mdParsed.body) || '')
      const bodyEntries = deprecated.filter((item) => item.kind !== 'episode-title')
      if (bodyEntries.length) {
        const reported = new Set()
        for (let pos = 0; pos < body.length; pos += 1) {
          const best = longestMatchAt(body, pos, allEntries.filter((item) => item.kind !== 'episode-title'))
          if (!best || !best.deprecated || best.kind === 'episode-title') continue
          const line = body.slice(0, pos).split(/\r?\n/).length
          const key = `${best.name}|${line}`
          if (reported.has(key)) continue
          reported.add(key)
          add('epv-deprecated-term', 'warn', order, `第 ${order} 集正文出现废弃术语「${best.name}」（第 ${line} 行）${messageExtra(best)}`, refsOf('.aidrama/glossary.json', mdRel), { term: best.name, line, kind: best.kind })
        }
      }
    }
  }
  const summary = {
    errors: items.filter((item) => item.severity === 'error').length,
    warns: items.filter((item) => item.severity === 'warn').length,
    infos: items.filter((item) => item.severity === 'info').length,
    total: items.length,
  }
  return { checkedEpisodes: checked, items, glossary: glossaryState, summary }
}
