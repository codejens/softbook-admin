import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.join(__dirname, 'data')
const SYNC_DIR = path.join(DATA_DIR, 'sync')
export const AVATAR_DIR = path.join(__dirname, 'uploads', 'avatars')

const RANK_FILE = path.join(DATA_DIR, 'rank.json')
const MEMBERSHIP_FILE = path.join(DATA_DIR, 'membership.json')
const AD_UNLOCKS_FILE = path.join(DATA_DIR, 'ad_unlocks.json')
const INVITES_FILE = path.join(DATA_DIR, 'invites.json')
const ORDERS_FILE = path.join(DATA_DIR, 'vip_orders.json')
const FEEDBACK_FILE = path.join(DATA_DIR, 'feedback.json')

const DAY_MS = 86400000

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function safeId(openid) {
  return String(openid || '').replace(/[^a-zA-Z0-9_-]/g, '_')
}

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath))
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmpPath, filePath)
}

// ── 用户学习数据同步 ──────────────────────────────────────

function syncFileFor(openid) {
  return path.join(SYNC_DIR, `${safeId(openid)}.json`)
}

export function getSyncDoc(openid) {
  return readJson(syncFileFor(openid), null)
}

export function saveSyncDoc(openid, snapshot) {
  const doc = {
    ...(snapshot && typeof snapshot === 'object' ? snapshot : {}),
    updatedAt: snapshot?.updatedAt || Date.now(),
  }
  writeJsonAtomic(syncFileFor(openid), doc)
  return doc
}

export function patchSyncProfile(openid, profile) {
  const existing = getSyncDoc(openid) || {
    answers: {},
    cursors: {},
    mockScores: {},
    wrong: {},
    cVersion: {},
    updatedAt: Date.now(),
    device: '',
  }
  existing.profile = profile
  existing.updatedAt = Date.now()
  writeJsonAtomic(syncFileFor(openid), existing)
  return existing
}

// ── 排行榜 ────────────────────────────────────────────────

const PRIMARY_FIELDS = {
  score: 'bestScore',
  count: 'mockCount',
  total: 'totalAnswered',
}

export function upsertRank(openid, entry) {
  const list = readJson(RANK_FILE, [])
  const record = {
    openid,
    nick: String(entry?.nick || '匿名用户'),
    avatar: String(entry?.avatar || ''),
    bestScore: Number(entry?.bestScore) || 0,
    bestTimeMs: Number(entry?.bestTimeMs) || 0,
    mockCount: Number(entry?.mockCount) || 0,
    totalAnswered: Number(entry?.totalAnswered) || 0,
    updatedAt: Number(entry?.updatedAt) || Date.now(),
  }
  const idx = list.findIndex((item) => item.openid === openid)
  if (idx >= 0) {
    list[idx] = record
  } else {
    list.push(record)
  }
  writeJsonAtomic(RANK_FILE, list)
  return record
}

export function listRank(board = 'score', limit = 50) {
  const field = PRIMARY_FIELDS[board] || PRIMARY_FIELDS.score
  const list = readJson(RANK_FILE, [])
  return list
    .filter((row) => (Number(row[field]) || 0) > 0)
    .slice()
    .sort((a, b) => {
      const diff = (Number(b[field]) || 0) - (Number(a[field]) || 0)
      if (diff !== 0) return diff
      const ta = Number(a.bestTimeMs) || Number.POSITIVE_INFINITY
      const tb = Number(b.bestTimeMs) || Number.POSITIVE_INFINITY
      return ta - tb
    })
    .slice(0, limit)
}

// ── 会员体系 ──────────────────────────────────────────────

export function getMembership(openid) {
  const map = readJson(MEMBERSHIP_FILE, {})
  const doc = map[openid]
  if (!doc) return { openid, paidExpireAt: 0, tempExpireAt: 0, plan: '' }
  return {
    openid,
    paidExpireAt: Number(doc.paidExpireAt) || 0,
    tempExpireAt: Number(doc.tempExpireAt) || 0,
    plan: doc.plan || '',
  }
}

export function extendTempVip(openid, addMs) {
  const map = readJson(MEMBERSHIP_FILE, {})
  const now = Date.now()
  const prev = map[openid] || { openid, paidExpireAt: 0, tempExpireAt: 0, plan: '' }
  const tempExpireAt = Math.max(now, Number(prev.tempExpireAt) || 0) + addMs
  map[openid] = {
    ...prev,
    openid,
    tempExpireAt,
    updatedAt: now,
  }
  writeJsonAtomic(MEMBERSHIP_FILE, map)
  return tempExpireAt
}

export function extendPaidVip(openid, days, plan) {
  const map = readJson(MEMBERSHIP_FILE, {})
  const now = Date.now()
  const addMs = (Number(days) || 0) * DAY_MS
  const prev = map[openid] || { openid, paidExpireAt: 0, tempExpireAt: 0, plan: '' }
  const paidExpireAt = Math.max(now, Number(prev.paidExpireAt) || 0) + addMs
  map[openid] = {
    ...prev,
    openid,
    paidExpireAt,
    plan: plan || prev.plan || '',
    updatedAt: now,
  }
  writeJsonAtomic(MEMBERSHIP_FILE, map)
  return map[openid]
}

// ── 广告解锁次数 ──────────────────────────────────────────

export function getAdUnlockCount(openid, day) {
  const map = readJson(AD_UNLOCKS_FILE, {})
  return Number(map[`${openid}:${day}`]?.count) || 0
}

export function incrementAdUnlock(openid, day) {
  const map = readJson(AD_UNLOCKS_FILE, {})
  const key = `${openid}:${day}`
  const nextCount = (Number(map[key]?.count) || 0) + 1
  map[key] = { openid, day, count: nextCount, updatedAt: Date.now() }
  writeJsonAtomic(AD_UNLOCKS_FILE, map)
  return nextCount
}

// ── 邀请记录 ──────────────────────────────────────────────

export function hasBeenInvited(invitee) {
  const map = readJson(INVITES_FILE, {})
  return Boolean(map[invitee])
}

export function recordInvite(inviter, invitee) {
  const map = readJson(INVITES_FILE, {})
  map[invitee] = { inviter, invitee, ts: Date.now() }
  writeJsonAtomic(INVITES_FILE, map)
}

// ── 会员订单 ──────────────────────────────────────────────

export function saveOrder(order) {
  const map = readJson(ORDERS_FILE, {})
  map[order.outTradeNo] = order
  writeJsonAtomic(ORDERS_FILE, map)
  return order
}

export function getOrder(outTradeNo) {
  const map = readJson(ORDERS_FILE, {})
  return map[outTradeNo] || null
}

export function markOrderPaid(outTradeNo) {
  const map = readJson(ORDERS_FILE, {})
  const order = map[outTradeNo]
  if (!order) return null
  if (!order.paid) {
    order.paid = true
    order.paidAt = Date.now()
    writeJsonAtomic(ORDERS_FILE, map)
  }
  return order
}

// ── 用户反馈 ──────────────────────────────────────────────

export function appendFeedback(item) {
  const list = readJson(FEEDBACK_FILE, [])
  list.push(item)
  writeJsonAtomic(FEEDBACK_FILE, list)
  return item
}
