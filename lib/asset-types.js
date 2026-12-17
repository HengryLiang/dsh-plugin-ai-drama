/**
 * v0.16.342 Phase1：项目自定义资产类型注册表（纯函数 + 进程内活动目录缓存）。
 * - 内置 10 类不落文件、不可覆盖/删除；
 * - `.aidrama/assets/asset-types.json` 只存自定义类型；
 * - 本模块无 I/O；读写由 store.js 负责。
 */
export const ASSET_TYPES_SCHEMA_VERSION = 1
export const ASSET_TYPES_MAX_CUSTOM = 20
export const ASSET_TYPE_PREFIX_RE = /^[A-Z]{3}$/
const WINDOWS_ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/
const DIR_LABEL_MAX = 12
const WINDOWS_RESERVED = new Set(['CON', 'PRN', 'AUX', 'NUL', ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)])
function isReservedWindowsName(value) {
  const text = String(value == null ? '' : value).trim().replace(/[. ]+$/u, '').toUpperCase()
  return WINDOWS_RESERVED.has(text)
}

const BUILTIN_DIRS = Object.freeze({
  CHR: '人物卡', SPC: '场景卡', PRP: '道具卡', SFX: '特效卡', VEH: '载具卡', CST: '服装卡',
})
const BUILTIN_LABELS = Object.freeze({
  CHR: '角色', SPC: '场景', PRP: '道具', SHT: '镜头资产', CST: '服装',
  VEH: '载具', EXP: '表情', SFX: '特效', VOX: '配音', MUS: '音乐',
})

export const BUILTIN_ASSET_TYPES = Object.freeze(Object.keys(BUILTIN_LABELS).map((prefix, index) => Object.freeze({
  prefix,
  label: BUILTIN_LABELS[prefix],
  dirLabel: BUILTIN_DIRS[prefix] || '其他',
  order: index + 1,
  builtin: true,
})))

export const BUILTIN_ASSET_PREFIXES = Object.freeze(BUILTIN_ASSET_TYPES.map((entry) => entry.prefix))

let activeCatalog = [...BUILTIN_ASSET_TYPES]

export function setActiveAssetTypeCatalog(catalog) {
  activeCatalog = Array.isArray(catalog) && catalog.length ? catalog.slice() : [...BUILTIN_ASSET_TYPES]
}

export function getActiveAssetTypeCatalog() {
  return activeCatalog.slice()
}

export function assetTypeEntryOf(prefix) {
  const text = String(prefix == null ? '' : prefix).trim().toUpperCase()
  if (!text) return null
  return activeCatalog.find((entry) => entry.prefix === text) || null
}

export function assetTypeDirOf(prefix) {
  return assetTypeEntryOf(prefix)?.dirLabel || null
}

export function isValidAssetTypeDirLabel(label) {
  const text = String(label == null ? '' : label).trim()
  if (!text || text.length > DIR_LABEL_MAX || WINDOWS_ILLEGAL.test(text)) return false
  if (['人物卡', '场景卡', '道具卡', '特效卡', '载具卡', '服装卡', '其他'].includes(text)) return true
  return /^[\p{L}\p{N}_-]{1,10}卡$/u.test(text)
}

function normalizeLabel(raw) {
  const label = String(raw == null ? '' : raw).trim()
  if (!label || label.length > 8) return ''
  if (WINDOWS_ILLEGAL.test(label) || isReservedWindowsName(label)) return ''
  return label
}

function normalizePrefix(raw) {
  const prefix = String(raw == null ? '' : raw).trim().toUpperCase()
  return ASSET_TYPE_PREFIX_RE.test(prefix) ? prefix : ''
}

function normalizeOrder(raw, fallback) {
  return Number.isInteger(Number(raw)) && Number(raw) > 0 ? Number(raw) : fallback
}

export function normalizeCustomAssetTypes(rawTypes) {
  const list = Array.isArray(rawTypes) ? rawTypes : []
  const out = []
  const seen = new Set()
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index] && typeof list[index] === 'object' && !Array.isArray(list[index]) ? list[index] : {}
    const prefix = normalizePrefix(raw.prefix)
    const label = normalizeLabel(raw.label)
    if (!prefix || !label || seen.has(prefix)) continue
    if (BUILTIN_ASSET_PREFIXES.includes(prefix)) continue
    const dirLabel = String(raw.dirLabel == null || raw.dirLabel === '' ? label + '卡' : raw.dirLabel).trim()
    if (dirLabel !== label + '卡' || !isValidAssetTypeDirLabel(dirLabel)) continue
    seen.add(prefix)
    out.push({
      prefix,
      label,
      dirLabel,
      order: normalizeOrder(raw.order, index + 1),
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt.slice(0, 40) : '',
      builtin: false,
    })
  }
  out.sort((a, b) => (a.order - b.order) || a.prefix.localeCompare(b.prefix))
  // 重排为连续 order，保持文件确定性
  return out.map((entry, index) => ({ ...entry, order: index + 1 }))
}

