# AGENTS.md

> 详细使用与部署文档见 [README.md](README.md)（中文）/ [README_EN.md](README_EN.md)；需求与里程碑见 [TODO.md](TODO.md)。本文件只记录**当前项目状态、跨会话架构不变量、已知困境/避坑清单与开发日志**，便于任何模型或开发者随时无损接手。

## 当前项目状态快照（接手必读）

- **代码仓库**：公开仓库 `JotLedger`（分支 `main`，初始提交 `ed6805f` 已推送；当前本地工作区有未提交的 Phase 1.5 更新与 CI 工作流，**按用户要求暂不 `git commit` / `git push`**，待后续功能或用户确认后再统一提交）。
- **线上运行状态**：
  - Worker `jotledger` 已部署至自定义域名，关闭了 `workers.dev` 与 `preview_urls`，并前置 Cloudflare Access（Self-hosted + 专用 Service Token + Worker 端 `AUTH_MODE=access` JWT 校验），实测未登录返回 `302` 拦截。
  - 远程 D1 `jotledger_d1` 已执行 `0001_init.sql` 与 `0002_user_ai_settings.sql`；远程 R2 `jotledger-receipts` 已创建；生产 Secrets（`GEMINI_API_KEY`、`SETTINGS_ENCRYPTION_KEY`）已配置。
  - 本地真实部署配置位于 `wrangler.local.toml`（已加入 `.gitignore` 与 `.git/info/exclude`，严禁提交）。
- **已实现模块**：
  - Phase 1 MVP 全部功能（记账 CRUD、多模态录入、周期记账、iOS PWA、三种认证模式、双语文档）。
  - Phase 1.5（已上线、本地待提交）：默认模型升级至 `gemini-3.8-flash`（含自动降级与 `thought` 过滤）、前端 API Key 轮换（D1 内 AES-256-GCM 静态加密）、自定义主/备模型与额度/超限策略/刷新周期、持久化周期用量（`ai_usage_periods`）、双通道导入导出（`jotledger-db-v1` 不含密钥 + `jotledger-vault-v1` 可选加密）、脱敏 GitHub Actions 工作流（`.github/workflows/deploy.yml`）。
- **下一项最高优先待办**：
  - **Phase 2.1（`migrations/0003_accounts_fx_interest.sql`）**：完整可执行设计已落盘至 [docs/PHASE_2_1_PLAN.md](docs/PHASE_2_1_PLAN.md)，涵盖账户深度管理（卡品牌+后四位识别、余额监控、信用卡额度/还款日/自动还款与转账、储蓄/钱包年化利率自动计息）+ 多币种体系（自定义符号映射、多币种账户子余额、24h 汇率缓存与票面换汇识别）。详细拆分另见 [TODO.md](TODO.md)。

## Checkpoint 2026-12-19（架构审计与交接基线）

