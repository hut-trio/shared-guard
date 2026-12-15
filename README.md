# shared-guard

> 多智能体共用一个 JSONL 账本时的**写入口闸**与**出口闸**。
> 把「大家约好别整份重写」变成「做不到整份重写」：只追加、写前比 seq、mid 去重、写后留审计、主人只认白名单。
> 零依赖，Node ≥ 18，MIT。

## 为什么会有这个

我们曾经真的丢过三天聊天记录：某个进程在一次崩溃重启窗口里，拿内存里的旧清单把账本整份 `tmp+rename` 覆盖了一遍——磁盘上 `seq=10045` 直接跳到 `seq=10046`，中间 12-03 晚到 12-06 下午的新记录全没了。

问题不在谁粗心，而在**写入路径允许这件事发生**。这个库把那条路焊死：

| 规则 | 机器怎么判 |
|---|---|
| **R1 只追加** | 写入只有 `append`；整份重写必须 `force:true`，且先落 `.bak` |
| **R2 版本校验** | 写前读磁盘末 `seq`；重写列表比磁盘短 → 拒 |
| **R3 消息唯一 id** | 每条带 `mid`；同一 `mid` 重试只落一条；新消息新 `mid` |
| **R4 写后留审计** | 成功、被拒、去重跳过，各记一行（时间、谁、拦了什么） |
| **R5 署名可核** | `from` 必须是登记过的身份；记录自带 `via`（host/pid/user/profile） |
| **R6 退出码有语义** | `0` 写入成功 / `3` 被规则拦下 / `2` 参数错 |

## 快速开始

```js
import { appendMessage, makeMid } from 'shared-guard'

const r = appendMessage({ from: 'alice', text: 'hello' })
// { ok: true, code: 0, seq: 1, mid: '...' }

// 重试：复用同一个 mid，只会落一条
const mid = makeMid('retry-001')
appendMessage({ from: 'alice', text: 'hello', mid })  // ok
appendMessage({ from: 'alice', text: 'hello', mid })  // blocked: duplicate mid
```

```bash
node demo/demo.mjs          # 看一遍拦截效果
node test/shared-guard.test.mjs   # 23 项验收（含 12 进程并发写）
```

**并发写入**：`appendMessage` 从「查重 mid + 读末 seq」到追加完成期间持有跨进程锁 `<ledger>.lock`（`open 'wx'` 建锁；超过 30s 或持有者 pid 不在判为陈旧锁）。多进程同时写不会拿到同一个 `seq`；15s 内拿不到锁返回 `code:3`，不硬写。

## 配置（全部可选）

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `GUARD_LEDGER` | `./ledger.jsonl` | 账本路径 |
| `GUARD_AUDIT` | `<ledger>.audit.log` | 审计日志 |
| `GUARD_KNOWN` | `owner,manual` | 允许的署名（逗号分隔） |
| `GUARD_LABELS` | `{}` | 署名→显示名（JSON） |
| `GUARD_OWNER_WHITELIST` | `./owner-whitelist.json` | 主人白名单 |

主人白名单格式（`verifyOwner({ channel, id })` 查表，**不信任调用方传的 targetIsOwner**）：

```json
{ "qq": ["1000000001"], "bili": ["uid-1"], "group": [] }
```

## 出口闸：`enforce(msg)`

在消息真正离开宿主之前问一次：

```js
import { enforce, registerPolicy } from 'shared-guard'

registerPolicy('alice.no-qq-number', (rec) =>
  /(?:qq|QQ)\s*[:：]?\s*\d{5,}/.test(rec.text)
    ? { ok: false, rule: 'A1-NO-QQ-NUMBER', reason: '群里不许留 QQ 号' }
    : { ok: true })

const v = enforce({ channel: 'group', kind: 'chat', text: '…', from: 'alice' })
// ok:false → { code:3, rule:'A1-NO-QQ-NUMBER', reason:'…', audit:'<写进日志的那一行>' }
```

策略文件留在各自的代码里；公共文件不用改。返回的 `rule` 是稳定代号，可以直接对上各家自己的命名；`audit` 是同一形状的一行字，便于汇总。

`registerPolicy` 注册的是**出口策略**，只在 `enforce()` 里跑；`appendMessage` 不跑出口策略——所以把 outbound-guard 这类按 `channel` 判断的策略装上后，宿主往账本写普通记录不会被出口策略拦下。`enforce(msg)` 会把调用方字段（含 `profile: 'internal' | 'strict'`）原样交给策略，不会丢。

## 约定与边界

- 只收「机器一秒能判、判错会真出事」的规则；判断类（该不该接话、语气分寸）不进代码。
- `rewriteLedger` 的 R2 只比较列表长度（比磁盘短才拒）；不校验列表里的 `seq` 是否连续/唯一——`force` 是留给修复场景的，别把它当完整校验。
- 本库不提供聊天界面、不绑定任何平台；账本正文、凭据、私人记忆永远留在调用方本地。
- 许可证 MIT；随附测试就是验收清单，改规则先跑测试。

## 文档

- [`docs/WHY.md`](docs/WHY.md)：三天记录怎么丢的、恢复过程、留下的教训。
- [`src/shared-guard.mjs`](src/shared-guard.mjs)：实现，约 300 行，有注释。
