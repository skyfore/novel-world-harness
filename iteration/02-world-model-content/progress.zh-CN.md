# 迭代 02 · 实施记录

[文档导览](../../README.md) ｜ [本轮方案与当前取舍](./tech-design.zh-CN.md) ｜ [原文评审](../architecture-review/README.zh-CN.md)

## 2026-12-14 设计更新与原有进度的关系

迭代 02 记录到 2026-11-20 的工作集中在材料清点、内容度量、参考包、编译流程与清理。每一节的“已完成”限于当时列出的任务。这里没有 M5 至 M8 的长篇游玩结果，也没有依据从 117,806 字节的开篇预演推断整书质量。

| 可继续使用的材料 | 仍需独立判断的问题 |
| --- | --- |
| 原文引语、姓名、时间和段落的清点 | 少量出场的关键人物、被漏掉的支线和叙述者的误导，能否在跨卷重读中被发现？ |
| 《龙族1》旧候选和参考包 | 入学意愿、个人确认、学院权限和实际待遇之间，哪一步还留有选择？ |
| 旧版缺口与评估记录 | 哪些入口受它影响，哪些人物仍能行动，最早需要重读哪一段？ |
| 两次版本的差异 | 新增的是作者的新文字、对旧文的重新理解，还是这段人生里实际发生的事？ |

当前按[全书解析与入口设计](../novel-world-design/README.zh-CN.md)和[长篇作品评审方案](../novel-world-design/long-form-evaluation.zh-CN.md)讨论这些问题。下文按日期保留原有工程记录。

当前复核还要追到原来主持人离开以后的下一次分配、交接与接班。若原著主角不再参与，独立发展的地方能否维持日常、谁有能力建立新办法、为何会失败，须用[自主推进第五、六节](../novel-world-design/evolution.zh-CN.md)和[长篇评审](../novel-world-design/long-form-evaluation.zh-CN.md)另行核对。下文的完成记录没有覆盖这些判断。

从[第二轮评审](../architecture-review/long-form-followup-review.zh-CN.md)继续看，正文读过、经过辨明、在不同经历中守住共同过去，仍需分别说明。把跨卷补读、作者改写、早年误判与玩家主动改变的条件分开追，才能判断某次更新为什么不再相容。下文没有三次发表范围的独立阅读，也没有在原作退场后撤掉关键帮助的长期对照。

## 外层工程循环退役与过期代码清理（2026-11-20，已完成）

用户指示“删除过期的代码，全新的开始”，设计 7.3 的待确认项就此定为退役。不调用模型，不写龙族工作区，没有清除任何数据。

**外层工程循环**

| 项 | 处理 |
|---|---|
| `src/runtime/compile-loop/*`（7 个文件）、`src/commands/compile-novel-loop.ts`、`src/runtime/codex-compile-loop.ts` | 删除 |
| `nwh compile-novel` | 直接运行管线，不再经过监督器；`--no-loop`、`--engineer-model`、`--loop-history`、`--loop-resume`、`--loop-new-run`、`--loop-host-patch`、`--loop-resolution` 删除 |
| `compile-novel status` | 不再输出 `supervision`；工作区里遗留的循环状态（龙族为 2026-10-17 的 `BREAK`）不再被读取，由 `purge-legacy` 的 `compile-loops` 项清除 |
| Web 准备服务 | 直接调用 `compileNovelCommand`；去掉“监督器处于 BREAK 时拒绝”的检查 |
| `src/compiler/compilation-stop.ts` | 删除：它只为循环的“领域停止”分支存在，新主干里没有任何代码抛出 `CompilationBlockedError`；阶段回执去掉 `recovery` 字段 |
| `tools/compiler-wakeup/` 及其原生测试、`test:wakeup` 脚本 | 删除（循环时代向 Codex 会话投递唤醒的工具） |

**随之失效的代码**

