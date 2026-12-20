# 记个账 JotLedger

> 面向中文用户、**iOS 优先**的个人 / 多用户记账应用。基于 **Cloudflare Workers + D1 + R2**，针对**加拿大**场景深度本地化：默认加元（CAD）、多币种、GST/PST/HST 与小费拆分、Apple Pay 自动记账、iOS 快捷指令、周期账单，并通过 **Gemini API** 支持文本 / 语音 / 小票图片 / PDF 智能录入。可选 **Microsoft Entra ID SSO** 多用户模式。

[English](README_EN.md) · [开发约定 AGENTS.md](AGENTS.md) · [路线图 TODO.md](TODO.md)

## 核心特性

| 能力 | 说明 |
| --- | --- |
| 整数分金额 | 所有金额以**整数最小单位（分）**存储，杜绝浮点误差 |
| 加拿大税费 | 税前小计 / GST·PST·HST 税额 / 税种标签 / 小费 / 折扣 逐项记录，月度汇总税费与小费 |
| 多币种 | 每笔记录币种 + 汇率 + 折算本位币金额；默认 CAD |
| 智能录入 | 文本、语音（`MediaRecorder`）、小票图片 / PDF → Gemini 结构化 JSON 输出，自动匹配账户与分类 |
| 规则兜底 | 未配置 `GEMINI_API_KEY` 或当日额度用尽时，使用确定性规则解析（金额 / 币种 / 商户 / 日期 / 税 / 小费），快捷指令永不中断 |
| Apple Pay 自动记账 | iOS 快捷指令「钱包交易」自动化 → `POST /api/ingest` |
| 幂等防重 | `idempotency_key` 保证重复触发不会重复入账 |
| 周期记账 | 房租 / 话费 / 订阅，Cron 每日自动入账（幂等键 `recurring:<rule_id>:<run_date>`） |
| 双认证形态 | 单人模式（零配置）或 Entra SSO 多用户；亦支持 Cloudflare Access |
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

### 单人 vs 多用户（Entra SSO）

所有业务表都带 `user_id`，两种模式共用同一套数据结构，隔离靠查询条件强制保证。

| `AUTH_MODE` | 适用 | 身份来源 |
| --- | --- | --- |
| `single` | 自己用 | 固定 `SINGLE_USER_ID`（默认 `owner`），首次访问自动建用户并写入默认分类 / 账户。**无登录页，务必保密部署地址或前置 Cloudflare Access** |
| `access` | Cloudflare Zero Trust | 读取 `Cf-Access-Authenticated-User-Email`。建议同时配置 `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` 以校验 `Cf-Access-Jwt-Assertion`；并关闭 `workers.dev` 直连 |
| `entra` | 家人 / 团队多用户 | Microsoft Entra ID OIDC 授权码 + PKCE（`/api/auth/login` → `/api/auth/callback`），HMAC 签名 HttpOnly 会话 Cookie |

三种模式下，**iOS 快捷指令**均使用每用户独立的 `Authorization: Bearer <api_token>`（设置页创建，数据库仅存 SHA-256 哈希，明文只显示一次，可随时吊销）。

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
src/storage.js           R2 与外部引用、GET /api/receipts/:id
src/utils.js             响应助手、金额（toCents/fromCents）、哈希、默认分类播种
src/routes/ingest.js     POST /api/ingest（JSON + multipart）
src/routes/transactions.js  账单 CRUD / 汇总 / CSV
src/routes/accounts.js   账户 / 分类 / 预算
src/routes/recurring.js  周期规则 + processDueRecurringRules()
migrations/0001_init.sql D1 表结构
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

`entra` 模式还需在 `wrangler.toml` 的 `[vars]` 中把 `AUTH_MODE` 改为 `"entra"` 并添加 `ENTRA_TENANT_ID`、`ENTRA_CLIENT_ID`、`ENTRA_REDIRECT_URI`。`wrangler.toml.example` 是脱敏模板，可复制使用。

