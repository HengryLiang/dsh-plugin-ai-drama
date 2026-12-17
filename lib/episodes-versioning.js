/**
 * v0.16.363 剧本版本化 Phase A。
 *
 * 唯一真源：`.aidrama/episodes/第NNN集.json`
 * 渲染产物：`分集剧本/第NNN集.md`（LF）
 * 迁移归档：`归档/剧本/第NNN集/<ts>-rev0-legacy.md` 与原 md 全量备份 `.aidrama/backups/episode-versioning-<ts>/`
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import * as store from './store.js'

export const EPISODES_DIR = '.aidrama/episodes'
export const ARCHIVE_ROOT = '归档/剧本'
export const ARCHIVE_INDEX = '.aidrama/archive/episodes.json'
export const BACKUP_ROOT = '.aidrama/backups'
const MAX_TITLE = 120
const MAX_BODY = 400000
const TITLE_RE = /^#[ \t]*第[ \t]*(\d{1,4})[ \t]*集[ \t]*([^\r\n]*)$/
const sha = (value) => createHash('sha256').update(value).digest('hex')
const nowIso = () => new Date().toISOString()
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')

/** v0.16.368：同项目 (root,title) 进程内串行化迁移/单集写入。 */
const projectLocks = new Map()
async function withProjectLock(root, title, fn) {
  const key = path.resolve(store.projectDir(root, title))
  const previous = projectLocks.get(key) || Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  projectLocks.set(key, tail)
  try {
    return await run
  } finally {
    if (projectLocks.get(key) === tail) projectLocks.delete(key)
  }
}

function episodeError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

export function normalizeEpisodeOrder(value) {
  const order = Number(value)
  if (!Number.isInteger(order) || order < 0 || order > 9999) throw episodeError('invalid-args', 'episode 必须是 0..9999 的整数')
  return order
}

export function episodeStem(order) {
  return `第${String(normalizeEpisodeOrder(order)).padStart(3, '0')}集`
}

export function episodeJsonRel(order) {
  return `${EPISODES_DIR}/${episodeStem(order)}.json`
}

export function episodeMdRel(order) {
  return `分集剧本/${episodeStem(order)}.md`
}

/** JSON 真源渲染成 md；LF；格式 `# 第N集 <title>\n\n<body>`。 */
export function renderEpisodeMarkdown(order, title, body) {
  const head = title ? `# 第${numberOf(order)}集 ${title}` : `# 第${numberOf(order)}集`
  const text = body ? `${head}\n\n${body}` : head
  return text.endsWith('\n') ? text : `${text}\n`
}

function numberOf(order) {
  return normalizeEpisodeOrder(order)
}

/** v0.16.365 F7：识别并剥离 H1；允许 BOM/前导空行。 */
export function stripLeadingHeading(text) {
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '')
  const lines = raw.split(/\r?\n/)
  let index = 0
  while (index < lines.length && lines[index].trim() === '') index += 1
  const matched = TITLE_RE.exec(lines[index] || '')
  if (!matched) return { hasHeading: false, order: null, title: '', body: String(text == null ? '' : text) }
  let rest = lines.slice(index + 1)
  if (rest.length && rest[0].trim() === '') rest = rest.slice(1)
  let body = rest.join('\n').replace(/\n$/, '')
  return { hasHeading: true, order: Number(matched[1]), title: String(matched[2] || '').trim(), body }
}

/** 解析 md：首行（允许 BOM/前导空行）为 H1 时剥离；否则整篇作为 body。 */
export function parseEpisodeMarkdown(text) {
  const raw = String(text == null ? '' : text)
  const stripped = stripLeadingHeading(raw)
  if (stripped.hasHeading) return { title: stripped.title, body: stripped.body, hasTitle: true, order: stripped.order }
  return { title: '', body: raw.replace(/\n$/, ''), hasTitle: false, order: null }
}

function normalizeMdForCompare(text) {
  // 只规整末尾换行；BOM/CRLF 差异属于真实字节差异，不擅自改写原 md。
  return String(text == null ? '' : text).replace(/\n+$/, '\n')
}

function timestampName() {
  return stamp()
}

async function pathExists(file) {
  return fs.stat(file).then((st) => st.isFile(), () => false)
}

async function readJsonIfExists(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { return null }
}

async function writeJson(dir, rel, value) {
  await store.guardedProjectWrite(dir, rel, JSON.stringify(value, null, 2) + '\n')
}

async function listMdFiles(dir) {
  const episodeDir = path.join(dir, '分集剧本')
  let names = []
  try { names = await fs.readdir(episodeDir) } catch { return [] }
  return names
    .filter((name) => /^第\d+集\.md$/.test(name))
    .map((name) => ({ name, order: Number(name.match(/^第(\d+)集/)[1]) }))
    .sort((a, b) => a.order - b.order)
}

async function readEpisodeRecord(dir, order) {
  return readJsonIfExists(path.join(dir, ...episodeJsonRel(order).split('/')))
}

/** 第一次迁移前备份全部 md；已存在迁移备份时不重复创建。 */
async function ensureMigrationBackup(dir, mdFiles) {
  let dirs = []
  try { dirs = await fs.readdir(path.join(dir, '.aidrama', 'backups')) } catch { dirs = [] }
  const existing = dirs.filter((name) => name.startsWith('episode-versioning-')).sort()
  if (existing.length) return { backupRel: `${BACKUP_ROOT}/${existing[existing.length - 1]}`, created: false }
  const backupRel = `${BACKUP_ROOT}/episode-versioning-${timestampName()}`
  await store.guardedProjectMkdir(dir, backupRel)
  const entries = []
  for (const item of mdFiles) {
    const buffer = await fs.readFile(path.join(dir, '分集剧本', item.name)).catch(() => null)
    if (buffer === null) {
      // 不可读/非普通文件：不中断迁移备份；列表仍可见，title 由入口读取失败置空。
      entries.push({ file: item.name, order: item.order, sha256: null, title: '', equivalent: false, unreadable: true })
      continue
    }
    await store.guardedProjectWriteBinary(dir, `${backupRel}/${item.name}`, buffer)
    entries.push({ file: item.name, order: item.order, sha256: sha(buffer), title: parseEpisodeMarkdown(buffer.toString('utf8')).title, equivalent: false })
  }
  return { backupRel, created: true, entries }
}

async function writeManifest(dir, backup, mdFiles) {
  const entries = []
  for (const item of mdFiles) {
    const raw = await fs.readFile(path.join(dir, '分集剧本', item.name), 'utf8').catch(() => '')
    const record = await readEpisodeRecord(dir, item.order)
    const rendered = record ? renderEpisodeMarkdown(item.order, record.title, record.body) : ''
    const equivalent = Boolean(record) && normalizeMdForCompare(raw) === normalizeMdForCompare(rendered)
    entries.push({
      file: item.name,
      order: item.order,
      sha256: sha(raw),
      title: record ? String(record.title || '') : parseEpisodeMarkdown(raw).title,
      equivalent,
      ...(equivalent ? {} : { diff: 'md-bytes-not-equal-to-rendered (kept original md)' }),
    })
  }
  await writeJson(dir, `${backup.backupRel}/manifest.json`, { schemaVersion: 1, createdAt: nowIso(), files: entries, entries })
  return entries
}

