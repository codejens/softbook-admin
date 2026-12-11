import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadConfig() {
  const exampleFile = path.join(__dirname, 'config.example.json')
  const localFile = path.join(__dirname, 'config.local.json')
  const example = JSON.parse(fs.readFileSync(exampleFile, 'utf8'))
  const local = fs.existsSync(localFile) ? JSON.parse(fs.readFileSync(localFile, 'utf8')) : {}
  const cfg = {
    ...example,
    ...local,
    wxPay: {
      ...(example.wxPay || {}),
      ...(local.wxPay || {}),
    },
  }

  return {
    port: Number(process.env.SERVER_PORT || process.env.PORT || cfg.port || 3752),
    wxAppId: process.env.WX_APPID || cfg.wxAppId || '',
    wxAppSecret: process.env.WX_APPSECRET || cfg.wxAppSecret || '',
    jwtSecret: process.env.JWT_SECRET || cfg.jwtSecret || 'please-change-this-random-secret',
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || cfg.publicBaseUrl || '').replace(/\/+$/, ''),
    devMode:
      process.env.DEV_MODE !== undefined
        ? process.env.DEV_MODE === 'true' || process.env.DEV_MODE === '1'
        : Boolean(cfg.devMode),
    examSchedule: cfg.examSchedule && typeof cfg.examSchedule === 'object' ? cfg.examSchedule : {},
    wxPay: {
      mchId: process.env.WXPAY_MCH_ID || cfg.wxPay.mchId || '',
      serialNo: process.env.WXPAY_SERIAL_NO || cfg.wxPay.serialNo || '',
      apiV3Key: process.env.WXPAY_API_V3_KEY || cfg.wxPay.apiV3Key || '',
      privateKeyPath: process.env.WXPAY_PRIVATE_KEY_PATH || cfg.wxPay.privateKeyPath || '',
      notifyUrl: process.env.WXPAY_NOTIFY_URL || cfg.wxPay.notifyUrl || '',
    },
  }
}

export const serverConfig = loadConfig()

export const PLANS = {
  month: { fee: 1200, days: 31, body: '软考宝典会员·月卡' },
  quarter: { fee: 3000, days: 93, body: '软考宝典会员·季卡' },
  year: { fee: 8800, days: 366, body: '软考宝典会员·年卡' },
}

export const AD_UNLOCK_MS = 2 * 60 * 60 * 1000
export const AD_UNLOCK_DAILY_CAP = 3
export const INVITE_UNLOCK_MS = 24 * 60 * 60 * 1000