### 配置项

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AUTH_MODE` | `single` | `single` / `entra` / `access` |
| `DEFAULT_CURRENCY` / `DEFAULT_TIMEZONE` | `CAD` / `America/Edmonton` | 新用户默认值 |
| `DEFAULT_TAX_LABEL` | `GST 5%` | 有税额但未给税种时使用 |
| `GEMINI_MODEL` | `gemini-3.8-flash` | 模型名 |
| `AI_DAILY_MAX_REQUESTS` | `50` | 用户尚未自定义时的默认主模型额度（每个刷新周期）；超限按用户设置停止或切换备用模型，否则降级为规则解析并返回 `ai_notice` |
| `SETTINGS_ENCRYPTION_KEY`（secret） | — | 加密用户个人 Gemini Key 的密钥（SHA-256 → AES-256-GCM）；缺省回退 `SESSION_SECRET`，都没有则以 `plain:` 存储。更换后已保存的个人 Key 需重新录入 |
| `RECEIPT_STORAGE_MODE` | `r2` | `r2` / `external` |
| `SINGLE_USER_ID` / `SINGLE_USER_EMAIL` | `owner` / 空 | 单人模式身份 |

## AI 设置与备份（设置页）

- **密钥轮换**：每个用户可保存自己的 Gemini API Key（AES-256-GCM 加密入库，只显示脱敏提示如 `AIza...x9Qf`），可轮换 / 清除 / 一键测试连通性（不消耗额度）；未设置则使用服务端 `GEMINI_API_KEY`。
- **模型与额度**：主模型 / 备用模型（预设 + 自定义）、主额度与备用额度、超限后行为（`停止并提示超量` 或 `切换备用模型`）、刷新周期（每日 / 每周 / 每月 + 小时 + 周几或日期 + IANA 时区）。用量持久化在 D1 `ai_usage_periods`，重新部署不清零，并保留最近周期记录。
- **数据库备份（不含密钥）**：`GET /api/export/database` → `jotledger-db-v1`；`POST /api/import/database` 按 `user_id` 隔离地 upsert（不删除已有数据）。小票图片在 R2，不含在备份内。
- **个人保险库**：`POST /api/export/personal-vault`（`{passphrase?, include_ledger?}`）含个人资料、AI 设置与解密后的 Key、Token 元数据；设置密码时为 PBKDF2-SHA256（310k）+ AES-256-GCM 加密，留空则明文。`POST /api/import/personal-vault` 恢复（Key 重新加密入库，密码错误返回 400）。
- 以上接口与 `/api/settings/ai[/test]` 一律拒绝 Bearer API Token（403），只允许浏览器会话 / Access。

## iOS 快捷指令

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

## API 速览

`/api/transactions`（`month|from|to|account_id|category_id|kind|q|limit|offset`）· `/api/summary?month=` · `/api/export/csv?month=` · `/api/accounts` · `/api/categories` · `/api/budgets` · `/api/recurring` · `POST /api/recurring/run` · `/api/receipts/:id` · `/api/tokens` · `/api/ai/usage` · `/api/settings/ai` · `/api/export/database` · `/api/export/personal-vault` · `/api/auth/{login,callback,logout,me}`。

## 隐私与安全

- 仓库与配置不含任何真实邮箱 / 域名 / 密钥 / 资源 ID；密钥只通过 `wrangler secret` 或 `.dev.vars`（已忽略）提供。
- 前端全部使用 DOM API 渲染用户数据（无 `innerHTML`），并带严格 CSP（`public/_headers`）。
- 跨站写请求会校验 `Origin`；Service Worker 不缓存 `/api/*`。
- 小票 / 语音内容发送给 Gemini 进行识别，请据此评估隐私；不需要时不配置 `GEMINI_API_KEY` 即可完全离线规则解析。
- 汇率：Phase 1 不自动获取，非默认币种请填写汇率，否则按 1.0 记录并给出提示（实时汇率见 TODO）。