- **代码与分支状态**：公开仓库 `main` 远端基线为 `ed6805f`（Phase 1 MVP）；本地工作区保留 Phase 1.5 已上线但**暂未提交**的改动（`0002_user_ai_settings.sql`、`src/crypto.js`、`src/routes/settings.js`、`.github/workflows/deploy.yml` 及对应前端/Worker 更新）与本次新增的 [docs/PHASE_2_1_PLAN.md](docs/PHASE_2_1_PLAN.md)。按用户要求未执行 `git commit` / `git push`，运行时代码零改动。
- **生产状态**：Worker `jotledger`（自定义域名 + Cloudflare Access Self-hosted + Service Token + Worker JWT 校验）、远程 D1 `jotledger_d1`（已应用 `0001` 与 `0002`）、R2 `jotledger-receipts`、生产 Secrets（`GEMINI_API_KEY`、`SETTINGS_ENCRYPTION_KEY`）均已在线运行；本地真实配置位于未追踪的 `wrangler.local.toml`。
- **Phase 2.1 暂停的真实根因**：此前尝试推进 Phase 2.1 编码时，**所用的 Claude / GPT 编码模型触及 5 天周期用量上限（5-day usage limit）**（叠加超长历史会话上下文负担），并非单纯上下文卡顿；代码未做任何修改。已整理可直接单轮落地的 [docs/PHASE_2_1_PLAN.md](docs/PHASE_2_1_PLAN.md)，待编码模型额度重置后在新开干净会话中直接执行。
- **已核验的关键架构结论**：`src/routes/transactions.js` 对信用卡与非信用账户采用统一「净余额」符号约定（支出 `-amount_cents`、收入 `+amount_cents`，信用卡欠款为负数），因此 Phase 2.1 的 `transfer`（含储蓄还信用卡）双边符号完全统一（转出 `-`、转入 `+`），无需按账户类型特殊反转。
- **Phase 1.5 代码审计发现（Concrete Findings，建议随 Phase 2.1 一并修复）**：
  1. **`.github/workflows/deploy.yml` 管道 `SIGPIPE` 风险（已修复）**：已将 `yes | npx --yes wrangler@4 d1 migrations apply ...` 改为 `CI=true npx ...`（消除 `pipefail` 下 `SIGPIPE (141)`），并补上 `CUSTOM_DOMAIN` 去协议头/尾斜杠清洗与显式 `[vars]` 锚定插入。
  2. **`src/routes/settings.js` 备份导入边界（中高）**：
     - `importLedger` 使用 `ON CONFLICT (id)`，但 `transactions` 另建有部分唯一索引 `idx_tx_user_idem(user_id, idempotency_key)`；若导入同 `idempotency_key` 但不同 `id` 的交易会触发 `UNIQUE` 异常并中止后续 50 行批次（前序批次已提交，可能短暂造成余额与账单不一致）。
     - `importLedger` 对缺失字段统一绑定 `null`，后续 `0003` 新增 `NOT NULL DEFAULT` 列时必须配置每列缺省值，才能兼容旧版 `jotledger-db-v1` 备份导入。
     - 跨认证模式迁移（`user_id` 变更）时，`r2` 小票指针因 `storage_key.startsWith(user.id + '/')` 校验会被静默跳过且响应未返回 `skipped` 提示；`/api/export/database` 导出 `user` 字段但 `/api/import/database` 未恢复之（仅保险库恢复）。
  3. **`src/crypto.js` 保险库 PBKDF2 CPU 上限（中）**：`encryptVault` / `decryptVault` 在 Worker 内执行 310,000 次 PBKDF2-SHA256（且解密允许外部 JSON 指定最高 2,000,000 次），在 Workers 免费版 10ms CPU 上限下易触发 `1102` 超时；计划在 Phase 2.2 迁移至浏览器端 Web Crypto 执行并收紧上限。
  4. **`src/auth.js` API Token 权限收口（中）**：`POST /api/tokens` 已拒绝 `ctx.via === 'token'`（403），但 `GET /api/tokens` 与 `DELETE /api/tokens/:id` 未校验 `ctx.via === 'token'`，导致快捷指令 Token 可列出并吊销其他 Token。
  5. **`src/routes/ingest.js`、`src/routes/accounts.js`、`src/routes/transactions.js` 与 `src/ai.js` 细节（低-中）**：
     - `ingest.js` 对非法 `exchange_rate`（`NaN` 或 `<= 0`）静默回退 `1.0` 而非返回 400；`transactions.js` 的 `balanceDelta` 对「既非账户币种又非默认币种」的第三币种静默跳过余额更新；`summary()` 聚合包含 `pending` 交易且 Phase 2.1 必须显式排除 `kind = 'transfer'`。
     - `accounts.js` `DELETE /api/accounts/:id` 目前仅查 `transactions.account_id`，Phase 2.1 须同步检查 `to_account_id` 并清理依赖的 `autopay_source_account_id` 与 `account_balances`。
     - `ai.js` 在调用 Gemini 之前即扣减 `ai_usage_periods` 额度，上游超时或报错降级时额度不回滚；`recurring.js` 对外币周期规则未自动拉取汇率（按 `1.0` 落账）。

## 核心架构不变量（严禁破坏）

