# Mission 任务内多 agent 协作方案

> 状态：待评审，未实施。本文不修改现行规则。
>
> 调研基线：本仓库 `10e8db4`（`pi-missions@0.2.0`）；项目安装的 pi SDK `0.84.4`；本机 pi CLI/官方文档 `0.85.1`。
> 第三方参考：`nicobailon/pi-subagents`，源码提交 `d0745ae4ddcbd273f50d702e137dd7878d73b227`，包内版本 `0.65.1`。这不等同于确认 npm 当前发布版本。
>
> **用户已确认：第一版做当前任务内多 agent 协作，不做多个计划任务分别并行 DO/CHECK。**
> 下文的工具名称、配置、额度和隔离策略均为建议，尚未获实现批准。

## 1. 结论

**可行，推荐做 Mission 自有的受控委派工具，而不是直接恢复第三方 `subagent` 工具。**

目标体验：

- 简单任务：主 executor 自己做，不创建子 agent。
- 单点委派：主 executor 调 `mission_delegate`，交给一个 worker。
- 可拆任务：同一个工具交给多个 worker 并行实现，各自拥有独立上下文和私有工作副本。
- worker 返回后：主 executor 判断哪些产物值得集成、完成接缝与自测，再调用原来的无参 `mission_submit()`。
- **L0 仍然统一跑 CHECK；worker 的“做完了”永远不等于 Mission PASS。**

推荐第一版的边界是：

> **任务串行，任务内并行；worker 写私有副本，只有宿主受控入口能改主工作区；先全部收束，再统一验收。**

这实现的是真正的实现协作，不只是并行读代码。但首版 worker **没有任意 bash/powershell、不能独立安装依赖或运行测试**；测试由主 executor 在集成后自测，再由 L0 正式核验。需要 worker 独立跑完整工具链，应另加可验证的 OS/容器隔离，不能把 worktree 当沙箱。

## 2. 现有代码给出的事实

### 2.1 不是从零建设 sub-agent

| 现有机制 | 代码落点 | 可复用部分与限制 |
|---|---|---|
| PLAN 并行 Scout | `src/roles/scout.ts:runScouts`、`src/core/scout.ts:evaluateScout` | 独立 SDK 会话、并行收集、结构化结果、额度、进度；只读，无 shell |
| CHECK 独立 Verifier | `src/roles/verifier.ts:runVerifier` | 会话隔离、结构化证据、取消与预算；必须继续只读 |
| CHECK 编排 | `src/check-runner.ts:CheckRunner.run` | hard 脚本、Verifier、`judge()`、归档；不交给协调模型 |
| 相位/任务推进 | `src/core/machine.ts:transition/nextTask` | `phase`、`currentTask` 单值；`nextTask` 顺序前进 |
| 状态提交 | `src/runtime.ts:Runtime.applyEvent` | reducer → 持久化 → effects；关键决策必须继续过此漏斗 |
| 持久化 | `src/store/repository.ts:MissionRepository` | v2 snapshot、generation hash、revision 校验；不是多进程调度器 |
| 工具闸门 | `src/hooks/gate.ts:toolsForPhase/gateCheck` | DO 白名单只有内置工具和 `mission_submit`；第三方工具没有开放 |
| 编辑记账和诊断 | `src/runtime.ts:Runtime.onToolResult` | 只在宿主成功的 edit/write 上记录 touchedFiles、触发增量检查 |
| 模型映射 | `src/roles/models.ts`、`src/core/types.ts:Role` | 已有 executor/scout/verifier 等角色，可添加 worker 分账 |
| 工具块与常驻卡 | `src/ui/scout-view.ts`、`src/ui/dashboard.ts` | 可参考扇出工具块；常驻卡保持单行密排 |

不能原样复制 Scout 的所有生命周期代码：当前 `Runtime.scout()` 没有把宿主取消信号传给 `runScouts()`，`onSessionShutdown()` 主要中止 Verifier。实现 worker 需要更完整的取消和陈旧结果防护，不能假定这些已经具备。

### 2.2 当前反对可写 sub-agent 的理由成立，但不是永远不可实现

`docs/ARCHITECTURE.md` §8.7 和 `AGENTS.md` 的现行约束明确禁止可写子 agent。原因不是 SDK 不支持，而是子会话不经过宿主钩子，导致：

1. 写冻结件绕过 I2；
2. 编辑不进入 touchedFiles，影响机械升档；
3. 编辑级增量检查失联。

**本提案不建议豁免 worker，而建议把真正的主工作区写入重新汇聚到一个受控 Module。** 子 agent 不再能直接写主工作区，准入、路径权限、产物发布和记账都由宿主执行。

