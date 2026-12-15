// shared-guard.mjs —— append-only shared ledger with write-time guards
//
// Why: several agents writing into one JSONL ledger. If anyone rewrites the
// whole file from an in-memory list that is older than the disk, records are
// silently lost. This module makes that write path impossible instead of
// "remembering not to do it".
//
// Six hard rules (R1-R6), all machine-checkable:
//   R1 append-only     -- writes only append; a full rewrite needs explicit
//                         force=true and leaves a .bak next to the ledger
//   R2 version check   -- read the last seq on disk before writing; refuse to
//                         rewrite with a shorter list (rollback)
//   R3 message id      -- every record carries a mid; retrying the same mid
//                         lands once, a fresh send gets a fresh mid
//   R4 audit trail     -- every write, pass or block, leaves one audit line
//   R5 known senders   -- from must be a registered identity; records carry
//                         via (host/pid/user/profile)
//   R6 exit codes      -- 0 written / 3 blocked by policy / 2 bad arguments
//
// Concurrency: appendMessage holds a cross-process <ledger>.lock around the
// dedup + last-seq read + append, so parallel writers never share a seq.
// Policies registered with registerPolicy() are OUTBOUND policies and run
// only in enforce(); appendMessage does not run them.
//
// Configuration (all optional, env vars):
//   GUARD_LEDGER            ledger path            (default ./ledger.jsonl)
//   GUARD_AUDIT             audit log path         (default <ledger>.audit.log)
//   GUARD_KNOWN             comma list of senders  (default owner,manual)
//   GUARD_LABELS            JSON map sender->label (default {})
//   GUARD_OWNER_WHITELIST   owner whitelist JSON   (default ./owner-whitelist.json)
//
// Usage:
//   import { appendMessage, makeMid } from 'shared-guard'
//   const r = appendMessage({ from: 'alice', text: 'hello' })
//   if (!r.ok) process.exit(r.code)
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

function env (name, fallback) {
  const v = process.env[name]
  return v === undefined || v === '' ? fallback : v
}

export const LEDGER = env('GUARD_LEDGER', path.join(process.cwd(), 'ledger.jsonl'))
export const AUDIT = env('GUARD_AUDIT', `${LEDGER}.audit.log`)
export const KNOWN = env('GUARD_KNOWN', 'owner,manual').split(',').map((s) => s.trim()).filter(Boolean)
export const LABEL = (() => {
  try { return JSON.parse(env('GUARD_LABELS', '{}')) } catch { return {} }
})()

export const CODE = { OK: 0, ARG: 2, BLOCKED: 3 }

// Extension point: policies live in the caller's own file, the guard just
// asks them in order. One veto blocks the record.
//   registerPolicy('alice.no-secret', rec => /secret/.test(rec.text)
//     ? { ok: false, rule: 'X-SECRET', reason: 'no secrets in chat' } : { ok: true })
const POLICIES = []
export function registerPolicy (name, fn) {
  POLICIES.push({ name, fn })
  return () => {
    const i = POLICIES.findIndex((p) => p.name === name)
    if (i >= 0) POLICIES.splice(i, 1)
  }
}
export function listPolicies () { return POLICIES.map((p) => p.name) }
export function runPoliciesForCheck (rec) { return runPolicies(rec) }
function runPolicies (rec) {
  for (const p of POLICIES) {
    let r
    try { r = p.fn(rec) } catch (e) { r = { ok: false, code: CODE.BLOCKED, reason: `policy ${p.name} threw: ${e.message}` } }
    if (r && r.ok === false) return { ...r, policy: p.name }
  }
  return null
}

function auditLine (line) {
  // re-read every call: tests point GUARD_AUDIT at a temp dir after import
  const target = env('GUARD_AUDIT', AUDIT)
  try {
    fs.appendFileSync(target, `${new Date().toISOString()} | ${line}\n`, 'utf8')
  } catch { /* audit failure must not block the primary write */ }
}

function sleepSync (ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* fall through: retry immediately */ }
}

function pidAlive (pid) {
  const n = Number(pid) || 0
  if (!n || n === process.pid) return false
  try { process.kill(n, 0); return true } catch (e) { return !!(e && e.code === 'EPERM') }
}

