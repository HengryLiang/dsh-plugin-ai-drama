/**
 * `drama_*` Agent 工具定义（FR-C01~C09 / FR-D03）。
 *
 * 这些工具只在**处于「短剧模式」预设的 Agent** 上注册（由 index.js 判定），
 * 因此非短剧会话看不到它们——这就是 PRD 所说的「工具白名单」。
 */
import path from 'node:path'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'

import * as store from './store.js'
import * as assetCards from './assets.js'
import * as generation from './generation.js'
import * as orchestrator from './orchestrator.js'
import * as guard from './guard.js'
import * as drafts from './drafts.js'
import * as episodeVersioning from './episodes-versioning.js'
import * as glossary from './glossary.js'
import { checkEpisodeVersionConsistency } from './episode-consistency.js'
import { writeContent } from './content-write.js'
import { checkConsistency } from './consistency.js'
import { searchContext } from './retrieval.js'
import { EXPORT_FORMATS, exportProject } from './exporter.js'
import { runDeterministicChecks } from './checks.js'
import * as approval from './approval.js'
import * as flowState from './flow-state.js'
import * as styleDna from './style-dna.js'
import * as styleInjection from './style-injection.js'
import * as modelRouting from './model-routing.js'
import * as importBridge from './import-bridge.js'
import * as importAssets from './import-assets.js'
import { worldContractToolProperties, WORLD_CONTRACT_FIELDS } from './contract-world.js'

/** P3-E（v0.9.2）：读取生成用成本档位（taskModels.storyboard.costTier；未配置=旧行为）。 */
async function resolveGenerationTier(root, task = 'storyboard') {
  const settings = await store.getSettings(root).catch(() => ({}))
  return modelRouting.resolveGenerationCostTier(settings, task)
}

/** P3-E：档位观测字段（仅配置档位时出现；只增，不给旧调用添加字段）。 */
function tierMetaOf(tier) {
  if (!tier || !tier.requestedCostTier) return {}
  return {
    costTier: tier.costTier,
    costTierRequested: tier.requestedCostTier,
    costTierFallback: Boolean(tier.costTierFallback),
    costTierFallbackReason: tier.costTierFallbackReason || null,
  }
}

/* ======================================================================
 * P1-A：工具失败契约（T1-②）
 *
 * 背景：v0.3.2 之前工具失败靠 `throw new Error(...)`，模型只能看到一段自然语言，
 * 无法据此决定「能不能重试、怎么重试」。本段在 **execute 包装层** 统一归一为：
 *
 *     { ok: false, code, reason, next }
 *
 * - code：稳定失败码（见 TOOL_FAILURE_CODES，≥8 类），供客户端渲染失败卡片、
 *   Agent 决定下一步、QA 做断言；成功结果不返回 code/next。
 * - reason：人读原因（尽量保留底层原文，便于排查）。
 * - next：下一步建议（可执行的一句话，不同 code 有默认值，可按场景覆盖）。
 * - 成功结果保持原结构不变，只保证 `ok: true`。
 *
 * 归一只发生在「工具执行出口」一处（withToolContract），36 个工具的业务代码
 * 不需要逐个改；新增工具自动获得该契约。
 * ====================================================================== */

export const TOOL_FAILURE_CODES = Object.freeze({
  'not-found': {
    label: '目标不存在',
    next: '先用列表/读取类工具核对项目名、集数、草稿 id 或任务 id，再重试。',
  },
  'invalid-args': {
    label: '参数不合法',
    next: '按 reason 指出的位置修正参数后重试；必填参数不要留空。',
  },
  SHRINK_BLOCKED: {
    label: '缩表写入已阻止',
    next: '本次提交会减少分镜镜数；如确需删除镜头，显式传 allowShrink:true 后重试。',
  },
  conflict: {
    label: '状态冲突',
    next: '先读取最新状态（列表/详情）再决定是否重试；不要用相同参数反复重试。',
  },
  permission: {
    label: '权限或操作范围不允许',
    next: '只能操作当前短剧项目目录内允许的节点；必需目录/文件不可删除，二级节点改名/删除 P1 不开放。',
  },
  'budget-exceeded': {
    label: '超出预算上限',
    next: '与用户确认，或用 drama_budget（action=set）调整上限后再提交；不要直接重试。',
  },
  'upstream-unavailable': {
    label: '外部后端不可用',
    next: '检查 libtv / neowow CLI 登录态与画布绑定；必要时切换备用后端。',
  },
  'io-error': {
    label: '读写失败',
    next: '检查文件是否被占用、磁盘空间是否充足，稍后重试一次；不要反复写同一文件。',
  },
  timeout: {
    label: '操作超时',
    next: '稍后重试；长任务改用分批提交 + 收敛（submit_batch / collect_batch），不要一次等到底。',
  },
  aborted: {
    label: '操作被取消或超时',
    next: '等待用户明确批准后重试；被用户取消的高危操作不要自动重试。',
  },
  'approval-stale': {
    label: '审批已过期或不匹配',
    next: '重新向用户申请批准（不要复用旧批准或伪造审批指纹）。',
  },
  unsupported: {
    label: '不支持的操作',
    next: '换用受支持的格式/类型/后端；或如实告知用户该能力尚未实现。',
  },
  unknown: {
    label: '未知错误',
    next: '把 reason 原文告知用户；不要用相同参数反复重试。',
  },
})

/** 旧代码里把「伪错误码」塞在 reason 里的分支（如预算闸门的 over-budget）。 */
const LEGACY_REASON_CODES = {
  'over-budget': 'budget-exceeded',
  'no-backends': 'upstream-unavailable',
  'no-backend': 'upstream-unavailable',
  'no-catalog': 'upstream-unavailable',
  'no-bind': 'upstream-unavailable',
}

/** 中文错误文本 → 失败码；顺序敏感：先具体（预算/IO/超时/上游），再笼统（参数/未知）。 */
const FAILURE_RULES = [
  ['budget-exceeded', /预算|积分.{0,10}上限|超出.{0,10}上限|over-budget/i],
  ['io-error', /EPERM|EBUSY|EACCES|ENOSPC|EISDIR|EROFS|磁盘|写入失败|读取失败|rename|atomicWrite/i],
  ['timeout', /超时|timeout|timed out|aborted|abort/i],
  ['upstream-unavailable', /后端不可用|后端不提供|cl[i]?\s|未登录|未绑定|画布|上游|network|fetch failed|ECONN|ENOTFOUND/i],
  ['permission', /越界|不允许|禁止|没有权限|权限|不能删除|必需|只支持|不可删除/i],
  ['not-found', /不存在|找不到|未找到|还没有|没有有效工作范围|无法定位|已删除/i],
  ['conflict', /已存在|已处理|已登记|重复|冲突|已被|不能覆盖|已经存在/i],
  ['unsupported', /不支持|暂不支持|尚未实现|未文档化/i],
  ['invalid-args', /必须|需要|需在|请指定|请写明|不能为空|为空|不合法|非法|格式不正确|缺少|未提供|过长|超过|须|无效|不能包含|不能使用|只能是/i],
]

/** 结构化失败异常：业务代码想显式指定失败码时 throw 它（可选，非必需）。 */
export class ToolFailure extends Error {
  constructor(code, reason, next) {
    super(reason || (TOOL_FAILURE_CODES[code] && TOOL_FAILURE_CODES[code].label) || '工具执行失败')
    this.name = 'ToolFailure'
    this.code = code in TOOL_FAILURE_CODES ? code : 'unknown'
    this.reason = String(reason || this.message)
    this.next = next || TOOL_FAILURE_CODES[this.code].next
  }
}

/** 构造统一失败结果（给工具内部主动返回失败时用）。 */
export function toolFailure(code, reason, next) {
  const safeCode = code in TOOL_FAILURE_CODES ? code : 'unknown'
  return {
    ok: false,
    code: safeCode,
    reason: String(reason || TOOL_FAILURE_CODES[safeCode].label),
    next: String(next || TOOL_FAILURE_CODES[safeCode].next),
  }
}

/** 任意 catch 到的错误 → { code, reason, next }（分类器，纯函数，可离线断言）。 */
export function classifyToolFailure(error) {
  if (error instanceof ToolFailure) {
    return { code: error.code, reason: error.reason, next: error.next }
  }
  const message = error instanceof Error ? error.message : String(error)
  const rawCode = error && typeof error.code === 'string' ? error.code : ''
  if (rawCode in TOOL_FAILURE_CODES) {
    return { code: rawCode, reason: message || TOOL_FAILURE_CODES[rawCode].label, next: TOOL_FAILURE_CODES[rawCode].next }
  }
  // Node 系统错误（EPERM/EBUSY/ENOSPC…）统一归 IO
  if (/^E[A-Z]{2,}$/.test(rawCode)) {
    return { code: 'io-error', reason: message || `系统错误：${rawCode}`, next: TOOL_FAILURE_CODES['io-error'].next }
  }
  for (const [code, pattern] of FAILURE_RULES) {
    if (pattern.test(message)) return { code, reason: message || TOOL_FAILURE_CODES[code].label, next: TOOL_FAILURE_CODES[code].next }
  }
  return { code: 'unknown', reason: message || TOOL_FAILURE_CODES.unknown.label, next: TOOL_FAILURE_CODES.unknown.next }
}

/** 成功结果只补 ok；失败结果归一成 { ok:false, code, reason, next }（保留附加字段）。 */
export function normalizeToolResult(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: true, value }
  if (value.ok !== false) return value.ok === true ? value : { ...value, ok: true }

  const declared =
    (typeof value.code === 'string' && value.code in TOOL_FAILURE_CODES ? value.code : '') ||
    LEGACY_REASON_CODES[String(value.reason || '')] ||
    ''
  // reason 优先取可读的中文文本（detail/error/message/reason 顺序），再交给分类器。
  const candidates = [value.detail, value.error, value.message, value.reason]
  const text = candidates.find((item) => typeof item === 'string' && /[\u4e00-\u9fa5]/.test(item)) ||
    candidates.find((item) => typeof item === 'string' && item.trim()) ||
    '操作未完成'
  const synthetic = Object.assign(new Error(text), declared ? { code: declared } : {})
  const failure = classifyToolFailure(synthetic)
  return {
    ...value,
    ok: false,
    code: failure.code,
    reason: failure.reason,
    next: typeof value.next === 'string' && value.next ? value.next : failure.next,
  }
}

/** execute 统一包装：成功原样返回，异常/主动失败都归一为失败码。 */
export function withToolContract(_name, execute) {
  return async (args, exec) => {
    try {
      return normalizeToolResult(await execute(args, exec))
    } catch (error) {
      const failure = classifyToolFailure(error)
      // v0.16.336/363：冲突附加 currentHash/currentRevision 必须透传到工具失败返回。
      const extra = {}
      if (error && error.currentHash) extra.currentHash = error.currentHash
      if (error && error.currentBodyHash) extra.currentBodyHash = error.currentBodyHash
      if (error && Number.isInteger(error.currentRevision)) extra.currentRevision = error.currentRevision
      return { ok: false, code: failure.code, reason: failure.reason, next: failure.next, ...extra }
    }
  }
}

const str = (description) => ({ type: 'string', description })
const num = (description) => ({ type: 'number', description })

const TITLE = str('短剧名称（项目名）。省略时若当前工作区只有一个短剧则自动选用。')

async function resolveTitle(root, args) {
  const want = args && typeof args.title === 'string' ? args.title.trim() : ''
  if (want) return want
  const projects = await store.listProjects(root)
  if (projects.length === 1) return projects[0].title
  if (!projects.length) throw new Error('当前工作区还没有短剧项目，请先调用 drama_create_project')
  throw new Error(`当前工作区有 ${projects.length} 个短剧，请在参数中明确 title`)
}

/* ---------------- v0.16.335/v0.16.336：单镜读取 / 回填（F-05） ---------------- */
const SHOT_PATCH_FIELDS = Object.freeze([
  'videoPrompt', 'scriptExcerpt', 'description', 'dialogue', 'sfx', 'durationSec', 'imagePrompt', 'shotSize', 'cameraMove',
  'naturalLanguagePrompt', 'light', 'ambientSound', 'lens', 'subject', 'emotion', 'constraints', 'poses', 'transitionToNext',
])
const SHOT_PATCH_LIMITS = Object.freeze({
  videoPrompt: 20000, scriptExcerpt: 20000, description: 4000, dialogue: 4000, sfx: 200, imagePrompt: 20000, shotSize: 30, cameraMove: 60,
  naturalLanguagePrompt: 3000, light: 500, ambientSound: 300, lens: 40, subject: 60,
})
const SHOT_PATCH_REJECTED = Object.freeze(['shotNumber', 'assetIds', 'assetStateBindings', 'stagingImage', 'referenceImages', 'sceneRef', 'groupId', 'group'])
const SHOT_TRANSITIONS_VALUES = Object.freeze(['hard-cut', 'match-cut', 'whip-pan', 'one-take'])

function episodeArgOf(args) {
  const raw = args && (args.episode !== undefined ? args.episode : args.order)
  const episode = Number(raw)
  if (!Number.isInteger(episode) || episode < 0 || episode > 9999) throw new ToolFailure('invalid-args', 'episode 必须是 0..9999 的整数')
  return episode
}

function shotNumberArgOf(args) {
  const shotNumber = String(args && args.shotNumber != null ? args.shotNumber : '').trim()
  if (!shotNumber) throw new ToolFailure('invalid-args', 'shotNumber 不能为空')
  return shotNumber
}

function validateShotPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ToolFailure('invalid-args', 'patch 必须是非空对象')
  const keys = Object.keys(patch)
  if (!keys.length) throw new ToolFailure('invalid-args', 'patch 不能为空对象')
  const values = {}
  for (const key of keys) {
    if (!SHOT_PATCH_FIELDS.includes(key)) {
      const rejected = SHOT_PATCH_REJECTED.includes(key) ? `（${key} 不允许通过单镜回填修改）` : ''
      throw new ToolFailure('invalid-args', `patch 不支持字段：${key}${rejected}；仅支持 ${SHOT_PATCH_FIELDS.join('/')}`)
    }
    const value = patch[key]
    if (key === 'durationSec') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ToolFailure('invalid-args', 'patch.durationSec 必须是 ≥0 的有限数字')
      values[key] = value
      continue
    }
    if (key === 'emotion') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ToolFailure('invalid-args', 'patch.emotion 必须是对象 { label, intensity }')
      const label = typeof value.label === 'string' ? value.label.trim() : ''
      if (!label || label.length > 40) throw new ToolFailure('invalid-args', 'patch.emotion.label 必须是非空字符串（≤40 字）')
      const intensity = Number(value.intensity)
      if (!Number.isFinite(intensity) || intensity < 0 || intensity > 100) throw new ToolFailure('invalid-args', 'patch.emotion.intensity 必须是 0~100 的数字')
      values[key] = { label, intensity }
      continue
    }
    if (key === 'constraints') {
      if (!Array.isArray(value) || value.length > 8) throw new ToolFailure('invalid-args', 'patch.constraints 必须是字符串数组（≤8 条）')
      if (value.some((item) => typeof item !== 'string')) throw new ToolFailure('invalid-args', 'patch.constraints 元素必须是字符串')
      values[key] = value
      continue
    }
    if (key === 'poses') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ToolFailure('invalid-args', 'patch.poses 必须是对象 { startPose, endPose }')
      for (const poseKey of ['startPose', 'endPose']) {
        if (value[poseKey] != null && typeof value[poseKey] !== 'string') throw new ToolFailure('invalid-args', `patch.poses.${poseKey} 必须是字符串`)
      }
      values[key] = { startPose: String(value.startPose ?? ''), endPose: String(value.endPose ?? '') }
      continue
    }
    if (key === 'transitionToNext') {
      if (typeof value !== 'string' || (value !== '' && !SHOT_TRANSITIONS_VALUES.includes(value))) {
        throw new ToolFailure('invalid-args', `patch.transitionToNext 只能是 ${SHOT_TRANSITIONS_VALUES.join(' / ')}`)
      }
      values[key] = value
      continue
    }
    if (typeof value !== 'string') throw new ToolFailure('invalid-args', `patch.${key} 必须是字符串`)
    const limit = SHOT_PATCH_LIMITS[key]
    if (typeof limit === 'number' && value.length > limit) throw new ToolFailure('invalid-args', `patch.${key} 过长（上限 ${limit} 字）`)
    values[key] = value
  }
  return values
}

/** 读取单镜所在的分镜表；未知镜号返回 null。 */
async function readShotForUpdate(root, title, episode, shotNumber) {
  const shots = await store.getStoryboard(root, title, episode)
  const index = shots.findIndex((shot) => String(shot && shot.shotNumber == null ? '' : shot.shotNumber).trim() === shotNumber)
  if (index < 0) return { shots, index: -1, shot: null }
  return { shots, index, shot: shots[index] }
}

async function sha256OfProjectFile(root, title, rel) {
  const file = path.join(store.projectDir(root, title), ...String(rel).split('/'))
  const buffer = await fs.readFile(file).catch(() => null)
  return buffer === null ? null : createHash('sha256').update(buffer).digest('hex')
}

/** saveStoryboardTransactional 内部快照命名：storyboard-第XXX集.md.<stamp>.json；取本次写入后的快照。 */
async function latestStoryboardSnapshotId(root, title, episode, startedAt) {
  const historyDir = path.join(store.projectDir(root, title), '.aidrama', 'history')
  const prefix = `storyboard-${store.episodeFileName(episode)}.`
  const names = await fs.readdir(historyDir).catch(() => [])
  let best = null
  let bestMtime = -1
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue
    const stat = await fs.stat(path.join(historyDir, name)).catch(() => null)
    if (!stat || stat.mtimeMs < startedAt - 2000) continue
    if (stat.mtimeMs >= bestMtime) { bestMtime = stat.mtimeMs; best = name }
  }
  return best ? `.aidrama/history/${best}` : null
}

const totalSecOfShots = (shots) => (Array.isArray(shots) ? shots : []).reduce((sum, shot) => sum + (Number(shot && shot.durationSec) || 0), 0)

function summarize(project) {
  return {
    title: project.title,
    path: project.path,
    episodeCount: project.episodeCount,
  }
}

/** 采纳草稿：把内容落到正式目录。 */
async function applyDraft(root, title, draft) {
  switch (draft.kind) {
    case 'contract':
      return { applied: 'contract', result: await store.saveContract(root, title, JSON.parse(draft.content)) }
    case 'outline':
      return { applied: 'outline', result: await store.saveOutline(root, title, JSON.parse(draft.content)) }
    case 'characters':
      return { applied: 'characters', result: await store.saveCharacters(root, title, JSON.parse(draft.content)) }
    case 'episode':
      return { applied: 'episode', result: await store.writeEpisode(root, title, draft.order, draft.content) }
    case 'storyboard':
      return { applied: 'storyboard', result: await store.saveStoryboard(root, title, draft.order, JSON.parse(draft.content)) }
    case 'file': {
      if (!draft.path) throw new Error('草稿缺少目标路径')
      return { applied: 'file', result: await store.writeEntryFile(root, title, draft.path, draft.content) }
    }
    default:
      throw new Error(`未知草稿类型：${draft.kind}`)
  }
}

