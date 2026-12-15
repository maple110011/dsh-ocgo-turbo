# dsh-ocgo-turbo

**OpenCode Go 的本地加速层。** 它不注册新的 provider、不改模型目录、不管理账号，也不挑选或重掷网关路由；它只在现有的 `opencode-go` 路由上补一层本地加速与自愈：给缺会话头的辅助调用补稳定 id、稳住前缀缓存、限制并发、盯住首块，并在失败后定期重试。折叠态显示 5 小时 / 每周 / 每月剩余百分比；点击后在浮层详情里看重置倒计时、重试和 Go 专属的缓存/前缀诊断。浮层覆盖在对话区上方，不改变输入区高度。

当前适配 DSH `0.3.0-rc.1`，并在 `package.json` 的 `engines.dsh` 里声明 `^0.3.0-rc.1`；其他版本会被 DSH 的兼容性检查拒绝加载。

| 问题 | 默认状态 | 本插件 |
| --- | --- | --- |
| 一次性调用（标题/压缩/auto-review）不带会话头 | 网关 `400 MissingSessionID` | 补确定性会话 id |
| 单次失败就得重来 | 5 次、退避上限 10s | 再挂一段 2s→5m 的定期重试（默认 20 次） |
| 速度忽高忽低（并发互挤 / 首块卡住 / 整段下发） | 各流互相分摊，卡住要等内置空闲超时 | 并发闸门（默认 3）+ 首块 45s 看门狗（转可重试 TIMEOUT）+ 速度/卡顿/整段下发观测 |
| 缓存命中率低于官方 API（工具顺序/集合抖动、辅助调用挤车道） | 整段前缀重付 | 工具顺序归一 + 前缀变动取证（工具名级）+ 辅助调用独立车道/独立并发池 |
| 额度看不见 | — | 输入栏下方 Turbo 徽章显示 5h/周/月余量；点开是浮层详情（重置倒计时/重试/前缀诊断） |

## 与同类 OpenCode Go 插件的边界

- `dsh-opencode-go`、`dsh-opencode-ai` 主要做 Provider 接入、多账号容灾、模型目录和额度看板；本插件不重复这些入口，而是继续使用现有的 `opencode-go` 路由和账号配置。
- `dsh-plugin-opencode-route` 用首个请求探测或重掷路由来换低延迟；本插件不重掷路由，它保留稳定的 `x-opencode-session` 亲和，修的是辅助调用缺会话头、工具顺序抖动、并发互挤和长尾失败。
- 同类插件也常有三窗口额度百分比；本插件保留这个读数，但把它收在一个带 Turbo 标记的入口里，点开后是锚定在按钮上方的浮层（不改变输入区高度），详情再给出长尾重试、前缀稳定性与重付诊断。

## 结构

```
index.js            宿主：适配器补丁、统计、长尾重试、/ocgo-turbo HTTP 接口
client.js           浏览器：conversation.composer.dock 里的 Turbo 余量徽章与浮层详情
lib/affinity.js     会话 id 派生（确定性、幂等）
lib/stats.js        前缀指纹、缓存分类、TTFB/usage 归并
lib/quota.js        GET {baseURL}/usage 的严格解析
lib/journal.js      inflight + journal 落盘（$DSH_HOME/storages/ocgo-turbo）
cordis.patch.yml    插件行与全部参数
test/               48 个 node:test 用例
```

## 接口

```text
GET  /ocgo-turbo/health            -> { ok, patched, adapters, injections }
GET  /ocgo-turbo/state?session=ID  -> 余量、会话/全局统计、重试状态、journal 尾部
POST /ocgo-turbo/quota/refresh     -> 强制刷新余量
```

只读、同源、无密钥外泄；跨站请求（`Sec-Fetch-Site: cross-site`）直接 403。

## 验证

```sh
node --test test/*.test.mjs
curl -s http://127.0.0.1:3080/ocgo-turbo/health
curl -s "http://127.0.0.1:3080/ocgo-turbo/state?session=<session-id>"
```

`patched:true` = 会话亲和已挂到 live 适配器上；`present`/`injections` 分别是
「带会话 id 的请求数」和「被补 id 的请求数」，用来确认补丁真的在请求路径上。

详细设计、配置与边界见 [docs/DETAIL.md](docs/DETAIL.md)。
