# Novel World Harness

让玩家从小说中某个具体的时刻接手一个人的生活。玩家改变决定后，世界记得已经发生的事，远方的人继续过自己的日子，下一次相遇有可能因此完全不同。

**当前设计以 300 万字以上、仍在连载的网文为基本条件。** 选定版本和阅读范围后，可以在故事早期、中段或最新进展处考察不同角色的处境。新章可以改变我们对原著的理解，已经开始的玩家经历默认沿自己的历史继续。

以下是产品设计及其依据。设计目标与已观察到的产品行为分别记录。目前还没有用一部真实的 300 万字以上连载完成全程评审。

## 当前设计

第一次阅读建议从[总设计](./iteration/novel-world-design/README.zh-CN.md)开始，再看[《万里灯河》的十四年与停更后的十年](./iteration/novel-world-design/long-form-walkthrough.zh-CN.md)。第三十章卖掉的旧玉，九百多章才揭晓来历。等到认出它，异地借回的时机可能早已过去。往前一个冬天，想保住夜学的人仍有时间做事。

本轮修订围绕世界解析完整性、因果解释、多尺度自主推进和世界长期发展展开。[总设计第六节](./iteration/novel-world-design/README.zh-CN.md)逐项对照八个风险、相应的设计判断和能推翻判断的例子。

| 想了解什么 | 文档 |
| --- | --- |
| 从选书、选择阅读进度到进入角色，分开经历、重返旧地和追更 | [产品流程](./iteration/novel-world-design/product-flow.zh-CN.md) |
| 如何发现整条漏掉的生活，从结果反查谁最早有理由行动、最晚何时还来得及 | [总设计与解析流程](./iteration/novel-world-design/README.zh-CN.md) |
| 多种解释都符合原著时怎样取舍，身份、资源、机会和制度如何随历史改变 | [世界模型](./iteration/novel-world-design/world-model.zh-CN.md) |
| 谁在玩家离开后继续做事，怎样度过几年、移交责任、形成新的本事和生活 | [自主推进](./iteration/novel-world-design/evolution.zh-CN.md) |
| 新章揭露旧事、作者重写、发现误读时，哪些判断需要改变 | [连载更新与玩家的独立历史](./iteration/novel-world-design/serial-updates.zh-CN.md) |
| 怎样用原文和不同选择评价完整性、长期推进与连载衔接 | [长篇作品评审方案](./iteration/novel-world-design/long-form-evaluation.zh-CN.md) |
| 具体选择如何改变眼前十五分钟、十四年后的春议和下一代人的生活 | [长篇《万里灯河》](./iteration/novel-world-design/long-form-walkthrough.zh-CN.md) · [短篇《晚潮》](./iteration/novel-world-design/walkthrough.zh-CN.md) |

## 设计依据与历史记录

[第二轮架构评审 · 千章之后，哪些事情能由世界自己决定？](./iteration/architecture-review/long-form-followup-review.zh-CN.md)逐项复核 `5c667f2` 的八处修订，另查真实文本的章节重叠、同一过去的重试、长期授权和跨代机缘。评审结论与当前设计分开保留。

[三百万字长篇连载方案架构评审](./iteration/architecture-review/long-form-design-review.zh-CN.md)记录了本轮修订的起点。受评方案保留在提交 `d1fe385`。上方各专题已经吸收评审意见，原评审保留当时的判断，便于对照。

[《龙族1》专题评审](./iteration/architecture-review/README.zh-CN.md)从原文的入学选择、两次授权和尾声追查哪些差异会改变后续。它包含情节透露。[实现证据附录](./iteration/architecture-review/implementation-evidence.zh-CN.md)记录当时在指定版本观察到的问题和小规模实验的边界。

| 早期工作 | 留下的证据 | 用今天的问题重读 |
| --- | --- | --- |
| [迭代 01 · 在小说世界里行动](./iteration/01-act-in-novel-world/tech-design.zh-CN.md) | [实施记录](./iteration/01-act-in-novel-world/progress.zh-CN.md) · [行动基线](./iteration/01-act-in-novel-world/probe-baseline.zh-CN.md) | 原著位置前移时，玩家尚未作出的决定、别处的进展与消息的抵达能否各自成立？ |
| [迭代 02 · 世界模型内容](./iteration/02-world-model-content/tech-design.zh-CN.md) | [实施记录](./iteration/02-world-model-content/progress.zh-CN.md) · [覆盖基线](./iteration/02-world-model-content/baseline-evaluation.zh-CN.md) · [早期差距分析](./iteration/02-world-model-content/end-state-gap-analysis.zh-CN.md) | 原文中的一个细节被记录以后，能否在跨卷重逢、角色误判和制度变更时改变可行的行动？ |

两轮迭代中的数字、决策和工作顺序对应当时的材料与版本。讨论产品行为时以当前设计为准，追查某次结果时以当时的记录为准。原始语料、历史测量、设计推演和真实长篇评审各自能支持的结论见[评审方案](./iteration/novel-world-design/long-form-evaluation.zh-CN.md)。
