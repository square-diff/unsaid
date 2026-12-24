import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readZip, writeZip } from '../src/engine/zip.ts'

const enc = (s: string) => new TextEncoder().encode(s)
const files = new Map([['[Content_Types].xml', enc('<a/>')], ['dir/ünï.bin', new Uint8Array(100_000).fill(7)], ['empty', new Uint8Array(0)]])

test('round trip keeps order, names and bytes; output is deterministic', async () => {
  const zip = await writeZip(files)
  const back = await readZip(zip)
  assert.deepEqual([...back.keys()], [...files.keys()])
  for (const [n, d] of files) assert.deepEqual(back.get(n), d)
  assert.deepEqual(await writeZip(files), zip)
})

const patch = async (change: (z: Uint8Array<ArrayBuffer>, v: DataView, cd: number) => void) => {
  const zip = await writeZip(new Map([['aa', enc('hello hello hello')], ['bb', enc('x')]]))
  const v = new DataView(zip.buffer)
  change(zip, v, v.getUint32(zip.length - 6, true))
  return readZip(zip)
}

test('rejects hostile and corrupt archives with readable errors', async () => {
  await assert.rejects(readZip(enc('not a zip at all, sorry')), /damaged/)
  await assert.rejects(readZip(new Uint8Array(0)), /damaged/)
  await assert.rejects(patch((_, v, cd) => v.setUint16(cd + 8, 1, true)), /encrypted/)
  await assert.rejects(patch((_, v, cd) => v.setUint32(cd + 16, 1, true)), /damaged/)
  await assert.rejects(patch((_, v, cd) => v.setUint32(cd + 24, 3, true)), /damaged/)
  await assert.rejects(patch((_, v, cd) => v.setUint32(cd + 24, 600 * 1024 * 1024, true)), /500 MB/)
  await assert.rejects(patch((z) => z.set(enc("aa"), z.length - 24)), /same name/)
  await assert.rejects(patch((z, v) => v.setUint16(z.length - 12, 0xffff, true)), /multi-disk|zip64/)
  await assert.rejects(readZip(await writeZip(new Map([['../x', enc('1')]]))), /unsafe/)
  await assert.rejects(readZip(await writeZip(new Map(Array.from({ length: 10_001 }, (_, i) => [String(i), enc('')])))), /too many/)
})
