# JotLedger 安全加固与 Token 生命周期修复计划（四步曲）

基于 `main`（`57febe5`）源码安全审计结果，本计划按风险优先级分四个阶段逐层加固，所有改动严格遵守项目零 npm 依赖（原生 ESM JavaScript + Cloudflare Workers / D1 / R2）与无硬编码机密约束。

## 修复总览

| 阶段 | 涵盖条目 | 核心目标 | 状态 |
| --- | --- | --- | --- |
| **Step 1** | H1, H3, Token 180 天生命周期, 管理面板轮换/注销, Shortcut 临期续期, Notifybot 通知 | 收紧 Bearer Token 默认拒绝白名单；补齐高危操作 Step-Up 覆盖；建立 180 天 Token 轮换、临期续期、30–60 天提醒与 Notifybot 推送闭环 | 已完成 |
| **Step 2** | H2, H4, M5 | 服务端共享 Gemini Key 实施硬配额与模型白名单，防导入/清空重置用量；修复前端 XLSX 流式解压炸弹校验；限制 Multipart 内存放大 | 已完成 |
| **Step 3** | M1, M2, M3 | 生产环境禁止 API Key 明文 `plain:` 回退并引入 `enc:v2:` AAD 用户绑定；封堵 `GET /api/auth/logout` CSRF；为 `jgz_session` 增加绝对有效期与 `session_version` 吊销 | 已完成 |
| **Step 4** | M4, M6, M7, Low (1–5) | AI 识别奖励降级为 `estimated` 并约束汇率范围；登出清理离线队列；外联接口冷却限流；导入校验与 CI/CD 加固 | 已完成 |

---

## Step 1：Token 最小权限、Step-Up 补齐、180 天生命周期与 Notifybot 集成

### 1.1 H1 — Bearer API Token 默认拒绝白名单
- 在 `src/worker.js` 中对 `ctx.via === 'token'` 实行集中式默认拒绝策略（allowlist），仅放行自动化必需路径与方法：
  - `GET /api/auth/me`
  - `GET /api/tokens/current`、`POST /api/tokens/renew`
  - `POST /api/ingest`、`GET /api/ai/usage`
  - `POST /api/mcp`
  - `POST /api/reimbursements/import`、`POST /api/reimbursements/submit`、`POST /api/reimbursements/confirm`
  - 只读查询：`GET /api/summary`、`GET /api/transactions`、`GET /api/transactions/:id`、`GET /api/accounts`、`GET /api/accounts/:id`、`GET /api/categories`、`GET /api/category-groups`、`GET /api/budgets`、`GET /api/tags`、`GET /api/fx/rates`、`GET /api/reward-accounts`、`GET /api/reward-events`
- 禁止 Bearer Token 直接调用：`GET /api/export/csv`、`GET/DELETE /api/receipts/:id`、交易改删（`PUT/PATCH/DELETE /api/transactions/:id`）、账户/分类/预算/周期规则/奖励写删接口，以及所有设置/备份/保险库接口（返回 `403`）。

### 1.2 H3 — Step-Up Auth 高危覆盖补齐
- 当管理员启用 Step-Up Auth（`STEPUP_PASSCODE_ENABLED=true` 或 `STEPUP_ENTRA_MFA_ENABLED=true`）时，以下接口必须通过 `requireStepUp()`：
  - `POST /api/tokens`（签发新 Token）
  - `POST /api/tokens/:id/rotate`（管理面板轮换 Token）
  - `GET /api/export/database`（全量账本导出；前端通过已解锁的 `jgz_stepup` Cookie 或先走 Step-Up 弹窗后下载）
  - `POST /api/import/database`（非 `preview: true` 的全量账本导入）

### 1.3 长期 Token 180 天生命周期、Shortcut 临期续期与管理面板轮换/注销
- **数据库迁移 `migrations/0007_token_lifecycle.sql`**：
  - 为 `api_tokens` 表新增 `expires_at TEXT`、`scopes TEXT NOT NULL DEFAULT 'automation'`、`last_reminded_at TEXT`、`reminder_stage INTEGER NOT NULL DEFAULT 0`、`rotated_from_id TEXT`。
  - 对既有未吊销且 `expires_at IS NULL` 的 Token 回填为 `created_at + 180 days`。
