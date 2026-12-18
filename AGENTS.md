# AGENTS.md

> 详细文档见 [README.md](README.md)（中文）/ [README_EN.md](README_EN.md)；路线图见 [TODO.md](TODO.md)。本文件只记录**跨会话必须遵守的不变量**与开发日志，不重复 README。

## 核心架构不变量

1. **金额一律整数最小单位（分）**。数据库、API 内部、计算均用 `*_cents` 整数；字符串金额只在边界用 `toCents()` / `fromCents()` 转换（字符串解析，半入，禁止 `parseFloat * 100`）。`exchange_rate` 是唯一允许的 `REAL`。折算：`base_amount_cents = round(amount_cents * exchange_rate)`。
2. **所有表带 `user_id`**，所有查询必须 `WHERE user_id = ?`（含 `UPDATE`/`DELETE` 与 JOIN 条件）。新增表 / 路由时先写隔离，再写功能。
3. **幂等防重**：`transactions` 上有 `UNIQUE(user_id, idempotency_key)`（部分索引，仅非空）。`/api/ingest` 先查幂等键再调用 AI（重复请求不耗额度）；周期记账键为 `recurring:<rule_id>:<run_date>`。
4. **`occurred_at` 是用户本地墙上时间** `YYYY-MM-DDTHH:MM:SS`（无时区后缀），月份筛选用字符串范围 `>= 'YYYY-MM-01' AND < 次月`。带时区输入经 `normalizeOccurredAt()` 转换。`created_at`/`updated_at` 为 UTC ISO。
5. **余额联动**：创建 / 修改 / 删除交易都在同一个 `DB.batch` 内调整 `accounts.balance_cents`（`pending` 不影响余额；币种与账户币种或本位币不匹配时跳过）。核心入口是 `routes/transactions.js` 的 `createTransaction / updateTransaction / deleteTransaction`，ingest 与 recurring 必须复用，不得绕过。
6. **AI 永不阻塞记账**：无 `GEMINI_API_KEY`、超额（`ai_usage_daily`，UTC 日，原子 upsert）或调用失败 → 规则解析兜底并返回 `ai_notice`。调用方显式字段优先于 AI 结果。低置信度（<0.6）的解析结果标记 `pending`。
7. **认证**：`single` / `access` / `entra`，任何模式都接受每用户 `Authorization: Bearer`（库里只存 SHA-256）。带无效 Bearer 一律 401，不回退到其他身份。有 Cookie/Access 的写请求校验 `Origin`。Token 不能创建 Token。
8. **前端只用 DOM API 渲染用户数据，禁用 `innerHTML`**；CSP 见 `public/_headers`；Service Worker 不缓存 `/api/*`。
9. **小票存储**：二进制仅进 R2（键 `<user_id>/<YYYY>/<MM>/<receipt_id>.<ext>`）；`webdav` / `nas_sftp` / `ios_photo_id` / `external_url` 只存指针。R2 访问必须经 `GET /api/receipts/:id` 鉴权。音频不落盘。

## 去敏感化规则（提交前必查）

- 仓库内**零**个人邮箱、个人域名、真实 API Key、真实 Cloudflare 资源 ID。示例统一用 `example.com`、`your-…-here`、全 0 UUID（`00000000-0000-0000-0000-000000000000`）。
- `wrangler.toml` 与 `wrangler.toml.example` 内容保持一致，占位 ID 必须仍能通过 `wrangler deploy --dry-run`。真实 ID 只在本地部署时填写，**不要提交**。
- 密钥走 `wrangler secret put` 或 `.dev.vars`（已 `.gitignore`）；`.dev.vars.example` 只放占位。
- 日志不得输出请求体、Token、金额明细。
- 本项目**不**由代理执行 `git commit` / `git push` / `gh repo create`，由用户手动完成。

## 约定

- 无构建步骤：Worker 为原生 ESM，前端为原生 JS。新增依赖需充分理由。
- Wrangler 配置为 TOML，使用 `wrangler`（非 `cf` CLI）。改绑定后运行 `wrangler types`（如引入类型）。
- 新增迁移用 `migrations/000N_*.sql`，不要改已发布的 `0001_init.sql`。
- 校验命令：`node --check <file>`（逐个文件）、`wrangler d1 migrations apply jotledger_d1 --local`、`wrangler deploy --dry-run --config wrangler.toml`。

## 开发日志

### 2026-12-18 — Phase 1 MVP 完成 & 定名 JotLedger
- 重命名：英文名定为 **JotLedger**，Worker 名 `jotledger`，D1 `jotledger_d1`，R2 `jotledger-receipts`。
- 完成：D1 全套表结构、auth（single/access/entra + API Token）、R2/外部引用存储、Gemini 多模态解析 + 规则兜底 + 每日额度、`/api/ingest`（JSON+multipart）、账单/汇总/CSV、账户/分类/预算、周期记账与 Cron、iOS PWA、双语文档。
- 验证与发布准备：全仓库 11 个 JS 文件 `node --check` 通过、`wrangler deploy --dry-run` 通过、敏感信息与凭证扫描 0 命中；已完成本地首次提交（GitHub 匿名邮箱），待推送至公开仓库 `JotLedger` 并部署 Cloudflare 生产资源。
- 本地端到端验证：single / entra（登录重定向、PKCE、Cookie）/ access 三种模式；幂等；余额联动；R2 上传与鉴权读取；周期补账；用户隔离。
- 已知事项：
  - `compatibility_date = "2026-12-18"` 需要 workerd 支持该日期；本地旧版 Wrangler 可用 `wrangler dev --compatibility-date <较早日期>` 临时运行（只用于本地测试），或升级 Wrangler。
  - Entra 的 id_token 通过 TLS 直接从 token 端点获取，仅校验声明（iss/aud/nonce/exp/tid），未做签名校验（OIDC Core 3.1.3.7 允许）。
  - 外币无实时汇率，缺汇率按 1.0 并提示。
  - Phase 1 未写自动化测试；以上验证为手动 curl。