/**
 * v0.16.128：会话附件图 → 素材/风格参考（drama_add_asset add-only attachmentId）。
 * 只经 DSH `attachments.readImage` 解析 sha256 内容寻址对象；复用 assets-import 写路径。
 */
const ATTACHMENT_IMPORT_MAX_BYTES = 20 * 1024 * 1024
const ATTACHMENT_ID_RE = /^sha256:[0-9a-f]{64}$/

function sniffAttachmentImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return { mime: 'image/png', ext: '.png' }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg' }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: '.webp' }
  if (buffer.length >= 6 && (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')) return { mime: 'image/gif', ext: '.gif' }
  return null
}

function attachmentImportFileName(rawName, sha, ext) {
  const raw = String(rawName == null ? '' : rawName).trim()
  let stem = raw ? path.basename(raw) : `风格参考-${sha.slice(0, 8)}`
  stem = stem.replace(/\.(png|jpe?g|webp|gif)$/i, '')
  stem = stem.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, '_').replace(/[. ]+$/u, '').trim().slice(0, 100)
  if (!stem) stem = `风格参考-${sha.slice(0, 8)}`
  return `${stem}${ext}`
}

export function createToolDefs(deps, options = {}) {
  const rootOf = deps.rootOf
  const attachmentsOf = typeof deps.attachmentsOf === 'function' ? deps.attachmentsOf : () => undefined

  /** 取阶段二后端（LibTV / neowow）。未就绪时给出可读错误，不静默失败。 */
  const backendFor = (_exec, id) => {
    const backend = deps.backendOf ? deps.backendOf(id) : null
    if (!backend) throw new Error(`后端不可用：${id}（可能是插件未完成装配，或该后端未安装）`)
    return backend
  }

  /** 从工具执行上下文取宿主服务（如 userQuestions）。 */
  const agentServiceOf = (exec, serviceName) => {
    const agent = exec && exec.agent
    const agentCtx = agent && agent.ctx
    if (!agentCtx) return undefined
    try {
      if (typeof agentCtx.get === 'function') return agentCtx.get(serviceName)
    } catch {
      return undefined
    }
    return agentCtx[serviceName]
  }

  /**
   * P1-N / T5：高危操作前向用户申请结构化批准（E2：复用 userQuestions 工具通道，不新增 route）。
   * 返回 `{ approval }`（批准，含指纹）或 `{ failure }`（P1-A 失败契约形状，直接 return）。
   */
  const requestToolApproval = async (exec, meta) => {
    const result = await approval.requestApproval({
      userQuestions: agentServiceOf(exec, 'userQuestions'),
      agent: exec && exec.agent,
      signal: exec && exec.signal,
      callId: exec && exec.callId,
      ...meta,
    })
    if (result.ok) {
      return {
        approval: {
          kind: meta.kind,
          approved: true,
          fingerprint: result.token.fingerprint,
          issuedAt: result.token.issuedAt,
          expiresAt: result.token.expiresAt,
        },
      }
    }
    return { failure: approval.approvalFailureOf(result) }
  }

  const defs = [
    {
      name: 'drama_list_projects',
      description: '列出当前工作区下的全部短剧项目（名称、路径、已有分集数）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, exec) => {
        const root = rootOf(exec)
        const projects = await store.listProjects(root)
        return { ok: true, projects: projects.map(summarize) }
      },
    },
    {
      name: 'drama_create_project',
      description: '新建一个短剧项目，并生成固定的创作目录结构（剧集契约、总纲、人物、分集剧本、分镜等 13 个一级节点）。硬约束：仅当用户明确表达「创建短剧项目/新建短剧/立项/开个新短剧」等建项意图，并已确认要落盘时才可调用；用户只要求团队、圆桌、评审、方案、文档、工作流、整理或讨论等非建项意图时，禁止为这些目的创建项目；不确定用户是否要建项时，必须先询问，不得自行创建项目或写入项目文件夹。',
      parameters: {
        type: 'object',
        properties: { title: str('短剧名称，例如：万界倒爷：先发育再屠神') },
        required: ['title'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const project = await store.createProject(root, args.title)
        // v0.16.338：默认不自动绑定项目会话；需用户在设置中手动绑定。
        return { ok: true, project: summarize(project) }
      },
    },
    {
      name: 'drama_get_project',
      description: '读取一个短剧项目的当前状态：剧集契约、分集大纲、人物设定卡、已有分集与待处理草稿数。写剧本前应先调用它获取上下文。可选 includeWorld=true 追加世界观 v3 worldDoc 与 v1 兼容 worldLegacy。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          includeWorld: { type: 'boolean', description: '为 true 时追加 worldDoc（v3 对象）与 worldLegacy（v1 兼容数组）；缺省/false 响应字节不变' },
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const [contract, outline, characters, episodes] = await Promise.all([
          store.getContract(root, title),
          store.getOutline(root, title),
          store.getCharacters(root, title),
          store.listEpisodes(root, title),
        ])
        let styleDoc = null
        try { styleDoc = await store.readStyleDoc(root, title) } catch { styleDoc = null }
        const styleDNA = styleDoc && styleDoc.doc ? styleDna.normalizeStyleDoc(styleDoc.doc).style : null
        const hasStyle = Boolean(styleDNA && Object.values(styleDNA).some((value) => String(value || '').trim()))
        const styleDirection = styleDoc && styleDoc.doc && styleDoc.doc.state && typeof styleDoc.doc.state === 'object'
          ? styleDna.styleDirectionFromState(styleDoc.doc.state, styleDoc.hash)
          : null
        const stylePrompt = styleInjection.stylePromptFor(styleDoc)
        const styleExtras = styleDoc && styleDoc.doc ? styleDna.styleExtrasForRead(styleDoc.doc) : {}
        const worldExtras = args && args.includeWorld === true
          ? await (async () => {
              const compat = await store.readWorldCompat(root, title)
              return { worldDoc: compat.doc, worldLegacy: compat.world }
            })()
          : {}
        const assetTypesCatalog = await store.getAssetTypeCatalog(root, title)
        return {
          ok: true,
          title,
          contract,
          outline,
          characters,
          episodes: episodes.map((e) => e.order),
          pendingDrafts: await drafts.pendingCount(store.projectDir(root, title)),
          assetTypes: assetTypesCatalog.assetTypes,
          ...(hasStyle ? { styleDNA } : {}),
          ...(styleDirection ? { styleDirection } : {}),
          ...(stylePrompt ? { stylePrompt } : {}),
          ...styleExtras,
          ...worldExtras,
        }
      },
    },
    {
      name: 'drama_save_contract',
      description: '保存剧集契约（平台、受众、单集时长、目标集数、画幅、钩子密度、审核红线）。这是后续所有生成的强约束输入。可选八大世界设定（worldSpace/worldTime/powerSystem/speciesEcology/factions/resourceEconomy/cultureBelief/soulDeath），均为可选 string，空串=未填/清空。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          contract: {
            type: 'object',
            description: '要写入的契约字段（可只传需要修改的字段）',
            properties: {
              platform: str('投放平台'),
              audience: str('目标受众'),
              episodeDurationSec: { type: 'array', items: num('秒'), description: '[下限, 上限]' },
              targetEpisodes: num('目标集数'),
              orientation: { type: 'string', enum: ['portrait', 'landscape'] },
              hookDensity: str('钩子密度要求'),
              redlines: str('审核红线'),
              // v0.16.2（C1 / E14）：八大基本设定 add-only 8 个可选 string；
              // 当前 additionalProperties:false，必须显式声明，否则 Agent 工具写新字段会被输入校验拒绝。
              ...worldContractToolProperties(),
            },
            additionalProperties: false,
          },
        },
        required: ['contract'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        return { ok: true, contract: await store.saveContract(root, title, args.contract) }
      },
    },
    {
      name: 'drama_save_outline',
      description: '保存分集大纲（整表覆盖）。每集含：集数、标题、一句话梗概、开场钩子、中段反转、结尾悬念、预计时长。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          rows: {
            type: 'array',
            description: '分集大纲数组，整表覆盖',
            items: {
              type: 'object',
              properties: {
                order: num('集数，从 0 开始'),
                title: str('本集标题'),
                logline: str('一句话梗概'),
                hook: str('开场钩子'),
                twist: str('中段反转'),
                cliffhanger: str('结尾悬念'),
                estDurationSec: num('预计时长（秒）'),
              },
              required: ['order'],
              additionalProperties: false,
            },
          },
        },
        required: ['rows'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const rows = await store.saveOutline(root, title, args.rows)
        return { ok: true, count: rows.length, rows }
      },
    },
    {
      name: 'drama_save_characters',
      description: '保存人物设定卡（整表覆盖）。每张卡含：姓名、身份、性格关键词、小传、形象提示词、音色。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          characters: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: str('角色姓名'),
                role: { type: 'string', enum: ['主角', '反派', '配角', '龙套'] },
                personality: { type: 'array', items: str('性格关键词') },
                bio: str('小传'),
                appearancePrompt: str('形象提示词，用于生图一致性'),
                voiceHint: str('音色描述'),
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
        },
        required: ['characters'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const characters = await store.saveCharacters(root, title, args.characters)
        return { ok: true, count: characters.length }
      },
    },
    {
      name: 'drama_read_episode',
      description: '读取某一集的剧本正文。',
      parameters: {
        type: 'object',
        properties: { title: TITLE, order: num('集数') },
        required: ['order'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        return { ok: true, title, ...(await store.readEpisode(root, title, args.order)) }
      },
    },
    {
      name: 'drama_search_context',
      description:
        '在当前短剧项目内检索相关设定与桥段（人物、大纲、剧本、分镜、构想、世界观、本剧记忆），返回最相关的片段。写新内容前先检索，可显著降低人物 OOC 与设定冲突。本地词法检索，无需外部服务。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          query: str('检索问题或关键词，例如：林越 与 赵铁 的关系'),
          topK: num('返回条数，默认 5，上限 20'),
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        return { ok: true, title, ...(await searchContext(root, title, args.query, { topK: args.topK })) }
      },
    },
    {
      name: 'drama_get_progress',
      description:
        '查看短剧的创作进度与关键事实：当前处于哪个阶段（项目→大纲→人物→剧本→分镜→已导出）、各阶段是否就绪、集数/角色数/记忆条目等统计。开始新一轮创作前先调用它判断该做哪一步。',
      parameters: {
        type: 'object',
        properties: { title: TITLE },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        return { ok: true, title, ...(await store.getProgress(root, title)) }
      },
    },
    {
      name: 'drama_save_memory',
      description:
        '保存本剧记忆（整表覆盖）：伏笔、已用桥段、时间线、待回收线索。写过重要情节后应登记，供后续生成避免重复与冲突。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          memory: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: str('条目 id，可省略（自动生成）'),
                kind: { type: 'string', enum: ['伏笔', '已用桥段', '时间线', '待回收'] },
                content: str('一句话说明这条记忆'),
                episode: num('关联集数，可省略'),
                status: { type: 'string', enum: ['open', 'resolved'] },
              },
              required: ['content'],
              additionalProperties: false,
            },
          },
        },
        required: ['memory'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const memory = await store.saveMemory(root, title, args.memory)
        return { ok: true, count: memory.length }
      },
    },
    {
      name: 'drama_save_world',
      description:
        '保存世界观设定（整表覆盖，写 v3）：8 固定类（天地地理、时间历史、力量法则、种族物种、社会政体、文化信仰、资源物产、冲突矛盾）+ 可选「其他」；每类含总述 summary、底层设定规则 rules[{id?,name,detail}]、三级标签注册表 tertiaryTags[{extension,labels[]}]、二级条目 entries[{id?,name,detail,extension?,tertiary?}]。优先传 categories（v3）；旧 world[] 仍兼容（保存时自动升 v3）。extension 沿用旧字段（≤20 字，缺省=基础；保留字「全部/基础」无效）；tertiary 为自由文本三级标签（≤20 字，空=未分级），未注册标签保存时自动补注册；空 labels 保留。空类保留；「其他」仅在有内容时输出。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          categories: {
            type: 'array',
            description: 'v2 类别数组（推荐）',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['天地地理', '时间历史', '力量法则', '种族物种', '社会政体', '文化信仰', '资源物产', '冲突矛盾', '其他'] },
                summary: str('总述（≤4000 字；可空）'),
                rules: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: str('规则 id，可省略'),
                      name: str('规则名（≤60 字，类内唯一）'),
                      detail: str('规则说明（≤2000 字）'),
                    },
                    required: ['name'],
                    additionalProperties: false,
                  },
                },
                tertiaryTags: {
                  type: 'array',
                  description: '三级标签注册表（按二级 extension 分组；空 labels 合法并保留）',
                  items: {
                    type: 'object',
                    properties: {
                      extension: str('二级名（空串=基础；≤20 字）'),
                      labels: { type: 'array', items: str('三级标签名（≤20 字）'), description: '标签顺序即注册顺序（本版不排序）' },
                    },
                    required: ['extension', 'labels'],
                    additionalProperties: false,
                  },
                },
                entries: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: str('条目 id，可省略'),
                      name: str('条目名称（≤60 字，类内唯一）'),
                      detail: str('说明（≤2000 字）'),
                      extension: str('二级标签（≤20 字；缺省=基础；保留字「全部/基础」无效）'),
                      tertiary: str('三级标签（自由文本 ≤20 字；空=未分级；未注册自动补注册）'),
                    },
                    required: ['name'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['kind'],
              additionalProperties: false,
            },
          },
          world: {
            type: 'array',
            description: '旧 v1 扁平数组（兼容；保存时升级 v3）',
            items: {
              type: 'object',
              properties: {
                id: str('条目 id，可省略'),
                kind: { type: 'string', enum: ['天地地理', '时间历史', '力量法则', '种族物种', '社会政体', '文化信仰', '资源物产', '冲突矛盾', '其他'] },
                name: str('设定名称'),
                detail: str('说明'),
                extension: str('二级页签名称（可选，≤20 字）'),
                tertiary: str('三级标签（可选，≤20 字；空=未分级）'),
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        if (args.categories === undefined && args.world === undefined) throw new ToolFailure('invalid-args', 'save_world 需要 categories（v3）或 world（v1 兼容）之一')
        try {
          const saved = args.categories !== undefined
            ? await store.saveWorldCompat(root, title, { doc: { schemaVersion: 3, categories: args.categories } })
            : await store.saveWorldCompat(root, title, { world: args.world })
          const count = args.categories !== undefined
            ? saved.doc.categories.reduce((sum, category) => sum + category.entries.length, 0)
            : saved.world.length
          return { ok: true, count }
        } catch (error) {
          const code = error && typeof error.code === 'string' ? error.code : ''
          if (code === 'invalid-args') throw new ToolFailure('invalid-args', error.message)
          throw error
        }
      },
    },
    {
      name: 'drama_get_dialogue',
      description:
        '汇总全剧台词：按角色归集（每人多少句、出现在哪几集），并列出逐句台词与分镜音效。润色台词、检查角色戏份、准备配音前调用。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          character: str('只看某个角色的台词（可选）'),
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const data = await store.getDialogue(root, title)
        const filter = args.character ? String(args.character).trim() : ''
        const lines = filter ? data.lines.filter((l) => l.character === filter) : data.lines
        return {
          ok: true,
          title,
          byCharacter: data.byCharacter,
          lineCount: lines.length,
          lines: lines.slice(0, 300),
          sfx: data.sfx.slice(0, 200),
          truncated: lines.length > 300,
        }
      },
    },
    {
      name: 'drama_export_voice_script',
      description: '导出配音稿：按集生成「场次 / 角色 / 台词」表格，写到项目 导出/ 目录，可直接交给配音。',
      parameters: {
        type: 'object',
        properties: { title: TITLE, order: num('只导出某一集；省略则导出全部有台词的集') },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const result = await store.exportVoiceScript(root, title, args.order)
        return { ok: true, ...result, note: '产物在项目「导出/」目录下' }
      },
    },
    {
      name: 'drama_list_assets',
      description: '列出项目已登记的素材（分镜图、视频片段、配音、参考文档等）。这些只是路径引用，原始文件不在项目内。',
      parameters: {
        type: 'object',
        properties: { title: TITLE },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const assets = await store.getAssets(root, title)
        return { ok: true, count: assets.length, assets: assets.map(assetForOutput) }
      },
    },
    {
      name: 'drama_add_asset',
      description:
        '登记素材：source=登记项目内已有文件（只记录路径，不复制）；attachmentId=把当前会话用户附件图片复制进项目「素材/风格参考/」并登记（需 importAs=风格参考，仅 sha256 内容寻址附件，不接绝对路径）。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          source: str('旧模式：素材文件的绝对路径（项目内；与 attachmentId 二选一）'),
          attachmentId: str('会话附件图片 id，形如 sha256:<64hex>（与 source 二选一；需 importAs=风格参考）'),
          importAs: { type: 'string', enum: ['风格参考'], description: 'attachmentId 模式必填且仅支持「风格参考」' },
          name: str('显示名/文件名，省略则用附件名或 风格参考-<sha8>'),
          kind: { type: 'string', enum: ['image', 'audio', 'video', 'doc', 'other'], description: '旧 source 模式使用；attachmentId 模式仅 image' },
          note: str('说明（旧 source 模式）'),
          linkedShots: { type: 'array', items: str('镜号，例如 1-3'), description: '旧 source 模式关联镜头号' },
        },
        // v0.16.128：source 不再在 schema 必填；execute 强制 source/attachmentId 二选一。
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const hasSource = args && args.source !== undefined && args.source !== null
        const hasAttachment = args && args.attachmentId !== undefined && args.attachmentId !== null
        if (hasSource && hasAttachment) throw new ToolFailure('invalid-args', 'source 与 attachmentId 只能二选一')
        if (!hasSource && !hasAttachment) throw new ToolFailure('invalid-args', '需要 source 或 attachmentId')
        if (!hasAttachment) {
          if (args.importAs !== undefined) throw new ToolFailure('invalid-args', 'importAs 仅用于 attachmentId 模式')
          const asset = await store.addAsset(root, title, args)
          return { ok: true, asset: assetForOutput(asset) }
        }

        if (args.importAs !== '风格参考') throw new ToolFailure('invalid-args', 'attachmentId 模式需要 importAs="风格参考"')
        if (typeof args.attachmentId !== 'string' || !ATTACHMENT_ID_RE.test(args.attachmentId)) {
          throw new ToolFailure('invalid-args', 'attachmentId 必须是 sha256:<64 位小写 hex>')
        }
        if (args.kind !== undefined && args.kind !== 'image') throw new ToolFailure('invalid-args', 'attachmentId 模式仅支持图片（kind=image）')
        if (args.note !== undefined || args.linkedShots !== undefined) {
          throw new ToolFailure('invalid-args', 'attachmentId 模式暂不支持 note/linkedShots（请用素材库补充）')
        }
        const attachments = agentServiceOf(exec, 'attachments') || attachmentsOf()
        if (!attachments || typeof attachments.readImage !== 'function') {
          throw new ToolFailure('unsupported', '附件服务不可用；请在短剧模式会话中重试，或改用面板手动上传')
        }
        let bytes
        try {
          bytes = await attachments.readImage({ attachmentId: args.attachmentId }, exec && exec.signal)
        } catch (error) {
          const code = error && typeof error.code === 'string' ? error.code : ''
          if (code === 'INVALID_ATTACHMENT_REF') throw new ToolFailure('invalid-args', '附件 id 非法')
          if (code === 'ATTACHMENT_NOT_FOUND') throw new ToolFailure('not-found', '附件对象不存在或已被删除')
          if (code === 'ATTACHMENT_READ_FAILED') throw new ToolFailure('io-error', '附件读取失败')
          throw new ToolFailure('unsupported', '附件服务暂不可用')
        }
        const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
        if (!buffer.length) throw new ToolFailure('invalid-args', '附件图片为空')
        if (buffer.length > ATTACHMENT_IMPORT_MAX_BYTES) throw new ToolFailure('invalid-args', `附件图片过大（${buffer.length} 字节 > 20MB 上限）`)
        const sha = args.attachmentId.slice('sha256:'.length)
        const digest = createHash('sha256').update(buffer).digest('hex')
        if (digest !== sha) throw new ToolFailure('invalid-args', '附件内容与 attachmentId 不一致（sha256 校验失败）')
        const imageType = sniffAttachmentImage(buffer)
        if (!imageType) throw new ToolFailure('invalid-args', '附件不是受支持的图片（png/jpeg/webp/gif）')
        const fileName = attachmentImportFileName(args.name, sha, imageType.ext)
        let imported
        try {
          imported = await importAssets.importAsset(root, {
            title,
            fileName,
            base64: buffer.toString('base64'),
            targetCategory: '风格参考',
            assetCategory: '风格参考',
          })
        } catch (error) {
          const code = error && typeof error.code === 'string' ? error.code : ''
          if (code === 'conflict') throw new ToolFailure('conflict', error.message)
          if (code === 'invalid-args') throw new ToolFailure('invalid-args', error.message)
          if (code === 'too-large') throw new ToolFailure('invalid-args', error.message)
          throw new ToolFailure('io-error', '附件导入失败（未写入登记）')
        }
        return {
          ok: true,
          asset: assetForOutput(imported.asset),
          attachmentId: args.attachmentId,
          imported: { name: imported.name, path: imported.path, category: imported.category, bytes: imported.bytes, sha256: imported.sha256 },
        }
      },
    },
    {
      name: 'drama_asset_save',
      description:
        '资产卡工具：saveDraft=保存已有资产/场景卡的提示词（不改锁定状态）；create=新建 asset 资产卡（type+name，id 可省略自动分配；编号支持 3–6 位序号）；savePrompts=写回资产卡 prompts（锁定卡拒绝）；saveMedia=按项目相对路径/base64 写回资产卡媒体图（≤99 张，锁定卡拒绝）；saveStates=增删改角色状态/切换默认状态（addStates/renameStates/deleteStates/defaultStateId）。资产卡/各类型数量不设业务上限；不新建 scene 卡；final 仅表示锁定，解锁后可继续编辑。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          kind: { type: 'string', enum: ['asset', 'scene'], description: '卡类型：asset（create/savePrompts/saveMedia 仅 asset）/ scene（仅 saveDraft）' },
          id: str('卡编号（saveDraft/savePrompts/saveMedia/saveStates 必填；create 可省略=自动分配；编号支持 3–6 位序号）'),
          action: { type: 'string', enum: ['saveDraft', 'create', 'savePrompts', 'saveMedia', 'saveStates'], description: 'saveDraft（默认，需 id+prompt）/ create（需 type+name）/ savePrompts（需 id+prompts）/ saveMedia（需 id+media）/ saveStates（需 addStates/renameStates/deleteStates/defaultStateId 至少一项）' },
          type: { type: 'string', description: '资产类型：内置 CHR/SPC/PRP/SHT/CST/VEH/EXP/SFX/VOX/MUS，或本项目已注册的自定义 3 位大写前缀（见 drama_get_project.assetTypes）；未注册前缀会被拒绝' },
          name: str('资产名称（create 必填，1–120 字）'),
          aliases: {
            type: 'array',
            items: str('别名/简称/称谓'),
            description: 'create 可选：别名/简称/称谓列表（去空、去重；同类型卡内唯一）',
          },
          fields: {
            type: 'object',
            description: 'create 可选：建卡基本信息（不生成提示词/媒体）',
            properties: {
              description: str('资产描述/识别要点'),
              appearance: str('外形与视觉特征'),
              importance: { type: 'string', enum: ['lead', 'support', 'background'], description: '重要度' },
              reusable: { type: 'boolean', description: '是否跨集可复用' },
            },
            additionalProperties: false,
          },
          prompt: str('提示词（saveDraft 必填 1–2000 字；create/savePrompts/saveMedia 不使用）'),
          prompts: { type: 'object', description: 'savePrompts 必填：提示词对象（key 1–40 字、≤20 键；value 字符串 ≤2000 字；总 ≤8KB）' },
          media: { type: 'object', description: 'saveMedia 必填：媒体对象 {images?:string[1–99], thumbnail?:string, audio?:string[1–6]}；元素仅 http(s) 或项目内相对路径' },
          stateId: str('savePrompts/saveMedia 可选：写到指定角色状态（add-only；不传=旧行为写 card.prompts/根媒体）'),
          addStates: { type: 'array', description: 'saveStates 可选：新增状态 [{id,name}]；id 英文 1–40、name 1–24，追加末尾', items: { type: 'object', properties: { id: str('状态 id（英文/数字/_/-，1–40）'), name: str('显示名（1–24 字）') }, required: ['id', 'name'], additionalProperties: false } },
          renameStates: { type: 'array', description: 'saveStates 可选：改名 [{id,name}]（id 不变）', items: { type: 'object', properties: { id: str('状态 id'), name: str('新显示名（1–24 字）') }, required: ['id', 'name'], additionalProperties: false } },
          deleteStates: { type: 'array', description: 'saveStates 可选：删除状态 id 列表；默认状态不可删、至少留 1', items: str('要删除的状态 id') },
          defaultStateId: str('saveStates 可选：切换默认状态 id（必须存在）'),
          expectedHash: str('saveStates 可选：cards.json hash（传了严格比对；不传=读最新后写）'),
          expectedVersion: num('savePrompts/saveMedia/saveStates 可选：乐观并发版本（assets-get card.version）'),
        },
        required: ['kind'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const action = args && args.action !== undefined && args.action !== null ? String(args.action) : 'saveDraft'
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        if (action === 'create') {
          if (args.kind !== 'asset') throw new ToolFailure('invalid-args', "create 仅支持 kind='asset'")
          try {
            const current = await store.readCardsDoc(root, title, 'asset')
            return await store.createAssetCard(root, title, {
              kind: 'asset',
              type: args.type,
              name: args.name,
              id: args.id,
              aliases: args.aliases,
              fields: args.fields,
              expectedHash: current.hash || '',
            })
          } catch (error) {
            const code = error && typeof error.code === 'string' ? error.code : ''
            if (code === 'invalid-args' || code === 'conflict' || code === 'not-found') throw new ToolFailure(code, error.message)
            throw error
          }
        }
        if (action === 'savePrompts') {
          if (args.kind !== 'asset') throw new ToolFailure('invalid-args', "savePrompts 仅支持 kind='asset'")
          if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolFailure('invalid-args', 'savePrompts 需要 id')
          if (args.prompts === undefined || args.prompts === null || typeof args.prompts !== 'object' || Array.isArray(args.prompts)) {
            throw new ToolFailure('invalid-args', 'savePrompts 需要 prompts 对象')
          }
          try {
            const saved = await store.saveAssetPrompts(root, title, {
              id: args.id,
              prompts: args.prompts,
              stateId: args.stateId,
              expectedVersion: args.expectedVersion === undefined || args.expectedVersion === null ? undefined : args.expectedVersion,
            })
            return { ok: true, kind: 'asset', id: saved.id, path: saved.path, ...(saved.stateId ? { stateId: saved.stateId } : {}), prompts: saved.prompts, ...(saved.promptsByState ? { promptsByState: saved.promptsByState } : {}), version: saved.version, hash: saved.hash }
          } catch (error) {
            const code = error && typeof error.code === 'string' ? error.code : ''
            if (code === 'asset-locked') throw new ToolFailure('permission', error.message || '资产卡已锁定，请先解锁后再保存提示词')
            if (code === 'invalid-args' || code === 'conflict' || code === 'not-found') throw new ToolFailure(code, error.message)
            throw error
          }
        }
        if (action === 'saveMedia') {
          if (args.kind !== 'asset') throw new ToolFailure('invalid-args', "saveMedia 仅支持 kind='asset'")
          if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolFailure('invalid-args', 'saveMedia 需要 id')
          if (args.media === undefined || args.media === null || typeof args.media !== 'object' || Array.isArray(args.media)) {
            throw new ToolFailure('invalid-args', 'saveMedia 需要 media 对象')
          }
          try {
            const saved = await store.saveAssetMedia(root, title, {
              id: args.id,
              media: args.media,
              stateId: args.stateId,
              expectedVersion: args.expectedVersion === undefined || args.expectedVersion === null ? undefined : args.expectedVersion,
            })
            return { ok: true, kind: 'asset', id: saved.id, path: saved.path, ...(saved.stateId ? { stateId: saved.stateId } : {}), media: saved.media, version: saved.version, hash: saved.hash }
          } catch (error) {
            const code = error && typeof error.code === 'string' ? error.code : ''
            if (code === 'asset-locked') throw new ToolFailure('permission', error.message || '资产卡已锁定，请先解锁后再更新媒体')
            if (code === 'invalid-args' || code === 'conflict' || code === 'not-found') throw new ToolFailure(code, error.message)
            throw error
          }
        }
﻿        if (action === 'saveStates') {
          if (args.kind !== 'asset') throw new ToolFailure('invalid-args', "saveStates 仅支持 kind='asset'")
          if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolFailure('invalid-args', 'saveStates 需要 id')
          const hasOps = args.addStates !== undefined || args.renameStates !== undefined || args.deleteStates !== undefined || args.defaultStateId !== undefined
          if (!hasOps) throw new ToolFailure('invalid-args', 'saveStates 至少提供 addStates/renameStates/deleteStates/defaultStateId 一项')
          try {
            const cards = await store.getAssetCards(root, title)
            const card = (Array.isArray(cards) ? cards : []).find((item) => String(item.id || '').toUpperCase() === String(args.id).trim().toUpperCase())
            if (!card) throw new ToolFailure('not-found', `资产卡不存在：${args.id}`)
            if (String(card.type || '').toUpperCase() !== 'CHR') throw new ToolFailure('invalid-args', 'saveStates 仅支持 CHR 角色卡')
            const built = assetCards.buildMediaStateEdit(card.media, {
              addStates: args.addStates,
              renameStates: args.renameStates,
              deleteStates: args.deleteStates,
              ...(args.defaultStateId !== undefined ? { defaultStateId: args.defaultStateId } : {}),
            })
            const saved = await store.applyAssetFieldEdit(root, title, {
              card: { id: args.id, media: built.media },
              ...(typeof args.expectedHash === 'string' && args.expectedHash.trim() ? { expectedHash: args.expectedHash } : {}),
              ...(args.expectedVersion !== undefined && args.expectedVersion !== null ? { expectedVersion: args.expectedVersion } : {}),
            })
            const states = saved.media && Array.isArray(saved.media.states) ? saved.media.states : []
            return {
              ok: true, kind: 'asset', id: saved.id, path: saved.path,
              media: saved.media || null, states,
              defaultStateId: saved.media && saved.media.defaultStateId ? saved.media.defaultStateId : built.defaultStateId,
              version: saved.version, hash: saved.hash,
            }
          } catch (error) {
            if (error instanceof ToolFailure) throw error
            const code = error && typeof error.code === 'string' ? error.code : ''
            if (code === 'asset-locked') throw new ToolFailure('permission', error.message || '资产卡已锁定，请先解锁后再修改状态')
            if (code === 'state-in-use') {
              const references = Array.isArray(error.references) ? error.references : []
              return { ok: false, code: 'conflict', reason: error.message || '状态仍被镜头引用', references, next: '先改绑/解除引用后再删除该状态。' }
            }
            if (code === 'invalid-args' || code === 'conflict' || code === 'not-found') throw new ToolFailure(code, error.message)
            throw error
          }
        }
        if (action !== 'saveDraft') {
          throw new ToolFailure('permission', 'Agent 仅允许 saveDraft/create/savePrompts/saveMedia/saveStates；锁定/解锁请在面板操作')
        }
        if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolFailure('invalid-args', 'saveDraft 需要 id')
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new ToolFailure('invalid-args', 'saveDraft 需要 prompt')
        const current = await store.readCardsDoc(root, title, args.kind)
        const saved = await store.applyAssetReview(root, title, {
          kind: args.kind,
          id: args.id,
          action: 'saveDraft',
          prompt: args.prompt,
          expectedHash: current.hash || '',
          actor: 'agent',
        })
        return { ok: true, kind: saved.kind, id: saved.id, path: saved.path, locked: saved.review && saved.review.status === 'final', hash: saved.hash }
      },
    },
    {
      name: 'drama_finalize_episode',
      description:
        '把某一集定稿：冻结当前剧本与分镜成一份带版本号的快照，写入项目「定稿/」目录；也可用 restoreVersion 回滚到历史定稿（高危，需用户批准）。可多次定稿形成版本序列。定稿前应先 drama_check_consistency；strict=true 时确定性检查不通过会拒绝定稿（T10 校验链联动）。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          order: num('要定稿（或回滚）的集数'),
          strict: { type: 'boolean', description: '为 true 时先跑确定性检查，不通过则拒绝定稿并给出定位（默认 false）' },
          restoreVersion: num('回滚到某个已定稿版本号（需用户批准；省略=正常定稿）'),
        },
        required: ['order'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        // T5 高危④：定稿回滚会覆盖当前剧本/分镜 → 必须先获用户批准
        if (args.restoreVersion != null) {
          const gate = await requestToolApproval(exec, {
            kind: 'restore-finalized-version',
            title,
            summary: `将把「${title}」第 ${args.order} 集回滚到已定稿 v${args.restoreVersion}，当前剧本与分镜会被覆盖，是否批准？`,
            detail: '回滚前当前内容会有历史快照；如需恢复到回滚前状态，可再次定稿新版本。',
            payload: { title, order: Number(args.order), version: Number(args.restoreVersion) },
          })
          if (gate.failure) return gate.failure
          const restored = await store.restoreFinalized(root, title, args.order, args.restoreVersion)
          return { ok: true, ...restored, approval: gate.approval }
        }
        // T10：定稿侧校验联动——strict 时先检查、不过不落任何快照（与导出 strict 语义一致）。
        if (args.strict) {
          const pre = await runDeterministicChecks(root, { title })
          if (!pre.ok) {
            // v0.10.2（B1-A）：strict 只按 FAIL 阻断（WARN 不阻断）
            const failed = pre.checks.filter((item) => item.severity === 'fail' && !item.ok)
            return toolFailure(
              'invalid-args',
              `确定性检查未通过，已拒绝定稿（${failed.map((item) => `${item.label}${item.detail ? `：${item.detail}` : ''}`).join('；') || '见 checks'}）`,
              '先修复检查项（可用 drama_check_consistency 定位），或去掉 strict 只定稿后人工复核。',
            )
          }
          const result = await store.finalizeEpisode(root, title, args.order)
          return { ok: true, ...result, checks: { ok: pre.ok, summary: pre.summary } }
        }
        return { ok: true, ...(await store.finalizeEpisode(root, title, args.order)) }
      },
    },
    {
      name: 'drama_list_finalized',
      description: '列出各集已定稿的版本（版本号、定稿时间、行数、镜头数、快照文件）。',
      parameters: {
        type: 'object',
        properties: { title: TITLE },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const finalized = await store.getFinalized(root, title)
        return { ok: true, count: finalized.length, finalized }
      },
    },
    {
      name: 'drama_get_ledger',
      description:
        '生成项目账本：按集统计场景数、内外景、镜头数、时长、出场角色与地点，并给出成本提示（外景比例、角色数、地点数、单集镜头量）。制片与成本评估用。includeStoryboard=true 时额外返回指定集完整分镜数组、原始文件 sha256 与 expectedHash（供写回前读取，add-only）。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: { type: 'integer', description: '可选：includeStoryboard 时要读取的集数（0..9999；缺省取首个有分镜的集）' },
          includeStoryboard: { type: 'boolean', description: '可选：true 时返回该集完整 shots 与 hash（默认 false，行为不变）' },
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        if (Object.hasOwn(args || {}, 'includeStoryboard') && typeof args.includeStoryboard !== 'boolean') {
          return toolFailure('invalid-args', 'includeStoryboard 必须是布尔值')
        }
        const ledger = await store.getLedger(root, title)
        const base = { ok: true, totals: ledger.totals, warnings: ledger.warnings, perEpisode: ledger.perEpisode }
        if (args.includeStoryboard !== true) return base
        const requested = Number(args.episode)
        const order = Number.isInteger(requested) && requested >= 1 && requested <= 9999
          ? requested
          : (ledger.perEpisode.find((row) => Number(row.shots) > 0)?.order ?? ledger.perEpisode[0]?.order ?? 1)
        const shots = await store.getStoryboard(root, title, order)
        const hashes = await store.readStoryboardHashes(root, title, order)
        const pathRel = Object.keys(hashes.expectedHash || {})[0] || ''
        return {
          ...base,
          storyboard: {
            available: shots.length > 0,
            order,
            count: shots.length,
            path: pathRel,
            hash: hashes.storyboard,
            expectedHash: hashes.storyboard,
            shots,
          },
        }
      },
    },
    {
      name: 'drama_import_script',
      description:
        '导入已有剧本文本：按「# 第N集」切分集数、按「## 场景」识别场次，写入 分集剧本/ 目录。默认只预览不落盘（preview），确认后再用 apply 落盘；已存在的集默认跳过。v0.10.1 起支持 format=shot-prompt：导入草帽式分镜提示词 MD → 分镜 JSON（含分组 sidecar），同样先预览后应用；覆盖已有分镜必须先获用户批准。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          text: str('要导入的剧本文本 / 分镜提示词 MD'),
          action: { type: 'string', enum: ['preview', 'apply'], description: 'preview 只解析返回结构，apply 才写盘' },
          overwrite: { type: 'boolean', description: 'apply 时是否覆盖已存在的集/分镜，默认 false' },
          format: { type: 'string', enum: ['script', 'shot-prompt'], description: 'script=剧本正文（默认，旧行为）；shot-prompt=分镜提示词 MD→分镜 JSON' },
          episode: num('format=shot-prompt 时可指定集数（默认从 MD 解析/1）'),
        },
        required: ['text'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        // v0.10.1（task-81）：分镜提示词 MD→JSON 导入（预览只读 / 应用事务+审批）
        if (args.format === 'shot-prompt') {
          const title = await resolveTitle(root, args)
          if ((args.action || 'preview') === 'preview') {
            const preview = await importBridge.previewImport(root, title, { text: args.text, episode: args.episode })
            return {
              ok: true,
              action: 'preview',
              format: 'shot-prompt',
              episode: preview.episode,
              shots: preview.shots.length,
              groups: preview.groups.length,
              coverage: preview.coverage,
              warnings: preview.warnings,
              diff: preview.diff,
              conflicts: preview.conflicts,
              canApply: preview.canApply,
              requiresOverwrite: preview.requiresOverwrite,
            }
          }
          const preview = await importBridge.previewImport(root, title, { text: args.text, episode: args.episode })
          let approvalInfo = null
          if (preview.requiresOverwrite) {
            // T5 高危③：覆盖已有分镜 → 必须先获用户批准
            const gate = await requestToolApproval(exec, {
              kind: 'import-overwrite-storyboard',
              title,
              summary: `分镜提示词导入将覆盖「${title}」第 ${preview.episode} 集现有 ${preview.current.shots} 个镜头，是否批准？`,
              detail: '覆盖前会保留 history 快照并走事务（失败自动回滚）；导入结果含分组 sidecar。',
              payload: { title, episode: preview.episode, format: 'shot-prompt', overwrite: true, shots: preview.shots.length },
            })
            if (gate.failure) return gate.failure
            approvalInfo = gate.approval
          }
          const result = await importBridge.applyImport(root, title, { text: args.text, episode: args.episode, overwrite: preview.requiresOverwrite })
          return { ok: true, action: 'apply', format: 'shot-prompt', ...(approvalInfo ? { approval: approvalInfo } : {}), ...result }
        }
        if ((args.action || 'preview') === 'preview') {
          const parsed = store.splitScript(args.text, {})
          return {
            ok: true,
            action: 'preview',
            stats: parsed.stats,
            episodes: parsed.episodes.map((e) => ({ order: e.order, title: e.title, scenes: e.scenes, lines: e.lines, characters: e.characters })),
          }
        }
        const title = await resolveTitle(root, args)
        let approvalInfo = null
        // T5 高危①：导入覆盖已有集 → 必须先获用户批准
        if (args.overwrite === true) {
          const gate = await requestToolApproval(exec, {
            kind: 'import-overwrite-episodes',
            title,
            summary: `导入会覆盖「${title}」中已存在的分集剧本，是否批准？`,
            detail: '覆盖前会保留历史快照，但正式剧本文件将被替换；已存在的集默认跳过，overwrite=true 才覆盖。',
            payload: { title, overwrite: true, textLength: String(args.text || '').length },
          })
          if (gate.failure) return gate.failure
          approvalInfo = gate.approval
        }
        const result = await store.importScript(root, title, args.text, { overwrite: args.overwrite })
        return { ok: true, action: 'apply', ...(approvalInfo ? { approval: approvalInfo } : {}), ...result }
      },
    },
    {
      name: 'drama_plan_generation',
      description:
        '提交生成前的规划与预算闸门：登记一条生成任务并检查项目预算。返回 allowed=false 说明会超预算，必须先与用户确认或调整预算，不要直接提交。LibTV 与 neowow 都通过各自的 CLI 触发，生成前先用 drama_budget 看余额。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          backend: { type: 'string', enum: ['libtv', 'neowow'], description: '主选 libtv，不可用时用 neowow' },
          kind: { type: 'string', enum: ['image', 'video', 'audio'] },
          episode: num('集数'),
          shots: { type: 'array', items: str('镜号'), description: '本次覆盖的镜号' },
          model: str('模型名（LibTV 用 modelName，neowow 用 model_name）'),
          prompt: str('提示词'),
          estimatePoints: num('预估积分（neowow 图片可用目录矩阵本地推算；LibTV 只给文字计价规则）'),
        },
        required: ['backend', 'kind'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const gate = await generation.checkBudget(root, title, args.estimatePoints || 0)
        if (!gate.ok) {
          return { ok: false, allowed: false, reason: gate.reason, detail: gate.detail, budget: gate.budget }
        }
        // P3-E（v0.9.2）：model 显式参数优先；未给则按 costTier 映射解析（未配置=空→后端默认，行为不变）
        const tier = await resolveGenerationTier(root)
        const taskArgs = tier.model && !args.model ? { ...args, model: tier.model } : args
        const task = await generation.createTask(root, title, taskArgs)
        // D-13 同类修复：remainingAfter 在「未设项目上限」时为 null，而 output schema 声明 number；
        // 成功路径只在有数值时返回该字段，避免宿主输出校验丢弃整个工具结果。
        const result = { ok: true, allowed: true, task, budget: gate.budget, ...tierMetaOf(tier) }
        if (Number.isFinite(gate.remainingAfter)) result.remainingAfter = gate.remainingAfter
        return result
      },
    },
    {
      name: 'drama_record_generation',
      description:
        '回写生成任务结果：状态（submitted/running/done/failed/cancelled）、平台侧 id、实际消耗积分、错误信息。done/failed 时把消耗记进台账，同一任务只记一次。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          id: str('任务 id（drama_plan_generation 返回）'),
          status: { type: 'string', enum: ['planned', 'submitted', 'running', 'done', 'failed', 'cancelled'] },
          externalId: str('平台侧任务/节点 id'),
          actualPoints: num('实际消耗积分'),
          error: str('失败原因'),
        },
        required: ['id'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const task = await generation.updateTask(root, title, args.id, {
          status: args.status,
          externalId: args.externalId,
          actualPoints: args.actualPoints,
          error: args.error,
        })
        return { ok: true, task, budget: await generation.getBudget(root, title) }
      },
    },
    {
      name: 'drama_intake_artifact',
      description:
        '把生成产物收进项目（FR-G05）：远端 http(s) URL 会安全下载、**项目内**本地文件会拷入；图片/音频/doc/其他落「素材/生成/」，**video 落「素材/视频/S01-EP<集>/」**，并登记 sha256、来源 URL、后端、模型、任务 id 与关联镜号。生成完成后必须调用，否则产物只在平台侧、断网即失。**本地文件必须在项目内**（可先放入 素材/生成/ 或用素材库一键导入）；外部文件请用素材库「一键导入」。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          url: str('远端 http(s) 产物地址（与 file 二选一；禁止本机/内网地址）'),
          file: str('项目内本地文件路径（相对或项目内绝对；外部文件请先放入项目或用素材库一键导入）'),
          kind: { type: 'string', enum: ['image', 'video', 'audio', 'doc', 'other'] },
          name: str('显示名，省略则用文件名'),
          episode: num('所属集数'),
          shots: { type: 'array', items: str('镜号') },
          taskId: str('对应任务 id'),
          backend: str('产出后端'),
          model: str('产出模型'),
          note: str('说明'),
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const result = await generation.intakeArtifact(root, title, args)
        return { ok: true, file: result.relative, bytes: result.bytes, sha256: result.sha256, assetId: result.asset.id, ...(result.versions ? { versions: result.versions } : {}) }
      },
    },
    {
      name: 'drama_budget',
      description: '查看或设置项目生成预算。action=get 返回上限/已消耗/剩余与最近消耗；action=set 需要 limitPoints（传 null 取消上限）。任何生成前都应先看预算。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          action: { type: 'string', enum: ['get', 'set'] },
          limitPoints: num('预算上限（action=set 时使用）'),
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        if ((args.action || 'get') === 'set') {
          return { ok: true, budget: await generation.setBudgetLimit(root, title, args.limitPoints) }
        }
        const budget = await generation.getBudget(root, title)
        return { ok: true, budget: { ...budget, entries: budget.entries.slice(-10) } }
      },
    },
    {
      name: 'drama_plan_batch',
      description:
        '按集规划一次生成批次（FR-G02 分镜图 / FR-G03 分镜视频 / FR-G04 配音）：读分镜表，逐镜构造提示词与参数，跑预算闸门并登记任务。**只规划不触发**——确认无误后再调 drama_submit_batch。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: num('集数'),
          kind: { type: 'string', enum: ['image', 'video', 'audio'] },
          backend: { type: 'string', enum: ['libtv', 'neowow'] },
          model: str('模型名（LibTV 用 modelName）'),
          shots: { type: 'array', items: str('镜号'), description: '只生成这些镜；省略则整集' },
          ratio: str('画幅，默认 9:16'),
          style: str('追加到每条提示词的风格描述'),
          estimatePerUnitPoints: num('单镜预估积分，用于预算闸门'),
        },
        required: ['episode', 'kind', 'backend'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        // P3-E（v0.9.2）：model 显式参数优先；未给则按 costTier 映射解析（未配置=空→后端默认，行为不变）
        const tier = await resolveGenerationTier(root)
        const planArgs = tier.model && !args.model ? { ...args, model: tier.model } : args
        const plan = await orchestrator.planEpisode(root, title, planArgs)
        return { ok: true, plan: { ...plan, ...tierMetaOf(tier) } }
      },
    },
    {
      name: 'drama_submit_batch',
      description: '把 drama_plan_batch 产出的批次真正提交到后端触发。逐镜提交，单镜失败不影响其余；返回每镜的提交结果。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          backend: { type: 'string', enum: ['libtv', 'neowow'] },
          kind: { type: 'string', enum: ['image', 'video', 'audio'] },
          model: str('模型名'),
          items: {
            type: 'array',
            description: 'plan.items 原样传入，每项需含 taskId / name / prompt / params',
            items: { type: 'object', additionalProperties: true },
          },
        },
        required: ['backend', 'kind', 'items'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        // P3-E（v0.9.2）：model 显式参数优先；未给则按 costTier 映射解析（未配置=空→后端默认，行为不变）
        const tier = await resolveGenerationTier(root)
        const submitArgs = tier.model && !args.model ? { ...args, model: tier.model } : args
        // T5 高危③：生成批次提交会真实计费 → 必须先获用户批准
        const gate = await requestToolApproval(exec, {
          kind: 'submit-generation-batch',
          title,
          summary: `将提交「${title}」的 ${Array.isArray(submitArgs.items) ? submitArgs.items.length : 0} 项生成任务到 ${submitArgs.backend || '后端'}，可能产生真实费用，是否批准？`,
          detail: `项目：${title} · 类型：${submitArgs.kind || 'image'} · 模型：${submitArgs.model || '默认'} · 提交前请确认预算与画布网页端已关闭。`,
          payload: {
            title,
            backend: submitArgs.backend || '',
            kind: submitArgs.kind || '',
            model: submitArgs.model || '',
            ...tierMetaOf(tier),
            taskIds: (Array.isArray(submitArgs.items) ? submitArgs.items : []).map((item) => (item && item.taskId ? String(item.taskId) : '')).filter(Boolean),
          },
        })
        if (gate.failure) return gate.failure
        const resolve = (id) => backendFor(exec, id)
        const result = await orchestrator.submitBatch(root, title, { ...submitArgs, resolveBackend: resolve })
        return { ok: true, approval: gate.approval, ...result, ...tierMetaOf(tier) }
      },
    },
    {
      name: 'drama_collect_batch',
      description:
        '收敛已提交的批次：查询每个节点状态，已产出的取回本地并回流（图片/音频等到「素材/生成/」，**video 到「素材/视频/S01-EP<集>/」**，登记 sha256 与溯源），然后结算任务。未完成的留在 pending，可稍后再调。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          backend: { type: 'string', enum: ['libtv', 'neowow'] },
          taskIds: { type: 'array', items: str('任务 id'), description: '只收敛这些任务；省略则收敛全部在途任务' },
        },
        required: ['backend'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const resolve = (id) => backendFor(exec, id)
        // P3-E（v0.9.2）：收敛不选模型，但记录当前生成的档位意图（未配置=不出现字段）
        const tier = await resolveGenerationTier(root)
        const result = await orchestrator.collectBatch(root, title, { ...args, resolveBackend: resolve })
        return { ok: true, ...result, ...tierMetaOf(tier) }
      },
    },
    {
      name: 'drama_canvas_status',
      description:
        '查看外部画布对接状态（FR-G08）：项目目录绑定的是哪张画布、可选的画布列表、当前画布节点指纹。**提交生成前应先看这个**——未绑定画布就生成会把节点写到错误的位置。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          backend: { type: 'string', enum: ['libtv', 'neowow'] },
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const backendId = args.backend || 'libtv'
        const backend = backendFor(exec, backendId)
        const cwd = store.projectDir(root, title)
        const binding = await guard.checkBinding(root, title, backendId)
        // D-0058（v0.16.136）：output schema snapshot 恒为 object；未绑定/后端不可用时返回带 reason/detail 的对象，禁止 null。
        const snapshot = binding.ok && backend
          ? await guard.snapshotCanvas(backend, { cwd })
          : {
              ok: false,
              reason: binding.ok ? 'backend-unavailable' : (binding.reason || 'unbound'),
              detail: binding.ok
                ? `后端 ${backendId} 不可用，无法读取画布快照`
                : (binding.detail || '未绑定画布；请先 drama_bind_canvas 或确认项目已绑定'),
            }
        // output schema canvases 为数组；后端不可用/读取失败时返回空数组，禁止 null。
        let canvases = []
        if (backend && typeof backend.listCanvases === 'function') {
          canvases = await backend.listCanvases({ cwd }).catch(() => [])
          if (!Array.isArray(canvases)) canvases = []
        }
        return { ok: true, backend: backendId, binding, snapshot, canvases, upstreamWarning: guard.UPSTREAM_WARNING }
      },
    },
    {
      name: 'drama_bind_canvas',
      description: '把当前短剧项目目录绑定到一张外部画布（绑定后该项目下的生成都会落到这张画布）。绑定前先用 drama_canvas_status 看候选列表。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          backend: { type: 'string', enum: ['libtv', 'neowow'] },
          uuid: str('画布 UUID（LibTV 为 projectUuid，neowow 为 sessionId）'),
        },
        required: ['uuid'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const backendId = args.backend || 'libtv'
        const backend = backendFor(exec, backendId)
        if (!backend || typeof backend.bindCanvas !== 'function') throw new Error(`后端 ${backendId} 不支持画布绑定`)
        const cwd = store.projectDir(root, title)
        const result = await backend.bindCanvas({ uuid: args.uuid, cwd })
        return { ok: true, ...result, binding: await guard.checkBinding(root, title, backendId) }
      },
    },
    {
      name: 'drama_reconcile_canvas',
      description:
        '双主防护对账（FR-G12）：以项目分镜为唯一事实源，比对画布上按 E###-镜号 命名的节点，报告画布少了哪些镜、多了哪些节点。只报告差异，不自动改画布。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: num('集数'),
          backend: { type: 'string', enum: ['libtv', 'neowow'] },
        },
        required: ['episode'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const backendId = args.backend || 'libtv'
        const backend = backendFor(exec, backendId)
        if (!backend) throw new Error(`后端不可用：${backendId}`)
        const cwd = store.projectDir(root, title)
        return { ok: true, ...(await guard.reconcile(root, title, { backend, episode: args.episode, cwd })) }
      },
    },
    {
      name: 'drama_write_content',
      description: '直接写入正式稿（RC-22 X 方案；仅删用户可见草稿工具，内部 drafts API 保留）。**storyboard/contract/outline/characters 为整表替换**；kind=contract/outline/characters/episode/storyboard/file；contract/outline/characters/storyboard 的 content 为 JSON 字符串；episode/storyboard 需 order；file 需 path。写前自动保留历史快照；expectedHash 不符时拒绝覆盖。storyboard 默认拒绝缩表（after < before）并返回 SHRINK_BLOCKED；只有显式 allowShrink:true 才允许删除镜头。**只想改某一镜 → 请用 drama_upsert_shot**（整表替换会覆盖其它镜，不要用它回填单镜）。**若只想更新某一镜，请改用 drama_upsert_shot。** 分集剧本 → 用 drama_upsert_episode，禁止用 kind=file 直写。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          kind: { type: 'string', enum: ['contract', 'outline', 'characters', 'episode', 'storyboard', 'file'] },
          content: str('正式稿内容；JSON 类型传 JSON 字符串，episode/file 传纯文本'),
          order: { type: 'integer', description: 'episode/storyboard 必填：集数（运行期校验 0..9999）' },
          path: str('file 必填：项目内安全相对路径'),
          expectedHash: str('可选：目标主文件当前 sha256；不符返回 conflict'),
          allowShrink: { type: 'boolean', description: 'storyboard 专用：显式 true 才允许提交比当前更少镜头（整表替换缩表唯一显式通道）；默认 false 拒绝并返回 SHRINK_BLOCKED' },
        },
        required: ['kind', 'content'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        return { ok: true, ...(await writeContent(root, title, args || {})) }
      },
    },
    {
      name: 'drama_get_shot',
      description: '读取单镜全文：按 episode+shotNumber 返回该镜完整字段（含 videoPrompt/scriptExcerpt 全文、durationSec、referenceImages、assetStateBindings 等）；可选 includeNeighbors 返回前后镜的 shotNumber 与 durationSec。只读，不写盘。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: { type: 'integer', description: '集数（0..9999）' },
          shotNumber: str('镜号，必须与分镜表内 shotNumber 完全一致'),
          includeNeighbors: { type: 'boolean', description: '可选：同时返回前后镜的 shotNumber 与 durationSec' },
        },
        required: ['episode', 'shotNumber'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const episode = episodeArgOf(args)
        const shotNumber = shotNumberArgOf(args)
        const shots = await store.getStoryboard(root, title, episode)
        const index = shots.findIndex((shot) => String(shot && shot.shotNumber == null ? '' : shot.shotNumber).trim() === shotNumber)
        if (index < 0) throw new ToolFailure('not-found', `第 ${episode} 集没有镜号 ${shotNumber}（现有 ${shots.length} 镜）`)
        const shot = shots[index]
        const hash = await sha256OfProjectFile(root, title, `.aidrama/storyboard/${store.episodeFileName(episode)}.json`)
        const result = { ok: true, title, episode, shotNumber: String(shot.shotNumber || shotNumber), index, shot: { ...shot }, ...shot, hash, expectedHash: hash }
        if (args.includeNeighbors === true) {
          const brief = (item) => item ? { shotNumber: String(item.shotNumber || ''), durationSec: Number(item.durationSec) || 0 } : null
          result.neighbors = { previous: brief(shots[index - 1]), next: brief(shots[index + 1]) }
        }
        return result
      },
    },
    {
      name: 'drama_upsert_shot',
      description: '回填单镜提示词/剧本摘录请用本工具（只改指定字段，不动其它镜）。按 episode+shotNumber 更新已存在镜头；patch 允许 videoPrompt/scriptExcerpt/description/dialogue/sfx/durationSec/imagePrompt/shotSize/cameraMove/naturalLanguagePrompt/light/ambientSound/lens/subject/emotion/constraints/poses/transitionToNext；不新增/不删除/不重排；写后同步重渲染分镜 Markdown。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: { type: 'integer', description: '集数（0..9999）' },
          shotNumber: str('已存在镜号；未知镜号返回 not-found，不会新增镜头'),
          patch: { type: 'object', additionalProperties: true, description: '仅要修改的字段；其它字段原样保留；空对象 invalid-args' },
          expectedHash: str('可选：当前 storyboard JSON 的 sha256；不符返回 conflict 且不写盘'),
        },
        required: ['episode', 'shotNumber', 'patch'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const episode = episodeArgOf(args)
        const shotNumber = shotNumberArgOf(args)
        const patch = validateShotPatch(args.patch)
        const { shots, index, shot } = await readShotForUpdate(root, title, episode, shotNumber)
        if (index < 0) throw new ToolFailure('not-found', `第 ${episode} 集没有镜号 ${shotNumber}（现有 ${shots.length} 镜）；单镜回填不会新增镜头`)
        const hashes = await store.readStoryboardHashes(root, title, episode)
        const currentHash = hashes.storyboard
        if (args.expectedHash !== undefined && args.expectedHash !== null) {
          if (typeof args.expectedHash !== 'string' || !/^[0-9a-f]{64}$/i.test(args.expectedHash.trim())) {
            throw new ToolFailure('invalid-args', 'expectedHash 必须是 64 位十六进制 sha256')
          }
          if (args.expectedHash.trim().toLowerCase() !== currentHash) {
            const error = new Error('分镜已被其他写入修改（expectedHash 不符），未写入')
            error.code = 'conflict'
            error.currentHash = currentHash
            throw error
          }
        }
        const nextShots = shots.slice()
        const nextShot = { ...shot, ...patch }
        nextShots[index] = nextShot
        const changedFields = Object.keys(patch).filter((key) => JSON.stringify(shot[key]) !== JSON.stringify(patch[key]))
        const jsonRel = `.aidrama/storyboard/${store.episodeFileName(episode)}.json`
        const mdRel = `分镜/${store.episodeFileName(episode).replace(/\.md$/, '')}.分镜.md`
        // v0.16.335：先留写前快照（target 文件字节不变由 saveStoryboardTransactional 保证）
        let snapshotId = null
        const projectDir = store.projectDir(root, title)
        const previousRaw = await fs.readFile(path.join(projectDir, ...jsonRel.split('/')), 'utf8').catch(() => null)
        if (previousRaw !== null) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          snapshotId = `.aidrama/history/upsert-shot-${store.episodeFileName(episode)}.${stamp}.json`
          await store.guardedProjectWrite(projectDir, snapshotId, previousRaw)
        }
        const saved = await store.saveStoryboardTransactional(root, title, episode, nextShots)
        const jsonHash = await sha256OfProjectFile(root, title, jsonRel)
        const mdHash = await sha256OfProjectFile(root, title, mdRel)
        const afterShot = saved.find((item) => String(item && item.shotNumber == null ? '' : item.shotNumber).trim() === shotNumber) || nextShot
        const before = {}
        const after = {}
        for (const key of changedFields) {
          before[key] = shot[key] === undefined ? null : shot[key]
          after[key] = afterShot[key] === undefined ? null : afterShot[key]
        }
        before.hash = currentHash
        after.hash = jsonHash
        const targetName = typeof shot.name === 'string' ? shot.name.trim() : ''
        return {
          ok: true,
          shotNumber,
          changedFields,
          before,
          after,
          targetShot: { shotNumber, ...(targetName ? { name: targetName } : {}), before: { ...before }, after: { ...after } },
          table: { shots: saved.length, totalSec: totalSecOfShots(saved) },
          rendered: { storyboardJson: true, md: true, jsonHash, mdHash },
          snapshotId,
        }
      },
    },
    {
      name: 'drama_upsert_episode',
      description: '修改分集剧本请用本工具（单集 patch，自动归档旧版、revision+1）。仅更新已存在集；episode 支持 0（序幕）；patch 支持 title/body/blocks（blocks 按 ## 分块，必须恰好命中 1 块）；空 patch invalid-args；不新建剧集。写前校验 expectedRevision/expectedHash，冲突 conflict 且不写。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: { type: 'integer', description: '集数（0..9999；0=序幕）' },
          patch: {
            type: 'object',
            additionalProperties: true,
            description: '仅要修改的字段：title?/body?/blocks?；blocks=[{match,text}]，match 必须恰好命中一个 ## 块',
          },
          expectedRevision: { type: 'integer', description: '可选：当前 revision；不符返回 conflict' },
          expectedHash: str('可选：当前剧本 JSON 或正文 sha256；不符返回 conflict'),
        },
        required: ['episode', 'patch'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const episode = episodeVersioning.normalizeEpisodeOrder(args.episode)
        const result = await episodeVersioning.upsertEpisode(root, title, episode, args.patch, {
          ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
          ...(args.expectedHash !== undefined ? { expectedHash: args.expectedHash } : {}),
        })
        return { ok: true, ...result }
      },
    },
    {
      name: 'drama_episode_versions',
      description: '查看/恢复某集的历史版本（list 只读；restore 生成新版本，不删历史，需用户批准）。action 缺省=list；list 合并 current+archive+legacy 按 revision 倒序；restore 用 revision 指定历史版本并要求 expectedRevision CAS，写前归档当前版，生成 current+1。 需要核对标题/归档一致性 → 用 drama_check_consistency。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: { type: 'integer', description: '集数（0..9999；0=序幕）' },
          action: { type: 'string', enum: ['list', 'restore'], description: 'list（默认，只读）或 restore（需用户批准）' },
          includeLegacy: { type: 'boolean', description: 'list 专用：是否显示 legacy 归档，默认 true' },
          revision: { type: 'integer', description: 'restore 必填：要恢复的历史 revision' },
          expectedRevision: { type: 'integer', description: 'restore 必填：当前 revision（CAS；不符返回 conflict）' },
        },
        required: ['episode'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const order = episodeVersioning.normalizeEpisodeOrder(args.episode)
        const action = args.action === undefined ? 'list' : String(args.action)
        if (action === 'list') {
          const result = await episodeVersioning.listEpisodeVersions(root, title, order, { includeLegacy: args.includeLegacy !== false })
          return { ok: true, title, action: 'list', ...result, count: result.versions.length }
        }
        if (action !== 'restore') throw new ToolFailure('invalid-args', 'action 只能是 list/restore')
        const revision = Number(args.revision)
        const expectedRevision = Number(args.expectedRevision)
        if (!Number.isInteger(revision) || revision < 0) throw new ToolFailure('invalid-args', 'restore 需要 revision（≥0 的整数）')
        if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw new ToolFailure('invalid-args', 'restore 需要 expectedRevision（正整数）')
        const gate = await requestToolApproval(exec, {
          kind: 'episode-restore',
          title,
          summary: `恢复「${title}」第 ${order} 集剧本到 revision ${revision}？当前 revision 为 ${expectedRevision}。`,
          detail: '恢复会先归档当前版本，再生成 current+1 的新版本；不删除任何历史。',
          payload: { title, episode: order, revision, expectedRevision },
        })
        if (gate.failure) return gate.failure
        const result = await episodeVersioning.restoreEpisodeVersion(root, title, order, revision, { expectedRevision })
        return { ok: true, action: 'restore', ...result, approval: gate.approval }
      },
    },
    {
      name: 'drama_glossary',
      description: '管理本剧术语表（旧名→新名/废弃标记）；add/update 会写盘；旧名检测由 drama_check_consistency 报告。引用旧名先 list；废弃用 deprecated:true，不删除。action 缺省=list。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          action: { type: 'string', enum: ['list', 'add', 'update'], description: 'list（默认，只读）/add/update' },
          term: { type: 'string', description: 'add 必填；update 用于定位已有 term' },
          kind: { type: 'string', enum: ['episode-title', 'prop', 'term'], description: 'add 必填；标题/道具/术语' },
          aliases: { type: 'array', items: { type: 'string' }, description: '别名数组（≤20，每条≤80，去重，不得冲突）' },
          deprecated: { type: 'boolean', description: '是否废弃（不删除）' },
          replacedBy: { type: 'string', description: '替换为的新名（deprecated 时可选）' },
          note: { type: 'string', description: '备注' },
          expectedHash: { type: 'string', description: 'update 可选 CAS：不符返回 conflict 带 currentHash' },
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const action = args.action === undefined ? 'list' : String(args.action)
        if (action === 'list') {
          const result = await glossary.listGlossary(root, title)
          return { ok: true, action: 'list', ...result }
        }
        if (action === 'add') {
          const input = { term: args.term, kind: args.kind }
          for (const key of ['aliases', 'deprecated', 'replacedBy', 'note']) if (args[key] !== undefined) input[key] = args[key]
          const result = await glossary.addGlossaryTerm(root, title, input)
          return { ...result, action: 'add' }
        }
        if (action === 'update') {
          const input = { term: args.term }
          for (const key of ['kind', 'aliases', 'deprecated', 'replacedBy', 'note', 'expectedHash']) if (args[key] !== undefined) input[key] = args[key]
          const result = await glossary.updateGlossaryTerm(root, title, input)
          return { ...result, action: 'update' }
        }
        throw new ToolFailure('invalid-args', 'action 只能是 list/add/update（不支持 delete）')
      },
    },
    {
      name: 'drama_check_consistency',
      description:
        '检查项目/某集的确定性与版本一致性（只读，不修改任何文件）。保留原有契约/集数/说话人/人物卡/分镜/重复桥段检查，并追加：epv-标题三方、正文集号、md 漂移、归档缺失/孤儿/jsonPath、分镜摘录疑似错位、glossary 废弃术语。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          episode: { oneOf: [{ type: 'integer' }, { type: 'string' }], description: '可选：只检查某集（数字或「第1集」）；缺省全量。旧确定性检查仍按旧逻辑全量执行。' },
          includeVersions: { type: 'boolean', description: '是否执行新增版本/归档检查，默认 true' },
        },
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        const report = await checkConsistency(root, title)
        if (args.includeVersions === false) {
          return {
            ok: true,
            ...report,
            checkedEpisodes: 0,
            items: [],
            glossary: 'skipped',
            epvSkipped: true,
            summary: { ...report.summary, errors: 0, warns: 0, infos: 0 },
          }
        }
        const epv = await checkEpisodeVersionConsistency(root, title, { episode: args.episode, includeVersions: true })
        return {
          ok: true,
          ...report,
          issues: [...report.issues, ...epv.items],
          checkedEpisodes: epv.checkedEpisodes,
          items: epv.items,
          glossary: epv.glossary,
          epvSummary: epv.summary,
          legacyChecksFull: args.episode !== undefined,
          summary: { ...report.summary, errors: epv.summary.errors, warns: epv.summary.warns, infos: epv.summary.infos, epvTotal: epv.summary.total },
        }
      },
    },
    {
      name: 'drama_export',
      description:
        '导出短剧项目：markdown（全本）、json（结构化包）、csv（拍摄用分镜表，含生图/视频提示词列）、vcs（草帽/VCS 兼容视图，v0.10.1 新增，只读渲染）。产物写入项目 导出/ 目录，并生成 sha256 校验清单（manifest.sha256.json）与确定性检查摘要。strict=true 时检查不通过会拒绝导出。',
      parameters: {
        type: 'object',
        properties: {
          title: TITLE,
          format: { type: 'string', enum: EXPORT_FORMATS },
          strict: { type: 'boolean', description: '为 true 时确定性检查不通过则拒绝导出（默认 false，只附检查摘要）' },
        },
        required: ['format'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const root = rootOf(exec)
        const title = await resolveTitle(root, args)
        // strict 闸门必须在写盘之前：检查不通过时返回 invalid-args 且**不产生任何导出产物**（D-05）。
        if (args.strict) {
          const pre = await runDeterministicChecks(root, { title })
          if (!pre.ok) {
            // v0.10.2（B1-A）：strict 只按 FAIL 阻断（WARN 不阻断）
            const failed = pre.checks.filter((item) => item.severity === 'fail' && !item.ok)
            return toolFailure(
              'invalid-args',
              `确定性检查未通过，已拒绝导出（${failed.map((item) => item.label || item.id).join('、') || '见 checks'}）`,
              '先修复检查项（可用 drama_check_consistency 定位），或去掉 strict 只导出后人工复核。',
            )
          }
        }
        const result = await exportProject(root, title, args.format)
        return { ok: true, ...result, relative: path.relative(root, result.file) }
      },
    },
  ]

  // T3（P1-L）：测试用途工具只在显式环境变量开启时注册（生产环境工具面保持 38 个）。
  if (options.testTools === true) defs.push(...createTestToolDefs())

  /* ------------------------------------------------- P2-2（Q1/Q4）flow-state */
  /** 内容写工具 → flow-state 步骤（宿主自动同步，避免面板状态漂移）。 */
  const FLOW_TOOL_STEPS = {
    drama_save_contract: () => 'outline',
    drama_save_outline: () => 'outline',
    drama_save_characters: () => 'characters',
    drama_import_script: (args) => (args && args.action === 'apply' ? 'episode_script' : ''),
    drama_write_content: (args) => {
      const kind = args && args.kind
      if (kind === 'contract' || kind === 'outline') return 'outline'
      if (kind === 'characters') return 'characters'
      if (kind === 'episode') return 'episode_script'
      if (kind === 'storyboard') return 'storyboard'
      return ''
    },
    drama_export: () => 'exported',
  }
  /** AC-F3：强制模式下写该步内容要求上一步已确认（宽松模式放行）。 */
  const FLOW_TOOL_STRICT_STEPS = {
    drama_save_contract: 'outline',
    drama_save_outline: 'outline',
    drama_save_characters: 'characters',
    drama_import_script: 'episode_script',
    drama_export: 'exported',
  }
  const flowTitleFor = async (root, args) => {
    const want = args && typeof args.title === 'string' ? args.title.trim() : ''
    if (want) return want
    const projects = await store.listProjects(root).catch(() => [])
    return projects.length === 1 ? projects[0].title : ''
  }
  /** 工具执行包装：强制门禁 + 写后 flow-state 同步（失败不影响工具业务结果）。 */
  const withFlowState = (toolName, execute) => {
    const stepFn = FLOW_TOOL_STEPS[toolName]
    const strictStep = FLOW_TOOL_STRICT_STEPS[toolName]
    const isCreate = toolName === 'drama_create_project'
    if (!stepFn && !strictStep && !isCreate) return execute
    return async (args, exec) => {
      let root = null
      let title = ''
      try {
        root = rootOf(exec)
        title = await flowTitleFor(root, args)
      } catch {
        root = null
      }
      if (root && title && strictStep) {
        try {
          await flowState.assertStepAllowed(root, title, strictStep)
        } catch (error) {
          if (error && error.code === 'conflict') {
            return { ok: false, code: 'conflict', reason: error.message, next: typeof error.next === 'string' ? error.next : '' }
          }
          throw error
        }
      }
      const result = await execute(args, exec)
      try {
        if (root && isCreate && result && result.ok !== false && result.project && result.project.title) {
          await flowState.initFlowState(root, result.project.title)
        } else if (root && title && stepFn && result && result.ok !== false) {
          const step = stepFn(args || {}, result)
          if (step) {
            const actor = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : 'agent'
            await flowState.syncAfterContentWrite(root, title, { step, actor })
          }
        }
      } catch {
        /* flow-state 同步失败不影响工具业务结果 */
      }
      return result
    }
  }

  // P1-4：把集中维护的输出契约挂到每个工具定义上。
  // index.js 的 outputFor() 仍然保留兜底，即使某个工具漏挂 output，注册也不会抛错。
  // P1-A：execute 统一套失败契约（成功返回结构零改动，仅异常/ok:false 归一为 {code,reason,next}）。
  // P2-2：内容写工具再套一层 flow-state（强制门禁 + 写后同步）。
  return defs.map((def) => ({
    ...def,
    output: def.output || TOOL_OUTPUTS[def.name] || genericOutput(),
    execute: withFlowState(def.name, withToolContract(def.name, def.execute)),
  }))
}

