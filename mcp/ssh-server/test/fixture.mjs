import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function encryptBookPayload(plain, root, aad = 'zloft-password-book-v2') {
  const keyPath = path.join(root, '.vault.key')
  if (!fs.existsSync(keyPath)) fs.writeFileSync(keyPath, crypto.randomBytes(32).toString('hex'), { mode: 0o600 })
  const key = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'hex')
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(Buffer.from(aad))
  const ciphertext = Buffer.concat([c.update(plain), c.final()]).toString('base64')
  return {
    version: 2,
    cipher: 'aes-256-gcm',
    keyStorage: 'keyfile',
    updatedAt: '123',
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    ciphertext,
  }
}