因此，实施前需要明确批准对现行“子 agent 一律只读”的规则做限定修改：

> Scout/Verifier 继续只读。实现 worker 可通过受控文件工具修改自己的私有副本；不得直接修改主工作区、Mission 状态或冻结件，不得拥有任意本机执行能力。

这不是已经存在的保证，也不能只改文案就宣称成立。

### 2.3 为什么不需要任务 DAG

用户选择的是：

```text
T1：实现某个功能
  ├─ W1：实现解析逻辑
  ├─ W2：按约定接口补测试
  └─ W3：更新文档
  → 主 executor 集成 → T1 CHECK → T2
```

不是：

```text
T1 DO → T1 CHECK ─┐
T2 DO → T2 ACT   ─┼→ 依赖图调度
T3 DO → T3 CHECK ─┘
```

第一种里 W1/W2/W3 是 **work item（委派工作项）**，不是 `PlanTask`。它们没有独立 AC、attempt、熔断或升级阶梯。故 `currentTask`、任务顺序、里程碑回归和任务级失败签名都可以保留。

## 3. pi 插件机制核对

### 3.1 宿主扩展不是全局权限代理

pi 的扩展是 TypeScript factory，通过 `registerTool`、`on`、`setActiveTools`、`ctx.ui` 等扩展宿主。包入口由 `package.json.pi.extensions` 声明。本项目已经采用这个机制，无需 fork pi。

关键事实：

- `getAllTools()` 返回元数据，没有工具 `execute`；公开 Extension API 没有通用的 `callTool(name,args)`。
- 但扩展之间可以通过 `pi.events` 自行约定协议。因此“不能直接调用工具”不等于“不能跨扩展委派”。
- `tool_call/tool_result` 隶属于各自 `AgentSession` 的 extension runner，不会自动向父会话冒泡。项目安装的 SDK `dist/core/agent-session.js:_installAgentToolHooks` 可直接确认这一点。
- `session.subscribe()` 用于观测；不能把 `tool_execution_start` 当成有阻断能力的权限钩子。
- 默认同一条模型消息里的工具先逐个 preflight，再并行 execute。**前置检查通过，不代表稍后执行时状态仍允许写入。**
- `setActiveTools()` 不是 OS 沙箱，也不能撤销已经进入执行的工具。

### 3.2 SDK 已提供所需积木

项目安装的 `0.84.4` 已确认存在：

- `createAgentSession()`、`SessionManager.inMemory()`、`SettingsManager.inMemory()`；
- `customTools`、显式工具白名单、`ResourceLoader`；
- `DefaultResourceLoader.extensionFactories`，可只装受控的内联扩展；
- `createEditToolDefinition/createWriteToolDefinition` 和可替换文件 operations；
- `withFileMutationQueue()`；
- 会话订阅、`prompt/abort/dispose`。

**推荐优先直接注入受控 customTools，不给 worker 装完整 pi-missions 扩展。** 后者会创建第二个 Runtime、抢 CURRENT、注入父相位工具，并可能递归加载自己。

必须显式控制资源加载：不自动发现用户/项目扩展、MCP、skill、prompt 和配置。项目规范与必要技能可由宿主筛选成文本资料传入，不等于加载它们的可执行能力。也不要把宿主整段对话直接 fork 给 worker。

模型对象不等于完整认证环境。worker 会话需要明确解析 provider/model/auth；宿主自定义 provider 扩展的请求钩子不会自动继承。第一版需验证标准 provider 与项目 `models.json` 路径，无法复现的 provider 返回明确的不可用原因，不静默换后端或更贵模型。

### 3.3 官方示例与第三方插件要分开看

| 参考 | 调研版本的实际做法 | 对本项目的意义 |
|---|---|---|
| pi 官方 `examples/extensions/subagent` | 每个 agent 一个 `spawn` 出的 pi 进程；single/parallel/chain；最多 8 项、4 并发 | 学习工具体验和流式展示，不直接照搬权限模型 |
| `nicobailon/pi-subagents` | 前台进程内 SDK session；后台 detached runner 承载 SDK session | 不能继续用“第三方 subagent 都是 CLI 子进程”的旧结论 |
| 第三方公开 integration API | event-bus RPC、foreground structured delegation、capability ceilings、preflight | 直接集成在技术上可行，但要核对策略能力是否覆盖 Mission |
| 第三方 worktree | 可选私有 worktree、patch/handoff 产物、显式所有权清理 | 可借鉴产物协议；它不是主仓库写保护或 OS 沙箱 |

第三方当前已用 `workflowScript` 表达组合流程，旧顶层 `tasks/chain/parallel` 不再是公开组合接口；不要把官方示例的参数当成第三方最新版接口。