export const DRAMA_TOOL_NAMES = [
  'drama_list_projects',
  'drama_create_project',
  'drama_get_project',
  'drama_save_contract',
  'drama_save_outline',
  'drama_save_characters',
  'drama_read_episode',
  'drama_search_context',
  'drama_get_progress',
  'drama_save_memory',
  'drama_save_world',
  'drama_get_dialogue',
  'drama_export_voice_script',
  'drama_list_assets',
  'drama_add_asset',
  'drama_asset_save',
  'drama_finalize_episode',
  'drama_list_finalized',
  'drama_get_ledger',
  'drama_import_script',
  'drama_plan_batch',
  'drama_submit_batch',
  'drama_collect_batch',
  'drama_canvas_status',
  'drama_bind_canvas',
  'drama_reconcile_canvas',
  'drama_plan_generation',
  'drama_record_generation',
  'drama_intake_artifact',
  'drama_budget',
  'drama_write_content',
  'drama_upsert_episode',
  'drama_episode_versions',
  'drama_get_shot',
  'drama_upsert_shot',
  'drama_check_consistency',
  'drama_glossary',
  'drama_export',
]

/**
 * T3（P1-L）测试用途工具：仅当 `DSH_AI_DRAMA_TEST_TOOLS=1` 时由 index.js 传入 testTools:true 注册；
 * **不进入 DRAMA_TOOL_NAMES 生产名单**（生产工具面保持 38 个），也不进预设工具白名单。
 */
