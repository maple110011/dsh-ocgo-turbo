# OpenCode Go Turbo

在 DSH 里用 OpenCode Go 订阅时，把「能省的、能等回来的、该看见的」三件事补齐：

1. **每个请求都有会话身份**（会话亲和 → prompt cache 命中）。
2. **失败不再等于这一轮报废**（步边界上的长尾定期重试）。
3. **余量看得见**（输入栏下方 Turbo 徽章显示 5 小时 / 每周 / 每月剩余百分比；点开后是浮层详情，包含重置倒计时、重试与 Go 专属的缓存/前缀诊断）。

---

## 1. 为什么需要它

OpenCode Go 的网关有两条硬规则，DSH 默认只满足了一半：

| 规则 | DSH 默认行为 | 后果 |
| --- | --- | --- |
| 每个请求必须带 `x-opencode-session` | agent loop 的对话请求会带；**标题生成、上下文压缩、auto-review 等一次性调用不带** | 这些调用收到 `400 MissingSessionID`，标题/压缩直接失败 |
| 同一会话要用**稳定**的 id 才能复用 prompt cache | 同上，缺失时没有 id | 路由漂移、缓存命中率下降，首字延迟和费用都变高 |

实测（2026-11-24，本机）：

```text
POST /inference/go/openai/v1/chat/completions（无头）  → 400 MissingSessionID
POST …（x-opencode-session: probe-plain-1）            → 200
```

插件在适配器层补一个**确定性** id：同一段前缀永远得到同一个值，重试也不换路由。
普通对话沿用 DSH 自己的 sessionId，不做改写。

## 2. Turbo 余量徽章与浮层详情

`conversation.composer.dock` 里的一枚小徽章折叠时显示三段前向速度标、`Turbo` 和
**5 小时 / 每周 / 每月**的**剩余**百分比；尚无额度时显示 `—`。折叠态只放额度百分比，
不重复 DSH 输入栏已有的缓存命中/速度读数。徽章左侧的 3px 色条只在重试中或补丁未生效时
变为警告/错误色。

点击徽章后，详情**浮在按钮上方**（绝对定位、不占文档流），不会把输入区顶高；
浮层有约 0.2s 的淡入/上移过渡，支持 Esc、点击外部或再次点徽章关闭。浮层里：

- **5 小时 / 每周 / 每月**三条余量 + 各自的重置倒计时；
- 本会话的缓存命中率、平均首字延迟、请求数、前缀与重付；
- 正在进行的定期重试（第几次、间隔多久）；
- 上次进程留下的中断请求数。

数据来自宿主只读接口 `GET /ocgo-turbo/state`：密钥留在 Host，浏览器只拿到百分比。
可见时每 60 秒静默刷新，页面隐藏时停轮询。

## 3. 长尾定期重试

provider 自带的 `retryPolicy` 在步边界上重试，默认 5 次、退避上限 10 秒。
本插件在它的下游再挂一段**定期重试**，专门覆盖「等一会儿就会好」的故障：

```text
失败 → 2s → 5s → 15s → 30s → 1m → 2m → 5m → 5m → …（默认最多 20 次）
```

只对 `RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / EMPTY_RESPONSE` 生效，
鉴权、参数、内容错误立即上抛，不会拿坏配置空转。用户取消（`signal` 中止）立刻停。
每次排期/触发都写进 `storages/ocgo-turbo/journal.jsonl`（只有时间、模型、错误码、次数）。

## 4. 吞吐与抖动（速度忽高忽低）

OpenCode Go 的 `tok/s` 波动有三个来源，插件分别处理：

