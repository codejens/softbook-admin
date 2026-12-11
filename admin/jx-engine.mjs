/**
 * 软考题库 AI 解析核心引擎（admin 后台与 CLI 脚本共用）
 *
 * 职责：
 *  - 读取/保存 LLM 配置（不对外暴露原始 apiKey）
 *  - 扫描本地与远程 CDN 题库解析覆盖率
 *  - 从 CDN 同步缺失的 nav.json 与科目题库到本地 admin/data/exam/
 *  - 单题与批量调用 OpenAI 兼容模型生成解析，支持断点续传、重试退避与视觉多模态
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { getExamCdn, getExamImgBase } from './auth.mjs'
import { readPaperIndex } from './data-store.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(__dirname, '..')
export const EXAMPLE_CFG_FILE = path.join(ROOT, 'scripts/llm.example.json')
export const LOCAL_CFG_FILE = path.join(ROOT, 'scripts/llm.local.json')
export const EXAM_DIR = path.join(__dirname, 'data/exam')
export const NAV_FILE = path.join(EXAM_DIR, 'nav.json')
export const SUBJECTS_DIR = path.join(EXAM_DIR, 'subjects')
export const FAILED_FILE = path.join(EXAM_DIR, 'jx-failed.json')

export const ALL_TYPES = ['xuanze', 'anli', 'lunwen']
export const TYPE_BY_INDEX = ['xuanze', 'anli', 'lunwen']
const PLACEHOLDER_KEYS = new Set(['', 'sk-your-api-key', 'AIza-your-gemini-api-key'])
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'
const DEFAULT_MODEL = 'gemini-2.5-flash'
const MAX_RETRIES = 4

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

export function writeJsonAtomic(filePath, data, pretty = false) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)
  fs.writeFileSync(tmpFile, payload, 'utf8')
  fs.renameSync(tmpFile, filePath)
}

export function isLocalLlmUrl(baseUrl) {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(baseUrl || '').trim())
}

export function isUsableApiKey(apiKey, baseUrl = '') {
  const key = String(apiKey || '').trim()
  if (PLACEHOLDER_KEYS.has(key)) return isLocalLlmUrl(baseUrl)
  return Boolean(key)
}

export function maskApiKey(key) {
  const raw = String(key || '').trim()
  if (PLACEHOLDER_KEYS.has(raw)) return ''
  if (raw.length <= 8) return `${raw.slice(0, 2)}****`
  return `${raw.slice(0, 5)}****${raw.slice(-4)}`
}

/**
 * 加载生效的 LLM + CDN 配置。
 * 优先级：overrides > 环境变量 > scripts/llm.local.json > scripts/llm.example.json + admin/auth.mjs
 */