export const DRAMA_TEST_TOOL_NAMES = ['drama_test_echo', 'drama_test_failure']

function createTestToolDefs() {
  return [
    {
      name: 'drama_test_echo',
      description: '【测试工具】回显传入参数，用于验证工具挂载与结果渲染；仅在 DSH_AI_DRAMA_TEST_TOOLS=1 时注册。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '回显文本' },
          payload: { type: 'object', additionalProperties: true, description: '任意结构，原样回显' },
        },
        additionalProperties: false,
      },
      execute: async (args) => ({ ok: true, echo: args || {}, testTools: true }),
    },
    {
      name: 'drama_test_failure',
      description: '【测试工具】按指定失败码返回失败结果，用于验证统一失败契约；仅在 DSH_AI_DRAMA_TEST_TOOLS=1 时注册。',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: '失败码，默认 invalid-args（取值见 TOOL_FAILURE_CODES）' },
          reason: { type: 'string', description: '失败原因文本' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        throw new ToolFailure(args && args.code ? String(args.code) : 'invalid-args', (args && args.reason) || '测试失败（契约断言用）')
      },
    },
  ]
}

/* ======================================================================
 * P1-4：工具输出契约（output.schema + output.render）
 *
 * 实现方式说明：
 *   - 采用「集中映射表」：TOOL_OUTPUTS 按工具名维护 schema 与 render，
 *     由 createToolDefs() 统一挂到工具定义上；不逐个改动 36 个工具对象，
 *     少动既有 execute 逻辑，降低回归风险。
 *   - index.js 的 outputFor() 继续作为兜底（漏挂时注册仍不会抛错）。
 *   - render(args, value) 只返回 ContentBlock[]（text 块），统一输出人读中文摘要，
 *     不再把整坨 JSON 原样倒给用户/模型。
 *   - schema 描述工具的真实返回结构；render 对缺字段、异常形态一律降级，
 *     保证「不抛错、不空块」。
 * ====================================================================== */

