# 港区温漂基准器：预约移交与测点复用（Node.js）

两个合成卸货站（端口）共用一只**带内部温度记录的参考器**。参考器在室外/日照下放置越久，
自身漂移上界越大：同一份读数可以证明公差较宽的 A 站验收，却未必满足公差更窄的 B 站。
本项目用零依赖 Node.js（ESM，Node 22）实现一套可运行、可测试的引擎，让本地设备
**实际按温度履历、稳定窗口、许可方向与公差预算核验校准**，并管理参考器的交接、试读、
段隔离、预约排程与改期因果。

- 资料入口仍为 `inputs/case.json`，`inspect-inputs.mjs` 只做文件与 JSON 外层检查（保持不变）。
- 核心引擎在 `src/`，CLI 在 `src/cli.mjs`，验收脚本 `verify.mjs`，测试在 `test/`。
- 可载入**新的合成端口、参考器与预约**（见 `examples/`），接受交接与试读，
  查询“哪些资格能出具”，并解释“为何一处申请使另一处需要改期”。

## 本地运行

```sh
npm ci --ignore-scripts --no-audit --no-fund   # 本项目无运行时依赖
node inspect-inputs.mjs                         # 检查 inputs/ 资料（输出文件名与字节数）
node verify.mjs                                 # 端到端验收 15 项锚点结论（npm run verify）
npm test                                       # node --test，52 个测试全部通过
node src/cli.mjs                                # 对内置 inputs/case.json 输出完整 JSON 报告
npm start                                       # 同一份报告的中文可读版
```

可向检查入口传入另一个资料目录：`node inspect-inputs.mjs /path/to/inputs`。

## 种子案例的确定结论（引擎实际算出，不是硬编码）

`inputs/case.json` 的时间轴为整数 tick `0..8`；R 代次 `boot=3`、`baseError=1`、
`ratePerTick=1`，温度档 `shade=0 / sun=1`（每 tick 漂移上界），暴露履历
`[0,1] shade`、`[1,8] sun`；运输时长 `transferTicks=2`。

| 证据 / 情景 | 引擎判定 | 关键数值与理由 |
| --- | --- | --- |
| `sample A R @t=1` | ✅ 出具资格 `A/R@1` | `U_R(1)=1 + 阴凉 1 时长×0 = 1 ≤ A.errorMax=3`；稳定交集 `A.stable[0,3] ∩ R 记录区间[0,8] = [0,3]` 含 t=1 |
| `sample B R @t=6` | ❌ 拒绝 | `U_R(6)=1 + 日照 [1,6] 时长 5×1 = 6 > B.errorMax=2`，余量 −4；窗口/方向均合法，唯预算不满足 |
| `sample B Q @t=6` | ✅ 出具资格 `B/Q@6` | 本地固定误差参考 Q：`U_Q=baseError=2`，自身有效窗 `valid=[5,8]` 含 t=6；`2 ≤ 2` 等号成立 |
| `accept R A @0` → `release R A @3` → `accept R B @5` | ✅ 移交合法 | 运输 Δ=5−3=2 = `transferTicks`；t=5 为 B 稳定期 `[5,8]` 起点，落地确认与稳定期恰好衔接 |
| `control.foreignReading`：B/R @6 自报 `boot=2` | ⚠️ 检出代次中途变化 | 与登记代次 3 不符 → 隔离 R 在 B 的整个 custody 段 `[5,8]`；`A/R@1` 旧区间与 `B/Q@6` 仍可独立查询 |
| `control.lateTransport=4` | ⏳ 迟到情景 | 释放@3 + 4 → 最早落地 t=7；`U_R(7)=7`，剩余稳定期 `[7,8]`；B 窄规格(2)不能用 R 宣告完成；本地 Q（U=2）仍可出证，或重新安排 |
| `control.shaded`：全程 `shade` | 🌤 温度反事实 | 所有时刻 `U_R=1`；`B/R@6` 转为可出具（1≤2）——证明驻场温度履历是窄公差能否成立的关键 |
| `shaded + foreignReading` 组合 | ⚠️ 隔离优先 | 阴凉下 B/R 计量本可出证，但代次不符触发段隔离，`B/R` 仍不得出具，只剩 `A/R@1`、`B/Q@6` |

