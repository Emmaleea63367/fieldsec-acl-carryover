// POSIX 访问 ACL 的有限求值：owner → 命名用户 → 组类（拥有组与命名组，受掩码限制）→ other。
// 目录逐层需要 x；根目录只放行 rootTraversal 名单里的模拟使用者。

export const OP_BIT = { read: 'r', write: 'w', traverse: 'x' }

export function unionBits(...ents) {
  const s = new Set()
  for (const e of ents) for (const b of e ?? '') s.add(b)
  return ['r', 'w', 'x'].filter(b => s.has(b)).join('')
}

export function intersectBits(a, b) {
  return ['r', 'w', 'x'].filter(x => (a ?? '').includes(x) && (b ?? '').includes(x)).join('')
}

export function covers(entry, need) {
  return [...need].every(b => (entry ?? '').includes(b))
}

export function evalAcl(obj, user, groups, op) {
  const need = OP_BIT[op]
  const acl = obj.acl
  const mask = acl.mask
  const masked = e => (mask === undefined ? e : intersectBits(e, mask))
  if (user === obj.owner) {
    const eff = acl.owner ?? ''
    return { ok: covers(eff, need), class: 'owner', effective: eff }
  }
  const named = acl[`u:${user}`]
  if (named !== undefined) {
    const eff = masked(named)
    return { ok: covers(eff, need), class: `u:${user}`, entry: named, effective: eff, mask }
  }
  const matched = []
  if (groups.has(obj.group)) matched.push(['group', acl.group ?? ''])
  for (const k of Object.keys(acl)) {
    if (k.startsWith('g:') && groups.has(k.slice(2))) matched.push([k, acl[k]])
  }
  if (matched.length > 0) {
    let eff = ''
    for (const [, e] of matched) eff = unionBits(eff, masked(e))
    return { ok: covers(eff, need), class: matched.map(([k]) => k).join('+'), effective: eff, mask }
  }
  const eff = acl.other ?? ''
  return { ok: covers(eff, need), class: 'other', effective: eff }
}

// overrides.acls: Map<inodeId, acl>，用于在写入前模拟候选 ACL 的效果。
export function canAccess(volume, user, path, op, overrides) {
  const groups = volume.groupsOf(user)
  const steps = []
  if (!volume.rootTraversal.has(user)) {
    return { ok: false, steps, reason: `${user} 不在根目录遍历名单` }
  }
  const comps = path.split('/').filter(Boolean)
  if (comps.length === 0) return { ok: op === 'traverse', steps, reason: null }
  let cur = ''
  for (let i = 0; i < comps.length; i++) {
    cur += '/' + comps[i]
    const last = i === comps.length - 1
    const dir = volume.dirs.get(cur)
    if (dir) {
      const need = last ? op : 'traverse'
      const r = evalAcl(dir, user, groups, need)
      steps.push({ path: cur, kind: 'dir', need, ...r })
      if (!r.ok) {
        return { ok: false, steps, reason: `目录 ${cur} ${r.class} 类有效 ${r.effective || '空'}，缺少 ${OP_BIT[need]}` }
      }
      continue
    }
    const id = volume.pathTo.get(cur)
    if (id === undefined) return { ok: false, steps, reason: `路径 ${cur} 不存在` }
    if (!last) return { ok: false, steps, reason: `${cur} 是文件，无法继续遍历` }
    const inode = volume.inodes.get(id)
    const acl = overrides?.acls?.get(id) ?? inode.acl
    const r = evalAcl({ ...inode, acl }, user, groups, op)
    steps.push({ path: cur, kind: 'file', inode: id, need: op, ...r })
    if (!r.ok) {
      return { ok: false, steps, reason: `inode ${id} ${r.class} 类有效 ${r.effective || '空'}，缺少 ${OP_BIT[op]}` }
    }
    return { ok: true, steps, reason: null }
  }
  return { ok: true, steps, reason: null }
}