// Cross-process lock around the read-last-seq -> append section. Without it
// two writers read the same last seq and both append seq+1 (real report:
// 24 processes -> duplicate seqs). Stale lock: older than staleMs or holder pid gone.
function acquireFileLock (lockPath, { waitMs = 15000, staleMs = 30000, sleepMs = 20 } = {}) {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })) } finally { fs.closeSync(fd) }
      return { ok: true }
    } catch (e) {
      // Windows can report EPERM when another process is creating/deleting the
      // lock at the same instant; treat EEXIST/EPERM/EACCES as "busy, retry".
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') return { ok: false, reason: `lock-unwritable: ${e.code || e.message}` }
      let st = null
      try { st = fs.statSync(lockPath) } catch {
        if (Date.now() >= deadline) return { ok: false, reason: 'ledger lock busy' }
        sleepSync(sleepMs)
        continue
      }
      let holder = 0
      try { holder = Number(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid) || 0 } catch { /* holder still writing the lock file */ }
      const tooOld = Date.now() - st.mtimeMs > staleMs
      const dead = holder > 0 && holder !== process.pid && !pidAlive(holder)
      if (tooOld || dead) {
        const staleName = `${lockPath}.stale.${Date.now()}.${process.pid}`
        try { fs.renameSync(lockPath, staleName); fs.unlinkSync(staleName) } catch { /* someone else cleared it */ }
        continue
      }
      if (Date.now() >= deadline) return { ok: false, reason: `ledger lock busy (holder pid=${holder || '?'})` }
      sleepSync(sleepMs)
    }
  }
}

function releaseFileLock (lockPath) {
  try {
    let holder = 0
    try { holder = Number(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid) || 0 } catch { /* empty/broken lock: treat as ours only if we just created it */ }
    if (!holder || holder === process.pid) fs.unlinkSync(lockPath)
  } catch { /* already gone */ }
}

export function viaOf (extra = {}) {
  return {
    kind: 'script',
    host: process.env.COMPUTERNAME || '',
    pid: process.pid,
    user: process.env.USERNAME || '',
    ...(process.env.DSH_PROFILE ? { profile: process.env.DSH_PROFILE } : {}),
    ...extra
  }
}

// R3: same sentence retried -> same mid; a genuinely new message -> new mid.
export function makeMid (seed) {
  if (seed) return crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 16)
  return crypto.randomBytes(8).toString('hex')
}

function readLines (file = LEDGER) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { return [] }
}

export function lastSeqOnDisk (file = LEDGER) {
  const lines = readLines(file)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const n = Number(JSON.parse(lines[i]).seq)
      if (n > 0) return n
    } catch { /* skip broken line */ }
  }
  return 0
}

// R3: look for the same mid inside the last N lines (count, not wall clock).
export function findMid (mid, windowLines = 2000, file = LEDGER) {
  if (!mid) return null
  const lines = readLines(file).slice(-windowLines)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(lines[i])
      if (o && o.mid === mid) return o
    } catch { /* ignore */ }
  }
  return null
}

// R1 + R2 + R5: append one record. Returns { ok, code, seq?, mid, reason? }.
export function appendMessage ({ from, text, mid, extra = {}, file = LEDGER }) {
  if (!KNOWN.includes(from)) {
    auditLine(`REFUSE unknown-sender from=${from}`)
    return { ok: false, code: CODE.ARG, reason: `unknown sender: ${from}` }
  }
  if (!String(text || '').trim() && !extra.file) {
    auditLine(`REFUSE empty from=${from}`)
    return { ok: false, code: CODE.ARG, reason: 'empty text' }
  }

  const id = mid || makeMid()

  // Everything from "is this mid already here?" to the append happens while
  // holding <file>.lock, so concurrent processes cannot hand out the same seq.
  // Note: registerPolicy policies are OUTBOUND rules and run only in enforce().
  // They must not block ledger writes (outbound policies expect a channel).
  const lockPath = `${file}.lock`
  const lock = acquireFileLock(lockPath)
  if (!lock.ok) {
    auditLine(`ERROR lock mid=${id} ${lock.reason}`)
    return { ok: false, code: CODE.BLOCKED, reason: lock.reason, mid: id }
  }
  try {
    const dup = findMid(id, 2000, file)
    if (dup) {
      auditLine(`SKIP duplicate mid=${id} seq=${dup.seq} from=${from}`)
      return { ok: false, code: CODE.BLOCKED, reason: `duplicate mid=${id} (already seq=${dup.seq})`, mid: id, dup: dup.seq }
    }

    const seq = lastSeqOnDisk(file) + 1
    const rec = { seq, ts: Date.now(), from, text: String(text || ''), mid: id, via: viaOf() }
    Object.assign(rec, extra)
    try {
      fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8')
    } catch (e) {
      auditLine(`ERROR append mid=${id} ${e.message}`)
      return { ok: false, code: CODE.BLOCKED, reason: `append failed: ${e.message}`, mid: id }
    }
    auditLine(`append seq=${seq} mid=${id} from=${from}${rec.file ? ` file=${rec.file.name}` : ''}`)
    return { ok: true, code: CODE.OK, seq, mid: id }
  } finally {
    releaseFileLock(lockPath)
  }
}

