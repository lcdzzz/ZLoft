import { isWindows } from './platform'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { importPreferences } from './preferences'
import { createRoot } from 'react-dom/client'
import App from './App'
import { initVisibilityMotionPause } from './motion'
import { applyDocumentTheme, readSeason, readTheme, resolveSeason } from './themes'
import './themes.css'
import './styles.css'

async function start() {
  if (isWindows) document.documentElement.dataset.platform = 'windows'
  if (isTauri()) {
    await importPreferences(
      () => invoke('read_legacy_settings'),
      () => invoke('confirm_legacy_settings'),
      window.localStorage,
    )
  }
  applyDocumentTheme(readTheme())
  document.documentElement.dataset.season = resolveSeason(readSeason())
  initVisibilityMotionPause()
  createRoot(document.getElementById('root')!).render(<App />)
}

void start().catch(() => {
  document.getElementById('root')!.textContent = '启动配置导入失败，已停止写入默认配置。请检查导入文件与存储权限后重试。'
})
