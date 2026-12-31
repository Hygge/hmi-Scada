# 快速启动

首次运行请在仓库根目录执行 `pnpm install`。登录方式见[登录与工程运行](GUIDE.md#登录与工程运行)。

## 模式 A：B/S Web 开发模式
```bash
# 1. 仅 PostgreSQL 模式需要启动 TimescaleDB 并配置 DATABASE_URL，单机 SQLite 可跳过
pnpm db:up

# 2. 启动 Rust 后端 (8080)
pnpm dev:server

# 3. 另开终端启动 React 前端 (5173)
pnpm dev:web
```
打开 `http://localhost:5173` 登录后体验内置双画面示范工程（**1# 智慧泵站工艺总览** ↔ **2# 实时报警与泵组详图**）。

## 模式 B · 独立桌面程序

| 程序 | 用途 | 开发启动 | 单独打包 |
| --- | --- | --- | --- |
| SCADA Studio | 工程管理、组态、设计器内预览 | `pnpm dev:studio` | `pnpm build:studio` |
| SCADA Runtime | 运行画面、设备操作、报警、趋势、全屏 | `pnpm dev:runtime` | `pnpm build:runtime` |

在仓库根目录运行。`pnpm check:desktop` 检查整个桌面工作区，`pnpm dev:desktop` 兼容原 Studio 启动方式，`pnpm build:desktop` 依次打包两个程序。开发模式分别使用 5173 和 5174 端口。若两者都以开发模式运行，先启动对应的开发服务器。

Windows 发布文件在 `apps/desktop/src-tauri/target/release` 下，安装包在其中的 `bundle` 目录。便携使用时将 `scada-studio.exe`、`scada-runtime.exe`、`scada-opcua.exe` 和 `OPC-LICENSE.txt` 放在同一目录。两个程序均可自行启动。Studio 的「独立监控」会查找同目录或相邻的 SCADA Runtime 安装目录，也可用 `SCADA_RUNTIME_EXE` 配置可信的可执行文件绝对路径。该按钮只传服务地址、工程和画面标识，不传登录令牌。Runtime 不含设计器前端资源。

在发布目录直接启动 Runtime 可选择工程、画面或全屏。省略工程时进入授权工程列表，省略画面时使用工程首页。

```powershell
.\scada-runtime.exe --project-id 00000000-0000-4000-8000-000000000001 --screen-id 00000000-0000-4000-8000-000000000101 --fullscreen
```

### Runtime 纯展示与轮播

操作员界面默认等比适配窗口，点击缩放比例可切换原尺寸。点击「纯展示」隐藏工程工具栏，控制控件改为只读状态显示。移动鼠标、轻触屏幕或使用右上角「展示设置」唤出控制栏。全屏可单独切换。使用左右方向键翻页，点击「退出展示」或按 Esc 返回操作员界面。浏览器全屏时首次 Esc 可能先退出全屏。

有两张或更多授权画面时，可选择 5、10、15、30、60、120 或 300 秒并点击「开始轮播」。默认不轮播。按画面列表顺序循环，手动切页重新计时。工程停止、连接不可用、存在活动且未确认的严重报警时暂停轮播，条件解除后从当前页重新计时。展示模式禁用画布交互，退出后仍按登录身份授权。公共屏幕建议使用只读账号。

以下示例让独立 Runtime 启动后展示示范工程，每 15 秒切页。登录要求保持不变。

```powershell
.\scada-runtime.exe --project-id 00000000-0000-4000-8000-000000000001 --fullscreen --display --interval 15
```

Web 端使用 `/runtime.html?projectId=00000000-0000-4000-8000-000000000001&display=1&interval=15`。省略间隔或使用不支持的间隔时保持单页。独立 Runtime 会把当前画面、展示开关和启用的轮播间隔写入地址栏，方便收藏。

连接每 5 秒检查一次。连续至少 15 秒没有有效消息、首次同步超过 20 秒或明确断开时，客户端重连并重新订阅。等待同步期间禁止设备写入，画布标明数据中断。展示栏的「最近有效采样」取当前画面相关测点中最近的有效时间。单点失效检测仍需按采集周期配置[变量有效期](ENGINEERING.md)，连接在线不能保证所有现场数据都有效。

**本机模式**默认共用原 Studio 数据目录（Windows 下为 `%LOCALAPPDATA%\com.scada.studio`）。如使用 `SCADA_DATA_DIR`，请为两个程序设置同一绝对路径。两端的存储配置、账号和绑定地址需一致。任一程序先启动均可，最后一个本机客户端退出时，后台采集引擎也会退出。设置了 `SCADA_USERS` 或 `SCADA_LOCAL_ADMIN` 时需要各自登录，权限由账号决定。未配置账号时自动登录仅适合可信单机环境。

**远程模式**在启动前设置 `SCADA_DESKTOP_MODE=remote`，通过登录页「切换服务」配置中心服务器。远程模式不启动本地采集。需要全天候采集时，单独部署 `scada-server` 并让两端连接它。升级前先关闭旧版单机程序，避免新旧程序或独立服务重复连接同一套设备。

## 模式 C · SCADA Server Windows 服务

需要开机自动采集时，按 [Windows 服务部署与迁移](WINDOWS-SERVICE.md) 安装 SCADA Server。新版 Studio 与 Runtime 默认识别同机服务。服务独立使用私有数据库和固定账号，桌面端全部退出后仍运行。启动时恢复原先运行的工程。Windows 安装包构建命令为 `pnpm build:service`。