- **有效期与鉴权**：
  - 默认有效期 `180` 天（可通过 `env.TOKEN_TTL_DAYS` 配置，范围 `7..365`）。
  - `authenticate()` 验证 Bearer Token 时拒绝 `revoked_at IS NOT NULL` 或 `expires_at <= now` 的 Token。
- **Shortcut 临期自续期**：
  - `GET /api/tokens/current`（允许 `ctx.via === 'token'`）：返回当前 Token 的 `id`、`name`、`expires_at`、`days_remaining`、`renewable`（剩余 ≤ 60 天为 `true`）、`renew_window_days`（默认 `60`）。
  - `POST /api/tokens/renew`（允许 `ctx.via === 'token'`）：仅当当前 Token 处于临期窗口（剩余 ≤ `TOKEN_RENEW_WINDOW_DAYS`，默认 60 天）时允许自续期；原子签发新 180 天 Token、吊销旧 Token、记录 `rotated_from_id`，并异步推送 Notifybot 更新通知。
  - 更新 `shortcuts/build_shortcuts.py`，在主菜单快捷指令中新增「续期 API Token」分支，自动调用 `POST /api/tokens/renew` 并将新 Token 写回 `iCloud Drive/Shortcuts/JotLedger/config.json`。
- **管理面板轮换与注销**：
  - `POST /api/tokens/:id/rotate`（需登录会话 + Step-Up）：原子签发同名新 180 天 Token、吊销旧 Token、推送 Notifybot 轮换通知，并一次性返回新明文 Token。
  - `DELETE /api/tokens/:id`（需登录会话）：立即注销/停用指定 Token，并异步推送 Notifybot 停用通知。
  - 更新 `public/app.js` 设置页 Token 列表：展示到期日期、剩余天数状态徽标（30–60 天提示临期）、**轮换**按钮和**注销**按钮。

### 1.4 Notifybot 通知模块与 30–60 天到期提醒
- **新增 `src/notify.js`**：
  - 严格对齐 Notifybot `POST /notify` 协议：`X-Timestamp` + `X-Signature`（HMAC-SHA256 `timestamp.rawBody`），可选 `CF-Access-Client-Id` / `CF-Access-Client-Secret`。
  - 全部通过环境变量/Secrets 配置（`NOTIFYBOT_URL`、`NOTIFYBOT_WEBHOOK_SECRET`、`NOTIFYBOT_CF_ACCESS_CLIENT_ID`、`NOTIFYBOT_CF_ACCESS_CLIENT_SECRET`、`NOTIFYBOT_CHANNELS`），零硬编码；未配置或网络异常时静默降级，绝不阻断核心业务。
  - 覆盖事件：Token 轮换（`rotated`）、Token 停用/注销（`revoked`）、Shortcut 临期更新（`renewed`）、以及 60 天 / 30 天 / 7 天临期提醒（`expiring`）。
- **定时任务 `processTokenExpiryReminders(env)`**：
  - 接入 `src/worker.js` 的 `scheduled()` Cron Trigger。
  - 每日扫描未吊销且即将到期的 Token：剩余 `<= 60` 天触发 60 天提醒（`reminder_stage = 60`）、`<= 30` 天触发 30 天提醒（`reminder_stage = 30`）、`<= 7` 天触发 7 天紧急提醒（`reminder_stage = 7`），避免重复刷屏。

---

## Step 2：配额成本防绕过与输入资源上限（H2 + H4 + M5）

- **H2**：
  - `src/ai.js` 中当 `key_source === 'server'` 时，将生效的 `quota_limit` / `fallback_quota_limit` 硬性钳制在 `<= aiDailyMax(env)`，且主备模型限制在服务端允许列表内。
  - `src/routes/settings.js` 中将 `ai_usage_periods` / `ai_usage_daily` 移出用户可覆盖的 `importLedger` 写入范围，并在 `wipeUserData` 保留共享 Key 当期用量。