| 来源 | 表现 | 插件做法 |
| --- | --- | --- |
| 同一账号上并发太多流 | 多个 subagent / 后台任务同时跑，网关按流分摊，每个流都变慢且抖 | **并发闸门**（默认 3 条，超出 FIFO 排队；排队期间不建连接） |
| 首块迟迟不来（TLS/DNS/网关排队） | 看着一直转圈，最后才吐字；TTFB 从 5s 跳到 20s+ | **首块看门狗**：45s 内一个 chunk 都没有 → 中止并交回可重试的 `TIMEOUT`，让 agent 步重跑；已经出字之后**绝不中止**（不丢内容） |
| 上游解码速度本身波动 | 吐字稳定但快慢变化 | 只能观测：记录每次的 TTFB、解码时长、有效速度、块间隔分布 |
| SSE 被缓冲成「整段下发」 | 首字等很久，然后内容一次性出现；块数极少 | 观测：块数 ≤3 且输出 ≥40 token 时标成 `buffered`，不报假速度；可选 `streamFlush` 发 `Accept: text/event-stream`、`Accept-Encoding: identity`、`X-Accel-Buffering: no` |

观测口径（每次请求）：

- `TTFB`：拿到并发槽位之后 → 第一个 chunk（不含排队时间）
- `速度`：`outputTokens / 解码时长`，解码时长 = 首块 → 最后一个内容块
- `卡顿`：相邻 chunk 间隔 > 3s 的次数；`最大间隔` 另外记录
- `排队`：等槽位的时间（并发闸门引入，可用来判断是不是并发打满了）

卡片里显示 `速度 xx tok/s`、`卡顿 n`；当卡顿 ≥2 或发生首块超时，会出现一行
提示。判断方法：

```text
TTFB 高、速度正常、卡顿少      -> 网关/网络的首包延迟，不是带宽问题
卡顿多、最大间隔大、速度波动大   -> 传输层抖动（代理/VPN/跨境链路）
速度低但卡顿少、TTFB 稳定       -> 上游解码慢，插件无解，换模型/时段
排队时间高                     -> 并发闸门在起作用（把 concurrency 调大或减少并行 subagent）
```

## 5. 安装

```sh
# 目录安装（本仓库路径）
dsh plugin --profile web add /path/to/dsh-ocgo-turbo
# 或：DSH → 插件 → 添加插件 → 填本地目录
```

重启 `dsh web`。确认：

```sh
curl -s http://127.0.0.1:3080/ocgo-turbo/health
# {"ok":true,"version":1,"patched":true,"adapters":1,"injections":0}
curl -s "http://127.0.0.1:3080/ocgo-turbo/state?session=<session-id>"
```

- `patched:true`：会话亲和已经挂到 live 适配器实例上（不是只打了原型）。
- `present`：走过补丁、且**本来就带** sessionId 的请求数——它大于 0 就说明
  补丁确实在真实请求路径上。
- `injections`：**缺** sessionId、被补了一个确定性 id 的请求数（标题/压缩/
  auto-review 等一次性调用）。
- `patched:false` 表示 `llm.adapters` 里找不到该 provider（余量与重试仍然工作）。

## 6. 配置

全部在 `cordis.patch.yml` 的那一行里，改完重启：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `providers` | `[opencode-go]` | 只对这些路由生效 |
| `apiKeyRef` | `OPENCODE_API_KEY` | 凭据引用（Host 端解析） |
| `baseURL` | `https://opencode.ai/inference/go/v1` | 余量接口 = `{baseURL}/usage` |
| `sessionAffinity` | `true` | 缺会话 id 时派生确定性 id |
| `stableTools` | `true` | 发送前把 tools 按名字排稳；只治「顺序抖动」，不隐藏真正的集合变化 |
| `auxLanes` | `[session-title, auto-review]` | 这些 purpose 的辅助调用改用独立会话车道（独立 `x-opencode-session`），不再排在对话前面；`compaction` 默认不入表以保住大前缀缓存 |
| `auxConcurrency` | `2` | 辅助调用自己的并发池；`0` = 不限。它不占用对话的 `concurrency` 槽位 |
| `concurrency` | `3` | 同一账号最多同时几条流；`0` = 不限 |
| `streamFlush` | `false` | 可选：请求网关逐块转发；仅在持续出现 buffered 时打开 |
| `stall.abortMs` | `45000` | 首块超时；`0` = 关闭。本机实测首块可到 22s，别设太紧 |
| `stall.gapMs` | `3000` | 块间隔超过它记一次卡顿（只统计） |
| `retry.delaysMs` | `[2s,5s,15s,30s,1m,2m,5m]` | 排期表，超出后保持最后一档 |
| `retry.maxAttempts` | `20` | `0` = 不限 |
| `retry.codes` | 见上 | 可重试的失败码 |
| `quota.cacheSeconds` | `45` | 余量缓存 |
| `ring.enabled` | `true` | 关掉则输入栏不显示 |
| `ring.pollSeconds` | `60` | 可见时的刷新间隔 |