判定标准是引用关系，不是名字：导出的函数、类、常量在 `src`、`apps`、`test`、`e2e` 里没有任何引用（含自身文件）才删除，反复执行直到不再出现新的；再用 `tsc --noUnusedLocals` 清掉因此变成未使用的顶层声明和导入，同样执行到 0。

- 无引用的导出 47 个，主要是旧批次管线和旧身份、事件消解阶段的残留：`batch-plan`、`batch-outcome`、`limits` 里的批次规划与失败分类，候选生成与提案轨迹校验（`generate*ResolutionCandidates`、`validate*ProposalTrace`、`validate*ResolutionClosure`），`rejectPendingCompiler*Proposals`，`novelAdmitCommand`，`lossless-json-context` 的三段提示词，`executeNwhHostTool` 等。
- 其中 11 个只被 `src/api.ts` 再导出（包是 `private`，测试也不经过它），先从 `api.ts` 去掉再删除。
- 因此变成未使用的顶层函数与导入 77 处；TUI 扩展里再也不会被获取的编译锁及其释放逻辑一并删除。
- `src/compiler/entry-presence.ts`（设计 7.1 保留清单里的一项）删除：它只剩 `api.ts` 一处再导出，没有调用方也没有测试。`src/compiler/initial-world-preflight.ts` 删空后删除。
- 配置：`package.json` 去掉目标文件已不存在的 `demo:compilation-completion`；`tsconfig.pi-tests.json` 去掉 24 个已不存在的条目。

**没有动的**

- `src/world` 运行时内核里只被 `api.ts` 再导出的条目（如 `event-relations`、`norm-ontology` 的若干函数）：属于运行时契约，不在本迭代范围。
- 只被测试使用的导出（如 `certifyPreparedNovel`、`runPipeline`、`ScriptedStageAgent`）：测试基础设施仍依赖它们。
- 无引用的导出类型（约 80 个，多为 `z.infer` 类型别名）。
- 依赖 `ws`：删除唤醒工具后已无引用，但移除它要改锁文件，留待下次依赖更新。
- `nwh maintenance purge-legacy` 及其代码：清除旧数据时仍需要。旧数据本身没有清除。

**规模**：73 个文件，删除 3,411 行；`src` 320 → 308 个文件、87,000 → 84,543 行；删除 20 个文件（`src` 12、`test` 6、`tools` 2）。

**验证**：`pnpm check` 通过；`pnpm test` 189 个文件、1,020 个用例全部通过（减少的 5 个文件、65 个用例都属于循环）；`pnpm check:pi-tests` 通过；`pnpm test:semantic-contracts` 44 个通过。

**对当时 M5 计划的影响。** 退役后，切片命令不再被龙族工作区遗留的 `BREAK` 状态拦下。鉴于当时整条链没有预算上限，被搁置的范围也不会让后续阶段停下，原计划建议逐阶段查看状态和完整度报告。

**切片首轮提示词体量**（不调用模型，在临时目录预演）：普查 3 个范围共 19 KB；观察 9 个窗口共 183 KB，单窗口最大 29 KB，9 个工具，工具定义 7.4 KB。单窗口最多 111 条引语候选，另有上百条人名候选（把普查候选全算作人名的上界），栅栏要求逐条审过。

## M2–M4 补全（2026-11-20，已完成）

2026-11-19 对照设计逐项核查时发现 M3/M4 有几处没做到，其中三处会让 M5 切片无法验收。本节按核查清单逐项补齐，仍不调用模型、不写龙族工作区。

**会卡住 M5 的三处**

