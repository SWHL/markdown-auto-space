import { describe, expect, it, vi } from 'vitest'
import {
  applyDigitUnitSpace,
  applyNoSpaceAroundCjkPunct,
  applyTightDegreePercent,
  getLineViolations,
  getMarkdownSpaceViolations,
  getSkippedLineIndices,
  processMarkdownContent,
  shouldSkipLine,
} from '../src/markdownSpace'
import { DEFAULT_FILE_EXTENSIONS, DEFAULT_MARKDOWN_SPACE_RULES, MANUAL_SAVE_REASON, MARKDOWN_SPACE_PRESET_RULES, RULES_DOC_BASE_URL, getRuleDocUrl, normalizeRules, shouldRunFormatOnSave } from '../src/type'
import type { MarkdownSpaceRulesType } from '../src/type'
import { getMarkdownAutoSpaceChangeCount, getMarkdownAutoSpaceConfig, getMarkdownAutoSpaceDiagnostics, getMarkdownAutoSpaceEdits, getMarkdownAutoSpaceRuleHitCounts, isExcluded, shouldProcessFile } from '../src/utils'

const vscodeMock = vi.hoisted(() => ({
  fileExtensions: ['.md'] as string[],
  exclude: [] as string[],
  units: undefined as Record<string, unknown> | undefined,
  preset: 'default' as string,
  formatProviderEnabled: false,
  workspaceFolder: undefined as { name: string, uri: { path: string } } | undefined,
  match: vi.fn(() => 0),
}))

vi.mock('vscode', () => {
  class Range {
    start: { line: number, character: number }
    end: { line: number, character: number }

    constructor(start: { line: number, character: number }, end: { line: number, character: number }) {
      this.start = start
      this.end = end
    }
  }

  class TextEdit {
    range: Range
    newText: string

    constructor(range: Range, newText: string) {
      this.range = range
      this.newText = newText
    }

    static replace(range: Range, newText: string) {
      return new TextEdit(range, newText)
    }
  }

  class RelativePattern {
    constructor(public base: unknown, public pattern: string) { }
  }

  return {
    Diagnostic: class { },
    DiagnosticSeverity: { Information: 1 },
    Range,
    RelativePattern,
    TextEdit,
    Uri: { parse: (value: string) => value },
    window: { activeTextEditor: undefined },
    languages: { match: vscodeMock.match },
    workspace: {
      getWorkspaceFolder: () => vscodeMock.workspaceFolder,
      getConfiguration: () => ({
        get: (key: string) => {
          if (key === 'formatOnSave')
            return true
          if (key === 'formatProvider.enable')
            return vscodeMock.formatProviderEnabled
          if (key === 'rules')
            return undefined
          if (key === 'preset')
            return vscodeMock.preset
          if (key === 'diagnostics.enable')
            return true
          if (key === 'exclude')
            return vscodeMock.exclude
          if (key === 'fileExtensions')
            return vscodeMock.fileExtensions
          if (key === 'units')
            return vscodeMock.units
          return undefined
        },
      }),
    },
  }
})

/** 单条用例: [用例描述, 输入, 期望输出]（描述放首位便于 it.each 显示测试名） */
type CaseRow = [description: string, input: string, expected: string]

/** 构造最小化的 TextDocument mock，供 utils 层单测使用。 */
function createMockDocument(text: string, languageId = 'markdown', uri = { scheme: 'file', path: '/workspace/docs/readme.md' }) {
  const lines = text.split('\n')
  const lineOffsets: number[] = []
  let offset = 0
  for (const line of lines) {
    lineOffsets.push(offset)
    offset += line.length + 1
  }

  return {
    languageId,
    uri,
    lineCount: lines.length,
    offsetAt(position: { line: number, character: number }) {
      return lineOffsets[position.line]! + position.character
    },
    getText(range?: { start: { line: number, character: number }, end: { line: number, character: number } }) {
      if (!range)
        return text
      const startOffset = lineOffsets[range.start.line]! + range.start.character
      const endOffset = lineOffsets[range.end.line]! + range.end.character
      return text.slice(startOffset, endOffset)
    },
    lineAt(line: number) {
      const lineText = lines[line]!.replace(/\r$/, '')
      const start = {
        line,
        character: 0,
        translate(lineDelta: number, characterDelta: number) {
          return { line: line + lineDelta, character: characterDelta }
        },
      }
      return {
        text: lineText,
        range: {
          start,
          end: { line, character: lineText.length },
        },
      }
    },
    positionAt(offset: number) {
      let line = 0
      while (line + 1 < lineOffsets.length && lineOffsets[line + 1]! <= offset)
        line += 1
      return { line, character: Math.min(offset - lineOffsets[line]!, lines[line]!.replace(/\r$/, '').length) }
    },
  } as Parameters<typeof getMarkdownAutoSpaceEdits>[0]
}

/** Apply edits against original offsets, as VS Code does for a single batch. */
function applyEdits(text: string, document: ReturnType<typeof createMockDocument>, edits: ReturnType<typeof getMarkdownAutoSpaceEdits>) {
  return [...(edits ?? [])].reverse().reduce((result, edit) => {
    const start = document.offsetAt(edit.range.start)
    const end = document.offsetAt(edit.range.end)
    return result.slice(0, start) + edit.newText + result.slice(end)
  }, text)
}

// ---------------------------------------------------------------------------
// 所有测试用例（统一放在文件开头）
// ---------------------------------------------------------------------------

