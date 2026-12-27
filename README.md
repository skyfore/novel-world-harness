# Novel World Harness

让玩家从小说中某个具体的时刻接手一个人的生活。玩家改变决定后，世界记得已经发生的事，远方的人继续过自己的日子，下一次相遇有可能因此完全不同。

**当前设计以 300 万字以上、仍在连载的网文为基本条件。** 选定版本和阅读范围后，可以在故事早期、中段或最新进展处考察不同角色的处境。新章可以改变我们对原著的理解，已经开始的玩家经历默认沿自己的历史继续。

[长篇连载的实现与复核](./iteration/architecture-review/runtime-validation.zh-CN.md)记录如何限定阅读范围、核对可玩入口、追查分支后果，以及 338.1 万汉字的离线规模演练。目前还没有用一部真实的 300 万字以上连载完成全程评审。

## 检查 Pi 的 Sol 型号

使用本地 Pi 登录并将默认模型设为 `openai-codex` 下的正式 Sol 后，新会话和新编译会从 Pi 的本地可用目录中按版本号选择最新 Sol。显式指定的 `--model`、项目 LLM 配置和已保存的编译型号继续按原选择运行。

```sh
pnpm dev doctor
pnpm dev doctor --refresh-sol
```

第一条命令只检查本地配置。第二条只联网刷新 `openai-codex` 目录，打印可用的最新 Sol，不发送生成请求，也不修改默认模型。设置 `PI_OFFLINE` 时不会联网刷新。已启动的 Web 服务会缓存目录，刷新后重启服务即可在模型设置页查看新型号。

目录取决于 Pi SDK 的版本，若刷新后仍缺少[已发布的型号](https://learn.chatgpt.com/docs/models)，请核对项目锁定的 SDK 和 [Pi 更新记录](https://github.com/earendil-works/pi/releases)。目录中出现的型号还需当前账号具备调用权限。

## 当前设计

第一次阅读建议从[总设计](./iteration/novel-world-design/README.zh-CN.md)开始，再看[《万里灯河》的十四年与停更后的十年](./iteration/novel-world-design/long-form-walkthrough.zh-CN.md)。第三十章卖掉的旧玉，九百多章才揭晓来历。等到认出它，异地借回的时机可能早已过去。往前一个冬天，想保住夜学的人仍有时间做事。

本轮沿四个方向深化设计。世界解析的可信边界决定哪些文字可以当作证据。世界模型的长期因果一致性决定从同一过去重来时要保留什么。世界自主发展的内生动力解释无人安排下一幕时，谁仍有理由先动。人物与作品的长期连续性决定十年后谁会为谁破例、这个世界里还有什么值得争取。

[总设计第七节](./iteration/novel-world-design/README.zh-CN.md#七第二轮评审后怎样逐项判断)将四项遗留问题与八项新问题逐条对应到设计判断、案例和能推翻判断的现象。第六节保留首轮八项的对照。

| 想了解什么 | 文档 |
| --- | --- |
| 从选书、选择阅读进度到进入角色，分开经历、重返旧地和追更 | [产品流程](./iteration/novel-world-design/product-flow.zh-CN.md) |
| 正文错位、重发、长期沉寂或多人误认时，怎样校准阅读范围并从原文发现整条漏掉的生活 | [总设计与解析流程](./iteration/novel-world-design/README.zh-CN.md) |
| 同一封旧信能否随重试改变，分身如何共享记忆、承担责任，哪些机会可以重来 | [世界模型](./iteration/novel-world-design/world-model.zh-CN.md) |
| 谁在玩家离开后继续做事，怎样度过几年、移交责任、形成新的本事和生活 | [自主推进](./iteration/novel-world-design/evolution.zh-CN.md) |
| 连续追更时，一句早年补写怎样影响下一代，哪些改变能与已有经历共存 | [连载更新与玩家的独立历史](./iteration/novel-world-design/serial-updates.zh-CN.md) |
| 怎样用原文和不同选择评价完整性、长期推进与连载衔接 | [长篇作品评审方案](./iteration/novel-world-design/long-form-evaluation.zh-CN.md) |
| 主角离山后，十家如何分一席，落空的聘师如何改变课堂，传音术能否传下门派的本事 | [修行长篇《十年一席》](./iteration/novel-world-design/succession-walkthrough.zh-CN.md) |
| 具体选择如何改变眼前十五分钟、十四年后的春议和下一代人的生活 | [长篇《万里灯河》](./iteration/novel-world-design/long-form-walkthrough.zh-CN.md) · [短篇《晚潮》](./iteration/novel-world-design/walkthrough.zh-CN.md) |

## 设计依据与历史记录

[《潮汐同盟》编译复盘与优化](./iteration/architecture-review/tide-compiler-optimization.zh-CN.md)追踪一次 Pi 实机编译中的重复请求和事件时间冲突，记录第二章因果复测结果以及入口评估仍未通过的原因。

[第二轮架构评审 · 千章之后，哪些事情能由世界自己决定？](./iteration/architecture-review/long-form-followup-review.zh-CN.md)逐项复核 `5c667f2`，另查真实文本的章节重叠、同一过去的重试、长期授权和跨代机缘。原评审保存在 `f25dc9c`。两轮评审都按受评版本理解，现行裁决见上方专题。

[首轮架构评审 · 三百万字以后，世界还能自己往前走吗？](./iteration/architecture-review/long-form-design-review.zh-CN.md)记录了最初八项不足。受评方案保留在提交 `d1fe385`。

[《龙族1》专题评审](./iteration/architecture-review/README.zh-CN.md)从原文的入学选择、两次授权和尾声追查哪些差异会改变后续。它包含情节透露。[实现证据附录](./iteration/architecture-review/implementation-evidence.zh-CN.md)记录当时在指定版本观察到的问题和小规模实验的边界。

| 早期工作 | 留下的证据 | 用今天的问题重读 |
| --- | --- | --- |
| [迭代 01 · 在小说世界里行动](./iteration/01-act-in-novel-world/tech-design.zh-CN.md) | [实施记录](./iteration/01-act-in-novel-world/progress.zh-CN.md) · [行动基线](./iteration/01-act-in-novel-world/probe-baseline.zh-CN.md) | 原著位置前移时，玩家尚未作出的决定、别处的进展与消息的抵达能否各自成立？ |
| [迭代 02 · 世界模型内容](./iteration/02-world-model-content/tech-design.zh-CN.md) | [实施记录](./iteration/02-world-model-content/progress.zh-CN.md) · [覆盖基线](./iteration/02-world-model-content/baseline-evaluation.zh-CN.md) · [早期差距分析](./iteration/02-world-model-content/end-state-gap-analysis.zh-CN.md) | 原文中的一个细节被记录以后，能否在跨卷重逢、角色误判和制度变更时改变可行的行动？ |

两轮迭代中的数字、决策和工作顺序对应当时的材料与版本。讨论产品行为时以当前设计为准，追查某次结果时以当时的记录为准。原始语料、历史测量、设计推演和真实长篇评审各自能支持的结论见[评审方案](./iteration/novel-world-design/long-form-evaluation.zh-CN.md)。