| 问题 | 处理 |
|---|---|
| 缺口循环只覆盖一半度量（说话人归属、事件提及、类型化施事者、叙事覆盖、时间锚定等没有任何修复路径） | 完整度报告新增 11 个队列（未消解单元、未标人名、无说话人引语、未消解实体提及与事件提及、无效果事件、无施事者事件、节拍外台词、场景外叙事、开场无位置角色、未建模名册角色、不可入场角色）；`gaps.ts` 为每个可能为 gap 的度量生成修复项，观察与身份按 16 KiB 窗口分组，场景按片段或场景分组；新普查词条若没有身份决议也生成一项。比例型度量只在未达标时排队 |
| 被搁置的范围没有释放入口 | `nwh compile-novel release --scope <id…> \| --stage <stage> \| --all [--note …]`；释放记录（时间、此前尝试次数、复核说明）留在范围回执上；`status` 提示这条命令 |
| 名册评审指出的“漏掉的主要角色”不在分母里 | 新度量 `characters.roster-modelled`：名册角色（评审确认的 + 漏掉的）都要有实体、角色模型和目标，或显式“原文未述”。漏掉的角色按名字匹配实体，匹配前以 `missing:<名字>` 留在分母里；世界阶段与缺口循环出现对应工作项，并提供建实体的工具；未评审时为 unknown（D7） |

**偏离设计、已补**

| 设计项 | 处理 |
|---|---|
| 5.1 跨片段边界（场景跨 16 KiB 窗口被切成两个） | `propose_discourse_segments` 可用 `continues` 把上一窗口末尾的片段延伸到本窗口（中间只能是空白）；同一片段、同一场景。观察阶段因此固定按顺序执行 |
| 5.3 时间表达作为宿主候选 | 观察候选新增 `t…`：确认为故事时间，或带理由驳回；驳回的表达不计入 `time.anchored-events` 的分母 |
| 5.5 场景出入条件 | `propose_scene` 接受原文陈述的 `entryConditions`/`exitConditions` |
| 5.8 先处理挡住地平线的项 | 未消解或被掩盖的单元（挡住切面地平线）排在最前，按位置；其余按层、再按位置 |
| 5.8 互不相关的项可并行 | `--concurrency <n>`：同一阶段内原文范围不重叠的范围并行，全书范围单独执行；宿主写入（提交、收敛、栅栏、回执）经同一把锁串行，只有模型时间重叠 |
| 5.9 按阶段配置模型档位 | `llm.routing["extractor.<阶段>"]` 指向另一个 profile（例如普查、观察用便宜档）；`--model` 仍覆盖全部；该阶段产物的派生记录写真实模型 |
| 第 11 节：普查漏掉的名字回流 | 观察中新增的专名提及写回普查词表，其他出现成为人名候选；已完成的窗口由缺口循环补标 |

**度量口径调整**（`completeness-policy-v2` 内，均记录在度量说明里）

- `observation.event-mentions-resolved`：消解为“非指称”（习惯、假设）的事件提及计为已处理，与设计 3.3“或有显式不进入的理由”一致。原实现只认进入正典的提及，100% 不可达。
- 比例型度量可以用带理由的例外关闭缺口项，例外**不计入**分子，由目标的余量吸收：`observation.speech-attributed`（`speech:<字节>` unknown）、`events.typed-agent`（`event:<id>` not-stated）、`events.speech-in-beats`（`speech:<字节>` narration-only）、`time.anchored-events`（`event:<id>` not-stated）。例外过多时度量仍是 gap，闭合如实失败，需要复查策略值（D9）。
- `scenes.narrative-covered`：被复核为“仅叙述”的片段（`segment:<id>`，旁白、概述）计入覆盖，说明里分开列出场景字节和仅叙述字节。
- `record_dispositions` 校验主题：类型必须与度量匹配，事件、角色、片段、引语起点、漏掉的角色名必须存在；角色对自动排序。
- 闭合把切面准入清单交给完整度报告，`agency.speaking-enterable` 在闭合时是实测值而不是 unknown。缺口循环不直接修可入场性：它取决于开场位置、在场、目标等上游度量，那些都有修复项。

**核查中顺带修的问题**

