import crypto from 'crypto'
import express from 'express'
import fs from 'fs'
import multer from 'multer'
import path from 'path'
import { authMiddleware, code2Session, optionalAuth, signToken } from './auth.mjs'
import {
  AD_UNLOCK_DAILY_CAP,
  AD_UNLOCK_MS,
  INVITE_UNLOCK_MS,
  PLANS,
  serverConfig,
} from './config.mjs'
import {
  AVATAR_DIR,
  appendFeedback,
  extendPaidVip,
  extendTempVip,
  getAdUnlockCount,
  getMembership,
  getOrder,
  getSyncDoc,
  hasBeenInvited,
  incrementAdUnlock,
  listAvailableSeasonIds,
  listRank,
  listRegionRank,
  listSeasonPersonalRank,
  markOrderPaid,
  patchSyncProfile,
  recordInvite,
  saveOrder,
  saveSyncDoc,
  switchUserProvince,
  upsertRank,
  upsertSeasonRank,
} from './store.mjs'
import { PROVINCES, extractClientIp, lookupIpProvince } from './region.mjs'
import { getSeasonForDate, parseSeasonMeta } from './seasons.mjs'
import { createJsapiOrder, decryptPayNotify, isWxPayConfigured } from './wxpay.mjs'

const ALLOWED_AVATAR_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

const app = express()
app.set('trust proxy', 1)
app.use(express.json({ limit: '10mb' }))
app.use(express.urlencoded({ extended: true }))

fs.mkdirSync(AVATAR_DIR, { recursive: true })
app.use('/uploads/avatars', express.static(AVATAR_DIR))

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
})

function todayKey() {
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

app.get('/api/health', (_req, res) => {
  res.json({ code: 0, ok: true, time: Date.now() })
})

// ── 登录 ──────────────────────────────────────────────────

app.post('/api/auth/login', async (req, res) => {
  try {
    const { code } = req.body || {}
    const { openid } = await code2Session(code)
    const token = signToken(openid)
    res.json({ code: 0, token, openid })
  } catch (err) {
    res.status(400).json({ code: 1, msg: err?.message || '登录失败' })
  }
})

// ── 学习数据同步 ──────────────────────────────────────────

app.get('/api/sync', authMiddleware, (req, res) => {
  const doc = getSyncDoc(req.openid)
  res.json({ code: 0, data: doc })
})

app.put('/api/sync', authMiddleware, (req, res) => {
  saveSyncDoc(req.openid, req.body)
  res.json({ code: 0, ok: true })
})

app.patch('/api/sync/profile', authMiddleware, (req, res) => {
  const profile = req.body?.profile
  if (!profile || typeof profile !== 'object') {
    return res.status(400).json({ code: 1, msg: '缺少 profile 参数' })
  }
  patchSyncProfile(req.openid, profile)
  res.json({ code: 0, ok: true })
})

// ── 头像上传 ──────────────────────────────────────────────

app.post('/api/upload/avatar', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 1, msg: '请选择图片文件' })
  }
  const rawExt = path.extname(req.file.originalname || '').toLowerCase()
  const ext = ALLOWED_AVATAR_EXT.has(rawExt) ? rawExt : '.png'
  const filename = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`
  fs.mkdirSync(AVATAR_DIR, { recursive: true })
  fs.writeFileSync(path.join(AVATAR_DIR, filename), req.file.buffer)

  const base = serverConfig.publicBaseUrl || `${req.protocol}://${req.get('host')}`
  res.json({ code: 0, url: `${base}/uploads/avatars/${filename}` })
})

// ── 排行榜 ────────────────────────────────────────────────

app.post('/api/rank', authMiddleware, (req, res) => {
  const body = req.body || {}
  upsertRank(req.openid, body)
  const currentSeason = getSeasonForDate(new Date(), serverConfig.examSchedule)
  const ipProvince = lookupIpProvince(extractClientIp(req))
  const seasonRes = upsertSeasonRank(currentSeason.id, req.openid, body, ipProvince)
  res.json({
    code: 0,
    ok: true,
    season: currentSeason,
    province: seasonRes.record.province,
    provinceSwitched: seasonRes.record.provinceSwitched,
    seasonCorrect: seasonRes.record.seasonCorrect,
    acceptedDelta: seasonRes.acceptedDelta,
    dailyRemaining: seasonRes.dailyRemaining,
  })
})

app.get('/api/rank', optionalAuth, (req, res) => {
  const board = String(req.query.board || 'correct')
  const reqSeasonId = String(req.query.season || '').trim()
  const schedule = serverConfig.examSchedule
  const currentSeason = getSeasonForDate(new Date(), schedule)

  if (reqSeasonId || board === 'correct') {
    const activeSeason = parseSeasonMeta(reqSeasonId, schedule, currentSeason.id) || currentSeason
    const seasonBoard = board === 'score' ? 'score' : 'correct'
    const rows = listSeasonPersonalRank(activeSeason.id, seasonBoard, 50, req.openid || '')
    const seasons = listAvailableSeasonIds(currentSeason.id)
      .map((id) => parseSeasonMeta(id, schedule, currentSeason.id))
      .filter(Boolean)
    return res.json({ code: 0, data: rows, season: activeSeason, seasons })
  }

  const rows = listRank(board, 50).map((row) => ({
    nick: row.nick,
    avatar: row.avatar,
    bestScore: row.bestScore,
    bestTimeMs: row.bestTimeMs,
    mockCount: row.mockCount,
    totalAnswered: row.totalAnswered,
    updatedAt: row.updatedAt,
    isMe: Boolean(req.openid && row.openid === req.openid),
  }))
  res.json({ code: 0, data: rows })
})

