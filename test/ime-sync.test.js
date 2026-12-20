import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createImeMemory } from '../lib/ime-memory.js'
import {
  isUsefulImeTerm,
  parseRimeText,
  parseLibimeText,
  parsePlainWordlist,
  scanLocalImeLexicons,
  exportSayloLexicon,
} from '../lib/ime-sync.js'

test('isUsefulImeTerm keeps personal nouns/tech terms and filters single chars & stopwords', () => {
  assert.equal(isUsefulImeTerm('充电宝'), true)
  assert.equal(isUsefulImeTerm('万象拼音'), true)
  assert.equal(isUsefulImeTerm('LayerShellQt'), true)
  assert.equal(isUsefulImeTerm('Qwen3-ASR'), true)
  assert.equal(isUsefulImeTerm('啊'), false)
  assert.equal(isUsefulImeTerm('没有'), false)
  assert.equal(isUsefulImeTerm('不知道'), false)
  assert.equal(isUsefulImeTerm('the'), false)
  assert.equal(isUsefulImeTerm('12345'), false)
})

test('parseRimeText handles both rime_dict_manager export and sync *.userdb.txt formats', () => {
  const exportSample = [
    '# Rime user dictionary export',
    '啊\ta\t2',
    '不知道\tbù zhī dào\t1',
    '充电宝\tchōng diàn bǎo\t3',
    '电风扇\tdiàn fēng shàn\t2',
    '已删词\tyǐ shān cí\t-1',
  ].join('\n')
  const parsedExport = parseRimeText(exportSample)
  assert.deepEqual(parsedExport.map(x => x.term).sort(), ['充电宝', '电风扇'])
  assert.equal(parsedExport.find(x => x.term === '充电宝').weight, 3)

  const syncSample = [
    '# Rime user dictionary',
    'a \t啊\tc=2 d=1.5 t=80',
    'chōng diàn bǎo \t充电宝\tc=4 d=3.8 t=88',
    'wàn xiàng pīn yīn \t万象拼音\tc=5 d=4.9 t=90',
    'deleted \t误输词\tc=-2 d=0 t=88',
  ].join('\n')
  const parsedSync = parseRimeText(syncSample)
  assert.deepEqual(parsedSync.map(x => x.term).sort(), ['万象拼音', '充电宝'])
  assert.equal(parsedSync.find(x => x.term === '万象拼音').weight, 5)
})

test('parseLibimeText and parsePlainWordlist extract clean terms', () => {
  const libime = parseLibimeText("没有\tCGVM\n灵动岛 声落\tABCD\n电风扇 dian'feng'shan 0.02\n")
  assert.deepEqual(libime.map(x => x.term).sort(), ['灵动岛', '电风扇', '声落'].sort())

  const plain = parsePlainWordlist('# comment\n万象拼音\t8\nDSH-Saylo\n没有\n')
  assert.deepEqual(plain.map(x => x.term).sort(), ['DSH-Saylo', '万象拼音'])
})

test('scanLocalImeLexicons reads Rime sync folder and merges cleanly with imeMemory without polluting persisted JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'saylo-ime-sync-'))
  try {
    const syncSub = join(root, 'rime', 'sync', 'device-1')
    mkdirSync(syncSub, { recursive: true })
    writeFileSync(join(syncSub, 'wanxiang.userdb.txt'), [
      '# Rime user dictionary',
      'chōng diàn bǎo \t充电宝\tc=6 d=5.5 t=100',
      'wàn xiàng \t万象拼音\tc=4 d=3.9 t=100',
    ].join('\n'))
    writeFileSync(join(syncSub, 'stats.userdb.txt'), 'foo \t忽略统计\tc=99 d=99 t=100\n')

    const scanned = scanLocalImeLexicons({ customPath: join(root, 'rime'), rimeDictMgr: null, libimeHistory: null, libimePinyinDict: null })
    assert.deepEqual(scanned.sources, ['Rime (wanxiang)'])
    assert.deepEqual(scanned.terms.map(t => t.term), ['充电宝', '万象拼音'])

    const memPath = join(root, 'ime-memory.json')
    const mem = createImeMemory({ memoryPath: memPath, persist: true })
    mem.addTerm('DeepSeek')
    mem.syncExternalTerms(scanned.terms)

    const ctx = mem.contextFor({ appName: 'Notes' })
    assert.ok(ctx.personalTerms.includes('DeepSeek'))
    assert.ok(ctx.personalTerms.includes('充电宝'))
    assert.ok(ctx.personalTerms.includes('万象拼音'))
    assert.equal(mem.snapshot().syncedTermCount, 2)

    // Persisted file only contains voice/pinned lexicon, not duplicate external Rime terms
    const saved = JSON.parse(readFileSync(memPath, 'utf8'))
    assert.deepEqual(saved.lexicon.map(x => x.term), ['DeepSeek'])

    // Disabling sync removes external terms immediately
    mem.syncExternalTerms([])
    assert.equal(mem.snapshot().syncedTermCount, 0)
    assert.equal(mem.contextFor({ appName: 'Notes' }).personalTerms.includes('充电宝'), false)

    // Export shared lexicon file for bidirectional reuse
    const exp = exportSayloLexicon(mem.voiceLearnedTerms(), join(root, 'saylo-lexicon.txt'))
    assert.ok(exp)
    assert.match(readFileSync(exp, 'utf8'), /DeepSeek\t\t5/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
