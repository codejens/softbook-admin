# SoftBook 自建服务器部署指南（Caddy + PM2）

本指南介绍如何在一台自己的服务器上同时部署：
- **小程序后端 API（`server/index.mjs`，默认端口 `3752`）**：替代原微信云开发，提供登录鉴权、学习数据同步、排行榜、头像上传、会员与反馈接口。
- **题库管理后台（`admin/server.mjs`，默认端口 `3751`）**：用于后台维护科目、题库、模拟卷与图片上传。

两者作为独立进程运行，统一由 **Caddy** 通过多子域名反向代理，并自动申请和续期 HTTPS 证书。

---

## 1. 服务器环境准备

1. **放行端口**：在云服务器安全组 / 防火墙放行 `80` 和 `443` 端口（Caddy 自动申请 HTTPS 证书需要外网能访问 80/443；`3751` 和 `3752` 端口无需对外网开放）。
2. **安装 Node.js（建议 v18+）与 PM2**：
   ```bash
   node -v   # 确认 >= v18
   npm install -g pm2
   ```
3. **安装 Caddy**（以 Ubuntu / Debian 为例）：
   ```bash
   sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
   sudo apt update
   sudo apt install caddy
   ```
   *(CentOS / RHEL 可直接参考 Caddy 官方源使用 `dnf install caddy`)*

---

## 2. 安装依赖与配置文件

在项目根目录执行：

```bash
npm install
cp server/config.example.json server/config.local.json
cp admin/config.example.json admin/config.local.json
```

### 2.1 编辑 `server/config.local.json`（小程序后端）

```json
{
  "port": 3752,
  "wxAppId": "你的小程序AppID",
  "wxAppSecret": "你的小程序AppSecret",
  "jwtSecret": "请替换为32位以上随机字符串",
  "publicBaseUrl": "https://api.yourdomain.com",
  "devMode": false,
  "wxPay": {
    "mchId": "",
    "serialNo": "",
    "apiV3Key": "",
    "privateKeyPath": "",
    "notifyUrl": ""
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `port` | 监听端口，默认 `3752` |
| `wxAppId` / `wxAppSecret` | 微信小程序后台「开发管理 → 开发设置」获取，用于 `code2Session` 换取 `openid` |
| `jwtSecret` | 登录 Token 签名密钥，线上请务必修改为随机强密码 |
| `publicBaseUrl` | 对外域名根地址（不含 `/api`），如 `https://api.yourdomain.com`，用于拼接用户头像 URL |
| `devMode` | 本地无 `wxAppSecret` 时可设为 `true` 模拟登录；**线上务必保持 `false`** |
| `wxPay` | 可选，暂不启用微信支付买会员可留空（看广告/邀请解锁不受影响） |

### 2.2 编辑 `admin/config.local.json`（题库管理后台）

```json
{
  "username": "admin",
  "password": "请替换为强密码",
  "sessionHours": 24,
  "examCdn": "https://ccgame.de5.net/remote/",
  "examImgCdn": ""
}
```

> 请务必修改默认密码 `change-me`。如果你自己托管静态题库，可将 `examCdn` 改为你自己的静态资源域名（例如 `https://exam.yourdomain.com/`）。

---

## 3. 使用 PM2 启动 `server` 与 `admin`

项目根目录已提供 [ecosystem.config.cjs](../ecosystem.config.cjs)，一次启动两个服务：

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup   # 按终端提示复制执行一条命令，开启开机自启
```

常用管理命令：

```bash
pm2 status                    # 查看两个服务运行状态
pm2 logs softbook-api         # 查看小程序后端日志
pm2 logs softbook-admin       # 查看管理后台日志
pm2 stop softbook-admin       # 平时不需要管理题库时可随时关闭后台
pm2 start softbook-admin      # 需要维护题库时再开启
```

本地端口自检：

```bash
curl http://127.0.0.1:3752/api/health
# 正常返回: {"code":0,"ok":true,"time":...}
```

---

## 4. 配置域名解析与 Caddy 多子域名反向代理

### 4.1 DNS 解析
在域名服务商后台添加两条 A 记录，均指向你的服务器公网 IP：
- `api.yourdomain.com` → 服务器 IP
- `admin.yourdomain.com` → 服务器 IP

### 4.2 配置 `/etc/caddy/Caddyfile`
参考项目根目录的 [Caddyfile.example](../Caddyfile.example)，修改 `/etc/caddy/Caddyfile`：

```caddyfile
api.yourdomain.com {
    encode gzip
    reverse_proxy 127.0.0.1:3752
}

admin.yourdomain.com {
    encode gzip
    reverse_proxy 127.0.0.1:3751
}
```

加载并验证 Caddy 配置：

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Caddy 会自动为 `api.yourdomain.com` 和 `admin.yourdomain.com` 申请并续期 Let's Encrypt HTTPS 证书。完成后验证公网访问：

```bash
curl https://api.yourdomain.com/api/health
```

---

## 5. 小程序端收尾配置

1. 修改 [miniprogram/utils/config.ts](../miniprogram/utils/config.ts) 中的 `API_HOST`：
   - 本地调试：`http://127.0.0.1:3752/api`（微信开发者工具勾选「不校验合法域名」）
   - 线上发布：`https://api.yourdomain.com/api`
2. 登录 [微信公众平台](https://mp.weixin.qq.com/) → 开发管理 → 开发设置 → 服务器域名：
   - 在 `request合法域名` 添加 `https://api.yourdomain.com`
   - 在 `uploadFile合法域名` 添加 `https://api.yourdomain.com`
   - 如有自建题库静态域名，也需加入 `request合法域名` 与 `downloadFile合法域名`

---

## 6. 数据目录与日常备份

所有持久化数据均在本地磁盘（已加入 `.gitignore`）：
- `server/data/`：学习同步快照（`sync/*.json`）、排行榜（`rank.json`）、会员（`membership.json`）、广告解锁次数（`ad_unlocks.json`）、邀请记录（`invites.json`）、订单（`vip_orders.json`）、用户反馈（`feedback.json`）
- `server/uploads/avatars/`：用户上传头像

建议定时备份 `server/data/` 与 `server/uploads/`（以及你在 `admin` 中编辑后的题库目录）。