## 7. 与 DSH 内置「缓存命中」的口径差异

两处数字用的是**同一个公式**（`cacheRead / (未缓存输入 + 缓存读 + 缓存写)`），
但**统计窗口不同**，所以数值本来就不该被期待逐位相等：

| | DSH 输入栏的 `缓存命中 xx%` | 本插件卡片里的 `缓存命中` |
| --- | --- | --- |
| 来源 | `tokenUsage` 会话投影，折叠**整段会话日志** | 插件实时观测 `llm/stream` 的 usage chunk |
| 起点 | 会话创建 | **插件装载**（重载插件会从 0 重新累计） |
| 范围 | 该会话里**所有 provider / 模型** | 只统计 `providers` 列出的路由（默认 `opencode-go`） |
| 重试 | 每次 attempt 都计入（`llm/retry-started` 收口） | 同样逐次计入 |
| 展示 | 部分命中绝不四舍五入成 100%，会自动加小数位 | 已对齐同一规则（`formatHitPercent`） |

典型差异来源，按影响从大到小：

1. **四舍五入**：早期版本 `Math.round(99.75) → 100%`，而 DSH 显示 `99.8%`。
   现在两边都不会把部分命中显示成 100。
2. **起点不同**：插件重装/宿主重启后，插件从 0 开始；DSH 仍显示整段会话，
   于是「插件 3 次请求 100%」对「会话 30 次请求 99.3%」是正常现象。
3. **混用 provider**：同一会话里如果还用了 DeepSeek 官方等模型，DSH 的分子
   分母都包含它们，插件只含 OpenCode Go。
4. **辅助调用**：标题/压缩等一次性调用没有 sessionId，插件把它们记在 `aux`
   名下，不计入某个会话的卡片；DSH 的投影只折叠进入会话日志的请求。

卡片里因此把范围写成「本会话（Go · 自装载）」，并给出一行说明；要看与 DSH
完全同口径的数字，直接看输入栏那枚内置胶囊。

## 8. 已实测（2026-11-24，本机 web profile）

| 项 | 结果 |
| --- | --- |
| 余量接口 | `GET /inference/go/v1/usage` → 200，三窗口 `percent/resetsAt` 均合法 |
| 缺会话头 | 上游 400 `MissingSessionID`（补头后 200） |
| `patched` | `true`，`adapters: 1`，实测 `present` 到 19（补丁在真实请求路径上） |
| 缓存 | 单会话 19 次请求命中率 99.75%，缓存读 6.67M tok，前缀 18/18 stable |
| 吞吐 | 单会话 5 次请求：TTFB 9–14s，解码速度 156–165 tok/s，平均块数 102，block 间隔最大 0.6s，`buffered` 0 次 |
| 异常样本 | 曾观测到一次「TTFB 15.7s 后 215 tok 在 ~22ms 内到齐」（块极少）→ 被判定为 buffered，不报 9773 tok/s 的假速度 |
| 前缀分类 | 修正为「上一轮是否为这一轮的前缀」后：18 次 stable、0 次 history |
| Turbo 余量徽章 | 输入栏下方显示 5 小时/每周/每月百分比；点击后浮层详情（重试/前缀/余量/重置倒计时）已渲染，输入区高度不变 |
| DSH 适配 | `0.3.0-rc.1`：插件行 `active`，`/ocgo-turbo/state` 返回 200，Turbo 浮层与长尾重试在真实会话中工作 |
| 单元测试 | `node --test test/*.test.mjs` 48/48 通过 |