app.get('/api/rank/region', optionalAuth, (req, res) => {
  const schedule = serverConfig.examSchedule
  const currentSeason = getSeasonForDate(new Date(), schedule)
  const reqSeasonId = String(req.query.season || '').trim()
  const activeSeason = parseSeasonMeta(reqSeasonId, schedule, currentSeason.id) || currentSeason
  const metric = ['correct', 'avg', 'pass'].includes(String(req.query.metric || ''))
    ? String(req.query.metric)
    : 'correct'
  const ipProvince = lookupIpProvince(extractClientIp(req))
  const { list, myRegion } = listRegionRank(activeSeason.id, metric, req.openid || '', ipProvince)
  const seasons = listAvailableSeasonIds(currentSeason.id)
    .map((id) => parseSeasonMeta(id, schedule, currentSeason.id))
    .filter(Boolean)

  res.json({
    code: 0,
    data: {
      season: activeSeason,
      seasons,
      metric,
      list,
      myRegion,
      provinces: PROVINCES,
    },
  })
})

app.post('/api/rank/province', authMiddleware, (req, res) => {
  try {
    const currentSeason = getSeasonForDate(new Date(), serverConfig.examSchedule)
    const ipProvince = lookupIpProvince(extractClientIp(req))
    const result = switchUserProvince(currentSeason.id, req.openid, req.body?.province, ipProvince)
    res.json({
      code: 0,
      ok: true,
      province: result.record.province,
      provinceSwitched: result.record.provinceSwitched,
      msg: result.msg,
    })
  } catch (err) {
    res.status(err?.statusCode || 400).json({ code: 1, msg: err?.message || '切换省份失败' })
  }
})

// ── 会员体系 ──────────────────────────────────────────────

app.get('/api/vip', authMiddleware, (req, res) => {
  res.json({ code: 0, data: getMembership(req.openid) })
})

app.post('/api/vip/grant-ad', authMiddleware, (req, res) => {
  const day = todayKey()
  const count = getAdUnlockCount(req.openid, day)
  if (count >= AD_UNLOCK_DAILY_CAP) {
    return res.json({ code: 0, ok: false, msg: '今日解锁次数已用完' })
  }
  const nextCount = incrementAdUnlock(req.openid, day)
  const tempExpireAt = extendTempVip(req.openid, AD_UNLOCK_MS)
  res.json({
    code: 0,
    ok: true,
    tempExpireAt,
    remaining: AD_UNLOCK_DAILY_CAP - nextCount,
  })
})

app.post('/api/vip/accept-invite', authMiddleware, (req, res) => {
  const inviter = String(req.body?.inviter || '').trim()
  if (!inviter || inviter === req.openid) {
    return res.json({ code: 0, ok: false, msg: '无效邀请' })
  }
  if (hasBeenInvited(req.openid)) {
    return res.json({ code: 0, ok: false, msg: '该用户已被邀请过' })
  }
  recordInvite(inviter, req.openid)
  extendTempVip(inviter, INVITE_UNLOCK_MS)
  res.json({ code: 0, ok: true })
})

app.post('/api/vip/create-order', authMiddleware, async (req, res) => {
  const plan = String(req.body?.plan || '')
  const conf = PLANS[plan]
  if (!conf) {
    return res.json({ code: 0, ok: false, msg: '套餐不存在' })
  }
  if (!isWxPayConfigured()) {
    return res.json({ code: 0, ok: false, msg: '服务端暂未配置微信支付，请先通过看广告或邀请解锁' })
  }
  const outTradeNo = `vip${Date.now()}${Math.floor(Math.random() * 1000)}`
  saveOrder({
    outTradeNo,
    openid: req.openid,
    plan,
    days: conf.days,
    fee: conf.fee,
    paid: false,
    createdAt: Date.now(),
  })
  try {
    const payment = await createJsapiOrder({
      outTradeNo,
      description: conf.body,
      totalFee: conf.fee,
      openid: req.openid,
    })
    res.json({ code: 0, ok: true, payment, outTradeNo })
  } catch (err) {
    res.json({ code: 0, ok: false, msg: err?.message || '下单失败' })
  }
})

app.post('/api/vip/pay-callback', (req, res) => {
  try {
    const tx = decryptPayNotify(req.body)
    if (tx.trade_state !== 'SUCCESS') {
      return res.status(200).json({ code: 'SUCCESS', message: '成功' })
    }
    const order = getOrder(tx.out_trade_no)
    if (order && !order.paid) {
      markOrderPaid(order.outTradeNo)
      extendPaidVip(order.openid, order.days, order.plan)
    }
    res.status(200).json({ code: 'SUCCESS', message: '成功' })
  } catch (err) {
    res.status(500).json({ code: 'FAIL', message: err?.message || '处理失败' })
  }
})

// ── 留言反馈 ──────────────────────────────────────────────

app.post('/api/feed/add', optionalAuth, (req, res) => {
  const content = String(req.body?.content || '').trim()
  if (!content) {
    return res.status(400).json({ code: 1, msg: '请填写留言内容' })
  }
  appendFeedback({
    tel: String(req.body?.tel || ''),
    content,
    id: req.body?.id ? String(req.body.id) : '',
    tihao: req.body?.tihao ? String(req.body.tihao) : '',
    title: req.body?.title ? String(req.body.title) : '',
    openid: req.openid || String(req.body?.openid || ''),
    createdAt: Date.now(),
  })
  res.json({ code: 0, ok: true })
})

app.use((err, _req, res, _next) => {
  res.status(500).json({ code: 1, msg: err?.message || '服务器内部错误' })
})

export { app }

if (process.env.NO_AUTO_LISTEN !== '1') {
  app.listen(serverConfig.port, () => {
    console.log(`SoftBook API 服务已启动: http://0.0.0.0:${serverConfig.port}`)
  })
}
