// 移交计划与分批提交引擎。
// 计划只产出按 inode 的操作，绝不按路径批量改权限。
// 回执按时间处理：link / membership 触发重新判断，copy-return 先核对再交付，
// acl-write 确认或撤回；撤回按差异进行，不覆盖后来的独立授权。

import { canAccess, unionBits, OP_BIT } from './access.mjs'
import { parentPath } from './volume.mjs'

function grantAcl(acl, user, op) {
  const bit = OP_BIT[op]
  const next = { ...acl }
  const key = `u:${user}`
  next[key] = unionBits(next[key] ?? '', bit)
  // 原本没有掩码时，新掩码至少要容纳已有组类条目，否则会误伤现有读者。
  if (next.mask === undefined) {
    const classEntries = ['group', ...Object.keys(next).filter(k => k.startsWith('g:') || k.startsWith('u:'))]
    next.mask = unionBits(...classEntries.map(k => next[k] ?? ''))
  }
  next.mask = unionBits(next.mask, bit)
  return next
}

function diffAcl(before, after) {
  const diff = {}
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const k of keys) {
    if ((before[k] ?? '') !== (after[k] ?? '')) diff[k] = { before: before[k], after: after[k] }
  }
  return diff
}

// 共享可行性：候选 ACL 不能让任何禁止范围成立，写入也不能落在被保留回看的同一 inode 上。
function shareConflicts(volume, inode, candidate, grant, request) {
  const conflicts = []
  const overrides = { acls: new Map([[inode.id, candidate]]) }
  for (const [dId, dPath, dOp] of request.deny ?? []) {
    if (!inode.paths.has(dPath)) continue
    if (canAccess(volume, dId, dPath, dOp, overrides).ok) {
      conflicts.push(`deny ${dId} ${dOp} ${dPath}：inode ${inode.id} 级授权会同时开放该路径`)
    }
  }
  if (grant.op === 'write') {
    for (const [aId, aPath, aOp] of request.allow ?? []) {
      if (aOp !== 'read' || aPath === grant.path || !inode.paths.has(aPath)) continue
      conflicts.push(`retain ${aId} read ${aPath}：写入会改动同一 inode ${inode.id} 上被保留回看的对象`)
    }
  }
  return conflicts
}

export function buildPlan(volume, request) {
  const ops = []
  const commitments = []
  const decisions = []
  const denies = (request.deny ?? []).map(([id, path, op]) => ({ id, path, op }))
  for (const [id, path, op] of request.allow ?? []) {
    const commitment = { id, path, op, state: 'pending', reason: null }
    commitments.push(commitment)
    const inode = volume.resolve(path)
    if (!inode) {
      commitment.state = 'blocked'
      commitment.reason = `路径 ${path} 不存在`
      decisions.push({ type: 'impossible', id, path, op })
      continue
    }
    if (canAccess(volume, id, path, op).ok) {
      commitment.state = 'satisfied'
      commitment.reason = '现状已满足，保留不动'
      decisions.push({ type: 'retain', id, path, op, inode: inode.id })
      continue
    }
    const candidate = grantAcl(inode.acl, id, op)
    const conflicts = shareConflicts(volume, inode, candidate, { id, path, op }, request)
    if (conflicts.length === 0) {
      ops.push({
        kind: 'acl-write', inode: inode.id, candidate,
        diff: diffAcl(inode.acl, candidate), baseVersion: inode.aclVersion,
        commitment, state: 'pending',
      })
      decisions.push({ type: 'share', id, path, op, inode: inode.id })
    } else {
      const copy = {
        kind: 'copy', source: inode.id, expectRevision: inode.revision,
        targetPath: path, commitment, state: 'pending', why: conflicts,
      }
      const grant = { kind: 'acl-on-copy', dependsOn: copy, commitment, state: 'pending' }
      ops.push(copy, grant)
      decisions.push({ type: 'split', id, path, op, inode: inode.id, why: conflicts })
    }
  }
  return { ops, commitments, denies, decisions }
}

function defaultFileAcl(dir) {
  const acl = { ...(dir?.defaultAcl ?? {}) }
  if (acl.owner === undefined) acl.owner = 'rw'
  if (acl.other === undefined) acl.other = ''
  return acl
}

export class Engine {
  constructor(volume, request) {
    this.volume = volume
    this.plan = buildPlan(volume, request)
    this.log = []
    this.violations = []
    this.issueBatch()
    this.revalidate('初始状态')
  }

  note(kind, rest = {}) {
    this.log.push({ t: this.volume.clock, kind, ...rest })
  }

