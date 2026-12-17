/**
 * v0.16.373：术语表（glossary）读写；仅 add/update，无 delete。
 * 文件 `.aidrama/glossary.json` canonical；写前 `.aidrama/history/glossary.<ts>.json` 快照。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import * as store from './store.js'

export const GLOSSARY_REL = '.aidrama/glossary.json'
export const GLOSSARY_HISTORY_ROOT = '.aidrama/history'
export const GLOSSARY_KINDS = ['episode-title', 'prop', 'term']
const allowedFields = new Set(['term', 'kind', 'aliases', 'deprecated', 'replacedBy', 'note', 'expectedHash'])
const locks = new Map()

const sha = (value) => createHash('sha256').update(value).digest('hex')
const nowIso = () => new Date().toISOString()
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')
const keyOf = (value) => String(value == null ? '' : value).trim().toLowerCase()

function glossaryError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

async function withLock(root, title, fn) {
  const dir = store.projectDir(root, title)
  const key = path.resolve(dir)
  const previous = locks.get(key) || Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  locks.set(key, tail)
  try { return await run } finally { if (locks.get(key) === tail) locks.delete(key) }
}

function canonicalText(doc) {
  const terms = (Array.isArray(doc.terms) ? doc.terms : []).slice().sort((a, b) => String(a.term).localeCompare(String(b.term)))
  return JSON.stringify({ schemaVersion: 1, updatedAt: doc.updatedAt || nowIso(), terms }, null, 2) + '\n'
}

async function readRaw(dir) {
  return fs.readFile(path.join(dir, ...GLOSSARY_REL.split('/')), 'utf8').catch(() => null)
}

function parseDoc(raw) {
  if (raw === null) return null
  try {
    const doc = JSON.parse(raw)
    if (doc && typeof doc === 'object' && Array.isArray(doc.terms)) return { schemaVersion: 1, updatedAt: doc.updatedAt || null, terms: doc.terms }
  } catch { /* fall through */ }
  return { schemaVersion: 1, updatedAt: null, terms: [] }
}

function validateString(value, label, max, optional = false) {
  if (value === undefined || value === null) {
    if (optional) return undefined
    throw glossaryError('invalid-args', `${label} 必填`)
  }
  if (typeof value !== 'string') throw glossaryError('invalid-args', `${label} 必须是字符串`)
  const text = value.trim()
  if (!text) throw glossaryError('invalid-args', `${label} 不能为空`)
  if (text.length > max) throw glossaryError('invalid-args', `${label} 过长（上限 ${max} 字）`)
  return text
}

function validateAliases(value, term) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw glossaryError('invalid-args', 'aliases 必须是字符串数组')
  if (value.length > 20) throw glossaryError('invalid-args', 'aliases 最多 20 项')
  const out = []
  const seen = new Set()
  for (const item of value) {
    const text = validateString(item, 'alias', 80)
    const key = keyOf(text)
    if (key === keyOf(term)) throw glossaryError('invalid-args', `alias 不能与本条 term 相同：${text}`)
    if (seen.has(key)) throw glossaryError('invalid-args', `alias 重复：${text}`)
    seen.add(key)
    out.push(text)
  }
  return out
}

function validateKind(value, required = true) {
  if ((value === undefined || value === null) && !required) return undefined
  if (!GLOSSARY_KINDS.includes(value)) throw glossaryError('invalid-args', `kind 只能是 ${GLOSSARY_KINDS.join('/')}`)
  return value
}

function validateOptionalText(value, label, max) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw glossaryError('invalid-args', `${label} 必须是字符串`)
  const text = value.trim()
  if (text.length > max) throw glossaryError('invalid-args', `${label} 过长（上限 ${max} 字）`)
  return text
}

function validateDeprecated(value) {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw glossaryError('invalid-args', 'deprecated 必须是布尔值')
  return value
}

function namesOf(term) {
  return [term.term, ...(Array.isArray(term.aliases) ? term.aliases : [])].filter((name) => typeof name === 'string' && name.trim()).map((name) => ({ name: name.trim(), key: keyOf(name) }))
}

function assertNoConflict(terms, candidate, selfTerm = null) {
  const ownKey = selfTerm === null ? null : keyOf(selfTerm)
  const candidateNames = [candidate.term, ...(candidate.aliases || [])]
  for (const name of candidateNames) {
    const key = keyOf(name)
    if (!key) continue
    for (const existing of terms) {
      if (selfTerm !== null && keyOf(existing.term) === ownKey) continue
      for (const existingName of namesOf(existing)) {
        if (existingName.key === key) throw glossaryError('invalid-args', `术语/别名冲突：${name}`)
      }
    }
  }
}

async function snapshot(dir, doc, reason) {
  const rel = `${GLOSSARY_HISTORY_ROOT}/glossary.${stamp()}.json`
  const before = doc ? { schemaVersion: 1, updatedAt: doc.updatedAt || nowIso(), terms: (doc.terms || []).slice() } : { schemaVersion: 1, updatedAt: null, terms: [] }
  await store.guardedProjectWrite(dir, rel, JSON.stringify({ ...before, historyOf: GLOSSARY_REL, reason }, null, 2) + '\n')
  return rel
}

