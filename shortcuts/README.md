# JotLedger iOS 27 快捷指令（vCard Menu 架构）

本目录提供零依赖的 Python 构建脚本 `build_shortcuts.py`，用于生成符合 iOS 26/27 规范的 `.shortcut` 文件，并配合按需触发的 GitHub Actions（`.github/workflows/release-shortcuts.yml`）发布到 GitHub Release。

## 安全与存储架构

- **零硬编码机密**：仓库与 Release 中的 `.shortcut` 不包含任何真实域名、API Token 或 Cloudflare Access 密钥，公开仓库亦可安全发布。
- **原生导入提问 + iCloud 共享持久化**：首次导入通过苹果原生 **Import Questions** 录入配置，首次运行时自动写入 `iCloud Drive/Shortcuts/JotLedger/config.json`。
  - `记个账 JotLedger` 与 `记个账 Apple Pay 自动记账` 共用同一份 `config.json`。
  - 日后下载新版 `.shortcut` 覆盖导入时，只要 `config.json` 已存在，不会覆盖你保存好的密钥。
  - 在主菜单选择 **⚙️ 更新连接配置** 可随时轮换密钥。
- **暂存文件目录**：小票照片与文本/Apple Pay 负载在上传前会暂存到 `iCloud Drive/Shortcuts/JotLedger/tmp/`，网络波动失败时可随时找回。
- **重新认证**：快捷指令只用 `Authorization: Bearer` API Token，不依赖网页 Cookie；若通知显示 `401 / Unauthorized`，在网页设置中吊销旧 Token、创建新 Token，再运行主快捷指令里的 `config` 更新。可选 Cloudflare Access Service Token 只经 HTTP 请求头发送，任何凭据都不会放进 URL。网页登录过期由网页通过原域名重新走 Access / Entra，不会自动重放尚未确认的写入请求。
- **奖励与小费**：Apple Pay / 小票录入仍发送现金实际扣款金额；积分和里程由网页识别后单独记录，不会被当作消费金额。若提示补录小费，请打开网页账单录入金额，并确认它是否应加入当前总额；卡号匹配有歧义时也在网页选择账户。
- **vCard Menu 视觉菜单**：脚本内建纯 Python 80×80 圆角渐变图标渲染器，为每个菜单项生成独立高清图标、主标题与灰色副标题。

## 发布方式（按需单次运行）

在 GitHub 仓库打开 **Actions → Release iOS Shortcuts (Manual) → Run workflow**：
- `tag`：留空自动生成 `shortcuts-YYYY.MM.DD-<sha>`，也可自定义如 `shortcuts-v1.0.0`。
- `sign_mode`：默认 `none`（生成未签名文件与 `sign_on_mac.sh`）；也可设为 `remote` 并配置自己的签名服务凭据。公共 HubSign 端点已停止提供签名，不要选择它作为匿名远程服务。
- 该工作流**不会**在 push 或 merge 时自动触发。

## 本地构建与 macOS 原生签名

```bash
# 仅生成未签名 bplist 并运行结构/零机密校验
python3 shortcuts/build_shortcuts.py --out dist/shortcuts --sign none

# 在已登录 iCloud 的 Mac 上调用 Apple 原生 shortcuts sign 签名
python3 shortcuts/build_shortcuts.py --out dist/shortcuts --sign local

# 配置自定义 SIGNING_SERVER_URL（可选 ROUTINEHUB_API_KEY）后使用远程签名服务
python3 shortcuts/build_shortcuts.py --out dist/shortcuts --sign remote
```