/** 来自 test_mdspacing.py 的用例 */
const TEST_MDSPACING_CASES: CaseRow[] = [
  ['中英文之间添加空格', 'RapidOCR是一款开源OCR工具', 'RapidOCR 是一款开源 OCR 工具'],
  ['字母数字组合后跟中文', 'Python3以上版本', 'Python3 以上版本'],
  ['反引号包裹的代码', '使用`rapidocr`库', '使用 `rapidocr` 库'],
  ['已有空格的不重复添加', '已经有 空格 的文本', '已经有 空格 的文本'],
  ['版本号不拆开', '版本v3.6.0更新', '版本 v3.6.0 更新'],
  ['英文逗号分隔', '支持Python,Java和C++语言', '支持 Python,Java 和 C++ 语言'],
  ['数字两侧加空格', '价格100元', '价格 100 元'],
  ['句号前不加空格', 'RapidOCR。这是句号', 'RapidOCR。这是句号'],
  ['括号内的英文', '测试(test)内容', '测试 (test) 内容'],
  ['英文间顿号改为逗号', '支持Python、Java、C++', '支持 Python, Java, C++'],
  ['反引号后跟中文', '`code`块测试', '`code` 块测试'],
  ['中文后跟反引号', '测试`code`块', '测试 `code` 块'],
  ['反引号内斜杠不加空格', '使用`release/v3.0`库', '使用 `release/v3.0` 库'],
  ['反引号内路径不加空格', '见`path/to/file`说明', '见 `path/to/file` 说明'],
  ['小数版本号', '版本3.14.159发布', '版本 3.14.159 发布'],
  ['紧凑的版本号', 'RapidOCRv3版本', 'RapidOCRv3 版本'],
  ['年份', '在2024年发布', '在 2024 年发布'],
  ['百分号', '超过90%的准确率', '超过 90% 的准确率'],
  ['C++语言', '使用C++开发', '使用 C++ 开发'],
  ['带点号的版本', 'Python3.6以上', 'Python3.6 以上'],
  ['多个语言用顿号', '支持C++、Java、Python语言', '支持 C++, Java, Python 语言'],
  ['URL左侧加空格', '访问https://github.com/RapidAI/RapidOCR项目', '访问 https://github.com/RapidAI/RapidOCR 项目'],
  ['Markdown链接文本加空格', '查看[RapidOCR文档](https://rapidai.github.io/RapidOCRDocs)', '查看 [RapidOCR 文档](https://rapidai.github.io/RapidOCRDocs)'],
  ['链接[]内中英文混排英文左右加空格', '[配置自动移除未使用的import](https://stackoverflow.com/questions/53352135/is-there-a-way-to-remove-unused-imports-for-python-in-vs-code)', '[配置自动移除未使用的 import](https://stackoverflow.com/questions/53352135/is-there-a-way-to-remove-unused-imports-for-python-in-vs-code)'],
  ['URL左右都要加空格', '网址http://example.com/test后续内容', '网址 http://example.com/test 后续内容'],
  ['URL左右都加空格', '项目地址https://github.com/RapidAI/RapidOCR欢迎访问', '项目地址 https://github.com/RapidAI/RapidOCR 欢迎访问'],
  ['粗体左右加空格', '这是**重要内容**说明', '这是 **重要内容** 说明'],
  ['粗体内英文两侧加空格', '使用**RapidOCR**工具', '使用 **RapidOCR** 工具'],
  ['粗体内版本号两侧加空格', '版本**v3.6.0**更新', '版本 **v3.6.0** 更新'],
  ['反引号内粗体语法不替换为占位符', '4. **粗体标记** `**text**` - 整体保护', '4. **粗体标记** `**text**` - 整体保护'],
  ['斜杠左右加空格', '构建/工具等', '构建 / 工具等'],
  ['英文斜杠两侧均为英文不加空格', 'CPU/GPU切换', 'CPU/GPU 切换'],
  ['中文斜杠加空格', '前端/后端开发', '前端 / 后端开发'],
  ['英文斜杠后跟中文仅右侧加空格', 'Python/Java语言', 'Python/Java 语言'],
  ['字母斜杠两侧英文不加空格', '测试A/B方案', '测试 A/B 方案'],
  ['release 分支名不加空格', '切换到release/v3.0分支', '切换到 release/v3.0 分支'],
  ['HTML 闭合标签', '</div>', '</div>'],
  ['HTML 链接闭合标签', '</a>', '</a>'],
  ['HTML 开始标签', '<div>', '<div>'],
  ['HTML 带属性标签', '<a href="test">', '<a href="test">'],
  ['HTML 标签后跟中文', '</div>这是文本', '</div> 这是文本'],
  ['中文后跟 HTML 标签', '文本</div>', '文本 </div>'],
  ['HTML 自闭合标签', '<img src="test.png">', '<img src="test.png">'],
  ['HTML 标签内包含 URL', '<a href="https://example.com">链接</a>', '<a href="https://example.com"> 链接 </a>'],
]

/** 中英文、多行、引号/括号、代码、Markdown 等用例 */
const PROCESS_MARKDOWN_CASES: CaseRow[] = [
  ['中英文 1', ' 你好Hello World，这是一个test', ' 你好 Hello World，这是一个 test'],
  ['中英文 2', ' 你好Hello World这也是一个test', ' 你好 Hello World 这也是一个 test'],
  ['多行 1', ' 你好Hello World，这是一个test\n 你好Hello World，这是一个test', ' 你好 Hello World，这是一个 test\n 你好 Hello World，这是一个 test'],
  ['多行 2', ' 你好Hello World，这是一个test\n 你好Hello World，这是一个test\n 你好Hello World，这是一个test', ' 你好 Hello World，这是一个 test\n 你好 Hello World，这是一个 test\n 你好 Hello World，这是一个 test'],
  ['EN_PUNCT 引号内不处理', 'console.log("中文测试")', 'console.log("中文测试")'],
  ['EN_PUNCT 引号内中英不处理', 'console.log("EN_PUNCT中文测试")', 'console.log("EN_PUNCT中文测试")'],
  ['EN_PUNCT 花括号引号内不处理', 'console.log{"EN_PUNCT中文测试"}', 'console.log{"EN_PUNCT中文测试"}'],
  ['EN_PUNCT 方括号引号内不处理', 'console.log["EN_PUNCT中文测试"]', 'console.log["EN_PUNCT中文测试"]'],
  ['中文与英文括号', '中文测试(EN_PUNCT)', '中文测试 (EN_PUNCT)'],
  ['中文+console 双引号内不处理', '中文测试console.log("EN_PUNCT中文测试")', '中文测试 console.log("EN_PUNCT中文测试")'],
  ['中文+console 花括号引号内不处理', '中文测试console.log{"EN_PUNCT中文测试"}', '中文测试 console.log{"EN_PUNCT中文测试"}'],
  ['中文+console 方括号引号内不处理', '中文测试console.log["EN_PUNCT中文测试"]', '中文测试 console.log["EN_PUNCT中文测试"]'],
  ['全角括号内英文', '中文测试（中文English）', '中文测试（中文 English）'],
  ['全角括号+引号内不处理', '中文测试console.log（"中文English中文测试"）', '中文测试 console.log（"中文English中文测试"）'],
  ['方括号+引号内不处理', '中文测试console.log【"中文English中文测试"】', '中文测试 console.log【"中文English中文测试"】'],
  ['直角引号内双引号不处理', '中文测试console.log「"中文English中文测试"」', '中文测试 console.log「"中文English中文测试"」'],
  ['空格+方括号引号内不处理', '中文测试console.log 【"中文English中文测试"】', '中文测试 console.log 【"中文English中文测试"】'],
  ['exec 后中文', 'exec() 你好()', 'exec() 你好 ()'],
  ['引号内中文不拆', 'new IllegalArgumentException("非法下标参数")', 'new IllegalArgumentException("非法下标参数")'],
  ['map 结果是', 'target = 18, int[] nums = [1, 5, 7, 11], 循环三次的map结果是{1 = 0, 5 = 1, 7 = 2 }', 'target = 18, int[] nums = [1, 5, 7, 11], 循环三次的 map 结果是{1 = 0, 5 = 1, 7 = 2 }'],
  ['TS 类型', 'const a: number = 1, const b: string = "123"', 'const a: number = 1, const b: string = "123"'],
  ['TS 泛型', 'type A<T> = { a: T, b: T }; const a = [1, 2, 3]', 'type A<T> = { a: T, b: T }; const a = [1, 2, 3]'],
  ['对象字面量', 'const a = { a: "1", b: 3 }', 'const a = { a: "1", b: 3 }'],
  ['## 与中文不加空格', '##测试Heading level 1', '##测试 Heading level 1'],
  ['Markdown 链接', '更多的更新日志请查看[CHANGELOG](./CHANGELOG.md)', '更多的更新日志请查看 [CHANGELOG](./CHANGELOG.md)'],
  ['emoji 后不加空格', '编辑markdown文件时，## 🌸Thanks', '编辑 markdown 文件时，## 🌸Thanks'],
  ['图片语法整体保护', '![展示图片](/public/show-select.png)', '![展示图片](/public/show-select.png)'],
  ['图片语法空 alt URL 内斜杠不加空格', '见图![](../../images/vis_det_cls_rec.jpg)说明', '见图 ![](../../images/vis_det_cls_rec.jpg) 说明'],
  ['© 符号不加空格', 'test©2023', 'test©2023'],
  ['引用块 ####', '> ####测试The quarterly results look great!', '> ####测试 The quarterly results look great!'],
  ['列表 * 后中文', '*测试', '* 测试'],
  ['列表 + 后中文', '+测试', '+ 测试'],
  ['``` 行跳过不处理', '```代码code```', '```代码code```'],
  ['缩进代码块行不处理', '普通行\n    const a = "中文"\n后续', '普通行\n    const a = "中文"\n后续'],
  ['tab 缩进代码行不处理', '文本\n\tprint("hello世界")', '文本\n\tprint("hello世界")'],
  ['链接+title 引号内不处理', '这是一个链接[Markdown语法](https://markdown.com.cn "最好的markdown教程")。', '这是一个链接 [Markdown 语法](https://markdown.com.cn "最好的markdown教程")。'],
  ['引用块中的中英文', '> 引用中文English', '> 引用中文 English'],
  ['嵌套列表中的中英文', '  - > 嵌套中文English', '  - > 嵌套中文 English'],
  ['表格单元格中的中英文', '| 名称 | value中文 |', '| 名称 | value 中文 |'],
  ['引用式链接文本', '[查看RapidOCR文档][docs]', '[查看 RapidOCR 文档][docs]'],
  ['引用式链接定义保持不变', '[docs]: https://example.com "中文English"', '[docs]: https://example.com "中文English"'],
  ['自动链接边界', '访问<https://example.com>项目', '访问 <https://example.com> 项目'],
  ['多行 HTML 块保持内容不变', '<div>\n中文English\n</div>\n后续中文English', '<div>\n中文English\n</div>\n后续中文 English'],
  ['嵌套 HTML 块保持内容不变', '<div>\n<div>\n内部中文English\n</div>\n外层中文English\n</div>\n后续中文English', '<div>\n<div>\n内部中文English\n</div>\n外层中文English\n</div>\n后续中文 English'],
  ['未闭合行内代码保守处理', '中文`code English', '中文`code English'],
  ['未闭合链接保守处理', '[中文English', '[中文English'],
  ['未闭合引号保守处理', '说明"中文English', '说明"中文English'],
  ['JSX 属性和表达式保持不变', '<Component label="中文English" value={中文English} />文本English', '<Component label="中文English" value={中文English} /> 文本 English'],
  ['模板表达式保持不变', '显示{{中文English}}后续English', '显示 {{中文English}} 后续 English'],
  ['转义反引号不作为行内代码', '中文\\`English中文', '中文\\`English 中文'],
  ['英文撇号不误判为未闭合引号', 'don\'t中文English', 'don\'t 中文 English'],
]

