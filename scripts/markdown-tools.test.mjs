import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createServer } from 'vite'

const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, hmr: false, ws: false } })
after(() => vite.close())
const {
  requiresSource,
  literalMatches,
  countMarkdownWords,
  splitProtectedFrontmatter,
  joinProtectedFrontmatter,
} = await vite.ssrLoadModule('/src/markdownTools.ts')
const { getSelectedChunks, countWordChunks } = await vite.ssrLoadModule('/src/textMetrics.ts')
const { isMermaidLanguage, isMermaidFile, renderMermaid, formatMermaidError, clearMermaidCache } = await vite.ssrLoadModule('/src/mermaidRender.ts')
const { parseCalloutHeader, isPasteableUrl, TyporaHighlight } = await vite.ssrLoadModule('/src/typoraExtensions.ts')
const { MarkdownManager } = await import('@tiptap/markdown')
const { default: StarterKit } = await import('@tiptap/starter-kit')

test('unsupported HTML, front matter and reference definitions keep source editing', () => {
  for (const document of [
    '行内 <u><span style="color: red">资料</span></u>。',
    '行内 ==<span style="color: red">高亮资料</span>==。',
    '行内 <u class="original">资料</u>。',
    '行内 <u>缺少闭合。',
    '行内 <u><u>嵌套</u></u>。',
    '行内 <span style="color: red">资料</span>。',
    '---\ntitle: 最新记录\n---\n\n## 正文',
    '[手册][guide]\n\n[guide]: ./guide.md',
    '[^1]: 参考内容。',
    '> 内嵌 <kbd>⌘</kbd>。',
  ]) assert.equal(requiresSource(document), true, document)
})

test('code examples and ordinary links still use the visual editor', () => {
  for (const document of [
    '行内 <u>下划线</u>。',
    '行内 **<u>下划线</u>**。',
    '行内 ==重点高亮== 与 ==<u>高亮下划线</u>==。',
    '> [!NOTE]\n> 这是一条提示块。',
    '| 一列 |\n| --- |\n| <u>表格内容</u> |',
    '样例 `<u>内容</u>`。',
    '```html\n<u>下划线</u>\n```',
    '```mermaid\nflowchart TD\n  A["第一行<br/>第二行"] --> B[完成]\n```',
    '```md\n[guide]: ./guide.md\n```',
    '<https://example.org>',
    '## 写在前面\n\n[手册](./guide.md)',
    '| 项目 |\n| --- |\n| 第一行<br>第二行 |',
  ]) assert.equal(requiresSource(document), false, document)
})

test('literal search preserves source offsets and treats regex punctuation as text', () => {
  assert.deepEqual(literalMatches('İ 关键词 关键词', '关键词'), [{ from: 2, to: 5 }, { from: 6, to: 9 }])
  assert.deepEqual(literalMatches('a+b A+B stuff', 'a+b'), [{ from: 0, to: 3 }, { from: 4, to: 7 }])
})

test('word count follows visible Markdown text across formats and scripts', () => {
  const document = [
    '---', 'title: ignored metadata', '---', '', '# 标题', '',
    '中文 hello-world 42。', '', '[引用][ref] 和 **<u>重点</u>**。', '',
    '| 表 |', '| --- |', '| one<br>two |', '',
    '[ref]: https://example.com/long-link',
  ].join('\n')
  assert.equal(countMarkdownWords(document), 15)
  assert.equal(countMarkdownWords(''), 0)
})

test('selection word count aggregates non-empty ranges and ignores empty cursor', () => {
  const doc = '你好 world，测试 123。'
  const sliceDoc = (from, to) => doc.slice(from, to)
  assert.equal(getSelectedChunks({ selection: { ranges: [{ empty: true, from: 2, to: 2 }] }, sliceDoc }), undefined)
  assert.equal(countWordChunks(undefined), undefined)
  const chunks = getSelectedChunks({
    selection: { ranges: [{ empty: false, from: 0, to: 8 }, { empty: false, from: 9, to: 15 }] },
    sliceDoc,
  })
  assert.deepEqual(chunks, ['你好 world', '测试 123'])
  assert.equal(countWordChunks(chunks), 6)
  assert.equal(countWordChunks(chunks, countMarkdownWords), 6)
})

test('mermaid language and standalone file detection match expected inputs', () => {
  for (const lang of ['mermaid', 'Mermaid', ' mermaid ', 'mmd', 'mermaid theme=dark']) {
    assert.equal(isMermaidLanguage(lang), true, lang)
  }
  for (const lang of ['', null, undefined, 'markdown', 'javascript', 'sql']) {
    assert.equal(isMermaidLanguage(lang), false, String(lang))
  }
  assert.equal(isMermaidFile('diagram.mmd'), true)
  assert.equal(isMermaidFile('docs/arch.MERMAID'), true)
  assert.equal(isMermaidFile('notes.md'), false)
})