  issueBatch() {
    const issued = []
    let progressed = true
    while (progressed) {
      progressed = false
      for (const op of this.plan.ops) {
        if (op.state !== 'pending') continue
        if (op.kind === 'acl-on-copy' && op.dependsOn.state !== 'confirmed') continue
        if (op.kind === 'copy') {
          op.state = 'issued'
          this.note('copy-request', { source: op.source, expectRevision: op.expectRevision, targetPath: op.targetPath })
        } else if (op.kind === 'acl-write') {
          const bad = this.preflight(op)
          if (bad) {
            op.state = 'blocked'
            op.commitment.state = 'blocked'
            op.commitment.reason = bad
            this.note('acl-write-blocked', { inode: op.inode, why: bad })
          } else {
            const inode = this.volume.inodes.get(op.inode)
            inode.acl = { ...op.candidate }
            inode.aclVersion++
            op.state = 'issued'
            this.note('acl-write-request', { inode: op.inode })
          }
        } else if (op.kind === 'acl-on-copy') {
          const c = op.commitment
          if (canAccess(this.volume, c.id, c.path, c.op).ok) {
            c.state = 'satisfied'
            c.reason = '新副本继承目录默认 ACL 后已满足'
            this.note('grant-default', { path: c.path })
          } else {
            const inode = this.volume.resolve(c.path)
            const candidate = grantAcl(inode.acl, c.id, c.op)
            this.plan.ops.push({
              kind: 'acl-write', inode: inode.id, candidate,
              diff: diffAcl(inode.acl, candidate), baseVersion: inode.aclVersion,
              commitment: c, state: 'pending',
            })
          }
          op.state = 'confirmed'
        }
        issued.push(op)
        progressed = true
      }
    }
    return issued
  }

  // 发出前预检：禁止范围与已确认承诺在写入后的状态里都必须保持。
  preflight(op) {
    const overrides = { acls: new Map([[op.inode, op.candidate]]) }
    for (const d of this.plan.denies) {
      if (canAccess(this.volume, d.id, d.path, d.op, overrides).ok) {
        return `预检失败：${d.id} 对 ${d.path} 的 ${d.op} 属于禁止范围`
      }
    }
    for (const c of this.plan.commitments) {
      if (c.state === 'satisfied' && !canAccess(this.volume, c.id, c.path, c.op, overrides).ok) {
        return `预检失败：已确认承诺 ${c.id} ${c.op} ${c.path} 会被破坏`
      }
    }
    return null
  }

  applyReceipt([t, kind, ...rest]) {
    this.volume.clock = t
    if (kind === 'link') {
      const [path, inodeId] = rest
      this.volume.link(path, inodeId)
      this.note('observed-link', { path, inode: inodeId, effect: '新路径沿用 inode 现有 ACL' })
      this.revalidate(`inode ${inodeId} 新增路径 ${path}`)
    } else if (kind === 'membership') {
      const [group, members] = rest
      this.volume.setMembers(group, members)
      this.note('observed-membership', { group, members })
      this.revalidate(`组 ${group} 成员变化`)
    } else if (kind === 'file-revision') {
      const [id, revision] = rest
      const inode = this.volume.inodes.get(id)
      if (inode) {
        inode.revision = revision
        this.note('observed-revision', { inode: id, revision })
      }
    } else if (kind === 'copy-return') {
      const [src, dst, observed] = rest
      const op = this.plan.ops.find(o => o.kind === 'copy' && o.state === 'issued' && o.source === src)
      if (!op) {
        this.note('copy-return-unmatched', { source: src })
      } else {
        const latest = this.volume.inodes.get(src)?.revision
        if (observed === latest && !this.volume.inodes.has(dst)) {
          this.acceptCopy(op, dst, observed)
        } else {
          op.state = 'rejected'
          op.commitment.state = 'pending'
          op.commitment.reason = `复制回执观测修订 ${observed}，源最新已知修订 ${latest}：无法确认源文件最新状态，新副本不交付`
          this.note('copy-rejected', { source: src, observed, latest, copyInode: dst })
        }
      }
    } else if (kind === 'acl-write') {
      const [id, status] = rest
      const op = this.plan.ops.find(o => o.kind === 'acl-write' && o.state === 'issued' && o.inode === id)
      if (!op) {
        this.note('acl-write-external', { inode: id, status })
        this.revalidate(`inode ${id} 外部 ACL 写入`)
      } else if (status === 'confirmed') {
        op.state = 'confirmed'
        const c = op.commitment
        if (canAccess(this.volume, c.id, c.path, c.op).ok) {
          c.state = 'satisfied'
          c.reason = `inode ${id} ACL 写入已确认`
        }
        this.note('acl-write-confirmed', { inode: id })
        this.revalidate(`inode ${id} ACL 写入确认`)
      } else {
        this.rollbackOp(op)
        op.state = 'failed'
        op.commitment.reason = `inode ${id} ACL 写入未确认，已撤回本次改动`
      }
    }
    this.issueBatch()
  }

