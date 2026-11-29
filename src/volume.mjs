// 卷状态：目录、inode、路径引用与组成员。
// 权限只挂在 inode 与目录上；路径只是引用，新增路径不会带来新权限。

export function parentPath(p) {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

export class Volume {
  constructor(feed) {
    this.name = feed.volume ?? 'vol'
    this.groups = new Map()
    for (const [g, members] of Object.entries(feed.groups ?? {})) {
      this.groups.set(g, new Set(members))
    }
    this.dirs = new Map()
    for (const [path, group, acl, defaultAcl] of feed.dirs ?? []) {
      this.dirs.set(path, {
        owner: feed.dirOwners?.[path] ?? 'root',
        group,
        acl,
        defaultAcl: defaultAcl ?? {},
      })
    }
    this.inodes = new Map()
    this.pathTo = new Map()
    for (const [path, id, owner, group, acl, revision] of feed.files ?? []) {
      if (!this.inodes.has(id)) {
        this.inodes.set(id, { id, owner, group, acl: { ...acl }, revision, paths: new Set(), aclVersion: 0 })
      }
      this.#attach(path, id)
    }
    this.rootTraversal = new Set(feed.rootTraversal ?? [])
    this.clock = 0
  }

  #attach(path, id) {
    this.pathTo.set(path, id)
    this.inodes.get(id).paths.add(path)
  }

  groupsOf(user) {
    const found = new Set()
    for (const [g, members] of this.groups) if (members.has(user)) found.add(g)
    return found
  }

  resolve(path) {
    const id = this.pathTo.get(path)
    return id === undefined ? null : this.inodes.get(id)
  }

  // 同卷新增路径：沿用 inode 现有 ACL，绝不生成一份新路径权限。
  link(path, id) {
    if (!this.inodes.has(id)) throw new Error(`inode ${id} 未知`)
    this.#attach(path, id)
  }

  movePath(path, newId) {
    const old = this.pathTo.get(path)
    if (old !== undefined) this.inodes.get(old).paths.delete(path)
    this.#attach(path, newId)
  }

  createInode(id, { owner, group, acl, revision }) {
    if (this.inodes.has(id)) throw new Error(`inode ${id} 已存在`)
    this.inodes.set(id, { id, owner, group, acl: { ...acl }, revision, paths: new Set(), aclVersion: 0 })
  }

  removeInode(id) {
    const inode = this.inodes.get(id)
    for (const p of inode?.paths ?? []) this.pathTo.delete(p)
    this.inodes.delete(id)
  }

  // membership 观测是替换语义。
  setMembers(group, members) {
    this.groups.set(group, new Set(members))
  }
}