// R1 + R2: full rewrite. Without force, refuse anything that shortens the
// ledger; even with force, copy the old file to .bak first.
export function rewriteLedger (list, { force = false, file = LEDGER, why = '' } = {}) {
  const diskMax = lastSeqOnDisk(file)
  const n = Array.isArray(list) ? list.length : 0
  if (!force && n < diskMax) {
    auditLine(`REFUSE rollback-rewrite list=${n} diskLastSeq=${diskMax} why=${why}`)
    return { ok: false, code: CODE.BLOCKED, reason: `rewrite would shrink ledger from ${diskMax} to ${n}; refused`, diskMax, n }
  }
  const bak = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  try { fs.copyFileSync(file, bak) } catch { /* new file: nothing to back up */ }
  const tmp = `${file}.tmp-${process.pid}`
  const out = `${list.map((m) => JSON.stringify(m)).join('\n')}\n`
  fs.writeFileSync(tmp, out, 'utf8')
  fs.renameSync(tmp, file)
  auditLine(`rewrite force=${!!force} list=${n} diskLastSeq=${diskMax} bak=${path.basename(bak)} why=${why}`)
  return { ok: true, code: CODE.OK, bak, n }
}

// R6: one exit path for CLI callers.
export function exitWith (result, { quiet = false } = {}) {
  if (result.ok) {
    if (!quiet) console.log(`posted seq=${result.seq}`)
    process.exit(CODE.OK)
  }
  if (!quiet) console.error(`[blocked] ${result.reason}`)
  process.exit(result.code || CODE.BLOCKED)
}

// ── Owner verification ────────────────────────────────────────────────
// Never trust the caller's "targetIsOwner" flag: the caller supplies channel
// + id, the guard decides by looking up a local whitelist.
export const OWNER_WHITELIST = env('GUARD_OWNER_WHITELIST', path.join(process.cwd(), 'owner-whitelist.json'))

export function verifyOwner ({ channel, id, file } = {}) {
  if (!channel) return { ok: false, reason: 'no channel: cannot decide ownership' }
  let tbl
  try { tbl = JSON.parse(fs.readFileSync(file || OWNER_WHITELIST, 'utf8')) } catch {
    return { ok: false, reason: `owner whitelist unreadable: ${file || OWNER_WHITELIST}` }
  }
  const ids = Array.isArray(tbl[channel]) ? tbl[channel].map(String) : null
  if (!ids) return { ok: false, reason: `channel ${channel} has no registered owner id` }
  if (id === undefined || id === null || String(id) === '') return { ok: false, reason: 'no peer id given' }
  return ids.includes(String(id))
    ? { ok: true, reason: 'whitelist hit' }
    : { ok: false, reason: `${id} is not the owner of ${channel}` }
}

// ── enforce(msg): the outbound verdict ────────────────────────────────
// in:  { channel, kind, text, from, targetId, mid }
// out: { ok, code, rule, reason, audit }
//   rule   stable code that maps onto each agent's own naming
//   reason human readable, can be returned to the user
//   audit  the exact audit line, so every agent logs the same shape
export function enforce (msg = {}) {
  // Keep every caller-supplied field (notably profile: 'internal' | 'strict'
  // and any extra policy inputs); only normalize the base ones our own R-rules read.
  const rec = {
    ...msg,
    from: String(msg.from || 'manual'),
    text: String(msg.text || ''),
    channel: msg.channel,
    kind: msg.kind,
    targetId: msg.targetId,
    mid: msg.mid || '',
    via: viaOf({ kind: 'enforce' })
  }
  const hit = []
  if (!KNOWN.includes(rec.from)) hit.push({ rule: 'R5-UNKNOWN-SENDER', reason: `unknown sender: ${rec.from}` })
  if (!rec.text.trim() && !msg.file) hit.push({ rule: 'R6-EMPTY-TEXT', reason: 'empty text' })
  if (!rec.channel) hit.push({ rule: 'R6-NO-CHANNEL', reason: 'no channel: cannot decide the context' })

  if (!hit.length) {
    for (const p of POLICIES) {
      let r
      try { r = p.fn(rec) } catch (e) { r = { ok: false, rule: p.name, reason: `policy threw: ${e.message}` } }
      if (r && r.ok === false) { hit.push({ rule: r.rule || p.name, reason: r.reason || 'blocked by policy' }); break }
    }
  }

  if (hit.length) {
    const c = hit[0]
    const line = `${new Date().toISOString()} | BLOCK rule=${c.rule} from=${rec.from} channel=${rec.channel || '-'} kind=${rec.kind || '-'} reason=${c.reason}`
    auditLine(line)
    return { ok: false, code: c.rule.startsWith('R6') ? CODE.ARG : CODE.BLOCKED, rule: c.rule, reason: c.reason, audit: line }
  }
  const line = `${new Date().toISOString()} | PASS from=${rec.from} channel=${rec.channel} kind=${rec.kind || '-'}`
  auditLine(line)
  return { ok: true, code: CODE.OK, rule: 'OK', reason: 'pass', audit: line }
}