## 4. 路线比较与推荐

| 路线 | 收益 | 主要问题 | 建议 |
|---|---|---|---|
| DO 直接开放第三方 `subagent` | 最少改动、功能很多 | 子工具、脚本、后台任务不受现有 Mission 写入口管理；只是把已有洞放大 | 不选 |
| 经第三方 structured delegation + capability ceiling | 复用生命周期、模型和 UI；有公开协议 | 当前工具名 ceiling 不等于每次写入的路径授权；子工具解析归第三方，不能自动注入我们的发布/记账协议；还需适配另一套运行账本 | 保留候选，不作为首版依赖 |
| 自有 SDK worker，共享主目录直接写 | 接入成本较低、即时看到改动 | 同文件冲突、取消后的半成品、验收时混入兄弟写入；文件队列只解决部分竞态 | 不选 |
| **自有 SDK worker，私有副本 + 受控发布** | 能完整控制工具和产物；不改变 PDCA；复用已有 SDK 经验 | 需要实现副本、发布、恢复和写入汇聚 | **推荐** |
| worktree/容器 + 完整 shell worker | 能独立安装、构建、测试 | worktree 本身不安全；真正沙箱涉及平台、网络、凭据、进程树与挂载策略 | 后续增强 |

为何不先做通用 `AgentBackend`、registry 或多后端 factory：目前真正需要的只是 SDK worker 一种实现。先把具体 Module 做深；有第二个实际后端再提取 Adapter seam，避免为了“以后能接所有插件”先造一套框架。

第三方插件可以与 Mission 一同安装，但 Mission 活跃期间仍不开放其通用执行工具。非 Mission 时按原 profile 恢复。这里约束的是模型的工具能力，不声称能禁止任意已加载扩展自行执行代码或用户手动运行它的命令。

## 5. 对模型暴露的最小 Interface

### 5.1 `mission_delegate`：一项就是单 worker，多项就是并行

建议只在 standard/complex 的 DO、当前任务为 impl 时可用。quick 保持轻量；spike 不获得写实现通路；PLAN 继续用 Scout。

示意参数，不是现有工具：

```json
{
  "reason": "解析器、测试与文档可按已确定接口分别实现",
  "items": [
    {
      "id": "parser",
      "task": "实现既定解析接口，处理空输入和非法 token",
      "writePaths": ["src/parser.ts"],
      "acIds": ["AC1"]
    },
    {
      "id": "tests",
      "task": "按给定接口补充边界用例，不修改解析器实现",
      "writePaths": ["test/parser.test.ts"],
      "acIds": ["AC1", "AC2"]
    }
  ]
}
```

设计约束：

- `items.length = 1` 表示单点委派，`>1` 表示有界并行。不再加 `mode`、chain 或 JavaScript workflow 参数。
- `currentTask`、attempt、generation、模型与能力上限由宿主绑定，不能让模型自填权限身份。
- `writePaths` 首版用精确仓库相对文件路径，可包含将新建的文件；不支持泛化 glob。不同 worker 声明不得重叠，实际产出还要再核对。
- `acIds` 只能引用当前任务关联的冻结 AC，是上下文范围，不是新验收标准。语义上是否真的属于本任务仍靠主模型、独立验收和既有范围约束，不能声称机械判得出。
- 一次委派是阻塞式工具调用：内部多会话同时执行，全部收束后返回；不做 detached 后台任务、运行中 supervisor 问答或递归委派。
- 各 worker 使用同一份基准看到一致的代码。需要新接口时主 executor 先定清接口，再委派；有真依赖则分两次调用或自己串行做。

### 5.2 返回候选产物，不立即宣布集成

```text
batch=B1，task=T1，attempt=1
parser：produced，候选修改 src/parser.ts，产物 R1
 tests：blocked，需要明确空输入的异常类型，无可发布产物

主工作区尚未修改。可选择发布产物，或丢弃后自己完成。
这些状态是执行回执，不是 AC 判定。
```

模型可读内容只包含摘要、阻塞原因、文件列表和稳定产物 id。完整 brief、工具 trace、文件内容与差异留在宿主产物目录，不把 N 份聊天历史回灌主上下文。

### 5.3 `mission_integrate`：发布或丢弃当前批次

```json
{ "batchId": "B1", "accept": ["parser"] }
```

- 主 executor 选择哪些候选实现要进入主工作区；**选择产物是执行决策，不是 PASS 判定**。
- L0 检查身份、基准、路径、类型和 hash 后统一发布。没有符合条件的产物则拒绝，不能模糊套 patch。
- 未选工作项明确丢弃；`accept: []` 表示丢弃整个批次，回到主 executor 自己做。
- 一次发布的所有选中项先全部校验；冲突时整批不开始写，不默认“能套上的先套”。
- 重复调用已完成批次返回原回执；相同 batchId 携带不同选择则报错。
- 不让模型传任意补丁文本、任意目录或任意 commit 给此工具，它只能选择 L0 已封存的本批产物。

