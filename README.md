# dsh-ocgo-turbo

DeepSeek Harness 插件：把 **OpenCode Go 订阅**在 DSH 里的三项成本补齐。

| 问题 | 默认状态 | 本插件 |
| --- | --- | --- |
| 一次性调用（标题/压缩/auto-review）不带会话头 | 网关 `400 MissingSessionID` | 补确定性会话 id |
| 单次失败就得重来 | 5 次、退避上限 10s | 再挂一段 2s→5m 的定期重试（默认 20 次） |
| 速度忽高忽低（并发互挤 / 首块卡住 / 整段下发） | 各流互相分摊，卡住要等内置空闲超时 | 并发闸门（默认 3）+ 首块 45s 看门狗（转可重试 TIMEOUT）+ 速度/卡顿/整段下发观测 |
| 额度看不见 | — | 输入栏下方 5h/周/月余量环 + 缓存命中/首字/速度 |

## 结构

```
index.js            宿主：适配器补丁、统计、长尾重试、/ocgo-turbo HTTP 接口
client.js           浏览器：conversation.composer.dock 里的余量环
lib/affinity.js     会话 id 派生（确定性、幂等）
lib/stats.js        前缀指纹、缓存分类、TTFB/usage 归并
lib/quota.js        GET {baseURL}/usage 的严格解析
lib/journal.js      inflight + journal 落盘（$DSH_HOME/storages/ocgo-turbo）
cordis.patch.yml    插件行与全部参数
test/               37 个 node:test 用例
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