/** 占位符字面量：文档中含 __PROTECTED_数字__ 且索引越界时不应报错，原样保留（修复 restoreOnePass 中 item 为 undefined 导致 .match 报错） */
const LITERAL_PLACEHOLDER_CASES: CaseRow[] = [
  ['字面量 __PROTECTED_99__ 索引越界时原样保留不报错', '文档中含__PROTECTED_99__字面量时不应报错', '文档中含 __PROTECTED_99__ 字面量时不应报错'],
]

/** MAS007–MAS009：对齐中文文案排版指北空格小节 */
const ZHIBEI_SPACE_CASES: CaseRow[] = [
  ['MAS007 数字与单位 Gbps', '我家的光纤入户宽带有10Gbps', '我家的光纤入户宽带有 10 Gbps'],
  ['MAS007 数字与单位 TB', 'SSD一共有20TB容量', 'SSD 一共有 20 TB 容量'],
  ['MAS007 小数与单位', '主频2.5GHz够用', '主频 2.5 GHz 够用'],
  ['MAS008 百分号紧凑', '新MacBook有15 %的CPU提升', '新 MacBook 有 15% 的 CPU 提升'],
  ['MAS008 度数紧凑', '角度为90 °的角', '角度为 90° 的角'],
  ['MAS009 逗号前空格', '买了iPhone ，好开心', '买了 iPhone，好开心'],
  ['MAS009 逗号后空格', '今天出去， 很开心', '今天出去，很开心'],
  ['MAS009 与链接文本内 MAS007', '[网速10Gbps说明](https://example.com)', '[网速 10 Gbps 说明](https://example.com)'],
  ['MAS009 URL 后全角逗号保留空格', '参见 https://swhl.github.io/blog/ ，后续', '参见 https://swhl.github.io/blog/ ，后续'],
  ['MAS009 链接文本内 URL 后全角逗号保留空格', '[见 https://example.com/ ，说明](https://example.com)', '[见 https://example.com/ ，说明](https://example.com)'],
  ['MAS009 已闭合行内代码后逗号仍删除', '看 `code` ，好', '看 `code`，好'],
]

/** 合并为全部用例（用于统一 it.each） */
const ALL_CASES: CaseRow[] = [...TEST_MDSPACING_CASES, ...PROCESS_MARKDOWN_CASES, ...LITERAL_PLACEHOLDER_CASES, ...ZHIBEI_SPACE_CASES]

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

describe('processMarkdownContent', () => {
  it.each(ALL_CASES)('%s', (_description, input, expected) => {
    expect(processMarkdownContent(input)).toBe(expected)
  })
})

describe('normalizeRules', () => {
  it('无配置时返回默认规则', () => {
    expect(normalizeRules(undefined)).toEqual(DEFAULT_MARKDOWN_SPACE_RULES)
  })

  it('MAS007–MAS009 配置映射', () => {
    expect(normalizeRules({ MAS007: false }).digitUnitSpace).toBe(false)
    expect(normalizeRules({ MAS008: false }).tightDegreePercent).toBe(false)
    expect(normalizeRules({ MAS009: false }).noSpaceAroundCjkPunct).toBe(false)
  })

  it('MAS005: false 映射为 slashSpace: false', () => {
    const rules = normalizeRules({ MAS005: false })
    expect(rules.slashSpace).toBe(false)
    expect(rules.chineseAlnum).toBe(true)
  })

  it('MAS001: false 映射为 chineseAlnum: false', () => {
    const rules = normalizeRules({ MAS001: false })
    expect(rules.chineseAlnum).toBe(false)
    expect(rules.slashSpace).toBe(true)
  })

  it('多条规则可同时关闭', () => {
    const rules = normalizeRules({ MAS001: false, MAS004: false, MAS005: false, MAS006: false })
    expect(rules.chineseAlnum).toBe(false)
    expect(rules.dunhaoToComma).toBe(false)
    expect(rules.slashSpace).toBe(false)
    expect(rules.chineseLinkText).toBe(false)
    expect(rules.chineseBacktick).toBe(true)
    expect(rules.chineseLinkUrl).toBe(true)
  })

  it('未知键名不参与合并', () => {
    const rules = normalizeRules({ unknownKey: false, MAS005: false })
    expect(rules.slashSpace).toBe(false)
    expect((rules as unknown as Record<string, unknown>).unknownKey).toBeUndefined()
  })
})

describe('processMarkdownContent with custom rules', () => {
  it('MAS005 关闭时斜杠两侧不加空格', () => {
    const rules = { ...DEFAULT_MARKDOWN_SPACE_RULES, slashSpace: false }
    expect(processMarkdownContent('构建/工具等', rules)).toBe('构建/工具等')
  })

  it('MAS001 关闭时中英文之间不加空格', () => {
    const rules = { ...DEFAULT_MARKDOWN_SPACE_RULES, chineseAlnum: false }
    expect(processMarkdownContent('中文English混排', rules)).toBe('中文English混排')
  })

  it('MAS004 关闭时顿号不改为逗号', () => {
    const rules = { ...DEFAULT_MARKDOWN_SPACE_RULES, dunhaoToComma: false }
    expect(processMarkdownContent('支持Python、Java、C++', rules)).toBe('支持 Python、Java、C++')
  })

  it('MAS006 关闭时链接 [] 内中英文不加空格', () => {
    const rules = { ...DEFAULT_MARKDOWN_SPACE_RULES, chineseLinkText: false }
    expect(processMarkdownContent('[配置自动移除未使用的import](https://example.com)', rules))
      .toBe('[配置自动移除未使用的import](https://example.com)')
  })

  it('MAS007 关闭时不插入数字与单位间空格', () => {
    const rules: MarkdownSpaceRulesType = { ...DEFAULT_MARKDOWN_SPACE_RULES, digitUnitSpace: false }
    expect(processMarkdownContent('宽带有10Gbps', rules)).toBe('宽带有 10Gbps')
  })

  it('MAS008 关闭时保留百分号前空格', () => {
    const rules: MarkdownSpaceRulesType = { ...DEFAULT_MARKDOWN_SPACE_RULES, tightDegreePercent: false }
    expect(processMarkdownContent('有15 %提升', rules)).toBe('有 15 % 提升')
  })

  it('MAS009 关闭时保留全形逗号旁空格', () => {
    const rules: MarkdownSpaceRulesType = { ...DEFAULT_MARKDOWN_SPACE_RULES, noSpaceAroundCjkPunct: false }
    expect(processMarkdownContent('买了iPhone ，好', rules)).toBe('买了 iPhone ，好')
  })
})

