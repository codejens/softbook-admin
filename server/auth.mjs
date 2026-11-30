import crypto from 'crypto'
import { serverConfig } from './config.mjs'

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000

function toBase64Url(input) {
  return Buffer.from(input).toString('base64url')
}

function fromBase64Url(input) {
  return Buffer.from(input, 'base64url').toString('utf8')
}

function signHmac(data) {
  return crypto.createHmac('sha256', serverConfig.jwtSecret).update(data).digest('base64url')
}

export async function code2Session(code) {
  if (!code || typeof code !== 'string') {
    throw new Error('缺少登录凭证 code')
  }
  const { wxAppId, wxAppSecret, devMode } = serverConfig
  if (wxAppId && wxAppSecret) {
    const url = new URL('https://api.weixin.qq.com/sns/jscode2session')
    url.searchParams.set('appid', wxAppId)
    url.searchParams.set('secret', wxAppSecret)
    url.searchParams.set('js_code', code)
    url.searchParams.set('grant_type', 'authorization_code')

    const res = await fetch(url)
    const data = await res.json()
    if (data.errcode || !data.openid) {
      throw new Error(data.errmsg || `微信登录失败(${data.errcode || 'unknown'})`)
    }
    return { openid: data.openid, sessionKey: data.session_key || '' }
  }

  if (devMode) {
    const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 16)
    return { openid: `dev_${hash}`, sessionKey: '' }
  }

  throw new Error('服务端未配置 wxAppSecret')
}

export function signToken(openid) {
  const payload = toBase64Url(JSON.stringify({ openid, exp: Date.now() + TOKEN_TTL_MS }))
  const sig = signHmac(payload)
  return `${payload}.${sig}`
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [payload, sig] = parts
  const expected = signHmac(payload)
  const sigBuf = Buffer.from(sig)
  const expectedBuf = Buffer.from(expected)
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null
  }
  try {
    const data = JSON.parse(fromBase64Url(payload))
    if (!data?.openid || !data?.exp || data.exp < Date.now()) return null
    return data
  } catch {
    return null
  }
}

function extractBearer(req) {
  const header = req.headers.authorization || ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

export function authMiddleware(req, res, next) {
  const session = verifyToken(extractBearer(req))
  if (!session) {
    return res.status(401).json({ code: 401, msg: '未登录或登录已过期' })
  }
  req.openid = session.openid
  next()
}

export function optionalAuth(req, _res, next) {
  const session = verifyToken(extractBearer(req))
  if (session) req.openid = session.openid
  next()
}