`node verify.mjs` 会逐项核对上表（以及两个 `examples/` 合成情景），全部通过才输出 `VERIFY OK`。

## 领域规则（实现与约定）

### 1. 时间与区间

- 区间写成 `[start,end]`，整数 tick。判定时刻是否属于窗口/稳定期/有效期用**闭区间** `start ≤ t ≤ end`。
- 漂移“按持续时间累计”按连续时长积分：分段 `[s,e]` 与累计视野 `[0,t]` 的重叠时长为
  `max(0, min(e,t) − max(s,0))`。因此相邻分段 `[0,1]`、`[1,8]` 共用端点不会重复计费（时长 1 与 7）。
- `exposure` 未覆盖的时段**不能假定阴凉**：按 `profiles` 中最大每 tick 上界保守计费，
  并在 `breakdown` 中给出 `uncovered-gap` 明细。
- **运输也计入暴露**：运输腿落在同一条内部履历时间轴上时自然累计；排程器另支持 `extraLegs`
  与预约级 `transportTicks / transportProfile`。

### 2. 参考器不确定度

- `recorded`（带内部温度履历，如 R/R2/R3）：

  `U(t) = baseError + ratePerTick × Σ( 温度档每 tick 上界 × 该档覆盖时长 )`

- `fixed`（本地固定误差参考，如 Q/Q2/QN）：`U(t) = baseError`，不做温度累计，
  且只在自身 `stableSpan`（种子字段 `valid`）内可解释。

### 3. 传播条件与方向性

一次 `reference → port(设备)` 的校准只有在以下条件**全部**满足时才出具资格
（实现：`src/windows.mjs::assessPropagation`）：

1. 参考器与端口均存在；`ref` 槽必须是参考器——若传入的是端口/设备 id，直接判
   `DIRECTION_FORBIDDEN`：**兼容是方向性的**，公差宽的旧设备不能反过来当参考器替另一站证明，
   也不允许 `R → A(设备) → B` 式反向链。
2. 采样时刻在端口预约窗口 `port.window`（“同一窗口”）。
3. 采样时刻在端口设备**真实稳定期** `port.stable`。
4. 采样时刻在参考器稳定/记录区间 `ref.stableSpan`（R 的 `maxStableSpan`、Q 的 `valid`）；
   且两个测点真实稳定期的交集非空、采样点落在交集内（`NO_STABLE_OVERLAP`）。
5. `U_ref(t) ≤ port.tolerance`（种子字段 `errorMax`）；等号允许（Q@6 正是 2≤2）。
6. 采样时段未被代次变化隔离（`QUARANTINED_SEGMENT`）。
7. 若参考器需运输到本站，采样时刻不得早于落地确认 `landedAt`（`NOT_LANDED`）。

每个拒绝都带机器可读 `code` 与中文 `message`（含实测数值）。

### 4. 交接、代次变化与段隔离

- `accept`（落地确认）在存在前置 `release` 时强制运输耗时：
  `acceptTick − releaseTick ≥ transportTicks`，否则记 `TRANSPORT_NOT_ELAPSED`
  （但仍给出按最早可达时刻计算的 `landingTick`）。未 `release` 就改投他站记 `MISSING_RELEASE`。
- 每次 accept 开启一个 **custody 段（segment）**，release 关闭；段是隔离与证据分组的边界。
- `trialRead`（试读）可携带参考器内部自报代次 `boot/generation`。与登记代次不符时，
  判定“参考器中途变化”，把包含该时刻的 custody 段整段加入 `quarantine`：
  段内该参考器的样本不得再出具（新样本在评估时被拦截；已出具记录标记 `quarantined` 快照但**保留不删**）。
- 其它段（如第一站 A 的旧区间）与其它参考器（如本地 Q）的确证不受影响，
  可通过 `manager.lookup(station)` 与 `manager.queryEvidence()` 独立查询。
- 顶层资料的 `checkpoints`（独立检查点）在 `replay()` 时同样核验；代次不符走同一隔离路径。

### 5. 预约排程、迟到与改期因果

`src/schedule.mjs` 对预约列表按请求时刻顺序在共享参考器上排程，每条迁入腿同时记录
出发（上一实际工作 tick / 释放时刻）、运输时长、落地确认时刻与温度暴露区间：