## 9. 已知边界

- 本插件与 `dsh-opencode-go` / `dsh-opencode-ai`（Provider 接入、账号与额度看板）、
  `dsh-plugin-opencode-route`（首请求探测/重掷路由）是并列关系，不替代它们。
  本插件和它们一样显示三窗口额度百分比；差别在于详情是锚定在按钮上方、不改变输入区高度的浮层，并提供长尾重试、前缀稳定性与重付诊断。

- 余量接口是 OpenCode Go 官方网关的 `/usage`，不是公开文档契约；上游改形状时
  插件会显示「余量不可用」而不是瞎猜数字。
- 会话亲和依赖 `PiAiAdapter` 的 `stream` / `prepareCall` 两个方法名；上游改名会
  静默退回「无亲和」状态（不会更糟），`/health` 的 `patched` 字段会说明。
- 长尾重试停留在**进程内**的 agent 步边界。进程被杀之后不会自动续跑（那会带来
  无人值守的计费）；中断事实会落进 journal 并在 Turbo 浮层里显示。
- 统计与 journal 存在 `$DSH_HOME/storages/ocgo-turbo/`，只含模型名、错误码与
  token 计数，不含对话正文。

---

## 10. 2026-11-24 实测：TTFT 与缓存命中率的归因

本节数字全部来自本机当天的真实测量（直连网关的探针 + 插件统计 + DSH 用量账本），
目的不是「感觉快了」，而是把每个数字归到具体原因上。

### 10.1 TTFT 的大头是网关排队，不是网络、不是本地 prefill

用 Node `https` 直接请求 `/inference/go/openai/v1/chat/completions`（32 token 的小请求），
分段计时：

| 段 | 实测 |
| --- | --- |
| DNS + TCP 建连 | 0.2–0.5 s |
| TLS 握手 | 0.5–0.7 s |
| 服务器到首个响应字节 | **3–20 s** |

请求体只有一句 "say OK"、输出上限 8 token，因此 3–20 s 只可能是网关的准入/排队，
与我们的 prompt 大小、缓存、reasoning 都无关。同一时段负载越高，这一段越接近 20 s；
空闲时段可低到 3 s。本机插件统计的 624 次请求里，TTFB 均值 14 s、排队均值 8.3 s，
与上表一致。

### 10.2 网关按 `x-opencode-session` 串行化

同一时刻并发 4 条实测：

| 场景 | 首字节 |
| --- | --- |
| 4 条并发、**不同** session id | 3.4 / 3.4 / 3.5 / 3.9 s（并行） |
| 4 条并发、**同一** session id | 13.0 / 13.8 / 15.4 / 15.9 s（排队） |

结论：同一会话 id 的请求在网关侧排队。辅助调用（标题生成、auto-review、压缩）
默认与对话共用会话 id，所以它们一旦与对话重叠，就会排在用户这一轮前面。
本插件因此把 `session-title` 与 `auto-review` 移到独立车道。

### 10.3 缓存是「会话 id + 前缀」双键

探针（相同 5.4k token 前缀，连续请求）实测：

| 请求 | cache hit / prompt | 首字节 |
| --- | --- | --- |
| 首次，会话 A | 0 / 5381 | 12.3 s |
| 重发，会话 A | **5376 / 5381** | 12.1 s |
| tools 列表加一个工具，会话 A | **0 / 5412** | 3.7 s |
| 换会话 B（前缀完全相同） | **0 / 5381** | 3.1 s |
| 回到会话 A 原前缀 | **5376 / 5381** | 7.8 s |

