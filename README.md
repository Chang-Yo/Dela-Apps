# Dela Apps

面向 [Dela](https://github.com/Chang-Yo/Dela/pull/445) 的独立应用仓库。课堂视频（`sjtu.classroom`）要求支持 App API 1 和交大校园连接的 Dela v4 桌面版。旧版 Dela 无法安装这个包。

## 安装课堂视频

1. 在 [Releases](https://github.com/Chang-Yo/Dela-Apps/releases) 下载 `.delaapp`，到 Dela 的「应用」中点「从本地安装」。
2. 核对应用、版本、权限和发布密钥指纹。首次发布使用 `ec1f2d68236007ed3487d7f1747ea0eb25190e2ee48e5789b6e88932e9a6f077`。
3. 在 Dela 中连接校园账号，在「课堂视频」查看课程、节次、文稿和下载。可在「自定义导航」中调整入口，也能从「应用」打开。
4. 确认安装时默认允许本机 Agent 使用。通用会话按需搜索技能与工具，支持用“课堂回放”或“文稿”查找。只想看片时，在「应用」里关闭「允许 Agent 使用」。远程项目不接入本机校园账号。

**只安装信任的来源。** 签名验证文件和发布密钥是否匹配。应用后端是以本机用户身份运行的 Node 程序，能读写本机文件并联网。宿主的开关只约束宿主提供的接口。课堂应用使用宿主发起校园请求和媒体播放，导出时由用户选择目标。允许 Agent 读取文稿后，工具返回的内容可能会发给当前模型服务。

## 开发

使用 `.node-version` 和 `package.json` 指定的 Node、pnpm。在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm run pack
```

产物在 `apps/sjtu-classroom/artifacts/`。首次打包会在 `~/.dela-dev/keys/` 创建本机私钥。私钥应独立保管，不能提交。自行构建的包使用自己的签名，不能直接覆盖其他人签名的同名应用。CI 仅检查打包，不持有发布密钥。

调试已构建的应用可执行 `pnpm --filter @dela-apps/sjtu-classroom run dev --executable <Dela可执行文件>`。开发版 Electron 还要传入 `--app <已构建的Dela目录>`。开发配置位于应用目录的 `.dela-dev/profile`，需自行登录。测试使用虚构课程，无需真实校园账号。

- [应用清单](apps/sjtu-classroom/dela.app.json) 声明主导航、页面、Skill、MCP 和权限。
- [后端](apps/sjtu-classroom/src/server) 让页面与 MCP 共用课程与文稿处理逻辑。[页面](apps/sjtu-classroom/src/view) 通过 SDK 请求数据。
- [技能](apps/sjtu-classroom/skills/classroom/SKILL.md) 描述如何查课和引用时间点。入口只占用一个导航位置。
- [界面组件](packages/ui) 随本仓库维护。[SDK](vendor) 是从 Dela 的 `packages/sdk` 打出的版本化开发包，含声明文件、运行时代码和 CLI。构建不依赖相邻的 Dela 源码目录。

本仓库按 [GPL-3.0-or-later](LICENSE) 分发。其他组件的授权见 [LICENSES](LICENSES) 和应用包内的许可文件。