- 在 `窗口 ∩ 稳定期 ∩ 参考稳定区间 ∩ [落地, …]` 内扫描最早可行 tick；
  recorded 参考漂移单调不减，预算失败后更晚 tick 不会恢复（`BUDGET_NEVER_MET`）。
- 每个预约给出 `status`（`slot_feasible / reschedule_needed / shared_ref_infeasible_use_local / no_feasible_option`）
  与 `rescheduleOptions`：**改用本地已有参考**、**改到最早可行 tick**、**新开参考周期重排**，
  以及迟到时“只够宽规格就只能就宽规格出证”的明示。
- `detectContention` 对“迁入落地晚于计划时刻/超出稳定期末端”的预约生成
  `SHARED_REFERENCE_CASCADE` 因果对象：驱动申请、被改期申请、完整时间链
  （占用→释放→运输→落地→计划时刻）与中文解释。
- `analyzeLateArrival` 专做迟到梯队分析：计算落地时刻的 U，并对照场景中所有端口公差，
  输出 `specsSatisfiedAtLanding / specsNotSatisfiedAtLanding`——
  例如 `examples/wider-only-late.json` 中迟到落地 t=7 时 `U=7` 满足宽站 W(8)、
  不满足窄站 N(6)，于是 N 的窄规格校准不得宣告完成，只能用本地 QN 或重排。

### 6. 历史校准按原实际时间与设备解释

资格记录 append-only，保存 `actualTime=tick`、`device=station`、参考器代次、当时
U/公差/稳定交集。`lookup(station)` 只读取这些已记录值，**不用当前温度履历或当前代次重算**；
后续隔离只改变记录的 `status/quarantineSnapshot`，不改变其原始计量数值。

## CLI 参考

所有查询命令默认输出 JSON（`--human` 输出中文文本）；错误写 stderr 并以非零退出。
路径参数既可以是相对当前目录的路径，也可以是绝对路径；省略案例路径时使用内置 `inputs/case.json`。

```sh
node src/cli.mjs evaluate [case.json] [--human] [--variant canonical|shaded|late|foreign|late-shaded|foreign-shaded]
node src/cli.mjs inspect [资料目录]
node src/cli.mjs load <scenario.json>
node src/cli.mjs qualify [case.json] [--station A]
node src/cli.mjs lookup <station> [case.json]
node src/cli.mjs schedule [case.json] [--transport <ticks>] [--shaded] [--human]
node src/cli.mjs trial [case.json] [--station B] [--ref R] [--tick 6] [--generation 2]
node src/cli.mjs handover [case.json] --ref R --station B --tick 5 [--release-tick 3] [--transport 2]
node src/cli.mjs explain [case.json] [--human]
```

常用查询示例：

```sh
# 完整报告（含 canonical 回放、排程冲突、foreign/late/shaded 三个控制情景与中文叙述）
node src/cli.mjs evaluate inputs/case.json > report.json

# 哪些资格能出具 / B 站为什么不能用 R 出证
node src/cli.mjs qualify inputs/case.json
node src/cli.mjs qualify inputs/case.json --station B
node src/cli.mjs lookup A

# 接受一次试读（省略参数时采用 case.control.foreignReading）
node src/cli.mjs trial inputs/case.json
node src/cli.mjs trial inputs/case.json --station B --ref R --tick 6 --generation 2

# 交接运输时长核验（迟到 4 tick 的 B 站落地）
node src/cli.mjs handover inputs/case.json --ref R --station B --tick 7 --release-tick 3 --transport 4

# 新合成预约的争用改期解释；--shaded 用全程阴凉履历重算
node src/cli.mjs schedule examples/contention.json
node src/cli.mjs schedule examples/contention.json --transport 1
node src/cli.mjs schedule examples/contention.json --shaded

# 载入新合成端口/参考器/预约并做结构校验
node src/cli.mjs load examples/contention.json
node src/cli.mjs load examples/wider-only-late.json

# 四类核心问题的结构化回答（资格 / 拒绝原因 / 改期因果 / 隔离与保留）
node src/cli.mjs explain inputs/case.json --human
```

