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

## 导入到 iPhone / iPad

浏览器下载的 `.shortcut` 是快捷指令文件，不是 iCloud 安装链接；iPhone 的“文件”App 不一定会把它识别为可直接安装的快捷指令。如果点文件没有反应，按下面的 Mac 导入路径处理。

### 推荐：先在 Mac 导入，再同步到 iPhone

1. 在 GitHub Release 下载 `记个账 JotLedger.shortcut` 和 `记个账 Apple Pay 自动记账.shortcut`。
2. 在 Mac 打开“快捷指令”App，把 `.shortcut` 文件拖进主窗口，或在 Finder 中双击。检查快捷指令内容后完成添加。Apple 也记录了这两种 Mac 导入方式：[在 Mac 导入快捷指令](https://support.apple.com/guide/shortcuts-mac/apd02bffbaac/mac)。
3. 在 Mac“快捷指令 → 设置 → 通用”启用 iCloud 同步；在 iPhone“设置 → 快捷指令”启用 iCloud 同步。等待两个快捷指令出现在 iPhone 的“快捷指令”App 中。[Apple：同步快捷指令](https://support.apple.com/guide/shortcuts/apdb3a4240b0/ios)
4. 首次添加或运行主快捷指令时，如果出现导入提问，填写服务地址、JotLedger API Token 和可选的 Cloudflare Access Service Token。配置保存到 `iCloud Drive/Shortcuts/JotLedger/config.json`；若未出现提问，可首次运行后选择“⚙️ 更新连接配置”。以后轮换 Token 也从该菜单操作。
5. **Apple Pay 交易自动化仍需在 iPhone 单独添加**：快捷指令 App → 自动化 → 新建个人自动化 →“交易”，选择卡片并设为“立即运行”。`.shortcut` 文件只添加快捷指令本身，不会代替这项 Wallet 自动化配置。

### 直接用 iCloud 链接添加

如果不想依赖同步等待，在 Mac 的“快捷指令”App 打开已导入的快捷指令，点分享按钮并选“拷贝 iCloud 链接”；把链接发给自己，在 iPhone Safari 打开，查看内容后点“获取快捷指令 / 添加快捷指令”。Apple 的[分享快捷指令说明](https://support.apple.com/guide/shortcuts/apdf01f8c054/ios)说明了 iCloud 链接添加流程。

### 文件提示无效或无法导入

Release 的默认 `sign_mode=none` 产物未经过 Apple 原生签名。如果 Mac“快捷指令”拒绝该文件，可在已登录 iCloud 的 Mac 上重新生成并本机签名：

```bash
python3 shortcuts/build_shortcuts.py --out dist/shortcuts --sign local
```

然后从 `dist/shortcuts/` 导入签名后的 `.shortcut`。此命令会调用 macOS 自带的 `shortcuts sign`；不要通过不明网站上传快捷指令文件或 Token。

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
