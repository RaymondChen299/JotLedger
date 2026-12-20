# TODO / 路线图

> 项目约束、当前线上状态与接手避坑事项见 [AGENTS.md](AGENTS.md)。

## Phase 1 — MVP ✅ 已完成（已推公开仓库 `ed6805f`）

- [x] Cloudflare Workers + D1 + R2 项目骨架、`wrangler.toml`（脱敏占位 ID，可通过 `--dry-run`）
- [x] D1 表结构（`0001_init.sql`）：整数分金额、全表 `user_id`、幂等唯一索引、关键索引
- [x] 认证：`single` / `access`（支持 JWT 签名校验）/ `entra`（OIDC + PKCE + HMAC 会话）
- [x] iOS 快捷指令每用户 API Token（SHA-256 存储、可吊销）
- [x] 统一录入 `POST /api/ingest`（JSON + multipart、幂等、账户/分类自动匹配）
- [x] Gemini 多模态解析（文本 / 语音 / 图片 / PDF，结构化 JSON）+ 规则兜底
- [x] 小票存储：R2 + `webdav` / `nas_sftp` / `ios_photo_id` / `external_url` 引用
- [x] 账单 CRUD、月度汇总（税费 / 小费 / 分类 / 账户 / 日趋势 / 预算进度）、CSV 导出
- [x] 账户 / 分类 / 预算 CRUD；首次访问自动播种中文 + 加拿大分类与默认 CAD 账户
- [x] 周期记账（月 / 周 / 间隔 / 年）+ Cron 每日处理 + 手动触发 + 漏跑补记
- [x] iOS PWA：总览 / 记一笔（文本·拍图·语音·手动）/ 账单 / 账户 / 设置
- [x] 中英双语文档（`README.md`、`README_EN.md`）、`AGENTS.md`、`TODO.md`
- [x] 定名 **JotLedger**（`jotledger` / `jotledger_d1` / `jotledger-receipts`）并完成全仓库脱敏检查与公开建仓

## Phase 1.5 — 生产上线、AI 治理与双通道备份 ✅ 已部署（本地待提交推送）

- [x] 创建 Cloudflare 生产资源（`jotledger_d1`、`jotledger-receipts`）、绑定自定义域名并关闭 `workers.dev` / `preview_urls`
- [x] 配置 Cloudflare Access（Self-hosted 应用 + 最小权限专用 Service Token + Worker 端 JWT 校验）并实测未登录 302 拦截通过
- [x] 升级默认 Gemini 模型至 `gemini-3.8-flash`（含 `gemini-3.5-flash-lite` / `gemini-3.6-flash` 自动降级与 `thought` 过滤）并配置生产 `GEMINI_API_KEY`
- [x] 增量迁移 `0002_user_ai_settings.sql`：前端 API Key 轮换（D1 内 AES-256-GCM 静态加密 + `SETTINGS_ENCRYPTION_KEY`）、主/备模型调整、自定义额度上限与刷新周期（日/周/月+小时+时区）、超限策略（停止提示 / 切换备用模型）、持久化周期用量历史（`ai_usage_periods`）
- [x] 双通道导入导出：`jotledger-db-v1`（账本数据库备份，不含密钥）+ `jotledger-vault-v1`（个人数据与密钥保险库，可选 PBKDF2+AES-256-GCM 加密）
- [x] 新增基于 Repository Secrets 的脱敏 GitHub Actions 工作流（`.github/workflows/deploy.yml`）
- [ ] **待完成（验证与推送）**：在 GitHub 仓库补齐 Actions Secrets，待本轮或 Phase 2.1 完成后统一 `git commit` + `push` 到 `main` 验证 CI 自动部署
- [ ] **待完成（端到端人工实测）**：在浏览器 / iPhone Safari 实测新设置页（Key 轮换、测试连通性、双通道导出）、真实 Gemini 拍小票/语音识别及 Apple Pay 快捷指令
- [x] 修复 `.github/workflows/deploy.yml` 中 `yes | npx wrangler d1 migrations apply` 在 `pipefail` 下的 `SIGPIPE (141)` 失败隐患，并规范化 `CUSTOM_DOMAIN` 与 `[vars]` 插入位置
- [ ] **待修复（Phase 1.5 其余审计项，随 Phase 2.1 一并合入）**：
  - 收紧 `src/auth.js` API Token 权限：`GET /api/tokens` 与 `DELETE /api/tokens/:id` 同步拒绝 `ctx.via === 'token'`（返回 403）
  - 完善 `src/routes/settings.js` `importLedger`：`transactions` 优雅处理 `(user_id, idempotency_key)` 冲突、为新增 `NOT NULL DEFAULT` 列提供旧备份缺省值、对跨用户跳过的 R2 小票指针返回 `skipped` 统计
  - 修正 `src/routes/ingest.js` 非法 `exchange_rate` 静默回退为 `1.0` 的问题（改为返回 400）

## Phase 2.1 — 当前开发目标（账户深度管理 + 多币种与换汇，蓝图已就绪待执行）

