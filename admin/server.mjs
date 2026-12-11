/**
 * 题库管理后台 API 服务
 * 用法: npm run admin  →  http://localhost:3751
 *
 * 配置: 复制 admin/config.example.json 为 admin/config.local.json 并修改密码、examCdn
 * 环境变量: ADMIN_USER, ADMIN_PASS, ADMIN_PORT, EXAM_CDN, EXAM_IMG_CDN
 */
import express from 'express'
import multer from 'multer'
import path from 'path'
import { fileURLToPath } from 'url'
import {
  authMiddleware,
  createSession,
  destroySession,
  verifyLogin,
  verifyToken,
  getExamCdn,
  getExamImgBase,
} from './auth.mjs'
import {
  TYPE_LABELS,
  IMG_DIR,
  emptyQuestion,
  findPaper,
  loadNav,
  writeNav,
  readBank,
  rebuildPaperIndexFromNav,
  upsertPaperIndexEntry,
  removePaperIndexEntry,
  writeBank,
  saveUploadedImage,
  listMockPapers,
  readMockPaper,
  writeMockPaper,
  deleteMockPaper,
  createEmptyMock,
  resolveMockQuestions,
} from './data-store.mjs'
import {
  generateSingleExplanation,
  getPublicLlmConfig,
  isUsableApiKey,
  loadLlmConfig,
  runExplanationJob,
  saveLlmConfig,
  scanExplanationStats,
  syncMissingBanksFromCdn,
  testLlmConnection,
} from './jx-engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
const PORT = process.env.ADMIN_PORT || 3751
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } })

app.use(express.json({ limit: '10mb' }))

/** 图片预览（本地调试） */
app.use('/media/exam', express.static(path.join(IMG_DIR)))

function sendErr(res, err, status = 400) {
  res.status(status).json({ ok: false, msg: String(err.message || err) })
}

async function getBankOrFail(kmId, type, res) {
  const bank = await readBank(kmId, type)
  if (!bank) {
    res.status(404).json({ ok: false, msg: '题库文件不存在' })
    return null
  }
  return bank
}

/** ---------- 公开接口 ---------- */

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {}
  if (!verifyLogin(username, password)) {
    return res.status(401).json({ ok: false, msg: '用户名或密码错误' })
  }
  const session = createSession(username)
  res.json({ ok: true, token: session.token, exp: session.exp, username })
})

app.get('/api/me', (req, res) => {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  const session = verifyToken(token)
  if (!session) return res.status(401).json({ ok: false, msg: '未登录' })
  res.json({ ok: true, username: session.username })
})

/** 静态页面（登录页无需鉴权） */
app.use(express.static(path.join(__dirname, 'public')))

/** ---------- 以下接口需登录 ---------- */
app.use('/api', authMiddleware)

app.post('/api/logout', (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '')
  destroySession(token)
  res.json({ ok: true })
})

