# 记个账 JotLedger

> 面向中文用户、**iOS 优先**的个人 / 多用户记账应用。基于 **Cloudflare Workers + D1 + R2**，针对**加拿大**场景深度本地化：默认加元（CAD）、多币种、GST/PST/HST 与小费拆分、Apple Pay 自动记账、iOS 快捷指令、周期账单，并通过 **Gemini API** 支持文本 / 语音 / 小票图片 / PDF 智能录入。可选 **Microsoft Entra ID SSO** 多用户模式。

[English](README_EN.md) · [Phase 2.1 设计说明](docs/PHASE_2_1_PLAN.md)

## 核心特性

| 能力 | 说明 |
| --- | --- |
| 整数分金额 | 所有金额以**整数最小单位（分）**存储，杜绝浮点误差 |
| 加拿大税费 | 税前小计 / GST·PST·HST 税额 / 税种标签 / 小费 / 折扣 逐项记录，月度汇总税费与小费 |
| 多币种 | 每笔记录币种 + 汇率 + 折算本位币金额；默认 CAD |
| 多币种账户与转账 | 子币种余额、跨账户转账与换汇；转入和转出余额原子联动，转账不计入收入 / 支出汇总 |
| 参考汇率 | Frankfurter v2 官方参考汇率按币种对缓存 24 小时；支持用户手动覆盖和收据票面结算金额 |
| 账户管理 | 银行卡品牌 / 后四位匹配、低余额提醒、信用额度使用率、信用卡还款日与自动还款 |
| 卡片返现与奖励账户 | 现金返现率或积分率、结算频率与去向；积分 / 里程独立于现金账户，消费估算和账单实际值分开 |
| 小费与卡号别名 | 按分类提示补小费；实体卡、虚拟卡、Apple Pay / Google Pay 后四位辅助识别，不保存完整卡号 |
| 分类树 | 分类组 → 分类 → 子分类；跨分类主题继续使用标签 |
| 储蓄计息 | 支持每日 / 每月 / 每年计息、手动结息和每日 Cron 幂等入账 |
| 智能录入 | 文本、语音（`MediaRecorder`）、小票图片 / PDF → Gemini 结构化 JSON 输出，自动匹配账户与分类 |
| 规则兜底 | 未配置 `GEMINI_API_KEY` 或当日额度用尽时，使用确定性规则解析（金额 / 币种 / 商户 / 日期 / 税 / 小费），快捷指令永不中断 |
| Apple Pay 自动记账 | iOS 快捷指令「钱包交易」自动化 → `POST /api/ingest` |
| 幂等防重 | `idempotency_key` 保证重复触发不会重复入账 |
| 周期记账 | 房租 / 话费 / 订阅，Cron 每日自动入账（幂等键 `recurring:<rule_id>:<run_date>`） |
| 多用户鉴权 | Cloudflare Access 或 Entra SSO；快捷指令每用户独立 API Token |
| iOS PWA | 可添加到主屏幕，独立窗口、底部导航、安全区适配、深浅色自适应 |
| CSV 导出 | UTF-8 BOM，Excel 直接打开不乱码；已防范公式注入 |

## 架构

```mermaid
flowchart LR
  subgraph iPhone
    PWA["PWA (public/)"]
    SC["快捷指令 / Apple Pay"]
  end
  PWA -->|Cookie / Bearer| W
  SC -->|Bearer Token| W
  subgraph Cloudflare
    W["Worker (src/worker.js)"]
    D1[("D1: jotledger_d1")]
    R2[("R2: 小票文件")]
    CRON["Cron 0 6 * * *"]
  end
  W --> D1
  W --> R2
  CRON -->|"scheduled()"| W
  W -->|generateContent| G["Gemini API"]
  W -. OIDC + PKCE .-> E["Microsoft Entra ID"]
```

### 单人 vs 多用户（Cloudflare Access / Entra SSO）

所有业务表都带 `user_id`，两种模式共用同一套数据结构，隔离靠查询条件强制保证。

