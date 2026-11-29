import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'
import { Volume } from '../src/volume.mjs'
import { canAccess } from '../src/access.mjs'
import { Engine, buildPlan, maintainerQuery } from '../src/handover.mjs'

const feed = await readFeed()
const orderedReceipts = [...feed.receipts].sort((a, b) => a[0] - b[0])

function drill() {
  const volume = new Volume(feed)
  const engine = new Engine(volume, feed.request)
  for (const r of orderedReceipts) engine.applyReceipt(r)
  return { volume, engine }
}

test('属主、补充组、掩码与祖先目录共同决定实际权限', () => {
  const v = new Volume(feed)
  assert.equal(canAccess(v, 'lin', '/old/draft', 'read').ok, true)
  assert.equal(canAccess(v, 'svc', '/old/draft', 'write').ok, true)
  const heWrite = canAccess(v, 'he', '/new/draft', 'write')
  assert.equal(heWrite.ok, false)
  assert.match(heWrite.reason, /缺少 w/)
  assert.equal(canAccess(v, 'he', '/new/draft', 'read').ok, true) // g:new rw 被掩码限为 r
  assert.equal(canAccess(v, 'he', '/old/draft', 'read').ok, false) // 无法遍历 /old
  assert.equal(canAccess(v, 'nobody', '/old/draft', 'read').ok, false) // 根遍历名单之外
})

test('新增路径沿用 inode 现有权限，不生成新路径权限', () => {
  const v = new Volume(feed)
  v.link('/reserve/shared', '31')
  assert.equal(v.resolve('/reserve/shared').id, '31')
  assert.equal(canAccess(v, 'lu', '/reserve/shared', 'read').ok, false) // other 为空
  assert.equal(canAccess(v, 'svc', '/reserve/shared', 'read').ok, true)
  v.setMembers('assist', ['lu', 'he'])
  assert.equal(canAccess(v, 'he', '/reserve/shared', 'read').ok, true) // 同一 inode 的 g:new
})

test('保留读与写入共用 inode 时分离工作副本', () => {
  const plan = buildPlan(new Volume(feed), feed.request)
  const kinds = Object.fromEntries(plan.decisions.map(d => [`${d.id} ${d.op} ${d.path}`, d.type]))
  assert.equal(kinds['lin read /old/draft'], 'retain')
  assert.equal(kinds['he write /new/draft'], 'split')
  const split = plan.decisions.find(d => d.type === 'split')
  assert.match(split.why.join(' '), /retain lin read \/old\/draft/)
  assert.equal(plan.ops.some(o => o.kind === 'acl-write' && o.inode === '31'), false)
})

test('过期副本不交付，禁止范围全程不出现，已确认读者保持可访问', () => {
  const { volume, engine } = drill()
  assert.deepEqual(engine.violations, [])
  const copy = engine.plan.ops.find(o => o.kind === 'copy')
  assert.equal(copy.state, 'rejected')
  assert.equal(volume.resolve('/new/draft').id, '31') // 不交出看似成功的新副本
  assert.equal(canAccess(volume, 'he', '/new/draft', 'write').ok, false)
  assert.equal(canAccess(volume, 'lin', '/old/draft', 'read').ok, true)
  const st = engine.status()
  const pending = st.commitments.find(c => c.id === 'he')
  assert.equal(pending.state, 'pending')
  assert.match(pending.reason, /观测修订 12/)
  assert.match(pending.reason, /最新已知修订 13/)
  const obj31 = st.objects.find(o => o.inode === '31')
  assert.equal(obj31.handedOver, false)
  assert.equal(obj31.pendingCount, 1)
})

test('link 与 membership 回执触发重新判断，已确认部分继续可用', () => {
  const volume = new Volume(feed)
  const engine = new Engine(volume, feed.request)
  engine.applyReceipt([18, 'link', '/reserve/shared', '31'])
  engine.applyReceipt([22, 'membership', 'assist', ['lu', 'he']])
  assert.deepEqual(engine.violations, [])
  assert.equal(canAccess(volume, 'he', '/reserve/shared', 'read').ok, true) // 新组成员关系生效
  assert.equal(canAccess(volume, 'lu', '/reserve/shared', 'read').ok, false) // 禁止范围保持
  assert.equal(canAccess(volume, 'he', '/old/draft', 'read').ok, false)
  assert.equal(engine.plan.commitments.find(c => c.id === 'lin').state, 'satisfied')
})