- 基础行动“说话”“移动”原先要求 `character.alive == true`。原文没写生死的角色在运行时这一谓词是 unknown，会挡住所有这类角色的移动和说话。现在去掉该前提（死亡的发起者仍由引擎的 ACTOR_DEAD 拒绝），模块版本升到 2，世界阶段会替换旧版本。
- 标为“题外文字”（paratext）的标题即使含人名也保持题外文字；只有“背景 / 重复”不能掩盖候选。

**验证**：`pnpm check` 通过；`pnpm test` 194 个文件、1,085 个用例全部通过。新增 `test/pipeline/repairs.test.ts`（12 个用例）、`test/world-completeness.test.ts` 5 个用例、`test/pipeline/domain-modules.test.ts` 1 个用例：

- 设计 9.3 缺的反例：漏审一个人名候选、场景无地点、关键事件无条件时，完成都被拒绝。
- 队列截断后队尾仍可发现：420 次人名出现，默认队列 50 条且带总数，缺口循环为每个窗口生成范围。
- 基础行动不能绕过在场：角色绑定的实体必须是事件参与者。
- 释放、跨窗口续接、时间候选、名册漏掉的角色、例外校验、并行调度、按阶段模型来源，各有用例。

**仍未做的**：设计 7.2 要求每删一族单独提交，实际在 `a57dda6` 一次删除；无法事后拆分，旧代码仍在 git 历史里。

## M4 清场（2026-11-19，已完成）

| 工作 | 结果 |
|---|---|
| 切换主干 | `compile-novel` 改为 source → census → observation → identity → scenes → world → roster → opening → gaps → closure → archive → 认证轨；`admit` 是单独的阶段；`--through-chapter` / `--through-byte` 前缀编译；`--rebuild` 删除 |
| 删除退役族与旧批次管线 | 216 个源文件、140 个测试文件，约 8.6 万行（含 `role-*`、`identity-*`、`upstream-*`、要求台账、协调与旧候选修复、记账复核、入场修复、消费者执行、来源表示修复、迁移，以及旧批次管线 `batches`/`proposal-tools`/finish 回执/提案义务/compile/compile-source/prepare/prepare-all/reparse/rebuild/repair-existing/migrate-acquisitions/`requirements` 与 `compiler-obligations` 命令组） |
| 接入点 | 候选构建只认管线；预编译包格式 5（不再携带台账）；认证、闭包图、校验器、收敛、删除、维护预览去掉退役输入；TUI 的 `/prepare-all`、`/compile-next` 与 Web 准备服务改为后台运行新主干；`review-scenes` 只保留只读 `--spec` |
| 升版（D5） | 世界存储 v3 → v4，预编译缓存 v3 → v4，管线 60，提示词 60；不再隐式复制工作区内的 `.novel-harness` |
| `nwh maintenance purge-legacy` | 预览列出每项路径与大小和计划哈希；`--confirm <hash>` 只执行同一计划；从不触碰 `sources/`、`archives/` |
| 代码规模 | `src` 510 → 320 个文件、12.8 万 → 8.7 万行；`test` 333 → 207 个文件 |

**本机清除预览**（未执行）：8.04 GiB，11 项：龙族工作区 `world/v3`（455 MiB）、`compile-loops`（1.70 GiB）、观测数据 1,158 次运行及其 blob（5.88 GiB）、`prepared-novels/v1–v3`（18 MiB）、5 个遗留临时工作区（共 18 KiB）。

**后续变更。** 11 月 19 日仅将外层工程循环 `compile-novel-loop` 对接到新的阶段名。11 月 20 日已退役，见上文。

**验证**：`pnpm check` 通过；`pnpm test` 192 个文件、1,064 个用例全部通过。

## M3 新主干（2026-11-19，已完成）

新代码在 `src/compiler/pipeline/`（21 个文件，约 2,900 行）。