两条结论：换 session id 或改 tools 都会把整段前缀的缓存清零；tools 在 prompt 最前面，
所以 tools 一变，后面整个对话全部重新计费。

### 10.4 修正（2026-11-24 20:00 复测）：真实会话里 tools 并没有频繁变动

上一条的机制本身成立，但它**不是本机命中率差的真实原因**。
把当天全部会话的 request/header 与 session/title-llm-request 事件对齐后：

- 使用 PTC 预设的会话，每次请求声明的 tools 恒为 [run_code]（扫描 8 个会话，
  声明数始终是 1）；只有 standard 预设的会话出现过一次真实变化 69 → 73
  （团队工具 team_task_* 被加入）。
- 旧插件统计里「每个会话 2 次 tools 变化」与「每个会话 1 次标题生成」精确对应
  （标题生成 2 次的会话就是 4 次），因为标题/auto-review 这类一次性调用
  **不带 tools**，旧版把它们的指纹和对话放在同一条链里比较，于是制造了两次假变化。
  这也是为什么 repaidTokens 只有 211 token——假变化对应的请求本身很小。

真实命中率缺口（当天 16 个会话、1432 个 step 的 usage 汇总 97.09%）来自两处：

1. **每步新增内容的必然 prefill**：工具结果、用户消息从未发送过，必须未命中。
2. **网关侧整段前缀丢失**（与我们的请求前缀无关）：无故障会话的 step 命中率
   可达 99.8–99.9%，而超时/拥堵较多的会话会出现单步命中 0–35% 的整段重算
   （单步 miss 15.4 万–23.6 万 token）。这些会话没有发生压缩（日志里没有
   compaction 事件），最可能的原因是网关在过载/重路由时丢了节点本地的前缀缓存。
   该结论依赖现有观测，尚不能证明根因。

新版据此做了两件事：前缀判定按车道比较（标题/auto-review 各走自己的链，
不再污染对话），并用 usage 里真实未缓存 token 记 repaidTokens，
让「重付」只反映真实损失。

### 10.5 关于 DeepSeek 原生增量工具（defer_loading / tool_addition）

2026-11-24 直连实测：

| 端点 / 请求 | 结果 |
| --- | --- |
| 官方 api.deepseek.com/anthropic：tools 里 defer_loading: true 且未激活 | 200，约 0.9 s；模型改调 anchor（延迟加载的工具不可见） |
| 官方同上 + 消息里 tool_addition 按 tool_reference 激活 | 200，约 1.2 s；模型正确调用 weather |
| 官方：tool_addition 带内联 tool_definition | **422**：unknown variant tool_definition, expected tool_reference |
| opencode-go /inference/go/anthropic/v1/messages + tools | 90 s 超时（同时段普通请求也要 120 s，属网关拥堵，不能据此判定不支持） |
| opencode-go OpenAI 兼容端点 | 无增量工具通道；pi-ai 的 openai-completions 会把 deferLoading 工具直接过滤掉 |

结论：DeepSeek 的缓存友好增量工具只能「先声明（defer_loading）、后按名字激活
（tool_reference）」，DSH 的 dsh-llm-deepseek 序列化正是这个形状；
它跑在 Anthropic 协议路由上，OpenAI 兼容路由表达不了。

### 10.6 仍然无法在客户端消除的部分

网关准入排队（平时 3–20 s，拥堵时可到 120 s）是 OpenCode Go 的共享容量，
客户端改不掉。官方 api.deepseek.com/anthropic 同时段实测首字节 0.6–1.2 s。
要同时拿到低 TTFT 与 99%+ 命中率，交互式请求应路由到官方；OpenCode Go
适合批量、可等待的任务。插件能做的只是别在它上面叠加自造排队。
