# magpie-grok-pool

Magpie 社区供应商插件：把 **Grok Web** 与 **Grok Console** 的 SSO 账号池做成两个独立的 Magpie 供应商，并在侧边栏「Grok 号池」页面里批量导入、查看、停用和删除账号。

- `grok-web` — Grok Web 通道，使用 grok.com 的 SSO Cookie（`sso` / `sso-rw`）。
- `grok-console` — Grok Console 通道，使用已关联 Console 的 SSO，通过 `console.x.ai` 的 DPoP + x-apikey 调用 Responses API。
- **不会**创建/修改 `grok` 或 `grok#…` 账号；现有 `@magpie-community/opencode-grok-auth` 的 Grok Build（SuperGrok）供应商保持原样。
- 页面第三个标签「Grok Build 迁移中」保留原有本地批量迁移流程：SSO → xAI 设备授权 → Grok Build OAuth → 写入已有 `grok` 供应商，与 Web/Console 号池完全分离。

## 安装

需要 Magpie 0.1.4600+（`magpie.page.service` 与插件页面支持）。

```sh
# 以运行 Magpie 的用户执行（Netcup 上是 magpie）
magpie plugin add github:Yeats33/magpie-grok-pool
magpie plugin list
```

升级：`magpie plugin update github:Yeats33/magpie-grok-pool`（或重新 `plugin add`）。卸载：`magpie plugin rm github:Yeats33/magpie-grok-pool`。

本地开发安装：`magpie plugin add /path/to/magpie-grok-pool`。

### Console 通道的系统依赖

Grok Console（`console.x.ai`）前面有 Cloudflare，会拒绝 Node/Bun 等非浏览器 TLS 指纹；因此 `grok-console` 的请求由随插件附带的 `vendor/playwright-core` 驱动系统 Chromium，在 `xvfb-run` 下运行（和原 Grok 号池的浏览器确认一样）。

- Linux 服务器需要系统已安装 `chromium`（默认 `/usr/bin/chromium`，可用环境变量 `GROK_CONSOLE_CHROME` 指定）、`xvfb-run` 与基础 X11 库。Netcup 已具备。
- 浏览器以运行 Magpie 的用户启动，不需要 root（Chromium 以 `--no-sandbox` 启动）。
- 首次使用某个 Console 账号时，插件会在该账号的 Console 团队里复用一个启用的 `apiKeyId`；若团队还没有 API Key，会自动创建一个名为 `xAI Chat Playground` 的 Key，并把 `apiKeyId` 存进该账号的 Magpie metadata（不保存 Key Secret）。
- 没有 Chromium/xvfb 的机器上，`grok-web` 仍然可用；`grok-console` 请求会返回明确的浏览器启动错误。

## 使用

1. 安装后在 Magpie 左侧栏打开 **Grok 号池**。
2. **Web 号池** 标签：粘贴 `账号|密码|sso`（也支持 `----` / `---` 分隔，或直接粘贴 `sso` token），点击「开始导入 Web 号池」。插件逐个调用 grok.com `/api/auth/session` 校验 SSO，并读取 `/rest/rate-limits` 判断账号等级（Basic / Super / Heavy）。已存在于 `grok-web` 号池的同邮箱会跳过。
3. **Console 号池** 标签：粘贴已关联 Grok Console 的 SSO（grok.com session 的 `cursorMerged=true`）。未关联 Console 的账号会以「未关联 Console」失败，不会写入号池。已存在于 `grok-console` 号池的同邮箱会跳过。
4. 每个账号行可以 **停用/启用**（停用后该账号的请求会直接返回 403，不影响 Magpie 里其他账号和已有的 `grok` 供应商）或 **删除**。
5. 在 Magpie 的 Providers / 模型选择里即可看到 `Grok Web (SSO)` 与 `Grok Console (SSO)`，模型如下：

| 供应商 | 模型 |
| --- | --- |
| `grok-web` Basic | `grok-chat-fast` |
| `grok-web` Super | + `grok-chat-auto`, `grok-chat-expert` |
| `grok-web` Heavy | + `grok-chat-heavy` |
| `grok-console` | `grok-4.3`, `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning`, `grok-4.20-multi-agent-0309`, `grok-4.5`, `grok-4.7`, `grok-build-0.1` |