async function addArchiveIndex(dir, entries) {
  const current = await readJsonIfExists(path.join(dir, ...ARCHIVE_INDEX.split('/')))
  const doc = current && typeof current === 'object' && !Array.isArray(current) ? current : { schemaVersion: 1, entries: [] }
  if (!Array.isArray(doc.entries)) doc.entries = []
  const keyOf = (entry) => `${String(entry && entry.path || '')}\u0001${String(entry && entry.jsonPath || '')}\u0001${String(entry && entry.revision)}`
  const seen = new Set(doc.entries.map(keyOf))
  for (const entry of entries) {
    const key = keyOf(entry)
    if (seen.has(key)) continue
    seen.add(key)
    doc.entries.push(entry)
  }
  await writeJson(dir, ARCHIVE_INDEX, doc)
  return doc
}

function archiveRelKey(rel) {
  return String(rel || '').replace(/\\/g, '/')
}

/** 索引 + 全部 canonical JSON 的 archive[] 引用集合与条目。 */
async function collectArchiveState(dir) {
  const entries = []
  const refs = new Set()
  const add = (entry) => {
    if (!entry || typeof entry !== 'object') return
    entries.push(entry)
    if (entry.path) refs.add(archiveRelKey(entry.path))
    if (entry.jsonPath) refs.add(archiveRelKey(entry.jsonPath))
  }
  const index = await readJsonIfExists(path.join(dir, ...ARCHIVE_INDEX.split('/')))
  for (const entry of Array.isArray(index && index.entries) ? index.entries : []) add(entry)
  const episodesDir = path.join(dir, ...EPISODES_DIR.split('/'))
  const names = await fs.readdir(episodesDir).catch(() => [])
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue
    const record = await readJsonIfExists(path.join(episodesDir, name))
    for (const entry of Array.isArray(record && record.archive) ? record.archive : []) add(entry)
  }
  return { entries, refs, index }
}

async function archiveFilesExist(dir, entry) {
  if (!entry || !entry.path || !entry.jsonPath) return false
  const md = path.join(dir, ...String(entry.path).replace(/\\/g, '/').split('/'))
  const json = path.join(dir, ...String(entry.jsonPath).replace(/\\/g, '/').split('/'))
  return (await pathExists(md)) && (await pathExists(json))
}

async function findExistingArchive(dir, order, revision, sha256, state = null) {
  const snapshot = state || await collectArchiveState(dir)
  for (const entry of snapshot.entries) {
    if (Number(entry.order) !== Number(order)) continue
    if (Number(entry.revision) !== Number(revision)) continue
    if (String(entry.sha256 || '') !== String(sha256 || '')) continue
    if (await archiveFilesExist(dir, entry)) return entry
  }
  return null
}

