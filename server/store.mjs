import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { PROVINCES, normalizeProvince } from './region.mjs'
import { todayCstYmd } from './seasons.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.join(__dirname, 'data')
const SYNC_DIR = path.join(DATA_DIR, 'sync')
const SEASON_RANK_DIR = path.join(DATA_DIR, 'rank_seasons')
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

const DAILY_CORRECT_CAP = 300
const DAILY_MOCK_CAP = 10
const MAX_SCORE = 75
const MAX_SEASON_CORRECT = 25000
const MIN_MOCK_TIME_MS = 60000

function clampInt(val, min, max) {
  const n = Math.round(Number(val) || 0)
  return Math.min(max, Math.max(min, n))
}

export function upsertRank(openid, entry) {
  const list = readJson(RANK_FILE, [])
  const record = {
    openid,
    nick: String(entry?.nick || '匿名用户'),
    avatar: String(entry?.avatar || ''),
    bestScore: clampInt(entry?.bestScore, 0, MAX_SCORE),
    bestTimeMs: Math.max(0, Math.round(Number(entry?.bestTimeMs) || 0)),
    mockCount: clampInt(entry?.mockCount, 0, 10000),
    totalAnswered: clampInt(entry?.totalAnswered, 0, MAX_SEASON_CORRECT),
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

// ── 赛季地区排行榜（防刷题 + 方案 B 每赛季可切换 1 次省份）─────────

function seasonRankFile(seasonId) {
  return path.join(SEASON_RANK_DIR, `${String(seasonId).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)
}

export function listAvailableSeasonIds(currentSeasonId) {
  const set = new Set()
  if (currentSeasonId) set.add(currentSeasonId)
  if (fs.existsSync(SEASON_RANK_DIR)) {
    for (const f of fs.readdirSync(SEASON_RANK_DIR)) {
      const m = f.match(/^(\d{4}-S[12])\.json$/)
      if (m) set.add(m[1])
    }
  }
  return [...set].sort((a, b) => b.localeCompare(a))
}

function emptySeasonRecord(openid) {
  return {
    openid,
    nick: '匿名用户',
    avatar: '',
    province: '',
    provinceSwitched: false,
    contributions: {},
    passContributions: {},
    seasonCorrect: 0,
    bestScore: 0,
    bestTimeMs: 0,
    mockCount: 0,
    passCount: 0,
    lastClientCorrect: 0,
    lastClientPass: 0,
    lastClientMock: 0,
    lastReportAt: 0,
    dailyDate: '',
    dailyAdded: 0,
    dailyMockAdded: 0,
    updatedAt: 0,
  }
}

export function upsertSeasonRank(seasonId, openid, entry, ipProvince = '') {
  const file = seasonRankFile(seasonId)
  const list = readJson(file, [])
  const idx = list.findIndex((item) => item.openid === openid)
  const record = idx >= 0 ? { ...emptySeasonRecord(openid), ...list[idx] } : emptySeasonRecord(openid)

  const now = Date.now()
  const today = todayCstYmd(now)

  if (entry?.nick) record.nick = String(entry.nick).slice(0, 40)
  if (entry?.avatar) record.avatar = String(entry.avatar)
  if (!record.province && ipProvince) {
    record.province = normalizeProvince(ipProvince)
  }

  if (record.dailyDate !== today) {
    record.dailyDate = today
    record.dailyAdded = 0
    record.dailyMockAdded = 0
  }

  // 防作弊：增量截断 + 答题速率上限（>=2秒/题）+ 单日封顶 300 题
  const clientCorrect = clampInt(entry?.seasonCorrect, 0, MAX_SEASON_CORRECT)
  const rawDelta = Math.max(0, clientCorrect - (record.lastClientCorrect || 0))
  const rateCap = record.lastReportAt > 0
    ? Math.max(5, Math.floor((now - record.lastReportAt) / 2000))
    : DAILY_CORRECT_CAP
  const remainDaily = Math.max(0, DAILY_CORRECT_CAP - (record.dailyAdded || 0))
  const acceptedDelta = Math.min(rawDelta, rateCap, remainDaily)

  record.lastClientCorrect = Math.max(record.lastClientCorrect || 0, clientCorrect)
  record.dailyAdded = (record.dailyAdded || 0) + acceptedDelta
  record.seasonCorrect = (record.seasonCorrect || 0) + acceptedDelta
  if (record.province && acceptedDelta > 0) {
    record.contributions[record.province] = (record.contributions[record.province] || 0) + acceptedDelta
  }

  // 模拟次数 & 及格人次（>=45分）防作弊增量
  const clientMock = clampInt(entry?.seasonMockCount, 0, 10000)
  const clientPass = clampInt(entry?.seasonPassCount, 0, clientMock)
  const rawMockDelta = Math.max(0, clientMock - (record.lastClientMock || 0))
  const rawPassDelta = Math.max(0, clientPass - (record.lastClientPass || 0))
  const remainMockDaily = Math.max(0, DAILY_MOCK_CAP - (record.dailyMockAdded || 0))
  const acceptedMockDelta = Math.min(rawMockDelta, remainMockDaily)
  const acceptedPassDelta = Math.min(rawPassDelta, acceptedMockDelta)

  record.lastClientMock = Math.max(record.lastClientMock || 0, clientMock)
  record.lastClientPass = Math.max(record.lastClientPass || 0, clientPass)
  record.dailyMockAdded = (record.dailyMockAdded || 0) + acceptedMockDelta
  record.mockCount = (record.mockCount || 0) + acceptedMockDelta
  record.passCount = (record.passCount || 0) + acceptedPassDelta
  if (record.province && acceptedPassDelta > 0) {
    record.passContributions[record.province] = (record.passContributions[record.province] || 0) + acceptedPassDelta
  }

  const bestScore = clampInt(entry?.seasonBestScore, 0, MAX_SCORE)
  const bestTimeMs = Math.max(0, Math.round(Number(entry?.seasonBestTimeMs) || 0))
  if (bestScore > 0 && bestTimeMs >= MIN_MOCK_TIME_MS) {
    if (
      bestScore > record.bestScore ||
      (bestScore === record.bestScore && (record.bestTimeMs === 0 || bestTimeMs < record.bestTimeMs))
    ) {
      record.bestScore = bestScore
      record.bestTimeMs = bestTimeMs
    }
  }

  record.lastReportAt = now
  record.updatedAt = now

  if (idx >= 0) list[idx] = record
  else list.push(record)
  writeJsonAtomic(file, list)

  return {
    record,
    acceptedDelta,
    dailyRemaining: Math.max(0, DAILY_CORRECT_CAP - record.dailyAdded),
  }
}

export function switchUserProvince(seasonId, openid, targetProvince, ipProvince = '') {
  const target = normalizeProvince(targetProvince)
  if (!target) {
    const err = new Error('请选择有效的省级行政区')
    err.statusCode = 400
    throw err
  }

  const file = seasonRankFile(seasonId)
  const list = readJson(file, [])
  const idx = list.findIndex((item) => item.openid === openid)
  const record = idx >= 0 ? { ...emptySeasonRecord(openid), ...list[idx] } : emptySeasonRecord(openid)

  if (!record.province && ipProvince) {
    record.province = normalizeProvince(ipProvince)
  }

  if (record.province === target) {
    return { record, changed: false, msg: `当前已在${target}` }
  }

  if (!record.province) {
    record.province = target
    record.contributions[target] = record.contributions[target] || 0
    record.updatedAt = Date.now()
    if (idx >= 0) list[idx] = record
    else list.push(record)
    writeJsonAtomic(file, list)
    return { record, changed: true, firstBind: true, msg: `已绑定考区：${target}` }
  }

  if (record.provinceSwitched) {
    const err = new Error('本赛季已切换过 1 次省份，无法再次修改')
    err.statusCode = 400
    throw err
  }

  // 方案 B：切换后历史贡献冻结留在原省份，新刷题目计入目标省份
  const oldProvince = record.province
  record.province = target
  record.provinceSwitched = true
  record.contributions[target] = record.contributions[target] || 0
  record.updatedAt = Date.now()

  if (idx >= 0) list[idx] = record
  else list.push(record)
  writeJsonAtomic(file, list)

  return {
    record,
    changed: true,
    oldProvince,
    msg: `已从${oldProvince}切换至${target}，后续新答对题目将计入${target}`,
  }
}

export function listRegionRank(seasonId, metric = 'correct', openid = '', ipProvince = '') {
  const records = readJson(seasonRankFile(seasonId), [])
  const buckets = new Map()
  for (const prov of PROVINCES) {
    buckets.set(prov, { province: prov, correct: 0, passCount: 0, members: 0 })
  }

  let myRecord = null
  for (const r of records) {
    if (openid && r.openid === openid) myRecord = r
    const touched = new Set()
    if (r.province && buckets.has(r.province)) {
      touched.add(r.province)
    }
    for (const [prov, val] of Object.entries(r.contributions || {})) {
      const b = buckets.get(prov)
      if (!b) continue
      const num = Number(val) || 0
      b.correct += num
      if (num > 0) touched.add(prov)
    }
    for (const [prov, val] of Object.entries(r.passContributions || {})) {
      const b = buckets.get(prov)
      if (!b) continue
      b.passCount += Number(val) || 0
    }
    for (const prov of touched) {
      buckets.get(prov).members += 1
    }
  }

  const metricKey = metric === 'avg' ? 'avgCorrect' : metric === 'pass' ? 'passCount' : 'correct'
  const rows = [...buckets.values()].map((b) => ({
    ...b,
    avgCorrect: b.members > 0 ? Math.round((b.correct / b.members) * 10) / 10 : 0,
  }))

  rows.sort((a, b) => {
    const diff = (b[metricKey] || 0) - (a[metricKey] || 0)
    if (diff !== 0) return diff
    if (b.correct !== a.correct) return b.correct - a.correct
    if (b.members !== a.members) return b.members - a.members
    return PROVINCES.indexOf(a.province) - PROVINCES.indexOf(b.province)
  })

  const maxVal = rows.length ? rows[0][metricKey] || 0 : 0
  const list = rows.map((row, i) => ({
    ...row,
    rank: i + 1,
    value: row[metricKey] || 0,
    pct: maxVal > 0 ? Math.max(row[metricKey] > 0 ? 4 : 0, Math.round((row[metricKey] / maxVal) * 100)) : 0,
    isMyProvince: Boolean((myRecord?.province || (!myRecord && ipProvince)) === row.province && (myRecord?.province || ipProvince)),
  }))

  const activeProv = myRecord ? myRecord.province : normalizeProvince(ipProvince)
  const myRowIdx = activeProv ? list.findIndex((r) => r.province === activeProv) : -1
  const myRow = myRowIdx >= 0 ? list[myRowIdx] : null
  const prevRow = myRowIdx > 0 ? list[myRowIdx - 1] : null
  const rawGap = myRow && prevRow ? Math.max(0, (prevRow.value || 0) - (myRow.value || 0)) : 0
  const gapToPrev = metricKey === 'avgCorrect' ? Math.round(rawGap * 10) / 10 : rawGap

  const today = todayCstYmd()
  const dailyUsed = myRecord && myRecord.dailyDate === today ? (myRecord.dailyAdded || 0) : 0

  const myRegion = {
    province: activeProv || '',
    provinceSwitched: Boolean(myRecord?.provinceSwitched),
    myContribution: myRecord && activeProv ? Number(myRecord.contributions?.[activeProv]) || 0 : 0,
    mySeasonCorrect: myRecord ? Number(myRecord.seasonCorrect) || 0 : 0,
    provinceRank: myRow ? myRow.rank : 0,
    prevProvince: prevRow ? prevRow.province : '',
    gapToPrev,
    dailyRemaining: Math.max(0, DAILY_CORRECT_CAP - dailyUsed),
    dailyCap: DAILY_CORRECT_CAP,
  }

  return { list, myRegion }
}

export function listSeasonPersonalRank(seasonId, board = 'correct', limit = 50, openid = '') {
  const records = readJson(seasonRankFile(seasonId), [])
  const isScore = board === 'score'
  const filtered = records.filter((r) => (isScore ? (r.bestScore || 0) > 0 : (r.seasonCorrect || 0) > 0))

  filtered.sort((a, b) => {
    if (isScore) {
      const diff = (b.bestScore || 0) - (a.bestScore || 0)
      if (diff !== 0) return diff
      const timeDiff = (a.bestTimeMs || Number.POSITIVE_INFINITY) - (b.bestTimeMs || Number.POSITIVE_INFINITY)
      if (timeDiff !== 0) return timeDiff
      return (b.seasonCorrect || 0) - (a.seasonCorrect || 0)
    }
    const diff = (b.seasonCorrect || 0) - (a.seasonCorrect || 0)
    if (diff !== 0) return diff
    const scoreDiff = (b.bestScore || 0) - (a.bestScore || 0)
    if (scoreDiff !== 0) return scoreDiff
    return (a.bestTimeMs || Number.POSITIVE_INFINITY) - (b.bestTimeMs || Number.POSITIVE_INFINITY)
  })

  return filtered.slice(0, limit).map((r) => ({
    nick: r.nick || '匿名用户',
    avatar: r.avatar || '',
    province: r.province || '',
    seasonCorrect: r.seasonCorrect || 0,
    bestScore: r.bestScore || 0,
    bestTimeMs: r.bestTimeMs || 0,
    mockCount: r.mockCount || 0,
    passCount: r.passCount || 0,
    updatedAt: r.updatedAt || 0,
    isMe: Boolean(openid && r.openid === openid),
  }))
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
