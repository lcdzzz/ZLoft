# ZLoft 项目规范

> **作用域说明**：以下构建与打包规则仅适用于仓库维护者在本地修改、编译 ZLoft。若用户请求下载、安装或使用 ZLoft，请严格按 [README.md](README.md) 与 [docs/ai-assistant-guide.md](docs/ai-assistant-guide.md) 从 GitHub Releases 获取最新正式安装包，禁止克隆源码或从源码编译。

## 构建产物位置

- 每次打包/构建生成的 `ZLoft.app`，必须放在**项目根目录**（`./ZLoft.app`），不要放到桌面、`dist/` 或其他外部目录。并且给我一个复制就可以打开 zloft 的命令行
- **未经用户明确允许，严禁将 `ZLoft.app` 复制、移动或安装到 `/Applications` 或 `~/Applications` 目录。**
- 使用 `npm run desktop:build` 构建后，若产物生成在 `src-tauri/target/<debug|release>/bundle/macos/ZLoft.app`，需同步覆盖到项目根目录的 `./ZLoft.app`。
- 每次更新完，记得都要打包成 app 让我测试和使用

打开命令 `open ./ZLoft.app`。
