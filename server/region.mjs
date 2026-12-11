/**
 * 省级考区识别与规范化（基于离线 ip2region 库，不申请定位权限、不依赖外网 API）。
 */
import { IP2Region } from 'ip2region/node'

export const PROVINCES = [
  '北京', '天津', '河北', '山西', '内蒙古',
  '辽宁', '吉林', '黑龙江',
  '上海', '江苏', '浙江', '安徽', '福建', '江西', '山东',
  '河南', '湖北', '湖南',
  '广东', '广西', '海南',
  '重庆', '四川', '贵州', '云南', '西藏',
  '陕西', '甘肃', '青海', '宁夏', '新疆',
  '台湾', '香港', '澳门',
]

const PROVINCE_SET = new Set(PROVINCES)
const SUFFIX_RE = /(?:壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区|省|市)$/

let ipClient = null
let ipInitFailed = false
const ipCache = new Map()
const MAX_CACHE = 5000

function getIpClient() {
  if (ipClient || ipInitFailed) return ipClient
  try {
    ipClient = new IP2Region()
  } catch (err) {
    ipInitFailed = true
    console.warn('[region] ip2region 初始化失败:', err?.message || err)
  }
  return ipClient
}

export function normalizeProvince(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  if (PROVINCE_SET.has(text)) return text
  const stripped = text.replace(SUFFIX_RE, '').trim()
  return PROVINCE_SET.has(stripped) ? stripped : ''
}

function isPrivateOrLoopback(ip) {
  if (!ip) return true
  const s = ip.toLowerCase()
  if (s === '::1' || s === 'localhost' || s === '0.0.0.0') return true
  if (s.startsWith('127.') || s.startsWith('10.') || s.startsWith('192.168.') || s.startsWith('169.254.')) {
    return true
  }
  const m172 = s.match(/^172\.(\d+)\./)
  if (m172) {
    const second = Number(m172[1])
    if (second >= 16 && second <= 31) return true
  }
  if (s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80:')) return true
  return false
}

export function extractClientIp(req) {
  const cfIp = req.headers?.['cf-connecting-ip']
  const xff = req.headers?.['x-forwarded-for']
  const candidates = []
  if (typeof cfIp === 'string' && cfIp.trim()) candidates.push(cfIp.trim())
  if (typeof xff === 'string' && xff.trim()) {
    candidates.push(xff.split(',')[0].trim())
  }
  if (req.ip) candidates.push(String(req.ip).trim())
  if (req.socket?.remoteAddress) candidates.push(String(req.socket.remoteAddress).trim())

  for (const raw of candidates) {
    const clean = raw.replace(/^::ffff:/i, '').trim()
    if (clean && !isPrivateOrLoopback(clean)) {
      return clean
    }
  }
  return ''
}

export function lookupIpProvince(ip) {
  const clean = String(ip || '').replace(/^::ffff:/i, '').trim()
  if (!clean || isPrivateOrLoopback(clean)) return ''
  if (ipCache.has(clean)) return ipCache.get(clean)

  let province = ''
  try {
    const client = getIpClient()
    if (client) {
      const info = client.lookup(clean)
      const countryCode = info?.country?.code || info?.extensions?.raw?.country_code
      const countryName = info?.country?.name || info?.extensions?.raw?.country_name
      const regionName = info?.subdivisions?.[0]?.name || info?.extensions?.raw?.region_name || ''
      if (countryCode === 'CN' || countryName === '中国' || normalizeProvince(regionName)) {
        province = normalizeProvince(regionName)
      }
    }
  } catch {
    province = ''
  }

  if (ipCache.size >= MAX_CACHE) {
    const firstKey = ipCache.keys().next().value
    if (firstKey !== undefined) ipCache.delete(firstKey)
  }
  ipCache.set(clean, province)
  return province
}
