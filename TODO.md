# TODO / 路线图

## Phase 1 — MVP ✅ 已完成

- [x] Cloudflare Workers + D1 + R2 项目骨架、`wrangler.toml`（脱敏占位 ID，可通过 `--dry-run`）
- [x] D1 表结构：整数分金额、全表 `user_id`、幂等唯一索引、关键索引
- [x] 认证：`single` / `access`（可选 JWT 校验）/ `entra`（OIDC + PKCE + HMAC 会话）
- [x] iOS 快捷指令每用户 API Token（SHA-256 存储、可吊销）
- [x] 统一录入 `POST /api/ingest`（JSON + multipart、幂等、账户/分类自动匹配）
- [x] Gemini 多模态解析（文本 / 语音 / 图片 / PDF，结构化 JSON）+ 每日额度 + 规则兜底
- [x] 小票存储：R2 + `webdav` / `nas_sftp` / `ios_photo_id` / `external_url` 引用
- [x] 账单 CRUD、月度汇总（税费 / 小费 / 分类 / 账户 / 日趋势 / 预算进度）、CSV 导出
- [x] 账户 / 分类 / 预算 CRUD；首次访问自动播种中文 + 加拿大分类与默认 CAD 账户
- [x] 周期记账（月 / 周 / 间隔 / 年）+ Cron 每日处理 + 手动触发 + 漏跑补记
- [x] iOS PWA：总览 / 记一笔（文本·拍图·语音·手动）/ 账单 / 账户 / 设置
- [x] 中英双语文档、AGENTS.md、TODO.md
- [x] 定名 **JotLedger**（`jotledger` / `jotledger_d1` / `jotledger-receipts`）、`wrangler deploy --dry-run` 与全仓库脱敏检查通过

## 当前阶段 — 发布与上线清单

- [ ] 创建 GitHub 公开仓库 `JotLedger` 并推送 `main`
- [ ] 创建 Cloudflare 生产资源（`jotledger_d1`、`jotledger-receipts`）并执行远程 D1 迁移
- [ ] 配置生产 Secrets（`GEMINI_API_KEY`；如需 Entra SSO 再配 `SESSION_SECRET`、`ENTRA_CLIENT_SECRET` 及 Entra 应用注册）与自定义域名 / Access 策略
- [ ] 部署 Worker 并在 iPhone 实测 PWA 主屏幕安装与 iOS 快捷指令（Apple Pay 自动记账 / 拍小票 / 语音）

## Phase 2 — 体验与集成

- [ ] **实时汇率**：每日抓取汇率（缓存于 D1），外币交易自动填 `exchange_rate`，历史汇率可回溯
- [ ] **NAS WebDAV 直传**：通过 Cloudflare Tunnel / 反向代理把小票直传到用户自己的 WebDAV；sFTP 经中转
- [ ] 账户间转账（`transfer` 类型，双边余额）与信用卡还款提醒（账单日 / 还款日）
- [ ] 对账：账户余额校准、与银行 CSV 导入匹配（自动去重）
- [ ] 银行账单 CSV / OFX / PDF 批量导入（Gemini 解析）
- [ ] 预算超支推送（Web Push / 快捷指令通知）
- [ ] 自动化测试（vitest + `@cloudflare/vitest-pool-workers`）与 CI
- [ ] 标签管理页、分类拖拽排序、子分类 UI
- [ ] 离线队列：PWA 离线时暂存录入，恢复网络后带幂等键重放
- [ ] 用户设置页：修改默认币种 / 时区 / 税种
- [ ] 数据导出 / 导入（完整 JSON 备份与还原）、账号数据一键删除

## Phase 3 — 协作与智能

- [ ] **多成员共享账本**：账本（ledger）与成员角色（owner / editor / viewer），保持 `user_id` 隔离的同时引入 `ledger_id`
- [ ] **AI 月度复盘报告**：Gemini 生成消费洞察、异常交易、订阅盘点与省钱建议，月初自动推送
- [ ] 智能分类学习：根据用户历史修正优化商户 → 分类映射
- [ ] 订阅识别：从历史交易发现疑似周期性扣款并一键转为周期规则
- [ ] 报税辅助：按年度汇总 GST/HST 可抵扣项、导出报表（自雇 / 小生意场景）
- [ ] 多语言界面（简体 / 繁体 / English）
- [ ] 原生 iOS 小组件（Scriptable / WidgetKit）与 Siri 快捷口令
- [ ] Entra 之外的 OIDC 提供商（Google / Apple）
