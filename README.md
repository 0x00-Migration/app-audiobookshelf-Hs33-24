# Audiobookshelf for Dopame OS

当前版本用于验证应用能否从 Dopame OS 宿主启动，并在宿主分配的数据目录下建立书库所需的目录结构。打开应用后，只有初始化成功才会出现“应用私有数据目录已就绪”。有声书界面、账号、导入、播放和合集仍在移植中。

## 来源

本仓库保留 advplyr 和 Audiobookshelf 贡献者的 v2.38.0 源码，固定提交为 `1430c9fc642d586ff91c8d4cbed20aab2c47e473`。源码位于 `upstream/`，文件摘要和 Git 模式列在 `upstream.lock.json`。根许可证与应用图标均取自该提交。宿主代码位于 `src/`，独立于上游快照。[上游 Audiobookshelf](https://github.com/advplyr/audiobookshelf/tree/1430c9fc642d586ff91c8d4cbed20aab2c47e473) · [GNU GPL v3](LICENSE)

## 构建与验证

使用 Bun 1.4.5 和 acdev 0.1.3，在仓库根目录按官方顺序运行：

```sh
bun install --frozen-lockfile
acdev check --platform linux
acdev build
```

冻结安装时会校验上游快照、许可证和图标。应用包输出到 `.acde/`。运行 `bun test tests/m0-data.test.js` 可在临时目录中验证首次创建、重复和并发初始化、旧文件保留、权限及路径冲突处理。

## 宿主入口

后端从 `ACDE_APP_DATA` 取得宿主分配的位置，准备 `config/`、`metadata/`、`library/`、`tmp/` 和 `backups/`。这五个子目录仅供当前用户访问。已有子目录的权限不符合要求时，初始化会停止，保留原有文件和权限。应用首页及同源 `GET /status` 仅报告宿主启动状态。后端使用 acdev 0.1.3 随包提供的预加载器，由宿主选择应用专用的本地传输方式。此阶段无需外部服务、管理员密码或媒体文件。

在 macOS ARM64 上，已通过上述三条构建命令，并用制品内的官方预加载器经 Unix 套接字访问首页和状态接口。再次启动同一制品后，首次启动留下的书库测试文件仍可读。干净 Dopame OS 桌面上的实际安装、书库操作和可听播放仍待验证。项目使用 Codex 辅助开发与测试。
