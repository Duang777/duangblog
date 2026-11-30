---
author: Duang
pubDatetime: 2026-11-30T21:00:00+08:00
title: "LoopX 深度解析：长程 Agent 的难点不在推理，而在状态提交"
featured: false
draft: false
tags:
  - Agent 拆解专栏
  - LoopX
description: LoopX 把长程 Agent 的目标、执行权、证据和恢复收进一个 Harness 中立的控制面。本文拆它的运行模型、事实源、恢复语义和 2.0 迁移，再结合我提的 226 个 PR 谈它真正难在哪里。
revisions:
  - date: 2026-11-30
    note: 首发。数据快照取自 2026-11-30 的公开仓库、官方博客和 PR 记录。
---

2026-11-30 · Agent 拆解专栏

> 本文拆解的对象是开源项目 [loopx-project/loopx](https://github.com/loopx-project/loopx)（Apache-2.0）。文中关于产品定位、Benchmark 与重构历史的数据，均来自仓库 README、官方博客和公开 PR，引用处给出链接；"我认为"之后的内容是我自己的判断。需要事先说明的是，我本人是这个项目的贡献者，截至 2026 年 11 月 30 日共提交 226 个 PR，其中 209 个已合入。因此，下文对 LoopX 的评价不可避免地带有参与者视角，我会尽量把事实和判断分开写。

过去一年里，以 Coding Agent 为代表的单任务 Agent 已经证明，一个模型在一次会话之内可以完成相当复杂的工程任务。与此同时，人的角色也在上移：从逐行编写代码，转向定义目标、审批关键决策和验收结果。

然而，一旦任务的时间跨度从几十分钟拉长到几天、几周，问题的性质就变了。目标会在过程中被修正，用户的决策会在中途插入，早先收集的证据会过期，多个 Agent 之间还要交接工作。LoopX 的 README 对此有一句很准确的描述：定时器能让任务继续运行，却不能保证仍在做有用的工作。换句话说，单次会话的上限取决于模型能力，长程工作的上限取决于状态能否被正确地延续。

LoopX 把这层负责延续的东西称为控制面（Control Plane）。它不提供模型，也不执行工具调用，而是在 Codex、Claude Code、DeepSeek Harness 等运行时之外，保存目标、任务归属、决策门、证据和执行权，并保证这些状态在会话中断、上下文压缩、进程崩溃和执行者更替之后仍然成立。项目创建于 2026 年 5 月 31 日，截至本文写作时有 6,782 个 Star；10 月 20 日发布的 2.0 版本把核心事务规则统一迁移到了 TypeScript。

下面先讲它的运行模型和事实源，再讲恢复语义和 2.0 迁移，最后用我自己的 PR 记录来说明，这类系统的工程难点究竟落在哪里。

## 一、定位：Runtime 执行每一轮，LoopX 延续整份工作

理解 LoopX 的第一步，是分清它和 Agent Runtime 的职责边界。

具体来说，Runtime 负责一次有界执行：组装上下文、调用模型、选择工具、产出结果。LoopX 负责的是跨越多次执行的控制状态：当前目标是什么，下一步该谁做，哪一步需要人判断，证据发生了什么变化，这个循环能否继续。README 把这五个问题分别对应到长程状态、语义决策、人机协同、恢复和治理五项承诺。

在实现上，LoopX 用四种运行责任来切分这条链路：

| 角色 | 负责什么 |
| --- | --- |
| Agent | 通过宿主或运行时完成方案、分析、工具使用和一次有界执行 |
| Capability | 定义调用者需要的结果，归一化并校验 Provider 输出，提出类型化的状态迁移 |
| Provider | 调用外部系统，返回观测、副作用结果与回读 |
| Kernel | 持久化 Todo、Gate、Monitor、已接受的写回、Quota、恢复与调度 |

执行路径与控制结果的回流路径是两条方向相反的线：

```mermaid
flowchart LR
  subgraph Host["宿主 Runtime（Codex / Claude Code / DSH / 自有 runner）"]
    A["Agent 一轮有界执行"]
  end
  A --> C["Capability<br/>结果合同与校验"]
  C --> P["Provider<br/>外部系统 / 本地实现"]
  P -- "observation + readback" --> C
  C -- "typed transition" --> K["Kernel<br/>Goal / Todo / Lease / Quota / Evidence"]
  K --> S[("权威存储<br/>File / SQLite / RemoteAuthority")]
  K -. "projection" .-> UI["Personal Workspace / 飞书看板 / CLI 输出"]
```

这张图里最值得注意的是虚线。工作区页面、飞书看板和 CLI 输出都只是投影（Projection），权威事实只存在于 Kernel 背后的存储里。README 用了一个形象的比喻：LoopX 是一块面向长程 Agent 的可执行看板，卡片带有稳定身份、权限、证据和续跑信息；移动卡片必须经过 claim、gate、monitor、validate、writeback 等类型化操作，看板本身只是投影。

这个定位也解释了 LoopX 与 Anthropic《Building always-on agents》一文的关系。我在 [常驻 Agent 并不常驻](/posts/building-always-on-agents/) 里梳理过那篇文章提出的五个基础部件：事件收件箱、定时器、记忆、权限和发件箱。LoopX 的 README 直接把自己映射到了这五个部件上：收件箱对应 single-flight 的 Goal、Todo 与 Hard Lease 队列；定时器对应受 Quota 约束的 Guarded Heartbeat；记忆对应 Decision Context 与渐进式上下文交付；权限对应 Owner、安全、公开发布和私有数据等显式 Gate；发件箱对应只在完成、阻塞或待决时才打扰人的回传。我认为，这个映射的价值不在于对齐了某个概念框架，而在于它把"常驻"从一个进程问题改写成了一个状态问题：进程可以随时死掉，状态必须一直正确。

<details class="marginalia" open>
  <summary></summary>
  <div class="marginalia-body">
    读 LoopX 时先记住一句话：浏览器和飞书都是投影，只有 Kernel 的存储是事实源。很多设计都从这句话推出来。
  </div>
</details>

## 二、运行模型：一轮工作是一次受约束的状态迁移

LoopX 对"一轮工作"的定义很克制。它不是"定时器到了就叫醒模型"，而是一次需要先获准、再认领、执行后回写并记账的状态迁移。README 给出的最小 tick 只有五条命令：

```text
loopx quota should-run      # 当前注册 agent 是否应该执行？
loopx todo claim            # 谁拥有这个 slice？
loopx todo update           # 发生了什么？
loopx refresh-state         # 下一轮应该看到什么？
loopx quota spend-slot      # 为完成并验证的 slice 记账
```

把这五步展开，一轮的时序如下：

```mermaid
sequenceDiagram
  participant H as 宿主（heartbeat / loop）
  participant Q as Quota
  participant T as Todo / Lease
  participant A as Agent
  participant K as Kernel 存储
  H->>Q: should-run(goal, agent)
  Q-->>H: run / ask / wait / self-repair / silent + scheduler_hint
  H->>T: claim(todo)  条件提交 claim 与 lease
  T-->>H: lease_epoch + receipt
  H->>A: 执行一个有界 slice
  A->>T: update(evidence, lease_epoch)
  T->>K: 校验 epoch 与 scope 后提交
  H->>K: refresh-state  生成下一轮的紧凑视图
  H->>Q: spend-slot  只为已验证的 slice 记账
```

其中有三个设计决策值得单独展开。

**第一，是否执行由控制面决定，而不由定时器决定。** `quota should-run` 返回的不只是"跑或不跑"，而是执行、提问、等待、自修复或静默中的一种，并附带 `scheduler_hint`，宿主据此调整下一次唤醒的节奏。原因在于，盲目的 cron 会在没有增量、或者用户决策门尚未批准时反复唤醒模型，白白消耗 Token。README 也明确规定，静默跳过、预检失败和 dry-run 预览都不消耗 Quota，只有完成验证与写回之后才记账。这意味着，Quota 计量的是"被验收的工作"，而不是"被唤醒的次数"。

**第二，Agent 之间是平级的，没有长期持有全局权限的 Leader。** 下一步由谁执行，由 Todo claim、Lease、任务边界、能力门和类型化的续跑信息共同决定。这与常见的 Agent Team 表面上相似，但侧重点不同：Agent Team 通常依赖一个调度者分派任务，LoopX 则把分派规则下沉到状态本身，任何一个注册 Agent 都可以按同一套规则认领工作。从工程角度看，这样做避免了 Leader 本身成为单点和权限集中点，代价是每一次认领都必须是一次严格的条件提交。

**第三，被用户决策门阻塞时，允许走经过审计的安全侧路，但不允许绕过决策门。** 一条工作泳道卡在人工审批上，与它无关的、已审计为安全的工作可以继续推进；被阻塞的那条泳道仍然停在原地，直到人做出决定。

宿主侧的接入方式因 Runtime 而异。Codex App 使用自身的 heartbeat 自动化，节奏跟随 `scheduler_hint`；Claude Code 使用由 LoopX 守门的原生 `/loop`；DeepSeek Harness 通过原生 Plugin 接入；自有 runner 则直接调用上面五条命令。值得一提的是，README 对不同宿主的约束强度写得很诚实：对 Antigravity CLI 与 Kiro CLI，它明确标注每次 turn 先过 `quota should-run` 只是"advisory 节流，非宿主强制 gate"。我认为这种标注很重要，因为控制面的约束力最终取决于宿主是否真的在每一轮都先问它。

## 三、事实源：AuthorityStore 与五种不能混用的版本

控制面的所有承诺，最终都落在存储层。LoopX 在 `loopx/control_plane/coordination/authority_store.ts` 中定义了一个只负责存储的接口，注释写得很直白：合法的状态迁移和回执的含义留在 LoopX，存储只提供原语。

```ts
// loopx/control_plane/coordination/authority_store.ts（节选）
/** Storage-only seam. Legal transitions and receipt meaning stay in LoopX. */
export interface AuthorityStore {
  storeIdentity(): Promise<AuthorityStoreIdentityResult>;
  loadAuthority(): Promise<AuthorityStoreLoadResult>;
  commitAuthority(commit: AuthorityStoreCommit): Promise<AuthorityStoreCommitResult>;
  readReceipt(operationId: string): Promise<AuthorityStoreReceiptResult>;
  scanCommitted(afterCursor: string | null, limit: number): Promise<AuthorityStoreScanResult>;
  // ...
}

export type AuthorityStoreCommitResult =
  | { status: "applied"; provider_revision: string; cursor: string }
  | { status: "conflict";
      conflict_kind: "provider_revision_mismatch" | "operation_id_exists"; /* ... */ }
  | { status: "ambiguous"; reason_code: string; reason: string }
  | { status: "failed"; reason_code: string; reason: string };
```

这里最关键的是提交结果的第三种状态 `ambiguous`。以 PostgreSQL 为例，客户端发出 `COMMIT` 之后连接断开，事务可能已经持久化，也可能没有。如果把它当成失败并重试，同一次操作可能被执行两遍；如果把它当成成功，又可能吞掉一笔并未发生的工作。因此，接口在类型上就强制调用方区分"已应用""冲突""不确定"和"失败"，并要求后续按原操作身份去查回执，而不是凭客户端是否收到响应下结论。

与此同时，同一个系统里存在好几种"版本号"，它们保护的边界各不相同。官方的重构复盘把它们列得很清楚：

| 标识 | 保护的边界 |
| --- | --- |
| `provider_revision` | 存储层上的一次条件提交，对领域调用方不透明 |
| `authority_revision` | 领域权威状态的版本 |
| `lease_epoch` | 一轮执行权的代际，防止旧执行者继续写 |
| store identity / lineage | 当前读取的是否仍是同一条权威历史 |
| operation identity / receipt | 是否为同一笔已生效的操作，原结果是什么 |

接口注释里专门写了一句："Never substitute authority_revision or lease_epoch"。从我参与修复的经验来看，这五种标识一旦混用，几乎每一种组合都对应一类真实的缺陷：把存储版本当成领域版本，会让无关写入误判为冲突；把领域版本当成执行代际，会让过期的执行者通过检查。

在存储后端上，LoopX 采取了分阶段认证的做法，每个后端都带有一份明确的资格描述。File 后端处于 `stage1_implemented`，SQLite 处于 `stage2b_candidate`，仍保留"十天浸泡测试""保留与压缩""权威源晋级"三项待认证条件；NoKV 处于 `stage2a_candidate`。10 月的 #5805 把未配置的新建 Goal 默认值切到了 SQLite 加 hard lease；服务端 PostgreSQL 权威、分布式协调和多租户治理则放在单独的 `loopx-cloud` 仓库，开源仓库只保留出站 HTTPS 的 RemoteAuthority 客户端契约。我认为这种"每个后端自带待认证清单"的写法，比统一宣称"支持 SQLite/PostgreSQL"要可信得多。

## 四、恢复语义：回执证明过去，租约决定现在

如果只看接口，LoopX 和许多带事件日志的系统差别不大。它真正花力气的地方，是恢复时如何同时尊重历史和当前。

先看副作用的恢复。官方复盘中提到，8 月 22 日的 #3485 在执行前就持久化 prepared attempt 和稳定的 effect identity。进程如果在 Provider 已执行、checkpoint 未写入的间隙崩溃，恢复时不直接重试，而是先询问 Provider：

```mermaid
stateDiagram-v2
  [*] --> Prepared: 持久化 attempt + effect identity
  Prepared --> AskProvider: 中断后恢复
  AskProvider --> RecordOriginal: Provider 确认已提交
  AskProvider --> ExecuteSameId: Provider 确认不存在
  AskProvider --> PendingRecovery: 结果未知
  ExecuteSameId --> RecordOriginal
  RecordOriginal --> [*]
  PendingRecovery --> AskProvider: 稍后再查
```

确认已提交，就补记原结果；确认不存在，才按同一身份执行；结果未知，就停在待恢复状态。复盘中也坦率地写明，这里不承诺任意外部系统都能 exactly-once，能否确认原结果仍取决于 Provider 自身的恢复能力。

再看执行权的恢复。设想两个 Agent 同时看到一个未领取的任务，或者一个旧 Agent 曾经成功领取，租约过期后又拿着旧回执回来。LoopX 的做法是把领取、租约和操作回执放进同一次条件提交，并严格区分两件事：回执证明过去那次领取成功，当前租约与 epoch 才决定现在能否执行。因此，按原操作身份重放可以找回原结果，但不会续租，不会覆盖后来的提交，也不会复活已经失效的写入者。

这条原则在升级场景中尤其关键。官方复盘举过一个例子：一次 team-plan 已经提交，响应丢失；升级之后，调用者拿原操作 ID 重试，而新版本的准入规则变得更严格了。如果先按新规则审查这次重试，就会把一个早已生效的结果挡在门外。正确的顺序是先核验原身份、原意图与原回执，确属同一笔已生效操作就返回原结果；没有匹配原结果的工作，才进入当前准入。这意味着，幂等并不是"把旧的成功结果再返回一次"就结束了，正确的恢复既要记住历史，也要服从现在的权威状态。

## 五、2.0：两个月的 TypeScript 控制面迁移

LoopX 最初主要用 Python 实现，TypeScript 只存在于宿主集成和前端。随着规则增多，默认值、状态解释、调用顺序和持久化逐渐分散在两种语言里。2.0 的目标是让控制面规则有清楚的类型化 owner，由 TypeScript 统一拥有事务、权威与恢复规则，Python 保留真实的宿主和 Provider IO 以及专业计算。

[官方复盘](https://loopx-project.github.io/loopx/blog/zh/typescript-control-plane-refactor/) 记录了这次迁移的几个关键转折，我认为有三点最值得借鉴。

**第一，迁移单位从函数改为完整事务。** 最初的方案是逐个搬迁叶子函数，但每搬一个函数都要加 facade、DTO 和对拍脚手架，组合顺序仍由 Python 决定，生产链路反而变长。8 月 22 日的 #3447 停止了这种做法，改为以"一笔可观察的事务"为单位迁移。例如，#3464 把 settlement 的 7 次叶子调用收敛为一次粗粒度的 `turn.settlement.reduce`。评审中曾出现一个看似合理的优化：只保留最后一次 reduction，调用次数更少。但这样做会让畸形的身份或 journal 直到外部 Provider 执行之后才被拒绝，所以最终保留了前置的 preflight。一个正确的判断，如果发生在不可逆副作用之后，就保护不了用户。

**第二，先承认成本，再谈收益。** 第一次切换 checkpoint 路径时，同一工作负载的 p50 从 0.755 ms 上升到 12.597 ms，p95 从 2.020 ms 上升到 18.610 ms，原因是新路径增加了 RPC 和持久化工作。复盘没有把这个数据藏起来，也没有据此推出"TypeScript 比 Python 慢"，而是把它作为后续完整事务能否消除往返的基线。

**第三，退役放在最后，而且要核对删掉的究竟是什么。** 普通 Markdown 写入路径的集中退役发生在 #6396，这个 PR 由我发起，Song（@songoow）和维护侧 Agent 接力补齐了恢复、producer 与集成问题。最终合并相对首个父提交新增 15,429 行、删除 33,364 行，净减少 17,935 行。复盘特别提醒，删除的行里有大量旧测试，被删的测试行不能当作被删的业务能力，需要逐条核对原来保护的不变量是否被现有入口和独立反例接住。

从规模上看，复盘把统计口径固定在 `loopx/control_plane/**` 目录：从正式 RFC 合入到 10 月 16 日约 62 天，关联合并 PR 1,121 个，PR 从创建到合并的中位历时 5.0 小时，P90 为 25.4 小时；终点时 TypeScript 占该目录 Python 与 TypeScript 源码物理行数的 38.0%。复盘同样强调，38% 是语言结构，而不是"38% 的控制面已经完成迁移"。

## 六、上下文交付与 Benchmark：数字和边界一起给

长程 Agent 的另一个成本来源是上下文。每次唤醒都把完整状态重新塞给模型，既浪费窗口，也稀释模型对关键约束的注意力。LoopX 2.2 的做法是受 Compaction 周期约束的渐进与差分交付：在同一个有效周期内，编码器核验完整文件、版本与 scope，只交付变化部分；Agent 则从当前完整视图中按需读取本次判断所需的目标、要求与证据。根据 [官方博客](https://loopx-project.github.io/loopx/blog/zh/context-delivery/)，在 213 次模型唤醒中，单层渐进载荷降至原文的 32.5%；在 112 次同周期续跑中，叠加后的首读入口降至原文的 3.0%（正文）和 5.0%（含封装）。同时，一旦压缩失配，系统可以原子地回切到完整基线。

我认为这项设计里最清醒的一句话是："文件可还原"和"模型掌握了什么"是两件需要分别检查的事。磁盘上存着一份完整基线，并不能证明模型已经读懂了其中的约束；这与"旧回执不能续租"是同一个道理。

在效果层面，README 给出了 LHTB（Long-Horizon Terminal-Bench）上 46 个任务的对照结果，三种模式均使用 GPT-5.6 Sol、max 推理档位并关闭 Web Search：

| 执行模式 | 平均 Reward | 严格通过（≥0.95） | 通过（≥0.80） |
| --- | ---: | ---: | ---: |
| Plain Codex | 0.4218 | 7/46 | 12/46 |
| 原生 Codex Goal | 0.4475 | 4/46 | 14/46 |
| LoopX 1.0.3 Heartbeat | 0.4948 | 7/46 | 15/46 |

平均 Reward 相对 Plain Codex 提升 17.3%，相对原生 Goal 提升 10.6%；逐题对比原生 Goal 为 23 胜、13 平、10 负。不过，README 同时写明了几条限制：每个任务、每种模式只有一条有效轨迹；部分 Heartbeat 替代运行使用了更长的预算；严格通过题数与 Plain Codex 相同。因此，这组结果更适合理解为"同一模型下，长程控制带来部分完成度的提升"的初步证据，而不是一个干净的消融实验。同样值得一提的是，在 SWE-Marathon 的 15 个任务、5 种执行模式对照中，项目自己报告了一个反直觉的发现：更多的自验证行为并没有稳定转化为更高的得分。一个项目愿意把对自己不利的观察写进首页，这本身就提高了其余数字的可信度。

## 七、前端与宿主：浏览器只负责投影

LoopX 的用户界面主要是 Personal Workspace，位于 `apps/presentation/dashboard`。技术栈是 React 19、Vite、TanStack Router、TanStack Query、TanStack Table、Tailwind CSS 4 和 zod，图表使用 Recharts。它通过 `loopx dashboard` 以浏览器或 PWA 方式启动，读取本地 loopback 服务提供的状态投影。桌面端位于 `apps/desktop/loopx-control-plane`，基于 Tauri 打包，复用同一组 loopback 服务与 Goal 状态；macOS Apple Silicon 支持签名的 App 更新，Windows 预览版目前需要手动更新。

在交互设计上，工作区遵循和控制面一致的原则：受保护的变更必须经过类型化预览、显式确认和回执。例如新建 Goal 时，先核对任务和工作区权限，再确认"创建 Goal 并开始首轮"；普通聊天消息保持只读。README 中反复出现的一句话是，浏览器只负责投影，LoopX state 始终是权威事实源。从我修过的桌面端更新问题（#5645、#5651、#5693）来看，这条原则在前端同样有具体的工程含义：更新通道指针不能回滚，过期的更新状态响应必须被栅栏挡住，回滚包的交换必须是原子的。界面层一旦缓存了旧事实并刷新了时间戳，就等于在投影层制造了第二个事实源。

## 八、我在 LoopX 里提的 226 个 PR

讲完架构，再讲我自己的参与。我的第一个 PR 提交于 2026 年 8 月 21 日，截至 11 月 30 日共提交 226 个 PR，合入 209 个，合入部分累计新增 96,868 行、删除 51,768 行。按 GitHub contributors 接口的提交数统计，我排在第四位，前面是项目创建者、维护侧 Agent 账号和 maintainer Song。

先给出几组分布，它们比任何总结都更能说明这类工作的性质：

| 维度 | 分布（已合入的 209 个 PR） |
| --- | --- |
| 按月 | 8 月 17 个，9 月 97 个，10 月 65 个，11 月 30 个 |
| 按类型前缀 | fix 144，test 16，perf 15，feat 9，refactor 8，docs 与 RFC 5 |
| 按模块 | chat 25，quota 16，runtime 14，control-plane 14，goals 10 |
| 标题高频动词 | reject 22，preserve 17，fence 14，recover 11 |
| 合并历时 | 中位 8.6 小时，P90 约 39 小时 |

fix 占了七成，标题里出现最多的动词是 reject、preserve、fence 和 recover。也就是说，我做的大部分工作并不是增加功能，而是在既有功能的边界上补齐"拒绝什么、保留什么、挡住谁、如何恢复"。下面按主线挑几组有代表性的工作展开。

### 8.1 Goal 实例身份：同名不等于同一个

这是我投入最多的一条线。问题的起点很简单：一个 Goal 被删除后，用户又用同一个名字新建了一个。此时，旧 Goal 留下的结算、心跳回执、聊天会话和收件箱，仍然可能通过名字找到新 Goal，并在新 Goal 上产生副作用。这是一个典型的 ABA 问题。

<section class="article-embed-note">
  <p class="article-embed-note-title">别名与 GoalRef 的区别</p>
  <table class="article-compare-table">
    <thead>
      <tr>
        <th>场景</th>
        <th>按别名（goal_id）定位</th>
        <th>按 GoalRef（实例身份）定位</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>删除后同名重建</td>
        <td>旧实例 A 的迟到结果写进新实例 B</td>
        <td>A 的结果因实例不匹配被拒绝</td>
      </tr>
      <tr>
        <td>Quota 结算重放</td>
        <td>可能跨越删除边界重复扣费</td>
        <td>只在原实例内重放，一次扣费</td>
      </tr>
      <tr>
        <td>聊天会话恢复</td>
        <td>旧会话绑定到新目标</td>
        <td>会话随目标生命周期结束</td>
      </tr>
    </tbody>
  </table>
  <p class="article-embed-note-foot">名字是给人看的，实例身份才是给控制面用的。</p>
</section>

这条线先有设计，后有实现。我先写了 RFC #4914，定义源端持有的随机实例身份，并把它与 Provider 的 incarnation、Lease epoch、意图修订号和权限明确区分开；随后按里程碑推进：#4930 刻画现有绑定，#4944 实现 source-session 生命周期事务，#5130、#5106、#5141 分别把聊天会话、收件箱和宿主状态绑定到 GoalRef，#5389 把 Quota 结算按精确的 GoalRef 加上栅栏（82 个文件，+4,425/−412）。

其中 #4944 的验证方式最能说明这类工作的要求。它覆盖了 20 个真实 CLI 用例，包括被暂停的旧实例 A 在 B 发布后尝试写入的 ABA 拒绝；还专门构造了一个崩溃场景：子进程在"预留实例身份并创建状态"之后、"发布到注册表"之前被杀掉，重试时必须回收死锁标记、复用已预留的实例身份，并且只发布一次。我认为，这类系统的正确性很难通过阅读代码来确认，必须把中断点一个个枚举出来，再逐个验证恢复路径。

### 8.2 文件系统边界：硬链接、符号链接与撕裂的尾部

第二条线比较底层。LoopX 的本地权威大量依赖 JSONL 追加写入和私有快照文件。11 月，我连续提交了一组针对硬链接和符号链接的修复（#9386、#9420、#9466、#9512、#9560、#9579，以及仍在评审中的 #9605）。问题的本质是：如果 runs 目录下的某个 `index.jsonl` 恰好是指向目录外某个文件的硬链接，追加写入就会穿透到目录外的 inode；如果 checkpoint 重放把这样一个共享文件当作已提交历史，控制面就会信任一份并不独占的记录。

修复后的追加写入要求目标必须是独占的普通文件，核心逻辑如下：

```ts
// loopx/control_plane/effect_runtime_io.ts（节选）
function exclusiveRegularFile(stats: { isFile(): boolean; nlink: number }): boolean {
  // lstat().isFile() is true for a hard link. nlink === 1 is the exclusive entry.
  return stats.isFile() && stats.nlink === 1;
}

function exclusiveAppendFlags(create: boolean): number {
  const nofollow = constants.O_NOFOLLOW ?? 0;
  const flags = constants.O_RDWR | constants.O_APPEND | nofollow;
  return create ? flags | constants.O_CREAT | constants.O_EXCL : flags;
}

export function appendJsonLineSync(path: string, payload: JsonObject): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openExclusiveAppendSync(path, true);
  try {
    const opened = fstatSync(fd);
    assertOpenedExclusive(opened, null);   // 打开之后再校验 nlink，并核对 dev/ino 未变
    if (opened.size > 0) {
      const finalByte = Buffer.alloc(1);
      readSync(fd, finalByte, 0, 1, opened.size - 1);
      if (finalByte[0] !== 0x0a) writeFileSync(fd, "\n", "utf8"); // 修补撕裂的尾部
    }
    writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
```

这段代码里有三层防御：`O_NOFOLLOW` 在打开时拒绝符号链接；`nlink === 1` 拒绝硬链接；打开后的 `fstat` 再核对 `dev` 与 `ino`，防止检查与打开之间路径被替换（TOCTOU）。与此同时，如果上一次追加在写到一半时中断，文件末尾缺少换行，就先补一个换行，再写入新行，保证后续记录不会和撕裂的那一行粘在一起。

撕裂尾部是另一个反复出现的问题。#8681 修的就是它的一个变体：run index 以 `ensure_ascii=False` 写入，一次中断可能恰好停在一个多字节 UTF-8 字符的中间，严格解码会让所有读取者都抛出 `UnicodeDecodeError`。修复的关键并不是"跳过坏行"这么简单。只有 `loopx history` 的展示路径可以选择跳过坏行，并在输出中明确标出列表不完整；所有用于决定写入、准入或语料替换的读取者，仍然对无法解码的行保持失败。原因在于，一行撕裂的 spend 记录如果被静默跳过，就会被读成"零花费"。未知必须保持未知，不能被降级为一个已知的零。

### 8.3 时间与时钟：被悄悄滚动的日期

第三类问题来自时间解析。#8632 修复的缺陷很有代表性：调度器用 `Date.parse` 解析时间戳，而 JavaScript 会把不存在的日期自动滚动，`2026-02-31T00:00:00Z` 会被解析为 `2026-03-03T00:00:00.000Z`。于是，监控计划、失败缓存 TTL 和退避计算都跟着一个被滚动过的时刻走。修复后，非法日历日期返回空值并在调用处明确报错；同时，RFC 3339 允许的小写分隔符 `t` 被正确接受，原始文本按调用者提供的形式保存。与之相关的还有 #4934（跨时区偏移的运行历史排序）和 #8371（阻塞重试收尾时拒绝被回拨的时钟）。

这类缺陷的共同点是，它们在单元测试里几乎不会暴露，因为测试数据通常都是合法的；只有在长时间运行、跨越时区和夏令时、经历时钟调整的真实环境里才会出现。长程系统的时间跨度本身就是一种测试负载。

### 8.4 性能：一次从二次方回到线性的修复

我在 9 月中上旬集中做过一批性能修复，其中最直观的是 #4095。原来的批量追加实现在每追加一条事件时都要重新读取并规范化整个不断增长的 JSONL 文件，批量追加因此退化为二次方复杂度。修复后，每个批次只读取一次日志、持有一把文件锁和一个追加流，单条追加也复用同一实现。在新建临时事件日志中追加 500 条 Todo 事件，三次运行的中位耗时从 3,770.71 ms 降至 3.33 ms，约为 1,130 倍。需要说明的是，这个倍数来自一个专门构造的批量场景，它说明的是复杂度的变化，而不是整个 CLI 的延迟改善。同一时期的 #4632、#4690、#4694 则是在 status 热路径上复用已经读过的运行历史、rollout 事件和源码指纹，减少同一请求内的重复扫描。

### 8.5 RFC：先把边界写清楚

除了实现，我还写了几份只改文档、不改运行时的 RFC：#4914（Goal 实例身份与孤儿恢复）、#5246（Provider 侧副作用接受契约）和 #5944（完整状态恢复与受控重新激活）。以 #5944 为例，它的起点是一个审计发现：`backup-state` 会生成一个混合了多个 owner 的物理归档，但仓库里没有任何契约规定如何惰性校验、如何按 owner 对账、如何栅栏写入者、如何受控地重新激活。RFC 定义了恢复单元、三种捕获一致性档位、owner 边界、副作用对账、回滚限制，并把实现拆成 M1 到 M5 五个可独立评审的里程碑，第一步只做只读校验和解压到一个 `execution_authority_granted=false` 的惰性工作区。

我认为在这类项目里，RFC 的主要价值不是描述"要做什么"，而是写清楚"这一步不授权什么"。几乎每一份 RFC 的验收清单里都有类似的条目：文档合入不授权运行时激活，不授权 Provider 迁移，不声明端到端验收。

## 九、我的见解

### 9.1 难点在组合，而不在单点

回看这 209 个合入 PR，我发现自己修的缺陷绝大多数都不是"某个函数写错了"，而是几个局部都正确的判断组合在一起，允许了错误的执行顺序。旧回执本身是对的，租约过期本身也是对的，两者组合起来就可能复活一个已失效的执行者；按名字定位 Goal 是对的，删除重建也是对的，两者组合起来就产生了 ABA。官方复盘对此有一句总结，我非常认同：强模型帮助把散落各处的条件连起来，反例、真实存储与拒绝路径约束它的答案。

从这个角度看，LoopX 的工程方法可以概括为三条。其一，默认失败关闭（fail closed），读不懂的状态不往下走。其二，未知保持未知，不把"不确定"降级为"成功"或"零"。其三，检查必须发生在不可逆副作用之前。这三条都不新，分布式系统和数据库领域早已反复验证过。LoopX 并没有提出新的理论，它做的是把这些经典的工程原则一致地应用到 Agent 控制面上，并且在每一条恢复路径上都用反例去检验。

### 9.2 Agent 写代码以后，瓶颈转移到了规格和反例

我的大部分 PR 都是和 Agent 协作完成的。在 209 个合入 PR 中，有 49 个在正文里写了作者声明，其中 39 个明确写着由 Codex、Claude 或其他 Agent 撰写或参与。LoopX 的 PR 模板对此有很强的结构约束：每个 PR 都要写明规格依据、逐条验收标准及其处置状态（已实现、延后、不适用）、对应的符号路径和测试命令、提交前自检做了什么和没做什么，以及覆盖范围和缺口。

据我观察，这个模板的作用远超过格式统一。当代码由 Agent 生成时，真正稀缺的不再是实现，而是三样东西：一份足够精确的规格，一组能推翻实现的反例，以及一个诚实地写出"没有验证什么"的习惯。模板把这三样东西变成了提交的前置条件。实现可以交给 Agent，判断哪些反例值得构造，仍然需要人。

与此同时，人的注意力成为新的瓶颈。在我已合入的 PR 上，项目创建者留下了 214 条 review 记录，维护侧 Agent 账号留下了 173 条。LoopX 把"人工注意力投入"单独列为研究方向，在研究页里统计介入次数和时间覆盖；而它自己的研发过程，恰好就是这个问题的一个实例：Agent 可以并行产出大量 PR，但每一个涉及权威和恢复语义的变更，最终仍要由少数熟悉全局不变量的人来把关。

### 9.3 我对 LoopX 的几点保留

作为参与者，我也想诚实地写下几点保留意见。

**第一，概念密度很高，上手成本不低。** GoalRef、incarnation、lease epoch、provider revision、receipt、projection envelope，这些概念每一个都对应真实的机制，也都有存在的理由；但对一个只想"让 Agent 跨会话继续干活"的新用户来说，README 的信息量已经接近一份架构文档。项目显然意识到了这一点，首页把默认路径收敛成"安装一次，发一句自然语言目标"；然而一旦出现异常需要诊断，用户仍然要直面这套词汇。

**第二，同一类缺陷反复出现，说明 IO 边界还缺少唯一的 owner。** 硬链接与符号链接这一组修复，我前后提了七个 PR，分别覆盖 worktree lease、Quota 产物、checkpoint、私有快照、JSONL 追加和 run index。每一个都是正确的修复，但它们合在一起说明，"写一个只属于控制面的私有文件"这件事目前分散在多个调用点上，各自实现。我认为更根本的做法是收敛出一个唯一的独占文件原语，再用静态检查禁止控制面代码直接调用原始文件系统写入。逐个堵洞可以修复缺陷，收敛 owner 才能消除这一类缺陷。

**第三，Benchmark 证据仍处于初步阶段。** 每个任务、每种模式只有一条轨迹，部分运行预算不一致，这些限制 README 都写了，但它们意味着 17.3% 的提升还不能被当作稳定的效应量。另外，控制面对宿主的约束强度并不均匀：在 Claude Code 上，原生 `/loop` 由 LoopX 守门；在 Antigravity CLI、Kiro CLI 等宿主上，README 明确写着只是 advisory 节流。用户在评估"LoopX 能保证什么"时，需要把宿主一并算进去。

**第四，基础使用统计默认开启。** README 写明，在首次显著告知之后，每日随机 ID 心跳和不带 ID 的 CLI 汇总默认开启，不采集内容，可以通过设置或环境变量关闭。这是一个常见的产品权衡，项目也做到了公开告知和一键关闭；不过对一个以 local-first 为卖点的控制面而言，我个人更倾向于默认关闭。

### 9.4 我会带走什么

参与 LoopX 之后，这些原则也进入了我自己的项目。在异常运单处置 Agent waybill-guardian 里，所有写操作的幂等身份由服务端根据业务参数生成，模型不接触执行身份；人工审批从 pending 到 confirmed、rejected 或 expired 是一个显式状态机，超时默认拒绝；审计记录是带 `seq`、`prev_hash` 和 `hash` 的只追加日志。这些设计的来源，很大程度上就是在 LoopX 里反复修过的那些缺陷：副作用的身份不能交给模型，"不确定"不能被默认为"成功"，投影不能成为事实源。

如果只用一句话来概括我对 LoopX 的理解，那就是：模型决定一轮工作能做多好，控制面决定这些工作能否被正确地累积。前者正在快速变好，后者仍然需要一行一行、一个反例一个反例地做对。

相关阅读：[常驻 Agent 并不常驻：五个基础部件如何撑起一个无人值守的系统](/posts/building-always-on-agents/)，以及 LoopX 官方的 [两个月的 TypeScript 控制面重构](https://loopx-project.github.io/loopx/blog/zh/typescript-control-plane-refactor/)。