`bin/caltransfer.mjs` 是等价的可执行入口（`node bin/caltransfer.mjs qualify inputs/case.json`）。

## 资料格式

### 种子形态（`inputs/case.json`）

顶层字段：`reference`（单数参考器）、`stations`（端口映射，键为站 id）、
`fallbacks`（本地固定参考映射）、`transferTicks`、`events`（事件脚本）、`control`
（`lateTransport` / `foreignReading` / `shaded` 三个挑战旋钮）。

事件元组的参数顺序按种类区分（引擎已处理）：

- 交接类：`["accept"|"release", <refId>, <stationId>, <tick>]`
- 测量/申请类：`["sample"|"request", <stationId>, <refId>, <tick>]`
- 查询：`["lookup", <stationId>]`

### 新合成形态（推荐，见 `examples/`）

```jsonc
{
  "title": "……",
  "transferTicks": 3,
  "references": [
    { "id": "R2", "kind": "recorded", "generation": 7, "baseError": 1, "ratePerTick": 1,
      "maxStableSpan": [0, 12],
      "profiles": { "shade": 0, "sun": 1 },
      "exposure": [ { "span": [0, 12], "profile": "sun" } ] }
  ],
  "ports": [
    { "id": "P1", "name": "一号卸货站", "errorMax": 5,
      "window": [0, 6], "stable": [0, 4], "initialRef": "R2" },
    { "id": "P2", "name": "二号卸货站", "errorMax": 2,
      "window": [4, 12], "stable": [6, 8], "fallback": "Q2" }
  ],
  "fallbacks": [
    { "id": "Q2", "kind": "fixed", "generation": 1, "baseError": 2,
      "valid": [0, 12], "home": "P2" }
  ],
  "appointments": [
    { "id": "APP-P2-01", "port": "P2", "ref": "R2",
      "requestedTick": 5, "workTick": 6, "transportTicks": 3 }
  ],
  "checkpoints": [
    { "id": "CP-1", "port": "P2", "ref": "R2", "tick": 6, "generation": 7, "independent": true }
  ]
}
```

兼容别名：`stations ↔ ports`（对象映射或数组均可）、`errorMax ↔ tolerance`、
`boot ↔ generation`、`maxStableSpan/stable/valid ↔ stableSpan`、
`requestedTick/tick`、`workTick/sampleTick`。载入时做结构与引用完整性校验，
错误带字段与文件名信息。

两个示例：

- `examples/contention.json`：两站争用同一 R2。P1 宽规格在 t=4 用满公差出具后释放，
  3 tick 运输使 P2 计划 t=6 的窄规格申请最早 t=7 落地 → 生成改期因果；P2 可改用 Q2。
- `examples/wider-only-late.json`：迟到 4 tick 后落地 t=7、`U=7` 只够宽站 W(8)、
  不够窄站 N(6)；同时包含外来试读（代次 1 vs 2）与全阴凉反事实。

## 库 API

```js
import {
  loadScenarioSync,            // 从路径/对象载入并规范化
  replayScenario,              // 载入并回放 events + checkpoints，返回 CalibrationManager
  buildFullReport,             // 完整报告（canonical + schedule + controls + answers）
  runVariant,                  // canonical|shaded|late|foreign|... 变体回放
  planAppointments,            // 预约排程 + 改期冲突
  analyzeLateArrival,          // 迟到 / 宽窄规格梯队分析
  assessPropagation,           // 单次传播判定（纯函数）
  directionalCompatibility,    // 方向性兼容矩阵
  driftUpperBound,             // 温度履历漂移累计
} from './src/index.mjs';      // 或包根 ./index.mjs
```

有状态管理机 `CalibrationManager` 的主要方法：`accept / release / request / sample /
trialRead / ingestCheckpoint / replay / lookup / queryEvidence / issuableQualifications /
snapshot`。所有 ID 在每个管理机/排程内独立、确定性生成，便于测试与比对。

最小用法：

