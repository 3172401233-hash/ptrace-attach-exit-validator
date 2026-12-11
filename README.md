# ptrace-attach-exit-validator

零第三方依赖的 Node.js 24 ESM 确定性校验器。它用进程内状态机复现调试监督器滚动重启时，
多线程目标同时经历信号停止、系统调用事件、组停止与线程退出的完整事故时间线，并验证：
每个 tracee 线程在任意时刻只接受一个当前调试代次的停止 / 恢复 / 信号注入 / 分离操作；
旧监督器不能继续控制已被 PID 复用的新进程；重复 attach、组事件和退出通知只产生一次有效结果；
新监督器重启后完整接管或显式放弃，不留永久停止线程或无法回收的僵尸；恢复时限、吞吐 / P99 SLO
和五类内存台账的真实上限全部可机器校验。

本项目是可重复运行的权威语义回归基线，不是常驻 ptrace 调试服务，也不依赖真实目标进程；
`tools/real_ptrace_smoke.py` 额外提供一段真实 Linux 内核 ptrace 冒烟证据（仅追踪自己拉起的
子进程，可选运行）。

## 一分钟运行

要求 Node.js `>= 24`（当前环境 `v24.16.0`），无需 `npm install`（零依赖）。

```bash
npm test                       # node:test，31 个测试全部通过
bash run_checks.sh             # 语法检查 + 测试 + 示例严格回放 + quick/full 验收 + 真实 ptrace 冒烟
node validate.js demo          # 打印 76 项战役检查
node validate.js acceptance    # 生成 artifacts/acceptance-report.json（14 个顶层门禁全 true）
node validate.js validate examples/rolling-restart-scenario.json --strict
python3 tools/real_ptrace_smoke.py --output artifacts/real-ptrace-smoke.json
```

最近一次 `bash run_checks.sh` 的实测结果（确定性数字，重跑一致）：

- Node 内置测试：`31/31` 通过。
- 规范战役：`76/76` 检查通过，其中剧本断言 `68/68`、朴素负对照 `6/6`、SLO 与真实引擎探针各 1。
- 资源容量检查：`8/8` 通过；验收报告 `ok=true`，`14/14` 门禁为 true。
- 示例场景严格回放：`68/68` 断言，重复内核事件去重 `4` 次。
- 配对 SLO 模型（full，15360 个操作样本）：吞吐比值 `0.937644`（门禁 `>= 0.75`），
  P99 比值 `1.008597`（门禁 `<= 1.15`），建模恢复耗时 `120.899 ms`（门禁 `<= 2000 ms`）。
- 真实引擎热路径探针：`24000` 次调用 `0` 失败，接管实测最大 `0.324 ms`，P99 `0.0228 ms`，
  约 `1.24e5 ops/s`。
- 规范战役终态内存台账：`154` 个条目 / `37806` 字节，全部注册表在条目数与字节双上限内。
- 真实内核 ptrace 冒烟（WSL2 内核 6.18，`ptrace_scope=1`）：4 个线程全部 attach 并收到
  SIGSTOP，重复 attach 被内核以 EPERM 拒绝，停止态 detach 全部成功且目标继续运行，
  整段 `219 ms`，`8/8` 检查通过。

## 题面事故与安全规则映射