| `AUTH_MODE` | 适用 | 身份来源 |
| --- | --- | --- |
| `single` | 本地开发或独立单人部署 | 固定 `SINGLE_USER_ID`（默认 `owner`），首次访问自动建用户并写入默认分类 / 账户。无登录页 |
| `access` | 生产默认，多用户 | Cloudflare Access 为网页完成 SSO；Worker 必须验证 `Cf-Access-Jwt-Assertion` 的签名、Issuer 与 `ACCESS_AUD`，并以登录邮箱隔离用户。关闭 `workers.dev` 直连 |
| `entra` | 家人 / 团队多用户 | Microsoft Entra ID OIDC 授权码 + PKCE（`/api/auth/login` → `/api/auth/callback`），验证 ID Token 签名与声明后使用 HMAC 签名 HttpOnly 会话 Cookie。网页打开时自动续接 SSO，登录回调保留当前页面 |

三种模式下，**iOS 快捷指令**均使用每用户独立的 `Authorization: Bearer <api_token>`（由该用户网页会话创建，数据库仅存 SHA-256 哈希，明文只显示一次，可随时吊销）。Token 直接映射到所属用户，不依赖浏览器 Cookie，也不替代 Cloudflare Access / Entra 的网页登录。

网页在会话失效时只把当前站内路径保留在 `sessionStorage`，再通过同源顶层页面让 Access / Entra 正常续接；不会把凭据加进 URL，也不会自动重放任何写入请求。网络异常显示重试状态。快捷指令只用 Bearer API Token，401 提示在网页新建 Token 后运行 `config` 更新；Access Service Token 若使用，只通过 Shortcut 请求头发送。

Entra 应用注册：在 Entra 管理中心新建应用 → 平台选 **Web**，重定向 URI 填 `ENTRA_REDIRECT_URI`（如 `https://<你的域名>/api/auth/callback`）→ 创建客户端密码 → 将租户 ID / 客户端 ID / 密钥填入配置。

## 小票图片存储方案对比

| 方案 | `storage_type` | 优点 | 缺点 | 适合 |
| --- | --- | --- | --- | --- |
| **Cloudflare R2**（默认） | `r2` | 零运维；同账号内、鉴权访问；对象键 `<user_id>/<YYYY>/<MM>/<receipt_id>.<ext>`；R2 有免费额度、无出口流量费 | 数据在云端；单文件上限 10 MB | 大多数用户 |
| **NAS：WebDAV / sFTP** | `webdav` / `nas_sftp` | 照片留在自己家里，隐私最佳 | Worker 无法直连内网；Phase 1 只保存**引用指针**，不直传（直传见 TODO Phase 2） | 有 NAS、重视隐私 |
| **iOS 本地照片指针** | `ios_photo_id` | 不占云空间，原图仍在相册；快捷指令可传 `PHAsset` 标识 | 换手机 / 删照片后失效，Web 端无法预览 | 只想留“指路牌” |
| **外部链接** | `external_url` | 可指向 iCloud / Google Photos / 对象存储分享链接 | 链接可能过期，需自行保证访问控制 | 已有云相册 |

设置 `RECEIPT_STORAGE_MODE=external` 后不会上传二进制：图片仍可交给 Gemini 识别，但不保存文件，仅保存识别结果与你传入的 `receipt_ref_type` / `receipt_ref_value`。

## 目录结构

```
src/worker.js            路由 / 认证守卫 / 静态资源 / scheduled() 定时任务
src/auth.js              single·access·entra 认证、API Token
src/ai.js                Gemini 多模态解析、每日额度、规则兜底
src/fx.js                符号映射、汇率缓存和换汇
src/storage.js           R2 与外部引用、GET /api/receipts/:id
src/utils.js             响应助手、金额（toCents/fromCents）、哈希、默认分类播种
src/routes/ingest.js     POST /api/ingest（JSON + multipart）
src/routes/transactions.js  账单 CRUD / 汇总 / CSV
src/routes/accounts.js   账户 / 分类 / 预算
src/routes/recurring.js  周期规则 + processDueRecurringRules()
migrations/0001_init.sql 至 0005_reimbursements.sql  增量 D1 结构
public/                  iOS PWA（index.html / app.js / styles.css / sw.js / manifest）
```

## 本地开发

