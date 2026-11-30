import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadConfig() {
  const localFile = path.join(__dirname, 'config.local.json')
  const exampleFile = path.join(__dirname, 'config.example.json')
  const example = JSON.parse(fs.readFileSync(exampleFile, 'utf8'))
  const local = fs.existsSync(localFile) ? JSON.parse(fs.readFileSync(localFile, 'utf8')) : {}
  const cfg = { ...example, ...local }
  return {
    username: process.env.ADMIN_USER || cfg.username || 'admin',
    password: process.env.ADMIN_PASS || cfg.password || 'admin123',
    sessionHours: Number(process.env.ADMIN_SESSION_HOURS || cfg.sessionHours || 24),
    examCdn: process.env.EXAM_CDN || cfg.examCdn || '',
    examImgCdn: process.env.EXAM_IMG_CDN || cfg.examImgCdn || '',
  }
}

export const adminConfig = loadConfig()

export function getExamCdn() {
  const base = adminConfig.examCdn || ''
  if (!base) return ''
  return base.endsWith('/') ? base : `${base}/`
}

export function getExamImgBase() {
  const img = adminConfig.examImgCdn || ''
  if (img) return img.endsWith('/') ? img : `${img}/`
  const cdn = getExamCdn()
  if (cdn) return `${cdn}exam/images/`
  return '/media/exam/'
}

const sessions = new Map()

export function createSession(username) {
  const token = crypto.randomBytes(32).toString('hex')
  const exp = Date.now() + adminConfig.sessionHours * 3600 * 1000
  sessions.set(token, { username, exp })
  return { token, exp }
}

export function verifyToken(token) {
  if (!token) return null
  const session = sessions.get(token)
  if (!session) return null
  if (session.exp < Date.now()) {
    sessions.delete(token)
    return null
  }
  return session
}

export function destroySession(token) {
  if (token) sessions.delete(token)
}

export function authMiddleware(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  const session = verifyToken(token)
  if (!session) {
    return res.status(401).json({ ok: false, msg: '未登录或会话已过期' })
  }
  req.adminUser = session.username
  next()
}

export function verifyLogin(username, password) {
  return username === adminConfig.username && password === adminConfig.password
}