async function writeDoc(dir, doc) {
  const text = canonicalText(doc)
  await store.guardedProjectWrite(dir, GLOSSARY_REL, text)
  return { text, hash: sha(text) }
}

export async function listGlossary(root, title) {
  const dir = store.projectDir(root, title)
  const raw = await readRaw(dir)
  if (raw === null) return { ok: true, terms: [], exists: false, message: '尚未建立术语表' }
  const doc = parseDoc(raw)
  return { ok: true, terms: doc.terms, exists: true, hash: sha(raw), updatedAt: doc.updatedAt }
}

export async function addGlossaryTerm(root, title, input = {}) {
  return withLock(root, title, async () => {
    for (const key of Object.keys(input)) if (!allowedFields.has(key)) throw glossaryError('invalid-args', `不支持的字段：${key}`)
    const term = validateString(input.term, 'term', 80)
    const kind = validateKind(input.kind)
    const aliases = validateAliases(input.aliases, term)
    const deprecated = validateDeprecated(input.deprecated)
    const replacedBy = validateOptionalText(input.replacedBy, 'replacedBy', 80)
    const note = validateOptionalText(input.note, 'note', 500)
    const dir = store.projectDir(root, title)
    const raw = await readRaw(dir)
    const doc = parseDoc(raw) || { schemaVersion: 1, updatedAt: null, terms: [] }
    assertNoConflict(doc.terms, { term, aliases })
    const snapshotId = await snapshot(dir, doc, 'before-add')
    const nextTerm = { term, kind, aliases, deprecated, ...(replacedBy !== undefined ? { replacedBy } : {}), ...(note !== undefined ? { note } : {}) }
    const next = { schemaVersion: 1, updatedAt: nowIso(), terms: [...doc.terms, nextTerm] }
    const written = await writeDoc(dir, next)
    const beforeHash = raw === null ? null : sha(raw)
    return { ok: true, action: 'add', term, kind, hash: written.hash, termsCount: next.terms.length, snapshotId, beforeHash, afterHash: written.hash, before: beforeHash, after: written.hash, changedFields: ['term', 'kind', 'aliases', 'deprecated'] }
  })
}

export async function updateGlossaryTerm(root, title, input = {}) {
  return withLock(root, title, async () => {
    for (const key of Object.keys(input)) if (!allowedFields.has(key)) throw glossaryError('invalid-args', `不支持的字段：${key}`)
    const term = validateString(input.term, 'term', 80)
    const dir = store.projectDir(root, title)
    const raw = await readRaw(dir)
    const doc = parseDoc(raw) || { schemaVersion: 1, updatedAt: null, terms: [] }
    const at = doc.terms.findIndex((item) => item && keyOf(item.term) === keyOf(term))
    if (at < 0) throw glossaryError('not-found', `术语不存在：${term}`)
    const currentHash = raw === null ? null : sha(raw)
    if (input.expectedHash !== undefined && input.expectedHash !== null && input.expectedHash !== currentHash) {
      throw glossaryError('conflict', `glossary 已被修改（当前 hash ${currentHash}），请先 list 后重试`, { currentHash })
    }
    const old = doc.terms[at]
    if (input.kind !== undefined) validateKind(input.kind)
    if (input.aliases !== undefined && !Array.isArray(input.aliases)) throw glossaryError('invalid-args', 'aliases 必须是字符串数组')
    const aliases = input.aliases === undefined ? old.aliases || [] : validateAliases(input.aliases, term)
    const deprecated = input.deprecated === undefined ? Boolean(old.deprecated) : validateDeprecated(input.deprecated)
    const replacedBy = input.replacedBy === undefined ? old.replacedBy : validateOptionalText(input.replacedBy, 'replacedBy', 80)
    const note = input.note === undefined ? old.note : validateOptionalText(input.note, 'note', 500)
    const nextTerm = { ...old, term: old.term, kind: input.kind === undefined ? old.kind : input.kind, aliases, deprecated, ...(replacedBy !== undefined ? { replacedBy } : {}), ...(note !== undefined ? { note } : {}) }
    assertNoConflict(doc.terms, nextTerm, old.term)
    const changedFields = []
    for (const field of ['kind', 'aliases', 'deprecated', 'replacedBy', 'note']) {
      if (JSON.stringify(old[field]) !== JSON.stringify(nextTerm[field])) changedFields.push(field)
    }
    const snapshotId = await snapshot(dir, doc, 'before-update')
    const next = { schemaVersion: 1, updatedAt: nowIso(), terms: doc.terms.map((item, index) => (index === at ? nextTerm : item)) }
    const written = await writeDoc(dir, next)
    return { ok: true, action: 'update', term: nextTerm.term, kind: nextTerm.kind, hash: written.hash, termsCount: next.terms.length, snapshotId, beforeHash: currentHash, afterHash: written.hash, before: currentHash, after: written.hash, changedFields }
  })
}
