import { pathToFileURL } from 'node:url'
import { readFeed } from './read-feed.mjs'
import { Volume } from '../src/volume.mjs'
import { Engine, maintainerQuery } from '../src/handover.mjs'

function fmtDecision(d) {
  if (d.type === 'retain') return `retain ${d.id} ${d.op} ${d.path} — 现状已满足，保留不动`
  if (d.type === 'share') return `share  ${d.id} ${d.op} ${d.path} — 调整 inode ${d.inode} 的 ACL`
  if (d.type === 'split') return `split  ${d.id} ${d.op} ${d.path} — 分离工作副本：${d.why.join('；')}`
  return `block  ${d.id} ${d.op} ${d.path} — 无法处理`
}

function fmtLog(e) {
  const { t, kind, ...rest } = e
  const kv = Object.entries(rest)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('|') : v}`)
    .join(' ')
  return `t=${t} ${kind}${kv ? ' ' + kv : ''}`
}

function fmtQuery(engine, user, path, op) {
  const q = maintainerQuery(engine, user, path, op)
  const lines = [`${user} 对 ${path} 的 ${op}：${q.access.ok ? '可以' : `不可 — ${q.access.reason}`}`]
  if (q.inode !== null) {
    const state = q.involved === 0 ? '申请未涉及' : q.handedOver ? '已实际移交' : '未完成移交'
    lines.push(`  对象 inode ${q.inode} 路径[${q.paths.join(', ')}] ${state}`)
  }
  for (const b of q.blocking) lines.push(`  待处理承诺：${b}`)
  return lines.join('\n')
}

export function runDrill(feed) {
  const volume = new Volume(feed)
  const engine = new Engine(volume, feed.request ?? {})
  for (const r of [...(feed.receipts ?? [])].sort((a, b) => a[0] - b[0])) {
    engine.applyReceipt(r)
  }
  return { volume, engine }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [feedPath, qUser, qPath, qOp] = process.argv.slice(2)
  const feed = await readFeed(feedPath || undefined)
  const { volume, engine } = runDrill(feed)
  const out = []
  out.push(`卷 ${volume.name} 移交演练`)
  out.push('== 计划 ==')
  for (const d of engine.plan.decisions) out.push(fmtDecision(d))
  out.push('== 回执与重新判断 ==')
  for (const e of engine.log) out.push(fmtLog(e))
  const st = engine.status()
  out.push('== 承诺 ==')
  for (const c of st.commitments) {
    out.push(`${c.state === 'satisfied' ? '✓' : '…'} ${c.id} ${c.op} ${c.path}${c.reason ? ` — ${c.reason}` : ''}`)
  }
  out.push('== 对象 ==')
  for (const o of st.objects) {
    const state = o.involved === 0 ? '申请未涉及' : o.handedOver ? '已实际移交' : `未完成移交（${o.pendingCount} 条承诺待处理）`
    out.push(`inode ${o.inode} 修订${o.revision} 路径[${o.paths.join(', ')}] ${state}`)
  }
  if (engine.violations.length) {
    out.push('== 禁止范围违例 ==')
    for (const v of engine.violations) out.push(v)
  }
  out.push('== 维护员查询 ==')
  const queries = qUser && qPath && qOp
    ? [[qUser, qPath, qOp]]
    : [
        ['lin', '/old/draft', 'read'],
        ['he', '/new/draft', 'write'],
        ['he', '/old/draft', 'read'],
        ['lu', '/reserve/shared', 'read'],
        ['he', '/reserve', 'traverse'],
      ]
  for (const [u, p, o] of queries) out.push(fmtQuery(engine, u, p, o))
  process.stdout.write(out.join('\n') + '\n')
}