1. **金额一律整数最小单位（分）**：数据库、API 内部、计算均用 `*_cents` 整数；字符串金额只在边界用 `toCents()` / `fromCents()` 转换（字符串解析，半入，禁止 `parseFloat * 100`）。`exchange_rate` 与 `annual_interest_rate` 允许使用 `REAL`。折算：`base_amount_cents = round(amount_cents * exchange_rate)`。
2. **全表多租户隔离（`user_id`）**：所有业务表带 `user_id`，所有查询/更新/删除/JOIN 必须 `WHERE user_id = ?`。新增表或路由时先写隔离，再写功能。
3. **幂等防重**：`transactions` 有部分唯一索引 `UNIQUE(user_id, idempotency_key)`（非空生效）。`/api/ingest` 先查幂等键再调 AI；周期记账键为 `recurring:<rule_id>:<run_date>`；后续自动还款/结息须沿用幂等键（`autopay:<card_id>:<YYYY-MM>`、`interest:<account_id>:<YYYY-MM>`）。
4. **时间约定**：`occurred_at` 为用户本地墙上时间 `YYYY-MM-DDTHH:MM:SS`（无时区后缀），月份筛选用字符串范围；带时区输入经 `normalizeOccurredAt()` 转换；`created_at`/`updated_at` 为 UTC ISO。
5. **余额联动**：创建 / 修改 / 删除交易（含未来 `transfer`）必须在同一个 `DB.batch` 内原子更新 `accounts.balance_cents`（及多币种 `account_balances`）。核心入口在 `src/routes/transactions.js`，ingest 与定时任务必须复用，不得绕过。
6. **AI 永不阻塞记账**：无 Key、超额或调用失败时，自动按规则兜底并返回 `ai_notice`。调用方显式字段优先于 AI 结果；低置信度（<0.6）标为 `pending`。
7. **认证与权限边界**：支持 `single` / `access` / `entra`，任意模式均接受每用户 `Authorization: Bearer`（数据库仅存 SHA-256）；无效 Bearer 一律 401 不回退。Cookie/Access 写请求校验 `Origin`。**API Token 禁止调用密钥管理、AI 设置与数据导出/导入接口（返回 403）**，仅限浏览器会话操作。
8. **前端安全与缓存**：仅用 DOM API 渲染用户数据，**严禁 `innerHTML`**；CSP 见 `public/_headers`；Service Worker 绝不缓存 `/api/*`（修改前端静态资源后记得递增 `public/sw.js` 缓存版本号）。
9. **小票存储**：二进制仅存 R2（`<user_id>/<YYYY>/<MM>/<receipt_id>.<ext>`），经 `GET /api/receipts/:id` 鉴权读取；`webdav` / `nas_sftp` / `ios_photo_id` / `external_url` 仅存指针；音频不落盘。
10. **增量迁移保数据**：新增表/字段一律新建 `migrations/000N_*.sql`，**绝不修改已发布的 `0001_init.sql`、`0002_user_ai_settings.sql`**，确保跨部署数据与用户加密密钥不丢失。

## 当前困境与接手注意事项（Known Issues & Blockers）

1. **Workers 免费版 CPU 上限与保险库 PBKDF2 加密**：`src/crypto.js` 的个人保险库加密使用 PBKDF2-SHA256 310,000 次迭代，在 Cloudflare Workers 免费版 10ms CPU 上限下可能超时失败（付费版无碍）。若需彻底兼容免费版，应将 PBKDF2 + AES-GCM 加解密迁移至前端浏览器 Web Crypto 执行，Worker 仅透传密文。
2. **`SETTINGS_ENCRYPTION_KEY` 不可随意轮换**：D1 `user_ai_settings` 中的个人 Gemini Key 使用 `SETTINGS_ENCRYPTION_KEY || SESSION_SECRET` 派生的 AES-256-GCM 密钥加密；更换该 Secret 会导致既有个人 Key 无法解密（需用户重新保存）。`.github/workflows/deploy.yml` 已设计为仅当 GitHub Secret 非空时才同步，留空则保留线上既有 Secret。
3. **Gemini 模型版本与思考片段**：Google AI Studio 对新 Key 限制 `gemini-2.5-*`，当前默认使用 `gemini-3.8-flash`（失败时自动回退 `gemini-3.5-flash-lite`、`gemini-3.6-flash`）；Gemini 3.x 返回的 `candidates[0].content.parts` 可能包含 `{ thought: true }` 思考文本，解析 JSON 前必须过滤掉 `p.thought`。
4. **本地 Wrangler 兼容日期**：`compatibility_date = "2026-12-18"` 需要较新 workerd；本地若 `wrangler dev` 报错，可升级 Wrangler 或临时加 `--compatibility-date 2025-12-01` 仅用于本地测试。
5. **编码模型额度限制与长会话控制**：此前推进 Phase 2.1 时因 **Claude / GPT 编码模型触及 5 天周期用量上限**（叠加百万级 token 旧会话负担）而中止，未修改任何代码。待额度重置后，请**新开干净会话**并直接按 [docs/PHASE_2_1_PLAN.md](docs/PHASE_2_1_PLAN.md) 单轮落地，避免重复探索消耗配额。
6. **待补齐的验证与自动化测试**：
   - 尚未引入自动化测试套件（vitest + `@cloudflare/vitest-pool-workers`），目前依赖 `node --check`、本地 dev server 手动测试与 `wrangler deploy --dry-run`。
   - 新上线的设置页卡片（Key 轮换 / 保险库加密）及真实 Gemini API 调用尚未在生产浏览器和 iPhone Safari 上完成人工端到端实测。
   - GitHub Actions 工作流（`.github/workflows/deploy.yml`）已就绪，待用户在 GitHub 仓库补齐 Secrets 并推送 `main` 后首次验证。