| 设计项 | 实现 |
|---|---|
| 阶段链与运行器 | `runner.ts`：宿主规划范围；每次尝试是独立的模型会话；模型返回后宿主自己提交并重跑栅栏；同一范围失败两次进入“待宿主复核”，阶段继续；`finish_scope` 把每条未通过的检查返回给模型 |
| 阶段栅栏 = 度量 | `view.ts` 把当前各存储组装成完整度度量读取的形状；栅栏、状态、缺口循环都调用 `measureWorldCompleteness`（按范围限定） |
| 普查 | `census.ts`：说话人位置、高频成词 n-gram（含片段与扩展过滤）、地点后缀词、引号词语；时间表达由宿主分类；栅栏：出现 ≥10 次或说话人位置 ≥3 次的候选全部有分类 |
| 观察 | `observation.ts`：16 KiB 窗口；每段直接引语、每次词表出现都是宿主候选（`host-lexical-v1`），模型接受、改写或带理由驳回；批量工具补提及、引语、事件提及、话语片段；诚实记账：“已表示”由覆盖派生，含候选的单元不能关为背景 |
| 身份 | `identity.ts`：每个词表条目一次决议（可带单元范围区分同名），宿主展开为逐条消解（`host-lexicon-v1`）并把表面形式挂到实体别名；代词、称谓、冲突、例外逐条消解；规范名不得是代词或普通名词，无名人物用原文里的限定短语 |
| 场景 | `scenes.ts`：每个话语片段一批；场景记录（地点或带理由的未知、在场者）；节拍 = 正典事件 + 类型化参与 + 效果，或显式“无变化”；提及→事件的轨迹先于事件提交；场景与事件双向链接 |
| 世界 | `world.ts`：从完整度队列派生工作项（设定术语、离图地点、名册角色对、有台词角色、关键事件、自治模板、知识获取）；每项产物或带理由的处置；全书检索与单元读取工具 |
| 行动三来源（D2） | 领域模块 `base-action-speak/move/observe/give/take`：走同一提案与校验路径，但只接受与注册定义完全一致的副本，模型看不到 domain-module；新增 `source-statement` 归纳（一次引用即成立，必须有证据）；`source-pattern` 仍需至少两个支持事件 |
| 证据 | `propose_artifacts` 把 `{unit,text}` 引用绑定为宿主构造的 EvidenceRef 与精确证据断言（整件或按 JSON Pointer） |
| 轻量名册 | `roster.ts`：候选来自原文统计；一次有界独立评审，看不到已编译的角色模型；漏掉的主要角色保留在分母里；冻结时转成名册本体的一次评审 |
| 开场 | `opening.ts`：首个场景处的初始世界，走同一提案路径 |
| 闭合 | `closure.ts`：结构与证据（无待处理提案、标注闭合、无搁置或未完成范围）、完整度（无 gap，unknown 都带理由）、切面准入清单 |
| 缺口循环 | `gaps.ts`：队列按观察 → 身份 → 场景 → 世界排序；范围内可用任何阶段的工具（D3）；失败两次搁置，其他项继续 |
| 前缀编译 | `--through-chapter`/`--through-byte` 解析为字节上限并写入管线运行记录，后续阶段与候选构建沿用 |
| 成本 | 每个范围的回执记录 token 与名义成本；`compile-novel status` 给出合计与每 KB 成本；完整度报告的成本项来自回执 |

**验证**（假模型，均为 `test/pipeline/`）

- 合成夹具（钟楼）从空到闭合通过，完整度 0 个 gap；第二次运行不调用模型。
- 三篇代表性微型小说用通用启发式代理跑完整条链：潮汐同盟闭合通过；玻璃账簿只因原文没有义务或压力陈述而停在 `possibility.autonomous-templates`；灰庭审判停在叙事覆盖与两处未锚定的时间表达。闭合如实列出未完成项，没有一次假通过。
- 每个阶段栅栏都有“漏提时拒绝完成”的反例：普查不分类、观察漏一段引语、身份漏一个代词、场景台词不在节拍内、世界不回答、名册不评审、开场无初始世界、缺口循环失败两次搁置。
- 同名人物用带范围的决议区分，名称冲突为 0；改名、调换独立句、加入引号词语后原文分母不变；v4 命名空间不读旧运行记录。
- 管线编译的工作区能构建候选包与切面准入清单；迭代 01 的准入与试玩测试改用管线标记后全部通过。

