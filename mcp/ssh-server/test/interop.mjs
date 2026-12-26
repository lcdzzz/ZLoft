import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { encryptBookPayload } from './fixture.mjs'
import { loadPasswordBook } from '../dist/store.js'
const root = process.argv[2]
const file = path.join(root, 'password-book.local.json')
const plain = JSON.parse(fs.readFileSync(path.join(root, 'sample.json'), 'utf8'))
for (const version of ['old', 'new']) {
  fs.copyFileSync(path.join(root, 'rust-' + version), file)
  assert.deepEqual(loadPasswordBook(root).entries, plain.entries)
  const aad = version === 'old' ? 'znote-password-book-v2' : 'zloft-password-book-v2'
  fs.writeFileSync(
    path.join(root, 'ts-' + version),
    JSON.stringify(encryptBookPayload(JSON.stringify(plain), root, aad)),
  )
}