7. **Git 推送排障（通用）**：在无 SSH agent 的后台或自动化终端执行 `git push` 若遇 `Permission denied (publickey)`，优先检查本地 `.git/config` 中的 `core.sshCommand`，或显式传入 `GIT_SSH_COMMAND="ssh -i <key_path> -o IdentitiesOnly=yes"`。

## 去敏感化规则（提交前必查）

- 公开仓库内**零**个人邮箱、个人域名、真实 API Key、真实 Cloudflare 资源 ID、真实 Access AUD 或本机绝对路径。占位统一用 `example.com`、`your-…-here`、全 0 UUID（`00000000-0000-0000-0000-000000000000`）。
- `wrangler.toml` 与 `wrangler.toml.example` 保持一致且均能通过 `wrangler deploy --dry-run`；本地部署使用 `wrangler.local.toml`，CI 部署使用 Secrets 临时生成的 `wrangler.ci.toml`（均已在 `.gitignore` 排除）。
- 日志不得输出请求体、API Key、Token 或金额明细。
- 除非用户明确指示，代理不擅自执行 `git commit` / `git push`。

## 工程约定与校验命令

- 无构建步骤：Worker 为原生 ESM，前端为原生 JS；新增依赖需充分理由。
- 校验命令：
  - 逐文件语法检查：`for f in src/*.js src/routes/*.js public/app.js public/sw.js; do node --check "$f"; done`
  - 本地 D1 迁移：`wrangler d1 migrations apply jotledger_d1 --local`
  - 脱敏配置预检：`wrangler deploy --dry-run --config wrangler.toml`
  - 本地生产部署：`wrangler d1 migrations apply jotledger_d1 --remote --config wrangler.local.toml && wrangler deploy --config wrangler.local.toml`

## 开发日志

### 2026-12-18 — Phase 1 MVP 完成、定名 JotLedger 与首次公开建仓
- 定名 **JotLedger**（Worker `jotledger`、D1 `jotledger_d1`、R2 `jotledger-receipts`），完成全套 D1 表结构、三模式认证、多模态录入、账单/账户/周期记账、iOS PWA 与双语文档，通过语法检查、本地三模式冒烟与脱敏检查，完成初始提交（`ed6805f`）并推送至公开仓库。
- 完成生产部署至自定义域名 + Cloudflare Access（Self-hosted + 专用 Service Token + Worker JWT 校验）；将默认 Gemini 模型升级为 `gemini-3.8-flash`（含自动降级与 `thought` 片段过滤）。

### 2026-12-19 — 用户级 AI 设置、双通道备份与脱敏 CI 工作流
- 新增增量迁移 `0002_user_ai_settings.sql`、`src/crypto.js`、`src/routes/settings.js`，实现前端 API Key 轮换（AES-256-GCM 静态加密）、主/备模型与额度/刷新周期配置、超限策略（停止提示 / 切换备用模型）、持久化周期用量，以及 `jotledger-db-v1`（不含密钥）与 `jotledger-vault-v1`（含密钥、可选 PBKDF2+AES-GCM 加密）双通道导入导出，已部署至线上生产环境。
- 新增脱敏 GitHub Actions 部署工作流 `.github/workflows/deploy.yml` 并在 `.gitignore` 排除 `wrangler.local.toml` / `wrangler.ci.toml`。
- 规划 Phase 2.1（账户深度管理 + 信用卡自动还款/储蓄计息 + 多币种符号映射与换汇识别）；首轮因 Claude / GPT 编码模型达到 5 天周期用量上限（叠加长会话负担）暂停，未修改运行时代码。
- 完成 Phase 1.5 代码深度架构审计（定位 CI `yes | wrangler` `SIGPIPE`、备份导入 `idx_tx_user_idem` / `NOT NULL` 兼容、API Token 吊销权限边界、信用卡净余额符号核验等关键点），并输出一次性执行蓝图 [docs/PHASE_2_1_PLAN.md](docs/PHASE_2_1_PLAN.md) 与检查点交接。
