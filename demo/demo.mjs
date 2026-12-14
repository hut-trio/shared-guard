// demo.mjs —— 60 秒看懂这个闸拦什么
//
// 跑法：node demo/demo.mjs
// 全部写在系统临时目录，跑完即删，不碰任何真实文件。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-guard-demo-'))
process.env.GUARD_LEDGER = path.join(dir, 'ledger.jsonl')
process.env.GUARD_AUDIT = path.join(dir, 'audit.log')
process.env.GUARD_KNOWN = 'alice,bob,owner,manual'

const {
  appendMessage, rewriteLedger, makeMid, enforce, registerPolicy, CODE
} = await import('../src/shared-guard.mjs')

console.log('— 1. 正常追加两条 —')
console.log(appendMessage({ from: 'alice', text: 'hello from alice' }))
console.log(appendMessage({ from: 'bob', text: 'hello from bob' }))

console.log('\n— 2. 同一 mid 重试：只落一条 —')
const mid = makeMid('demo-retry')
console.log(appendMessage({ from: 'alice', text: 'retry me', mid }))
console.log(appendMessage({ from: 'alice', text: 'retry me', mid }))

console.log('\n— 3. 拿旧内存清单整份重写：被拒 —')
console.log(rewriteLedger([{ from: 'alice', text: 'stale snapshot' }], { why: 'demo' }))

console.log('\n— 4. 出口判决：策略一票否决 —')
registerPolicy('demo.no-secret', (rec) => (/secret/i.test(rec.text)
  ? { ok: false, rule: 'X-SECRET', reason: 'do not send secrets to the group' }
  : { ok: true }))
console.log(enforce({ channel: 'group', kind: 'chat', text: 'normal text', from: 'bob' }))
console.log(enforce({ channel: 'group', kind: 'chat', text: 'the secret is 42', from: 'bob' }))

console.log('\n— 5. 审计文件长这样 —')
console.log(fs.readFileSync(process.env.GUARD_AUDIT, 'utf8'))

fs.rmSync(dir, { recursive: true, force: true })
process.exit(CODE.OK)