/** 图片上传 */
app.post('/api/upload-image', upload.single('file'), (req, res) => {
  try {
    if (!req.file) return sendErr(res, new Error('请选择图片文件'))
    const saved = saveUploadedImage(req.file.buffer, req.file.originalname)
    res.json({
      ok: true,
      path: saved.path,
      preview: `/media/exam/${saved.rel}`,
      html: `<img class="fImg" src="${saved.path}" alt="" />`,
    })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.get('/api/settings', (_req, res) => {
  res.json({
    ok: true,
    examCdn: getExamCdn(),
    examImgBase: getExamImgBase(),
  })
})

/** 科目导航 */
app.get('/api/subjects', async (_req, res) => {
  try {
    const nav = await loadNav()
    res.json({
      ok: true,
      list: nav.map((s) => ({
        km_id: s.km_id,
        name: s.name,
        grade: s.grade,
        simple: s.simple,
        types: (s.list || []).map((papers, i) => {
          const type = ['xuanze', 'anli', 'lunwen'][i]
          return type ? { type, label: TYPE_LABELS[type], papers: papers || [] } : null
        }).filter(Boolean),
      })),
    })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

/** 原始导航数据（含每套试卷 st_id/year/half），供 nav.json 编辑器使用 */
app.get('/api/nav', async (_req, res) => {
  try {
    res.json({ ok: true, nav: await loadNav() })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

/** 保存编辑后的 nav.json */
app.put('/api/nav', (req, res) => {
  try {
    const nav = req.body
    if (!Array.isArray(nav)) throw new Error('请求体必须是科目数组')
    for (const s of nav) {
      if (s == null || typeof s !== 'object') throw new Error('科目项格式不正确')
      if (s.km_id === '' || s.km_id == null) throw new Error('存在缺少 km_id 的科目')
      if (!Array.isArray(s.list)) throw new Error(`科目 ${s.name || s.km_id} 的 list 必须是数组`)
    }
    writeNav(nav)
    res.json({ ok: true, count: nav.length, msg: `已保存 nav.json：${nav.length} 个科目` })
  } catch (err) {
    sendErr(res, err, 400)
  }
})

app.get('/api/bank/:kmId/:type', async (req, res) => {
  try {
    const bank = await getBankOrFail(req.params.kmId, req.params.type, res)
    if (!bank) return
    res.json({ ok: true, bank })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.get('/api/paper/:kmId/:type/:stId', async (req, res) => {
  try {
    const bank = await getBankOrFail(req.params.kmId, req.params.type, res)
    if (!bank) return
    const paper = findPaper(bank, req.params.stId)
    if (!paper) return res.status(404).json({ ok: false, msg: '试卷不存在' })
    res.json({ ok: true, paper })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

const PAPER_TYPES = ['xuanze', 'anli', 'lunwen']

/** 全局最大 st_id（跨所有科目/题型），用于本地自增生成新试卷 id */
function maxStId(nav) {
  let max = 0
  for (const s of nav) {
    for (const arr of s.list || []) {
      for (const p of arr || []) {
        const n = Number(p.st_id)
        if (Number.isFinite(n) && n > max) max = n
      }
    }
  }
  return max
}

/**
 * 新建一套试卷：本地自增 st_id，同时写入 nav.json 与题库文件，全程不依赖外部数据源。
 */
app.post('/api/paper/:kmId/:type', async (req, res) => {
  try {
    const { kmId, type } = req.params
    const typeIndex = PAPER_TYPES.indexOf(type)
    if (typeIndex < 0) return sendErr(res, new Error('题型不正确'))
    const year = String((req.body && req.body.year) || '').trim()
    const half = String((req.body && req.body.half) || '').trim()

    // 1. 写入 nav：找到科目，确保题型槽位存在，追加条目
    const nav = await loadNav()
    const subject = nav.find((s) => String(s.km_id) === String(kmId))
    if (!subject) return res.status(404).json({ ok: false, msg: '科目不存在，请先在导航里新增' })
    if (!Array.isArray(subject.list)) subject.list = []
    while (subject.list.length <= typeIndex) subject.list.push([])
    const stId = maxStId(nav) + 1
    subject.list[typeIndex].push({ st_id: stId, year, half })
    writeNav(nav)

    // 2. 写入题库：文件不存在则建空库
    const bank = (await readBank(kmId, type)) || { papers: [] }
    if (!Array.isArray(bank.papers)) bank.papers = []
    const paper = { st_id: stId, year, half, list: [] }
    bank.papers.push(paper)
    writeBank(kmId, type, bank)

    // 3. 更新题量索引
    upsertPaperIndexEntry(kmId, type, stId, 0)
    res.json({ ok: true, paper })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.put('/api/paper/:kmId/:type/:stId', async (req, res) => {
  try {
    const { kmId, type, stId } = req.params
    // 题库文件可能尚未建立（全新科目/题型）→ 退化为空库后续写入
    const bank = (await readBank(kmId, type)) || { papers: [] }
    if (!Array.isArray(bank.papers)) bank.papers = []
    const { year, half, list } = req.body || {}
    if (!Array.isArray(list)) return sendErr(res, new Error('list 必须是数组'))

    let paper = findPaper(bank, stId)
    if (paper) {
      if (year !== undefined) paper.year = year
      if (half !== undefined) paper.half = half
      paper.list = list
    } else {
      paper = { st_id: Number(stId) || stId, year, half, list }
      bank.papers.push(paper)
      bank.papers.sort((a, b) => Number(b.year) - Number(a.year))
    }

    writeBank(kmId, type, bank)
    upsertPaperIndexEntry(kmId, type, paper.st_id, list.length)
    res.json({ ok: true, paper, count: list.length })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.delete('/api/paper/:kmId/:type/:stId', async (req, res) => {
  try {
    const { kmId, type, stId } = req.params
    const bank = await getBankOrFail(kmId, type, res)
    if (!bank) return
    const before = bank.papers.length
    bank.papers = bank.papers.filter((p) => String(p.st_id) !== String(stId))
    if (bank.papers.length === before) {
      return res.status(404).json({ ok: false, msg: '试卷不存在' })
    }
    writeBank(kmId, type, bank)
    removePaperIndexEntry(stId)
    res.json({ ok: true })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.post('/api/paper/:kmId/:type/:stId/question', async (req, res) => {
  try {
    const { kmId, type, stId } = req.params
    const bank = await getBankOrFail(kmId, type, res)
    if (!bank) return
    const paper = findPaper(bank, stId)
    if (!paper) return res.status(404).json({ ok: false, msg: '试卷不存在' })
    const q = req.body && req.body.q !== undefined ? req.body : emptyQuestion(type)
    paper.list.push(q)
    writeBank(kmId, type, bank)
    upsertPaperIndexEntry(kmId, type, paper.st_id, paper.list.length)
    res.json({ ok: true, index: paper.list.length - 1, count: paper.list.length })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.put('/api/paper/:kmId/:type/:stId/question/:index', async (req, res) => {
  try {
    const { kmId, type, stId, index } = req.params
    const bank = await getBankOrFail(kmId, type, res)
    if (!bank) return
    const paper = findPaper(bank, stId)
    if (!paper) return res.status(404).json({ ok: false, msg: '试卷不存在' })
    const i = Number(index)
    if (i < 0 || i >= paper.list.length) return sendErr(res, new Error('题目序号无效'))
    paper.list[i] = { ...paper.list[i], ...req.body }
    writeBank(kmId, type, bank)
    upsertPaperIndexEntry(kmId, type, stId, paper.list.length)
    res.json({ ok: true, question: paper.list[i] })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.delete('/api/paper/:kmId/:type/:stId/question/:index', async (req, res) => {
  try {
    const { kmId, type, stId, index } = req.params
    const bank = await getBankOrFail(kmId, type, res)
    if (!bank) return
    const paper = findPaper(bank, stId)
    if (!paper) return res.status(404).json({ ok: false, msg: '试卷不存在' })
    const i = Number(index)
    if (i < 0 || i >= paper.list.length) return sendErr(res, new Error('题目序号无效'))
    paper.list.splice(i, 1)
    writeBank(kmId, type, bank)
    upsertPaperIndexEntry(kmId, type, stId, paper.list.length)
    res.json({ ok: true, count: paper.list.length })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

/** ---------- 模拟试卷 API ---------- */

app.get('/api/mock/:kmId/:type', (req, res) => {
  try {
    const list = listMockPapers(req.params.kmId, req.params.type)
    res.json({ ok: true, list })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.get('/api/mock/:kmId/:mockId/detail', async (req, res) => {
  try {
    const paper = readMockPaper(req.params.kmId, req.params.mockId)
    if (!paper) return res.status(404).json({ ok: false, msg: '模拟卷不存在' })
    const resolved = await resolveMockQuestions(paper)
    res.json({ ok: true, paper, resolved })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.post('/api/mock/:kmId/:type', (req, res) => {
  try {
    const { title } = req.body || {}
    const paper = createEmptyMock(req.params.kmId, req.params.type, title)
    writeMockPaper(paper)
    res.json({ ok: true, paper })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.put('/api/mock/:kmId/:mockId', (req, res) => {
  try {
    const existing = readMockPaper(req.params.kmId, req.params.mockId)
    if (!existing) return res.status(404).json({ ok: false, msg: '模拟卷不存在' })
    const paper = { ...existing, ...req.body, id: existing.id, km_id: existing.km_id }
    writeMockPaper(paper)
    res.json({ ok: true, paper })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.delete('/api/mock/:kmId/:mockId', (req, res) => {
  try {
    deleteMockPaper(req.params.kmId, req.params.mockId)
    res.json({ ok: true })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.post('/api/rebuild', async (_req, res) => {
  try {
    const { papers, skipped } = await rebuildPaperIndexFromNav()
    const msg = skipped > 0
      ? `已生成 paper-index.json：${papers} 套（${skipped} 个题库未取到，已跳过）`
      : `已生成 paper-index.json：${papers} 套`
    res.json({ ok: true, papers, skipped, msg })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

/** ---------- AI 解析生成 API ---------- */

const MAX_AI_LOGS = 200
let aiJob = {
  status: 'idle',
  startedAt: 0,
  finishedAt: 0,
  total: 0,
  done: 0,
  ok: 0,
  fail: 0,
  promptTokens: 0,
  completionTokens: 0,
  etaSec: 0,
  error: '',
  logs: [],
  failedSamples: [],
  options: null,
}
let aiJobStopFlag = false

function appendAiLog(msg) {
  const now = new Date()
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  aiJob.logs.push(`[${hh}:${mm}:${ss}] ${msg}`)
  if (aiJob.logs.length > MAX_AI_LOGS) {
    aiJob.logs.splice(0, aiJob.logs.length - MAX_AI_LOGS)
  }
}

app.get('/api/ai/config', (_req, res) => {
  try {
    res.json({ ok: true, config: getPublicLlmConfig() })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.put('/api/ai/config', (req, res) => {
  try {
    const config = saveLlmConfig(req.body || {})
    res.json({ ok: true, config, msg: '模型配置已保存' })
  } catch (err) {
    sendErr(res, err, 400)
  }
})

app.post('/api/ai/test', async (req, res) => {
  try {
    const result = await testLlmConnection(req.body || {})
    res.json({ ok: true, ...result })
  } catch (err) {
    sendErr(res, err, 400)
  }
})

app.get('/api/ai/stats', async (req, res) => {
  try {
    const stats = await scanExplanationStats({ fetchMissing: req.query.remote === '1' })
    res.json({ ok: true, ...stats })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.post('/api/ai/sync', async (_req, res) => {
  try {
    const result = await syncMissingBanksFromCdn({})
    const msg = `同步完成：新增 ${result.synced} 个，已存在 ${result.skipped} 个${result.failed ? `，失败 ${result.failed} 个` : ''}`
    res.json({ ok: true, ...result, msg })
  } catch (err) {
    sendErr(res, err, 500)
  }
})

app.post('/api/ai/explain-one', async (req, res) => {
  try {
    const { subjectName, year, half, type, question, vision } = req.body || {}
    const result = await generateSingleExplanation({ subjectName, year, half, type, question, vision })
    res.json({ ok: true, ...result })
  } catch (err) {
    sendErr(res, err, 400)
  }
})

app.get('/api/ai/job', (_req, res) => {
  res.json({ ok: true, job: aiJob })
})

app.post('/api/ai/job/start', (req, res) => {
  if (aiJob.status === 'running' || aiJob.status === 'stopping') {
    return res.status(409).json({ ok: false, msg: '已有批量解析任务正在运行' })
  }

  const body = req.body || {}
  const overrides = body.overrides || {}
  const cfg = loadLlmConfig(overrides)
  if (!isUsableApiKey(cfg.apiKey, cfg.baseUrl)) {
    return sendErr(res, new Error('未配置有效 API Key，请先填写并保存模型配置'), 400)
  }

  const jobOpts = {
    kmIds: Array.isArray(body.kmIds) && body.kmIds.length ? body.kmIds : null,
    types: Array.isArray(body.types) && body.types.length ? body.types : null,
    imageMode: ['all', 'skip', 'only'].includes(body.imageMode) ? body.imageMode : 'all',
    vision: Boolean(body.vision),
    force: Boolean(body.force),
    limit: Math.max(0, Number(body.limit) || 0),
    concurrency: body.concurrency ? Number(body.concurrency) : cfg.concurrency,
    batchSize: body.batchSize ? Number(body.batchSize) : cfg.batchSize,
    saveEvery: Math.max(1, Number(body.saveEvery) || 20),
    overrides,
  }

  aiJobStopFlag = false
  aiJob = {
    status: 'running',
    startedAt: Date.now(),
    finishedAt: 0,
    total: 0,
    done: 0,
    ok: 0,
    fail: 0,
    promptTokens: 0,
    completionTokens: 0,
    etaSec: 0,
    error: '',
    logs: [],
    failedSamples: [],
    options: {
      kmIds: jobOpts.kmIds,
      types: jobOpts.types,
      imageMode: jobOpts.imageMode,
      vision: jobOpts.vision,
      force: jobOpts.force,
      limit: jobOpts.limit,
    },
  }
  appendAiLog('任务已启动，正在扫描/加载题库...')

  runExplanationJob(jobOpts, {
    shouldStop: () => aiJobStopFlag,
    onLog: (line) => appendAiLog(line),
    onProgress: (snap) => {
      aiJob.total = snap.total
      aiJob.done = snap.done
      aiJob.ok = snap.ok
      aiJob.fail = snap.fail
      aiJob.promptTokens = snap.promptTokens
      aiJob.completionTokens = snap.completionTokens
      aiJob.etaSec = snap.etaSec
      aiJob.failedSamples = snap.failedSamples || []
    },
  })
    .then((summary) => {
      aiJob.status = summary.status
      aiJob.total = summary.total
      aiJob.done = summary.done
      aiJob.ok = summary.ok
      aiJob.fail = summary.fail
      aiJob.promptTokens = summary.promptTokens
      aiJob.completionTokens = summary.completionTokens
      aiJob.etaSec = 0
      aiJob.failedSamples = (summary.failedItems || []).slice(-20)
      aiJob.finishedAt = Date.now()
    })
    .catch((err) => {
      const s = err?.summary
      if (s) {
        aiJob.total = s.total
        aiJob.done = s.done
        aiJob.ok = s.ok
        aiJob.fail = s.fail
        aiJob.promptTokens = s.promptTokens
        aiJob.completionTokens = s.completionTokens
        aiJob.failedSamples = (s.failedItems || []).slice(-20)
      }
      aiJob.status = 'error'
      aiJob.error = String(err?.message || err)
      aiJob.etaSec = 0
      aiJob.finishedAt = Date.now()
      appendAiLog(`任务异常中止: ${aiJob.error}`)
    })

  res.json({ ok: true, job: aiJob })
})

app.post('/api/ai/job/stop', (_req, res) => {
  if (aiJob.status !== 'running' && aiJob.status !== 'stopping') {
    return res.json({ ok: true, msg: '当前没有运行中的任务' })
  }
  aiJobStopFlag = true
  aiJob.status = 'stopping'
  appendAiLog('收到停止请求，正在等待进行中的请求完成后保存进度...')
  res.json({ ok: true, msg: '已发送停止指令，正在保存当前进度...' })
})

app.listen(PORT, () => {
  console.log(`题库管理后台: http://localhost:${PORT}`)
  console.log('默认账号见 admin/config.example.json 或 config.local.json')
})