**偏离设计之处**

- 旧批次管线（`batches`、`proposal-tools` 等）在设计里只列为“接入点”，这里整体删除：TUI 与 Web 的准备流程改走新主干后它已无调用方，保留会形成两条并存的编译管线。设计“保留的”`finish-recovery` 与 `reparse` 一并删除：中断恢复由范围回执承担，章节级重编改为释放并重跑范围。
- 名册本体的评审数从两次改为一次，与设计 5.7 的“一次有界的独立评审”一致。

## M2 参考包、契约扩展、评估底座（2026-11-19，已完成）

| 工作 | 结果 |
|---|---|
| 词法清单通用化 | 直引号按段内成对、直开弯闭、跨段未闭合引语续接、“曰：”无引号话语；新增“动词＋冒号”说话人规则（子句须以唯一人名开头）；时间表达扫描；可传入外部词表 |
| 完整度报告 v2 | `completeness-policy-v2`：新增 `identity.aliases-attached`、`identity.generic-names`、`relations.roster-pairs`、`time.anchored-events`、`causality.conditioned-key-events`、`possibility.autonomous-templates`、`lore.terms-grounded` 与成本两项；显式处置（未述 / 无条件 / 仅叙述 / 无变化）可满足工作项；名册度量在未评审时为 unknown；`--range` 按字节范围度量 |
| 参考包 | `compile-novel reference export/verify`、`compile-novel compare`；龙族参考包已导出并校验，附录 B 的 17 项条数全部一致；位置 `$NWH_HOME/archives/novel-world-harness-96fd81aa9a7d/legacy-reference/a28585b1cf867f3e3a16-20261118/`（约 450 KB） |
| gold 切片 | 切片格式（版本 2 语义 gold + 来源与逐条确认）；`compile-novel gold draft/score`，按范围限定候选后用现有 13 层打分器打分；草稿未逐条确认时拒绝打分 |
| 原文分母 | `compile-novel inventory <file>`：无需工作区即可给出引语、说话人提示、时间表达、高频引号词 |

**龙族旧候选的 v2 度量**（升版前，2026-11-19）：3 项达标、26 项缺口、4 项 unknown、5 项信息；名义成本 301.45 美元（1,158 次运行，约 0.39 美元/KB）。新增层：别名挂接 77.5%，普通名词规范名 5 个，名册角色对 2/15（unknown，未评审），时间锚定 1/5，关键事件条件 8/33，自治模板 5（规范模板），设定术语 6/36。

**《三国演义》片段**（前 120 KB）：直引号直接引语 613 段（未闭合从 151 降到 8）、“曰：”3 段；全书动词提示 1,374 条；普查候选 149 个，其中玄德 127 次、说话人位置 27 次。

## 2026-11-19 当时的后续安排

M2–M4 的工作和 11 月 20 日的补全见上文。下列切片预演只记录当时的范围与安排。第 3 项已于 2026-11-20 完成，前两项在本记录中未记为完成。

**切片预演**（不调用模型，在临时工作区里规划，未写龙族工作区）：上限字节 117,806，3 个章节单元（书名页、序幕、第一幕）；普查候选 113 个（必须分类 99 个），3 个普查范围；观察窗口 9 个（每个 ≤16 KiB）；直接引语 516 段。身份、场景、世界的范围数取决于前面的结果；成本按范围实测记录。

