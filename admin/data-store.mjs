/**
 * 题库文件读写（admin 与脚本共用）
 *
 * 数据落盘位置：admin/data/exam/，与 CDN 上的 exam/ 结构一致。
 * 小程序运行时直接读 CDN，不再依赖 miniprogram/data/exam/。
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { getExamCdn } from './auth.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(__dirname, '..')
export const ADMIN_DATA_DIR = path.resolve(__dirname, 'data')
export const EXAM_DIR = path.join(ADMIN_DATA_DIR, 'exam')
export const NAV_FILE = path.join(EXAM_DIR, 'nav.json')
export const SUBJECTS_DIR = path.join(EXAM_DIR, 'subjects')
export const MOCK_DIR = path.join(EXAM_DIR, 'mock')
export const IMG_DIR = path.join(EXAM_DIR, 'images')
export const PAPER_INDEX_FILE = path.join(EXAM_DIR, 'paper-index.json')
export const IMG_PREFIX = 'exam/images'
export const MOCK_INDEX_FILE = path.join(MOCK_DIR, 'index.json')

async function fetchRemoteJson(relativePath) {
  const base = getExamCdn()
  if (!base) throw new Error('未配置 examCdn，且本地文件不存在')
  const url = `${base}${relativePath}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`远程加载失败: ${url} (${res.status})`)
  return res.json()
}

export async function loadNav() {
  if (fs.existsSync(NAV_FILE)) {
    return JSON.parse(fs.readFileSync(NAV_FILE, 'utf8'))
  }
  return fetchRemoteJson('exam/nav.json')
}

/**
 * 保存科目导航到 admin/data/exam/nav.json。
 * 与 paper-index.json 一样，生成的文件仍需开发者上传到 CDN 覆盖。
 */
export function writeNav(nav) {
  if (!Array.isArray(nav)) throw new Error('nav 必须是数组')
  fs.mkdirSync(EXAM_DIR, { recursive: true })
  fs.writeFileSync(NAV_FILE, JSON.stringify(nav), 'utf8')
  return nav
}

export function bankPath(kmId, type) {
  return path.join(SUBJECTS_DIR, String(kmId), `${type}.json`)
}

export async function readBank(kmId, type) {
  const file = bankPath(kmId, type)
  if (fs.existsSync(file)) {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  const base = getExamCdn()
  if (!base) return null
  try {
    return await fetchRemoteJson(`exam/subjects/${kmId}/${type}.json`)
  } catch {
    return null
  }
}

export function writeBank(kmId, type, bank) {
  const file = bankPath(kmId, type)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  bank.km_id = Number(kmId)
  bank.type = type
  fs.writeFileSync(file, JSON.stringify(bank), 'utf8')
}

export function findPaper(bank, stId) {
  return bank.papers.find((p) => String(p.st_id) === String(stId))
}

/**
 * 扫描 admin/data/exam/subjects/ 下所有题库，重新生成 paper-index.json。
 * 这个文件需要由开发者上传到 CDN（与 nav.json、subjects/、images/ 同目录）。
 */
export function rebuildPaperIndex() {
  const index = {}
  if (!fs.existsSync(SUBJECTS_DIR)) {
    fs.mkdirSync(EXAM_DIR, { recursive: true })
    fs.writeFileSync(PAPER_INDEX_FILE, JSON.stringify(index), 'utf8')
    return index
  }
  for (const kmId of fs.readdirSync(SUBJECTS_DIR)) {
    const dir = path.join(SUBJECTS_DIR, kmId)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      const type = file.replace(/\.json$/, '')
      const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
      for (const paper of data.papers || []) {
        index[String(paper.st_id)] = {
          km_id: Number(data.km_id),
          type,
          count: (paper.list || []).length,
        }
      }
    }
  }
  fs.mkdirSync(EXAM_DIR, { recursive: true })
  fs.writeFileSync(PAPER_INDEX_FILE, JSON.stringify(index), 'utf8')
  return index
}

const TYPE_BY_INDEX = ['xuanze', 'anli', 'lunwen']

/** 读取现有 paper-index.json，缺失或损坏时返回空对象 */
export function readPaperIndex() {
  if (fs.existsSync(PAPER_INDEX_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(PAPER_INDEX_FILE, 'utf8'))
    } catch {
      return {}
    }
  }
  return {}
}

function writePaperIndex(index) {
  fs.mkdirSync(EXAM_DIR, { recursive: true })
  fs.writeFileSync(PAPER_INDEX_FILE, JSON.stringify(index), 'utf8')
  return index
}

/**
 * 增量更新单套试卷的索引条目（不影响其它科目）。
 * 编辑接口用它替代全量重建，避免把仅存在于 CDN 的其它科目从索引里抹掉。
 */
export function upsertPaperIndexEntry(kmId, type, stId, count) {
  const index = readPaperIndex()
  index[String(stId)] = { km_id: Number(kmId), type, count }
  return writePaperIndex(index)
}

/** 删除单套试卷的索引条目 */
export function removePaperIndexEntry(stId) {
  const index = readPaperIndex()
  delete index[String(stId)]
  return writePaperIndex(index)
}

