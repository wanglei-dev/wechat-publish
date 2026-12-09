# wechat-publish

用于将本地 Obsidian Markdown 文章校验引用、渲染排版并推送至微信公众号草稿箱的无依赖 Node.js 脚本（同时提供 `.ts` 源码与 `.js` 转换版）。

## 适用范围

- **核心场景**：从本地 Obsidian 知识库向微信公众号草稿箱推稿。推送时仅在内存副本中将 `[[双链]]` 与本地 `.md` 链接替换为目标文章的 `wechat_url`，不修改硬盘原文件；自动上传正文本地图片与封面图，并使用适配手机窄屏与微信深色模式的内联 CSS 排版。
- **可选多平台同步**：通过 `--sync` 或 `--sync-only` 调用全局 `@wechatsync/cli`，将清洗后的 Markdown 同步到浏览器端已登录平台（如 `zhihu`、`x`、`xiaohongshu`、`bilibili`、`douyin`）草稿箱。
- **配套工作流**：支持完稿双出口归档（`archive`）、发布后回填 `wechat_url`（`fill-url`）、缺链巡检（`audit`）以及同主题过程文件扫描与移入回收站（`process-files` / `trash`）。
- **目录结构约定**：脚本默认自身位于 `<VaultRoot>/90-Archive/80-Resources/VaultScripts/`（通过上溯三层定位 `<VaultRoot>`，也可通过环境变量 `VAULT_ROOT` 指定），内部按以下固定目录运作：
  - 工作区：`10-Studio/`、`30-AgentWrite/`
  - 对外发布归档：`90-Archive/30-Articles/`
  - 对内自留归档：`90-Archive/40-Tools/`
  - 附件查找：`90-Archive/80-Resources/Attachments/`
  - 回收站：`.trash/`
  - 历史链接缓存：`reports/wechat_articles.json`（相对脚本所在目录）

## 操作步骤

1. **放置脚本**
   将 `wechat-publish.ts` 或 `wechat-publish.js` 放入 `<VaultRoot>/90-Archive/80-Resources/VaultScripts/` 目录；若放在其他位置，运行时需先设置环境变量 `VAULT_ROOT=/path/to/your/vault`。

2. **配置环境变量**
   在 `<VaultRoot>/.env` 中填入公众号开发凭据：

   ```env
   WECHAT_APPID=你的公众号AppID
   WECHAT_APPSECRET=你的公众号AppSecret
   # 可选：兜底作者名（未传 --author 且文档 Frontmatter 无 author 时生效）
   WECHAT_AUTHOR=你的署名
   ```

   如需使用 `--sync` / `--sync-only` 同步其他平台，需先全局安装 `@wechatsync/cli`（`npm install -g @wechatsync/cli`），并在 `.env` 中补充 `WECHATSYNC_TOKEN` 与 `SYNC_WS_PORT`（默认 `9527`，也可自动读取 `~/.wechatsync/config.json`）。

3. **配置微信 IP 白名单**
   登录微信公众平台后台，进入“设置与开发 -> 基本配置 -> IP 白名单”，添加运行本脚本机器的出口公网 IP。

4. **本地预检与预览（推荐先执行）**

   ```bash
   node wechat-publish.js publish \
     --file "10-Studio/示例文章.md" \
     --dry-run \
     --preview-out "preview.html"
   ```

5. **推送草稿箱（按需组合归档或同步）**

   ```bash
   # 推送到公众号草稿箱
   node wechat-publish.js publish --file "10-Studio/示例文章.md"

   # 推送后自动更新 Frontmatter 并归档至 90-Archive/30-Articles/
   node wechat-publish.js publish --file "10-Studio/示例文章.md" --auto-archive

   # 推送公众号的同时同步到知乎、X（支持 --xhs-title / --xhs-file 单独适配小红书）
   node wechat-publish.js publish --file "10-Studio/示例文章.md" --sync zhihu,x

   # 仅同步到其他平台，跳过公众号推草稿
   node wechat-publish.js publish --file "10-Studio/示例文章.md" --sync-only zhihu,x
   ```

6. **事后补链、巡检与过程文件清理**

   ```bash
   # 公众号发文后回填链接到 Frontmatter 与缓存（自动按标题匹配，抓取失败可加 --title 或 --file）
   node wechat-publish.js fill-url --url "https://mp.weixin.qq.com/s/xxxx"

   # 巡检近 7 天已归档但尚未补齐 wechat_url 的文章
   node wechat-publish.js audit --days 7

   # 单独归档（public 进 30-Articles，internal 进 40-Tools）
   node wechat-publish.js archive --file "10-Studio/示例文章.md" --mode internal --target-dir "Obsidian"

   # 扫描并清理过程文件（移入 .trash/，不会直接物理删除）
   node wechat-publish.js process-files --file "90-Archive/30-Articles/示例文章.md"
   node wechat-publish.js trash --files "10-Studio/示例文章_初稿.md"
   ```

## 注意事项

1. **Node.js 版本与模块格式**
   - `wechat-publish.ts` 依赖 Node.js 原生 TypeScript 类型擦除，建议在 Node.js >= 22.6 运行。
   - `wechat-publish.js` 为 ESM 格式，Node.js >= 22.12 可直接运行；若使用 Node.js 18/20，请在同目录添加 `{"type": "module"}` 的 `package.json`，或将文件后缀改为 `.mjs`。
2. **漏链直接阻断**
   正文（代码块之外）引用的本地 `[[双链]]` 或 `.md` 路径，若目标文件 Frontmatter 缺少 `wechat_url` 且 `reports/wechat_articles.json` 未匹配到，脚本会列出清单并阻断推送，避免草稿箱出现本地路径。
3. **封面图必填**
   微信 `draft/add` 接口强制要求封面图 `thumb_media_id`。脚本按 `--cover` > Frontmatter（`cover` / `banner` / `banner_path` / `image`）> 正文第一张本地图片 顺序查找，全无时报错退出。
4. **元数据与后台设置**
   - 留言默认开启（`need_open_comment: 1`），可通过 Frontmatter 设置 `need_open_comment: 0` 或传 `--no-comment` 关闭。
   - 声明原创、合集与创作来源暂无法通过该接口设置，推稿后需在公众号网页后台手动勾选。
5. **多平台同步差异**
   - `x`、`bilibili`、`douyin` 会自动以 `data URI` 内嵌本地图片独立拆批发送；`douyin` 编辑器可能拦截外链或加粗样式，推送后请进草稿箱复核。
   - `xiaohongshu` 标题上限为 20 字，超长时需通过 `--xhs-title`、`short_title` 或 `--xhs-file` 传入短标题/短图文。
6. **密钥与缓存隔离**
   `.env` 中的 AppSecret、Sync Token 切勿提交到公开 Git 仓库。