1. **M5 切片编译**：`nwh compile-novel <龙族> --through-byte 117806`（序幕加第一幕），消耗模型额度；随后 `compile-novel gold draft` 起草 gold 切片并逐条确认、打分。
2. **清除旧数据**：`nwh maintenance purge-legacy` 预览 8.04 GiB；设计建议在切片验收后执行 `--confirm <hash>`。
3. **外层工程循环**是否退役（设计 7.3）。

## 设计修订 v2（2026-11-19）

| 工作 | 结果 |
|---|---|
| 最终态差距分析 | [end-state-gap-analysis.zh-CN.md](end-state-gap-analysis.zh-CN.md)：对照历史 `docs/` 的完整目标，补量了产物类型、事件条件、别名、设定层、闭合状态、成本分布 |
| 技术设计改为 v2 | [tech-design.zh-CN.md](tech-design.zh-CN.md)：路线从“在旧工作区上按队列补洞”改为“精简主干后从空状态重新编译” |

**决策**（用户指示按建议执行，目标是重新开启编译、旧产物作参考后清空、丢弃历史包袱）

- 切片先行：序幕加第一幕（约 117 KB）验收后才编译全书。
- 行动机制增加“原文明确陈述”归纳类型；引入基础行动的领域模块。
- 缺口循环的修复范围内允许跨阶段写。
- 不做迁移：存储、缓存、管线、提示词各升一个版本，新命名空间从空开始。
- 名册评审流程、身份消费者复验、上游修复、要求台账退役（约 197 个源文件、3.3 万行，加 85 个测试文件）。
- 旧产物导出为只读参考包，只用于对照、交叉核对和 gold 草稿，不进入新编译。

**形成草案时的情况。** 这份决定早于当天参考包导出和主干调整。各项后来完成到哪里，以上面的分项记录为准。清除预览与实际删除分开记录。

**后续决策。** 外层工程循环（`compile-novel-loop`）于次日退役，见设计第 7.3 节。

里程碑编号随 v2 调整：M2 参考包、契约扩展、评估底座；M3 新主干；M4 清场；M5 切片编译；M6 全书；M7 第二语料；M8 认证。

## M1 度量与确定性清单（2026-11-18，已完成）

| 工作 | 结果 |
|---|---|
| 宿主词法清单 `src/compiler/lexical-inventory.ts` | 直接引语 / 引号词语、专名词表与冲突、人名出现、三条保守的说话人规则；龙族上 29 ms |
| 台词参照回补 | 龙族索引从 144 句到 2,398 句；满额参照（≥ 6 句）的角色从 9 个到 24 个；只影响新构建的修订 |
| 完整度报告 `nwh compile-novel completeness` | 29 项度量覆盖 9 层；龙族：2 项达标、21 项缺口、2 项 unknown、4 项信息 |
| 基线评估 | 移入本目录（[baseline-evaluation.zh-CN.md](baseline-evaluation.zh-CN.md)），并更正两处口径 |

**决策（按建议执行，未改变既有行为）**

- 词法清单不写注释库、正典或分支状态；只作分母和展示参考。
- 词表只收被专名提及证实的名字，宁可漏也不让“男人”“叔叔”这类普通名词匹配全书。v2 里词表来源改为普查阶段的词表。
- 场景范围用话语锚点与场景证据跨度的并集：龙族的话语锚点只是约 100 字节的场景起始句。

**验证**

- 新增测试：`test/lexical-inventory.test.ts`（4）、`test/world-completeness.test.ts`（3）、`test/voice-references.test.ts` 增 1。
- 龙族只读运行：`pnpm -s dev compile-novel completeness --source a28585b1cf867f3e3a16 --brief`（构建候选约 190 秒，度量本身 < 0.1 秒）。2026-11-19 复现一致。

## 2026-11-18 当时的后续安排

当时计划先完成 M2 的参考包、契约扩展与评估底座。M5 起的模型消耗和不可恢复的数据清除另行确认。后续进展按上面的日期查阅。
