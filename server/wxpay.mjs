import crypto from 'crypto'
import fs from 'fs'
import { serverConfig } from './config.mjs'

let cachedPrivateKey = null

function getPrivateKey() {
  if (cachedPrivateKey) return cachedPrivateKey
  const keyPath = serverConfig.wxPay.privateKeyPath
  if (!keyPath || !fs.existsSync(keyPath)) return null
  cachedPrivateKey = fs.readFileSync(keyPath, 'utf8')
  return cachedPrivateKey
}

export function isWxPayConfigured() {
  const { mchId, serialNo, apiV3Key, privateKeyPath, notifyUrl } = serverConfig.wxPay
  return Boolean(mchId && serialNo && apiV3Key && privateKeyPath && notifyUrl && fs.existsSync(privateKeyPath))
}

function randomNonce() {
  return crypto.randomBytes(16).toString('hex')
}

function signRsaSha256(message) {
  const key = getPrivateKey()
  if (!key) throw new Error('未找到微信支付商户私钥文件')
  return crypto.createSign('RSA-SHA256').update(message).sign(key, 'base64')
}

function buildV3AuthHeader(method, pathname, bodyStr) {
  const { mchId, serialNo } = serverConfig.wxPay
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonceStr = randomNonce()
  const message = `${method}\n${pathname}\n${timestamp}\n${nonceStr}\n${bodyStr}\n`
  const signature = signRsaSha256(message)
  return `WECHATPAY2-SHA256-RSA2048 mchid="${mchId}",nonce_str="${nonceStr}",signature="${signature}",timestamp="${timestamp}",serial_no="${serialNo}"`
}

export async function createJsapiOrder({ outTradeNo, description, totalFee, openid }) {
  const { wxAppId, wxPay } = serverConfig
  const pathname = '/v3/pay/transactions/jsapi'
  const payload = {
    appid: wxAppId,
    mchid: wxPay.mchId,
    description,
    out_trade_no: outTradeNo,
    notify_url: wxPay.notifyUrl,
    amount: {
      total: totalFee,
      currency: 'CNY',
    },
    payer: {
      openid,
    },
  }
  const bodyStr = JSON.stringify(payload)
  const auth = buildV3AuthHeader('POST', pathname, bodyStr)

  const res = await fetch(`https://api.mch.weixin.qq.com${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: auth,
    },
    body: bodyStr,
  })
  const data = await res.json()
  if (!res.ok || !data.prepay_id) {
    throw new Error(data.message || '微信统一下单失败')
  }

  const timeStamp = String(Math.floor(Date.now() / 1000))
  const nonceStr = randomNonce()
  const pkg = `prepay_id=${data.prepay_id}`
  const paySign = signRsaSha256(`${wxAppId}\n${timeStamp}\n${nonceStr}\n${pkg}\n`)

  return {
    timeStamp,
    nonceStr,
    package: pkg,
    signType: 'RSA',
    paySign,
  }
}

export function decryptPayNotify(body) {
  const resource = body?.resource
  if (!resource || !resource.ciphertext || !resource.nonce) {
    throw new Error('缺少支付回调加密数据')
  }
  const key = Buffer.from(serverConfig.wxPay.apiV3Key, 'utf8')
  const raw = Buffer.from(resource.ciphertext, 'base64')
  const authTag = raw.subarray(raw.length - 16)
  const ciphertext = raw.subarray(0, raw.length - 16)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(resource.nonce, 'utf8'))
  if (resource.associated_data) {
    decipher.setAAD(Buffer.from(resource.associated_data, 'utf8'))
  }
  decipher.setAuthTag(authTag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  return JSON.parse(decrypted)
}