这比一个带十几个 action 的通用 `subagent` 工具更小，也把“生成候选”和“修改主工作区”两个真实不同的动作区分开。

## 6. 执行结构与能力控制

```text
宿主 executor（协调者，也可自己写代码）
  │ mission_delegate(items)
  ▼
Runtime.applyEvent(DELEGATION_STARTED)
  │ L0 准入：DO/impl、无挂起、无未结批次、额度、路径
  ▼
委派编排 Module
  ├─ 捕获当前工作区基准 B，不是简单从 HEAD 起步
  ├─ Worker W1：SDK fresh session + 私有副本 B1
  ├─ Worker W2：SDK fresh session + 私有副本 B2
  └─ 封存候选产物与回执 → DELEGATION_COLLECTED
  │
宿主 executor 阅读结果，mission_integrate(accept)
  ▼
受控发布入口：校验 → 发布 → 记账 → 增量诊断
  │ 主 executor 补接缝、自测
  ▼
mission_submit() → 现有 CHECK → judge() → 现有升级/熔断
```

### 6.1 worker 的工具不是直接复制父工具集

首版允许：受控 `read/grep/find/ls/edit/write` + 结构化 `mission_worker_result`。

明确禁止：bash、powershell、任意命令工具、第三方执行工具、任意扩展加载、Git 写操作、`mission_submit/mission_escalate/mission_write_plan/mission_delegate`。

worker 可反复读写自己的代码，最后交 `produced` 或 `blocked` 和摘要。实际文件列表、内容 hash、变更量由宿主比较副本计算，不信任 worker 自报。未交结果、模型报错、超时或取消产生单独执行状态，不伪装成“实现完成”。

建议复用 pi 自带 edit/write 的文本编辑逻辑与截断规则，通过 operations 和薄 customTools 外壳管控文件访问。**包装 API 不等于复制策略**：规范化路径、冻结件、工作项范围及执行身份判据只定义一份，父写入和发布路径调用同一份策略。

### 6.2 私有副本：第一版不要求用户提交或 stash

当前任务可能已经有宿主改动，不能只 `git worktree add HEAD`，否则 worker 看不到真实基线。

建议首版捕获源码副本：

- 以 Git 跟踪文件及非 ignored 的 untracked 文件为候选，读取实际工作区内容，包含已有未提交改动和删除状态。
- 排除 `.git`、Mission 运行/产物目录、依赖缓存、构建产物、凭据及自动加载配置；不会复制整份用户 home 或认证文件。
- 用内容 hash + 文件类型/必要 mode + 缺失标记形成 manifest；原有 index、HEAD、分支不变，不自动 commit/stash/reset。
- 不共享可写硬链接，不以主目录 symlink 代替拷贝；可以后续验证文件系统 reflink 优化，但不能先假定隔离成立。
- 首版仅支持普通文本文件的新建和修改；删除、重命名、二进制、symlink、submodule 和文件 mode 改动由主 executor 处理。必要输入被排除时报告缺失，不能悄悄改变语义。
- 为快照文件数和总字节数设明确上限，超过则拒绝委派并解释，不静默截断源码。非 Git 目录首版不开放该能力，仍可走原单 executor 路径。

`computeGitTreeFingerprint()` 当前把 HEAD/status/diff 拼接起来，**没有纳入 untracked 文件的内容 hash**。它可以继续用于既有补证据逻辑，但不能直接充当并行产物的精确基准。

### 6.3 路径保护必须在实际 I/O 前成立

`cwd` 只是路径解析起点，不限制绝对路径、`../` 或 symlink。需要覆盖：

- 统一处理 `@` 前缀、相对/绝对路径和平台分隔符，转为规范仓库相对路径；
- 现存文件及父目录 `realpath/lstat` 核对；新文件核对最近存在的祖先；
- 拒绝越界路径、符号链接跳转、大小写别名冲突及不支持的文件类型；
- 所有读工具也限定在副本/明确注入的资料内，不默认读取宿主 home；
- worker 只能写自己的精确 `writePaths`，不允许创建链接；
- 主工作区发布时再次核对真实目标，不因为私有副本检查过就放行。

当前 `gateCheck()` 的字符串匹配和 shell 正则属于尽力而为防线，不是完整路径隔离。新执行能力不能只在它旁边再添几条正则。