前置：Node.js 20+、[Wrangler](https://developers.cloudflare.com/workers/wrangler/)（本项目使用 `wrangler.toml`，请用 `wrangler` 命令）。`compatibility_date` 为 `2026-12-18`，若本地 Wrangler/workerd 过旧会报“不支持该日期”，请先 `npm i -g wrangler@latest`。

```bash
cp .dev.vars.example .dev.vars          # 按需填写 GEMINI_API_KEY 等；.dev.vars 已被 .gitignore
wrangler d1 migrations apply jotledger_d1 --local
wrangler dev                            # http://localhost:8787
```

不填 `GEMINI_API_KEY` 也能完整使用（走规则解析）。测试周期任务：`curl "http://localhost:8787/cdn-cgi/local/scheduled"`。

## 部署

```bash
# 1. 创建资源，并把返回的真实 ID 写进 wrangler.toml（仓库里是全 0 占位符，勿提交真实 ID）
wrangler d1 create jotledger_d1
wrangler r2 bucket create jotledger-receipts

# 2. 迁移远程库
wrangler d1 migrations apply jotledger_d1 --remote

# 3. 密钥（不要写进 wrangler.toml）
wrangler secret put GEMINI_API_KEY
wrangler secret put SESSION_SECRET            # entra 模式：openssl rand -hex 32
wrangler secret put ENTRA_CLIENT_SECRET       # entra 模式

# 4. 发布
wrangler deploy
```

生产默认为 `access`，必须配置 `ACCESS_TEAM_DOMAIN` 与 `ACCESS_AUD`，并让 Cloudflare Access 保护自定义域名。`entra` 模式需将 `AUTH_MODE` 设为 `entra`，配置 `ENTRA_TENANT_ID`、`ENTRA_CLIENT_ID`、`ENTRA_REDIRECT_URI`，并设置 `ENTRA_CLIENT_SECRET` 与 `SESSION_SECRET`。本地开发复制 `.dev.vars.example` 后默认为 `single`。

从已有 `single` 部署切换到 `access` / `entra` 会创建新的用户身份 ID，原 `owner` 账本不会自动改绑。先以旧身份导出数据库备份，再用新身份登录并导入；API Token 需在新身份下重新创建。当前项目生产环境沿用既有 Cloudflare Access 用户映射。

GitHub Actions 部署优先读取项目仓库的 **Actions Variables**，缺少时再读取同名 Secrets；Cloudflare API Token、Entra Client Secret 与 Session Secret 只从 Secrets 读取。生产 workflow 拒绝 `AUTH_MODE=single`。

### 配置项

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AUTH_MODE` | `access` | `access` / `entra`；仅本地或明确的单人部署使用 `single` |
| `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` | — | Access Worker JWT 校验必需配置；两者必须同时设置 |
| `ENTRA_TENANT_ID` / `ENTRA_CLIENT_ID` / `ENTRA_REDIRECT_URI` | — | Entra SSO 配置；回调 URL 必须与 Entra 应用注册完全一致 |
| `DEFAULT_CURRENCY` / `DEFAULT_TIMEZONE` | `CAD` / `America/Edmonton` | 新用户默认值 |
| `DEFAULT_TAX_LABEL` | `GST 5%` | 有税额但未给税种时使用 |
| `GEMINI_MODEL` | `gemini-3.8-flash` | 模型名 |
| `AI_DAILY_MAX_REQUESTS` | `50` | 用户尚未自定义时的默认主模型额度（每个刷新周期）；超限按用户设置停止或切换备用模型，否则降级为规则解析并返回 `ai_notice` |
| `SETTINGS_ENCRYPTION_KEY`（secret） | — | 加密用户个人 Gemini Key 的密钥（SHA-256 → AES-256-GCM）；缺省回退 `SESSION_SECRET`，都没有则以 `plain:` 存储。更换后已保存的个人 Key 需重新录入 |
| `STEPUP_PASSCODE_ENABLED` | `false` | 管理员开关：启用独立二步验证密码，替代高危操作时的固定口令（`DELETE_MY_DATA`） |
| `STEPUP_ENTRA_MFA_ENABLED` | `false` | 管理员开关：启用 Microsoft Entra 强制 SSO 二步验证（`prompt=login&max_age=0`，仅 `AUTH_MODE=entra` 生效） |
| `STEPUP_ENTRA_REQUIRE_MFA_CLAIM` | `false` | 可选：要求 Entra ID Token 的 `amr` 声明包含强 MFA 因子（如 `mfa`/`fido`/`otp`）。注意：Entra v2.0 ID Token 默认不含 `amr`，开启前需在应用注册「令牌配置」添加可选声明 `amr`，否则会被拒（403） |
| `STEPUP_TTL_SECONDS` | `300` | 二步验证 `jgz_stepup` Cookie 有效期（秒，范围 60–1800） |
| `RECEIPT_STORAGE_MODE` | `r2` | `r2` / `external` |
| `SINGLE_USER_ID` / `SINGLE_USER_EMAIL` | `owner` / 空 | 仅 `single` 模式使用 |

## AI 设置与备份（设置页）

- **密钥轮换**：每个用户可保存自己的 Gemini API Key（AES-256-GCM 加密入库，只显示脱敏提示如 `AIza...x9Qf`），可轮换 / 清除 / 一键测试连通性（不消耗额度）；未设置则使用服务端 `GEMINI_API_KEY`。
- **模型与额度**：主模型 / 备用模型（预设 + 自定义）、主额度与备用额度、超限后行为（`停止并提示超量` 或 `切换备用模型`）、刷新周期（每日 / 每周 / 每月 + 小时 + 周几或日期 + IANA 时区）。用量持久化在 D1 `ai_usage_periods`，重新部署不清零，并保留最近周期记录。
- **数据库备份（不含密钥）**：`GET /api/export/database` → `jotledger-db-v1`；`POST /api/import/database` 按 `user_id` 隔离地 upsert（不删除已有数据）。小票图片在 R2，不含在备份内。
- **Excel 账单导入**：设置页可导入 `.xlsx`，支持「收支账单」（日期、时间、类型、金额、一级 / 二级分类、标签、账户、备注）和「内部转账」（转出 / 转入账户）工作表。文件在浏览器本地解析，确认后仅发送标准化账单；导入预览可补账户 / 分类映射、缺失币种和跨币种转入金额，并查询参考汇率。同一份文件重试时会用稳定幂等键跳过已导入行；账本名、分摊明细和单笔预算排除标记会在预览中提示无法原样保留。
- **缺失账户**：Excel 导入映射下拉框提供「创建账户」，可展开设置类型、币种、机构、卡品牌 / 后四位、信用额度与还款日。期初余额默认 0，填写时应表示导入日期范围前的余额。
- **个人保险库**：无论是否勾选完整账本，都会带出账户配置、卡号别名、奖励账户、信用卡奖励设置和分类结构；完整账本选项额外包含交易、余额与奖励事件。只导入资料定义时不会用导出的余额覆盖当前余额。
- **个人保险库**：`POST /api/export/personal-vault`（`{passphrase?, include_ledger?}`）含个人资料、AI 设置与解密后的 Key、Token 元数据；设置密码时为 PBKDF2-SHA256（310k）+ AES-256-GCM 加密，留空则明文。`POST /api/import/personal-vault` 恢复（Key 重新加密入库，密码错误返回 400）。
- 数据库备份同步包含多币种余额与符号 / 手动汇率设置；跨用户 R2 小票指针和冲突的幂等交易会在导入响应中计为跳过项。
- 上述设置、备份接口拒绝 Bearer API Token（403），只允许浏览器会话 / Access；只读 `/api/fx/rates` 可供 Token 查询。

## 账户、多币种与汇率

- **账户**：编辑账户可设置卡品牌、后四位、信用额度、还款日、低余额提醒、多币种余额、自动还款来源和储蓄年化利率。账户页支持余额校准、转账 / 换汇、立即还款与立即结息。
- **奖励**：信用卡可配置无奖励 / 现金返现 / 积分、赚取率、结算频率和去向。消费估算不自动结算；账单上的积分加减单独保存，无法唯一匹配计划时待人工关联。返现抵本卡记为 `reward_credit`，只降低卡债、不计收入；转入存款账户才记收入。
- **卡号识别**：主卡号及实体 / 虚拟 / Apple Pay / Google Pay 后四位可指向同一账户；唯一命中才自动选择，歧义会要求网页确认。
- **分类与小费**：三层「分类组 → 分类 → 子分类」，交易继续引用稳定分类 ID；标签负责旅行、报销等跨分类主题。餐饮或标记过的小费类别在识别后会询问缺失的小费，并确认当前票面总额是否已经含小费；POS 小票未含小费时可把它加到入账总额，已含时只作拆分，避免重复计算。Shortcut 会提示打开网页核对。
- **转账**：`POST /api/transactions` 使用 `kind: "transfer"`、`account_id`、`to_account_id`、`amount`、`currency`；可附 `to_amount` 与 `to_currency` 记录跨币种实际到账金额。转入与转出在同一数据库批次更新；转账会从月度收入 / 支出中排除。
- **自动还款 / 计息**：每日 Cron 使用稳定幂等键 `autopay:<card_id>:<YYYY-MM>` 和 `interest:<account_id>:<YYYY-MM>`。所有账户仍遵循统一符号：正数表示净资产，信用卡欠款为负数。
- **默认币种**：已有交易后不能修改默认币种，因为历史 `base_amount_cents` 以原本位币计算。新用户首次记账前可在设置页更改。
- **汇率**：`GET /api/settings/currency`、`PUT /api/settings/currency` 管理符号映射、手动汇率与自动汇率开关；`GET /api/fx/rates?base=CAD&symbols=USD,EUR` 查询参考汇率，`POST /api/fx/refresh` 手动刷新。参考价可能与发卡行实际结算价不同；录入优先级为显式汇率、票面结算金额 / 汇率、缓存参考汇率，最后才按 1.0 暂存并提示。

## iOS 快捷指令

GitHub 下载的 `.shortcut` 文件在 iPhone“文件”中可能不会自动识别安装。推荐先在 Mac“快捷指令”App 双击或拖入文件，再开启 Mac 与 iPhone 的快捷指令 iCloud 同步；也可在 Mac 导入后复制 iCloud 链接，在 iPhone Safari 打开并添加。导入步骤、签名文件重建方式与 Apple Pay 自动化设置见 [shortcuts/README.md](shortcuts/README.md)。

先在 App「设置 → iOS 快捷指令 API Token」创建 Token（只显示一次）。以下三个快捷指令共用：

- **URL**：`https://<你的域名>/api/ingest`　**方法**：`POST`
- **Header**：`Authorization: Bearer <Token>`

### 1. Apple Pay 自动记账

1. 快捷指令 App →「自动化」→ 新建个人自动化 →「**交易**」（钱包）→ 选择要监控的卡 → 选「立即运行」。
2. 动作：「获取 URL 内容」，方法 `POST`，请求体 `JSON`：

   | 键 | 值 |
   | --- | --- |
   | `merchant` | 快捷指令输入 → 商家 |
   | `amount` | 快捷指令输入 → 金额 |
   | `card` | 快捷指令输入 → 卡或通行证（会按名称 / 后四位匹配你的账户） |
   | `source` | `apple_pay` |
   | `occurred_at` | 当前日期（ISO 8601） |
   | `idempotency_key` | `apple_pay-` + 当前日期 + 商家 + 金额（防重复触发） |

商户 + 金额齐全时**不消耗 AI 额度**，分类由商户关键词规则或默认分类决定；想让 AI 判断分类可额外传 `text`。

### 2. 拍小票

动作：「拍照」→「获取 URL 内容」，方法 `POST`，请求体选 **表单**：`image` = 照片（文件）、`source` = `shortcut_receipt`、`idempotency_key` = 随机 UUID。可选 `card`、`account_id`，以及外部引用 `receipt_ref_type=ios_photo_id` + `receipt_ref_value`。返回的 `transaction` 含税费、小费与明细。

### 3. 语音记账

动作：「录制音频」→「获取 URL 内容」，请求体**表单**：`audio` = 录音文件、`source` = `shortcut_voice`。也可「听写文本」后以 JSON `{"text": "..."}` 提交（更省额度）。

> 若 AI 不可用且无法从规则中得到金额，图片 / 语音会保存为「待确认」草稿（金额 0）并保留小票，稍后在 App 中补全。

### `POST /api/ingest` 字段

`text`, `merchant`, `amount`, `currency`, `card`, `account_id`, `category_id`, `occurred_at`, `source`, `idempotency_key`, `subtotal`, `tax`, `tax_label`, `tip`, `discount`, `tags`, `line_items`, `receipt_ref_type`, `receipt_ref_value`, `auto_save`（`false` 仅返回草稿），以及上传文件 `image` / `audio` / `file`。支持 `application/json` 与 `multipart/form-data`（JSON 下可用 `image_base64` + `image_mime`）。显式字段始终优先于 AI 提取结果。


## 报销（route-claim 集成）

待报销支出是普通的 `confirmed` 支出（账户余额照常扣减）；`reimbursement_status`（`pending` / `submitted` / `reimbursed`）与 `status` 相互独立。结构见 `migrations/0005_reimbursements.sql`。两个接口既接受每用户 `Authorization: Bearer <api_token>`，也接受浏览器会话。

- `POST /api/reimbursements/import` — `{ source, run_id, items: [{ external_ref, idempotency_key?, occurred_at?, merchant, description?, amount_cents | amount, currency?, category_name | category_id?, account_id?, tags?, receipt_url? }] }` → `{ ok, results: [{ external_ref, transaction_id, duplicate, reimbursement_status }] }`。按 `(用户, external_ref)` 幂等，重放不改余额；`receipt_url` 以 `external_url` 指针保存。
- `POST /api/reimbursements/confirm` — `{ source?, run_id?, external_refs?, transaction_ids?, confirmation_source: 'auto_callback' | 'manual', confirmed_at?, confirmed_by?, total_reimbursed_cents?, account_id?, currency?, create_offsetting_income?, note? }`（`run_id` / `external_refs` / `transaction_ids` 至少一项，多个选择器取交集）。`manual` 可复核 `auto_callback` 确认；`auto_callback` 不会降级已有的 `manual` 确认。`create_offsetting_income: true` 且 `total_reimbursed_cents > 0` 时创建一笔幂等键为 `reimb_income:<run_id>` 的收入，重试不会重复入账。
- `POST /api/reimbursements/submit` — `{ run_id?, external_refs?, transaction_ids?, note? }`（至少一项，取交集）：把 `pending` 的待报销支出标记为 `submitted`（报销中），幂等且不会降级 `reimbursed`；返回 `{ ok, updated, transaction_ids }`。CSV 导出附带 `reimbursable`、`reimbursement_*` 列。账单页在按报销状态 / run_id 筛选时提供“批量手动确认已报销”。
- 分类组管理：`PUT` / `DELETE /api/category-groups/:id`、`POST /api/category-groups/reorder`、`POST /api/category-groups/:id/merge`（仅浏览器会话，API Token 返回 403）；`/api/summary` 新增 `by_category_group`（含 `group_budget_cents`）。标签管理：`GET /api/tags`、`POST /api/tags/rename`、`DELETE /api/tags`。账户页提供“管理分类组”和“标签管理”。
- `GET /api/transactions?reimbursement_status=&reimbursement_run_id=` 过滤；`/api/ingest` 可选透传 `reimbursable` 与 `reimbursement_*`；`jotledger-db-v1` 备份包含新列。


## MCP 接入（`POST /api/mcp`）

无状态 Streamable HTTP MCP（JSON-RPC 2.0，返回 `application/json`），沿用 `/api/*` 的认证与 `user_id` 隔离。使用每用户 API Token（`jgz_…`，在设置页生成）；若前置了 Cloudflare Access，另加 Service Token 头。`GET` / `DELETE` 返回 `405`（`Allow: POST`）。**不暴露** AI 设置、Token 管理、保险库导入导出。

```bash
curl -sS https://your-domain.example.com/api/mcp \
  -H "Authorization: Bearer jgz_your-token-here" \
  -H "CF-Access-Client-Id: your-client-id.access" \
  -H "CF-Access-Client-Secret: your-client-secret-here" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ingest_transaction","arguments":{"merchant":"Cafe","amount":"12.50","auto_save":true,"idempotency_key":"demo-1"}}}'
```

工具：`get_monthly_summary`、`list_transactions`（不返回 `raw_input`）、`list_accounts_and_categories`、`ingest_transaction`（**`auto_save` 默认 false，仅返回草稿**；给出 `merchant` + `amount` 时不调用 Gemini）、`create_transfer`。业务错误以 `isError: true` 的工具结果返回（HTTP 200）。

## 保险库加密在浏览器端完成

密码短语不会发送给 Worker：导出时网页从 `POST /api/export/vault` 取明文保险库，再用 `public/vault-crypto.js`（Web Crypto，PBKDF2-SHA256 310,000 次 + AES-256-GCM）本地加密；导入加密文件时同样在浏览器解密后再提交 `POST /api/import/vault`。Worker 端 PBKDF2 上限为 100,000 次，超过返回 400，避免 CPU 超限（1102）。信封格式与旧版相同，既有加密文件可直接导入。

## 隔离冒烟测试

```bash
bash scripts/run-smoke.sh
```

在 `mktemp -d /tmp/jotledger-smoke-XXXXXX` 中创建临时本地 D1 / R2（`--local --persist-to`，使用 `wrangler.toml`，从不触碰线上资源），应用 0001–0005，启动本地 `wrangler dev`，运行 `scripts/smoke-test.mjs`（MCP、保险库加密、转账、幂等等），结束后自动清理。需要全局 `wrangler`、Node 20+、`python3`、`curl`。


## 离线队列与一键清空

- **离线队列**：离线或网络失败时，文本 / 手动记账会存入本机 `localStorage`（`jotledger_offline_queue_v1`，最多 50 条，不保存任何 Token / 密钥），页面顶部显示「立即同步」；联网、回到前台或启动时自动按幂等键重放（重复视为成功，4xx 无效数据丢弃，网络 / 5xx 保留）。拍照 / 语音上传不进队列。
- **一键清空与高危操作二步验证（Step-up Auth）**：设置页「危险区」调用 `POST /api/settings/wipe`（仅限浏览器会话，API Token 返回 403）。管理员可通过环境变量独立开关 `STEPUP_PASSCODE_ENABLED`（用户自设 8–128 位二步密码，PBKDF2-SHA256 哈希，连续错误 5 次锁定 5 分钟）与 `STEPUP_ENTRA_MFA_ENABLED`（触发 Microsoft Entra `prompt=login&max_age=0` 强制重认证）。开启任意一项后，清空数据、导出/导入个人保险库与修改/清除 AI Key 均须通过二步验证（`jgz_stepup` 短期签名 Cookie 或内联 `stepup_passcode`），**替代**静态 `DELETE_MY_DATA` 口令；两者均关闭时保持向后兼容，继续使用 `{"confirm":"DELETE_MY_DATA"}`。会删除当前用户的账户、交易、小票（含 R2 文件）、分类、预算、周期规则、奖励与币种设置；`include_ai_settings: true` 才清除 AI 设置与用量，`reseed_defaults: true` 重建默认分类与账户。账号与 API Token 本身保留。

## API 速览

`/api/transactions`（含 transfer / reward_credit）· `/api/summary?month=` · `/api/export/csv?month=` · `/api/accounts/:id/balances` · `/api/accounts/:id/identifiers` · `/api/accounts/:id/rewards` · `/api/reward-accounts` · `/api/reward-events` · `/api/category-groups` · `/api/categories` · `/api/budgets` · `/api/recurring` · `POST /api/recurring/run` · `/api/settings/currency` · `/api/fx/rates` · `/api/fx/refresh` · `POST /api/reimbursements/import` · `POST /api/reimbursements/confirm` · `POST /api/reimbursements/submit` · `/api/tags` · `/api/category-groups/:id` · `POST /api/mcp` · `POST /api/settings/wipe` · `POST /api/export/vault` · `POST /api/import/vault` · `/api/receipts/:id` · `/api/tokens` · `/api/ai/usage` · `/api/settings/ai` · `/api/export/database` · `POST /api/import/spreadsheet` · `/api/export/personal-vault` · `/api/auth/{login,callback,logout,me}`。

## 隐私与安全

- 仓库与配置不含任何真实邮箱 / 域名 / 密钥 / 资源 ID；密钥只通过 `wrangler secret` 或 `.dev.vars`（已忽略）提供。
- 前端全部使用 DOM API 渲染用户数据（无 `innerHTML`），并带严格 CSP（`public/_headers`）。
- 跨站写请求会校验 `Origin`；Service Worker 不缓存 `/api/*`。
- 小票 / 语音内容发送给 Gemini 进行识别，请据此评估隐私；不需要时不配置 `GEMINI_API_KEY` 即可完全离线规则解析。
- 汇率服务返回公开参考价并缓存 24 小时；手动汇率和收据实际结算金额可覆盖参考价。无法取得汇率时仍允许记账，但会按 1.0 保存并提示核对。