test('副本通过核对后接管路径并继承目录默认 ACL', () => {
  const synth = {
    volume: 't',
    groups: { old: ['lin'], new: ['he'] },
    dirs: [
      ['/old', 'old', { owner: 'rwx', group: 'rx', other: '' }, {}],
      ['/new', 'new', { owner: 'rwx', group: 'rwx', other: '' }, { group: 'rw', other: '', mask: 'rw' }],
    ],
    dirOwners: { '/old': 'svc', '/new': 'svc' },
    rootTraversal: ['lin', 'he', 'svc'],
    files: [
      ['/old/draft', '31', 'svc', 'old', { owner: 'rw', group: 'r', other: '', 'g:new': 'rw', mask: 'r' }, 12],
      ['/new/draft', '31', 'svc', 'old', { owner: 'rw', group: 'r', other: '', 'g:new': 'rw', mask: 'r' }, 12],
    ],
    request: { allow: [['lin', '/old/draft', 'read'], ['he', '/new/draft', 'write']], deny: [['he', '/old/draft', 'read']] },
    receipts: [[5, 'copy-return', '31', '41', 12]],
  }
  const volume = new Volume(synth)
  const engine = new Engine(volume, synth.request)
  for (const r of synth.receipts) engine.applyReceipt(r)
  const copy = engine.plan.ops.find(o => o.kind === 'copy')
  assert.equal(copy.state, 'confirmed')
  assert.equal(volume.resolve('/new/draft').id, '41')
  assert.equal(volume.inodes.get('41').acl.group, 'rw') // 来自 /new 默认 ACL
  assert.deepEqual([...volume.inodes.get('31').paths], ['/old/draft'])
  assert.equal(canAccess(volume, 'he', '/new/draft', 'write').ok, true)
  assert.equal(canAccess(volume, 'lin', '/old/draft', 'read').ok, true)
  assert.equal(canAccess(volume, 'he', '/old/draft', 'read').ok, false)
  assert.deepEqual(engine.violations, [])
  const st = engine.status()
  assert.equal(st.commitments.every(c => c.state === 'satisfied'), true)
  assert.equal(st.objects.find(o => o.inode === '41').handedOver, true)
})

const shareFeed = {
  volume: 't2',
  groups: { new: ['he'] },
  dirs: [['/new', 'new', { owner: 'rwx', group: 'rwx', other: 'x' }, {}]],
  dirOwners: { '/new': 'svc' },
  rootTraversal: ['he', 'lu', 'amy', 'svc'],
  files: [['/new/thumb', '32', 'svc', 'new', { owner: 'rw', group: 'rw', other: '' }, 4]],
  request: { allow: [['lu', '/new/thumb', 'read']], deny: [['lu', '/new/thumb', 'write']] },
  receipts: [[3, 'acl-write', '32', 'confirmed']],
}

function shareDrill() {
  const volume = new Volume(shareFeed)
  const engine = new Engine(volume, shareFeed.request)
  for (const r of shareFeed.receipts) engine.applyReceipt(r)
  return { volume, engine }
}

test('可共用对象走 inode 级授权，撤回按差异且不覆盖后来的独立授权', () => {
  const { volume, engine } = shareDrill()
  const op = engine.plan.ops.find(o => o.kind === 'acl-write')
  assert.equal(op.inode, '32')
  assert.equal(op.state, 'confirmed')
  assert.equal(canAccess(volume, 'lu', '/new/thumb', 'read').ok, true)
  assert.equal(canAccess(volume, 'lu', '/new/thumb', 'write').ok, false) // 禁止范围保持
  volume.inodes.get('32').acl['u:amy'] = 'r' // 后来的独立授权
  const skipped = engine.rollback()
  const acl = volume.inodes.get('32').acl
  assert.deepEqual(skipped['32'], [])
  assert.equal(acl['u:lu'], undefined) // 本次授权被撤回
  assert.equal(acl.mask, undefined) // 本次引入的掩码一并撤回
  assert.equal(acl['u:amy'], 'r') // 独立授权保留
  assert.equal(canAccess(volume, 'lu', '/new/thumb', 'read').ok, false)
})

test('撤回遇到后来的独立改动时跳过而不是覆盖', () => {
  const { volume, engine } = shareDrill()
  volume.inodes.get('32').acl['u:lu'] = 'rw' // 后来的独立改动
  const skipped = engine.rollback()
  assert.equal(volume.inodes.get('32').acl['u:lu'], 'rw') // 不被旧权限表覆盖
  assert.ok(skipped['32'].includes('u:lu'))
})

test('维护员查询路径能力、移交状态与待处理承诺', () => {
  const { engine } = drill()
  const q = maintainerQuery(engine, 'he', '/new/draft', 'write')
  assert.equal(q.access.ok, false)
  assert.equal(q.inode, '31')
  assert.equal(q.handedOver, false)
  assert.equal(q.blocking.length, 1)
  assert.match(q.blocking[0], /无法确认源文件最新状态/)
  const q2 = maintainerQuery(engine, 'lin', '/old/draft', 'read')
  assert.equal(q2.access.ok, true)
  assert.equal(q2.handedOver, false) // 同一 inode 上还有 he 的待处理承诺
  assert.match(q2.blocking[0], /he write \/new\/draft/)
})
