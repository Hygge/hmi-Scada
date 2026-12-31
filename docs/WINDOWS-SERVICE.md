# SCADA Server Windows 服务

## 从桌面版切换

1. 在原 Studio 导出需要迁移的工程包，另行备份工程库与历史数据。关闭两个桌面程序及旧采集进程，确认没有其他服务在连接同一组设备。
2. 在 Windows x64 上以管理员身份运行 `SCADA-Server-Setup.exe`。默认绑定 `127.0.0.1:8080`，服务名为 `ScadaServer`，显示名为 SCADA Server。安装完成后已启动。请勿并行运行旧版桌面内嵌引擎。
3. 管理员用提升权限的编辑器打开 `%ProgramFiles%\SCADA Server\private\server.json`，分别分配 `service-admin` 与 `service-operator` 的个人访问令牌。不要发送整份文件。需要多人使用时在 Studio 的用户与审计中为每人创建独立账号。
4. 启动新版 Studio 和 Runtime。发现已注册的服务时，默认连接本机 8080。若之前保存过其他服务器地址，在「切换服务」清空旧地址。旧客户端可手动连接 `http://127.0.0.1:8080`。也可在启动客户端前设置 `SCADA_DESKTOP_MODE=service`。已注册服务即使停止，两端也不会自动回退到内嵌引擎。
5. 新服务库首次启动包含模拟工程。用 Studio 导入工程包，核对设备地址、写权限、启动脚本和归档规则，校验后点击「启动」。工程包用于迁移配置，原有历史记录仍在旧数据目录。这里不自动迁移或启动用户的现场工程。

## 运行与验收

服务由 Windows 启动，不需要用户登录。启动时恢复保存为运行中的工程，先前停止的工程继续停止。配置校验失败的工程保持停止并写日志。服务重启会再次执行已启用的工程启动脚本，请核对脚本对现场设备的影响。服务退出不触发工程停止脚本。需要执行工程停止逻辑时，先在 Studio 手动停止该工程。

默认安装后，在管理员 PowerShell 运行随包的 `./Test-Service.ps1`，可检查自启、运行身份、端口归属和认证健康接口，并显示故障恢复策略。该脚本只读取状态。也可用下列命令单独查询、重启或停止服务。

```powershell
Get-CimInstance Win32_Service -Filter "Name='ScadaServer'" |
    Select-Object Name, State, StartMode, StartName, ProcessId
sc.exe qfailure ScadaServer
Get-Content "$env:ProgramFiles\SCADA Server\private\data\server.log" -Tail 30
Restart-Service -Name ScadaServer
Stop-Service -Name ScadaServer
Start-Service -Name ScadaServer
```

验收时选用模拟工程，打开归档测点历史，记录最新时间。关闭 Studio 和 Runtime，等待几个采样周期，重新打开查看关闭期间的记录。再重启服务，确认运行工程恢复采集、停止工程未启动。计划内重启 Windows 后检查启动类型为 Auto、状态为 Running，并确认登录前已有数据。

## 运维

- 服务运行账号为 `NT SERVICE\ScadaServer`。程序安装在 `%ProgramFiles%\SCADA Server`。私有目录中的 `server.json` 保存绑定地址和用户，服务账号对配置仅有读取权限。可选字段 `databaseUrl` 用于 PostgreSQL。默认 SQLite 文件、归档缓冲与日志位于 `private\data`。日志文件为 `server.log` 和 `server.log.1`，每份约 8 MiB。
- 使用绝对配置路径，服务不读取当前工作目录的 .env 文件。修改配置前先停服。变更端口后在两端配置新的服务地址。跨主机使用时建议保留回环监听，通过受控的 HTTPS 反向代理接入。
- 安装程序先启动并等待就绪，再配置开机自动启动和失败恢复。异常退出后依次等待 10、30、60 秒重试，后续维持 60 秒，失败计数在连续一天无故障后清零。正常停止时不会触发失败恢复。若无法启动，检查端口冲突、数据目录权限、账号冲突、数据库及 Windows 系统事件日志。
- 停服会等待本地历史队列提交和报警写入，有超时上限。突然断电仍可能丢失尚未提交的采样。目录锁只协调使用同一目录的新版本地引擎，多台主机或不同目录连接同一设备需单独协调。
- OPC UA 采集需要程序目录中的 `scada-opcua.exe`。客户端证书、服务器信任和受 Windows DPAPI 保护的凭据保存在 `private\data\opcua`。从桌面单机模式迁移后请在服务上重新建立信任并保存密码。远程配置请使用 HTTPS。
- 备份前停服，完整备份 `private` 并保护其中的凭据。升级前在 Windows 已安装的应用中卸载 SCADA Server。卸载会注销服务，保留私有目录，重装后复用配置和数据。若移除服务后继续使用客户端，请检查所连的数据库，默认可能恢复桌面单机模式。

## 从源码构建

使用 Rust、.NET 10 SDK 和 NSIS 3，在仓库根目录运行 `pnpm build:service`，或执行 `./deploy/windows/Build-Server.ps1 -MakeNSIS <makensis.exe 的路径>`。生成文件位于 `target/SCADA-Windows-x64/SCADA-Server-Setup.exe`。原命令 `pnpm build:server` 只编译服务器程序。排查故障时停服后可用 `scada-server.exe --config <server.json 的绝对路径>` 在前台运行同一引擎，按 Ctrl+C 正常退出。