test('mermaid renderer parses diagrams across light and dark themes and reports syntax errors', async () => {
  clearMermaidCache()
  const flowchart = await renderMermaid('flowchart TD\n  A[开始] --> B{判断}\n  B -->|是| C[结束]', 'cloud')
  assert.equal(flowchart.diagramType, 'flowchart-v2')
  assert.match(flowchart.svg, /^<svg\b/)
  assert.ok(flowchart.width > 0 && flowchart.height > 0)

  const sequence = await renderMermaid('sequenceDiagram\n  用户->>ZLoft: 打开笔记\n  ZLoft-->>用户: 渲染 Mermaid', 'obsidian')
  assert.equal(sequence.diagramType, 'sequence')
  assert.match(sequence.svg, /^<svg\b/)

  await assert.rejects(
    () => renderMermaid('flowchart TD\n  A --> -->', 'cloud'),
    error => {
      const message = formatMermaidError(error)
      assert.ok(message.length > 0)
      return true
    },
  )
})

test('typora highlight round-trips markdown and counts visible words accurately', () => {
  const manager = new MarkdownManager({ extensions: [StarterKit, TyporaHighlight] })
  const source = '这是 ==重点高亮== 和 `==代码不变==`。'
  const json = manager.parse(source)
  const serialized = manager.serialize(json)
  assert.equal(serialized, source)
  assert.equal(countMarkdownWords('中文 ==重点== 词语'), 6)
})

test('typora callout header parser and pasteable URL check behave as expected', () => {
  assert.deepEqual(parseCalloutHeader('[!NOTE]'), { kind: 'note', markerLength: 7 })
  assert.deepEqual(parseCalloutHeader('[!warning] 注意事项'), { kind: 'warning', markerLength: 10 })
  assert.deepEqual(parseCalloutHeader('[!TIP]\n小技巧'), { kind: 'tip', markerLength: 6 })
  assert.equal(parseCalloutHeader('[!UNKNOWN] 忽略'), null)
  assert.equal(parseCalloutHeader('普通引用文本'), null)

  assert.equal(isPasteableUrl('https://github.com/lcdzzz/ZLoft'), true)
  assert.equal(isPasteableUrl('http://localhost:1420/test?a=1#b'), true)
  assert.equal(isPasteableUrl('not a url'), false)
  assert.equal(isPasteableUrl('javascript:alert(1)'), false)
})

test('protected frontmatter splits cleanly and round-trips server manifests without mutation', () => {
  const manifest = '---\nid: pve-scm\nhost: 192.168.10.110\n---\n\n# scm\n\n正文内容\n'
  const split = splitProtectedFrontmatter(manifest)
  assert.ok(split)
  assert.equal(split.prefix, '---\nid: pve-scm\nhost: 192.168.10.110\n---\n\n')
  assert.equal(split.body, '# scm\n\n正文内容\n')
  assert.equal(joinProtectedFrontmatter(split.prefix, split.body), manifest)
  assert.equal(joinProtectedFrontmatter(split.prefix, '# 更新后\n'), '---\nid: pve-scm\nhost: 192.168.10.110\n---\n\n# 更新后\n')

  const bomManifest = '\uFEFF---\nid: bom\nhost: 10.0.0.1\n---\n# Title\n'
  const bomSplit = splitProtectedFrontmatter(bomManifest)
  assert.ok(bomSplit)
  assert.equal(bomSplit.body, '# Title\n')
  assert.equal(joinProtectedFrontmatter(bomSplit.prefix, bomSplit.body), bomManifest)

  assert.equal(splitProtectedFrontmatter('2·---\nid: pve-scm\nhost: 192.168.10.110\n---\n'), null)
  assert.equal(splitProtectedFrontmatter('# 没有头部\n'), null)
})

test('platform shortcut labels and Windows workspace paths', async () => {
  const { shortcut } = await vite.ssrLoadModule('/src/platform.ts')
  const { nameOf, parentOf } = await vite.ssrLoadModule('/src/api.ts')
  assert.equal(shortcut('⌘⇧F / ⌘⌥T', false), 'Ctrl+Shift+F / Ctrl+Alt+T')
  assert.equal(shortcut('⌘⇧F / ⌘⌥T', true), '⌘⇧F / ⌘⌥T')
  assert.equal(nameOf('D:\\文档\\Project One'), 'Project One')
  assert.equal(parentOf('D:\\文档\\Project One/file.md'), 'D:\\文档\\Project One')
})