| 题面现象 / 要求 | 权威引擎规则 | 实现位置 | 对应检查 |
| --- | --- | --- | --- |
| 旧监督器保留部分 attach 状态，重启后新监督器接管同一线程组 | 每次监督器启动分配不可变 `generation`；重启先 `fenceGeneration` 旧代，旧 attach 记录保留但标记 `superseded/detached`，授权一律先验代次 | `src/engine.js` `startSupervisor/fenceGeneration/_generationGate/attach/takeoverGroup` | `old_supervisor_generation_fenced`、`old_web_attachments_superseded` |
| 旧监督器迟到恢复落到 PID 被复用的新进程 | 身份 = `(tgid,tid,incarnation)`，`incarnation` 等价 `/proc/<pid>/stat` starttime + boot id；操作授权**先做身份核验再做代次**，当前 PID 属主化身不匹配即 `identity_mismatch/pid_reused`，绝不触碰新组 | `src/engine.js` `_resolveForOperation/_liveGroupForPid`、`src/identity.js` | `late_resume_stale_incarnation_rejected_by_identity`、`no_attachment_created_for_reused_incarnation`、`reused_*_remains_running_unowned` |
| 每个 tracee 线程任意时刻只能接受一个当前代次的停止/恢复/信号/分离 | 每线程一个 `activeOps` 闸；`holdOperation` 占用，`finishOp/releaseOperation` 释放；占用期间第二个同类操作返回 `thread_op_busy`，四种操作全部走同一闸 | `src/engine.js` `holdOperation/releaseOperation/stopThread/resumeThread/injectSignal/detachThread` | `concurrent_stop_while_op_in_flight_rejected`、`concurrent_resume_while_op_in_flight_rejected`、`all_per_thread_operation_gates_released` |
| 旧代次仍尝试四种操作 | 代次栅栏覆盖全部操作种类；fence 后 stop/resume/signal/detach/attach 均返回 `generation_fenced` 且不改状态 | `src/engine.js` `_generationGate` | `old_generation_stop/resume/signal_inject/detach_rejected`、`pid_only_late_resume_blocked_by_generation_fence` |
| 重复 attach | `requestId` 请求级幂等缓存 + 同代次活跃附件自然幂等（`already_attached`）；接管时旧记录转 `superseded`，每线程始终只有一个当前附件 | `src/engine.js` `attach/_cacheRequest/_reattachForTakeover` | `duplicate_attach_same_request_is_replayed`、`one_active_attachment_per_web_thread_under_gen1`、`new_web_attachments_active` |
| 同一线程组事件被重复上报 | 事件稳定去重键 `evt:<kind>:<group>:<scope>:<seq|eventId>`；第二次投递返回 `deduped=true` 且不产生状态迁移 / 通知 | `src/engine.js` `ingestEvent/_eventDedupKey`、`src/bounded.js` LRU `BoundedMap` | `duplicate_web_group_stop_is_deduped`、`duplicate_web_group_exit_is_deduped`、`batch_duplicate_group_stop_deduped`、`batch_duplicate_exit_deduped` |
| 客户端收到两个退出码 | 退出通知用确定性通知 ID `n:<client>:<dedupKey>` 幂等落账；每客户端 `exitCodes` 以组键唯一；组退出只生成一条 `exit` 通知 | `src/engine.js` `_emitNotice`、`ingestEvent` 的 `group-exit` 分支 | `client_alpha_receives_exit_code_77_once`、`client_beta_receives_exit_code_42_once`、`client_alpha/beta_drain_has_one_exit` |
| 目标中仍有线程保持停止 | 接管策略 `resume` 对所有已停止线程显式恢复并核对 prior stopKind；`hold` 仅用于显式保留且必须有当前活跃属主；终态不变量拒绝“停止但属主已 fence” | `src/engine.js` `takeoverGroup`、`checkInvariants` | `new_generation_takes_over_web_group_fully`（attached=5,resumed=5）、`no_thread_left_permanently_stopped` |
| 监督器重启后必须完整接管或明确放弃 | 主组 web 与 batch 走完整 `takeover`；adhoc 组走 `abandonGroup`：逐条 detach、清空属主、线程恢复运行、组标记 `abandoned` | `src/engine.js` `takeoverGroup/abandonGroup/rollingRestart` | `batch_group_takeover_reconciled`、`adhoc_group_explicitly_abandoned`、`abandoned_adhoc_traffic_continues` |
| 线程退出 / 组退出后无法回收 | `thread-exit` / `group-exit` 置 exited 并写退出台账；`reap` 对应 waitpid 回收；终态扫描 `unreaped_exited_thread/group` | `src/engine.js` `reap`、`checkInvariants` | `worker_thread_exit_recorded/reaped`、`web_group_reaped`、`batch_group_reaped`、`no_unreaped_threads_or_groups` |
| 调试服务 2 秒内恢复 | 每次接管 / 放弃用 `performance.now()` 实测墙钟并写 `withinDeadline`；SLO 模型另含 120ms 固定切换 + 每线程对账成本；门禁 `recoveryDeadlineMs=2000` | `src/engine.js`、`src/performance.js`、`src/acceptance.js` | `takeover_completes_within_2_seconds`、门禁 `recovery_within_2_seconds` |
| 吞吐 ≥ 基线 75%、P99 增幅 ≤ 15% | 同种子配对确定性负载（基线单代次 vs 滚动重启 + 守卫/去重/接管开销），按微秒成本模型计算吞吐与 P99；另跑真实引擎操作探针 | `src/performance.js` `runDeterministicSlo/runEngineProbe` | 检查 `slo_throughput_at_least_75_percent_and_p99_at_most_115_percent`、门禁 `throughput_floor_0_75` / `p99_overhead_max_1_15` |
| attach / 待发信号 / 停止事件 / 线程组关系 / 退出通知内存有真实上限 | 五类台账全部是同时限制条目数与 UTF-8 JSON 字节数的 `BoundedMap` / 环形 `BoundedRing`；超限拒绝或 LRU/环形淘汰并计数；资源检查逐项打满验证 | `src/config.js` `CAPS`、`src/bounded.js`、`src/resources.js` | `resource_budget` 8 项、门禁 `memory_real_caps`、`canonical_chaos_memory_within_all_real_caps` |
| 未受影响进程保持正常执行 | 独立进程 `cache`（tgid 2000，3 线程）从不 attach，重启前后持续推进 40→100→120→150；另有被显式放弃的 adhoc 继续推进 | `src/scenario.js` 时间线 Phase A/F | `cache_traffic_reaches_150_after_all_chaos`、`cache_process_never_attached`、`unaffected_cache_progress_before_restart` |
| 缺少反证时无法证明修复有效 | `src/legacy.js` 朴素引擎只按 PID 寻址、无代次 / 化身校验、无去重、无操作闸、重启不对账，稳定复现 PID 复用误控、双组事件、双退出码、重叠操作、线程残留停止 6 类症状 | `src/legacy.js` `runLegacyReproduction` | 6 个 `legacy_*` 检查、门禁 `legacy_negative_control_reproduces_incident` |

