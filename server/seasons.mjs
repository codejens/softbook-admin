/**
 * 软考双赛季工具（一年两考，与北京时间 UTC+8 对齐）。
 *
 * 赛季划分：
 *   - YYYY-S1（上半年，展示名 YYYY·S1）：上年 12 月 1 日 ~ 当年 5 月 31 日（面向 5 月底考试）
 *   - YYYY-S2（下半年，展示名 YYYY·S2）：当年 6 月 1 日 ~ 当年 11 月 30 日（面向 11 月初考试）
 *
 * 考试日期可通过 serverConfig.examSchedule[seasonId] 覆盖（格式 "YYYY-MM-DD"）；
 * 未配置时默认推算为 5 月最后一个周六 / 11 月第一个周六。
 */

const CST_OFFSET_MS = 8 * 3600 * 1000
const DAY_MS = 86400000

export function getChinaDateParts(date = new Date()) {
  const ts = date instanceof Date ? date.getTime() : Number(date)
  const d = new Date(ts + CST_OFFSET_MS)
  const year = d.getUTCFullYear()
  const month = d.getUTCMonth() + 1
  const day = d.getUTCDate()
  const pad = (n) => (n < 10 ? `0${n}` : String(n))
  return {
    year,
    month,
    day,
    ymd: `${year}-${pad(month)}-${pad(day)}`,
  }
}

export function todayCstYmd(date = new Date()) {
  return getChinaDateParts(date).ymd
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n)
}

/** 推算默认开考日期：S1 为 5 月最后一个周六，S2 为 11 月第一个周六 */
export function getDefaultExamDate(year, half) {
  if (half === 1) {
    const lastDay = new Date(Date.UTC(year, 4, 31)) // 5 月 31 日
    const diff = (lastDay.getUTCDay() - 6 + 7) % 7
    const satDay = 31 - diff
    return `${year}-05-${pad2(satDay)}`
  }
  const firstDay = new Date(Date.UTC(year, 10, 1)) // 11 月 1 日
  const diff = (6 - firstDay.getUTCDay() + 7) % 7
  const satDay = 1 + diff
  return `${year}-11-${pad2(satDay)}`
}

function calcDaysLeft(todayYmd, targetYmd) {
  const [ty, tm, td] = todayYmd.split('-').map(Number)
  const [ey, em, ed] = targetYmd.split('-').map(Number)
  const todayUtc = Date.UTC(ty, tm - 1, td)
  const examUtc = Date.UTC(ey, em - 1, ed)
  return Math.round((examUtc - todayUtc) / DAY_MS)
}

export function parseSeasonMeta(seasonId, schedule = {}, currentId = '', now = new Date()) {
  const m = String(seasonId || '').match(/^(\d{4})-S([12])$/)
  if (!m) return null
  const year = Number(m[1])
  const half = Number(m[2])
  const id = `${year}-S${half}`
  const label = `${year}·S${half}`
  const override = schedule && typeof schedule[id] === 'string' ? schedule[id].trim() : ''
  const examDate = /^\d{4}-\d{2}-\d{2}$/.test(override) ? override : getDefaultExamDate(year, half)
  const daysLeft = calcDaysLeft(todayCstYmd(now), examDate)
  return {
    id,
    label,
    year,
    half,
    examDate,
    daysLeft,
    isCurrent: Boolean(currentId && id === currentId),
  }
}

export function getSeasonForDate(date = new Date(), schedule = {}) {
  const { year, month } = getChinaDateParts(date)
  let seasonYear = year
  let half = 1
  if (month === 12) {
    seasonYear = year + 1
    half = 1
  } else if (month <= 5) {
    seasonYear = year
    half = 1
  } else {
    seasonYear = year
    half = 2
  }
  const id = `${seasonYear}-S${half}`
  return parseSeasonMeta(id, schedule, id, date)
}