const OUTPUT_LABELS = {
  ok: '结果', path: '路径', file: '文件', title: '项目', name: '名称', project: '项目',
  projects: '项目', episode: '集数', episodeNo: '集数', order: '集数', count: '数量', total: '总数',
  items: '条目', entries: '条目', error: '错误', code: '代码', reason: '原因', message: '说明',
  hint: '提示', warning: '提示', warnings: '提示', status: '状态', stage: '阶段', budget: '预算',
  backend: '后端', model: '模型', taskId: '任务', tasks: '任务列表', createdAt: '创建时间',
  updatedAt: '更新时间', kind: '类型', shots: '镜头', scenes: '场景', durationSec: '时长(秒)',
  characters: '角色', locations: '地点', text: '正文', rows: '行', format: '格式', bytes: '字节',
  relative: '相对路径', draftId: '草稿', prompt: '提示词', points: '积分', remaining: '剩余',
  contract: '剧集契约', outline: '总纲', drafts: '草稿', assets: '素材', finalized: '定稿',
  summary: '汇总', issues: '问题', steps: '步骤', facts: '统计', hits: '命中', scanned: '扫描',
  degraded: '降级', method: '检索方式', applied: '落地类型', allowed: '是否放行', detail: '明细',
  planned: '计划', submitted: '已提交', failed: '失败', collected: '已取回', pending: '待定',
  binding: '画布绑定', snapshot: '画布快照', canvases: '候选画布', upstreamWarning: '上游提示',
  limitPoints: '预算上限', spentPoints: '已消耗', remainingPoints: '剩余积分', totals: '合计',
  perEpisode: '分集统计', charactersCount: '角色数', locationsCount: '地点数', byCharacter: '按角色',
  lineCount: '台词数', sfx: '音效', truncated: '已截断', linkedShots: '关联镜头', sha256: '校验',
  source: '来源', version: '版本', finalizedAt: '定稿时间', files: '快照文件', written: '已写出',
  skipped: '已跳过', stats: '统计', episodes: '分集', plan: '计划', quota: '预算闸门', results: '逐项结果',
  missingOnCanvas: '画布缺失', extraOnCanvas: '画布多余', consistent: '是否一致', sourceOfTruth: '事实源',
  storyboardShots: '分镜镜头数', canvasShots: '画布镜头数', totalNodes: '画布节点数', fix: '修复',
  severity: '级别', where: '位置', checkedAt: '检查时间', perUnit: '单镜预估', estimatePoints: '预估积分',
  artifact: '产物', assetId: '素材 id', node: '节点',
}

