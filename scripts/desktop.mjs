import { existsSync, mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { delimiter, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('..', import.meta.url))
const temporaryDirectory = resolve(project, '.tooling/tmp')
mkdirSync(temporaryDirectory, { recursive: true })
const windows = process.platform === 'win32'
const env = { ...process.env, TMPDIR: temporaryDirectory, TMP: temporaryDirectory, TEMP: temporaryDirectory }
const localCargo = resolve(project, '.tooling/cargo')
if (existsSync(resolve(localCargo, windows ? 'bin/cargo.exe' : 'bin/cargo'))) {
  env.CARGO_HOME = localCargo
  env.RUSTUP_HOME = resolve(project, '.tooling/rustup')
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
  env[key] = [resolve(localCargo, 'bin'), env[key]].filter(Boolean).join(delimiter)
}

const [action, ...options] = process.argv.slice(2)
if (action === 'build' && !options.includes('--bundles')) options.push('--bundles', windows ? 'nsis' : 'app')
if (action !== 'build') mkdirSync(resolve(project, 'src-tauri/resources/mcp-ssh-server'), {recursive:true})
const child = action === 'test' || action === 'helper'
  ? spawn('cargo', [action === 'test' ? 'test' : 'build', '--manifest-path', 'src-tauri/Cargo.toml', ...options], { cwd: project, env, stdio: 'inherit' })
  : spawn(process.execPath, [resolve(project, 'node_modules/@tauri-apps/cli/tauri.js'), action, ...options], { cwd: project, env, stdio: 'inherit' })

child.on('error', error => {
  console.error(error.message)
  process.exitCode = 1
})
child.on('exit', code => { process.exitCode = code ?? 1 })
