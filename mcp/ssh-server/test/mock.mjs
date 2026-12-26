import crypto from 'node:crypto'
import net from 'node:net'
import ssh2 from 'ssh2'
const { Server: SshServer, utils: sshUtils } = ssh2
export function generateTestHostKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })
}

export function generateTestClientEd25519Key(passphrase) {
  const opts = passphrase ? { passphrase, cipher: 'aes256-ctr' } : undefined
  const pair = sshUtils.generateKeyPairSync('ed25519', opts)
  return { privateKey: pair.private, publicKey: pair.public }
}

export async function startMockSshServer(options) {
  const hostKey = options.hostKeyPem
  let connectionCount = 0
  let closing = false

  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    connectionCount += 1
    client.on('error', (err) => {
      if (['ECONNRESET', 'ECONNABORTED', 'EPIPE'].includes(err.code)) return
      throw err
    })
    client.on('authentication', (ctx) => {
      if (options.acceptPassword && ctx.method === 'password') {
        if (ctx.username === options.username && ctx.password === options.acceptPassword) {
          return ctx.accept()
        }
      }
      if (options.acceptPublicKey && ctx.method === 'publickey') {
        const parsed = sshUtils.parseKey(options.acceptPublicKey)
        if (!Array.isArray(parsed) && !(parsed instanceof Error)) {
          const pub = parsed.getPublicSSH()
          if (ctx.key.algo === parsed.type && Buffer.compare(ctx.key.data, pub) === 0) {
            if (ctx.signature) {
              if (parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) {
                return ctx.accept()
              }
            } else {
              return ctx.accept()
            }
          }
        }
      }
      ctx.reject(['password', 'publickey'])
    })

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec()
          const cmd = info.command
          if (cmd.includes('__SLOW_JOB__')) {
            stream.write('step-1\n')
            const t1 = setTimeout(() => {
              if (!stream.destroyed) stream.write('step-2\n')
            }, 80)
            const t2 = setTimeout(() => {
              if (!stream.destroyed) {
                stream.write('step-done\n')
                stream.exit(0)
                stream.end()
              }
            }, 180)
            stream.on('close', () => {
              clearTimeout(t1)
              clearTimeout(t2)
            })
            return
          }
          if (cmd.includes('__NEVER_ENDS__')) {
            stream.write('running...\n')
            stream.on('signal', () => {
              stream.exit(143)
              stream.end()
            })
            return
          }
          stream.write(`OUT:${options.label ?? 'srv'}:${cmd}`)
          stream.stderr.write(`ERR:${options.label ?? 'srv'}`)
          stream.exit(0)
          stream.end()
        })
      })

      if (options.allowForward) {
        client.on('tcpip', (acceptTcpip, rejectTcpip, info) => {
          const upstream = net.connect(info.destPort, info.destIP, () => {
            const channel = acceptTcpip()
            channel.pipe(upstream).pipe(channel)
            upstream.on('error', () => channel.close())
            channel.on('error', () => upstream.destroy())
            channel.on('close', () => upstream.destroy())
          })
          upstream.on('error', () => rejectTcpip())
        })
      }
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  return {
    port: addr.port,
    getConnectionCount: () => connectionCount,
    beginClose: () => {
      closing = true
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