## 确定性时间线

剧本使用固定虚拟时钟 `1797000000000`，共 130 个脚本步骤（68 个断言），
同样的脚本序列化在 `examples/rolling-restart-scenario.json`：

1. Phase A：未受影响的 `cache`（tgid 2000，线程 2000-2002）先推进 40 个工作量单位。
2. Phase B：旧代次 `gen-1` 附加 `web`（tgid 1000#1，线程 1000-1004）与 `adhoc`（4000）、
   `batch`（3000）；注入 SIGTERM 停止、`write` 的 syscall entry/exit、SIGUSR1 排队投递；
   用 hold 闸验证同线程并发操作被拒；web 组停止事件重复投递两次。
3. Phase C：`gen-1` 被 fence；旧代次四种操作全部 `generation_fenced`；`gen-2` 启动并完整
   接管 web（5 线程全部对账恢复）与 batch（2 线程），显式放弃 adhoc（2 线程 detach 后运行）。
4. Phase D：web 线程 1004 退出并回收；web 组以退出码 77 退出，组退出事件重复一次，
   `client-alpha` 恰好收到一个 77；回收组后 PID 1000 被无关新进程 `replacer`（incarnation 2，
   线程 1000/4001）复用；携带旧化身的迟到 resume 被身份层拒绝，PID-only 迟到请求被代次层拒绝，
   旧化身迟到事件同样拒绝，新进程始终 running 且无附件。
