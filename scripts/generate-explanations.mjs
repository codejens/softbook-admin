/**
 * 批量调用 OpenAI 兼容大模型为题库生成解析 (jx)，并原子写回本地 admin/data/exam/subjects/。
 * 共享引擎实现位于 admin/jx-engine.mjs（同时服务于 admin 后台 Web 界面）。
 *
 * 用法示例:
 *   node scripts/generate-explanations.mjs --dry-run
 *   node scripts/generate-explanations.mjs --km 1 --limit 10
 *   npm run generate:jx -- --km 1,6 --concurrency 5 --batch-size 5
 */
import path from 'path'
import { pathToFileURL } from 'url'
import {
  ALL_TYPES,
  FAILED_FILE,
  ROOT,
  SUBJECTS_DIR,
  cleanExplanation,
  extractImageUrls,
  htmlToPlainText,
  parseBatchJson,
  runExplanationJob,
  scanExplanationStats,
  syncMissingBanksFromCdn,
  writeJsonAtomic,
} from '../admin/jx-engine.mjs'

export {
  htmlToPlainText,
  extractImageUrls,
  cleanExplanation,
  parseBatchJson,
  writeJsonAtomic,
}

function printHelp() {
  console.log(`软考题库解析批量生成工具 (OpenAI 兼容接口)

用法:
  node scripts/generate-explanations.mjs [选项]

配置优先级:
  CLI 参数 > 环境变量 (LLM_BASE_URL / LLM_API_KEY / LLM_MODEL / EXAM_CDN)
           > scripts/llm.local.json > scripts/llm.example.json + admin/auth.mjs

常用选项:
  --help, -h             显示本帮助
  --dry-run              只扫描统计题量与预估 token/费用，不写文件也不调用模型
  --sync-only            仅从 CDN 同步缺失的 nav.json 与科目题库到本地，不调用模型
  --km <ids>             指定科目 ID（逗号分隔，如 --km 1,6,2），默认全部科目
  --type <types>         指定题型（逗号分隔: xuanze,anli,lunwen），默认全部
  --limit <n>            本次最多处理 N 道待生成题目（适合小批量试跑）
  --concurrency <n>      并发请求数，默认 5
  --batch-size <n>       选择题每批打包题数 (1~10)，默认 5；案例/论文固定为 1
  --save-every <n>       每新增生成 N 题自动原子落盘一次，默认 20
  --skip-images          跳过含 <img> 的题目
  --only-images          只处理含 <img> 的题目
  --vision               对含 <img> 的题目附带 image_url（需多模态模型，自动单题请求）
  --force                覆盖已有非空 jx（默认跳过已有解析的题目）
  --base-url <url>       覆盖模型 API 根地址（末尾无需 /chat/completions）
  --model <name>         覆盖模型名称
  --api-key <key>        覆盖 API Key
  --timeout <ms>         单次请求超时毫秒数，默认 60000

示例:
  # 1. 干跑查看 1、6 号科目的待处理题量与费用估算
  node scripts/generate-explanations.mjs --dry-run --km 1,6

  # 2. 使用官方 Gemini 2.5 Flash 试跑前 10 题（自动附图转 Base64）
  node scripts/generate-explanations.mjs --km 1 --limit 10 --vision --api-key AIza...

  # 3. 使用 DeepSeek 跑全部纯文字选择题
  node scripts/generate-explanations.mjs --base-url https://api.deepseek.com/v1 --model deepseek-chat --api-key sk-xxx --type xuanze --skip-images

  # 4. 对带图题单独用 Gemini 多模态补跑
  node scripts/generate-explanations.mjs --only-images --vision --model gemini-2.5-flash --api-key AIza... --concurrency 4
`)
}

