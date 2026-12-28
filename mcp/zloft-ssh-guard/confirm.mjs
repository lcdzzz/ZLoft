import { spawnSync } from 'node:child_process'
import path from 'node:path'

// The program is constant; all untrusted text travels as argv or environment data.
export const appleScript = `on run argv
  activate
  set res to display dialog (item 2 of argv) with title (item 1 of argv) buttons {"拒绝", "确认执行"} default button "拒绝" cancel button "拒绝" with icon caution giving up after (item 3 of argv as integer)
  if gave up of res then return "TIMEOUT"
  if button returned of res is "确认执行" then return "CONFIRMED"
  return "REJECTED"
end run`
export const windowsScript = `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$f = New-Object System.Windows.Forms.Form
$f.Text = 'ZLoft SSH 安检确认'; $f.Width = 720; $f.Height = 550; $f.StartPosition = 'CenterScreen'; $f.TopMost = $true
$icon = New-Object System.Windows.Forms.PictureBox; $icon.Image = [System.Drawing.SystemIcons]::Warning.ToBitmap(); $icon.SetBounds(12,12,32,32); $f.Controls.Add($icon)
$t = New-Object System.Windows.Forms.TextBox; $t.Multiline = $true; $t.ReadOnly = $true; $t.ScrollBars = 'Both'; $t.WordWrap = $true; $t.SetBounds(52,12,635,435); $t.Anchor = 'Top,Bottom,Left,Right'; $t.Text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:ZLOFT_DIALOG_TEXT)); $f.Controls.Add($t)
$no = New-Object System.Windows.Forms.Button; $no.Text = '拒绝'; $no.SetBounds(490,460,90,30); $no.Anchor = 'Bottom,Right'; $no.DialogResult = [System.Windows.Forms.DialogResult]::Cancel; $f.Controls.Add($no)
$yes = New-Object System.Windows.Forms.Button; $yes.Text = '确认执行'; $yes.SetBounds(590,460,97,30); $yes.Anchor = 'Bottom,Right'; $yes.DialogResult = [System.Windows.Forms.DialogResult]::OK; $f.Controls.Add($yes)
$f.AcceptButton = $no; $f.CancelButton = $no
$timer = New-Object System.Windows.Forms.Timer; $timer.Interval = ([int]$env:ZLOFT_DIALOG_SECONDS * 1000); $timer.Add_Tick({ $timer.Stop(); $f.Tag = 'timeout'; $f.Close() }); $timer.Start()
$f.Add_Shown({ $no.Focus() })
$result = $f.ShowDialog(); $timer.Stop()
if ($f.Tag -eq 'timeout') { [Console]::Write('TIMEOUT') } elseif ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write('CONFIRMED') } else { [Console]::Write('REJECTED') }
$f.Dispose()`

export function environmentError(env = process.env, platform = process.platform) {
  if (env.ZLOFT_GUARD_HARD_DENY === '1') return 'hard_deny'
  if (env.ZLOFT_GUARD_NONINTERACTIVE === '1' || /^(true|1)$/i.test(env.CI || '') || env.SSH_CONNECTION || env.SSH_TTY) return 'noninteractive'
  if (platform !== 'darwin' && platform !== 'win32') return 'noninteractive'
  return null
}
export function dialogSpec(preview, env = process.env, platform = process.platform) {
  const raw = env.ZLOFT_GUARD_DIALOG_TIMEOUT_SEC
  // Hook timeout is 120 seconds; leave time for audit and process cleanup.
  const seconds = raw === undefined ? 90 : Number(raw)
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 110) throw Error('无效弹窗超时')
  const content = preview.slice(0, 3500)
  if (platform === 'darwin') return { command: '/usr/bin/osascript', args: ['-e', appleScript, '--', 'ZLoft SSH 安检确认', content, String(seconds)], options: { encoding: 'utf8', timeout: (seconds + 5) * 1000 } }
  if (platform === 'win32') return { command: path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(windowsScript, 'utf16le').toString('base64')], options: { encoding: 'utf8', timeout: (seconds + 5) * 1000, windowsHide: true, env: { ...env, ZLOFT_DIALOG_TEXT: Buffer.from(content.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64'), ZLOFT_DIALOG_SECONDS: String(seconds) } } }
  throw Error('不支持的桌面平台')
}
export function confirm(preview, { env = process.env, platform = process.platform, execute = spawnSync } = {}) {
  const blocked = environmentError(env, platform)
  if (blocked) return blocked
  try {
    const spec = dialogSpec(preview, env, platform)
    const result = execute(spec.command, spec.args, spec.options)
    if (result.error?.code === 'ETIMEDOUT') return 'timeout'
    if (result.error || result.signal) return 'dialog_error'
    if (result.status !== 0) {
      if (platform === 'darwin' && /\(-128\)\s*$/.test(result.stderr || '')) return 'user_rejected'
      return 'dialog_error'
    }
    const output = result.stdout?.trim()
    if (output === 'CONFIRMED') return 'confirmed'
    if (output === 'TIMEOUT') return 'timeout'
    if (output === 'REJECTED') return 'user_rejected'
    return 'dialog_error'
  } catch { return 'dialog_error' }
}
