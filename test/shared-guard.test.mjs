// shared-guard.test.mjs —— 验收用例（没有测试的规则等于没装）
//
// 跑法：node test/shared-guard.test.mjs
// 全部落在临时目录里，不碰任何真实账本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-guard-'))
const file = path.join(dir, 'ledger.jsonl')
const auditFile = path.join(dir, 'audit.log')
process.env.GUARD_LEDGER = file
process.env.GUARD_AUDIT = auditFile
process.env.GUARD_KNOWN = 'alice,bob,carol,owner,manual'

const {
  appendMessage, rewriteLedger, makeMid, lastSeqOnDisk,
  registerPolicy, listPolicies, verifyOwner, enforce, CODE
} = await import('../src/shared-guard.mjs')

const results = []
function check (name, cond, detail = '') {
  results.push({ name, ok: !!cond })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

// 1. 正常追加，seq 从 1 起
const a = appendMessage({ from: 'alice', text: 'first' })
check('R1 append one record', a.ok && a.seq === 1, `seq=${a.seq}`)

// 2. 同一 mid 重试只落一条
const mid = makeMid('retry-demo')
const b1 = appendMessage({ from: 'bob', text: 'retried', mid })
const b2 = appendMessage({ from: 'bob', text: 'retried', mid })
check('R3 retry with same mid lands once', b1.ok && !b2.ok && b2.code === CODE.BLOCKED, `first seq=${b1.seq}; second: ${b2.reason}`)

// 3. 同一人连发两条「收到」——不同 mid，两条都落
const c1 = appendMessage({ from: 'alice', text: '收到' })
const c2 = appendMessage({ from: 'alice', text: '收到' })
check('R3 two independent sends both land', c1.ok && c2.ok && c2.seq === c1.seq + 1, `${c1.seq} / ${c2.seq}`)

// 4. 旧快照整份重写被拒（会变短）
const bad = rewriteLedger([{ from: 'alice', text: 'only one' }], { why: 'simulated stale snapshot' })
check('R2 shrinking rewrite refused', !bad.ok && bad.code === CODE.BLOCKED, bad.reason)

// 5. force 允许精简，但先留 .bak
const forced = rewriteLedger([{ seq: 1, from: 'alice', text: 'kept one' }], { force: true, why: 'test trim' })
check('R1 forced rewrite leaves backup', forced.ok && fs.existsSync(forced.bak), `bak=${forced.bak ? path.basename(forced.bak) : 'none'}`)

// 6. 未知署名被拒
const e = appendMessage({ from: 'somebody', text: 'impersonate' })
check('R5 unknown sender refused', !e.ok && e.code === CODE.ARG, e.reason)

// 7. 空正文算参数错
const f = appendMessage({ from: 'alice', text: '   ' })
check('R6 empty text is argument error', !f.ok && f.code === CODE.ARG, f.reason)

// 8. 被拦也留审计
const auditTxt = fs.readFileSync(auditFile, 'utf8')
check('R4 refusals are audited', /REFUSE|SKIP/.test(auditTxt), `${auditTxt.split('\n').filter(Boolean).length} lines`)

// 9. 两笔连续追加，seq 不撞号
const p1 = appendMessage({ from: 'alice', text: 'concurrent A' })
const p2 = appendMessage({ from: 'bob', text: 'concurrent B' })
const seqs = [p1.seq, p2.seq].sort((x, y) => x - y)
check('R1 two appends keep seq contiguous', p1.ok && p2.ok && seqs[1] === seqs[0] + 1, seqs.join(' / '))

// 10. 磁盘末 seq 单调
const diskMax = lastSeqOnDisk()
check('R2 last seq on disk is monotonic', diskMax === p2.seq, `disk=${diskMax}`)

// 11. 出口策略扩展点：只拦出口，不拦账本普通写入
const unregSecret = registerPolicy('test.no-secret', (rec) => (/secret|password/.test(rec.text) ? { ok: false, code: CODE.BLOCKED, reason: 'no secrets in chat' } : { ok: true }))
const g0 = appendMessage({ from: 'alice', text: 'my password is 123' })
check('policy does not block ledger append', g0.ok, g0.reason || '')
const g2 = enforce({ channel: 'dm', kind: 'text', text: 'my password is 123', from: 'alice' })
check('policy can veto outbound', !g2.ok && g2.rule === 'test.no-secret', g2.reason || '')
check('policy listed', listPolicies().includes('test.no-secret'), listPolicies().join(','))
unregSecret()

// 11b. 出口策略（如 outbound-guard）按 channel 判断时，不能拦住账本写入
const unregOutbound = registerPolicy('test.outbound-shape', (rec) => (rec.channel ? { ok: true } : { ok: false, rule: 'H0-NO-CHANNEL', reason: '没给 channel，判不了在哪个场景' }))
const ledgerWrite = appendMessage({ from: 'alice', text: 'ledger write while outbound policy registered' })
check('channel-requiring policy does not block ledger writes', ledgerWrite.ok, ledgerWrite.reason || '')
unregOutbound()

// 12. 主人身份只认白名单
const wl = path.join(dir, 'owner.json')
fs.writeFileSync(wl, JSON.stringify({ xiao: ['owner'], douyin: ['uid-1'], qq: [] }))
check('owner whitelist hit', verifyOwner({ channel: 'xiao', id: 'owner', file: wl }).ok, '')
check('non-owner rejected', !verifyOwner({ channel: 'xiao', id: 'someone', file: wl }).ok, verifyOwner({ channel: 'xiao', id: 'someone', file: wl }).reason)
check('empty list is fail-closed', !verifyOwner({ channel: 'qq', id: '12345', file: wl }).ok, verifyOwner({ channel: 'qq', id: '12345', file: wl }).reason)

// 13. enforce() 的三样输出
registerPolicy('test.long-text', (rec) => (rec.text.length > 2000 ? { ok: false, rule: 'X-TOO-LONG', reason: 'too long; write a file instead' } : { ok: true }))
const e1 = enforce({ channel: 'bili', kind: 'comment', text: 'a normal sentence', from: 'bob' })
check('enforce pass carries rule+audit', e1.ok && e1.rule === 'OK' && /PASS/.test(e1.audit), e1.audit)
const e2 = enforce({ channel: 'bili', kind: 'comment', text: 'x'.repeat(2100), from: 'bob' })
check('enforce block carries rule+reason+audit', !e2.ok && e2.rule === 'X-TOO-LONG' && e2.reason && /BLOCK rule=X-TOO-LONG/.test(e2.audit), e2.reason)
const e3 = enforce({ text: 'no channel', from: 'bob' })
check('enforce missing channel is argument error', !e3.ok && e3.rule === 'R6-NO-CHANNEL' && e3.code === CODE.ARG, e3.reason)

// 14. enforce() 把调用方字段（尤其 profile）原样交给策略
const unregProfile = registerPolicy('test.profile-forward', (rec) => (rec.profile === 'internal' ? { ok: true } : { ok: false, rule: 'X-NEEDS-INTERNAL', reason: 'internal only' }))
const pInternal = enforce({ channel: 'group', kind: 'text', text: 'file D:\\demo\\a.txt', from: 'bob', profile: 'internal' })
const pStrict = enforce({ channel: 'group', kind: 'text', text: 'file D:\\demo\\a.txt', from: 'bob' })
check('enforce forwards profile to policies', pInternal.ok && !pStrict.ok && pStrict.rule === 'X-NEEDS-INTERNAL', pStrict.rule)
unregProfile()

// 15. 多进程并发写：跨进程锁保证 seq 不重、不丢、连续
{
  const cdir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-guard-conc-'))
  const ledger2 = path.join(cdir, 'ledger.jsonl')
  const audit2 = path.join(cdir, 'audit.log')
  const child = path.join(cdir, 'child.mjs')
  const modUrl = new URL('../src/shared-guard.mjs', import.meta.url).href
  fs.writeFileSync(child, `const { appendMessage } = await import(${JSON.stringify(modUrl)})\nfor (let i = 0; i < 15; i++) { const r = appendMessage({ from: 'alice', text: 'child ' + process.pid + ' ' + i }); if (!r.ok) { console.error(r.reason); process.exit(1) } }\n`)
  const KIDS = 12
  const codes = await Promise.all(Array.from({ length: KIDS }, () => new Promise((res) => {
    const k = spawn(process.execPath, [child], { env: { ...process.env, GUARD_LEDGER: ledger2, GUARD_AUDIT: audit2 }, stdio: 'ignore' })
    k.on('close', (code) => res(code))
  })))
  const lines = fs.readFileSync(ledger2, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const seqs = lines.map((r) => r.seq).sort((a, b) => a - b)
  check('R1 concurrent appends: 12 children exit 0', codes.every((c) => c === 0), codes.join(','))
  check('R1 concurrent appends: 180 records, seq 1..180 no dup', lines.length === KIDS * 15 && seqs.every((s, i) => s === i + 1), `${lines.length} records, ${seqs[0]}..${seqs[seqs.length - 1]}`)
  fs.rmSync(cdir, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length ? 'FAILED' : 'ALL PASS'}  (${results.length - failed.length}/${results.length})`)
fs.rmSync(dir, { recursive: true, force: true })
process.exit(failed.length ? 1 : 0)