export function buildAssetTypeCatalog(customTypes) {
  const custom = normalizeCustomAssetTypes(customTypes)
  return [...BUILTIN_ASSET_TYPES, ...custom].map((entry) => ({
    prefix: entry.prefix,
    label: entry.label,
    dirLabel: entry.dirLabel,
    order: entry.order,
    builtin: entry.builtin === true,
    ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
  }))
}

function typeResultError(message) {
  const error = new Error(message)
  error.code = 'invalid-args'
  return error
}

/** create 校验（返回新 custom 列表）。 */
export function planCreateAssetType(customTypes, input, now = new Date().toISOString()) {
  const existing = normalizeCustomAssetTypes(customTypes)
  if (existing.length >= ASSET_TYPES_MAX_CUSTOM) throw typeResultError(`自定义资产类型最多 ${ASSET_TYPES_MAX_CUSTOM} 个`)
  const rawPrefix = String(input && input.prefix == null ? '' : input.prefix).trim()
  if (!ASSET_TYPE_PREFIX_RE.test(rawPrefix)) throw typeResultError('prefix 非法（必须为 3 位大写字母）')
  const prefix = rawPrefix
  if (isReservedWindowsName(prefix)) throw typeResultError(`prefix 为 Windows 保留名：${prefix}`)
  if (BUILTIN_ASSET_PREFIXES.includes(prefix)) throw typeResultError(`prefix 为内置保留字：${prefix}`)
  const label = normalizeLabel(input && input.label)
  if (!label) throw typeResultError('label 必须为 1–8 字且不含 Windows 非法字符')
  const dirLabel = label + '卡'
  if (!isValidAssetTypeDirLabel(dirLabel)) throw typeResultError(`dirLabel 非法（Windows 非法字符）：${dirLabel}`)
  if (existing.some((entry) => entry.prefix === prefix)) throw typeResultError(`prefix 已存在：${prefix}`)
  const catalog = buildAssetTypeCatalog(existing)
  const labelKey = label.toLowerCase()
  if (catalog.some((entry) => String(entry.label || '').toLowerCase() === labelKey)) throw typeResultError(`label 已存在：${label}`)
  const nextOrder = existing.reduce((max, entry) => Math.max(max, entry.order || 0), 0) + 1
  const next = [...existing, { prefix, label, dirLabel, order: nextOrder, createdAt: now, builtin: false }]
  return normalizeCustomAssetTypes(next)
}

export function planDeleteAssetType(customTypes, prefix, cardCount = 0) {
  const target = normalizePrefix(prefix)
  const existing = normalizeCustomAssetTypes(customTypes)
  const found = existing.find((entry) => entry.prefix === target)
  if (!found) throw typeResultError(`自定义类型不存在：${target || prefix || '（空）'}`)
  if (Number(cardCount) > 0) throw typeResultError(`该类型仍有 ${Number(cardCount)} 张卡，不能删除：${target}`)
  return existing.filter((entry) => entry.prefix !== target).map((entry, index) => ({ ...entry, order: index + 1 }))
}

export function planReorderAssetTypes(customTypes, prefixes) {
  const existing = normalizeCustomAssetTypes(customTypes)
  if (!Array.isArray(prefixes)) throw typeResultError('prefixes 必须是数组')
  const requested = prefixes.map((prefix) => normalizePrefix(prefix))
  if (requested.some((prefix) => !prefix)) throw typeResultError('prefixes 含非法前缀')
  const requestedCustom = requested.filter((prefix) => existing.some((entry) => entry.prefix === prefix))
  const existingPrefixes = existing.map((entry) => entry.prefix)
  if (new Set(requestedCustom).size !== requestedCustom.length || requestedCustom.length !== existingPrefixes.length || existingPrefixes.some((prefix) => !requestedCustom.includes(prefix))) {
    throw typeResultError('prefixes 必须完整包含所有自定义类型且不能重复')
  }
  return requestedCustom.map((prefix, index) => ({ ...existing.find((entry) => entry.prefix === prefix), order: index + 1 }))
}