function parseCliArgs(argv) {
  const opts = {
    help: false,
    dryRun: false,
    syncOnly: false,
    force: false,
    skipImages: false,
    onlyImages: false,
    vision: false,
    km: null,
    types: null,
    limit: 0,
    concurrency: null,
    batchSize: null,
    saveEvery: 20,
    baseUrl: null,
    model: null,
    apiKey: null,
    timeoutMs: null,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少值`)
      i += 1
      return argv[i]
    }
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--sync-only') opts.syncOnly = true
    else if (arg === '--force') opts.force = true
    else if (arg === '--skip-images') opts.skipImages = true
    else if (arg === '--only-images') opts.onlyImages = true
    else if (arg === '--vision') opts.vision = true
    else if (arg === '--km') {
      opts.km = nextVal().split(',').map((s) => s.trim()).filter(Boolean)
    } else if (arg === '--type') {
      const list = nextVal().split(',').map((s) => s.trim()).filter(Boolean)
      for (const t of list) {
        if (!ALL_TYPES.includes(t)) throw new Error(`不支持的题型: ${t}`)
      }
      opts.types = list
    } else if (arg === '--limit') opts.limit = Math.max(0, Number(nextVal()) || 0)
    else if (arg === '--concurrency') opts.concurrency = Math.max(1, Number(nextVal()) || 1)
    else if (arg === '--batch-size') opts.batchSize = Math.min(10, Math.max(1, Number(nextVal()) || 5))
    else if (arg === '--save-every') opts.saveEvery = Math.max(1, Number(nextVal()) || 20)
    else if (arg === '--base-url') opts.baseUrl = nextVal()
    else if (arg === '--model') opts.model = nextVal()
    else if (arg === '--api-key') opts.apiKey = nextVal()
    else if (arg === '--timeout') opts.timeoutMs = Math.max(5000, Number(nextVal()) || 60000)
    else throw new Error(`未知参数: ${arg}（使用 --help 查看说明）`)
  }

  if (opts.skipImages && opts.onlyImages) {
    throw new Error('--skip-images 与 --only-images 不能同时使用')
  }
  return opts
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  if (opts.syncOnly) {
    const res = await syncMissingBanksFromCdn({
      kmIds: opts.km,
      types: opts.types,
      onLog: (msg) => console.log(msg),
    })
    console.log(`同步完成：新增 ${res.synced} 个，跳过 ${res.skipped} 个，失败 ${res.failed} 个（共 ${res.totalBanks} 个题库）。`)
    return
  }

  if (opts.dryRun) {
    const { rows, totals } = await scanExplanationStats({
      kmIds: opts.km,
      types: opts.types,
      fetchMissing: true,
    })
    console.table(rows.map((r) => ({
      km_id: r.km_id,
      subject: r.subject,
      type: r.type,
      total: r.total,
      filled: r.filled,
      pending: r.pending,
      withImg: r.withImg ?? '-',
    })))
    const xuanzePending = rows.filter((r) => r.type === 'xuanze').reduce((s, r) => s + r.pending, 0)
    const subjPending = totals.pending - xuanzePending
    const estIn = xuanzePending * 180 + subjPending * 750
    const estOut = xuanzePending * 130 + subjPending * 450
    console.log(`总题数: ${totals.total} | 已有解析: ${totals.filled} | 待生成: ${totals.pending} | 含图题: ${totals.withImg}`)
    console.log(`预估 Token: 输入 ~${(estIn / 1e6).toFixed(2)}M + 输出 ~${(estOut / 1e6).toFixed(2)}M (约 ${(estIn + estOut).toLocaleString()} tokens)`)
    return
  }

  let stopping = false
  const onSignal = (sig) => {
    if (stopping) return
    stopping = true
    console.log(`\n收到 ${sig}，正在等待当前请求收尾并保存进度...`)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  const imageMode = opts.skipImages ? 'skip' : opts.onlyImages ? 'only' : 'all'
  let lastLoggedDone = 0

  try {
    const summary = await runExplanationJob(
      {
        kmIds: opts.km,
        types: opts.types,
        imageMode,
        vision: opts.vision,
        force: opts.force,
        limit: opts.limit,
        concurrency: opts.concurrency,
        batchSize: opts.batchSize,
        saveEvery: opts.saveEvery,
        overrides: {
          baseUrl: opts.baseUrl,
          model: opts.model,
          apiKey: opts.apiKey,
          timeoutMs: opts.timeoutMs,
        },
      },
      {
        shouldStop: () => stopping,
        onLog: (msg) => console.log(msg),
        onProgress: (snap) => {
          if (snap.done - lastLoggedDone >= 25 || snap.done === snap.total) {
            lastLoggedDone = snap.done
            const totalTok = snap.promptTokens + snap.completionTokens
            console.log(
              `进度 ${snap.done}/${snap.total} | 成功 ${snap.ok} | 失败 ${snap.fail} | tokens=${totalTok.toLocaleString()} | 预计剩余 ${snap.etaSec}s`,
            )
          }
        },
      },
    )

    console.log('\n=== 执行汇总 ===')
    console.log(`成功: ${summary.ok} 题 | 失败: ${summary.fail} 题 | 耗时: ${summary.elapsedSec}s`)
    console.log(`Token 消耗: prompt=${summary.promptTokens.toLocaleString()}, completion=${summary.completionTokens.toLocaleString()}, total=${(summary.promptTokens + summary.completionTokens).toLocaleString()}`)
    console.log(`输出目录: ${path.relative(ROOT, SUBJECTS_DIR)}`)
    if (summary.fail > 0) {
      console.log(`失败记录: ${path.relative(ROOT, FAILED_FILE)}`)
    }
    if (summary.status === 'stopped') {
      console.log('已保存当前进度，直接再次执行相同命令即可从断点继续。')
    } else {
      console.log('提示: 将 admin/data/exam/subjects/ 上传覆盖至远程 CDN exam/subjects/ 即可全量生效。')
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message || err)
    process.exit(1)
  })
}