```js
import { loadScenarioSync, CalibrationManager } from './src/index.mjs';

const scenario = loadScenarioSync('./inputs/case.json');
const m = new CalibrationManager(scenario).replay();
console.log(m.issuableQualifications().map(q => `${q.station}/${q.ref}@${q.actualTime} U=${q.uncertainty}`));
// => [ 'A/R@1 U=1', 'B/Q@6 U=2' ]

m.trialRead({ station: 'B', ref: 'R', tick: 6, generation: 2 });
console.log(m.quarantine);                 // 隔离 R@B [5,8]
console.log(m.lookup('A').records[0]);     // A 的旧校准仍按 t=1 / 设备 A 解释
```

## 需求对照

| 题目要求 | 实现位置 | 验证 |
| --- | --- | --- |
| Node.js 项目、本地实际核验校准 | `src/drift.mjs`、`src/windows.mjs`、`src/engine.mjs` | `test/drift.test.mjs`、`test/engine-case.test.mjs`、`verify.mjs` |
| 参考器代次 / 内部温度履历 / 独立检查点 / 待校准设备 | `scenario.mjs`（`generation/boot`、`exposure/profiles`、`checkpoints`、`ports`） | `test/drift.test.mjs`、`test/quarantine.test.mjs` |
| 真实稳定期有交集才能传播 | `stableOverlap` + `assessPropagation` 条件 3/4 | `engine-case` 窗口用例 |
| 兼容方向性，宽公差旧设备不能反证参考器 | `DIRECTION_FORBIDDEN`、`directionalCompatibility` | `engine-case`、`quarantine` 方向用例 |
| 中途变化隔离受影响段，其余确证独立查询 | `trialRead` + custody 段 + `quarantine` + `queryEvidence/lookup` | `test/quarantine.test.mjs` |
| 预约兼顾运输时长 / 驻场温度 / 落地确认 | `schedule.mjs` 腿与 `landedAt`、drift 暴露累计 | `test/schedule.test.mjs` |
| 迟到只够宽规格时不得宣告窄规格完成；可用本地参考或重排 | `analyzeLateArrival` 规格梯队 + `rescheduleOptions` | `schedule` 迟到/宽窄用例、`examples/wider-only-late.json` |
| 已有校准按原实际时间和设备解释 | append-only records + `lookup` | `engine-case` 不可变用例 |
| 载入新合成端口/参考器/预约 | `load` CLI + 数组形态 schema + `examples/` | `test/cli.test.mjs`、`drift` 载入用例 |
| 接受交接和试读 | `accept/release/trialRead` + `handover/trial` CLI | `engine-case` 运输用例、`cli` 用例 |
| 查询哪些资格能出具 | `qualify` / `evaluate` / `answers.issuable` | 全部测试与 `verify.mjs` |
| 解释一处申请为何使另一处改期 | `detectContention` 因果链 + `explain` / 中文叙述 | `schedule` 争用用例、`cli` explain 用例、`examples/contention.json` |

## 目录结构

```
inputs/case.json                 种子资料（未改动）
inspect-inputs.mjs               资料入口检查（保持原样）
inspect-inputs.test.mjs          资料入口原有测试
verify.mjs                       端到端验收脚本（15 项锚点）
index.mjs                        包根库入口（re-export src/index.mjs）
bin/caltransfer.mjs             可执行 CLI 包装
src/
  time.mjs                       区间/tick 工具与积分约定
  ids.mjs                        确定性 ID 生成器
  scenario.mjs                   载入、别名归一、结构与引用校验
  drift.mjs                      温度履历漂移上界累计 / 固定误差参考
  windows.mjs                    稳定交集、方向、预算、隔离判定
  schedule.mjs                   移交链、最早可行 tick、预约排程、迟到分析、冲突因果
  engine.mjs                     CalibrationManager：事件回放/交接/试读/隔离/查询
  report.mjs                     完整报告、变体回放、中文报告
  cli.mjs                        命令行
  index.mjs                      库 barrel
test/                            node:test 套件（52 个测试）
examples/                        新合成争用 / 迟到宽窄规格情景
```

## 测试

`npm test` 运行 `node --test`，覆盖：漂移累计与缺口/运输计费（7）、种子回放与
方向/窗口/运输/历史不可变（11）、代次隔离与组合反事实/检查点（8）、排程/迟到/争用/
跨站因果（10）、CLI 子进程契约（13），以及资料入口原有 3 个测试（合计 52）。
测试全部使用临时目录或内置/示例资料，不依赖网络与第三方包。