5. Phase E：`batch` 组停止与退出码 42 的事件各重复一次，`client-beta` 恰好收到一个 42，组回收。
6. Phase F：cache 累计推进到 150 且从未被附加；断言操作闸全释放、台账不超 cap、
   引擎不变量成立、无残留停止线程、无僵尸。

## 有界内存台账

所有容量在 `src/config.js` 的 `CAPS` 中集中声明，构造引擎时注入；每个注册表的
`snapshot()` 都返回 `entries/maxEntries/bytes/maxBytes/rejected/evicted` 与两个布尔上限：

| 注册表 | 类型 | 条目上限 | 字节上限 | 超限策略 |
| --- | --- | ---: | ---: | --- |
| `traceeThreads` | BoundedMap | 1024 | 512 KiB | 拒绝 |
| `threadGroups`（线程组关系） | BoundedMap | 128 | 128 KiB | 拒绝 |
| `attachments`（attach 状态） | BoundedMap | 512 | 256 KiB | 拒绝（接管保留旧代记录） |
| `pendingSignals`（待发送信号） | BoundedMap | 256 | 64 KiB | 协议层返回 `pending_signal_capacity` |
| `stopEvents`（停止事件流） | BoundedRing | 1024 | 256 KiB | 环形淘汰最旧 |
| `exitNotices`（退出通知） | BoundedMap | 512 | 128 KiB | 拒绝 |
| `eventDedup`（去重键） | BoundedMap LRU | 4096 | 512 KiB | LRU 淘汰 |
| `clientNotifications` | BoundedMap | 2048 | 256 KiB | 幂等 ID 去重 |
| `clientOutbox`（每客户端） | BoundedRing | 512 | 64 KiB | 环形淘汰 |
| `opAudit`（操作审计） | BoundedRing | 4096 | 512 KiB | 环形淘汰 |

`src/resources.js` 的 8 项检查分别打满条目上限、字节上限、环形淘汰、attach 反压、
信号队列反压、5000 条停止事件洪泛、组/退出/去重上限与混沌回放后的全台账核算。

## 目录结构

- `validate.js`：CLI 入口，子命令 `demo` / `acceptance` / `validate <scenario.json>`。
- `src/config.js`：SLO 阈值、全部内存上限、拒绝码。
- `src/errors.js`：类型化错误与协议拒绝信封。
- `src/bounded.js`：`BoundedMap`（条目 + UTF-8 字节双限、LRU）、`BoundedRing`、字节记账。
- `src/identity.js`：`groupKey/threadKey` 化身身份、确定性 PRNG、百分位、同步计时。
- `src/engine.js`：权威 `SupervisorEngine`（代次、身份、操作闸、事件去重、通知、接管/放弃、回收、不变量）。
- `src/legacy.js`：无围栏朴素引擎与事故负对照复现。
- `src/script-runner.js`：声明式剧本执行器与断言 DSL。
- `src/scenario.js`：`canonicalSpec()` 规范时间线与 `runCanonicalCampaign()` 76 项检查编排。
- `src/performance.js`：配对确定性 SLO 模型与真实引擎探针。
- `src/resources.js`：8 项真实容量检查。
- `src/acceptance.js`：14 个顶层门禁、报告结构与 JSON 落盘。
- `src/loader.js`：场景文件加载与报告序列化。
- `examples/rolling-restart-scenario.json`：规范剧本的可执行 JSON 副本（与 `canonicalSpec()` 深相等，有测试守护）。
- `test/`：7 个 `node:test` 文件共 31 个测试。
- `tools/real_ptrace_smoke.py`：可选真实内核 ptrace 冒烟（仅标准库）。
- `run_checks.sh`：一键全量校验。
- `artifacts/acceptance-report.json`、`artifacts/acceptance-quick.json`、
  `artifacts/real-ptrace-smoke.json`：最近一次运行的机器可读证据。