- **H4**：
  - `public/xlsx-import.js` 改用 `stream.getReader()` 逐块累计实际解压字节数，超出 `MAX_UNPACKED_BYTES` 立即中止；补全 `localOffset` 与 `compressedSize` 越界校验。
- **M5**：
  - `src/routes/ingest.js` 在调用 `v.arrayBuffer()` 前校验总文件数（≤ 2）与累计字节数（≤ 20 MB）。

---

## Step 3：加密与会话加固（M1 + M2 + M3）

- **M1**：
  - `src/crypto.js` 在 `access` / `entra` 模式下禁止 `plain:` 明文回退（未配置 ≥16 字符密钥时拒绝写入个人 API Key）。
  - 新增 `enc:v2:` 格式，将 `user_id` 作为 AES-GCM `additionalData`（AAD）绑定，兼容读取既有 `enc:v1:`。
- **M2**：
  - `src/auth.js` 将 `/api/auth/logout` 限制为仅允许 `POST` 并强制执行 `checkOrigin()`。
- **M3**：
  - 新增迁移 `migrations/0008_session_version.sql` 为 `users` 表增加 `session_version INTEGER NOT NULL DEFAULT 1`。
  - `jgz_session` 载荷增加 `orig_iat`（30 天绝对过期上限）和 `sv`（`session_version`），登出与清空数据时递增 `session_version` 实现服务端吊销。

---

## Step 4：AI 边界、离线安全、限流与低危/CI 收口（M4 + M6 + M7 + Low）

- **M4**：`src/routes/rewards.js` 将 AI 识别奖励事件改为 `status = 'estimated'`；`src/ai.js` 对 `receipt_exchange_rate`（`1e-6`..`1e6`）与 `units` 施加合理范围约束。
- **M6**：`public/app.js` 显式登出时清理当前用户的离线队列；`public/offline-queue.js` 将 `passcode` 加入 `SECRET_KEY`。
- **M7**：为 `/api/settings/ai/test` 与 `/api/fx/refresh` 增加轻量级每用户冷却控制，并在部署文档中补充 Cloudflare WAF Rate Limiting 建议。
- **Low**：
  - `importLedger` 校验导入 `receipts` 的 `mime_type` 与外部 URI Scheme。
  - `PUT /api/settings/stepup/passcode` 轮换密码时同步清除 `jgz_stepup` Cookie。
  - `account_map` 查表改用 `Object.hasOwn()`。
  - `accounts.js` / `recurring.js` 写入后二次 `SELECT` 补齐 `AND user_id = ?`。
  - 加固 `.github/workflows/deploy.yml` 与 `.github/workflows/release-shortcuts.yml`（补全 JS 语法检查文件列表、部署前执行本地 smoke test、避免 Bash 中直接插值 `inputs.*`）。

### Cloudflare WAF Rate Limiting 建议（生产边缘限流）
Worker 内存冷却适用于单隔离实例防误触；生产环境建议在 Cloudflare 控制台（Security → WAF → Rate limiting rules）配置边缘速率限制规则作为全局纵深防御：
- **认证与 Step-Up 接口**（`/api/auth/*`、`/api/settings/stepup/*`）：单 IP 每分钟 ≤ 20 次请求，触发 Block（60s）。
- **外联与 AI 接口**（`/api/settings/ai/test`、`/api/fx/refresh`、`/api/ingest`）：单 IP 每分钟 ≤ 30 次请求，触发 Block（60s）。
- **Token 续期与管理接口**（`/api/tokens/*`）：单 IP 每分钟 ≤ 15 次请求，触发 Block（60s）。

---

## 验证基准

每一步完成后均须通过：
1. 全量 JS 语法检查（`node --check` 覆盖 `src/**/*.js` 与 `public/**/*.js`）及 `python3 shortcuts/build_shortcuts.py --out /tmp/shortcuts-check --sign none`（Step 1）。
2. 隔离本地冒烟测试与新增安全回归用例（`bash scripts/run-smoke.sh`，严格使用 `--local --persist-to /tmp/...`，不触碰线上环境）。