威胁模型明确为：约束模型可用工具造成的越权/误操作。**本机恶意进程、恶意已加载扩展、任意用户 shell 不在这个应用层机制能隔离的范围内。**

### 6.4 解决同批次工具竞态，不只加一行 gate

危险场景：模型在同一条消息里同时调用 `mission_delegate`、`write` 和 `mission_submit`。pi 的 preflight 可能全看见旧 DO 状态。

因此需要一个共享的 **主工作区执行准入入口**：

1. 宿主内置 mutation-capable 工具（含 shell）在 execute 时重新查状态，登记在途操作；并非只在 `tool_call` 查一次。
2. 委派开始先取得独占阶段，阻止新宿主写操作，等待之前登记的写操作退出，再捕获一致基准。
3. 委派批次处于运行、待选择或发布中时，宿主只允许读取、查看、选择集成/丢弃和取消。主模型不同时写主工作区。
4. `SUBMIT` 的 core handler 必须拒绝未结批次，并与在途写操作形成提交屏障；CHECK 前确定所有应用内写入已停止。
5. 发布完成或丢弃后恢复普通 DO；恢复工具集仍按原 profile。

可使用 pi 的同名内置工具覆盖机制，将执行包装统一路由到上述入口；保留原 schema、details 和渲染契约。它是必要的实现成本，不应藏在“加一个 delegate 工具”里。

`withFileMutationQueue()` 只解决同进程同文件的 read-modify-write 排队，不能替代上述批次级屏障，也不能防主机其他进程修改文件。对于外部编辑器并发修改，发布前 hash 不一致就停止；不承诺无协作外部进程下的多文件原子事务。

## 7. 状态、恢复与发布协议

### 7.1 不新增 Mission 相位，新增批次子状态

在 `MissionState` 增加可选委派状态，旧 snapshot 缺失时规整为空。示意：

```ts
interface DelegationBatch {
  id: string;
  taskId: string;
  attempt: number;
  generation: number;
  ownerToken: string;
  baselineDigest: string;
  status: "running" | "ready" | "integrating" | "settled" | "interrupted";
  items: WorkItemReceipt[];
}
```

单个 Mission 最多一个未结批次，不需要 `Map<TaskId, Phase>` 或第二个 task scheduler。

新增事件建议：`DELEGATION_STARTED`、`DELEGATION_COLLECTED`、`DELEGATION_INTEGRATING`、`DELEGATION_SETTLED`、`DELEGATION_INTERRUPTED`。策略判断在 `core/delegation.ts`，由 `machine.ts` 应用；Runtime 只采集事实和翻译 effects。

每份结果绑定 `(missionId, taskId, attempt, generation, batchId, ownerToken)`，旧任务/旧批次结果不能发布。**不要要求当前 snapshot revision 永远等于启动 revision**：成本等合法记账也会推进 revision；revision 负责一次提交的冲突检测，ownerToken 与业务身份负责结果归属。

### 7.2 不能把并发完成直接扔进未串行化的 applyEvent

现有 Repository 的 revision 检查不能替代同进程事件排队，更不是跨进程原子锁。新增多路回执/成本事件需要：

- 每个 Runtime 串行处理 transition + snapshot 提交；失败不吞掉也不覆盖先前回执；
- 对结果与 usage 做批次/工作项级幂等去重；
- 不把包含 `translateEffects()` 的整个调用套进不可重入锁：现有 `CONFIRM` effect 会再次调用 `applyEvent()`，那样会自锁；提交临界区与 effect 执行要分开处理有序性；
- 一份 Mission 仍只有一个宿主所有者，不声称这次增加了多进程共同写 SNAPSHOT 的能力。

### 7.3 持久化不是保存所有对话

建议在 `missions/state/<id>/delegations/<batchId>/` 下保存宿主拥有的：

- 基准 manifest、工作项 brief；
- worker 候选文件/差异及 hash；
- 有界工具 trace、最终回执、usage；
- 发布 journal（目标路径、发布前/后 hash、选中产物、已完成步骤）。

snapshot 保存批次身份、状态、回执摘要及产物引用，不塞入文件全文。路径由 L0 生成，worker 不获得这个目录的写能力；运行件默认排除版本控制。

### 7.4 发布与崩溃恢复

1. 冻结候选产物；验证选中项身份、路径不重叠、类型、内容 hash、主工作区基准未漂移。
2. journal 落盘，状态进入 integrating；此后阻止 submit 和新的写操作。
3. 按确定顺序发布，每个文件写临时文件后 rename，记录完成进度。先保全原始内容，不破坏用户已有脏改动。
4. 通过状态事件记录实际集成的文件，触发一次合并后的增量检查，最后 settled。