## CLI 与库接口

```bash
node validate.js demo --quick          # 快速战役（负载更小，检查项不变）
node validate.js acceptance --quick --output artifacts/acceptance-quick.json
node validate.js acceptance            # 全量验收并写 artifacts/acceptance-report.json
node validate.js validate examples/rolling-restart-scenario.json --strict
```

`validate` 输出包含 `ok`、`asserts[]`、`gateResults[]`、`failures[]`、`invariants`、
`summary`、`memory`、`metrics` 与可选 `slo`；`--strict` 下任一断言 / 门禁失败即退出码 1。

也可以作为库使用：

```js
import { SupervisorEngine } from "./src/engine.js";
import { runCanonicalCampaign } from "./src/scenario.js";
import { runScenario } from "./src/script-runner.js";

const engine = new SupervisorEngine();
engine.startSupervisor({ generation: "gen-1" });
engine.registerProcess({ tgid: 1000, incarnation: 1, threads: [1000, 1001] });
engine.attach({ generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1 });
// 所有协议拒绝都返回 { ok:false, code, details }，不抛异常；容量错误为类型化异常。

const campaign = runCanonicalCampaign();   // campaign.ok === true
const replay = runScenario(spec);         // 任意符合 schema 的剧本
```

场景 JSON 的 `script` 支持的操作：`supervisor.start/fence`、`client.add/subscribe/drain`、
`process.register/reuse`、`attach`、`op.hold/release`、`stop/resume/inject-signal/detach`、
`kernel.event`（`signal-stop/syscall-entry/syscall-exit/group-stop/thread-exit/group-exit`）、
`reap`、`traffic.tick`、`clock/tick`、`assert`。断言谓词支持 `last/last_code/thread/group/
attachment_count/registry/client_exit_code/client_stat/drain_count/traffic/invariants/metric/
recovery_deadline/no_stopped_threads/no_zombies`。

## 测试

```bash
npm test                 # 等价于 node --test test/*.test.js
node --test test/engine.test.js
```

- `test/bounded.test.js`：双上限、字节记账、LRU、环形淘汰。
- `test/identity.test.js`：化身键、确定性随机、百分位。
- `test/engine.test.js`：代次栅栏、PID 复用身份拒绝、操作闸、去重与唯一退出码、
  接管 / 放弃、不变量能捕获“fence 后不对账”、信号投递。
- `test/campaign.test.js`：76 项战役全绿、关键检查齐全、负对照症状全部复现、
  示例 JSON 与规范 spec 深相等且 strict 回放通过、验收报告 14 门禁全 true。
- `test/performance.test.js`：SLO 门禁与可复现性、真实探针零失败。
- `test/resources.test.js`：8 项容量检查与五类台账证据。
- `test/cli.test.js`：三个 CLI 命令的子进程级契约。

## 边界声明

- 这是**确定性语义校验器 / 回归基线**：时间线、延迟成本与 SLO 比值来自固定种子的模型和
  进程内真实引擎探针，不启动真实调试服务，也不压测内核 ptrace 路径；
  `tools/real_ptrace_smoke.py` 仅证明所建模的 attach / 停止 / 重复 attach 拒绝 / detach
  机制在本机 Linux 内核上成立，不替代完整的多监督器故障注入。
- 模型中的 `incarnation` 对应真实系统里 PID 复用防护所需的稳定化身（如
  `/proc/<pid>/stat` 的 `starttime` 与 boot id 组合）；真实实现应在每次 ptrace 操作前
  校验缓存身份，而不是只传 PID。
- 所有数字均由本仓库代码在 Node `v24.16.0` / Ubuntu（WSL2 内核 6.18）下实测或确定性计算，
  重跑 `bash run_checks.sh` 可复现；性能比值是配对模型结果，用于门禁而非生产基准承诺。
