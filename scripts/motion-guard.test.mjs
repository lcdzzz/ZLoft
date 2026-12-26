import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const root = path.resolve(import.meta.dirname, '..')
const styles = readFileSync(path.join(root, 'src/styles.css'), 'utf8')
const themesCss = readFileSync(path.join(root, 'src/themes.css'), 'utf8')
const indexHtml = readFileSync(path.join(root, 'index.html'), 'utf8')

test('motion tokens are defined in themes.css', () => {
  for (const token of [
    '--dur-instant',
    '--dur-fast',
    '--dur-base',
    '--dur-panel',
    '--dur-ambient',
    '--ease-out',
    '--ease-in',
    '--ease-press',
    '--ease-pop',
  ]) {
    assert.ok(themesCss.includes(token), `Missing motion token ${token} in src/themes.css`)
  }
})

test('styles.css avoids layout-thrashing or muddy transitions (height, filter, all) and global bare button transition', () => {
  const transitionDecls = [...styles.matchAll(/transition\s*:([^;]+);/g)].map(match => match[1])
  assert.ok(transitionDecls.length > 10, 'Expected explicit semantic transitions in src/styles.css')
  for (const decl of transitionDecls) {
    assert.doesNotMatch(decl, /\bheight\b/, `Disallowed height transition: ${decl}`)
    assert.doesNotMatch(decl, /\bfilter\b/, `Disallowed filter transition: ${decl}`)
    assert.doesNotMatch(decl, /\ball\b/, `Disallowed all transition: ${decl}`)
  }

  // Ensure width transition is strictly isolated to the absolute .sliding-pill element.
  const widthTransitions = transitionDecls.filter(decl => /\bwidth\b/.test(decl))
  assert.equal(widthTransitions.length, 1, `Expected width transition only on .sliding-pill, found: ${widthTransitions.join(' | ')}`)

  // Bare `button { ... }` block must not carry a blanket transition.
  const bareButtonBlock = styles.match(/^button\s*\{[^}]*\}/m)?.[0] ?? ''
  assert.doesNotMatch(bareButtonBlock, /transition\s*:/, 'Bare button selector must not define a blanket transition')
})

test('row-menu and theme-check do not use hard-cut visibility: hidden', () => {
  const rowMenuBlock = styles.match(/\.row-menu\s*\{[^}]*\}/)?.[0] ?? ''
  const themeCheckBlock = styles.match(/\.theme-check\s*\{[^}]*\}/)?.[0] ?? ''
  assert.doesNotMatch(rowMenuBlock, /visibility\s*:\s*hidden/, '.row-menu should fade via opacity instead of visibility: hidden')
  assert.doesNotMatch(themeCheckBlock, /visibility\s*:\s*hidden/, '.theme-check should pop via opacity/transform instead of visibility: hidden')
})

test('prefers-reduced-motion covers animations, transitions, and JS smooth scrolling', () => {
  assert.match(styles, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  assert.match(styles, /transition-duration:\s*0\.01ms\s*!important/)

  const srcDir = path.join(root, 'src')
  for (const file of readdirSync(srcDir)) {
    if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
    if (file === 'motion.ts') continue
    const content = readFileSync(path.join(srcDir, file), 'utf8')
    assert.doesNotMatch(
      content,
      /behavior\s*:\s*['"]smooth['"]/,
      `${file} must use scrollBehavior() instead of hardcoded behavior: 'smooth'`,
    )
  }
})

test('cold-start dark theme bootstrap script is loaded before app bundle', () => {
  const initScript = readFileSync(path.join(root, 'public/theme-init.js'), 'utf8')
  assert.match(initScript, /zloft\.theme/)
  assert.match(indexHtml, /<script\s+src="\/theme-init\.js"><\/script>/)
})

test('cold-start theme prefers current and falls back to legacy',async()=>{
  const vm=await import('node:vm')
  const code=readFileSync(path.join(root,'public/theme-init.js'),'utf8')
  for(const current of [undefined,'cloud']){
    const doc={documentElement:{dataset:{},style:{}},querySelector:()=>null}
    const data={'zloft.theme':current,'znote.theme':'obsidian'}
    vm.runInNewContext(code,{document:doc,window:{localStorage:{getItem:key=>data[key]}}})
    assert.equal(doc.documentElement.dataset.theme,current??'obsidian')
  }
})
test('all nine keys import before mount, never overwrite, fail without confirmation',async()=>{
  const {createServer}=await import('vite')
  const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true},server:{middlewareMode:true,hmr:false,ws:false}})
  try {
    const {importPreferences}=await vite.ssrLoadModule('/src/preferences.ts')
    const entries=Object.fromEntries(['theme','season','sidebarWidth','pinnedWorkspaces','noteFormatBar','pdf.page:/a.pdf','workspace.v1:/docs','text-wrap','text-zoom'].map(k=>['znote.'+k,k]))
    let count=0
    const values=new Map([['zloft.theme','night']])
    const storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v)}
    const confirm=async()=>{count++}
    await assert.rejects(importPreferences(async()=>entries,confirm,{...storage,setItem:()=>{throw new Error('quota')}}))
    await assert.rejects(importPreferences(async()=>({'znote.secret':'bad'}),confirm,storage))
    assert.equal(count,0)
    await importPreferences(async()=>entries,confirm,storage)
    assert.equal(count,1)
    assert.equal(values.size,9)
    assert.equal(values.get('zloft.theme'),'night')
    assert(values.has('zloft.workspace.v1:/docs'))
    const main=readFileSync(path.join(root,'src/main.tsx'),'utf8')
    assert(main.indexOf('await importPreferences(')<main.indexOf('applyDocumentTheme(readTheme())'))
  } finally {await vite.close()}
})