多文件发布不是 filesystem 原子事务。崩溃后不能根据“目录有文件”猜已完成：

- 目标仍为 pre-hash：该步骤未发布；
- 目标为 post-hash：该步骤已发布，可幂等补记；
- 目标既不是 pre 也不是 post：发生未知修改，停机等人，不自动覆盖或 reset；
- journal/候选文件损坏或缺失：同样停机，不将批次直接标 settled。

重启后不自动续跑旧 worker 对话：running → interrupted，封存结果供查看，运行批次取消或重新派发；ready 可以恢复选择；integrating 必须先按 journal 收敛。重派仍消耗额度，不能靠 reload 刷新预算。

取消或 `/mission next`：先撤销 ownerToken 的发布权限并中止全部 worker；有发布中的 journal 必须先收敛或阻断换脑。新会话只从 snapshot 恢复，旧回调既不能写入也不能刷新新 UI。不要在 `session_shutdown` 中同步等待一个依赖宿主回调才能结束的长任务。

## 8. 自主调度、预算与失败语义

### 8.1 模型决定策略，L0 决定是否合法

更新 `templates/phases/do.md` 与 State Card，让 executor 知道自己可以：

- 小改动、共享状态多、同文件密集修改 → 自己做；
- 有单个明确的独立模块 → 一个 worker；
- 互不依赖且写范围不重叠 → 多个 worker；
- 接口未确定 → 先明确接口，不用并行掩盖设计问题；
- worker 失败或候选不值得用 → 丢弃，由主 executor 收尾。

**不用 L0 发明“复杂度分数”决定是否并行，也不让模型决定权限或验收结果。** `reason` 留下调度依据，但非空检查只能保证有说明，不能证明并行一定划算。

PLAN 可以在 approach 中说明哪些部分预计可并行，但不冻结 worker 数量、姓名和每一项临时分工；只要不改变目标、AC 和 PlanTask，DO 不必为了从一个 worker 改两个再走 PLAN。

### 8.2 建议默认额度（需要实验校准）

- feature flag 试运行阶段默认关闭；稳定后 standard/complex 默认 `auto`，允许模型自主选，不强制使用。
- 并发 2，单批最多 4 项；一个任务 attempt 累计最多启动 6 个 worker，先记账再启动。
- 嵌套深度 1（父 → worker，worker 无委派工具）。
- 各 worker 设置总时长/工具调用上限；token/cost 作为报告与后续启动准入依据，不能承诺精确中止正在生成的 token。
- 子任务额度耗尽只收走委派能力，主 executor 仍可完成当前任务；不自动宣布 Mission 失败。

增加独立 `worker` 模型角色，主协调仍是 `executor`。worker 未配置可显式继承 executor 并告知每批实际模型；已配置但不可用则拒绝派发，不静默换贵模型。成本和 token 分账同时保留，重启恢复不能重复累计。

建议配置位于现有 `.pi/pi-missions.json`，模型仍放 `missions/models.json`；不再新增第三套通用 agent 配置系统。

### 8.3 失败归属

| 情况 | 处置 | 算 Task CHECK 失败？ |
|---|---|---|
| worker 模型不可用、报错、超时 | 工作项执行失败/中断；其他路可收束，主 executor 决定丢弃或收尾 | 否 |
| worker 要求扩大 writePaths 或遇到产品决策 | 返回 blocked，不偷偷扩权；主 executor 处理 | 否 |
| 候选越界、损坏、主基准变化 | 禁止发布，保留原因 | 否 |
| 集成后自测失败 | 主 executor 修复；未提交之前不进入 breaker | 否 |
| 正式 CHECK 失败 | 仍归当前 PlanTask，走已有 ACT/熔断 | 是 |

worker 的 `produced` 不是 hard/semi evidence；worker 自报“测试通过”最多是 soft 信息。独立 Verifier 继续 fresh/read-only，不复用 worker 会话，也不因“已经有 reviewer 看过”而跳过。

## 9. UI 与用户控制

复用当前纯渲染风格，不另造 Fleet 产品：

- 工具块：每项状态、实际模型、当前动作、耗时、改动文件数；展开看 brief、候选差异和失败原因。
- 常驻卡：一行 `协作 1/2 · T1 · 2m10s · parser 编辑 …`，仍用 `packLine()`。
- `/mission status` 当前任务详情增加委派批次历史和待集成提示。
- 取消沿用工具 AbortSignal；另提供 `/mission workers cancel` 作为空闲时的明确入口，不新增全局快捷键。
- 非 TUI 环境通过结构化工具结果和文本状态工作，不能强依赖 `ctx.ui.custom()`；TUI 专用能力按 pi 版本检查 `ctx.mode`，不把 `hasUI` 等同于终端。