describe('shouldRunFormatOnSave', () => {
  it('仅手动保存（Manual=1）时返回 true', () => {
    expect(shouldRunFormatOnSave(MANUAL_SAVE_REASON)).toBe(true)
    expect(shouldRunFormatOnSave(1)).toBe(true)
  })

  it('自动保存（AfterDelay=2）时返回 false', () => {
    expect(shouldRunFormatOnSave(2)).toBe(false)
  })

  it('失焦保存（FocusOut=3）时返回 false', () => {
    expect(shouldRunFormatOnSave(3)).toBe(false)
  })

  it('其他 reason 返回 false', () => {
    expect(shouldRunFormatOnSave(0)).toBe(false)
    expect(shouldRunFormatOnSave(4)).toBe(false)
  })
})

describe('getRuleDocUrl', () => {
  it('返回规则说明文档 base URL + 小写规则码锚点', () => {
    expect(getRuleDocUrl('MAS001')).toBe(`${RULES_DOC_BASE_URL}#mas001`)
    expect(getRuleDocUrl('MAS005')).toBe(`${RULES_DOC_BASE_URL}#mas005`)
  })

  it('规则码转为小写作为锚点', () => {
    expect(getRuleDocUrl('MAS002')).toContain('#mas002')
    expect(getRuleDocUrl('MAS002')).toBe(RULES_DOC_BASE_URL + '#mas002')
  })

  it('MAS006 锚点为 mas006', () => {
    expect(getRuleDocUrl('MAS006')).toBe(`${RULES_DOC_BASE_URL}#mas006`)
  })

  it('MAS007–MAS009 锚点', () => {
    expect(getRuleDocUrl('MAS007')).toBe(`${RULES_DOC_BASE_URL}#mas007`)
    expect(getRuleDocUrl('MAS009')).toBe(`${RULES_DOC_BASE_URL}#mas009`)
  })

  it('RULES_DOC_BASE_URL 指向仓库 docs/RULES.md', () => {
    expect(RULES_DOC_BASE_URL).toBe('https://github.com/SWHL/markdown-auto-space/blob/HEAD/docs/RULES.md')
  })
})

describe('applyDigitUnitSpace', () => {
  it('数字与 Gbps/TB 等单位之间插入空格', () => {
    expect(applyDigitUnitSpace('有10Gbps和20TB')).toBe('有10 Gbps和20 TB')
  })
  it('已有空格则不再插入', () => {
    expect(applyDigitUnitSpace('带宽 10 Gbps')).toBe('带宽 10 Gbps')
  })
  it('字母紧贴数字不拆（如 Python3）', () => {
    expect(applyDigitUnitSpace('Python3与10Gbps')).toBe('Python3与10 Gbps')
  })
  it('支持追加、排除和特殊字符单位', () => {
    expect(applyDigitUnitSpace('转速120rpm，能耗3kWh，精度8μm', { additional: ['rpm', 'kWh', 'μm'] })).toBe('转速120 rpm，能耗3 kWh，精度8 μm')
    expect(applyDigitUnitSpace('10TB和10Gbps', { exclude: ['TB'] })).toBe('10TB和10 Gbps')
    expect(applyDigitUnitSpace('1a+b', { additional: ['a+b'] })).toBe('1 a+b')
    expect(applyDigitUnitSpace('1rpm 2rpm', { additional: ['rpm', 'rpm', '', 'bad unit', 3] })).toBe('1 rpm 2 rpm')
  })
  it('支持负数、千分位、范围和复合单位', () => {
    expect(applyDigitUnitSpace('-10GB、1,024KB、10~20ms、10-20ms')).toBe('-10 GB、1,024 KB、10~20 ms、10-20 ms')
    expect(applyDigitUnitSpace('吞吐量100MB/s，速度5m/s')).toBe('吞吐量100 MB/s，速度5 m/s')
  })
  it('支持温度、SI 和中文常用单位，同时不拆版本号与路径', () => {
    expect(applyDigitUnitSpace('温度25°C，长度12mm，重量3公斤')).toBe('温度25 °C，长度12 mm，重量3 公斤')
    expect(applyDigitUnitSpace('版本v3.6.0、路径release/v3.0')).toBe('版本v3.6.0、路径release/v3.0')
  })
  it('不修改普通路径、非法千分位或版本号尾部', () => {
    expect(applyDigitUnitSpace('assets/10GB/file、assets/10m/s/file')).toBe('assets/10GB/file、assets/10m/s/file')
    expect(applyDigitUnitSpace('12,34KB、1.2.3m、v1.2.3m')).toBe('12,34KB、1.2.3m、v1.2.3m')
  })
  it('支持大小写不敏感单位匹配和显式型号保护名单', () => {
    expect(applyDigitUnitSpace('速度10gbps和容量20TB', { caseSensitive: false })).toBe('速度10 gbps和容量20 TB')
    expect(applyDigitUnitSpace('设备X10、芯片A100和速度10GB', { protectedModels: ['X10', 'A100'] })).toBe('设备X10、芯片A100和速度10 GB')
  })
  it('覆盖复合、中文和领域单位', () => {
    expect(applyDigitUnitSpace('力10N·m、加速度9.8m/s²、面积3亩、航速20节')).toBe('力10 N·m、加速度9.8 m/s²、面积3 亩、航速20 节')
  })
  it('正文与链接文本使用相同的大小写和型号保护配置', () => {
    const options = { caseSensitive: false, protectedModels: ['X10'] }
    expect(processMarkdownContent('设备X10，正文10gbps，[设备X10和10gbps](https://example.com)', undefined, options)).toBe('设备 X10，正文 10 gbps，[设备 X10 和 10 gbps](https://example.com)')
  })
})

describe('applyTightDegreePercent', () => {
  it('去掉数字与 ° % 间空格并保证 % 后接中文有空格', () => {
    expect(applyTightDegreePercent('15 %的')).toBe('15% 的')
    expect(applyTightDegreePercent('90 °的角')).toBe('90° 的角')
  })
  it('全角％同样处理', () => {
    expect(applyTightDegreePercent('50 ％完成')).toBe('50％ 完成')
  })
  it('温度单位保留数字与 °C/°F 之间的空格', () => {
    expect(processMarkdownContent('温度25°C和32°F')).toBe('温度 25 °C 和 32 °F')
  })
})

describe('applyNoSpaceAroundCjkPunct', () => {
  it('全形逗号两侧去空格', () => {
    expect(applyNoSpaceAroundCjkPunct('a ，b')).toBe('a，b')
    expect(applyNoSpaceAroundCjkPunct('好， 耶')).toBe('好，耶')
  })
  it('不在【前删空格', () => {
    expect(applyNoSpaceAroundCjkPunct('log 【注】')).toBe('log 【注】')
  })
  it('URL 与全角标点间的空格保留', () => {
    expect(applyNoSpaceAroundCjkPunct('https://swhl.github.io/blog/ ，后续')).toBe('https://swhl.github.io/blog/ ，后续')
  })
})

