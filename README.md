# Dela Apps

[Dela v4.10](https://github.com/Chang-Yo/Dela/pull/445) 的独立应用。在桌面端按需安装。没有安装任何应用时，编辑器和 Agent 仍可独立工作。

## 安装

1. 在 [Releases](https://github.com/Chang-Yo/Dela-Apps/releases/latest) 下载所需的 `.delaapp`，或下载全部应用的压缩包并解压。需要包含 V4.9 应用接口的桌面版。
2. 在 Dela「应用 → 从本地安装」中选中一个或多个文件。逐个核对权限和指纹。官方发布密钥指纹为 `ec1f2d68236007ed3487d7f1747ea0eb25190e2ee48e5789b6e88932e9a6f077`。
3. 需要校园连接时，打开「校园登录」登录相应服务。每个模块保留一个当前账号。升级前保留旧版备份，新应用需要重新登录。主导航支持在「自定义导航」中调整。

| 应用                            | 从哪里打开     | 需要的连接或操作                                                 |
| ------------------------------- | -------------- | ---------------------------------------------------------------- |
| [校园登录](apps/sjtu-campus)    | 应用           | 管理教务、研究生、课堂视频和云盘授权。与调用方须由同一发布者签名 |
| [课表](apps/sjtu-timetable)     | 主导航         | 校园登录，按身份读取课表                                         |
| [学业成绩](apps/sjtu-academics) | 本机 Agent     | 校园登录，仅提供 Skill 和 MCP                                    |
| [课堂视频](apps/sjtu-classroom) | 主导航         | 校园登录，支持视频、文稿、引用和下载                             |
| [Canvas](apps/sjtu-canvas)      | 主导航         | 单独登录，主动同步课程、文件和作业                               |
| [邮箱](apps/sjtu-mail)          | 主导航         | 配置邮箱，查看或撰写邮件                                         |
| [水源社区](apps/sjtu-shuiyuan)  | 主导航         | 在应用内登录                                                     |
| [选课社区](apps/sjtu-jcourse)   | 应用，可固定   | 课程与评价，部分功能使用校园登录                                 |
| [教务通知](apps/sjtu-jwc)       | 应用，可固定   | 阅读公开通知                                                     |
| [交大云盘](apps/sjtu-pan)       | 应用、项目菜单 | 通过校园登录授权。自动同步默认关闭，上传前核对覆盖范围           |

安装时默认允许本机 Agent 使用。通用会话只按需搜索技能和工具。工具返回的正文可能发送给当前模型服务。可以在「应用」中单独关闭 Agent 接入。远程项目不使用桌面的应用。

**只安装信任的代码。** 签名可核对来源和内容。本地后端和 MCP 进程拥有当前用户的文件和网络权限。关闭宿主授权不能阻止这些进程直接读写文件。卸载会移除应用和授权，保留其本机数据。换人使用电脑前先退出登录并妥善处理下载和备份。

## 自己开发

使用 Node.js 24。独立项目只需要 npm，无需克隆 Dela。

```sh
npx @dela-agent/create-app@latest my-notes
cd my-notes
npm install
npm run pack
```

在 `src/api.ts` 查看页面和后端的全部宿主 API。模板包含可编辑的速记页面、保存与读取操作、一个技能和可由 Agent 调用的 `read_note` 工具。将 `artifacts/` 下的包安装到桌面，保存一条速记，再让 Agent 读取。详见[应用开发说明](https://github.com/Chang-Yo/Dela/blob/v4/docs/apps.md)。

## 维护本仓库

按 `.node-version` 与 `package.json` 安装 Node.js 和 pnpm。应用直接从 npm 引用 `@dela-agent/sdk` 和 `@kynthos/ui`，离线验签使用 `@dela-agent/app-host`。

九个页面按组件子路径导入 Kynthos。`shared/theme.css` 统一页面颜色和控件样式，`shared/theme.ts` 跟随系统切换深浅色。单独调试一个页面时，在仓库根目录执行 `pnpm --filter @dela-apps/sjtu-classroom run build`，替换为相应的应用名即可。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm run pack
```

`pnpm check` 执行格式、静态检查、类型检查、单元测试和构建，再用临时密钥签名、检查页面包内的 `dist/kynthos-license.txt`、安装并离线列举 MCP 工具。`pnpm run pack` 用同一把本机开发密钥给所有包签名，产物在 `artifacts/`。请单独备份 `~/.dela-dev/keys/` 下的私钥。自行签名的包不能覆盖官方同名应用，也不能借用另一发布者的校园连接。

调试课堂视频可在构建后执行 `pnpm --filter @dela-apps/sjtu-classroom run dev --executable <Dela可执行文件>`。使用 Electron 源码调试时再传 `--app <已构建的桌面工程目录>`。请使用隔离的开发配置。

应用源码使用 [GPL-3.0-or-later](LICENSE)。第三方依赖遵循各自许可证。