UI 检验继续三条防线：宽度不变式、样式快照、合法主题色。详情正文折行，常驻卡不折行。

## 10. 代码改动地图

| Module | 建议职责/改动 |
|---|---|
| `src/core/delegation.ts`（新） | 批次准入、额度、结果归属、发布许可、恢复分类；纯函数 |
| `src/core/types.ts` / `machine.ts` | 委派事件与子状态、worker role、SUBMIT/换脑守卫；不改变任务级 PDCA |
| `src/hooks/gate.ts` | DO 能力矩阵、未结批次限制；共享规范化后的路径策略 |
| `src/execution-access.ts`（新） | 主工作区 execute-time 准入、在途操作与发布屏障；宿主工具和发布共用 |
| `src/delegation-runner.ts`（新） | 一次 delegate/collect/integrate 生命周期编排；Runtime 的窄入口调用它 |
| `src/roles/worker.ts`（新） | SDK 会话、受控工具、brief、结构化结果、取消和 usage；不判 AC |
| `src/store/delegation.ts`（新） | 副本、manifest、封存产物、journal 和恢复所需事实采集 |
| `src/store/repository.ts` | 新字段归一化、snapshot 恢复；旧 Mission 可读取 |
| `src/runtime.ts` / `src/index.ts` | 事件有序提交、生命周期清理、写工具包装装配、主区变更记账 |
| `src/tools.ts` | 注册两个工具及严格 schema；`mission_submit` 仍无参 |
| `src/roles/models.ts` / 模型页 | worker 配置、实际生效模型与成本 |
| `src/ui/delegation-view.ts`（新） / 任务详情 | 工具块和批次状态纯渲染 |
| `templates/phases/do.md` / `src/briefs.ts` | 自主委派规则、执行回执与待集成状态 |
| `AGENTS.md` / `docs/ARCHITECTURE.md` / README | 获批准后限定修改“所有子 agent 只读”的规则，记录真实新保证与限制 |

不要把文件 operations、并发池、产物恢复全塞进 `Runtime`，也不要为了少一层文件而让角色 Module 操纵 MissionState。

## 11. 实施顺序与验收

### 第一步：小型技术验证，不接生产写入口

在临时目标仓库验证，不在本仓库创建运行中的 Mission：

1. pi `0.84.4` 下创建两个 fresh SDK worker，以 customTools 包装现有 edit/write operations，确认同名工具实际路由到受控版本。
2. 验证它们不继承宿主扩展、不能用绝对路径/符号链接修改主目录、不能启动 shell。
3. 注入模型失败、创建期间取消、执行期间取消，确认旧回调不能产生可发布结果。
4. 用小规模和较大仓库量副本开销、两路并行的墙钟时间和 token；不要先宣称并行一定快。

退出标准：能力约束可通过工具测试证明、主区零写入、资源能收束；若 SDK/operations 存在无法封闭的调用路径，回到方案评审，不靠提示词兜底。

### 第二步：单 worker 端到端

先把 `items.length=1` 跑通：状态持久化 → 私有实现 → 显式集成 → 记账 → 原 CHECK。实现 journal 和中断恢复，证明一次委派没有拆掉既有不变量。

### 第三步：有界并行

放开 2 路并发、最多 4 项，加入路径重叠拒绝、单路失败隔离、批次额度、同批工具竞态测试。这里不新增另一种执行协议，只扩大已有数组的执行宽度。

### 第四步：真实试运行与默认策略

加入 worker 模型页、工具块和状态详情；用真实任务比较单 executor / 单 worker / 两路 worker 的总耗时、模型开销、人工处理冲突次数、CHECK 通过率，再决定默认启用范围。

### 必测验收矩阵