  acceptCopy(op, dst, revision) {
    const parent = this.volume.dirs.get(parentPath(op.targetPath))
    this.volume.createInode(dst, {
      owner: parent?.owner ?? 'svc',
      group: parent?.group,
      acl: defaultFileAcl(parent),
      revision,
    })
    this.volume.movePath(op.targetPath, dst)
    op.state = 'confirmed'
    op.newInode = dst
    this.note('copy-accepted', { source: op.source, copyInode: dst, revision, targetPath: op.targetPath })
    this.revalidate(`副本 ${dst} 接管路径 ${op.targetPath}`)
  }

  // 重新判断受影响的对象与权限；已确认且仍安全的部分继续可用。
  revalidate(why) {
    const problems = []
    for (const d of this.plan.denies) {
      if (canAccess(this.volume, d.id, d.path, d.op).ok) {
        problems.push(`禁止范围出现：${d.id} 可 ${d.op} ${d.path}`)
      }
    }
    for (const c of this.plan.commitments) {
      if (c.state === 'satisfied' && !canAccess(this.volume, c.id, c.path, c.op).ok) {
        problems.push(`已确认承诺失效：${c.id} ${c.op} ${c.path}`)
        c.state = 'pending'
        c.reason = `重新判断（${why}）后不再成立`
      }
    }
    for (const c of this.plan.commitments) {
      if (c.state !== 'pending') continue
      const outstanding = this.plan.ops.some(o => o.commitment === c && (o.state === 'issued' || o.state === 'pending'))
      if (!outstanding && canAccess(this.volume, c.id, c.path, c.op).ok) {
        c.state = 'satisfied'
        c.reason = `重新判断（${why}）后现状已满足`
      }
    }
    this.note('revalidate', { why, result: problems.length ? problems.join('；') : '通过' })
    if (problems.length) this.violations.push(...problems)
  }

  // 按差异撤回单个 ACL 写入：只还原本次改动，后来的独立授权不动。
  rollbackOp(op) {
    const inode = this.volume.inodes.get(op.inode)
    const skipped = []
    for (const [key, { before, after }] of Object.entries(op.diff)) {
      if ((inode.acl[key] ?? '') === (after ?? '')) {
        if (before === undefined) delete inode.acl[key]
        else inode.acl[key] = before
      } else {
        skipped.push(key)
      }
    }
    inode.aclVersion++
    this.note('acl-rollback', { inode: op.inode, skipped })
    return skipped
  }

  rollback() {
    const targets = this.plan.ops
      .filter(o => o.kind === 'acl-write' && (o.state === 'confirmed' || o.state === 'issued'))
      .reverse()
    const skipped = {}
    for (const op of targets) {
      skipped[op.inode] = this.rollbackOp(op)
      op.state = 'rolled-back'
      op.commitment.state = 'pending'
      op.commitment.reason = '授权已撤回'
    }
    return skipped
  }

  status() {
    const commitments = this.plan.commitments.map(c => ({ ...c }))
    const objects = [...this.volume.inodes.values()].map(i => {
      const involved = this.plan.commitments.filter(c => i.paths.has(c.path))
      return {
        inode: i.id,
        paths: [...i.paths],
        revision: i.revision,
        involved: involved.length,
        handedOver: involved.length > 0 && involved.every(c => c.state === 'satisfied'),
        pendingCount: involved.filter(c => c.state !== 'satisfied').length,
      }
    })
    return { commitments, objects, pending: commitments.filter(c => c.state !== 'satisfied') }
  }
}

// 维护员查询：某使用者在具体路径上能否遍历/读/写，对象是否已实际移交，哪条承诺让剩余操作待处理。
export function maintainerQuery(engine, user, path, op) {
  const access = canAccess(engine.volume, user, path, op)
  const inode = engine.volume.resolve(path)
  const involved = engine.plan.commitments.filter(c => c.path === path || (inode && inode.paths.has(c.path)))
  return {
    access,
    inode: inode?.id ?? null,
    paths: inode ? [...inode.paths] : [],
    involved: involved.length,
    handedOver: involved.length > 0 && involved.every(c => c.state === 'satisfied'),
    blocking: involved.filter(c => c.state !== 'satisfied').map(c => `${c.id} ${c.op} ${c.path}：${c.reason ?? '待处理'}`),
  }
}