/** 单值 → 一行可读文本（对象/数组递归压平，超长截断）。 */
function readable(value, limit = 160) {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'string') {
    const oneLine = value.replace(/\s+/g, ' ').trim()
    if (!oneLine) return '—'
    return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    if (!value.length) return '—'
    return readable(value.map((item) => readable(item, 40)).join('、'), limit)
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    if (!keys.length) return '—'
    return readable(keys.map((key) => `${labelOf(key)} ${readable(value[key], 40)}`).join('；'), limit)
  }
  return String(value)
}

const labelOf = (key) => OUTPUT_LABELS[key] || key
const textBlock = (text) => [{ type: 'text', text: String(text == null ? '' : text) }]
const lineOf = (labelText, value) => `${labelText}：${readable(value)}`
const bulletOf = (value) => `· ${readable(value, 220)}`

/** 列表 → 多行「·」条目；空列表给一句明确说明，而不是空块。 */
function linesOf(list, mapper, emptyText = '（空）', limit = 12) {
  const items = Array.isArray(list) ? list : []
  if (!items.length) return [emptyText]
  const lines = items.slice(0, limit).map((item, index) => bulletOf(mapper(item, index)))
  if (items.length > limit) lines.push(`…共 ${items.length} 项`)
  return lines
}

/** 统一出口：段落/行（可嵌套数组）→ 单个 text 块。 */
function renderText(sections) {
  const flat = []
  const push = (value) => {
    if (value === null || value === undefined || value === '') return
    if (Array.isArray(value)) {
      for (const item of value) push(item)
      return
    }
    flat.push(String(value))
  }
  push(sections)
  return textBlock(flat.join('\n'))
}

/** ok=false 的统一失败摘要（带失败码与下一步建议）。 */
function failureText(value) {
  const reason = value && (value.reason || value.detail || value.error || value.message)
  const code = value && value.code ? `[${value.code}] ` : ''
  const next = value && value.next ? `\n下一步：${readable(value.next, 300)}` : ''
  return reason ? `失败：${code}${readable(reason, 400)}${next}` : '失败：操作未完成（未返回原因）'
}

/** 通用兜底渲染：任意返回值 → 中文键值摘要；不抛错、不空块。 */
function fallbackText(value) {
  if (value === undefined) return '（无返回值）'
  if (value === null) return '（空）'
  if (typeof value !== 'object') return readable(value, 1000)
  if (Array.isArray(value)) {
    return value.length ? linesOf(value, (item) => readable(item, 200)).join('\n') : '（空列表）'
  }
  const lines = []
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue
    lines.push(lineOf(labelOf(key), raw))
  }
  return lines.length ? lines.join('\n') : '（无返回值）'
}

/** 统一包装：任何 render 都不抛错，且必然返回非空 text 块数组。 */
function safeRender(fn) {
  return (_args, value) => {
    try {
      const blocks = fn(value)
      const list = Array.isArray(blocks)
        ? blocks.filter((block) => block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
        : []
      return list.length ? list : textBlock(fallbackText(value))
    } catch {
      return textBlock(fallbackText(value))
    }
  }
}

/* --------------------------------------------------------- schema 小工具 */

const schemaStr = { type: 'string' }
const schemaNum = { type: 'number' }
const schemaBool = { type: 'boolean' }
const schemaArr = (items = {}) => ({ type: 'array', items })
const schemaObj = (properties = {}, required) => ({ type: 'object', properties, ...(required ? { required } : {}) })
const openObject = () => ({ type: 'object', additionalProperties: true })
/**
 * D-13 修复：可空字符串（宿主 raw output schema 不支持 type 数组，但支持 oneOf；
 * 且校验要求恰好一支匹配 → string|null 二选一）。用于「未降级返回 null、降级返回字符串」字段。
 */
const schemaNullableStr = { oneOf: [{ type: 'string' }, { type: 'null' }] }

/** 生成一个 output 定义：schema 自动带 ok + 失败码字段，render 走安全包装。 */
const out = (properties = {}, render, required = ['ok']) => ({
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean', description: '是否成功' },
      code: { type: 'string', description: '失败类别（成功时不返回；取值见 TOOL_FAILURE_CODES）' },
      reason: { type: 'string', description: '失败原因（成功时不返回）' },
      next: { type: 'string', description: '失败后的下一步建议（成功时不返回）' },
      ...properties,
    },
    required,
  },
  render: safeRender(render),
})

/** 兜底 output：理论上不会用到（TOOL_OUTPUTS 覆盖全部 36 个工具）。 */
function genericOutput() {
  return {
    schema: { type: 'object', additionalProperties: true },
    render: safeRender((value) => textBlock(fallbackText(value))),
  }
}

/* ------------------------------------------------------- 常用结构片段 */

const projectItem = schemaObj(
  { title: schemaStr, path: schemaStr, updatedAt: schemaNum, episodeCount: schemaNum },
  ['title'],
)
const contractSchema = openObject()
const outlineRow = schemaObj(
  {
    order: schemaNum,
    title: schemaStr,
    logline: schemaStr,
    hook: schemaStr,
    twist: schemaStr,
    cliffhanger: schemaStr,
    estDurationSec: schemaNum,
  },
  ['order'],
)
const draftItem = schemaObj(
  {
    id: schemaStr,
    kind: schemaStr,
    title: schemaStr,
    order: schemaNum,
    status: schemaStr,
    note: schemaStr,
    createdAt: schemaStr,
  },
  ['id'],
)
const assetItem = schemaObj(
  {
    id: schemaStr,
    name: schemaStr,
    kind: schemaStr,
    source: schemaStr,
    bytes: schemaNum,
    // D-10（0.4.2）：原为 schemaObj(空 properties, ['sha256']) → 生成 required:['sha256'] 但 properties:{}
    // 的非法 JSON Schema，被 DSH `assertSupportedJsonSchema` 拒绝 → drama_list_assets /
    // drama_add_asset 静默注册失败（32/34）。sha256 实际是十六进制字符串（未计算时为空串，
    // 见下面的 assetForOutput：历史数据里的 null 在输出边界归一为空串，保持 output.schema 契约）。
    sha256: schemaStr,
    linkedShots: schemaArr(schemaStr),
    note: schemaStr,
  },
  ['id'],
)
/**
 * 把素材对象投影成 output.schema 契约形状：sha256 必须是字符串。
 * store 中 sha256 可能为 null（文件 > HASH_LIMIT 或读取失败时未计算，见 store.addAsset），
 * 而 DSH 会对每个成功工具结果按 output.schema 校验（不通过抛 ToolOutputError），
 * 因此在工具输出边界把 null 归一为 ''（渲染层仍显示「未计算」）。
 * @param {object} asset store 中的素材对象
 * @returns {object} 满足 assetItem schema 的素材对象
 */
const assetForOutput = (asset) => (asset && typeof asset === 'object' ? { ...asset, sha256: typeof asset.sha256 === 'string' ? asset.sha256 : '' } : asset)
const taskItem = openObject()

/* ------------------------------------------------------------- 小渲染器 */

/** 契约摘要：平台 / 受众 / 单集时长 / 目标集数 / 画幅 / 钩子密度 / 红线；C1 起有值时追加八大世界设定。 */
function contractLines(contract) {
  const c = contract || {}
  const duration = Array.isArray(c.episodeDurationSec) ? c.episodeDurationSec.filter((v) => v != null).join(' ~ ') : '—'
  const lines = [
    lineOf('平台', c.platform || '—'),
    lineOf('受众', c.audience || '—'),
    `单集时长：${duration ? `${duration} 秒` : '—'}`,
    lineOf('目标集数', c.targetEpisodes || '—'),
    `画幅：${c.orientation === 'landscape' ? '横屏' : c.orientation === 'portrait' ? '竖屏' : '—'}`,
    lineOf('钩子密度', c.hookDensity || '—'),
    lineOf('审核红线', c.redlines || '—'),
  ]
  // v0.16.2（C1 / E14）：仅当世界字段有值时追加（旧项目输出不变）。
  for (const { key, label } of WORLD_CONTRACT_FIELDS) {
    if (typeof c[key] === 'string' && c[key].trim()) lines.push(lineOf(label, c[key]))
  }
  return lines
}

/** 预算摘要：上限 / 已消耗 / 剩余。 */
function budgetLineOf(budget) {
  const b = budget || {}
  const limit = b.limitPoints == null ? '未设上限' : `${b.limitPoints} 积分`
  const spent = Number(b.spentPoints) || 0
  const remaining = b.remainingPoints == null ? '—' : `${b.remainingPoints} 积分`
  return `预算：上限 ${limit} / 已消耗 ${spent} 积分 / 剩余 ${remaining}`
}

/** 画布绑定摘要。 */
function bindingLines(binding) {
  const b = binding || {}
  if (b.ok) return [`画布绑定：已绑定（${b.backend || '后端'} · ${b.uuid || '未记录 uuid'}）`]
  const lines = [`画布绑定：未绑定或不可用 —— ${readable(b.detail || b.reason || '未知原因', 300)}`]
  if (b.fix) lines.push(`修复：${readable(b.fix, 200)}`)
  return lines
}

const KIND_TEXT = { image: '分镜图', video: '分镜视频', audio: '配音' }

/* --------------------------------------------------------------- 契约表 */