模型目录与能力镜像自 [chenyme/grok2api](https://github.com/chenyme/grok2api) 的 `backend/internal/infra/provider/web` 与 `console`（当前只暴露可用的文本对话模型；媒体/图片/视频/语音暂未实现）。

## 协议说明

### Grok Web (`grok-web`)

- 身份：`GET https://grok.com/api/auth/session`（Cookie `sso` + `sso-rw`）。
- 额度/等级：`POST https://grok.com/rest/rate-limits`（`fast` / `auto`），按返回的 `totalQueries` 识别 Basic/Super/Heavy（7/30、50/140、150/400），并显示在 Magpie 用量卡片中。
- 对话：按 grok2api 的 mgw WebSocket 协议连接 `wss://grok.com/ws/mgw/?uid=<userId>`，发送 `session.create` → `conversation.item.create` → `response.create`，解析 `response.chunk` 的 `CHANNEL_ASSISTANT_RESPONSE` / reasoning 通道，并翻译成 Magpie 的 OpenAI Chat Completions（普通与 SSE 流式），因此 Magpie 的 Chat / Responses / Anthropic 入口都能经网关转换后使用。
- 账号等级对应的模型在 `provider.models` 里过滤；`usage` 刷新时会更新 metadata 里的 tier。

### Grok Console (`grok-console`)

- 校验：grok.com session 必须 `cursorMerged=true`。
- 请求（在真实 Chromium 页面上下文中执行，Cloudflare 通过后再 fetch，避免暴露 SSO）：
  1. `POST https://console.x.ai/v1/dpop/token`：生成 P-256 DPoP 密钥，提交公钥 JWK，换取 `token_type=DPoP` 的 access token（验证 `cnf.jkt` 与本地 JWK thumbprint 一致，并校正服务器时钟偏差）。
  2. 读取 `GET https://console.x.ai/` 的 SSR payload 复用已启用的 `apiKeyId`；没有时用 Connect protobuf 调用 `/auth_mgmt.AuthManagement/CreateApiKey` 创建一个（`xAI Chat Playground`，ACL `api-key:endpoint:*` / `api-key:model:*`），再回读 `apiKeyId` 缓存到账号 metadata。
  3. `POST https://console.x.ai/v1/responses`：带 `Authorization: DPoP <token>`、`DPoP` proof（`jti/htm/htu/iat/ath`）、`x-apikey`、`x-cluster: https://us-east-1.api.x.ai`、SSO cookies，按 grok2api `console/normalize.go` 规范化请求（`store=false`、清理有状态字段、`response_format`→`text.format`、input content 类型、reasoning effort、tools/tool_choice、grok-4.5 去除 search tools、强制 `include: reasoning.encrypted_content`），SSE/JSON 原样转发给 Magpie。
- Magpie 侧配置为 `@ai-sdk/openai` / Responses API，因此 OpenAI Responses、Chat Completions、Anthropic Messages 入口都由 Magpie 网关转换后到达本插件。

### Grok Build 迁移（独立标签）

保留原 `/root/.orca/bots/netcup/tools/magpie-grok-pool` 的全部行为：`账号|密码|sso`、`----`/`---`、已导入邮箱跳过、连续浏览器确认暂停、Clash 多出口轮换（读取 `$XDG_CONFIG_HOME/magpie/grok-pool-clash.json`，任务结束恢复原节点）、浏览器手动确认。转换结果写入 `$XDG_CONFIG_HOME/opencode-grok-auth/<目录>/auth.json`（0600）并通过 `client.auth.set` 注册到 `grok` / `grok#…`，由 `@magpie-community/opencode-grok-auth` 继续服务。**它只操作 `grok` / `grok#…`，不触碰 `grok-web` / `grok-console`。**

## 安全与存储

- SSO 存在 Magpie 的 `plugin-auth.json`（文件 0600，Magpie 自己的安全存储）对应账号的 `metadata.sso` 中；页面 API 只返回邮箱、key、tier、状态等，不返回 token。
- `grok-web#…` / `grok-console#…` 由插件按 `邮箱哈希` 生成（页面导入），原生 Magpie 登录方法首次可能使用 `grok-web` / `grok-console` 本身；与 `grok` 供应商的 key 空间完全分开。`lib/pool.mjs` 在删除/停用/写入前都会校验 key 必须属于当前 provider，拒绝任何 `grok` / `grok#…` key。
- 所有日志与错误经过 token 脱敏；页面与日志不打印 SSO。
- Console 的 Chromium 以临时 context 运行（每个 Console 账号独立 Cookie context，最多保留 3 个，最近最少使用的会被关闭），不读取用户本机浏览器配置；辅助进程随插件宿主 stdin 关闭退出。
- 页面服务只监听 `127.0.0.1:37987`（可通过插件选项 `port` 修改），只接受 `Origin: null` / 本机同源请求，并强制 `X-GB-Session` 页面能力令牌（持久化在 `$XDG_CONFIG_HOME/magpie/grok-pool-service.json`，0600，24 小时轮换）；资产全部使用相对路径，兼容 Magpie web 反向代理。
- 页面无外部 CDN，CSP 仅允许自身资产与本地服务连接。

## 已知限制与风险

- **模型能力**：只实现文本对话（含 reasoning 文本输出）。Web 通道暂不支持工具调用（`tool_call=false`）与图片/视频生成；Console 通道转发 function/web_search/x_search 等 Responses tools，但本插件不单独代理图片/视频/语音资源接口。
- **Web 通道**每次请求新建一个 mgw WebSocket（`is_temporary=true`, `disable_memory=true`），不保留上游会话；多轮对话由 Magpie 把历史消息拼进 prompt。`previous_response_id` 不会跨请求保留。
- **SSO 过期**：SSO Cookie 过期或失效时，请求/用量返回 401 并标记账号需要重新登录；插件不会自动刷新 SSO，需要在页面重新导入有效 SSO。
- **Console Cloudflare**：`console.x.ai` 对出口 IP/浏览器验证敏感。遇到 Cloudflare 拒绝时会在页面导入或 Console 请求中报错，需要更换出口或稍后重试。首次请求某个账号会启动 Chromium（约数秒），之后复用该账号的浏览器 context（空闲/超出 3 个会被回收）。
- **资源占用**：Console 每个活跃账号会占用一个 Chromium context（共享一个 Chromium 进程）；只导入需要用的 Console 账号，或在页面停用不用的账号。Web 通道只占用 Bun 插件宿主里的 WebSocket，无浏览器。
- **账号并发/封控**：Grok 可能对共享出口、频繁切换 IP 或自动化行为进行风控；本插件默认新 Web 号池并发 1（可调到 3）。请遵守 xAI 使用条款，自行评估账号风险。
- **refresh token/凭据轮换**：Web/Console 使用的是 SSO Cookie 而非 refresh token；但 Grok Build 迁移的 OAuth refresh token 会轮换，迁移后请避免在多个客户端同时使用同一账号的 Grok Build 凭据（与旧插件相同的提示）。
- **旧本地插件**：如果之前安装过只做 Build 迁移的 `/opt/magpie-grok-pool`（页面也叫「Grok 号池」），本插件已包含它的功能；部署时请移除/停用旧插件，避免出现重复的插件行和同名页面。

## 开发与测试

```sh
npm run check   # 语法检查
npm test        # 纯单元测试（不访问网络、不写真实 Magpie 配置）
```

目录说明：

- `index.mjs` — 导出 `GrokWebPlugin`、`GrokConsolePlugin`。
- `lib/web-client.mjs` — Grok Web session/quota/mgw WebSocket/OpenAI Chat 翻译。
- `lib/console-client.mjs` + `lib/console-helper.mjs` — Console DPoP、apiKey、Responses 转发与 Chromium helper。
- `lib/pool.mjs` — `grok-web` / `grok-console` 账号存取（`plugin-auth.json`，0600）。
- `lib/gui-service.mjs` + `gui/` — 「Grok 号池」页面与本地服务。
- `lib/build/` — 原有 Grok Build 迁移实现（convert/clash/browser/store）。
- `vendor/playwright-core` — 随插件分发的浏览器自动化库（与旧插件一致）。

## License

MIT