/**
 * 以 nav.json 为准全量重建 paper-index.json：遍历所有科目/题型，
 * 通过 readBank（本地优先、缺失回退 CDN）取题量。覆盖全部科目，
 * 不再受本地 subjects/ 只有部分科目所限。
 *
 * 注意：生成的文件落在 admin 本地，仍需开发者上传到 CDN 覆盖。
 */
export async function rebuildPaperIndexFromNav() {
  const nav = await loadNav()
  const index = {}
  let skipped = 0
  for (const subject of nav) {
    const kmId = subject.km_id
    const lists = subject.list || []
    for (let i = 0; i < lists.length; i += 1) {
      const type = TYPE_BY_INDEX[i]
      if (!type || !(lists[i] && lists[i].length)) continue
      const bank = await readBank(kmId, type)
      if (!bank) {
        skipped += 1
        continue
      }
      for (const paper of bank.papers || []) {
        index[String(paper.st_id)] = {
          km_id: Number(kmId),
          type,
          count: (paper.list || []).length,
        }
      }
    }
  }
  writePaperIndex(index)
  return { index, papers: Object.keys(index).length, skipped }
}


export const TYPE_LABELS = {
  xuanze: '综合知识',
  anli: '案例',
  lunwen: '论文',
}

export function emptyQuestion(type) {
  if (type === 'xuanze') {
    return { q: '', a1: '', a2: '', a3: '', a4: '', sl: 'A', jx: '' }
  }
  return { q: '', a1: '', a2: '', a3: '', a4: '', sl: '', jx: '' }
}

/** ---------- 图片 ---------- */

export function saveUploadedImage(buffer, originalName) {
  const ext = path.extname(originalName || '').toLowerCase() || '.jpg'
  const safeExt = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext) ? ext : '.jpg'
  const name = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${safeExt}`
  const rel = `img2/${name}`
  const outFile = path.join(IMG_DIR, rel)
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, buffer)
  return {
    path: `${IMG_PREFIX}/${rel}`,
    filename: name,
    rel,
  }
}

/** ---------- 模拟试卷 ---------- */

function readMockIndex() {
  if (!fs.existsSync(MOCK_INDEX_FILE)) {
    return { version: 1, papers: [] }
  }
  return JSON.parse(fs.readFileSync(MOCK_INDEX_FILE, 'utf8'))
}

function writeMockIndex(index) {
  fs.mkdirSync(MOCK_DIR, { recursive: true })
  index.version = 1
  index.updatedAt = new Date().toISOString()
  fs.writeFileSync(MOCK_INDEX_FILE, JSON.stringify(index, null, 2), 'utf8')
}

export function mockFilePath(kmId, mockId) {
  return path.join(MOCK_DIR, String(kmId), `${mockId}.json`)
}

export function listMockPapers(kmId, type) {
  const index = readMockIndex()
  return index.papers.filter(
    (p) => String(p.km_id) === String(kmId) && (!type || p.type === type),
  )
}

export function readMockPaper(kmId, mockId) {
  const file = mockFilePath(kmId, mockId)
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function writeMockPaper(paper) {
  const kmId = paper.km_id
  const mockId = paper.id
  if (!mockId) throw new Error('模拟卷 id 不能为空')
  const file = mockFilePath(kmId, mockId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  paper.updatedAt = new Date().toISOString()
  fs.writeFileSync(file, JSON.stringify(paper, null, 2), 'utf8')

  const index = readMockIndex()
  const meta = {
    id: paper.id,
    km_id: paper.km_id,
    type: paper.type,
    title: paper.title,
    duration: paper.duration || 150,
    questionCount: (paper.questions || []).length,
    enabled: paper.enabled !== false,
    updatedAt: paper.updatedAt,
  }
  const i = index.papers.findIndex((p) => p.id === paper.id && String(p.km_id) === String(kmId))
  if (i >= 0) index.papers[i] = meta
  else index.papers.push(meta)
  writeMockIndex(index)
  return paper
}

export function deleteMockPaper(kmId, mockId) {
  const file = mockFilePath(kmId, mockId)
  if (fs.existsSync(file)) fs.unlinkSync(file)
  const index = readMockIndex()
  index.papers = index.papers.filter(
    (p) => !(String(p.km_id) === String(kmId) && p.id === mockId),
  )
  writeMockIndex(index)
}

export function createEmptyMock(kmId, type, title) {
  const id = `mock_${Date.now()}`
  return {
    id,
    km_id: Number(kmId),
    type,
    title: title || '未命名模拟卷',
    duration: 150,
    totalScore: 75,
    passScore: 45,
    enabled: true,
    questions: [],
  }
}

export async function resolveMockQuestions(paper) {
  const bank = await readBank(paper.km_id, paper.type)
  if (!bank) return []
  return (paper.questions || []).map((ref) => {
    if (ref.inline) return ref.inline
    const src = bank.papers.find((p) => String(p.st_id) === String(ref.st_id))
    if (!src || !src.list[ref.index]) return null
    return { ...src.list[ref.index], _ref: ref }
  }).filter(Boolean)
}