> 接手提示：此前因编码模型（Claude / GPT）触及 5 天周期用量上限而暂停，**运行时代码零改动**。额度重置后请**新开干净会话**，直接按完整执行蓝图 [docs/PHASE_2_1_PLAN.md](docs/PHASE_2_1_PLAN.md) 一次性落地；切勿修改 `0001` / `0002` 迁移文件，所有改动必须通过 `migrations/0003_accounts_fx_interest.sql` 增量完成并保持全表 `user_id` 隔离与脱敏规则。

- [ ] **增量迁移 `migrations/0003_accounts_fx_interest.sql`**：
  - `accounts` 新增：`card_brand`、`is_multicurrency`、`low_balance_alert_cents`；信用卡字段 `payment_due_day`、`autopay_enabled`、`autopay_mode`（`full`|`fixed`）、`autopay_fixed_cents`、`autopay_source_account_id`、`last_autopay_month`；储蓄计息字段 `interest_enabled`、`annual_interest_rate`、`interest_compounding`（`daily`|`monthly`|`yearly`）、`interest_payout_day`、`last_interest_month`
  - `transactions` 新增：`to_account_id`、`to_amount_cents`、`to_currency`、`fx_source`（`receipt`|`auto`|`manual`）
  - 新表：`account_balances`（多币种账户分币种子余额）、`user_currency_settings`（默认币种与符号映射）、`fx_rates`（每日汇率缓存）
- [ ] **银行卡识别与余额监控**：AI 与规则解析同步抽取 `card_brand` + `card_last4`，按 `后四位+品牌 > 后四位 > 账户名 > 品牌` 精准匹配账户；前端提供余额/低余额预警与信用卡使用率监控
- [ ] **区分信用卡与储蓄卡/钱包**：
  - 信用卡：额度、已用/可用额度、使用率、账单日与还款日、绑定还款来源储蓄账户；支持一键「立即还款」（`kind = 'transfer'` 双边余额原子更新）及每日 Cron 到期幂等自动还款（`autopay:<card_id>:<YYYY-MM>`）
  - 储蓄卡与各类钱包账户：自定义是否计息、年化利率（%）、计息方式与付息日，前端自动计算预计月息/年息，每日 Cron 到期自动幂等入账利息（`interest:<account_id>:<YYYY-MM>`），并支持手动一键结息
- [ ] **自定义币种符号映射**：`GET/PUT /api/settings/currency` 允许自定义 `$`（默认 CAD / USD / AUD）、`¥`（CNY / JPY）、`A$`、`US$`、`C$`、`HK$`、`£`、`€` 对应关系，同步生效于 Gemini 提示词与规则解析
- [ ] **多币种账户、自动换汇与发票换汇识别**：
  - 新增 `src/fx.js`：每日自动拉取并缓存公开汇率（带手动刷新与手动覆盖）
  - 多币种账户支持分币种子余额管理与跨币种换汇转账
  - 升级小票/发票解析：识别票面原币金额与结算币金额/汇率（优先级：手动汇率 > 票面换汇 > 自动汇率 > 1.0 兜底）
- [ ] **备份同步与前端 UI**：数据库与保险库导出/导入同步包含 `account_balances` 与 `user_currency_settings`；账户 Tab 分组展示信用卡与储蓄/钱包 + 转账/换汇抽屉；设置 Tab 新增多币种与符号映射卡片

## Phase 2.2 — 体验与工程增强

- [ ] **保险库前端化加密**：将 `jotledger-vault-v1` 的 PBKDF2 310k + AES-GCM 加解密迁至浏览器端 Web Crypto 执行，彻底消除 Cloudflare Workers 免费版 10ms CPU 上限风险
- [ ] **NAS WebDAV 直传**：通过 Cloudflare Tunnel / 反向代理把小票直传到用户自己的 WebDAV；sFTP 经中转
- [ ] 对账：账户余额校准、与银行 CSV 导入匹配（自动去重）
- [ ] 银行账单 CSV / OFX / PDF 批量导入（Gemini 解析）
- [ ] 预算超支推送（Web Push / 快捷指令通知）
- [ ] 自动化测试（vitest + `@cloudflare/vitest-pool-workers`）与 CI 测试步骤
- [ ] 标签管理页、分类拖拽排序、子分类 UI
- [ ] 离线队列：PWA 离线时暂存录入，恢复网络后带幂等键重放
- [ ] 账号数据一键删除；备份包含 R2 小票文件；定时自动备份到 R2

## Phase 3 — 协作与智能

- [ ] **多成员共享账本**：账本（ledger）与成员角色（owner / editor / viewer），保持 `user_id` 隔离的同时引入 `ledger_id`
- [ ] **AI 月度复盘报告**：Gemini 生成消费洞察、异常交易、订阅盘点与省钱建议，月初自动推送
- [ ] 智能分类学习：根据用户历史修正优化商户 → 分类映射
- [ ] 订阅识别：从历史交易发现疑似周期性扣款并一键转为周期规则
- [ ] 报税辅助：按年度汇总 GST/HST 可抵扣项、导出报表（自雇 / 小生意场景）
- [ ] 多语言界面（简体 / 繁体 / English）
- [ ] 原生 iOS 小组件（Scriptable / WidgetKit）与 Siri 快捷口令
- [ ] Entra 之外的 OIDC 提供商（Google / Apple）
