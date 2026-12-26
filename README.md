# Dela Apps

这里有 11 个可独立安装的 Delion 桌面应用。可以只安装 Markdown 校对，也可以根据需要组合校园应用。卸载全部应用后，编辑器和 Agent 仍可独立工作。

## 安装

| 你使用的桌面端                    | 选择的安装包                                                                                                                                                                             |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 支持 `apiVersion: 2` 的 Delion    | [v5.0.0 单个应用](https://github.com/Chang-Yo/Dela-Apps/releases/tag/v5.0.0) · [全部 11 个应用 ZIP](https://github.com/Chang-Yo/Dela-Apps/releases/download/v5.0.0/Dela-Apps-v5.0.0.zip) |
| 仍使用 `apiVersion: 1` 的 Dela v4 | [v4.10.0 旧版应用](https://github.com/Chang-Yo/Dela-Apps/releases/tag/v4.10.0)                                                                                                           |

1. 下载需要的 `.delaapp`。使用合集时先解压。在「应用 → 从本地安装」选择一个或多个文件。升级前请备份重要资料，核对新增权限。
2. 对照下方指纹确认发布者。可用 [SHA-256 校验清单](https://github.com/Chang-Yo/Dela-Apps/releases/download/v5.0.0/SHA256SUMS.txt) 检查下载文件是否完整。Windows 上使用 `Get-FileHash 文件名`，macOS 上使用 `shasum -a 256 文件名`。
3. 安装后可在「自定义导航」中调整入口。需要共享校园登录的应用请同时安装「校园登录」。每个模块保留一个当前账号，应用间的连接要求发布者相同。

官方发布密钥指纹为 `ec1f2d68236007ed3487d7f1747ea0eb25190e2ee48e5789b6e88932e9a6f077`。

## 应用一览

| 应用                                       | 从哪里打开     | 需要的连接或操作                                                 |
| ------------------------------------------ | -------------- | ---------------------------------------------------------------- |
| [Markdown 校对](apps/markdown-proofreader) | 侧栏           | 无需校园账号，可手动修改或让 Agent 校对                          |
| [校园登录](apps/sjtu-campus)               | 应用           | 管理教务、研究生、课堂视频和云盘授权。与调用方须由同一发布者签名 |
| [课表](apps/sjtu-timetable)                | 主导航         | 校园登录，按身份读取课表                                         |
| [学业成绩](apps/sjtu-academics)            | 本机 Agent     | 校园登录，仅提供 Skill 和 MCP                                    |
| [课堂视频](apps/sjtu-classroom)            | 主导航         | 校园登录，支持回放、文稿和本机下载。可通过 Canvas 续期           |
| [Canvas](apps/sjtu-canvas)                 | 主导航         | 单独登录，主动同步课程、文件和作业                               |
| [邮箱](apps/sjtu-mail)                     | 主导航         | 配置邮箱，查看或撰写邮件                                         |
| [水源社区](apps/sjtu-shuiyuan)             | 主导航         | 在应用内登录                                                     |
| [选课社区](apps/sjtu-jcourse)              | 应用，可固定   | 课程与评价，部分功能使用校园登录                                 |
| [教务通知](apps/sjtu-jwc)                  | 应用，可固定   | 阅读公开通知                                                     |
| [交大云盘](apps/sjtu-pan)                  | 应用、项目菜单 | 通过校园登录授权。自动同步默认关闭，上传前核对覆盖范围           |

### 试用 Markdown 校对

打开一份本机 Markdown 文档，从预览切换到代码视图。按 `Ctrl+Shift+Y`（macOS 使用 `⌘+Shift+Y`）打开侧栏。读取选区或全文后，可在修订稿中手动修改，也可让 Agent 纠错、精简或理顺语句。点击确认后，原文会进入本机会话并发送给当前模型。这一轮不允许模型执行工具。

核对差异后再写回文档。在编辑器中可一次撤销。若校对期间原文有变化，应用会拒绝覆盖，请重新读取。

## 接口与权限

安装时默认允许本机 Agent 使用。通用会话只按需搜索技能和工具。工具返回的正文可能发送给当前模型服务。可以在「应用」中单独关闭 Agent 接入。远程项目不使用桌面的应用。

| 要完成的事         | 使用的接口                                                                                                               | 参考实现                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| 注册入口和快捷键   | 在 `dela.app.json` 中声明 `contributes.views`、`primaryNavigation` 和 `shortcuts`。启动时无需打开所有页面。              | [侧栏清单](apps/markdown-proofreader/dela.app.json)                                                    |
| 读取草稿和写回建议 | 后端用 `ctx.editor` 读取选区。用 `ctx.agent.run({ prompt, tools: false })` 请求纯文字建议。写回时校验文档版本。          | [校对后端](apps/markdown-proofreader/src/server/proofreader.ts)                                        |
| 向 Agent 提供工具  | 在 `contributes.mcpServers` 登记 MCP 服务，`contributes.skills` 指明使用说明的位置。应用可以只提供这两项。               | [学业成绩](apps/sjtu-academics)                                                                        |
| 登录与传递凭据     | 后端用 `ctx.secrets` 保存密钥，`ctx.browser` 管理登录会话。通过同一发布者的 `ctx.connections` 调用已授权的业务操作。     | [校园登录](apps/sjtu-campus/src/server/campus.ts)                                                      |
| 下载与项目同步     | `ctx.dialogs.saveFile` 由用户指定路径，应用负责下载。同步本机目录还需要 `workspace.read` 和 `workspace.directory` 授权。 | [录像下载](apps/sjtu-classroom/src/server/downloads.ts) · [云盘同步](apps/sjtu-pan/src/server/sync.ts) |
| 提供通知和资料     | 后端在 `provide` 中实现 `notifications.pull`、`library.list` 等宿主请求。用 `ctx.refresh` 告知数据变化。                 | [Canvas](apps/sjtu-canvas/src/server/backend.ts)                                                       |

**只安装信任的代码。** 签名可核对来源和内容。本地后端和 MCP 进程拥有当前用户的文件和网络权限。关闭宿主授权不能阻止这些进程直接读写文件。卸载会移除应用和授权，保留其本机数据。换人使用电脑前先退出登录并妥善处理下载和备份。

## 开发应用

使用 Node.js 24 和 npm 即可从空目录创建 API v2 应用。

```sh
npx @dela-agent/create-app@5 my-notes
cd my-notes
npm install
npm run ui:doctor
npm run pack
```

在 `src/api.ts` 查看页面和后端的全部宿主 API。模板包含可编辑的速记页面、保存与读取操作、一个技能和可由 Agent 调用的 `read_note` 工具。将 `artifacts/` 下的包安装到桌面，保存一条速记，再让 Agent 读取。页面通过 `page.backend.call` 访问本应用的后端，后端应检查页面传入的参数。查看 [SDK](https://www.npmjs.com/package/@dela-agent/sdk) 和 [脚手架](https://www.npmjs.com/package/@dela-agent/create-app) 了解包入口。

## 维护本仓库

按 `.node-version` 与 `package.json` 安装 Node.js 和 pnpm。应用直接从 npm 引用 `@dela-agent/sdk` 和 `@kynthos/ui`，离线验签使用 `@dela-agent/app-host`。

十个页面按组件子路径导入 Kynthos。`shared/theme.css` 统一页面颜色和控件样式，`shared/theme.ts` 跟随系统切换深浅色。单独调试一个页面时，在仓库根目录执行 `pnpm --filter @dela-apps/sjtu-classroom run build`，替换为相应的应用名即可。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm run pack
```

`pnpm check` 执行格式、静态检查、类型检查、单元测试和构建，再用临时密钥签名、检查页面包内的 `dist/kynthos-license.txt`、安装并离线列举 MCP 工具。`pnpm run pack` 用同一把本机开发密钥给所有包签名，产物在 `artifacts/`。请单独备份 `~/.dela-dev/keys/` 下的私钥。自行签名的包不能覆盖官方同名应用，也不能借用另一发布者的校园连接。

调试课堂视频可在构建后执行 `pnpm --filter @dela-apps/sjtu-classroom run dev --executable "Delion 可执行文件路径"`。使用 Electron 源码调试时再传 `--app "已构建的桌面工程目录"`。请使用隔离的开发配置。

应用源码使用 [GPL-3.0-or-later](LICENSE)。第三方依赖遵循各自许可证。