export const TOOL_OUTPUTS = {
  drama_list_projects: out(
    {
      count: schemaNum,
      projects: schemaArr(projectItem),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const projects = (value && value.projects) || []
      return renderText([
        `短剧项目：共 ${projects.length} 个`,
        ...linesOf(
          projects,
          (project) => `《${project.title || '未命名'}》 —— 分集剧本 ${project.episodeCount || 0} 集（${project.path || '—'}）`,
          '当前工作区还没有短剧项目；如用户需要新建，请明确说明。',
        ),
      ])
    },
  ),

  drama_create_project: out(
    {
      project: projectItem,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const project = (value && value.project) || value || {}
      return renderText([
        `已新建短剧《${project.title || '未命名'}》`,
        lineOf('数据目录', project.path),
        '已生成 13 个一级节点（契约 / 总纲 / 人物 / 剧本 / 分镜 / 记忆 / 素材 / 草稿区 / 定稿 / 账本 / 导出 等）',
        '下一步：drama_save_contract 写剧集契约 → drama_save_outline 写分集大纲。',
      ])
    },
  ),

  drama_get_project: out(
    {
      title: schemaStr,
      contract: contractSchema,
      outline: schemaArr(outlineRow),
      characters: schemaArr(openObject()),
      episodes: schemaArr(schemaNum),
      pendingDrafts: schemaNum,
      styleDNA: openObject(),
      styleDirection: openObject(),
      stylePrompt: openObject(),
      styleReferences: schemaArr(openObject()),
      styleReferenceFilms: schemaArr(openObject()),
      styleDirectorStyles: schemaArr(openObject()),
      worldDoc: openObject(),
      worldLegacy: schemaArr(openObject()),
      assetTypes: schemaArr(openObject()),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const title = (value && value.title) || '当前短剧'
      const outline = (value && value.outline) || []
      const characters = (value && value.characters) || []
      const episodes = (value && value.episodes) || []
      return renderText([
        `《${title}》`,
        ...contractLines(value && value.contract),
        `总纲：${outline.length} 集`,
        `人物：${characters.length} 人${characters.length ? `（${characters.slice(0, 8).map((card) => card && card.name).filter(Boolean).join('、')}）` : ''}`,
        `分集剧本：${episodes.length} 集${episodes.length ? `（第 ${episodes.slice(0, 10).join('、')} 集）` : ''}`,
        `待处理草稿：${Number(value && value.pendingDrafts) || 0} 条`,
        ...(Array.isArray(value && value.assetTypes) ? [`资产类型：${value.assetTypes.filter((item) => item && item.builtin === false).length} 个自定义 + ${value.assetTypes.filter((item) => item && item.builtin === true).length} 个内置`] : []),
        ...(value && value.styleDirection ? [`视觉圣经：${value.styleDirection.status} · revision ${value.styleDirection.revision} · hash ${String(value.styleDirection.hash || '').slice(0, 8)}`] : []),
        ...(value && value.stylePrompt ? ['（已冻结，生图/视频将注入只读章节）'] : []),
      ])
    },
  ),

  drama_save_contract: out(
    {
      contract: contractSchema,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const contract = (value && value.contract) || {}
      return renderText([
        `已保存剧集契约：${contract.title || (value && value.title) || '当前短剧'}`,
        ...contractLines(contract),
        '该契约是后续大纲/剧本/分镜生成的强约束输入。',
      ])
    },
  ),

  drama_save_outline: out(
    {
      count: schemaNum,
      rows: schemaArr(outlineRow),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const rows = (value && value.rows) || []
      const count = Number(value && value.count) || rows.length
      const lines = [`已保存分集大纲：共 ${count} 集`]
      if (rows.length) {
        lines.push(...rows.slice(0, 10).map((row) => `· 第 ${row.order} 集${row.title ? `《${row.title}》` : ''} —— ${readable(row.logline || row.hook || '—', 80)}`))
        if (rows.length > 10) lines.push(`…共 ${rows.length} 集`)
      }
      return renderText(lines)
    },
  ),

  drama_save_characters: out({ count: schemaNum }, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    return renderText([
      `已保存人物设定：共 ${Number(value && value.count) || 0} 人`,
      '主角记得补形象提示词（appearancePrompt），否则后续生图一致性会受影响；可用 drama_check_consistency 自查。',
    ])
  }),

  drama_read_episode: out(
    {
      title: schemaStr,
      order: schemaNum,
      text: schemaStr,
      revision: { oneOf: [{ type: 'number' }, { type: 'null' }] },
      hash: schemaNullableStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const title = (value && value.title) || '当前短剧'
      const order = Number(value && value.order) || 0
      const text = String((value && value.text) || '')
      if (!text.trim()) {
        return renderText([`《${title}》第 ${order || '?'} 集还没有正文`, '可直接用 drama_write_content 写入本集正文，或 drama_import_script 导入已有剧本。'])
      }
      const body = text.length > 4000 ? `${text.slice(0, 4000)}\n…（正文共 ${text.length} 字符，已截断）` : text
      const meta = value && value.revision != null ? ` · revision ${value.revision}${value.hash ? ` · ${String(value.hash).slice(0, 8)}` : ''}` : ''
      return renderText([`《${title}》第 ${order || '?'} 集 —— 正文 ${text.split(/\r?\n/).length} 行 / ${text.length} 字符${meta}`, '', body])
    },
  ),

  drama_write_content: out(
    {
      kind: schemaStr,
      applied: schemaStr,
      historySnapshot: schemaStr,
      hash: schemaStr,
      before: openObject(),
      after: openObject(),
      delta: openObject(),
      rendered: openObject(),
      snapshotId: schemaStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const head = `已写入正式稿：${value.kind || value.applied || '内容'}（${value.hash ? String(value.hash).slice(0, 8) : 'hash 未返回'}）`
      const lines = [head]
      if (value.before && value.after) lines.push(`镜数：${value.before.shots} → ${value.after.shots}；时长：${value.before.totalSec ?? 0}s → ${value.after.totalSec ?? 0}s`)
      const removed = value.delta && Array.isArray(value.delta.removedShots) ? value.delta.removedShots : []
      if (removed.length) lines.push(`⚠ 本次移除了 ${removed.length} 个镜头：${removed.join(',')}`)
      if (value.delta && value.delta.addedShots && value.delta.addedShots.length) lines.push(`本次新增：${value.delta.addedShots.join(',')}`)
      if (value.rendered) lines.push(`渲染回执：storyboard ${String(value.rendered.storyboardJson || '').slice(0, 8)} / md ${String(value.rendered.md || '').slice(0, 8)}`)
      lines.push(value.historySnapshot ? `历史快照：${value.historySnapshot}` : '历史快照：无旧内容（首次写入）')
      return renderText(lines)
    },
  ),
  drama_get_shot: out(
    {
      title: schemaStr,
      episode: schemaNum,
      shotNumber: schemaStr,
      index: schemaNum,
      shot: openObject(),
      neighbors: openObject(),
      hash: schemaStr,
      expectedHash: schemaStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const shot = value.shot || {}
      const lines = [`《${value.title || '?'}》第 ${value.episode || '?'} 集 · 镜 ${value.shotNumber}（第 ${Number(value.index) + 1} 镜）`]
      lines.push(`videoPrompt ${String(shot.videoPrompt || '').length} 字 · scriptExcerpt ${String(shot.scriptExcerpt || '').length} 字 · duration ${Number(shot.durationSec) || 0}s`)
      if (value.hash) lines.push(`storyboard hash：${String(value.hash).slice(0, 12)}…（可直接作 upsert expectedHash）`)
      const preview = String(shot.videoPrompt || shot.scriptExcerpt || shot.description || '').slice(0, 200)
      if (preview) lines.push(preview)
      if (value.neighbors) {
        const p = value.neighbors.previous
        const n = value.neighbors.next
        lines.push(`相邻镜：前 ${p ? `${p.shotNumber}(${p.durationSec}s)` : '无'} / 后 ${n ? `${n.shotNumber}(${n.durationSec}s)` : '无'}`)
      }
      return renderText(lines)
    },
  ),
  drama_upsert_shot: out(
    {
      shotNumber: schemaStr,
      changedFields: { type: 'array', items: { type: 'string' } },
      before: openObject(),
      after: openObject(),
      targetShot: openObject(),
      table: openObject(),
      rendered: openObject(),
      snapshotId: schemaStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const fields = Array.isArray(value.changedFields) ? value.changedFields : []
      const lines = [`已回填单镜：镜 ${value.shotNumber}（${fields.length ? fields.join('/') : '无字段变化'}）`]
      if (value.table) lines.push(`镜数：${value.table.shots}；总时长：${value.table.totalSec ?? 0}s`)
      if (value.rendered) lines.push(`已重渲染：JSON ${value.rendered.storyboardJson === true ? 'true' : String(value.rendered.jsonHash || '').slice(0, 8)} / MD ${value.rendered.md === true ? 'true' : String(value.rendered.mdHash || '').slice(0, 8)}`)
      if (value.snapshotId) lines.push(`历史快照：${value.snapshotId}`)
      return renderText(lines)
    },
  ),
  drama_search_context: out(
    {
      title: schemaStr,
      query: schemaStr,
      hits: schemaArr(
        schemaObj(
          {
            path: schemaStr,
            score: schemaNum,
            matched: schemaArr(schemaStr),
            excerpt: schemaStr,
            // v0.7.0：定位模板化（只增）—— 明确集/场/镜或条目级 key
            locator: schemaStr,
            location: openObject(),
          },
          ['path'],
        ),
      ),
      scanned: schemaNum,
      // P2-4 / v0.6.4：采集可观测（只增字段）
      truncated: schemaNum,
      scanMeta: openObject(),
      degraded: schemaBool,
      // D-13：未降级时实现返回 null → schema 必须 nullable（oneOf string|null）
      degradeReason: schemaNullableStr,
      method: schemaStr,
      enabled: schemaBool,
      topK: schemaNum,
      reason: schemaStr,
      // v0.7.0 A 方案：意图识别/同义扩展/条目级索引可观测（只增）
      intent: schemaStr,
      expandedTerms: schemaArr(schemaStr),
      entryLevel: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const hits = (value && value.hits) || []
      const method = (value && value.method) || 'local-lexical'
      const lines = []
      if (value.enabled === false) {
        lines.push('检索已在设置中关闭（settings.retrievalEnabled=false），未执行检索；写入正文前请手动核对设定。')
      } else {
        lines.push(`检索「${value.query || '—'}」：命中 ${hits.length} 条（扫描 ${Number(value.scanned) || 0} 篇文档，截断 ${Number(value.truncated) || 0}，方式：${method}${value.degraded ? '，已降级' : ''}）`)
        if (value.degraded && value.degradeReason) lines.push(`降级原因：${readable(value.degradeReason, 300)}`)
        const scanMeta = value.scanMeta
        if (scanMeta && scanMeta.byType) {
          lines.push(
            `扫描分层：契约 ${scanMeta.byType.contract ?? 0} / 总纲 ${scanMeta.byType.outline ?? 0} / 人物 ${scanMeta.byType.characters ?? 0} / 分集 ${scanMeta.byType.episodes ?? 0} / 分镜 ${scanMeta.byType.shots ?? 0} / 世界观 ${scanMeta.byType.world ?? 0} / 记忆 ${scanMeta.byType.memory ?? 0}`,
          )
        }
        if (value.intent) {
          const expanded = Array.isArray(value.expandedTerms) && value.expandedTerms.length ? `；同义扩展：${value.expandedTerms.join('、')}` : ''
          lines.push(`查询意图：${value.intent}${expanded}`)
        }
        if (value.entryLevel && value.entryLevel.enabled) {
          const types = value.entryLevel.types || {}
          lines.push(`条目级索引：世界观 ${types.world ?? 0} 条 / 记忆 ${types.memory ?? 0} 条（可定位到条目 key）`)
        }
      }
      if (!hits.length && value.enabled !== false) lines.push('没有命中相关设定；可换更具体的人物名/地点/桥段关键词再试。')
      for (const hit of hits.slice(0, 8)) {
        lines.push(`· ${hit.path || '—'}（相关度 ${hit.score ?? '—'}）`)
        if (hit.locator) lines.push(`  定位：${readable(hit.locator, 160)}`)
        lines.push(`  ${readable(hit.excerpt || '—', 200)}`)
      }
      if (hits.length > 8) lines.push(`…共 ${hits.length} 条命中`)
      return renderText(lines)
    },
  ),

  drama_get_progress: out(
    {
      title: schemaStr,
      stage: schemaStr,
      steps: schemaArr(schemaObj({ key: schemaStr, label: schemaStr, done: schemaBool }, ['key'])),
      facts: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const steps = (value && value.steps) || []
      const facts = (value && value.facts) || {}
      const current = steps.find((step) => step.key === (value && value.stage))
      return renderText([
        `《${(value && value.title) || '当前短剧'}》当前阶段：${current ? current.label : (value && value.stage) || '未知'}`,
        `步骤：${steps.map((step) => `${step.done ? '✓' : '·'} ${step.label || step.key}`).join('  ') || '—'}`,
        `统计：大纲 ${facts.outlineCount ?? 0} 集 / 人物 ${facts.characterCount ?? 0} 人 / 剧本 ${facts.episodeCount ?? 0} 集 / 分镜 ${facts.storyboardCount ?? 0} 集`,
        `本剧记忆 ${facts.memoryCount ?? 0} 条（未回收 ${facts.openMemoryCount ?? 0}） · 已导出 ${facts.exportCount ?? 0} 次 · 目标集数 ${facts.targetEpisodes ?? 0}`,
      ])
    },
  ),

  drama_save_memory: out({ count: schemaNum }, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    return renderText([
      `已保存本剧记忆：共 ${Number(value && value.count) || 0} 条`,
      '覆盖伏笔 / 已用桥段 / 时间线 / 待回收四类；生成新内容前先读，可避免重复桥段与设定冲突。',
    ])
  }),

  drama_save_world: out({ count: schemaNum }, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    return renderText([`已保存世界观设定：共 ${Number(value && value.count) || 0} 条（v3：8 固定类 + 可选其他；summary/rules/tertiaryTags/entries；entry 可带 extension 二级与 tertiary 三级）`])
  }),

  drama_get_dialogue: out(
    {
      title: schemaStr,
      byCharacter: schemaArr(schemaObj({ character: schemaStr, count: schemaNum, episodes: schemaArr(schemaNum) }, ['character'])),
      lineCount: schemaNum,
      lines: schemaArr(schemaObj({ episode: schemaNum, scene: schemaStr, character: schemaStr, text: schemaStr })),
      sfx: schemaArr(openObject()),
      truncated: schemaBool,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const byCharacter = (value && value.byCharacter) || []
      const sfx = (value && value.sfx) || []
      return renderText([
        `《${(value && value.title) || '当前短剧'}》台词汇总：${Number(value && value.lineCount) || 0} 句 / 角色 ${byCharacter.length} 人${value && value.truncated ? '（结果已截断）' : ''}`,
        ...linesOf(
          byCharacter,
          (row) => `${row.character || '未具名'}：${row.count ?? 0} 句（第 ${Array.isArray(row.episodes) ? row.episodes.join('、') : '—'} 集）`,
          '还没有抽取到台词——剧本里请用「角色：台词」的格式书写。',
          15,
        ),
        `分镜音效：${sfx.length} 条`,
      ])
    },
  ),

  drama_export_voice_script: out(
    {
      written: schemaArr(schemaObj({ episode: schemaNum, file: schemaStr, lines: schemaNum })),
      total: schemaNum,
      note: schemaStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const written = (value && value.written) || []
      return renderText([
        `配音稿已生成：共 ${Number(value && value.total) || 0} 句 / ${written.length} 集`,
        ...linesOf(written, (file) => `第 ${file.episode ?? '?'} 集：${file.lines ?? 0} 句 → ${file.file || '—'}`, '没有可导出的台词。'),
        value.note || '产物在项目「台词与音效/」目录下。',
      ])
    },
  ),

  drama_list_assets: out(
    {
      count: schemaNum,
      assets: schemaArr(assetItem),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const assets = (value && value.assets) || []
      return renderText([
        `素材：共 ${assets.length} 个`,
        ...linesOf(
          assets,
          (asset) =>
            `${asset.name || '未命名'}（${asset.kind || 'other'}，${((Number(asset.bytes) || 0) / 1024).toFixed(1)} KB）${Array.isArray(asset.linkedShots) && asset.linkedShots.length ? ` 关联镜头：${asset.linkedShots.join('、')}` : ''}`,
          '素材库为空；生成产物可用 drama_intake_artifact 收进项目。',
        ),
      ])
    },
  ),

  // C3（E16/H-8）：drama_asset_save 输出契约（D-10 门禁要求 35/35 全登记；仅 saveDraft）
  drama_asset_save: out(
    {
      kind: schemaStr,
      id: schemaStr,
      path: schemaStr,
      hash: schemaStr,
      locked: schemaBool,
      media: openObject(),
      states: schemaArr(openObject()),
      defaultStateId: schemaStr,
      version: schemaNum,
      references: schemaArr(openObject()),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      if (value && Array.isArray(value.states)) {
        return renderText([
          `已保存角色状态：${value.id || '—'}（${value.states.length} 个状态）`,
          `默认状态：${value.defaultStateId || '—'}`,
          ...linesOf(value.states, (state) => `${state.id} · ${state.name}${state.thumbnail ? ' · 已选图' : ''}`, '（无状态）'),
          `版本：${value.version ?? '—'}${value.hash ? ` · hash ${String(value.hash).slice(0, 12)}…` : ''}`,
        ])
      }
      const kindText = value && value.kind === 'scene' ? '场景卡' : '资产卡'
      const locked = value && value.locked === true
      return renderText([
        `已保存${kindText}提示词：${(value && value.id) || '—'}`,
        lineOf('锁定状态', locked ? '已锁定' : '未锁定'),
        lineOf('文件 hash', value && value.hash ? `${String(value.hash).slice(0, 16)}…` : '（未返回）'),
        '仅写提示词；final 表示锁定，解锁后可继续编辑。',
      ])
    },
  ),

  drama_add_asset: out({ asset: assetItem }, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    const asset = (value && value.asset) || value || {}
    return renderText([
      `已登记素材：${asset.name || '未命名'}（${asset.kind || 'other'}，${((Number(asset.bytes) || 0) / 1024).toFixed(1)} KB）`,
      lineOf('来源路径', asset.source),
      lineOf('sha256', asset.sha256 ? `${asset.sha256.slice(0, 16)}…` : '（未计算）'),
      Array.isArray(asset.linkedShots) && asset.linkedShots.length ? `关联镜头：${asset.linkedShots.join('、')}` : '未关联镜头。',
      '只登记路径与校验信息，未复制原始文件（FR-B08）。',
    ])
  }),

  drama_finalize_episode: out(
    {
      order: schemaNum,
      version: schemaNum,
      finalizedAt: schemaStr,
      shots: schemaNum,
      files: schemaArr(schemaStr),
      restored: schemaArr(schemaStr),
      checks: openObject(),
      approval: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const files = (value && value.files) || []
      if (Array.isArray(value && value.restored)) {
        return renderText([
          `第 ${value.order ?? '?'} 集已回滚到定稿 v${value.version ?? '?'}（${value.restored.join('、') || '内容'}）`,
          value.approval ? `用户已批准（审批指纹 ${String(value.approval.fingerprint || '').slice(0, 16)}…）` : '',
          '回滚前内容可在「定稿」历史中找回；如需恢复到回滚前状态，可再次定稿新版本。',
        ])
      }
      return renderText([
        `第 ${value.order ?? '?'} 集已定稿 v${value.version ?? '?'}（镜头 ${value.shots ?? 0} 个）`,
        lineOf('定稿时间', value.finalizedAt),
        ...linesOf(files, (file) => file, '（本次没有生成快照文件）'),
        value.checks && value.checks.summary
          ? `确定性检查：通过（${value.checks.summary.passed}/${value.checks.summary.total} 项${value.checks.summary.warned ? `，警告 ${value.checks.summary.warned} 项（不阻断）` : ''}${value.checks.summary.skipped ? `，跳过 ${value.checks.summary.skipped} 项` : ''}）`
          : '',
        '需要回滚时可在面板「定稿」页选择历史版本。',
      ])
    },
  ),

  drama_list_finalized: out(
    {
      count: schemaNum,
      finalized: schemaArr(
        schemaObj({ order: schemaNum, version: schemaNum, finalizedAt: schemaStr, lines: schemaNum, shots: schemaNum, files: schemaArr(schemaStr) }),
      ),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const finalized = (value && value.finalized) || []
      return renderText([
        `已定稿：共 ${finalized.length} 集`,
        ...linesOf(
          finalized,
          (item) => `第 ${item.order ?? '?'} 集 v${item.version ?? '?'} —— ${item.finalizedAt || '—'}（${item.shots ?? 0} 镜 / ${item.lines ?? 0} 行）`,
          '还没有定稿记录；可用 drama_finalize_episode 冻结某一集。',
        ),
      ])
    },
  ),

  drama_get_ledger: out(
    {
      totals: openObject(),
      warnings: schemaArr(schemaStr),
      perEpisode: schemaArr(openObject()),
      storyboard: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const totals = (value && value.totals) || {}
      const warnings = (value && value.warnings) || []
      const perEpisode = (value && value.perEpisode) || []
      const storyboard = value && value.storyboard
      return renderText([
        '项目账本（由剧本与分镜推导）',
        `合计：${totals.episodes ?? 0} 集 / ${totals.scenes ?? 0} 场 / ${totals.shots ?? 0} 镜 / ${totals.durationSec ?? 0} 秒（约 ${((Number(totals.durationSec) || 0) / 60).toFixed(1)} 分钟）`,
        `角色 ${(totals.characters || []).length} 人 · 地点 ${(totals.locations || []).length} 处`,
        ...linesOf(
          perEpisode,
          (row) =>
            `第 ${row.order ?? '?'} 集：场景 ${row.scenes ?? 0}（内 ${row.interiorScenes ?? 0} / 外 ${row.exteriorScenes ?? 0}） · 镜头 ${row.shots ?? 0} · ${row.durationSec ?? 0} 秒`,
          '还没有可分集的剧本。',
          10,
        ),
        ...(storyboard ? [`分镜读取：第 ${storyboard.order ?? '?'} 集 · ${storyboard.count ?? 0} 镜 · hash ${storyboard.hash || '—'}`] : []),
        warnings.length ? `成本提示：\n${warnings.map((warning) => `· ${readable(warning, 200)}`).join('\n')}` : '成本提示：未发现明显风险。',
      ])
    },
  ),

  drama_import_script: out(
    {
      action: schemaStr,
      format: schemaStr,
      episode: schemaNum,
      shots: schemaNum,
      groups: schemaNum,
      groupsSaved: schemaBool,
      coverage: openObject(),
      warnings: schemaArr(openObject()),
      diff: openObject(),
      conflicts: schemaArr(openObject()),
      canApply: schemaBool,
      requiresOverwrite: schemaBool,
      stats: openObject(),
      episodes: schemaArr(openObject()),
      written: schemaArr(openObject()),
      skipped: schemaArr(schemaNum),
      approval: openObject(),
      // v0.11.4（task-103 / 2-5）：互通只读匹配 hints（add-only；旧字段不变）
      assetRefs: openObject(),
      sceneHints: openObject(),
      styleHints: openObject(),
      interopSections: schemaArr(openObject()),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      // v0.10.1（task-81）：分镜提示词 MD 导入（预览/应用）
      if (value && value.format === 'shot-prompt') {
        const coverage = value.coverage || {}
        const coverageText = Object.entries(coverage)
          .filter(([key]) => !['assets'].includes(key))
          .map(([key, percent]) => `${key} ${percent}%`)
          .join(' / ')
        const warnings = value.warnings || []
        if (value.action === 'preview') {
          const diff = value.diff || {}
          return renderText([
            `分镜提示词预览：第 ${value.episode ?? '?'} 集 解析 ${value.shots ?? 0} 镜${value.groups ? ` / ${value.groups} 个分组` : ''}`,
            `覆盖情况：新增 ${diff.added ?? 0} / 更新 ${diff.updated ?? 0} / 不变 ${diff.unchanged ?? 0}${diff.removed ? ` / 移除 ${diff.removed}` : ''}（现有 ${diff.currentShots ?? 0} 镜）`,
            coverageText ? `字段覆盖：${coverageText}（资产占位符 ${coverage.assets ?? 0} 处）` : '',
            warnings.length ? `警告 ${warnings.length} 条：${warnings.slice(0, 3).map((item) => item.message).join('；')}` : '无警告',
            value.requiresOverwrite ? '⚠ 应用将覆盖现有分镜，需用户批准。' : '应用不会覆盖现有分镜。',
            '预览不写盘；确认后用 action=apply 应用。',
          ])
        }
        return renderText([
          `已导入分镜：第 ${value.episode ?? '?'} 集 ${value.shots ?? 0} 镜${value.groupsSaved ? ` / ${value.groups ?? 0} 个分组已写入 sidecar` : '（未提供分组，sidecar 未改动）'}`,
          `覆盖情况：新增 ${value.diff?.added ?? 0} / 更新 ${value.diff?.updated ?? 0} / 不变 ${value.diff?.unchanged ?? 0}`,
          coverageText ? `字段覆盖：${coverageText}（资产占位符 ${coverage.assets ?? 0} 处）` : '',
          warnings.length ? `警告 ${warnings.length} 条（建议复核）：${warnings.slice(0, 3).map((item) => item.message).join('；')}` : '',
          value.approval ? '用户已批准覆盖现有分镜。' : '',
          '可用 drama_export format=vcs 导出草帽/VCS 兼容视图核对。',
        ])
      }
      if (value && value.action === 'preview') {
        const stats = value.stats || {}
        const episodes = value.episodes || []
        return renderText([
          `导入预览：${stats.episodes ?? episodes.length} 集 / ${stats.scenes ?? 0} 场 / 人物 ${stats.characters ?? 0} 人 / ${stats.lines ?? 0} 行`,
          ...linesOf(episodes, (episode) => `第 ${episode.order ?? '?'} 集${episode.title ? `《${episode.title}》` : ''}：${episode.scenes ?? 0} 场 / ${episode.lines ?? 0} 行 / 角色 ${(episode.characters || []).length} 人`, '未识别出任何剧集。', 10),
          '预览不写盘；确认后用 action=apply 落盘。',
        ])
      }
      const written = (value && value.written) || []
      const skipped = (value && value.skipped) || []
      return renderText([
        `已导入：写出 ${written.length} 集${skipped.length ? `，跳过 ${skipped.length} 集（已存在，第 ${skipped.join('、')} 集）` : ''}`,
        ...linesOf(written, (episode) => `第 ${episode.order ?? '?'} 集：${episode.scenes ?? 0} 场 / ${episode.lines ?? 0} 行`, '（没有写出任何分集）'),
      ])
    },
  ),

  drama_plan_generation: out(
    {
      allowed: schemaBool,
      task: taskItem,
      budget: openObject(),
      reason: schemaStr,
      detail: schemaStr,
      remainingAfter: schemaNum,
      costTier: schemaNullableStr,
      costTierRequested: schemaNullableStr,
      costTierFallback: schemaBool,
      costTierFallbackReason: schemaNullableStr,
    },
    (value) => {
      if (value && value.ok === false) {
        return renderText([
          `预算闸门拦截：${readable(value.detail || value.reason || '超出预算上限', 400)}`,
          budgetLineOf(value.budget),
          '不要直接提交；先与用户确认或调整预算上限（drama_budget action=set）。',
        ])
      }
      const task = (value && value.task) || {}
      return renderText([
        `已登记生成任务：${task.id || '—'}（${KIND_TEXT[task.kind] || task.kind || '生成'} · ${task.backend || '—'}${task.model ? ` · ${task.model}` : ''}）`,
        `集数：${task.episode ?? '—'} · 镜号：${(task.shots || []).join('、') || '—'} · 预估积分：${task.estimatePoints ?? '—'}`,
        budgetLineOf(value.budget),
        value.remainingAfter != null ? `本次之后剩余：${value.remainingAfter} 积分` : '',
        '状态 planned（仅登记，未触发）；确认后再执行实际生成。',
      ])
    },
  ),

  drama_record_generation: out(
    {
      task: taskItem,
      budget: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const task = (value && value.task) || {}
      return renderText([
        `任务已更新：${task.id || '—'} → ${task.status || '—'}`,
        task.actualPoints != null ? `实际消耗：${task.actualPoints} 积分（同一任务只记账一次）` : '',
        task.error ? `失败原因：${readable(task.error, 300)}` : '',
        budgetLineOf(value.budget),
      ])
    },
  ),

  drama_intake_artifact: out(
    {
      file: schemaStr,
      bytes: schemaNum,
      sha256: schemaStr,
      assetId: schemaStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      return renderText([
        `产物已收进项目：${value.file || '—'}（${((Number(value.bytes) || 0) / 1024).toFixed(1)} KB）`,
        lineOf('sha256', value.sha256 ? `${value.sha256.slice(0, 24)}…` : '—'),
        lineOf('素材 id', value.assetId),
        '断网后仍可用；已登记来源与关联镜头。',
      ])
    },
  ),

  drama_budget: out({ budget: openObject() }, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    const budget = (value && value.budget) || {}
    const entries = Array.isArray(budget.entries) ? budget.entries : []
    return renderText([
      budgetLineOf(budget),
      ...linesOf(
        entries.slice(-10).reverse(),
        (entry) => `${entry.at || '—'} · ${entry.backend || '—'} ${KIND_TEXT[entry.kind] || entry.kind || ''} · ${entry.points ?? 0} 积分${entry.estimated ? '（预估）' : ''} · ${entry.taskId || ''}`,
        '还没有消耗记录。',
        10,
      ),
    ])
  }),

  drama_plan_batch: out({ plan: openObject() }, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    const plan = (value && value.plan) || {}
    const items = plan.items || []
    const tasks = plan.tasks || []
    const quota = plan.quota || {}
    const estimate = plan.costEstimate || null
    const estimateLines = []
    if (estimate && estimate.points) {
      const sourceText = { caller: '调用方给定', ledger: '预算台账历史', default: '类型默认区间' }[estimate.points.source] || estimate.points.source || '启发式'
      estimateLines.push(
        `成本预估（${sourceText}）：积分 ${estimate.points.totalMin} ~ ${estimate.points.totalMax}（单件 ${estimate.points.unitMin} ~ ${estimate.points.unitMax}）；预计 tokens ${estimate.tokens?.totalMin ?? '—'} ~ ${estimate.tokens?.totalMax ?? '—'}`,
      )
    }
    const levels = quota.levels && typeof quota.levels === 'object' ? quota.levels : null
    if (levels && (levels.task?.limit != null || levels.episode?.limit != null || levels.project?.limit != null)) {
      const parts = []
      if (levels.task?.limit != null) parts.push(`单次上限 ${levels.task.limit}${levels.task.ok ? '' : '（超限）'}`)
      if (levels.episode?.limit != null) parts.push(`单集上限 ${levels.episode.limit}${levels.episode.ok ? '' : '（超限）'}`)
      if (levels.project?.limit != null) parts.push(`项目上限 ${levels.project.limit}${levels.project.ok ? '' : '（超限）'}`)
      estimateLines.push(`预算三级闸门：${parts.join(' / ')}`)
    }
    const lines = [
      `第 ${plan.episode ?? '?'} 集 ${plan.label || KIND_TEXT[plan.kind] || plan.kind || '生成'} 批次规划：${plan.count ?? items.length} 项（后端 ${plan.backend || '—'}${plan.model ? ` · ${plan.model}` : ''}）`,
      `预估积分：${plan.estimatePoints ?? 0}；预算闸门：${quota.ok ? (quota.limited ? '通过（已设上限）' : '通过（未设上限）') : `拦截 —— ${readable(quota.detail || '超预算', 200)}`}`,
      ...estimateLines,
      ...linesOf(items, (item) => `${item.name || item.shotNumber || '—'}：${readable(item.prompt || '—', 120)}`, '（没有可规划的镜头）', 8),
      `已登记任务：${tasks.length} 条`,
      plan.upstreamWarning ? `上游提示：${readable(plan.upstreamWarning, 300)}` : '',
      '本步只规划不触发；确认后用 drama_submit_batch 提交。',
    ]
    return renderText(lines)
  }),

  drama_submit_batch: out(
    {
      submitted: schemaNum,
      failed: schemaNum,
      results: schemaArr(openObject()),
      approval: openObject(),
      costTier: schemaNullableStr,
      costTierRequested: schemaNullableStr,
      costTierFallback: schemaBool,
      costTierFallbackReason: schemaNullableStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const results = (value && value.results) || []
      const estimated = results.reduce((sum, result) => sum + (Number(result && result.task && result.task.estimatePoints) || 0), 0)
      const actual = results.reduce((sum, result) => sum + (Number(result && result.task && result.task.actualPoints) || 0), 0)
      return renderText([
        `批次提交：成功 ${value.submitted ?? 0} / 失败 ${value.failed ?? 0}`,
        `预估费用合计：${estimated} 积分；实际消耗合计：${actual} 积分（未填实际值的项按 0 计）`,
        ...linesOf(
          results,
          (result) => `${result.node || result.taskId || '—'}：${result.ok ? '已提交' : `失败 —— ${readable(result.error || '未知原因', 160)}`}`,
          '（没有提交任何项）',
        ),
        '之后用 drama_collect_batch 收敛取产物；单镜失败不影响其余。',
      ])
    },
  ),

  drama_collect_batch: out(
    {
      collected: schemaNum,
      pending: schemaNum,
      failed: schemaNum,
      details: openObject(),
      budget: openObject(),
      costTier: schemaNullableStr,
      costTierRequested: schemaNullableStr,
      costTierFallback: schemaBool,
      costTierFallbackReason: schemaNullableStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const details = (value && value.details) || {}
      const collected = details.collected || []
      return renderText([
        `批次收敛：取回 ${value.collected ?? 0} / 待定 ${value.pending ?? 0} / 失败 ${value.failed ?? 0}`,
        ...linesOf(
          collected,
          (item) => `${item.taskId || '—'}：${Array.isArray(item.files) ? item.files.join('、') : '—'}`,
          '（本次没有取回产物；未完成的会留在 pending，可稍后再调）',
        ),
        ...linesOf(details.pending || [], (item) => `${item.taskId || '—'}：${readable(item.state || item.error || '未完成', 160)}`, '', 6),
        budgetLineOf(value.budget),
      ])
    },
  ),

  drama_canvas_status: out(
    {
      backend: schemaStr,
      binding: openObject(),
      snapshot: openObject(),
      canvases: schemaArr(openObject()),
      upstreamWarning: schemaStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const snapshot = (value && value.snapshot) || {}
      const canvases = (value && value.canvases) || []
      const lines = [
        `外部画布对接（后端：${value.backend || 'libtv'}）`,
        ...bindingLines(value.binding),
        snapshot.ok ? `画布快照：${snapshot.count ?? 0} 个节点（${snapshot.at || '—'}）` : `画布快照：不可用 —— ${readable(snapshot.detail || snapshot.reason || '未知原因', 200)}`,
        Array.isArray(canvases) ? `候选画布：${canvases.length} 个${canvases.length ? `（${canvases.slice(0, 5).map((item) => item.name || item.uuid || item.id).filter(Boolean).join('、')}）` : ''}` : '',
        value.upstreamWarning ? `上游提示：${readable(value.upstreamWarning, 300)}` : '',
      ]
      return renderText(lines)
    },
  ),

  drama_bind_canvas: out(
    {
      uuid: schemaStr,
      cwd: schemaStr,
      binding: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      return renderText([
        `已绑定外部画布：${value.uuid || '—'}（后端 ${value.backend || value.binding?.backend || 'libtv'}）`,
        lineOf('项目目录', value.cwd || value.binding?.bindingFile || '—'),
        ...bindingLines(value.binding),
      ])
    },
  ),

  drama_reconcile_canvas: out(
    {
      episode: schemaNum,
      sourceOfTruth: schemaStr,
      detail: schemaStr,
      totalNodes: schemaNum,
      storyboardShots: schemaNum,
      canvasShots: schemaNum,
      missingOnCanvas: schemaArr(schemaStr),
      extraOnCanvas: schemaArr(schemaStr),
      consistent: schemaBool,
    },
    (value) => {
      if (value && value.ok === false) {
        return renderText([
          `画布对账失败：${readable(value.detail || value.reason || '未知原因', 300)}`,
          `分镜镜头数：${value.storyboardShots ?? '—'}`,
        ])
      }
      const missing = (value && value.missingOnCanvas) || []
      const extra = (value && value.extraOnCanvas) || []
      return renderText([
        `第 ${value.episode ?? '?'} 集双主对账（事实源：${value.sourceOfTruth || 'storyboard'}）`,
        `分镜镜头 ${value.storyboardShots ?? 0} 个 / 画布镜头 ${value.canvasShots ?? 0} 个（画布节点共 ${value.totalNodes ?? 0} 个）`,
        missing.length ? `画布缺失：${missing.join('、')}` : '画布缺失：无',
        extra.length ? `画布多余：${extra.join('、')}` : '画布多余：无',
        value.consistent ? '结论：分镜与画布一致 ✓' : '结论：存在差异（只报告，不自动改画布）',
        value.detail ? readable(value.detail, 300) : '',
      ])
    },
  ),

  drama_upsert_episode: out(
    {
      order: schemaNum,
      revision: schemaNum,
      changedFields: { type: 'array', items: { type: 'string' } },
      titleFromBody: { type: 'boolean' },
      before: openObject(),
      after: openObject(),
      archivePath: schemaStr,
      archiveJsonPath: schemaStr,
      rendered: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const fields = Array.isArray(value.changedFields) ? value.changedFields : []
      const lines = [`已更新第 ${value.order} 集剧本 → revision ${value.revision}（${fields.length ? fields.join('/') : '无字段变化'}）`]
      if (value.titleFromBody) lines.push('标题来源：body 首行 H1（已自动同步 title）')
      if (value.before && value.after) lines.push(`标题：${value.before.title || '（空）'} → ${value.after.title || '（空）'}`)
      if (value.archivePath) lines.push(`旧正文已归档：${value.archivePath}`)
      if (value.rendered) lines.push(`已重渲染 md：${value.rendered.md === true ? 'true' : 'false'}`)
      return renderText(lines)
    },
  ),
  drama_episode_versions: out(
    {
      action: schemaStr,
      order: schemaNum,
      versions: { type: 'array', items: openObject() },
      count: schemaNum,
      revision: schemaNum,
      restoredFrom: schemaNum,
      changedFields: { type: 'array', items: { type: 'string' } },
      before: openObject(),
      after: openObject(),
      archivePath: schemaStr,
      rendered: openObject(),
      approval: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      if (value.action === 'restore') {
        return renderText([`已恢复第 ${value.order} 集到 revision ${value.restoredFrom} → 新 revision ${value.revision}`, `变更：${(value.changedFields || []).join('/') || '无'}；旧版已归档：${value.archivePath || '—'}`])
      }
      const versions = Array.isArray(value.versions) ? value.versions : []
      const lines = [`《${value.title || '当前短剧'}》第 ${value.order} 集版本：${versions.length} 个`]
      for (const item of versions) {
        lines.push(`· rev${item.revision ?? '—'} [${item.kind}] ${item.title || '（无标题）'}${item.supersededBy != null ? ` → rev${item.supersededBy}` : ''}`)
      }
      return renderText(lines)
    },
  ),
  drama_glossary: out(
    {
      action: schemaStr,
      terms: schemaArr(openObject()),
      exists: schemaBool,
      message: schemaStr,
      term: schemaStr,
      kind: schemaStr,
      hash: schemaStr,
      termsCount: schemaNum,
      snapshotId: schemaStr,
      beforeHash: schemaNullableStr,
      afterHash: schemaStr,
      before: schemaNullableStr,
      after: schemaStr,
      changedFields: schemaArr(schemaStr),
      currentHash: schemaNullableStr,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      if (value.action === 'add' || value.action === 'update') {
        return renderText([`术语表已${value.action === 'add' ? '新增' : '更新'}「${value.term}」；共 ${value.termsCount} 条；hash ${String(value.hash || '').slice(0, 16)}…`])
      }
      const terms = Array.isArray(value.terms) ? value.terms : []
      if (!terms.length) return renderText([value.exists === false ? '尚未建立术语表' : '术语表为空'])
      return renderText([`术语表 ${terms.length} 条`, ...terms.slice(0, 20).map((t) => `· ${t.term} [${t.kind}]${t.deprecated ? '（已废弃）' : ''}`)])
    },
  ),
  drama_check_consistency: out(
    {
      title: schemaStr,
      issues: schemaArr(schemaObj({ severity: schemaStr, code: schemaStr, message: schemaStr, where: schemaStr, episode: schemaNum, refs: schemaArr(schemaStr) }, ['severity'])),
      summary: openObject(),
      checkedAt: schemaStr,
      checkedEpisodes: schemaNum,
      items: schemaArr(openObject()),
      glossary: schemaStr,
      epvSummary: openObject(),
      epvSkipped: schemaBool,
      legacyChecksFull: schemaBool,
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const issues = (value && value.issues) || []
      const summary = (value && value.summary) || {}
      const lines = [
        `一致性检查：error ${summary.error ?? 0} / warn ${summary.warn ?? 0} / info ${summary.info ?? 0}（共 ${summary.total ?? issues.length} 项）`,
      ]
      if (summary.epvTotal) lines.push(`新增版本检查：${summary.errors ?? 0} error / ${summary.warns ?? 0} warn / ${summary.infos ?? 0} info（检查 ${value.checkedEpisodes ?? 0} 集；glossary ${value.glossary || 'absent'}）`)
      if (!issues.length) {
        lines.push('未发现问题 ✓')
      } else {
        for (const issue of issues.slice(0, 15)) {
          lines.push(`· [${issue.severity || 'info'}] ${readable(issue.message || '—', 200)}${issue.where ? `（${issue.where}）` : ''}`)
        }
        if (issues.length > 15) lines.push(`…共 ${issues.length} 项；完整清单见检查报告。`)
      }
      return renderText(lines)
    },
  ),

  drama_export: out(
    {
      format: schemaStr,
      file: schemaStr,
      bytes: schemaNum,
      relative: schemaStr,
      manifest: openObject(),
      verify: openObject(),
      checks: openObject(),
    },
    (value) => {
      if (value && value.ok === false) return renderText(failureText(value))
      const format = value.format === 'markdown' ? 'Markdown 全本' : value.format === 'json' ? 'JSON 结构化包' : value.format === 'csv' ? 'CSV 拍摄用分镜表（UTF-8 BOM）' : value.format === 'vcs' ? 'VCS/草帽兼容视图（只读）' : value.format || '—'
      const lines = [
        `已导出：${format}`,
        lineOf('产物路径', value.relative || value.file),
        lineOf('文件大小', `${((Number(value.bytes) || 0) / 1024).toFixed(1)} KB`),
      ]
      const checks = value.checks || {}
      const summary = checks.summary || {}
      if (checks.ok === true) lines.push(`确定性检查：通过（${summary.passed ?? '—'}/${summary.total ?? '—'} 项${summary.warned ? `，警告 ${summary.warned} 项（不阻断）` : ''}${summary.skipped ? `，跳过 ${summary.skipped} 项` : ''}）`)
      else if (checks.ok === false) lines.push(`确定性检查：未通过（${summary.failed ?? 0} 项）—— ${(checks.failed || []).map((item) => item.label || item.id).slice(0, 6).join('、')}`)
      if (checks.ok === true && summary.warned && Array.isArray(checks.warned) && checks.warned.length) {
        lines.push(`警告项（不阻断）：${checks.warned.map((item) => item.label || item.id).slice(0, 6).join('、')}`)
      }
      if (value.manifest && (value.manifest.relative || value.manifest.file)) lines.push(lineOf('校验清单', value.manifest.relative || value.manifest.file))
      if (value.verify) lines.push(`清单复算：${value.verify.ok ? '一致' : '存在差异'}（${value.verify.checked ?? 0} 个产物）`)
      return renderText(lines)
    },
  ),

  /* ---- T3 测试工具（仅测试环境注册） ---- */
  drama_test_echo: out({ echo: openObject(), testTools: schemaBool }, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    const echo = (value && value.echo) || {}
    return renderText([
      '测试工具已挂载并执行成功（说明 DSH_AI_DRAMA_TEST_TOOLS=1 生效）',
      lineOf('回显', echo),
    ])
  }),

  drama_test_failure: out({}, (value) => {
    if (value && value.ok === false) return renderText(failureText(value))
    return renderText(['测试工具未按预期失败'])
  }),
}


