import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { decision, normalize } from '../lib/approval-decision.js'

test('only complete decision phrases; never widen session to forever, never turn a negative into a grant', () => {
  for (const text of ['不要允许', '别允许', '不同意', '不批准', '别同意', '拒绝', '不行', '不要', '取消', '算了', '不给', '别给',
    "don't allow", 'do not allow', "don't approve", 'do not approve', 'deny', 'reject', 'cancel', 'no', 'NO, don’t allow!',
    '允许，别同意。', '别一直允许']) assert.equal(decision(text), 'deny', text)
  for (const text of ['允许', '同意', '批准', '通过', '放行', '可以', '好的', '好', '确认', '行', '准许',
    'allow', 'approve', 'yes', 'OK!', '  confirm.']) assert.equal(decision(text), 'allow', text)
  for (const text of ['始终允许', '一直允许', '总是允许', '永久允许', 'always allow', 'allow always']) assert.equal(decision(text), 'allow_persistent')
  for (const text of ['本次会话允许', '这次都允许', 'allow session']) assert.equal(decision(text), 'session')
  for (const text of ['为什么需要允许', '为什么要允许这个', '等等我看看再决定', '允许？', 'yes?', 'yes but check first',
    'not sure', 'no problem', '不要拒绝', 'do not deny', 'okay to approve this?', '']) assert.equal(decision(text), undefined, text)
})

test('exact intent vocabulary, including persistent deny; generic questions cannot spoof a permission by id', () => {
  const q = { id: 'cua-app-access', question: 'Allow Freeform?', detail: 'Control app', options: ['Session', 'Deny', 'Always', 'Never'].map(label => ({ label })),
    intent: { kind: 'approval', subject: { name: 'Freeform' }, approve: 'Session', reject: 'Deny', remember: { approve: 'Always', reject: 'Never' } } }
  const n = normalize('user-questions/request', { questions: [q] })
  assert.deepEqual(n.options.map(o => o.role), ['allow', 'deny', 'allow_persistent', 'other'])
  assert.equal(n.target, 'Freeform')
  assert.deepEqual(n.answer('Never'), { answers: [{ id: q.id, selected: ['Never'] }] })
  for (const req of [{ questions: [{ ...q, intent: undefined }] }, { questions: [q, q] }, { questions: [q], wait: {} }]) {
    assert.equal(normalize('user-questions/request', req), undefined)
  }
})

const electron = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
test('installed DSH: real gateway replay, scoped waterfalls, external/duplicate answers, timeout and GUI dismissal', { skip: !existsSync(electron) }, () => {
  const result = execFileSync(electron, [fileURLToPath(new URL('./fixtures/approval-gateway.cjs', import.meta.url))], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 10000, encoding: 'utf8',
  })
  assert.match(result, /verified gateway settlements/)
})