export function loadLlmConfig(overrides = {}) {
  const example = readJsonIfExists(EXAMPLE_CFG_FILE) || {}
  const local = readJsonIfExists(LOCAL_CFG_FILE) || {}
  const merged = { ...example, ...local }

  const rawCdn = overrides.examCdn || process.env.EXAM_CDN || getExamCdn() || ''
  const examCdn = rawCdn ? (rawCdn.endsWith('/') ? rawCdn : `${rawCdn}/`) : ''
  const rawImgBase = getExamImgBase()
  const examImgBase = examCdn && !rawImgBase.startsWith('http')
    ? `${examCdn}exam/images/`
    : (rawImgBase.endsWith('/') ? rawImgBase : `${rawImgBase}/`)

  const cleanOverrideKey = typeof overrides.apiKey === 'string' && overrides.apiKey.trim()
    ? overrides.apiKey.trim()
    : ''

  return {
    baseUrl: String(overrides.baseUrl || process.env.LLM_BASE_URL || merged.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
    apiKey: cleanOverrideKey || String(process.env.LLM_API_KEY || merged.apiKey || '').trim(),
    model: String(overrides.model || process.env.LLM_MODEL || merged.model || DEFAULT_MODEL).trim(),
    concurrency: Math.min(20, Math.max(1, Number(overrides.concurrency ?? merged.concurrency) || 5)),
    batchSize: Math.min(10, Math.max(1, Number(overrides.batchSize ?? merged.batchSize) || 5)),
    timeoutMs: Math.max(5000, Number(overrides.timeoutMs ?? merged.timeoutMs) || 60000),
    examCdn,
    examImgBase,
  }
}

export function getPublicLlmConfig() {
  const cfg = loadLlmConfig()
  const rawKey = PLACEHOLDER_KEYS.has(cfg.apiKey) ? '' : cfg.apiKey
  return {
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    concurrency: cfg.concurrency,
    batchSize: cfg.batchSize,
    timeoutMs: cfg.timeoutMs,
    hasApiKey: Boolean(rawKey) || isLocalLlmUrl(cfg.baseUrl),
    apiKeyMasked: maskApiKey(rawKey),
  }
}

/**
 * 保存配置到 scripts/llm.local.json；若 patch.apiKey 留空则保留现有 apiKey。
 */
export function saveLlmConfig(patch = {}) {
  const example = readJsonIfExists(EXAMPLE_CFG_FILE) || {}
  const existing = readJsonIfExists(LOCAL_CFG_FILE) || {}
  const prevKey = String(existing.apiKey || '').trim()
  const incomingKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : ''

  const next = {
    baseUrl: String(patch.baseUrl ?? existing.baseUrl ?? example.baseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
    apiKey: incomingKey || (PLACEHOLDER_KEYS.has(prevKey) ? '' : prevKey),
    model: String(patch.model ?? existing.model ?? example.model ?? DEFAULT_MODEL).trim(),
    concurrency: Math.min(20, Math.max(1, Number(patch.concurrency ?? existing.concurrency ?? example.concurrency) || 5)),
    batchSize: Math.min(10, Math.max(1, Number(patch.batchSize ?? existing.batchSize ?? example.batchSize) || 5)),
    timeoutMs: Math.max(5000, Number(patch.timeoutMs ?? existing.timeoutMs ?? example.timeoutMs) || 60000),
  }
  if (!next.baseUrl) throw new Error('baseUrl 不能为空')
  if (!next.model) throw new Error('model 不能为空')
  writeJsonAtomic(LOCAL_CFG_FILE, next, true)
  return getPublicLlmConfig()
}

async function fetchJsonRemote(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`)
  return res.json()
}

export async function loadNavFile(examCdn, dryRun = false) {
  if (fs.existsSync(NAV_FILE)) {
    return JSON.parse(fs.readFileSync(NAV_FILE, 'utf8'))
  }
  if (!examCdn) throw new Error('本地 nav.json 不存在，且未配置 EXAM_CDN')
  const url = `${examCdn}exam/nav.json`
  const nav = await fetchJsonRemote(url)
  if (!Array.isArray(nav)) throw new Error(`远程 nav.json 获取失败: ${url}`)
  if (!dryRun) {
    writeJsonAtomic(NAV_FILE, nav)
  }
  return nav
}

export async function loadOrSyncBank(kmId, type, examCdn, dryRun = false) {
  const filePath = path.join(SUBJECTS_DIR, String(kmId), `${type}.json`)
  if (fs.existsSync(filePath)) {
    return {
      filePath,
      bank: JSON.parse(fs.readFileSync(filePath, 'utf8')),
      synced: false,
    }
  }
  if (!examCdn) return null
  const url = `${examCdn}exam/subjects/${kmId}/${type}.json`
  const bank = await fetchJsonRemote(url)
  if (!bank) return null
  if (!dryRun) {
    writeJsonAtomic(filePath, bank)
  }
  return { filePath, bank, synced: !dryRun }
}

const HTML_ENTITIES = {
  '&nbsp;': ' ',
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
}

export function htmlToPlainText(html) {
  let text = String(html || '')
  text = text.replace(/<img\b[^>]*>/gi, '[配图]')
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
  text = text.replace(/<[^>]+>/g, '')
  text = text.replace(/&(nbsp|lt|gt|amp|quot|#39|apos);/g, (m) => HTML_ENTITIES[m] ?? m)
  text = text.replace(/[ \t]+\n/g, '\n')
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

export function extractImageUrls(html, imgBase) {
  const urls = []
  const seen = new Set()
  const base = imgBase.endsWith('/') ? imgBase : `${imgBase}/`
  const re = /src\s*=\s*["']([^"']+)["']/gi
  for (const m of String(html || '').matchAll(re)) {
    const rawSrc = m[1].trim()
    let abs = ''
    if (/^https?:\/\//i.test(rawSrc)) {
      abs = rawSrc
    } else if (rawSrc.startsWith('exam/images/')) {
      abs = base + rawSrc.slice('exam/images/'.length)
    } else if (rawSrc.startsWith('/exam/images/')) {
      abs = base + rawSrc.slice('/exam/images/'.length)
    } else {
      abs = base + rawSrc.replace(/^\/+/, '')
    }
    if (abs && !seen.has(abs)) {
      seen.add(abs)
      urls.push(abs)
    }
  }
  return urls
}

export function mimeFromPath(src) {
  const clean = String(src || '').split(/[?#]/)[0].toLowerCase()
  if (clean.endsWith('.png')) return 'image/png'
  if (clean.endsWith('.gif')) return 'image/gif'
  if (clean.endsWith('.webp')) return 'image/webp'
  return 'image/jpeg'
}

function localExamImagePath(rawSrc) {
  let rel = ''
  if (rawSrc.startsWith('exam/images/')) rel = rawSrc.slice('exam/images/'.length)
  else if (rawSrc.startsWith('/exam/images/')) rel = rawSrc.slice('/exam/images/'.length)
  else if (!/^https?:\/\//i.test(rawSrc)) rel = rawSrc.replace(/^\/+/, '')
  if (!rel) return ''
  const candidate = path.join(EXAM_DIR, 'images', rel)
  return fs.existsSync(candidate) ? candidate : ''
}

/**
 * 提取题干中的图片并转为 Base64 data URI（优先读本地，缺失则从 CDN 拉取），
 * 避免 Gemini 等境外模型接口无法直连本地/受限图床。单张失败时跳过，不阻塞题目。
 */
export async function resolveImageDataUris(html, imgBase, maxImages = 4) {
  const uris = []
  const seen = new Set()
  const base = imgBase.endsWith('/') ? imgBase : `${imgBase}/`
  const re = /src\s*=\s*["']([^"']+)["']/gi

  for (const m of String(html || '').matchAll(re)) {
    if (uris.length >= maxImages) break
    const rawSrc = m[1].trim()
    if (!rawSrc || seen.has(rawSrc)) continue
    seen.add(rawSrc)

    if (rawSrc.startsWith('data:image/')) {
      uris.push(rawSrc)
      continue
    }

    try {
      const localFile = localExamImagePath(rawSrc)
      if (localFile) {
        const buf = fs.readFileSync(localFile)
        if (buf.length >= 64 && buf.length <= 8 * 1024 * 1024) {
          uris.push(`data:${mimeFromPath(localFile)};base64,${buf.toString('base64')}`)
        }
        continue
      }

      let abs = ''
      if (/^https?:\/\//i.test(rawSrc)) abs = rawSrc
      else if (rawSrc.startsWith('exam/images/')) abs = base + rawSrc.slice('exam/images/'.length)
      else if (rawSrc.startsWith('/exam/images/')) abs = base + rawSrc.slice('/exam/images/'.length)
      else abs = base + rawSrc.replace(/^\/+/, '')

      if (!abs) continue
      const res = await fetch(abs, { signal: AbortSignal.timeout(15000) })
      if (!res.ok) continue
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length < 64 || buf.length > 8 * 1024 * 1024) continue
      const ct = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
      const mime = ct.startsWith('image/') ? ct : mimeFromPath(abs)
      uris.push(`data:${mime};base64,${buf.toString('base64')}`)
    } catch {
      // 忽略单张坏图，退化为纯文字解释
    }
  }
  return uris
}

export function cleanExplanation(raw) {
  let text = String(raw || '').replace(/\r\n/g, '\n').trim()
  text = text.replace(/^```(?:json|text|markdown)?\s*\n?/i, '').replace(/\n?```\s*$/i, '')
  text = text.replace(/\*\*(.*?)\*\*/gs, '$1')
  text = text.replace(/__(.*?)__/gs, '$1')
  text = text.replace(/`([^`]+)`/g, '$1')
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
  text = text.replace(/<[^>]+>/g, '')
  text = text.replace(/\n{3,}/g, '\n\n').trim()
  if (text.length < 10) return ''
  return text
}

export function parseBatchJson(content, expectedIndices) {
  const cleaned = String(content || '')
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim()

  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')
  if (start < 0 || end <= start) {
    throw new Error('模型未返回 JSON 数组')
  }

  const parsed = JSON.parse(cleaned.slice(start, end + 1))
  if (!Array.isArray(parsed)) {
    throw new Error('JSON 解析结果不是数组')
  }

  const resultMap = new Map()
  for (const row of parsed) {
    if (!row || typeof row !== 'object') continue
    const idx = Number(row.idx)
    if (!Number.isInteger(idx) || !expectedIndices.includes(idx)) continue
    const jx = cleanExplanation(row.jx)
    if (jx) resultMap.set(idx, jx)
  }
  return resultMap
}

async function buildXuanzeMessages(items, cfg, withVision) {
  const system = [
    '你是资深软考辅导老师，负责为软考《综合知识》选择题编写简明准确的纯文本解析。',
    '要求：',
    '1. 严格以题目给定的标准答案为准，解释为什么选该项，切勿推翻标准答案。',
    '2. 每题控制在 80~180 字：先点明核心考点，再说明正确项依据，并简要排除关键干扰项。',
    '3. 严禁使用任何 Markdown 语法（如 **、###、```）或 HTML 标签，只输出自然纯文本。',
    '4. 若题干包含 [配图] 且未提供原图，请严格基于题干文字、选项和标准答案讲解对应知识点，不要编造图中未给出的数值或拓扑细节。',
    '5. 必须严格返回 JSON 数组，格式为 [{"idx": 0, "jx": "..."}]，每个输入题目对应一条记录，不要输出额外说明文字。',
  ].join('\n')

  const textParts = items.map((it) => {
    const q = it.question
    return [
      `idx=${it.batchIdx} [${it.subjectName || '软考'} ${it.year || ''}${it.half || ''}]`,
      `题干：${htmlToPlainText(q.q)}`,
      `A. ${htmlToPlainText(q.a1)}`,
      `B. ${htmlToPlainText(q.a2)}`,
      `C. ${htmlToPlainText(q.a3)}`,
      `D. ${htmlToPlainText(q.a4)}`,
      `标准答案：${q.sl || '未知'}`,
    ].join('\n')
  }).join('\n\n---\n\n')

  if (withVision && items.length === 1) {
    const dataUris = await resolveImageDataUris(items[0].question.q, cfg.examImgBase)
    if (dataUris.length > 0) {
      return [
        { role: 'system', content: system },
        {
          role: 'user',
          content: [
            { type: 'text', text: textParts },
            ...dataUris.map((url) => ({ type: 'image_url', image_url: { url } })),
          ],
        },
      ]
    }
  }

  return [
    { role: 'system', content: system },
    { role: 'user', content: textParts },
  ]
}

async function buildSubjectiveMessages(item, cfg, withVision) {
  const isAnli = item.type === 'anli'
  const system = isAnli
    ? [
        '你是资深软考辅导老师，负责为软考《案例分析》真题编写参考答案与解题思路。',
        '要求：',
        '1. 逐问作答（例如“问题1.1：...”、“问题1.2：...”），要点清晰、紧扣软考采分点。',
        '2. 严禁使用任何 Markdown 语法（如 **、###、```）或 HTML 标签，使用纯文本分条换行输出。',
        '3. 篇幅控制在 300~800 字；若题干包含 [配图] 且未提供原图，请结合题干文字严谨说明解题思路与作答要点，不臆造图形细节。',
        '4. 直接输出解析正文，不要输出开场白或结束语。',
      ].join('\n')
    : [
        '你是资深软考高级论文辅导老师，负责为软考《论文》真题编写写作框架与高分要点解析。',
        '要求：',
        '1. 按软考阅卷标准输出纯文本指导，包含：审题与项目背景切入建议、摘要要点、正文各子论点展开框架、收尾总结建议。',
        '2. 严禁使用任何 Markdown 语法（如 **、###、```）或 HTML 标签，使用纯文本分段分条输出。',
        '3. 篇幅控制在 300~700 字，直接输出解析正文，不要输出开场白或结束语。',
      ].join('\n')

  const userText = `[${item.subjectName || '软考'} ${item.year || ''}${item.half || ''}]\n${htmlToPlainText(item.question.q)}`
  if (withVision) {
    const dataUris = await resolveImageDataUris(item.question.q, cfg.examImgBase)
    if (dataUris.length > 0) {
      return [
        { role: 'system', content: system },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            ...dataUris.map((url) => ({ type: 'image_url', image_url: { url } })),
          ],
        },
      ]
    }
  }

  return [
    { role: 'system', content: system },
    { role: 'user', content: userText },
  ]
}

export class FatalApiError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export async function callChatCompletion(cfg, messages, maxRetries = MAX_RETRIES) {
  const endpoint = `${cfg.baseUrl}/chat/completions`
  const headers = { 'Content-Type': 'application/json' }
  if (cfg.apiKey && !PLACEHOLDER_KEYS.has(cfg.apiKey)) {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }

  let lastErr
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model,
          messages,
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      })

      if (res.status === 401 || res.status === 402 || res.status === 403) {
        const errBody = await res.text().catch(() => '')
        throw new FatalApiError(`API 鉴权或额度错误 (HTTP ${res.status}): ${errBody.slice(0, 200)}`, res.status)
      }

      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after'))
        const errBody = await res.text().catch(() => '')
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(30000, 1500 * (2 ** attempt) + Math.floor(Math.random() * 600))
        lastErr = new Error(`HTTP ${res.status}: ${errBody.slice(0, 160)}`)
        if (attempt < maxRetries) {
          await sleep(waitMs)
          continue
        }
        throw lastErr
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 200)}`)
      }

      const data = await res.json()
      const content = data?.choices?.[0]?.message?.content
      if (!content || typeof content !== 'string') {
        throw new Error('模型响应缺少 choices[0].message.content')
      }
      return {
        content,
        promptTokens: Number(data?.usage?.prompt_tokens) || 0,
        completionTokens: Number(data?.usage?.completion_tokens) || 0,
      }
    } catch (err) {
      if (err instanceof FatalApiError) throw err
      lastErr = err
      if (attempt < maxRetries) {
        await sleep(Math.min(20000, 1200 * (2 ** attempt) + Math.floor(Math.random() * 500)))
      }
    }
  }

  throw lastErr
}

export async function testLlmConnection(overrides = {}) {
  const cfg = loadLlmConfig(overrides)
  if (!isUsableApiKey(cfg.apiKey, cfg.baseUrl)) {
    throw new Error('请先填写有效的 API Key')
  }
  const t0 = Date.now()
  const res = await callChatCompletion(
    { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 20000) },
    [
      { role: 'system', content: '你是一个连通性测试助手。' },
      { role: 'user', content: '请仅回复 OK' },
    ],
    1,
  )
  return {
    reply: res.content.trim().slice(0, 80),
    latencyMs: Date.now() - t0,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
  }
}

function isMultimodalModel(model) {
  return /gemini|vl|gpt-4o|gpt-4\.1|claude|vision/i.test(String(model || ''))
}

export async function generateSingleExplanation(
  { subjectName = '', year = '', half = '', type = 'xuanze', question, vision = 'auto' },
  overrides = {},
) {
  const cfg = loadLlmConfig(overrides)
  if (!isUsableApiKey(cfg.apiKey, cfg.baseUrl)) {
    throw new Error('未配置有效 API Key，请先在「AI 批量解析」中保存模型配置')
  }
  if (!question || !String(question.q || '').trim()) {
    throw new Error('题干不能为空')
  }

  const useVision = vision === 'auto'
    ? hasImageTag(question) && isMultimodalModel(cfg.model)
    : Boolean(vision)

  if (type === 'xuanze') {
    const item = { batchIdx: 0, subjectName, year, half, type, question }
    const messages = await buildXuanzeMessages([item], cfg, useVision)
    const res = await callChatCompletion(cfg, messages)
    let jx = ''
    try {
      const map = parseBatchJson(res.content, [0])
      jx = map.get(0) || ''
    } catch {
      jx = cleanExplanation(res.content)
    }
    if (!jx) throw new Error('模型未返回有效解析')
    return { jx, promptTokens: res.promptTokens, completionTokens: res.completionTokens }
  }

  const item = { subjectName, year, half, type, question }
  const messages = await buildSubjectiveMessages(item, cfg, useVision)
  const res = await callChatCompletion(cfg, messages)
  const jx = cleanExplanation(res.content)
  if (!jx) throw new Error('模型生成的解析过短或为空')
  return { jx, promptTokens: res.promptTokens, completionTokens: res.completionTokens }
}

export function hasImageTag(q) {
  return /<img\b/i.test(String(q?.q || ''))
}

/**
 * 扫描解析覆盖率统计。
 * fetchMissing=false 时仅读本地已同步的题库（未同步科目利用 paper-index.json 估算题量，秒级返回）。
 */
export async function scanExplanationStats({ kmIds = null, types = null, fetchMissing = false } = {}) {
  const cfg = loadLlmConfig()
  const nav = await loadNavFile(cfg.examCdn, true)
  const targetTypes = types && types.length ? types : ALL_TYPES
  const targetSubjects = kmIds && kmIds.length
    ? nav.filter((s) => kmIds.map(String).includes(String(s.km_id)))
    : nav

  let paperIndex = readPaperIndex()
  if (!Object.keys(paperIndex).length && cfg.examCdn) {
    paperIndex = (await fetchJsonRemote(`${cfg.examCdn}exam/paper-index.json`).catch(() => null)) || {}
  }

  const rows = []
  let totalAll = 0
  let filledAll = 0
  let pendingAll = 0
  let withImgAll = 0
  let syncedBanks = 0
  let totalBanks = 0

  for (const subject of targetSubjects) {
    const kmId = subject.km_id
    for (let i = 0; i < (subject.list || []).length; i += 1) {
      const type = TYPE_BY_INDEX[i]
      const papersMeta = subject.list[i] || []
      if (!type || !targetTypes.includes(type) || !papersMeta.length) continue
      totalBanks += 1

      const localFile = path.join(SUBJECTS_DIR, String(kmId), `${type}.json`)
      let bank = null
      let synced = false
      if (fs.existsSync(localFile)) {
        bank = JSON.parse(fs.readFileSync(localFile, 'utf8'))
        synced = true
      } else if (fetchMissing && cfg.examCdn) {
        bank = await fetchJsonRemote(`${cfg.examCdn}exam/subjects/${kmId}/${type}.json`).catch(() => null)
      }

      if (bank) {
        if (synced) syncedBanks += 1
        let total = 0
        let filled = 0
        let withImg = 0
        for (const paper of bank.papers || []) {
          for (const q of paper.list || []) {
            total += 1
            if (String(q.jx || '').trim()) filled += 1
            if (hasImageTag(q)) withImg += 1
          }
        }
        const pending = total - filled
        totalAll += total
        filledAll += filled
        pendingAll += pending
        withImgAll += withImg
        rows.push({
          km_id: kmId,
          subject: subject.name,
          grade: subject.grade,
          type,
          synced,
          total,
          filled,
          pending,
          withImg,
        })
      } else {
        const estimated = papersMeta.reduce(
          (sum, p) => sum + (Number(paperIndex[String(p.st_id)]?.count) || 0),
          0,
        )
        totalAll += estimated
        pendingAll += estimated
        rows.push({
          km_id: kmId,
          subject: subject.name,
          grade: subject.grade,
          type,
          synced: false,
          total: estimated,
          filled: 0,
          pending: estimated,
          withImg: null,
        })
      }
    }
  }

  return {
    rows,
    totals: {
      total: totalAll,
      filled: filledAll,
      pending: pendingAll,
      withImg: withImgAll,
      syncedBanks,
      totalBanks,
    },
  }
}

export async function syncMissingBanksFromCdn({ kmIds = null, types = null, concurrency = 6, onLog } = {}) {
  const cfg = loadLlmConfig()
  if (!cfg.examCdn) throw new Error('未配置 EXAM_CDN，无法从远程同步')
  const nav = await loadNavFile(cfg.examCdn, false)
  const targetTypes = types && types.length ? types : ALL_TYPES
  const targetSubjects = kmIds && kmIds.length
    ? nav.filter((s) => kmIds.map(String).includes(String(s.km_id)))
    : nav

  const items = []
  for (const subject of targetSubjects) {
    for (let i = 0; i < (subject.list || []).length; i += 1) {
      const type = TYPE_BY_INDEX[i]
      if (!type || !targetTypes.includes(type) || !(subject.list[i] && subject.list[i].length)) continue
      items.push({ kmId: subject.km_id, subjectName: subject.name, type })
    }
  }

  let cursor = 0
  let synced = 0
  let skipped = 0
  let failed = 0

  async function worker() {
    while (cursor < items.length) {
      const it = items[cursor++]
      const localFile = path.join(SUBJECTS_DIR, String(it.kmId), `${it.type}.json`)
      if (fs.existsSync(localFile)) {
        skipped += 1
        continue
      }
      try {
        const res = await loadOrSyncBank(it.kmId, it.type, cfg.examCdn, false)
        if (res && res.synced) {
          synced += 1
          onLog?.(`已同步 ${it.subjectName} (${it.type})`)
        } else {
          failed += 1
        }
      } catch (err) {
        failed += 1
        onLog?.(`同步失败 ${it.subjectName} (${it.type}): ${err.message || err}`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker()))
  return { synced, skipped, failed, totalBanks: items.length }
}

function shouldIncludeQuestion(q, { imageMode, force }) {
  const hasJx = Boolean(String(q.jx || '').trim())
  if (hasJx && !force) return false
  const hasImg = hasImageTag(q)
  if (imageMode === 'skip' && hasImg) return false
  if (imageMode === 'only' && !hasImg) return false
  return true
}

function buildJobsForTasks(tasks, { batchSize, vision }) {
  const jobs = []
  let idx = 0
  while (idx < tasks.length) {
    const first = tasks[idx]
    if (first.type !== 'xuanze' || (vision && first.hasImg)) {
      jobs.push({ type: first.type, items: [first] })
      idx += 1
      continue
    }
    const batch = []
    while (
      idx < tasks.length &&
      batch.length < batchSize &&
      tasks[idx].type === 'xuanze' &&
      !(vision && tasks[idx].hasImg)
    ) {
      batch.push(tasks[idx])
      idx += 1
    }
    jobs.push({ type: 'xuanze', items: batch })
  }
  return jobs
}

export async function runExplanationJob(options = {}, callbacks = {}) {
  const {
    kmIds = null,
    types = null,
    imageMode = 'all',
    vision = false,
    force = false,
    limit = 0,
    concurrency: optConcurrency,
    batchSize: optBatchSize,
    saveEvery = 20,
    overrides = {},
  } = options
  const { shouldStop = () => false, onProgress, onLog } = callbacks

  const cfg = loadLlmConfig(overrides)
  if (optConcurrency) cfg.concurrency = Math.min(20, Math.max(1, Number(optConcurrency)))
  if (optBatchSize) cfg.batchSize = Math.min(10, Math.max(1, Number(optBatchSize)))

  if (!isUsableApiKey(cfg.apiKey, cfg.baseUrl)) {
    throw new Error('未配置有效 API Key。请设置 LLM_API_KEY、传 --api-key，或在后台模型配置中填写并保存')
  }

  const nav = await loadNavFile(cfg.examCdn, false)
  const targetTypes = types && types.length ? types : ALL_TYPES
  const targetSubjects = kmIds && kmIds.length
    ? nav.filter((s) => kmIds.map(String).includes(String(s.km_id)))
    : nav

  if (!targetSubjects.length) {
    throw new Error('未匹配到任何科目')
  }

  const bankStates = new Map()
  const tasks = []
  let syncedCount = 0

  for (const subject of targetSubjects) {
    const kmId = subject.km_id
    for (let i = 0; i < (subject.list || []).length; i += 1) {
      const type = TYPE_BY_INDEX[i]
      if (!type || !targetTypes.includes(type) || !(subject.list[i] && subject.list[i].length)) continue
      if (shouldStop()) break

      const loaded = await loadOrSyncBank(kmId, type, cfg.examCdn, false)
      if (!loaded) continue
      if (loaded.synced) syncedCount += 1

      const stateKey = `${kmId}_${type}`
      bankStates.set(stateKey, {
        filePath: loaded.filePath,
        bank: loaded.bank,
        dirty: false,
      })

      for (const paper of loaded.bank.papers || []) {
        const list = paper.list || []
        for (let qIdx = 0; qIdx < list.length; qIdx += 1) {
          const q = list[qIdx]
          if (shouldIncludeQuestion(q, { imageMode, force })) {
            if (!limit || tasks.length < limit) {
              tasks.push({
                stateKey,
                kmId,
                subjectName: subject.name,
                type,
                stId: paper.st_id,
                year: paper.year || '',
                half: paper.half || '',
                qIdx,
                hasImg: hasImageTag(q),
                question: q,
              })
            }
          }
        }
      }
    }
  }

  if (syncedCount > 0) {
    onLog?.(`已从 CDN 同步 ${syncedCount} 个缺失题库文件到本地`)
  }

  if (!tasks.length) {
    onLog?.('没有符合条件的待生成题目（均已存在解析或被过滤）。')
    return {
      status: 'done',
      total: 0,
      done: 0,
      ok: 0,
      fail: 0,
      promptTokens: 0,
      completionTokens: 0,
      failedItems: [],
      elapsedSec: 0,
    }
  }

  onLog?.(`开始生成解析：待处理 ${tasks.length} 题 | 模型=${cfg.model} | 并发=${cfg.concurrency} | 批大小=${cfg.batchSize}${vision ? ' | 视觉模式' : ''}`)

  let fatalErr = null
  let unsavedCount = 0
  let flushQueue = Promise.resolve()

  function flushDirtyBanks(reason = 'checkpoint') {
    flushQueue = flushQueue.then(() => {
      let savedFiles = 0
      for (const state of bankStates.values()) {
        if (!state.dirty) continue
        writeJsonAtomic(state.filePath, state.bank)
        state.dirty = false
        savedFiles += 1
      }
      unsavedCount = 0
      if (savedFiles > 0) {
        onLog?.(`[${reason}] 已保存 ${savedFiles} 个题库文件`)
      }
    })
    return flushQueue
  }

  const jobs = buildJobsForTasks(tasks, { batchSize: cfg.batchSize, vision })
  const failedItems = []
  const startedAt = Date.now()
  let jobCursor = 0
  let done = 0
  let ok = 0
  let promptTokens = 0
  let completionTokens = 0

  function emitProgress() {
    const elapsedSec = Math.max(1, (Date.now() - startedAt) / 1000)
    const rate = done / elapsedSec
    const etaSec = done > 0 ? Math.round((tasks.length - done) / Math.max(0.01, rate)) : 0
    onProgress?.({
      total: tasks.length,
      done,
      ok,
      fail: failedItems.length,
      promptTokens,
      completionTokens,
      etaSec,
      failedSamples: failedItems.slice(-20),
    })
  }

  emitProgress()

  function markQuestionDone(item, jx) {
    item.question.jx = jx
    const state = bankStates.get(item.stateKey)
    if (state) state.dirty = true
    ok += 1
    unsavedCount += 1
  }

  function recordFailure(item, reason) {
    const entry = {
      km_id: item.kmId,
      subject: item.subjectName,
      type: item.type,
      st_id: item.stId,
      qIdx: item.qIdx,
      error: String(reason),
    }
    failedItems.push(entry)
    onLog?.(`失败 [${item.subjectName} ${item.type} st=${item.stId} #${item.qIdx + 1}]: ${entry.error}`)
  }

  async function processSingleXuanze(item) {
    const tagged = [{ ...item, batchIdx: 0 }]
    const messages = await buildXuanzeMessages(tagged, cfg, vision)
    const res = await callChatCompletion(cfg, messages)
    promptTokens += res.promptTokens
    completionTokens += res.completionTokens
    let map
    try {
      map = parseBatchJson(res.content, [0])
    } catch {
      const fallback = cleanExplanation(res.content)
      if (fallback) {
        markQuestionDone(item, fallback)
        return
      }
      throw new Error('单题响应格式异常')
    }
    const jx = map.get(0)
    if (!jx) throw new Error('单题未返回有效解析')
    markQuestionDone(item, jx)
  }

  async function runJob(job) {
    if (job.type === 'xuanze' && job.items.length > 1) {
      const tagged = job.items.map((it, idx) => ({ ...it, batchIdx: idx }))
      const expected = tagged.map((it) => it.batchIdx)
      const messages = await buildXuanzeMessages(tagged, cfg, false)
      try {
        const res = await callChatCompletion(cfg, messages)
        promptTokens += res.promptTokens
        completionTokens += res.completionTokens
        const parsed = parseBatchJson(res.content, expected)
        const missing = []
        for (const it of tagged) {
          const jx = parsed.get(it.batchIdx)
          if (jx) markQuestionDone(it, jx)
          else missing.push(it)
        }
        for (const it of missing) {
          if (shouldStop() || fatalErr) break
          try {
            await processSingleXuanze(it)
          } catch (err) {
            if (err instanceof FatalApiError) throw err
            recordFailure(it, err.message || err)
          }
        }
      } catch (err) {
        if (err instanceof FatalApiError) throw err
        for (const it of job.items) {
          if (shouldStop() || fatalErr) break
          try {
            await processSingleXuanze(it)
          } catch (singleErr) {
            if (singleErr instanceof FatalApiError) throw singleErr
            recordFailure(it, singleErr.message || singleErr)
          }
        }
      }
    } else if (job.type === 'xuanze') {
      try {
        await processSingleXuanze(job.items[0])
      } catch (err) {
        if (err instanceof FatalApiError) throw err
        recordFailure(job.items[0], err.message || err)
      }
    } else {
      const item = job.items[0]
      try {
        const messages = await buildSubjectiveMessages(item, cfg, vision)
        const res = await callChatCompletion(cfg, messages)
        promptTokens += res.promptTokens
        completionTokens += res.completionTokens
        const jx = cleanExplanation(res.content)
        if (!jx) throw new Error('生成解析过短或为空')
        markQuestionDone(item, jx)
      } catch (err) {
        if (err instanceof FatalApiError) throw err
        recordFailure(item, err.message || err)
      }
    }

    done += job.items.length
    if (unsavedCount >= saveEvery) {
      await flushDirtyBanks('自动保存')
    }
    emitProgress()
  }

  async function worker() {
    while (!shouldStop() && !fatalErr) {
      const idx = jobCursor
      if (idx >= jobs.length) break
      jobCursor += 1
      try {
        await runJob(jobs[idx])
      } catch (err) {
        if (err instanceof FatalApiError) {
          fatalErr = err
          onLog?.(`接口致命错误，中止任务: ${err.message}`)
          break
        }
        for (const it of jobs[idx].items) {
          recordFailure(it, err.message || err)
        }
      }
    }
  }

  await Promise.all(Array.from({ length: cfg.concurrency }, () => worker()))
  await flushDirtyBanks(shouldStop() ? '中断保存' : '最终保存')

  if (failedItems.length) {
    writeJsonAtomic(FAILED_FILE, failedItems, true)
  } else if (fs.existsSync(FAILED_FILE) && !limit) {
    fs.unlinkSync(FAILED_FILE)
  }

  const elapsedSec = Math.round((Date.now() - startedAt) / 1000)
  const finalStatus = fatalErr ? 'error' : shouldStop() ? 'stopped' : 'done'

  if (fatalErr) {
    const wrapped = new Error(fatalErr.message)
    wrapped.summary = {
      status: finalStatus,
      total: tasks.length,
      done,
      ok,
      fail: failedItems.length,
      promptTokens,
      completionTokens,
      failedItems,
      elapsedSec,
    }
    throw wrapped
  }

  onLog?.(`任务${finalStatus === 'stopped' ? '已停止' : '完成'}：成功 ${ok} 题，失败 ${failedItems.length} 题，耗时 ${elapsedSec}s`)

  return {
    status: finalStatus,
    total: tasks.length,
    done,
    ok,
    fail: failedItems.length,
    promptTokens,
    completionTokens,
    failedItems,
    elapsedSec,
  }
}