| 验收点 | 验证 seam |
|---|---|
| 不调用委派时原有 single-executor 流程不变 | `test/runtime.smoke.test.ts` 既有完整循环 |
| 仅 DO impl 可委派，quick/spike/挂起/超额被拒 | `src/core/__tests__/delegation.test.ts` |
| work item 不能伪装成新 PlanTask 或修改 AC | core 事件测试 + repository generation hash 回归 |
| 两个 worker 确实重叠执行，失败一路不丢另一路结果 | 注入可控 session 的 runner 测试，不用时间 sleep 猜并发 |
| worker 无 shell、无第三方工具、无递归/提交/升级工具 | 实际 SDK tool registry 契约测试 |
| 路径穿越、绝对路径、symlink、大小写别名和新文件父目录越界被拒 | 真实临时文件系统的 operations 测试 |
| 主区脏改动、新文件进入基准；原 index/HEAD 不变 | 临时 Git 仓库测试 |
| 同消息 delegate + write + submit 无竞态漏写 | 实际 pi 调度器或等价 preflight/execute 契约测试，双执行顺序覆盖 |
| 候选产生后主区仍未改变；选择集成后只改授权文件 | store/runner 集成测试 |
| 目标被外部编辑、产物 hash 错误、跨 generation 结果不能发布 | 发布许可与临时仓库测试 |
| 发布前/中/后任意中断，不重复套补丁、不覆盖未知修改 | fault injection + journal 恢复测试 |
| 集成文件进入 touchedFiles/publicApi 判定，并触发增量检查 | Runtime 冒烟测试；不是只断言工具返回 files |
| active worker 或未结 journal 时不能 CHECK/换脑 | core + lifecycle 测试 |
| worker 自述完成不触发 PASS；hard 失败仍走原 breaker | Runtime + 真实 core 集成测试 |
| reload/新会话丢弃旧 callback，不重记 usage、不无条件清理产物 | lifecycle/repository 测试 |
| 新 UI 不越界、主题合法、恢复后可查看批次历史 | `test/render.test.ts`、snapshot、`test/theme-colors.test.ts` |

完成后执行 `npm test`、`npx tsc --noEmit`。涉及新 TypeScript 入口还需 Node 原生 type stripping 加载测试，不能只相信 tsc。

## 12. 明确不做与后续方向

首版不做：任务 DAG、任务级多相位、worker 自行验收、通用 JavaScript workflow、递归 agent、脱离宿主运行、跨机器恢复、自动解决集成冲突、worker 任意 shell、第三方 agent 市场和完整 Fleet 管理。

后续若 worker 必须自行运行测试，优先增加**真实隔离的工具执行 Adapter**：只挂载私有副本，主 Mission 状态不可见或只读，认证/网络独立授权，完整中止进程树。要先明确平台支持与信任范围，再决定用容器还是其他沙箱。

只有任务内协作的真实数据证明仍受任务串行限制，才讨论任务级 DAG；那是独立提案，不在这次改动里埋一套半成品调度器。

## 13. 证据索引与调研限制

### 本仓库

- [当前架构与 §8.7 约束](./ARCHITECTURE.md)
- [既有 Verifier SDK 调研](./SUBAGENT-VERIFIER-RESEARCH.md)：保留历史决策背景，不把旧第三方能力结论套到最新版。
- [状态机](../src/core/machine.ts)、[共享类型](../src/core/types.ts)
- [闸门](../src/hooks/gate.ts)、[Runtime](../src/runtime.ts)、[CHECK 编排](../src/check-runner.ts)
- [Scout](../src/roles/scout.ts)、[Verifier](../src/roles/verifier.ts)
- [Repository](../src/store/repository.ts)、[Git 证据](../src/store/git.ts)

### pi 官方资料

以下通过本机安装包完整阅读相关文档，并对关键 SDK 能力核对了项目安装的 `0.84.4` 声明/实现；链接方便读者定位，线上 main 可能继续变化：

- [Extensions](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/docs/extensions.md)：工具事件、同批 preflight、同名覆盖、operations、共享 event bus、会话销毁。
- [SDK](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/docs/sdk.md)：AgentSession、customTools、ResourceLoader、模型认证。
- [Packages](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/docs/packages.md)：包发现和依赖隔离。
- [TUI](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/docs/tui.md)：渲染接口、宽度与主题。
- [官方 subagent 示例](https://github.com/earendil-works/pi-mono/tree/main/packages/coding-agent/examples/extensions/subagent)：与第三方包不同。

### pi-subagents 固定版本资料

- [README](https://github.com/nicobailon/pi-subagents/blob/d0745ae4ddcbd273f50d702e137dd7878d73b227/README.md)
- [公开扩展接口](https://github.com/nicobailon/pi-subagents/blob/d0745ae4ddcbd273f50d702e137dd7878d73b227/docs/extension-api.md)：structured delegation、capability ceilings、preflight、session scope。
- [工作流与 worktree](https://github.com/nicobailon/pi-subagents/blob/d0745ae4ddcbd273f50d702e137dd7878d73b227/docs/workflows.md)：新旧参数迁移、私有 worktree、产物移交。
- [SDK child factory](https://github.com/nicobailon/pi-subagents/blob/d0745ae4ddcbd273f50d702e137dd7878d73b227/src/runs/shared/child-session.ts)：foreground/background 共用会话创建积木。

这是基于源码和文档的设计，不是已跑通的 PoC。没有启动真实 worker、安装第三方插件、验证提案的性能或执行项目测试；未将已有代码中的取消、路径隔离或事件并发薄弱点假定为已修复。
