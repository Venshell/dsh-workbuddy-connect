/**
 * DSH 兼容性哨兵（CI 定时运行，见 .github/workflows/compat-watch.yml）。
 *
 * 查 npm 上 @deepseek-ai/dsh-llm 的最高版本（含预发布），判断是否仍落在
 * package.json 的 peer 范围内（DSH 门禁以 includePrerelease 语义比较）。
 * 超出上界时：把上界放宽到下一个 minor（<0.(m+1).0-0），并通过
 * GITHUB_OUTPUT 通知 workflow 跑测试 + 开 PR；组件消失/测试失败由
 * workflow 开 issue 报警。本脚本不发版、不合并。
 *
 * 用法：node scripts/compat-watch.mjs [--apply]
 *   不带 --apply 只报告；带 --apply 才改写 package.json 的 peer 上界。
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkgPath = join(root, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const HOST = '@deepseek-ai/dsh-llm'
// 本插件的门禁面：engines.dsh（唯一安装门禁）+ 全部 @deepseek-ai/dsh-* peer。
const ranges = [
  ...(pkg.engines?.dsh ? [['engines.dsh', pkg.engines.dsh]] : []),
  ...Object.entries(pkg.peerDependencies ?? {}).filter(([n]) => n.startsWith('@deepseek-ai/dsh-')),
]
if (!ranges.length) { console.error('找不到 engines.dsh / dsh peer 范围'); process.exit(2) }
const range = ranges[0][1]

const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v)
  return m ? { n: [+m[1], +m[2], +m[3]], pre: m[4] ? m[4].split('.') : null, raw: v } : null
}
const cmp = (a, b) => {
  for (let i = 0; i < 3; i++) if (a.n[i] !== b.n[i]) return a.n[i] - b.n[i]
  if (!a.pre && !b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y)
    if (xn && yn) { if (+x !== +y) return +x - +y }
    else if (xn !== yn) return xn ? -1 : 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}
/** range 形如 ">=a <b || >=c <d"，includePrerelease 语义下逐分支判断。 */
const satisfies = (ver, range) => range.split('||').some((branch) =>
  branch.trim().split(/\s+/).every((c) => {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(c)
    const d = cmp(ver, parse(m[2]))
    return { '>=': d >= 0, '<=': d <= 0, '>': d > 0, '<': d < 0, '=': d === 0 }[m[1] ?? '=']
  }))

const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(HOST)}`)
if (!res.ok) { console.error(`registry 查询失败: HTTP ${res.status}`); process.exit(2) }
const meta = await res.json()
const versions = Object.keys(meta.versions ?? {}).map(parse).filter(Boolean).sort(cmp)
const latest = versions.at(-1)
console.log(`${HOST} 最高版本 ${latest.raw}；门禁范围 ${ranges.length} 条，首条: ${range}`)

const out = (k, v) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`) }
out('latest', latest.raw)

const excluded = ranges.filter(([, r]) => !satisfies(latest, r))
if (!excluded.length) {
  console.log('仍在 peer 范围内，无需动作。')
  out('needs_bump', 'false')
  process.exit(0)
}

// 超出上界：只自动放宽一个 minor，跨 major 交人工。
const upper = /<(\d+)\.(\d+)\.0-0\s*$/.exec(range.trim())
if (!upper || latest.n[0] !== +upper[1]) {
  console.error(`新版本 ${latest.raw} 跨 major 或上界格式异常，需人工处理。`)
  out('needs_bump', 'manual')
  process.exit(0)
}
const newRange = range.replace(/<\d+\.\d+\.0-0\s*$/, `<${latest.n[0]}.${latest.n[1] + 1}.0-0`)
console.log(`超出上界，建议 peer: ${newRange}`)
out('needs_bump', 'true')
out('new_range', newRange)

if (process.argv.includes('--apply')) {
  // 文本级替换旧天花板上界，保留 package.json 原有格式。只认与门禁
  // 天花板完全一致的 `<旧天花板-0`：无差别匹配 `<x.y.0-0` 会误伤
  // cordis `<5.0.0-0`、schemastery `<4.0.0-0` 等无关 peer（2026-12-24
  // 0.4.0-alpha.1 一轮改了 9 处，其中 2 处是误伤）。
  const text = readFileSync(pkgPath, 'utf8')
  const oldUpper = `<${upper[1]}.${upper[2]}.0-0`
  const count = text.split(oldUpper).length - 1
  writeFileSync(pkgPath, text.replaceAll(oldUpper, `<${latest.n[0]}.${latest.n[1] + 1}.0-0`))
  console.log(`已改写 package.json 中 ${count} 处上界。`)

  // tests/version.spec.ts 把上界钉死成字面量（精确范围 + 天花板断言），
  // 只改 package.json 会让验证步必挂、compat PR 永远开不出来（2026-12-24
  // 0.4.0-alpha.1 实测）。同步把测试里的旧天花板版本整体前移一个 minor；
  // 是否真兼容仍由 workflow 的 inject 核对 + typecheck + 本测试把关，
  // 合并与否留给 PR 评审。
  const specPath = join(root, 'tests/version.spec.ts')
  if (existsSync(specPath)) {
    const oldCeil = `${upper[1]}.${upper[2]}.0`
    const newCeil = `${latest.n[0]}.${latest.n[1] + 1}.0`
    const spec = readFileSync(specPath, 'utf8')
    const synced = spec
      .replaceAll(oldCeil, newCeil)
      .replaceAll(
        `unverified ${upper[1]}.${upper[2]} line`,
        `unverified ${latest.n[0]}.${latest.n[1] + 1} line`,
      )
    if (synced !== spec) {
      writeFileSync(specPath, synced)
      console.log(`已同步 tests/version.spec.ts 天花板 ${oldCeil} → ${newCeil}。`)
    }
  }
}
