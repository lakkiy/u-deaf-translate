<p align="center">
  <img src="design/icon-1024.png" width="180" alt="叫你翻译你聋吗" />
</p>

<h1 align="center">叫你翻译你聋吗 · u-deaf-translate</h1>

<p align="center">
  划词翻译与整页沉浸式双语翻译扩展。<br />
  支持 <b>浏览器内置离线翻译</b>（Chrome 138+ / Edge 148+）与任意 <b>OpenAI 兼容端点</b>（本地 llama.cpp 或任意云端模型接口）。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/manifest-v3-blue" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/chrome-138%2B-brightgreen" alt="Chrome 138+" />
  <img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" />
</p>

---

## 系统要求

- Chrome 138+ 或 Edge 148+ 桌面版（使用内置离线翻译时需至少 22 GB 空闲存储用于下载语言模型；使用自定义端点无此限制）

## 安装

```bash
bun install
bun run build
```

打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `dist/`。

## 功能与使用

- **划词翻译**：选中网页文字 → 点击出现的译标（或右键「翻译 "..."」）→ 浮窗显示译文，`Esc` / 滚动 / 点击空白关闭。
- **整页双语翻译**：点击扩展图标「翻这一页」，或网页右键「翻译整页（沉浸式）」，再点一次取消。
- **多后端与语言配置**：在弹窗快速切换后端与目标语言；在设置页配置源/目标语言、API Key、自定义端点与提示词模板。界面与气泡自动跟随系统亮/暗主题。

## 开发

```bash
bun run dev        # HMR 自动重建
bun run typecheck  # TypeScript 类型检查
bun run test       # 自动化回归测试
bun run eval       # 整页正文识别回归评测
bun run pack       # 打包成可上传商店的 zip
```

## 隐私说明

- 不收集、不上报、不追踪任何浏览数据，无广告与第三方统计。
- 使用「Chrome 自带」后端时，翻译完全在本地完成（首次下载语言包由浏览器自身触发）。
- 仅在用户主动切换并配置「自定义端点」后，才会把待翻译文本发往对应接口。
- API Key 仅保存在本机 `chrome.storage.local`，不会同步到云端；其余语言与提示词偏好保存在 `chrome.storage.sync`。

## License

MIT © lakkiy
