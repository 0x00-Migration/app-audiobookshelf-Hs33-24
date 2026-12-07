# Audiobookshelf for Dopame OS

这份移植将 Audiobookshelf v2.38.0 的 Nuxt 2 页面、Express 服务和 SQLite 书库放在同一个 Dopame OS 应用包中。应用首次打开时创建管理员。书库目录选择器中的 `.` 代表本应用的私有书库根目录。重开应用后，可使用创建的账号登录并查看原书库。

## 构建

目标系统为 Dopame OS Linux x86_64。构建使用 Bun 1.4.5、acdev 1.2.3、Git 和 patch。构建脚本优先使用 Node 24.22.3 及配套 npm 11.19.1，也可以从 Node 官方分发下载当前构建宿主对应的工具，并核对固定 SHA-256。首次安装需要能够下载锁定的公开构建依赖。

```sh
bun install --frozen-lockfile
acdev check --platform linux
acdev build
```

制品位于 `.acde/`。分发时保留目录结构和媒体工具的可执行位。前端使用上游锁文件，在临时副本内安装依赖并生成静态站。页面和路由编入同一份启动脚本，Dopame 窗口打开书库时即可取得所需代码。后端在构建副本中应用 `patches/` 下的适配，由 acdev 打包。Node、npm 和编译器只在构建时使用。

从 GitHub Actions 下载安装包时，选择对应提交的 `install-tar-<sha>` 产物，再解开其中的 `audiobookshelf-linux-x86_64.tar.gz`。内层 tar 保留 FFmpeg 和 FFprobe 的执行位。

## 改了什么

- `patches/client-folders.patch`：使用应用私有书库的目录选择器，适配宿主窗口的启动、资源加载和直接播放。
- `patches/client-request-errors.patch`：统一前端错误输出；保留状态码和可读提示，不把请求配置与凭据带到页面日志。
- `patches/server-runtime.patch`、`patches/server-private-library.patch`：适配应用同源后端及私有书库的初始化、上传和本地媒体读取。
- 播放进度由既有 SQLite 进度记录保存。会话代次、提交序号和进度版本单独约束写入，防止迟到的请求覆盖主动回拖、重置或删除。播放轨道权限随会话撤销，最后一次有效续期 90 秒后到期。
- MP3 提交到书库前会用包内 FFprobe 检查音频流。单文件最大 512 MiB，一次上传最多 512 个文件且请求总大小不超过 1 GiB。无法读取的 MP3 会在上传页提示。合集与初始成员一同保存，重复加入同一本书会保留原成员。
- `patches/database-*.patch`：把数据库运行迁到 Bun 内置 SQLite，保留上游模型与迁移顺序；调整备份和恢复以保护旧库。
- 不直接修改 `upstream/`。构建在副本应用补丁。

## 存储与通信

应用根据 `ACDE_APP_DATA` 建立 `config/`、`metadata/`、`library/`、`tmp/` 和 `backups/`。页面使用同源接口，通过宿主提供的本地通道访问后端。服务先提供页面。数据库仍在初始化时，状态接口返回 HTTP 503 和重试间隔，就绪后返回 HTTP 200。Sequelize 模型通过 Bun 的 SQLite 接口读写真实数据库。升级时从锁定的上游源文件生成迁移清单。随包提供的 Linux x86_64 FFmpeg 和 FFprobe 用于本地 MP3、封面与章节处理。[媒体来源及构建配置](vendor/ffmpeg/README.md)

### 运行依赖

- 随包：上游 Express 后端和 Nuxt 前端、SQLite 适配，以及由后端调用的 FFmpeg / FFprobe 5.1.10。媒体工具使用包内路径，不要求提前安装系统版。数据库在后端进程内使用 Bun 内置 SQLite，不连接外部数据库。应用页面通过同源 HTTP 访问后端，宿主将应用后端监听映射到应用私有 Unix 套接字。
- 现场安装服务：无。目标仍需受支持的 Dopame OS 运行时。

## 验证

`bun run test` 检查私有目录初始化、书库路径、SQLite 持久化与迁移。以下命令从打好的应用包启动服务，在临时数据目录验证页面、管理员登录、书库创建与重启后的读回。

```sh
python3 tests/m0-package-smoke.py .acde --bun "$(command -v bun)"
```

在目标 Linux x86_64 上用 `--sample /path/to/sample.mp3 --verify-book-writes`，再核对上传、扫描、音频区间读取、书名和作者修改、建合集加书、后端重启后读回。请用有权使用的 MP3；它不随安装包分发。包级脚本不代替桌面验收。

用超过 75 秒的授权 MP3，并加上 `--verify-m1 --verify-playback-order`，可检查错误密码、重复初始化、损坏 MP3、编辑后重扫、合集幂等与跨库拒绝，以及主动回拖、迟到写入、重启、重置和删除。

### 核心功能怎么验

1. 首次打开应用，在初始设置页创建管理员并登录。在书库设置中新建有声书库，选私有根 `.` 或其子目录。应看到新书库；重开后仍在。
2. 从上传页选中评测 MP3，上传后扫描书库。应看到真实书目；若样本带内嵌封面和章节，核对封面、章节名称与顺序。
3. 在书目详情播放 MP3，确认出声。在离结尾足够远的位置暂停，关闭应用窗口再打开，回到同一书目点播放。应从刚才保存的位置继续。
4. 编辑同一本书的标题和作者并保存。详情和书架应显示新值；重开后保留，原书仍是同一条记录。
5. 从同一本书的操作菜单新建合集并加入这本书。合集页应显示该书；重开后名称和成员仍在。

### 总管动作候选

用普通账号打开 Audiobookshelf，登录并导入有权使用的 MP3。以下用例需要原版 Dopame OS 的总管和系统审批。该候选的正式总管调用与桌面语义五项仍待实机验收。

| 动作 | 试用指令 | 预期结果 |
| --- | --- | --- |
| `find_books` | 找到书架里标题含「验收样本」的有声书。 | 只返回当前账号可见的有声书。重名时先列候选。 |
| `resume_book` | 从上次位置继续播放刚选的书。 | 播放器从保存的进度继续，返回确认后的播放秒数。 |
| `update_book_metadata` | 把这本书的标题改为「验收样本修订版」，作者改为「测试作者」。 | 根据系统提示决定是否批准。成功后在书目详情读回标题和作者。 |
| `create_collection_with_books` | 新建「验收合集」并加上刚选的书。 | 合集与所选成员一同保存，重开后可读回。 |

验拒绝路径时，在系统确认界面拒绝书目修改，然后回到详情核对原标题、作者。测试跨库合集时，使用两个书库的书目并检查新合集没有创建。

## 来源与许可

上游由 advplyr 和 Audiobookshelf 贡献者维护。仓库固定 v2.38.0，提交为 `1430c9fc642d586ff91c8d4cbed20aab2c47e473`。`upstream/` 保存原始快照，`upstream.lock.json` 记录每个文件的 SHA-256 和 Git 模式。根许可证和图标均来自该提交。本项目使用 Codex 辅助开发与测试。[上游 Audiobookshelf](https://github.com/advplyr/audiobookshelf/tree/1430c9fc642d586ff91c8d4cbed20aab2c47e473) · [GNU GPL v3](LICENSE)