/** v0.16.368：删除同 (order,revision,sha256) 中未被索引/JSON 引用的重复归档；不同 sha 一律保留。 */
async function pruneDuplicateArchivesUnlocked(dir) {
  const state = await collectArchiveState(dir)
  const removed = []
  const warnings = []
  const rootDir = path.join(dir, ...ARCHIVE_ROOT.split('/'))
  const episodeDirs = await fs.readdir(rootDir).catch(() => [])
  for (const episodeDirName of episodeDirs) {
    const orderMatch = /^第(\d+)集$/.exec(episodeDirName)
    if (!orderMatch) continue
    const order = Number(orderMatch[1])
    const absDir = path.join(rootDir, episodeDirName)
    const names = await fs.readdir(absDir).catch(() => [])
    const groups = new Map()
    for (const name of names) {
      const matched = /-rev(\d+)(?:-legacy)?\.(md|json)$/.exec(name)
      if (!matched) continue
      const rel = `${ARCHIVE_ROOT}/${episodeDirName}/${name}`
      const buffer = await fs.readFile(path.join(absDir, name)).catch(() => null)
      if (buffer === null) {
        warnings.push({ code: 'prune-unreadable', path: rel })
        continue
      }
      const key = `${order}|${matched[1]}|${sha(buffer)}|${matched[2]}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(rel)
    }
    for (const files of groups.values()) {
      if (files.length < 2) continue
      const referenced = files.filter((rel) => state.refs.has(archiveRelKey(rel)))
      if (!referenced.length) continue
      for (const rel of files) {
        if (state.refs.has(archiveRelKey(rel))) continue
        try {
          await store.guardedProjectRemove(dir, rel)
          removed.push(rel)
        } catch (error) {
          warnings.push({ code: 'prune-failed', path: rel, message: error && error.message ? error.message : String(error) })
        }
      }
    }
  }
  // 清理 prune 后变空的归档目录（仅空目录）。
  for (const episodeDirName of episodeDirs) {
    const absDir = path.join(rootDir, episodeDirName)
    const names = await fs.readdir(absDir).catch(() => null)
    if (names && names.length === 0) await store.guardedProjectRemove(dir, `${ARCHIVE_ROOT}/${episodeDirName}`).catch(() => {})
  }
  return { removed, warnings }
}

export async function pruneDuplicateArchives(root, title) {
  return withProjectLock(root, title, () => pruneDuplicateArchivesUnlocked(store.projectDir(root, title)))
}

/** v0.16.364 F1/F2：归档 md + canonical JSON 两份；返回与索引一致的 archive 条目。 */
function buildArchiveEntry(dir, order, revision, title, body, supersededBy, options = {}) {
  const stem = episodeStem(order)
  const base = `${ARCHIVE_ROOT}/${stem}/${timestampName()}-rev${revision}${options.legacy ? '-legacy' : ''}`
  const mdRel = `${base}.md`
  const jsonRel = `${base}.json`
  const mdText = options.rawMd != null ? String(options.rawMd) : renderEpisodeMarkdown(order, title, body)
  const jsonObject = {
    schemaVersion: 1,
    order,
    title: String(title == null ? '' : title),
    body: String(body == null ? '' : body),
    revision,
    updatedAt: options.updatedAt || nowIso(),
  }
  const jsonText = JSON.stringify(jsonObject, null, 2) + '\n'
  return {
    entry: {
      revision,
      path: mdRel,
      jsonPath: jsonRel,
      sha256: sha(mdText),
      jsonSha256: sha(jsonText),
      title: String(title == null ? '' : title),
      supersededBy,
      at: nowIso(),
      ...(options.legacy ? { legacy: true } : {}),
    },
    mdRel,
    jsonRel,
    mdText,
    jsonText,
  }
}

async function writeArchiveFiles(dir, archive) {
  await store.guardedProjectWrite(dir, archive.mdRel, archive.mdText)
  await store.guardedProjectWrite(dir, archive.jsonRel, archive.jsonText)
}

/** 归档当前 revision 的 md + json，并 add-only 写全局索引；返回 canonical archive 条目。 */
async function archiveCurrent(dir, order, record, supersededBy, extra = {}) {
  const archive = buildArchiveEntry(dir, order, Number(record.revision) || 0, record.title, record.body, supersededBy, { updatedAt: record.updatedAt })
  Object.assign(archive.entry, extra)
  const existing = await findExistingArchive(dir, order, Number(record.revision) || 0, archive.entry.sha256)
  if (existing) {
    const merged = { ...existing, ...extra }
    const index = await readJsonIfExists(path.join(dir, ...ARCHIVE_INDEX.split('/')))
    const doc = index && typeof index === 'object' && !Array.isArray(index) ? index : { schemaVersion: 1, entries: [] }
    if (!Array.isArray(doc.entries)) doc.entries = []
    const at = doc.entries.findIndex((entry) => entry && entry.path === merged.path && entry.jsonPath === merged.jsonPath)
    if (at >= 0) doc.entries[at] = merged
    else doc.entries.push(merged)
    await writeJson(dir, ARCHIVE_INDEX, doc)
    return merged
  }
  await writeArchiveFiles(dir, archive)
  await addArchiveIndex(dir, [archive.entry])
  return archive.entry
}

/** 迁移：幂等；已有 JSON 跳过；v0.16.364 F5 两阶段提交。 */
async function ensureEpisodesVersionedUnlocked(root, title) {
  const dir = store.projectDir(root, title)
  const backfill = await backfillLegacyArchivesUnlocked(root, title, {})
  const mdFiles = await listMdFiles(dir)
  if (!mdFiles.length) return { migrated: 0, backup: null, backfill, prune: await pruneDuplicateArchivesUnlocked(dir) }
  const missing = []
  for (const item of mdFiles) {
    if (!(await readEpisodeRecord(dir, item.order))) missing.push(item)
  }
  if (!missing.length) return { migrated: 0, backup: null, backfill, prune: await pruneDuplicateArchivesUnlocked(dir) }
  const backup = await ensureMigrationBackup(dir, mdFiles)
  const archiveState = await collectArchiveState(dir)
  const ts = timestampName()
  const plans = []
  for (const item of missing) {
    const mdFile = path.join(dir, '分集剧本', item.name)
    const raw = await fs.readFile(mdFile, 'utf8').catch(() => null)
    if (raw === null) continue // 不可读文件不迁移，也不阻断其它集
    const parsed = parseEpisodeMarkdown(raw)
    const updatedAt = nowIso()
    const candidate = buildArchiveEntry(dir, item.order, 0, parsed.title, parsed.body, 1, { legacy: true, rawMd: raw, updatedAt })
    const existing = await findExistingArchive(dir, item.order, 0, candidate.entry.sha256, archiveState)
    const archive = existing
      ? { entry: existing, mdRel: existing.path, jsonRel: existing.jsonPath, mdText: null, jsonText: null, skipWrite: true }
      : candidate
    const record = {
      schemaVersion: 1,
      order: item.order,
      title: parsed.title,
      body: parsed.body,
      revision: 1,
      updatedAt,
      legacy: { fromMd: true, legacyTitle: parsed.title },
      archive: [archive.entry],
    }
    const rendered = renderEpisodeMarkdown(item.order, parsed.title, parsed.body)
    const writeMd = normalizeMdForCompare(raw) === normalizeMdForCompare(rendered)
    plans.push({ item, raw, record, archive, rendered, writeMd })
  }
  if (!plans.length) {
    return { migrated: 0, backup: backup.backupRel, manifest: await writeManifest(dir, backup, mdFiles), backfill, prune: await pruneDuplicateArchivesUnlocked(dir) }
  }
  const tempRel = `${EPISODES_DIR}/.tmp-${ts}`
  const indexPath = path.join(dir, ...ARCHIVE_INDEX.split('/'))
  const previousIndexRaw = await fs.readFile(indexPath, 'utf8').catch(() => null)
  try {
    // 阶段 1：全部内容先写临时区（任何失败都不会碰正式位置）
    await store.guardedProjectMkdir(dir, tempRel)
    for (const plan of plans) {
      const stem = episodeStem(plan.item.order)
      await writeJson(dir, `${tempRel}/${stem}.json`, plan.record)
      if (!plan.archive.skipWrite) {
        await store.guardedProjectWrite(dir, `${tempRel}/archive/${stem}/${path.basename(plan.archive.mdRel)}`, plan.archive.mdText)
        await store.guardedProjectWrite(dir, `${tempRel}/archive/${stem}/${path.basename(plan.archive.jsonRel)}`, plan.archive.jsonText)
      }
    }
    // 阶段 2：提交正式 JSON/归档/md；任一步失败则回滚已写文件与索引
    const written = []
    try {
      for (const plan of plans) {
        if (!plan.archive.skipWrite) {
          await store.guardedProjectWrite(dir, plan.archive.mdRel, plan.archive.mdText); written.push(plan.archive.mdRel)
          await store.guardedProjectWrite(dir, plan.archive.jsonRel, plan.archive.jsonText); written.push(plan.archive.jsonRel)
        }
        await writeJson(dir, episodeJsonRel(plan.item.order), plan.record); written.push(episodeJsonRel(plan.item.order))
        if (plan.writeMd) {
          await store.guardedProjectWrite(dir, episodeMdRel(plan.item.order), plan.rendered)
          written.push(episodeMdRel(plan.item.order))
        }
      }
      const current = previousIndexRaw ? JSON.parse(previousIndexRaw) : { schemaVersion: 1, entries: [] }
      if (!Array.isArray(current.entries)) current.entries = []
      const indexKeys = new Set(current.entries.map((entry) => `${entry && entry.path}\u0001${entry && entry.jsonPath}`))
      for (const plan of plans) {
        const entry = plan.archive.entry
        const key = `${entry.path}\u0001${entry.jsonPath}`
        if (!indexKeys.has(key)) { indexKeys.add(key); current.entries.push(entry) }
      }
      await writeJson(dir, ARCHIVE_INDEX, current)
      written.push(ARCHIVE_INDEX)
      const manifest = await writeManifest(dir, backup, mdFiles)
      await store.guardedProjectRemove(dir, tempRel).catch(() => {})
      const prune = await pruneDuplicateArchivesUnlocked(dir)
      return { migrated: plans.length, backup: backup.backupRel, manifest, backfill, prune }
    } catch (error) {
      // 失败：移除本次已提交的正式文件；恢复 md 原字节与旧索引；临时区在 finally 清理。
      for (const rel of written.reverse()) {
        await store.guardedProjectRemove(dir, rel).catch(() => {})
      }
      for (const plan of plans) {
        await store.guardedProjectWrite(dir, episodeMdRel(plan.item.order), plan.raw).catch(() => {})
      }
      if (previousIndexRaw !== null) await store.guardedProjectWrite(dir, ARCHIVE_INDEX, previousIndexRaw).catch(() => {})
      else await store.guardedProjectRemove(dir, ARCHIVE_INDEX).catch(() => {})
      await cleanupEmptyArchiveDirs(dir, plans).catch(() => {})
      throw error
    }
  } catch (error) {
    await store.guardedProjectRemove(dir, tempRel).catch(() => {})
    throw error
  }
}

/** v0.16.366：失败回滚后清理空的归档目录（仅无文件时移除）。 */
async function cleanupEmptyArchiveDirs(dir, plans) {
  const dirs = new Set()
  for (const plan of plans) {
    const rel = plan.archive.mdRel
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'))
  }
  for (const rel of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
    const names = await fs.readdir(path.join(dir, ...rel.split('/'))).catch(() => null)
    if (names && names.length === 0) await store.guardedProjectRemove(dir, rel).catch(() => {})
  }
}


/** 迁移入口：同项目进程内串行化，临界区内重新检查 JSON。 */
export async function ensureEpisodesVersioned(root, title) {
  return withProjectLock(root, title, () => ensureEpisodesVersionedUnlocked(root, title))
}


function isArchiveForOrder(entry, order) {
  const prefix = `${ARCHIVE_ROOT}/${episodeStem(order)}/`
  return [entry && entry.path, entry && entry.jsonPath].some((rel) => rel && archiveRelKey(rel).startsWith(prefix))
}

function isLegacyArchive(entry) {
  return Boolean(entry && (entry.legacy || Number(entry.revision) === 0 || /-rev0-legacy\.(md|json)$/.test(String(entry.path || entry.jsonPath || ''))))
}

function versionEntryFor(order, entry, mdText, jsonText, mdStat, jsonStat) {
  const mdHash = mdText === null ? null : sha(mdText)
  const jsonHash = jsonText === null ? null : sha(jsonText)
  let parsed = { title: '' }
  if (jsonText !== null) {
    try { parsed = JSON.parse(jsonText) } catch { parsed = { title: '' } }
  } else if (mdText !== null) {
    parsed = parseEpisodeMarkdown(mdText)
  }
  return {
    revision: Number(entry.revision),
    kind: isLegacyArchive(entry) ? 'legacy' : 'archive',
    path: entry.path,
    mdPath: entry.path,
    jsonPath: entry.jsonPath || null,
    mdHash,
    jsonHash,
    title: String(entry.title || parsed.title || ''),
    at: entry.at || (parsed && parsed.updatedAt) || (jsonStat ? jsonStat.mtime.toISOString() : (mdStat ? mdStat.mtime.toISOString() : null)),
    supersededBy: entry.supersededBy === undefined ? null : entry.supersededBy,
    size: mdStat ? mdStat.size : (jsonStat ? jsonStat.size : null),
  }
}

/** v0.16.369：list 只读；未迁移项目不触发迁移、不写盘。 */
export async function listEpisodeVersions(root, title, order, options = {}) {
  order = normalizeEpisodeOrder(order)
  // v0.16.370：已迁移项目的 v363 legacy 归档先回填（未迁移项目无 episodes 目录，不会写盘）。
  await backfillLegacyArchives(root, title)
  const dir = store.projectDir(root, title)
  const jsonRel = episodeJsonRel(order)
  const mdRel = episodeMdRel(order)
  const jsonAbs = path.join(dir, ...jsonRel.split('/'))
  const mdAbs = path.join(dir, ...mdRel.split('/'))
  const rawJson = await fs.readFile(jsonAbs, 'utf8').catch(() => null)
  const mdText = await fs.readFile(mdAbs, 'utf8').catch(() => null)
  const mdStat = await fs.stat(mdAbs).catch(() => null)
  let record = null
  if (rawJson !== null) {
    try { record = JSON.parse(rawJson) } catch { record = null }
  }
  const versions = []
  if (record) {
    versions.push({
      revision: Number(record.revision),
      kind: 'current',
      path: mdRel,
      mdPath: mdRel,
      jsonPath: jsonRel,
      mdHash: mdText === null ? null : sha(mdText),
      jsonHash: sha(rawJson),
      currentHash: sha(rawJson),
      title: String(record.title || ''),
      at: record.updatedAt || (mdStat ? mdStat.mtime.toISOString() : null),
      supersededBy: null,
      size: mdStat ? mdStat.size : null,
    })
  } else if (mdText !== null) {
    // 未迁移旧项目：返回 legacy current（revision 0），绝不触发迁移。
    const parsed = parseEpisodeMarkdown(mdText)
    versions.push({
      revision: 0,
      kind: 'current',
      path: mdRel,
      mdPath: mdRel,
      jsonPath: null,
      mdHash: sha(mdText),
      jsonHash: null,
      currentHash: null,
      title: parsed.title,
      at: mdStat ? mdStat.mtime.toISOString() : null,
      supersededBy: null,
      size: mdStat ? mdStat.size : null,
      legacy: true,
    })
  }
  const state = await collectArchiveState(dir)
  const entries = [...(record && Array.isArray(record.archive) ? record.archive : []), ...state.entries]
  const seen = new Set()
  const seenPaths = new Set()
  for (const entry of entries) {
    if (!entry || !isArchiveForOrder(entry, order)) continue
    const revision = Number(entry.revision)
    if (!Number.isInteger(revision)) continue
    const rel = entry.path ? archiveRelKey(entry.path) : ''
    if (!rel) continue
    if (seenPaths.has(rel)) continue
    seenPaths.add(rel)
    const abs = path.join(dir, ...rel.split('/'))
    const archiveMd = await fs.readFile(abs, 'utf8').catch(() => null)
    const archiveMdStat = await fs.stat(abs).catch(() => null)
    const jsonRelPath = entry.jsonPath ? archiveRelKey(entry.jsonPath) : ''
    const archiveJson = jsonRelPath ? await fs.readFile(path.join(dir, ...jsonRelPath.split('/')), 'utf8').catch(() => null) : null
    const archiveJsonStat = jsonRelPath ? await fs.stat(path.join(dir, ...jsonRelPath.split('/'))).catch(() => null) : null
    const item = versionEntryFor(order, entry, archiveMd, archiveJson, archiveMdStat, archiveJsonStat)
    const key = `${item.revision}|${item.jsonHash || ''}|${item.mdHash || ''}`
    if (seen.has(key)) continue
    seen.add(key)
    if (options.includeLegacy === false && item.kind === 'legacy') continue
    versions.push(item)
  }
  versions.sort((a, b) => {
    const ar = a.revision == null ? -1 : Number(a.revision)
    const br = b.revision == null ? -1 : Number(b.revision)
    if (br !== ar) return br - ar
    return String(a.path).localeCompare(String(b.path))
  })
  return { order, versions }
}

async function readRestoreTarget(dir, order, revision) {
  const state = await collectArchiveState(dir)
  const record = await readEpisodeRecord(dir, order)
  const entries = [...(record && Array.isArray(record.archive) ? record.archive : []), ...state.entries]
  for (const entry of entries) {
    if (!entry || !isArchiveForOrder(entry, order) || Number(entry.revision) !== revision) continue
    const jsonRel = entry.jsonPath ? archiveRelKey(entry.jsonPath) : ''
    if (jsonRel) {
      const raw = await fs.readFile(path.join(dir, ...jsonRel.split('/')), 'utf8').catch(() => null)
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw)
          if (typeof parsed.title === 'string' && typeof parsed.body === 'string') return { title: parsed.title, body: parsed.body }
        } catch { /* fall through to md */ }
      }
    }
    const mdRel = entry.path ? archiveRelKey(entry.path) : ''
    if (mdRel) {
      const raw = await fs.readFile(path.join(dir, ...mdRel.split('/')), 'utf8').catch(() => null)
      if (raw !== null) {
        const parsed = parseEpisodeMarkdown(raw)
        return { title: parsed.title, body: parsed.body }
      }
    }
  }
  return null
}

/** v0.16.369：restore 生成新 revision，不删除任何历史；审批由工具层完成。 */
async function restoreEpisodeVersionUnlocked(root, title, order, revision, options = {}) {
  order = normalizeEpisodeOrder(order)
  await backfillLegacyArchivesUnlocked(root, title, {})
  revision = Number(revision)
  if (!Number.isInteger(revision) || revision < 0) throw episodeError('invalid-args', 'revision 必须是 ≥0 的整数')
  const dir = store.projectDir(root, title)
  const file = path.join(dir, ...episodeJsonRel(order).split('/'))
  const rawJson = await fs.readFile(file, 'utf8').catch(() => null)
  if (rawJson === null) throw episodeError('not-found', `第 ${order} 集还没有版本化剧本`)
  const record = JSON.parse(rawJson)
  const currentRevision = Number(record.revision) || 0
  const currentHash = sha(rawJson)
  if (options.expectedRevision === undefined || options.expectedRevision === null) throw episodeError('invalid-args', 'restore 必须提供 expectedRevision')
  const expected = Number(options.expectedRevision)
  if (!Number.isInteger(expected) || expected < 1) throw episodeError('invalid-args', 'expectedRevision 必须是正整数')
  if (expected !== currentRevision) throw episodeError('conflict', `分集剧本 revision 冲突：当前 ${currentRevision}，期望 ${expected}`, { currentRevision, currentHash })
  if (revision === currentRevision) throw episodeError('invalid-args', `revision ${revision} 已是当前版本，无需恢复`)
  const target = await readRestoreTarget(dir, order, revision)
  if (!target) throw episodeError('not-found', `第 ${order} 集没有可恢复的 revision ${revision}（或归档不可读）`)
  const archiveEntry = await archiveCurrent(dir, order, record, currentRevision + 1, { restoredFrom: revision })
  const oldTitle = String(record.title || '')
  const oldBody = String(record.body || '')
  const changedFields = []
  if (target.title !== oldTitle) changedFields.push('title')
  if (target.body !== oldBody) changedFields.push('body')
  const next = {
    ...record,
    schemaVersion: 1,
    order,
    title: target.title,
    body: target.body,
    revision: currentRevision + 1,
    updatedAt: nowIso(),
    restoredFrom: revision,
    archive: [...(Array.isArray(record.archive) ? record.archive : []), archiveEntry],
  }
  if (record.legacy) next.legacy = record.legacy
  await writeJson(dir, episodeJsonRel(order), next)
  const rendered = renderEpisodeMarkdown(order, target.title, target.body)
  await store.guardedProjectWrite(dir, episodeMdRel(order), rendered)
  const prune = await pruneDuplicateArchivesUnlocked(dir)
  return {
    ok: true,
    order,
    revision: next.revision,
    restoredFrom: revision,
    changedFields,
    before: { title: oldTitle, bodyHash: sha(oldBody), revision: currentRevision },
    after: { title: target.title, bodyHash: sha(target.body), revision: next.revision },
    archivePath: archiveEntry.path,
    rendered: { md: true, mdHash: sha(rendered) },
    ...(prune.warnings.length ? { warnings: prune.warnings } : {}),
  }
}

export async function restoreEpisodeVersion(root, title, order, revision, options = {}) {
  return withProjectLock(root, title, () => restoreEpisodeVersionUnlocked(root, title, order, revision, options))
}


function archiveOrderOfEntry(entry) {
  if (entry && Number.isInteger(Number(entry.order))) return Number(entry.order)
  const text = String(entry && (entry.path || entry.jsonPath) || '')
  const matched = /\/第(\d+)集\//.exec(text.replace(/\\/g, '/'))
  return matched ? Number(matched[1]) : null
}

/** v0.16.370：v363 迁移遗留的 md-only 归档 → 补 canonical JSON/jsonPath/archive[]/索引；幂等。 */
export async function backfillLegacyArchives(root, title, options = {}) {
  return withProjectLock(root, title, () => backfillLegacyArchivesUnlocked(root, title, options))
}

async function backfillLegacyArchivesUnlocked(root, title, options = {}) {
  const dir = store.projectDir(root, title)
  const dryRun = options.dryRun === true
  const episodesDir = path.join(dir, ...EPISODES_DIR.split('/'))
  const episodeNames = await fs.readdir(episodesDir).catch(() => [])
  if (!episodeNames.length) return { ok: true, dryRun, changes: [], written: [], backup: null, warnings: [] }
  const records = new Map()
  for (const name of episodeNames) {
    if (!/^第\d+集\.json$/.test(name)) continue
    const record = await readJsonIfExists(path.join(episodesDir, name))
    if (record) records.set(Number(record.order), record)
  }
  const indexPath = path.join(dir, ...ARCHIVE_INDEX.split('/'))
  const indexRaw = await fs.readFile(indexPath).catch(() => null)
  let index = null
  if (indexRaw !== null) {
    try { index = JSON.parse(indexRaw.toString('utf8')) } catch { index = null }
  }
  const indexDoc = index && typeof index === 'object' && !Array.isArray(index) ? index : { schemaVersion: 1, entries: [] }
  if (!Array.isArray(indexDoc.entries)) indexDoc.entries = []
  const entries = []
  for (const entry of indexDoc.entries) if (entry && entry.path) entries.push(entry)
  for (const record of records.values()) for (const entry of Array.isArray(record.archive) ? record.archive : []) if (entry && entry.path) entries.push(entry)
  const byPath = new Map()
  for (const entry of entries) {
    const key = archiveRelKey(entry.path)
    if (!byPath.has(key)) byPath.set(key, entry)
    else byPath.set(key, { ...byPath.get(key), ...entry })
  }
  const changes = []
  const warnings = []
  const plans = []
  for (const entry of byPath.values()) {
    const order = archiveOrderOfEntry(entry)
    if (!Number.isInteger(order)) { warnings.push({ code: 'backfill-no-order', path: entry.path }); continue }
    const record = records.get(order)
    if (!record) { warnings.push({ code: 'backfill-no-current', path: entry.path }); continue }
    const mdRel = archiveRelKey(entry.path)
    if (!mdRel.endsWith('.md')) { warnings.push({ code: 'backfill-non-md', path: mdRel }); continue }
    const mdAbs = path.join(dir, ...mdRel.split('/'))
    const mdText = await fs.readFile(mdAbs, 'utf8').catch(() => null)
    if (mdText === null) { warnings.push({ code: 'backfill-md-missing', path: mdRel }); continue }
    const jsonRel = mdRel.replace(/\.md$/, '.json')
    const jsonAbs = path.join(dir, ...jsonRel.split('/'))
    const existingJsonText = await fs.readFile(jsonAbs, 'utf8').catch(() => null)
    const canonical = (Array.isArray(record.archive) ? record.archive : []).find((item) => item && archiveRelKey(item.path) === mdRel)
    const indexed = indexDoc.entries.find((item) => item && archiveRelKey(item.path) === mdRel)
    const revision = Number(entry.revision)
    const legacy = Boolean(entry.legacy || revision === 0 || /-rev0-legacy\.md$/.test(mdRel))
    const parsed = parseEpisodeMarkdown(mdText)
    let existingJsonObject = null
    if (existingJsonText !== null) {
      try { existingJsonObject = JSON.parse(existingJsonText) } catch { existingJsonObject = null }
    }
    const noteNeeded = order === 3 && revision === 0 && legacy && !(existingJsonObject && existingJsonObject.note === 'hybrid: title changed before migration')
    let jsonText = existingJsonText
    if (jsonText === null || noteNeeded) {
      let jsonObject = existingJsonObject
      jsonObject = jsonObject || { schemaVersion: 1, order, title: parsed.title, body: parsed.body, revision, updatedAt: entry.at || nowIso() }
      if (!jsonObject || typeof jsonObject.title !== 'string' || typeof jsonObject.body !== 'string') {
        jsonObject = { schemaVersion: 1, order, title: parsed.title, body: parsed.body, revision, updatedAt: entry.at || nowIso() }
      }
      if (legacy && jsonObject.legacy === undefined) jsonObject.legacy = true
      if (noteNeeded) jsonObject.note = 'hybrid: title changed before migration'
      jsonText = JSON.stringify(jsonObject, null, 2) + '\n'
    }
    const jsonHash = sha(jsonText)
    let archiveNote = ''
    try {
      const parsedJson = JSON.parse(jsonText)
      archiveNote = typeof parsedJson.note === 'string' ? parsedJson.note : ''
    } catch { archiveNote = '' }
    const needEntry = !canonical || !indexed || canonical.jsonPath !== jsonRel || indexed.jsonPath !== jsonRel || canonical.jsonSha256 !== jsonHash || indexed.jsonSha256 !== jsonHash || (archiveNote !== '' && (canonical.note !== archiveNote || indexed.note !== archiveNote))
    const needJson = existingJsonText === null || noteNeeded
    if (!needEntry && !needJson) continue
    const nextEntry = {
      ...entry,
      order,
      revision,
      path: mdRel,
      jsonPath: jsonRel,
      sha256: sha(mdText),
      jsonSha256: jsonHash,
      title: parsed.title,
      supersededBy: entry.supersededBy === undefined ? revision + 1 : entry.supersededBy,
      at: entry.at || nowIso(),
      ...(legacy ? { legacy: true } : {}),
      ...(archiveNote ? { note: archiveNote } : {}),
    }
    plans.push({ order, mdRel, jsonRel, jsonText, nextEntry, record, jsonExisted: existingJsonText !== null, jsonOriginalText: existingJsonText })
    changes.push({ order, revision, mdPath: mdRel, jsonPath: jsonRel, writeJson: needJson, updateArchive: needEntry, legacy, note: noteNeeded })
  }
  if (!plans.length) return { ok: true, dryRun, changes, written: [], backup: null, warnings }
  if (dryRun) return { ok: true, dryRun, changes, written: [], backup: null, warnings }
  const backupRel = `${BACKUP_ROOT}/archive-backfill-${timestampName()}`
  const written = []
  let backup = backupRel
  try {
    await store.guardedProjectMkdir(dir, backupRel)
    written.push(backupRel)
    for (const name of await fs.readdir(episodesDir).catch(() => [])) {
      if (!/^第\d+集\.json$/.test(name)) continue
      const buffer = await fs.readFile(path.join(episodesDir, name)).catch(() => null)
      if (!buffer) continue
      const rel = `${backupRel}/episodes/${name}`
      await store.guardedProjectWriteBinary(dir, rel, buffer)
      written.push(rel)
    }
    if (indexRaw !== null) {
      const rel = `${backupRel}/archive/episodes.json`
      await store.guardedProjectWriteBinary(dir, rel, indexRaw)
      written.push(rel)
    }
    await writeJson(dir, `${backupRel}/affected.json`, { createdAt: nowIso(), archives: plans.map((plan) => plan.mdRel), dirs: [...new Set(plans.map((plan) => path.posix.dirname(plan.mdRel)))] })
    written.push(`${backupRel}/affected.json`)
  } catch (error) {
    throw episodeError('io-error', `archive-backfill 备份失败，已停止回填：${error && error.message ? error.message : String(error)}`)
  }
  const added = []
  const touchedRecords = new Map()
  const indexExisted = indexRaw !== null
  try {
    for (const plan of plans) {
      if (!plan.jsonText) continue
      if (!plan.jsonExisted) added.push(plan.jsonRel)
      await store.guardedProjectWrite(dir, plan.jsonRel, plan.jsonText)
      written.push(plan.jsonRel)
    }
    for (const plan of plans) {
      const record = plan.record
      const archive = Array.isArray(record.archive) ? record.archive.slice() : []
      const at = archive.findIndex((entry) => entry && archiveRelKey(entry.path) === plan.mdRel)
      if (at >= 0) archive[at] = plan.nextEntry
      else archive.push(plan.nextEntry)
      record.archive = archive
      touchedRecords.set(plan.order, record)
    }
    for (const [order, record] of touchedRecords) {
      await writeJson(dir, episodeJsonRel(order), record)
      written.push(episodeJsonRel(order))
    }
    const nextIndexEntries = indexDoc.entries.slice()
    for (const plan of plans) {
      const at = nextIndexEntries.findIndex((entry) => entry && archiveRelKey(entry.path) === plan.mdRel)
      if (at >= 0) nextIndexEntries[at] = plan.nextEntry
      else nextIndexEntries.push(plan.nextEntry)
    }
    indexDoc.entries = nextIndexEntries
    await writeJson(dir, ARCHIVE_INDEX, indexDoc)
    written.push(ARCHIVE_INDEX)
    return { ok: true, dryRun: false, changes, written, backup, warnings }
  } catch (error) {
    const removedAdded = []
    const restored = []
    const rollbackWarnings = []
    for (const rel of added) {
      try {
        await store.guardedProjectRemove(dir, rel)
        removedAdded.push(rel)
      } catch (rollbackError) {
        rollbackWarnings.push({ code: 'rollback-remove-failed', path: rel, message: rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError) })
      }
    }
    for (const plan of plans) {
      if (!plan.jsonExisted) continue
      try {
        await store.guardedProjectWrite(dir, plan.jsonRel, plan.jsonOriginalText)
        restored.push(plan.jsonRel)
      } catch (rollbackError) {
        rollbackWarnings.push({ code: 'rollback-archive-failed', path: plan.jsonRel, message: rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError) })
      }
    }
    for (const order of touchedRecords.keys()) {
      const rel = `${backupRel}/episodes/${episodeStem(order)}.json`
      try {
        const buffer = await fs.readFile(path.join(dir, ...rel.split('/')))
        await store.guardedProjectWrite(dir, episodeJsonRel(order), buffer.toString('utf8'))
        restored.push(episodeJsonRel(order))
      } catch (rollbackError) {
        rollbackWarnings.push({ code: 'rollback-record-failed', path: episodeJsonRel(order), message: rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError) })
      }
    }
    if (indexExisted) {
      try {
        const buffer = await fs.readFile(path.join(dir, ...`${backupRel}/archive/episodes.json`.split('/')))
        await store.guardedProjectWrite(dir, ARCHIVE_INDEX, buffer.toString('utf8'))
        restored.push(ARCHIVE_INDEX)
      } catch (rollbackError) {
        rollbackWarnings.push({ code: 'rollback-index-failed', path: ARCHIVE_INDEX, message: rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError) })
      }
    } else {
      try {
        await store.guardedProjectRemove(dir, ARCHIVE_INDEX)
        removedAdded.push(ARCHIVE_INDEX)
      } catch (rollbackError) {
        rollbackWarnings.push({ code: 'rollback-index-remove-failed', path: ARCHIVE_INDEX, message: rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError) })
      }
    }
    const rolledBack = rollbackWarnings.length === 0
    const failure = episodeError('write-failed', `archive-backfill 写入失败${rolledBack ? '，已整体回滚' : '，回滚不完整'}：${error && error.message ? error.message : String(error)}`)
    Object.assign(failure, { backup, rolledBack, restored, removedAdded, warnings: rollbackWarnings, written, added })
    throw failure
  }
}


function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw episodeError('invalid-args', 'patch 必须是非空对象')
  const keys = Object.keys(patch)
  if (!keys.length) throw episodeError('invalid-args', 'patch 不能为空对象')
  for (const key of keys) if (!['title', 'body', 'blocks'].includes(key)) throw episodeError('invalid-args', `patch 不支持字段：${key}；仅支持 title/body/blocks`)
  const out = {}
  if (Object.hasOwn(patch, 'title')) {
    if (typeof patch.title !== 'string') throw episodeError('invalid-args', 'patch.title 必须是字符串')
    if (patch.title.length > MAX_TITLE) throw episodeError('invalid-args', `patch.title 过长（上限 ${MAX_TITLE} 字）`)
    out.title = patch.title
  }
  if (Object.hasOwn(patch, 'body')) {
    if (typeof patch.body !== 'string') throw episodeError('invalid-args', 'patch.body 必须是字符串')
    if (patch.body.length > MAX_BODY) throw episodeError('invalid-args', `patch.body 过长（上限 ${MAX_BODY} 字）`)
    out.body = patch.body
  }
  if (Object.hasOwn(patch, 'blocks')) {
    if (Object.hasOwn(patch, 'body')) throw episodeError('invalid-args', 'patch.body 与 patch.blocks 不能同时提供')
    if (!Array.isArray(patch.blocks) || !patch.blocks.length) throw episodeError('invalid-args', 'patch.blocks 必须是非空数组')
    out.blocks = patch.blocks.map((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw episodeError('invalid-args', `patch.blocks[${index}] 必须是对象`)
      for (const key of Object.keys(item)) {
        if (!['op', 'match', 'text', 'afterMatch', 'position'].includes(key)) throw episodeError('invalid-args', `patch.blocks[${index}] 不支持字段：${key}`)
      }
      const op = item.op === undefined ? 'replace' : item.op
      if (!['replace', 'append', 'delete'].includes(op)) throw episodeError('invalid-args', `patch.blocks[${index}].op 只能是 replace/append/delete`)
      const position = item.position
      if (position !== undefined && position !== 'end') throw episodeError('invalid-args', `patch.blocks[${index}].position 仅支持 'end'`)
      const match = item.match === undefined ? '' : item.match
      const afterMatch = item.afterMatch === undefined ? '' : item.afterMatch
      if (match !== '' && typeof match !== 'string') throw episodeError('invalid-args', `patch.blocks[${index}].match 必须是字符串`)
      if (afterMatch !== '' && typeof afterMatch !== 'string') throw episodeError('invalid-args', `patch.blocks[${index}].afterMatch 必须是字符串`)
      const text = item.text === undefined ? null : item.text
      if (op === 'delete') {
        if (!String(match || afterMatch || '').trim()) throw episodeError('invalid-args', `patch.blocks[${index}]（delete）必须提供 match`)
        return { op, match: String(match || afterMatch), text: null, afterMatch: '', position: '' }
      }
      if (typeof text !== 'string') throw episodeError('invalid-args', `patch.blocks[${index}].text 必须是字符串`)
      if (op === 'append' && position === 'end') return { op, match: '', text, afterMatch: '', position: 'end' }
      if (!String(match || afterMatch || '').trim()) throw episodeError('invalid-args', `patch.blocks[${index}]（${op}）必须提供 match/afterMatch`)
      return { op, match: String(match || afterMatch), text, afterMatch: '', position: '' }
    })
  }
  return out
}

function headingBody(line) {
  return String(line || '').replace(/^##[ \t]*/, '').trim()
}

function blockMatches(heading, wanted) {
  const text = headingBody(heading)
  const target = String(wanted || '').replace(/^##[ \t]*/, '').trim()
  if (!target) return false
  if (text === target) return true
  if (!text.startsWith(target)) return false
  const boundary = text[target.length]
  return boundary === undefined || /[ \t:：]/.test(boundary)
}

function blockHits(lines, match) {
  const starts = []
  for (let i = 0; i < lines.length; i += 1) if (/^##[ \t]/.test(lines[i])) starts.push(i)
  const hits = starts.filter((start) => blockMatches(lines[start], match))
  if (hits.length !== 1) throw episodeError('invalid-args', `blocks.match「${match}」命中 ${hits.length} 块；必须恰好命中 1 块`)
  return { starts, start: hits[0] }
}

function applyBlocks(body, patchBlocks) {
  let current = String(body == null ? '' : body)
  for (const block of patchBlocks) {
    if (block.op === 'append' && block.position === 'end') {
      current = current.replace(/\n+$/, '')
      current = current ? `${current}\n\n${block.text}` : block.text
      continue
    }
    const lines = current.split('\n')
    const { starts, start } = blockHits(lines, block.match)
    const next = starts.find((pos) => pos > start)
    const end = next === undefined ? lines.length : next
    if (block.op === 'delete') {
      const remaining = [...lines.slice(0, start), ...lines.slice(end)]
      // v0.16.366 E1：不能删掉最后一个场景块（会得到空剧本 / 无 ## 块）。
      if (!remaining.some((line) => /^##[ \t]/.test(line))) {
        throw episodeError('invalid-args', '不能删除最后一个场景块（会得到空剧本）；如确需清空请用 body 显式替换')
      }
      current = remaining.join('\n')
      continue
    }
    if (block.op === 'append') {
      current = [...lines.slice(0, end), ...block.text.split('\n'), ...lines.slice(end)].join('\n')
      continue
    }
    // replace（默认）
    const heading = lines[start]
    const replacement = block.text.startsWith('##') ? block.text.split('\n') : [heading, '', ...block.text.split('\n')]
    current = [...lines.slice(0, start), ...replacement, ...lines.slice(end)].join('\n')
  }
  return current
}

function checkExpected(record, currentHash, options) {
  if (options.expectedRevision !== undefined && options.expectedRevision !== null) {
    const expected = Number(options.expectedRevision)
    if (!Number.isInteger(expected) || expected < 1) throw episodeError('invalid-args', 'expectedRevision 必须是正整数')
    if (expected !== record.revision) throw episodeError('conflict', `分集剧本 revision 冲突：当前 ${record.revision}，期望 ${expected}`, { currentRevision: record.revision, currentHash })
  }
  if (options.expectedHash !== undefined && options.expectedHash !== null) {
    if (typeof options.expectedHash !== 'string' || !/^[0-9a-f]{64}$/i.test(options.expectedHash.trim())) throw episodeError('invalid-args', 'expectedHash 必须是 64 位十六进制 sha256')
    const wanted = options.expectedHash.trim().toLowerCase()
    const bodyHash = sha(String(record.body == null ? '' : record.body))
    if (wanted !== currentHash && wanted !== bodyHash) throw episodeError('conflict', '分集剧本已被其他写入修改（expectedHash 不符），未写入', { currentRevision: record.revision, currentHash, currentBodyHash: bodyHash })
  }
}

/** 新工具 drama_upsert_episode 的服务实现。 */
async function upsertEpisodeUnlocked(root, title, order, patch, options = {}) {
  order = normalizeEpisodeOrder(order)
  await ensureEpisodesVersionedUnlocked(root, title)
  const dir = store.projectDir(root, title)
  const file = path.join(dir, ...episodeJsonRel(order).split('/'))
  const rawJson = await fs.readFile(file, 'utf8').catch(() => null)
  if (rawJson === null) throw episodeError('not-found', `第 ${order} 集还没有版本化剧本；单集回填不会新建剧集`)
  const record = JSON.parse(rawJson)
  const currentHash = sha(rawJson)
  checkExpected(record, currentHash, options)
  const parsedPatch = validatePatch(patch)
  const oldTitle = String(record.title || '')
  const oldBody = String(record.body || '')
  const oldHash = sha(oldBody)
  let bodyTitle = ''
  let bodyPatch = parsedPatch.body
  if (Object.hasOwn(parsedPatch, 'body')) {
    const stripped = stripLeadingHeading(bodyPatch)
    if (stripped.hasHeading) {
      if (Number(stripped.order) !== order) throw episodeError('invalid-args', `body 的 H1 集号是 ${stripped.order}，目标集是 ${order}；拒绝写入`)
      bodyPatch = stripped.body
      if (!Object.hasOwn(parsedPatch, 'title') && stripped.title && stripped.title !== oldTitle) bodyTitle = stripped.title
    }
    // v0.16.366 E2：归一化后 trim 为空一律拒绝（纯文本无 ## 仍合法；只拒绝空剧本）。
    if (!String(bodyPatch).trim()) throw episodeError('invalid-args', 'body 归一化后为空（禁止空剧本）')
  }
  const blocks = Object.hasOwn(parsedPatch, 'blocks')
    ? parsedPatch.blocks.map((block) => {
      if (block.op === 'delete') return block
      const stripped = stripLeadingHeading(block.text)
      if (stripped.hasHeading) {
        if (Number(stripped.order) !== order) throw episodeError('invalid-args', `blocks 的 H1 集号是 ${stripped.order}，目标集是 ${order}；拒绝写入`)
        if (!stripped.body.trim()) throw episodeError('invalid-args', 'blocks.text 剥离 H1 后为空')
        return { ...block, text: stripped.body }
      }
      return block
    })
    : null
  const nextTitle = Object.hasOwn(parsedPatch, 'title') ? parsedPatch.title : (bodyTitle || oldTitle)
  let nextBody = Object.hasOwn(parsedPatch, 'body') ? bodyPatch : oldBody
  if (blocks) nextBody = applyBlocks(nextBody, blocks)
  if (nextBody.length > MAX_BODY) throw episodeError('invalid-args', `patch.body 过长（上限 ${MAX_BODY} 字）`)
  const changedFields = []
  if (nextTitle !== oldTitle) changedFields.push('title')
  if (nextBody !== oldBody) changedFields.push('body')
  if (Object.hasOwn(parsedPatch, 'blocks')) changedFields.push('blocks')
  const archiveEntry = await archiveCurrent(dir, order, record, (Number(record.revision) || 0) + 1)
  const nextRevision = (Number(record.revision) || 0) + 1
  const next = {
    ...record,
    schemaVersion: 1,
    order,
    title: nextTitle,
    body: nextBody,
    revision: nextRevision,
    updatedAt: nowIso(),
    archive: [...(Array.isArray(record.archive) ? record.archive : []), archiveEntry],
  }
  if (record.legacy) next.legacy = record.legacy
  await writeJson(dir, episodeJsonRel(order), next)
  const rendered = renderEpisodeMarkdown(order, nextTitle, nextBody)
  await store.guardedProjectWrite(dir, episodeMdRel(order), rendered)
  const prune = await pruneDuplicateArchivesUnlocked(dir)
  return {
    ok: true,
    order,
    revision: next.revision,
    changedFields,
    titleFromBody: Boolean(bodyTitle),
    before: { title: oldTitle, bodyHash: oldHash, revision: Number(record.revision) || 0 },
    after: { title: nextTitle, bodyHash: sha(nextBody), revision: next.revision },
    archivePath: archiveEntry.path,
    archiveJsonPath: archiveEntry.jsonPath,
    rendered: { md: true, mdHash: sha(rendered) },
    ...(prune.warnings.length ? { warnings: prune.warnings } : {}),
  }
}

export async function upsertEpisode(root, title, order, patch, options = {}) {
  return withProjectLock(root, title, () => upsertEpisodeUnlocked(root, title, order, patch, options))
}

/**
 * episode-write / import / finalize restore 共用入口：输入完整 md 文本；创建或更新。
 * options: allowCreate(默认 true), expectedRevision, expectedHash。
 */
export async function writeEpisodeFromMarkdown(root, title, order, text, options = {}) {
  return withProjectLock(root, title, () => writeEpisodeFromMarkdownUnlocked(root, title, order, text, options))
}

async function writeEpisodeFromMarkdownUnlocked(root, title, order, text, options = {}) {
  order = normalizeEpisodeOrder(order)
  await ensureEpisodesVersionedUnlocked(root, title)
  const dir = store.projectDir(root, title)
  const incoming = String(text == null ? '' : text)
  const parsed = parseEpisodeMarkdown(incoming)
  if (parsed.hasHeading && Number(parsed.order) !== order) throw episodeError('invalid-args', `传入 md 的 H1 集号是 ${parsed.order}，目标集是 ${order}；拒绝写入`)
  const rawJson = await fs.readFile(path.join(dir, ...episodeJsonRel(order).split('/')), 'utf8').catch(() => null)
  const existing = rawJson === null ? null : JSON.parse(rawJson)
  if (!existing && options.allowCreate === false) throw episodeError('not-found', `第 ${order} 集还没有版本化剧本`)
  const currentHash = rawJson === null ? null : sha(rawJson)
  if (existing) checkExpected(existing, currentHash, options)
  const oldTitle = existing ? String(existing.title || '') : ''
  const oldBody = existing ? String(existing.body || '') : ''
  const nextTitle = parsed.hasTitle ? parsed.title : (existing ? oldTitle : '')
  const nextBody = parsed.body
  let archivePath = null
  let archiveJsonPath = null
  let archiveEntry = null
  if (existing) {
    archiveEntry = await archiveCurrent(dir, order, existing, (Number(existing.revision) || 0) + 1)
    archivePath = archiveEntry.path
    archiveJsonPath = archiveEntry.jsonPath
  }
  const next = {
    schemaVersion: 1,
    order,
    title: nextTitle,
    body: nextBody,
    revision: existing ? (Number(existing.revision) || 0) + 1 : 1,
    updatedAt: nowIso(),
    archive: [...(existing && Array.isArray(existing.archive) ? existing.archive : []), ...(archiveEntry ? [archiveEntry] : [])],
  }
  if (existing && existing.legacy) next.legacy = existing.legacy
  await writeJson(dir, episodeJsonRel(order), next)
  const firstLine = incoming.split(/\r?\n/, 1)[0] || ''
  // 新建时保留原 md 的标题行（例如「# 第007集」的补零风格）；更新时统一由 JSON 渲染为 # 第N集。
  const rendered = !existing && /^#/.test(firstLine)
    ? `${firstLine}\n\n${parsed.body}\n`
    : renderEpisodeMarkdown(order, nextTitle, nextBody)
  await store.guardedProjectWrite(dir, episodeMdRel(order), rendered)
  const prune = await pruneDuplicateArchivesUnlocked(dir)
  return {
    order,
    bytes: Buffer.byteLength(incoming, 'utf8'),
    revision: next.revision,
    archivePath,
    archiveJsonPath,
    hash: sha(rendered),
    changedFields: existing ? [oldTitle !== nextTitle ? 'title' : '', oldBody !== nextBody ? 'body' : ''].filter(Boolean) : ['title', 'body'],
    ...(prune.warnings.length ? { warnings: prune.warnings } : {}),
  }
}

/** 整体回滚：把最近一次迁移备份 md 覆盖回去，并删除 .aidrama/episodes/。 */
export async function rollbackLegacyEpisodes(root, title) {
  const dir = store.projectDir(root, title)
  let dirs = []
  try { dirs = await fs.readdir(path.join(dir, '.aidrama', 'backups')) } catch { dirs = [] }
  const backups = dirs.filter((name) => name.startsWith('episode-versioning-')).sort()
  if (!backups.length) throw episodeError('not-found', '没有 episode-versioning 迁移备份')
  const backupRel = `${BACKUP_ROOT}/${backups[backups.length - 1]}`
  const names = await fs.readdir(path.join(dir, ...backupRel.split('/')))
  let restored = 0
  for (const name of names) {
    if (!/^第\d+集\.md$/.test(name)) continue
    const buffer = await fs.readFile(path.join(dir, ...backupRel.split('/'), name))
    await store.guardedProjectWriteBinary(dir, `分集剧本/${name}`, buffer)
    restored += 1
  }
  await store.guardedProjectRemove(dir, EPISODES_DIR).catch(() => {})
  return { ok: true, backup: backupRel, restored }
}