describe('getLineViolations', () => {
  const allOn = DEFAULT_MARKDOWN_SPACE_RULES

  it('MAS007：数字与单位粘连时报违规', () => {
    const v = getLineViolations('正文10Gbps结束', allOn)
    expect(v.some(x => x.code === 'MAS007')).toBe(true)
  })
  it('MAS008：数字与 % 间有空格时报违规', () => {
    const v = getLineViolations('增长15 %的', allOn)
    expect(v.some(x => x.code === 'MAS008')).toBe(true)
  })
  it('MAS009：全形逗号前有空格时报违规', () => {
    const v = getLineViolations('买了iPhone ，好', allOn)
    expect(v.some(x => x.code === 'MAS009')).toBe(true)
  })
  it('MAS009：URL 后全形逗号前的边界空格不报违规', () => {
    const v = getLineViolations('参见 https://swhl.github.io/blog/ ，后续', allOn)
    expect(v.filter(x => x.code === 'MAS009')).toHaveLength(0)
  })
  it('MAS009：已闭合行内代码后的空格报违规', () => {
    expect(getLineViolations('看 `code` ，好', allOn).some(x => x.code === 'MAS009')).toBe(true)
  })
  it('MAS009：未闭合反引号后的行尾保持保守不报', () => {
    expect(getLineViolations('文本`code English ，好', allOn).filter(x => x.code === 'MAS009')).toHaveLength(0)
  })
  it('行内代码内 10Gbps 不报 MAS007', () => {
    const v = getLineViolations('使用`10Gbps`测试', allOn)
    expect(v.filter(x => x.code === 'MAS007')).toHaveLength(0)
  })
  it('MDX 和模板表达式内不报规则违规', () => {
    expect(getLineViolations('<Component value={中文10Gbps} />', allOn)).toHaveLength(0)
    expect(getLineViolations('显示{{中文10Gbps}}', allOn).filter(x => x.code === 'MAS007')).toHaveLength(0)
  })
  it('引用式链接文本中的单位参与诊断', () => {
    expect(getLineViolations('[网速10Gbps][docs]', allOn).some(x => x.code === 'MAS007')).toBe(true)
  })
  it('关闭 MAS007 时不报 MAS007', () => {
    const v = getLineViolations('正文10Gbps', { ...allOn, digitUnitSpace: false })
    expect(v.filter(x => x.code === 'MAS007')).toHaveLength(0)
  })
  it('自定义单位同时用于诊断', () => {
    expect(getLineViolations('转速120rpm', allOn, { additional: ['rpm'] }).some(x => x.code === 'MAS007')).toBe(true)
    expect(getLineViolations('容量20TB', allOn, { exclude: ['TB'] }).some(x => x.code === 'MAS007')).toBe(false)
    expect(getLineViolations('[转速120rpm](https://example.com)', allOn, { additional: ['rpm'] }).some(x => x.code === 'MAS007')).toBe(true)
    expect(getLineViolations('![转速120rpm](image.png)', allOn, { additional: ['rpm'] }).some(x => x.code === 'MAS007')).toBe(false)
    expect(getLineViolations('`[转速120rpm](url)`', allOn, { additional: ['rpm'] }).some(x => x.code === 'MAS007')).toBe(false)
  })
  it('型号保护名单同时抑制 MAS007 诊断', () => {
    expect(getLineViolations('型号10GB和速度20GB', allOn, { protectedModels: ['10GB'] })
      .filter(x => x.code === 'MAS007')).toHaveLength(1)
  })
  it('空行无违规', () => {
    expect(getLineViolations('', allOn)).toHaveLength(0)
  })
})

describe('getMarkdownSpaceViolations', () => {
  it('多行分别收集行号', () => {
    const content = '第一行10Gbps\n普通行\n第三行15 %的'
    const v = getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES)
    const lines = new Set(v.map(x => x.lineIndex))
    expect(lines.has(0)).toBe(true)
    expect(lines.has(2)).toBe(true)
  })
  it('围栏代码块内不扫描', () => {
    const content = '```\n10Gbps\n```\n正文10Gbps'
    const v = getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES)
    const mas007 = v.filter(x => x.code === 'MAS007')
    expect(mas007.every(x => x.lineIndex === 3)).toBe(true)
  })
  it('多行 HTML、JSX 和模板块不扫描', () => {
    const content = '<div>\n中文10Gbps\n</div>\n<Component>\n中文10Gbps\n</Component>\n{{\n中文10Gbps\n}}\n正文10Gbps'
    const v = getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES)
    expect(v.filter(x => x.code === 'MAS007').map(x => x.lineIndex)).toEqual([9])
  })
})

