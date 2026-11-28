import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'

test("多个路径引用同 inode，来源修订与复制回执观测不同", async () => {
  const input = await readFeed()
  assert.equal(new Set(input.files.slice(0, 2).map(row => row[1])).size, 1)
  assert.notEqual(input.receipts.find(row => row[1] === 'file-revision').at(-1), input.receipts.find(row => row[1] === 'copy-return').at(-1))
  assert.equal(input.dirs.find(row => row[0] === '/new')[3].group, 'rw')
})