describe('MDX code protection', () => {
  const mdxCases = [
    '{中文English}{其他English}',
    '{中文English} + {其他English}',
    '{中文English}',
    '{value > 10 ? 中文English : 其他English}',
    '{({ nested: { 中文English: 10Gbps } })}',
    '{"带有}花括号English" + 中文English}',
    '{`模板${`嵌套${中文English}`}10Gbps`}',
    '{/}/.test(中文English) ? 中文English : null}',
    '{/[{}]/.test(中文English) ? 中文English : null}',
    '{value / 10 + 中文English}',
    '{/* } 中文English 10Gbps */ 中文English}',
    '{// } 中文English\n中文English}',
    '{\n({ nested: {\n中文English: 10Gbps\n} })\n}',
    '{\n`多行}模板\n中文English10Gbps`\n}',
    '{/*\n}\n中文English\n*/ 中文English}',
    '{[配置import](url) + 中文English + "15 % ，中文"}',
    '<Component label="{" value={中文English > 0 ? 中文English : 其他English} />',
    '<Component\nlabel="{"\nvalue={中文English}\n/>',
    '<><Component value={中文English} /></>',
  ]

  it.each(mdxCases)('保护表达式 %s，同时格式化两侧正文并保留诊断偏移', (code) => {
    const input = `前文English ${code} 后文English`
    const output = processMarkdownContent(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx')
    expect(output).toBe(`前文 English ${code} 后文 English`)
    expect(processMarkdownContent(output, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx')).toBe(output)
    const violations = getMarkdownSpaceViolations(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx')
    expect(violations).toHaveLength(2)
    expect(violations.map(v => v.lineIndex)).toEqual([0, input.split('\n').length - 1])
    const last = violations[1]!
    expect(input.split('\n')[last.lineIndex]!.slice(last.start, last.start + last.length)).toBe('文E')
  })

  it.each([
    'export const 中文English = 1',
    'import { 中文English } from "pkg"',
    'import\n{ 中文English }\nfrom "pkg"',
    'export const 配置English = {\n nested: {\n中文English: 10Gbps\n },\n最后English: 15 %\n}',
    'export default (\n<Component label="中文English" />\n)',
    'export const 配置English = `第一行English\n\n第二行English`',
    'export function 中文English() {\n/*\n}\n\n中文English\n*/\nreturn /}/.test(中文English)\n}',
  ])('保护完整 ESM 块 %s，空行后恢复正文处理', (code) => {
    const input = `${code}\n\n正文English`
    expect(processMarkdownContent(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx')).toBe(`${code}\n\n正文 English`)
    expect(getMarkdownSpaceViolations(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx').map(v => v.lineIndex))
      .toEqual([input.split('\n').length - 1])
  })

  it('未闭合表达式保守保护到 EOF，原有 Markdown 行为不变', () => {
    const input = '正文English {\n中文English\n仍然English'
    expect(processMarkdownContent(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx'))
      .toBe('正文 English {\n中文English\n仍然English')
    expect(getMarkdownSpaceViolations(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx')).toHaveLength(1)
    expect(processMarkdownContent('{中文English}\nimport 中文English'))
      .toBe('{中文 English}\nimport 中文 English')
  })

  it('不改变已有 HTML 与 JSX 块保护', () => {
    const code = '<Component value={中文English > 0}>\n块内中文English\n</Component>\n<div>\nHTML中文English\n</div>'
    const input = `${code}\n正文English`
    expect(processMarkdownContent(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx')).toBe(`${code}\n正文 English`)
    expect(getMarkdownSpaceViolations(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx').map(v => v.lineIndex)).toEqual([6])
  })

  it('围栏、front matter、转义和行内代码里的花括号不影响后续正文', () => {
    const input = '---\nvalue: {\n---\n```js\n{\n```\n`{` \\{中文English\n正文English'
    const output = processMarkdownContent(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx')
    expect(output).toBe('---\nvalue: {\n---\n```js\n{\n```\n`{` \\{中文 English\n正文 English')
    expect(getMarkdownSpaceViolations(input, DEFAULT_MARKDOWN_SPACE_RULES, {}, 'mdx').map(v => v.lineIndex)).toEqual([6, 7])
  })

  it('文档层最小编辑、诊断、计数与原始混合换行使用同一 MDX 保护', () => {
    vscodeMock.fileExtensions = ['.md', '.mdx']
    try {
      const input = 'export const 中文English = {\r\n中文English: 1\n}\r\n\n前文English {中文English} 后文English'
      const document = createMockDocument(input, 'plaintext', { scheme: 'file', path: '/workspace/docs/readme.mdx' })
      const edits = getMarkdownAutoSpaceEdits(document, input)
      expect(edits).toHaveLength(2)
      expect(applyEdits(input, document, edits)).toBe(input.replace('前文English', '前文 English').replace('后文English', '后文 English'))
      expect(getMarkdownAutoSpaceDiagnostics(document, input)).toHaveLength(2)
      expect(getMarkdownAutoSpaceChangeCount(document, input)).toBe(2)
      expect(getMarkdownAutoSpaceRuleHitCounts(document, input)).toEqual({ MAS001: 2 })
    }
    finally {
      vscodeMock.fileExtensions = ['.md']
    }
  })
})

describe('shouldSkipLine', () => {
  it('YAML 分隔线与围栏行视为跳过（由 processMarkdownContent 处理）', () => {
    expect(shouldSkipLine('---')).toBe(true)
    expect(shouldSkipLine('```ts')).toBe(true)
    expect(shouldSkipLine('~~~ts')).toBe(true)
    expect(shouldSkipLine('  ````')).toBe(true)
    expect(shouldSkipLine('    ```ts')).toBe(true)
  })
})

describe('getSkippedLineIndices', () => {
  it('统一识别 YAML、围栏代码块和缩进代码块', () => {
    const skipped = getSkippedLineIndices('---\ntitle: 测试\n---\n```ts\n中文English\n```\n    中文English\n正文English')
    expect([...skipped]).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('支持波浪线围栏、语言标识和不同长度的闭合围栏', () => {
    const content = '正文中文English\n~~~ts\n代码中文English\n~~~~\n后续中文English'
    expect(processMarkdownContent(content)).toBe('正文中文 English\n~~~ts\n代码中文English\n~~~~\n后续中文 English')
    expect(getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES).map(v => v.lineIndex)).toEqual([0, 4])
  })

  it('只允许相同字符且不短于起始围栏的标记闭合', () => {
    const content = '````js\n代码中文English\n```\n~~~\n仍在代码中文English\n`````\n正文中文English'
    expect(processMarkdownContent(content)).toBe('````js\n代码中文English\n```\n~~~\n仍在代码中文English\n`````\n正文中文 English')
    expect([...getSkippedLineIndices(content)]).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('未闭合围栏保守跳过后续内容，并支持最多 3 个缩进空格', () => {
    const content = '正文中文English\n  ~~~python\n代码中文English\n后续中文English'
    expect(processMarkdownContent(content)).toBe('正文中文 English\n  ~~~python\n代码中文English\n后续中文English')
    expect([...getSkippedLineIndices(content)]).toEqual([1, 2, 3])
  })

  it('无 front matter 时正常处理全文，多条正文水平线不改变解析状态', () => {
    const content = '正文English\n---\n中间中文English\n---\n后续中文English'
    const skipped = getSkippedLineIndices(content)
    expect([...skipped]).toEqual([1, 3])
    expect(processMarkdownContent(content)).toBe('正文 English\n---\n中间中文 English\n---\n后续中文 English')
  })

  it('未闭合的开头 YAML front matter 保守跳过其后内容', () => {
    const content = '---\ntitle: 中文English\n正文中文English'
    expect([...getSkippedLineIndices(content)]).toEqual([0, 1, 2])
    expect(processMarkdownContent(content)).toBe(content)
    expect(getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES)).toHaveLength(0)
  })

  it('首行缩进的分隔线不作为 YAML front matter', () => {
    const content = '  ---\n正文中文English'
    expect(processMarkdownContent(content)).toBe('  ---\n正文中文 English')
  })

  it('开头 YAML front matter 不被格式化或诊断，闭合后正文继续处理', () => {
    const content = '---\ntitle: 中文English\n---\n正文中文English\n---\n后续中文English'
    expect(processMarkdownContent(content)).toBe('---\ntitle: 中文English\n---\n正文中文 English\n---\n后续中文 English')
    const violations = getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES)
    expect(violations).toHaveLength(2)
    expect(violations.every(v => v.lineIndex === 3 || v.lineIndex === 5)).toBe(true)
  })

  it('局部忽略区域不格式化也不产生诊断', () => {
    const content = [
      '正文中文English',
      '<!-- markdown-auto-space-disable -->',
      '品牌名中文English/模板',
      '<!-- markdown-auto-space-enable -->',
      '后续中文English',
    ].join('\n')
    expect(processMarkdownContent(content)).toBe([
      '正文中文 English',
      '<!-- markdown-auto-space-disable -->',
      '品牌名中文English/模板',
      '<!-- markdown-auto-space-enable -->',
      '后续中文 English',
    ].join('\n'))
    expect(getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES).map(v => v.lineIndex)).toEqual([0, 4])
  })

  it('局部忽略标记允许行首尾空白，且未闭合时保守跳过到文档末尾', () => {
    const content = '正文中文English\n  <!-- markdown-auto-space-disable -->  \n忽略中文English\n末尾中文English'
    expect(processMarkdownContent(content)).toBe('正文中文 English\n  <!-- markdown-auto-space-disable -->  \n忽略中文English\n末尾中文English')
    expect(getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES).map(v => v.lineIndex)).toEqual([0])
  })

  it('局部忽略不嵌套：重复 disable 不增加层级，第一个 enable 即恢复', () => {
    const content = [
      '<!-- markdown-auto-space-disable -->',
      '一中文English',
      '<!-- markdown-auto-space-disable -->',
      '二中文English',
      '<!-- markdown-auto-space-enable -->',
      '三中文English',
    ].join('\n')
    expect(processMarkdownContent(content)).toBe([
      '<!-- markdown-auto-space-disable -->',
      '一中文English',
      '<!-- markdown-auto-space-disable -->',
      '二中文English',
      '<!-- markdown-auto-space-enable -->',
      '三中文 English',
    ].join('\n'))
  })

  it('代码围栏内的同名注释不会改变局部忽略状态', () => {
    const content = '```\n<!-- markdown-auto-space-disable -->\n代码中文English\n<!-- markdown-auto-space-enable -->\n```\n正文中文English'
    expect(processMarkdownContent(content)).toBe('```\n<!-- markdown-auto-space-disable -->\n代码中文English\n<!-- markdown-auto-space-enable -->\n```\n正文中文 English')
  })

  it('支持按规则块级忽略，并在 enable 后恢复', () => {
    const content = '<!-- markdown-auto-space-disable MAS001 -->\n中文English/后端\n<!-- markdown-auto-space-enable MAS001 -->\n中文English/后端'
    expect(processMarkdownContent(content)).toBe('<!-- markdown-auto-space-disable MAS001 -->\n中文English/ 后端\n<!-- markdown-auto-space-enable MAS001 -->\n中文 English/ 后端')
    const codes = getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES).map(v => v.code)
    expect(codes).toEqual(['MAS005', 'MAS001', 'MAS005'])
  })

  it('支持下一行忽略', () => {
    const content = [
      '<!-- markdown-auto-space-disable-next-line MAS005 -->',
      '前端/后端',
      '中文English',
    ].join('\n')
    expect(processMarkdownContent(content)).toBe([
      '<!-- markdown-auto-space-disable-next-line MAS005 -->',
      '前端/后端',
      '中文 English',
    ].join('\n'))
    expect(getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES).map(v => v.code)).toEqual(['MAS001'])
  })

  it('未知规则码不关闭任何实际规则', () => {
    const content = '<!-- markdown-auto-space-disable MAS999 -->\n中文English'
    expect(processMarkdownContent(content)).toBe('<!-- markdown-auto-space-disable MAS999 -->\n中文 English')
  })

  it('支持 mas- 短别名', () => {
    const content = '<!-- mas-disable MAS005 -->\n前端/后端\n<!-- mas-enable MAS005 -->\n前端/后端'
    expect(processMarkdownContent(content)).toBe('<!-- mas-disable MAS005 -->\n前端/后端\n<!-- mas-enable MAS005 -->\n前端 / 后端')
  })

  it('disable-next-line 只消费紧接着的一行，即使该行是水平线', () => {
    const content = '<!-- mas-disable-next-line MAS005 -->\n---\n前端/后端'
    expect(processMarkdownContent(content)).toBe('<!-- mas-disable-next-line MAS005 -->\n---\n前端 / 后端')
    const violations = getMarkdownSpaceViolations(content, DEFAULT_MARKDOWN_SPACE_RULES)
    expect(violations.length).toBeGreaterThan(0)
    expect(violations.every(v => v.lineIndex === 2 && v.code === 'MAS005')).toBe(true)
  })

  it('disable-next-line 遇到代码围栏时不会延续到围栏之后', () => {
    const content = '<!-- mas-disable-next-line MAS005 -->\n```md\n前端/后端\n```\n前端/后端'
    expect(processMarkdownContent(content)).toBe('<!-- mas-disable-next-line MAS005 -->\n```md\n前端/后端\n```\n前端 / 后端')
  })
})

describe('DEFAULT_MARKDOWN_SPACE_RULES', () => {
  it('包含 MAS001–MAS009 对应键且默认开启', () => {
    expect(DEFAULT_MARKDOWN_SPACE_RULES).toMatchObject({
      chineseAlnum: true,
      digitUnitSpace: true,
      tightDegreePercent: true,
      noSpaceAroundCjkPunct: true,
    })
  })
})

describe('processMarkdownContent 组合规则', () => {
  it('MAS006 关闭时链接文本仍应用 MAS007', () => {
    const rules: MarkdownSpaceRulesType = {
      ...DEFAULT_MARKDOWN_SPACE_RULES,
      chineseLinkText: false,
    }
    expect(processMarkdownContent('[速率10Gbps](https://x.com)', rules))
      .toBe('[速率10 Gbps](https://x.com)')
  })
  it('同时关闭 MAS007 MAS008 MAS009', () => {
    const rules: MarkdownSpaceRulesType = {
      ...DEFAULT_MARKDOWN_SPACE_RULES,
      digitUnitSpace: false,
      tightDegreePercent: false,
      noSpaceAroundCjkPunct: false,
    }
    expect(processMarkdownContent('10Gbps， 15 %', rules)).toBe('10Gbps， 15 %')
  })
})

describe('getMarkdownAutoSpaceEdits', () => {
  it.each(ALL_CASES)('应用最小编辑与规则输出一致：%s', (_description, text, expected) => {
    const document = createMockDocument(text)
    const edits = getMarkdownAutoSpaceEdits(document, text)
    expect(applyEdits(text, document, edits)).toBe(expected)
    for (let index = 0; index < (edits?.length ?? 0); index++) {
      const edit = edits![index]!
      expect(edit.range.start.line).toBe(edit.range.end.line)
      expect(document.getText(edit.range)).not.toBe(edit.newText)
      if (index > 0)
        expect(document.offsetAt(edits![index - 1]!.range.end)).toBeLessThanOrEqual(document.offsetAt(edit.range.start))
    }
  })

  it('文本无变化时不返回 edit', () => {
    const document = createMockDocument('已经有 空格')
    expect(getMarkdownAutoSpaceEdits(document, '已经有 空格')).toBeUndefined()
  })

  it('保存格式化只返回实际变化位置的 TextEdit', () => {
    const text = '中文English'
    const document = createMockDocument(text)
    const edits = getMarkdownAutoSpaceEdits(document, text)
    expect(edits).toHaveLength(1)
    expect(edits?.[0]?.newText).toBe(' ')
    expect(edits?.[0]?.range.start).toEqual({ line: 0, character: 2 })
    expect(edits?.[0]?.range.end).toEqual({ line: 0, character: 2 })
  })

  it('多行多处变化时编辑互不重叠且不覆盖换行', () => {
    const text = '中文English\n已经有 空格\n测试Python和Java'
    const document = createMockDocument(text)
    const edits = getMarkdownAutoSpaceEdits(document, text)
    expect(edits?.map(edit => edit.newText)).toEqual([' ', ' ', ' ', ' '])
    expect(edits?.map(edit => edit.range.start)).toEqual([
      { line: 0, character: 2 },
      { line: 2, character: 2 },
      { line: 2, character: 8 },
      { line: 2, character: 9 },
    ])
    expect(edits?.every(edit => edit.range.start.line === edit.range.end.line)).toBe(true)
  })

  it('CRLF 文档不把换行符包含在编辑范围内', () => {
    const text = '中文English\r\n第二行Python'
    const document = createMockDocument(text)
    const edits = getMarkdownAutoSpaceEdits(document, text)
    expect(edits).toHaveLength(2)
    expect(edits?.every(edit => edit.range.start.line === edit.range.end.line)).toBe(true)
  })

  it.each([
    ['生成器： \t\r\n中文English', '生成器：\r\n中文 English'],
    ['好，\tHello\n中文English', '好，Hello\n中文 English'],
    ['好，\u3000Hello\n中文English', '好，Hello\n中文 English'],
    ['生成器：\r\n中文English\n结束： \t\r\n', '生成器：\r\n中文 English\n结束：\r\n'],
  ])('删除空白时保留原始换行：%j', (text, expected) => {
    const document = createMockDocument(text)
    const edits = getMarkdownAutoSpaceEdits(document, text)
    expect(edits?.every(edit => edit.range.start.line === edit.range.end.line)).toBe(true)
    expect(applyEdits(text, document, edits)).toBe(expected)
    expect(processMarkdownContent(text)).toBe(expected)
    expect(edits?.every(edit => !/[\r\n]/.test(document.getText(edit.range) + edit.newText))).toBe(true)
  })

  it('删除制表符时不替换后续未变化字符', () => {
    const text = '好，\tHello\n中文English'
    const document = createMockDocument(text)
    const edits = getMarkdownAutoSpaceEdits(document, text)
    expect(edits).toHaveLength(2)
    expect(edits?.[0]?.newText).toBe('')
    expect(document.getText(edits![0]!.range)).toBe('\t')
    expect(edits?.[1]?.range.start).toEqual({ line: 1, character: 2 })
  })

  it('未配置的文件后缀不返回 edit', () => {
    const document = createMockDocument('中文English', 'markdown', { scheme: 'file', path: '/workspace/docs/readme.txt' })
    expect(getMarkdownAutoSpaceEdits(document, '中文English')).toBeUndefined()
  })
})

describe('getMarkdownAutoSpaceDiagnostics', () => {
  it('MAS009 修复后的文本不再产生诊断', () => {
    const original = '生成器： '
    const document = createMockDocument(original)
    expect(getMarkdownAutoSpaceDiagnostics(document, original)).toHaveLength(1)

    const formatted = processMarkdownContent(original, DEFAULT_MARKDOWN_SPACE_RULES)
    expect(formatted).toBe('生成器：')
    expect(getMarkdownAutoSpaceDiagnostics(document, formatted)).toHaveLength(0)
  })
})

describe('markdownAutoSpace.exclude', () => {
  it('排除匹配同时关闭格式化编辑和诊断', () => {
    vscodeMock.exclude = ['**/CHANGELOG.md']
    vscodeMock.workspaceFolder = { name: 'root', uri: { path: '/workspace' } }
    vscodeMock.match.mockReturnValue(1)
    const document = createMockDocument('中文English', 'markdown', { scheme: 'file', path: '/workspace/docs/CHANGELOG.md' })

    expect(isExcluded(document)).toBe(true)
    expect(getMarkdownAutoSpaceEdits(document, document.getText())).toBeUndefined()
    expect(getMarkdownAutoSpaceDiagnostics(document, document.getText())).toEqual([])

    vscodeMock.exclude = []
    vscodeMock.workspaceFolder = undefined
    vscodeMock.match.mockReturnValue(0)
  })

  it('多根工作区和 Web URI 使用文件所属根目录的 RelativePattern', () => {
    const webRoot = { name: 'docs', uri: { path: '/project/docs' } }
    vscodeMock.exclude = ['**/generated/**']
    vscodeMock.workspaceFolder = webRoot
    vscodeMock.match.mockReturnValue(1)
    const document = createMockDocument('中文English', 'markdown', { scheme: 'vscode-vfs', path: '/project/docs/generated/api.md' })

    expect(isExcluded(document)).toBe(true)
    expect(vscodeMock.match).toHaveBeenLastCalledWith({
      pattern: expect.objectContaining({ base: webRoot, pattern: '**/generated/**' }),
    }, document)

    vscodeMock.exclude = []
    vscodeMock.workspaceFolder = undefined
    vscodeMock.match.mockReturnValue(0)
  })

  it('工作区外使用普通 glob，带匹配后缀的非文件 URI 仍可处理', () => {
    vscodeMock.exclude = ['**/CHANGELOG.md']
    vscodeMock.workspaceFolder = undefined
    vscodeMock.match.mockReturnValue(0)
    const document = createMockDocument('中文English', 'markdown', { scheme: 'vscode-vfs', path: '/project/docs/readme.md' })

    expect(isExcluded(document)).toBe(false)
    expect(shouldProcessFile(document)).toBe(true)
    expect(vscodeMock.match).toHaveBeenLastCalledWith({ pattern: '**/CHANGELOG.md' }, document)

    vscodeMock.exclude = []
  })
})

describe('getMarkdownAutoSpaceConfig', () => {
  it('默认仅启用 Markdown 后缀', () => {
    expect(DEFAULT_FILE_EXTENSIONS).toEqual(['.md'])
  })

  it('可配置其他后缀并规范化点号与大小写', () => {
    expect(getMarkdownAutoSpaceConfig().fileExtensions).toEqual(['.md'])
    vscodeMock.fileExtensions = ['.md', 'mdx', '.QMD', 'rmd', '.mdx', ' ']
    try {
      expect(getMarkdownAutoSpaceConfig().fileExtensions).toEqual(['.md', '.mdx', '.qmd', '.rmd'])
      expect(shouldProcessFile(createMockDocument('中文English', 'plaintext', { scheme: 'file', path: '/workspace/docs/readme.MDX' }))).toBe(true)
      expect(shouldProcessFile(createMockDocument('中文English', 'plaintext', { scheme: 'vscode-vfs', path: '/workspace/docs/readme.qmd' }))).toBe(true)
      expect(shouldProcessFile(createMockDocument('中文English', 'plaintext', { scheme: 'file', path: '/workspace/docs/readme.rmd' }))).toBe(true)
      expect(shouldProcessFile(createMockDocument('中文English', 'mdx', { scheme: 'file', path: '/workspace/docs/readme.txt' }))).toBe(false)
    }
    finally {
      vscodeMock.fileExtensions = ['.md']
    }
  })
  it('支持配置 .txt 文件，即使语言模式为纯文本', () => {
    vscodeMock.fileExtensions = ['.txt']
    try {
      expect(shouldProcessFile(createMockDocument('中文English', 'plaintext', { scheme: 'file', path: '/workspace/docs/readme.txt' }))).toBe(true)
    }
    finally {
      vscodeMock.fileExtensions = ['.md']
    }
  })
  it('支持包含多个点号的文件后缀', () => {
    vscodeMock.fileExtensions = ['.d.ts']
    try {
      expect(shouldProcessFile(createMockDocument('中文English', 'plaintext', { scheme: 'file', path: '/workspace/types/index.d.ts' }))).toBe(true)
    }
    finally {
      vscodeMock.fileExtensions = ['.md']
    }
  })
  it('返回标准格式化 provider 开关', () => {
    const config = getMarkdownAutoSpaceConfig()
    expect(config.formatProviderEnabled).toBe(false)
    expect(config.formatOnSave).toBe(true)
    expect(config.exclude).toEqual([])
    expect(config.preset).toBe('default')
    expect('spaceType' in config).toBe(false)
  })

  it('读取标准格式化 provider 开关', () => {
    vscodeMock.formatProviderEnabled = true
    try {
      expect(getMarkdownAutoSpaceConfig().formatProviderEnabled).toBe(true)
    }
    finally {
      vscodeMock.formatProviderEnabled = false
    }
  })

  it.each([
    ['default', DEFAULT_MARKDOWN_SPACE_RULES],
    ['strict', MARKDOWN_SPACE_PRESET_RULES.strict],
  ] as const)('%s preset uses its rule baseline', (preset, expected) => {
    vscodeMock.preset = preset
    try {
      expect(getMarkdownAutoSpaceConfig().rules).toEqual(expected)
    }
    finally {
      vscodeMock.preset = 'default'
    }
  })

  it('conservative preset enables only core rules by default', () => {
    vscodeMock.preset = 'conservative'
    try {
      const rules = getMarkdownAutoSpaceConfig().rules
      expect(rules.chineseAlnum).toBe(true)
      expect(rules.chineseBacktick).toBe(true)
      expect(rules.chineseLinkUrl).toBe(true)
      expect(rules.chineseLinkText).toBe(false)
      expect(rules.digitUnitSpace).toBe(true)
      expect(rules.dunhaoToComma).toBe(false)
      expect(rules.slashSpace).toBe(false)
      expect(rules.tightDegreePercent).toBe(false)
      expect(rules.noSpaceAroundCjkPunct).toBe(false)
    }
    finally {
      vscodeMock.preset = 'default'
    }
  })

  it('explicit rules override preset while unspecified rules inherit it', () => {
    vscodeMock.preset = 'conservative'
    const originalGetConfiguration = (vscodeMock as unknown as { preset: string }).preset
    try {
      // The mock returns undefined for rules by default; exercise precedence through normalizeRules directly.
      const rules = normalizeRules({ MAS005: true, MAS001: false }, 'conservative')
      expect(rules.slashSpace).toBe(true)
      expect(rules.chineseAlnum).toBe(false)
      expect(rules.dunhaoToComma).toBe(false)
    }
    finally {
      vscodeMock.preset = originalGetConfiguration
    }
  })

  it('custom preset preserves partial rules behavior', () => {
    const rules = normalizeRules({ MAS005: false }, 'custom')
    expect(rules.slashSpace).toBe(false)
    expect(rules.chineseAlnum).toBe(true)
  })
  it('默认 additional 为空时仍读取 include 别名', () => {
    vscodeMock.units = { additional: [], include: ['rpm'], exclude: [] }
    try {
      const document = createMockDocument('转速120rpm')
      expect(getMarkdownAutoSpaceConfig(document).units.additional).toEqual(['rpm'])
      expect(getMarkdownAutoSpaceEdits(document, '转速120rpm')).toEqual(expect.arrayContaining([
        expect.objectContaining({ newText: ' ' }),
      ]))
    }
    finally {
      vscodeMock.units = undefined
    }
  })
})
