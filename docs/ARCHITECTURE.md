# SCADA Web 组态系统架构设计文档

## 1. 系统分层与双形态设计 (B/S + Tauri 2)

- **统一通信协议**：前后端所有业务与实时数据均走 `HTTP REST + WebSocket`，保证前端 99% 代码在浏览器（B/S）和 Tauri 2 桌面端完全一致。
- **平台适配边界**：前端通过 `apps/web/src/platform/adapter.ts` 封装环境探测 (`window.__TAURI_INTERNALS__`)、服务端地址解析与本地文件导出。
- **桌面程序**分别打包为 `com.scada.studio` 与 `com.scada.runtime`，共享 `apps/desktop/src-tauri/shell`。Runtime 仅嵌入 `dist-runtime`，通过 `runtime.html` 加载自己的画面会话。Studio 可启动同服务的 Runtime，两个 WebView 各自鉴权。
- **本机引擎**由第一个客户端以后台子进程方式启动，默认绑定 `127.0.0.1:0`。同一数据目录的 `.desktop` 下，启动锁串行化客户端接入与停机，引擎独占锁在初始化存储和驱动前取得，客户端共享锁随进程退出释放。最后一个客户端退出后引擎清理临时会话并停止。Windows 临时会话使用当前用户的 DPAPI 保护，Unix 使用仅文件所有者可读写的权限。请将数据目录置于当前用户的私有目录，勿复制运行中的会话文件。
- **Windows 服务**通过 SCM 以 ScadaServer 的身份运行，使用单独的固定配置、数据目录和账号。启动时先取得引擎锁，端口绑定、工程和驱动初始化成功后才报告就绪。停机时停止接入，结束采样，等待本地归档队列和报警提交。已注册服务的桌面端默认连接 127.0.0.1:8080。
- **远程客户端**直接连接中心服务器，不占用本机引擎。引擎锁协调同一数据目录的新版桌面端、独立服务和控制台进程。其他目录、其他电脑和旧版本需单独协调。

## 2. 工程运行和通信协议

`ProjectRuntimeManager` 按工程 UUID 维护实时库、报警引擎、驱动任务、系统时钟和版本通知，所有工程共用一个按工程分区的归档服务。进程启动时按数据库的 `status` 恢复运行中的工程。工程内配置变更串行执行，反控在工程读锁内执行，等待驱动响应最多 5 秒。超时表示结果未知，控制端应核对现场反馈。停止或替换驱动时先取消任务并等待退出，然后注销写通道并清理快照。不同工程可以使用同名的设备、变量和报警规则。当前 `shared` 变量限工程内共享。

REST 使用 `Authorization: Bearer <会话令牌或个人令牌>`。访问 `GET /api/session` 获取当前身份和授权范围，`GET /api/projects` 仅列出有权访问的工程。工程资源按路径定位，其他业务端点（设备、变量、画面、历史、报警、审计）都需要 `?projectId=<工程 UUID>`。请求体中的工程 ID 必须和该范围一致。服务端用已认证身份登记操作人。

| 接口 | 作用 |
| --- | --- |
| POST /api/projects/{id}/start | 校验配置并启动，重复调用保持运行 |
| POST /api/projects/{id}/stop | 停止采集和反控，保留工程定义和报警 |
| POST /api/projects/{id}/reload | 对运行中的工程重新启动全部驱动 |
| POST /api/history/query?projectId={id} | 只读，多变量历史趋势和区间统计 |
| POST /api/history/export?projectId={id} | 只读，按变量与时间顺序流式导出原始 CSV |
| GET /api/archive/status?projectId={id} | 查询工程补传进度、磁盘和清理状态，需有该工程的访问权限 |
| POST /api/archive/retry?projectId={id} | 管理员解除当前退避等待，成功返回 204，操作会记入审计 |
| POST /api/tags/inspect?projectId={id} | 合并 tags 和 removed 草稿，返回工程 revision、地址冲突、ids 的引用及下游计算点。deleting 为 true 时排除同批删除者之间的引用 |
| POST /api/tags/rename?projectId={id} | 提交 old、new、revision。锁定工程，校验引用并备份，事务写入配置和保持值，刷新运行任务 |
| POST /api/tags/group?projectId={id} | 提交 device、old、new、members。检查组内成员，new 为空时解散变量组 |
| PUT /api/tags/batch?projectId={id} | 先校验整批点表，可携带预览得到的 revision，保存后重建受影响的驱动 |

WebSocket 在 `/ws` 建立连接后 5 秒内发送认证首帧。每个连接只服务一个工程，切换时重建连接。令牌不放在 URL 中。

```json
{"op":"auth","projectId":"00000000-0000-4000-8000-000000000001","token":"<个人令牌>"}
```

收到 `{"op":"ready"}` 后可订阅变量。

```json
{"op":"subscribe","tagIds":["PUMP01.RUN","PIPE.PRESSURE"]}
{"op":"unsubscribe","tagIds":["PUMP01.RUN"]}
{"op":"ping"}
```

服务端以 `snapshot`、`batch` 发送点值，`alarm_update` 推送本工程报警。收到 `refresh` 后重新拉取工程状态、元数据、实时快照与报警；收到 `project_deleted` 后退出工程。重连时重新认证、恢复订阅并拉取最新状态。

### 工程包和版本控制

以下接口使用工程管理员身份，路径中的 `{id}` 为工程 UUID。导入需要有新建工程权限。工程与版本不跨工程授权。

| 接口 | 行为 |
| --- | --- |
| GET /api/projects/{id}/package | 导出已保存的配置，格式版本为 1 |
| POST /api/projects/import | 提交 package、preview 和可选的 name。预览返回校验报告，正式导入重新校验并创建独立的停机工程 |
| POST /api/projects/{id}/validate | 提交空对象检查已保存配置，可提交 screen 替换同 ID 画面做草稿检查，不写入工程 |
| GET /api/projects/{id}/versions | 按时间倒序返回版本元数据。附加 `?overview=true` 时返回 versions、revision 和 running |
| POST /api/projects/{id}/versions | 提交 kind、note 和发布时的 expectedRevision。manual 保存草稿，release 校验并分配本工程的发布序号 |
| GET /api/projects/{id}/versions/{version} | 获取指定 UUID 的快照，支持对比和导出 |
| POST /api/projects/{id}/versions/{version}/restore | 停机回滚。查询参数 expectedRevision 指向操作者核对过的当前配置 |
| GET /api/audits?projectId={id}&versionId={version} | 查询此次版本或回滚前备份关联的操作。导出使用相同筛选参数 |

**导入边界**　请求上限 64 MiB，包含 JSON 包装。工程包包含 project、screens、devices、tags、alarmRules。导入重建工程和画面 UUID 并改写首页、跳转与弹窗引用，保留工程内的设备、变量、规则 ID。配置含脚本与设备连接参数，请核对来源和现场目标后再启用。旧版只包含工程与画面的文件缺少完整点表，需要重新导出。实时样本、设备命令、报警事件、临时抑制、账号、审计及版本历史均不随工程包导入。

**发布与并发**　发布和回滚都需要按[二次确认](#二次确认)协议提交。管理页发布前调用 validate 并提交报告中的 revision。回滚时提交版本列表加载时的 revision。接口兼容未传 expectedRevision 的旧调用方，此时只校验操作执行时的配置，不检测客户端预览后是否发生变化。传入后，服务端在工程写锁内复核配置，若不匹配则返回 409。配置摘要排除启停状态及工程、画面保存时间。发布序号从 V1 递增，版本 UUID 用于精确寻址。发布保存可复现的配置快照，不切换驱动运行状态。手动版本可保存未通过校验的配置，回滚前仍必须通过当前校验。

**备份和回滚**　每次服务启动后，在首次编辑已存配置前备份，之后以 15 分钟为最短间隔，下一次编辑时再备份。每个工程保留最近 10 份自动备份。回滚前独立保存一份当前配置，不受此间隔和数量限制。SQLite 和 PostgreSQL 通过事务替换工程及所属配置，提交后同步运行管理器、报警规则和历史策略。写入失败时原配置保持不变，已保存的回滚前备份可继续查阅。版本表与工程同库，删除工程会级联删除版本。回滚不会恢复已经清理的历史，也不能撤回现场指令。

**追溯**　版本记录包括作者、时间、说明、配置摘要及发布序号。触发自动备份的编辑操作携带 backupVersionId，成功回滚关联目标 versionId、backupVersionId 和前后配置摘要。查询和 CSV 导出均可按版本 UUID 过滤。快照读取记录用于追溯查看、对比和下载请求，不代表浏览器已保存文件。审计与业务分别提交。

### 授权与审计接口

#### 账号与权限

`GET /api/session` 返回账号、角色、授权工程及变量范围。服务端从 Bearer 令牌确定操作者，不接受客户端指定审计身份。环境配置账号与动态账号在启动时合并，名称或令牌冲突时启动失败。创建账号时可设置密码，未提供时签发个人令牌，个人令牌只显示一次。数据库保存个人令牌摘要、密码随机盐及 PBKDF2-HMAC-SHA256 校验值（600000 次迭代）。密码、校验值及令牌摘要不会返回给管理界面。角色记录复用 security_accounts 表，使用 role: 前缀加角色名作为主键。账号名禁止冒号。

| 会话接口 | 行为 |
| --- | --- |
| POST /api/session/login | 提交 username、password，成功返回 token 和 expiresIn（秒），支持受管账号及启用的本机开发管理员 |
| GET /api/session | 返回当前账号及权限，包括 customRoles、permissions、hasPassword |
| POST /api/session/change-password | 提交 currentPassword 和 password，修改本人密码，撤销旧会话及个人令牌 |
| POST /api/session/logout | 注销当前密码会话，返回 204，个人令牌需另行撤销 |

密码会话仅在当前进程有效，有效期 8 小时，浏览器在 sessionStorage 保存限时令牌。WebSocket 首帧使用相同的 Bearer 凭据。远程服务应在 TLS 终结代理后部署。旧的 /api/session/password 仅用于本机开发登录。

| 接口 | 行为 |
| --- | --- |
| GET /api/security/users | 列出账号及权限，不返回令牌或摘要 |
| POST /api/security/users | 创建账号，提交 name、policy 和可选 password |
| PUT /api/security/users/{name} | 提交完整 policy，含启停状态 |
| POST /api/security/users/{name}/rotate | 生成新令牌，吊销旧令牌 |
| DELETE /api/security/users/{name} | 删除账号，保留审计记录 |
| POST /api/security/users/{name}/password | 提交 password 设置或重置用户密码 |
| POST /api/security/users/{name}/revoke | 撤销密码会话及个人令牌 |
| GET /api/security/roles | 查询自定义角色 |
| POST /api/security/roles | 提交 name、description、permissions 创建角色 |
| PUT /api/security/roles/{name} | 提交完整角色，名称不可变 |
| DELETE /api/security/roles/{name} | 仅可删除未分配的角色 |

policy 支持 displayName、department、customRoles（角色名数组）。自定义角色可选权限为 acknowledge（确认报警）、write（变量写入）、recipe（配方下发，另需 write 和点位授权）、lifecycle（启停及重载）、export（工程包导出）、screens（画面增删改）、alarmRules（规则维护和抑制）。权限与基础角色合并，使用查看员作为基础角色可逐项授权。账号与角色的变更请求遵循下文二次确认流程。

所有 `/api/security/` 接口仅开放给未限制工程和变量范围的管理员。以下示例只允许操作员写入指定工程的一个变量。

```json
{
  "name": "shift01",
  "policy": {
    "role": "operator",
    "enabled": true,
    "allProjects": false,
    "projects": ["00000000-0000-4000-8000-000000000001"],
    "allWrites": false,
    "projectWrites": {"00000000-0000-4000-8000-000000000001": ["MEM.AUTO_MODE"]}
  }
}
```

allProjects 为 true 时 projects 须为空。allWrites 为 true 时 projectWrites 须为空。未获得 write 的账号不能配置写入范围。授权使用工程 UUID 和变量 ID，变量重新绑定物理地址或复用 ID 时应重新核对权限。账号更新串行提交，成功后替换服务进程的权限快照，当前账号不可通过界面修改自身权限。账号变更会关闭受影响的 WebSocket（4003）。单个服务进程维护权限缓存和确认凭据，不支持多进程共享数据库时自动同步授权。

#### 画面与图元授权

角色的 screenAccess 按工程 UUID、画面 UUID 两级索引，画面下的 nodes 按图元 ID 指定例外。defaultAccess 及图元例外可取 hidden、view、operate。以下配置使一个工程只能访问一个画面，画面默认只读。

```json
{
  "name": "night",
  "description": "夜班",
  "permissions": ["write", "acknowledge"],
  "screenAccess": {
    "00000000-0000-4000-8000-000000000001": {
      "00000000-0000-4000-8000-000000000002": {
        "defaultAccess": "view",
        "nodes": {"pump1": "operate", "maintenance": "hidden", "alarms": "operate"}
      }
    }
  }
}
```

- 以上 ID 为示例，保存时会校验工程、画面和图元的归属。PUT 未提交 screenAccess 时保留原配置，提交空对象清除该角色全部画面限制。工程对应空对象表示该角色在此工程不授权任何画面。只合并对当前工程有显式配置的角色。全局安全管理员豁免。
- GET /api/session 返回 restrictedProjects。受限工程的 GET /api/screens 和 GET /api/screens/{id} 由服务端过滤，越权详情请求返回 403。只读图元包含 runtimeReadOnly=true，不返回点击事件。画面编辑、版本和工程包接口不提供部分内容的写回或完整备份。
- 受限工程调用 POST /api/tags/{id}/write 和 POST /api/alarms/{id}/ack 时，除 projectId 外还要在查询串中传入 screenId 和 nodeId。图元 ID 需要 URL 编码。二次确认必须复用原始 URI。后端根据已保存的画面检查操作级别、控件类型和写入目标，设备实例按模板字段和实例覆盖映射解析。无来源或未经授权的操作返回 403。
- 该权限不改变工程数据读取范围。配方和后台自动化继续执行各自的授权校验。

#### 二次确认

1. 发送原请求。身份、角色、工程范围、变量授权检查通过后，需要确认的操作返回 HTTP 428，响应含 confirmation 和 expiresIn。此时尚未执行操作。
2. 向操作者展示目标和具体变更。确认后在 60 秒内使用相同身份、HTTP 方法、请求 URI（含查询参数）、原始请求体再发一次，增加请求头 `X-Scada-Confirm: <confirmation>`。凭据绑定账号权限版本，内容变更、重放或过期返回 409。权限被撤销时会返回 401 或 403。取消时放弃凭据即可。
3. 服务器和客户端都会检查权限。关键写入仍须满足测点可写标记、类型、范围和工程运行条件。二次确认用于防误操作。持有有效令牌的 API 客户端也能完成两步请求。

#### 审计查询

- `GET /api/audits?projectId=<UUID>` 读取授权工程的记录，`GET /api/security/audits` 读取系统级操作，包括登录校验、账号变更。相应路径追加 `/export` 获取带 UTF-8 BOM 的 CSV。系统记录不与各工程记录混合。
- start、end 为 RFC 3339 时间，包含两端。operator、action 为精确匹配，target 为目标路径片段，success 为 true 或 false。保留 ruleId 和 eventId 关联查询。记录按 ID 倒序，limit 默认 100，上限 500。使用当前页最后一条 ID 作为 beforeId 翻页。导出忽略分页参数，每批读取 250 行。文本字段按 CSV 规范转义并防护表格公式。
- 记录认证操作人、角色、目标、是否完成确认、操作结果和相关业务信息。账号编辑记录变更前后的权限，登录校验失败不保存凭据。导出审计记录响应建立时的状态，无法证明客户端完成了文件保存。审计与业务分开提交，审计写入失败记入服务日志。内存模式仅保留最近 500 条审计。

### 实时处理

每次采样更新快照并同步评估该点关联的报警规则。非通信报警在质量异常时保留已有报警并取消待触发的计时。报警恢复使用规则滞回，延时计时每 100 ms 检查一次。报警确认按事件 UUID 操作，恢复未确认的旧事件不会移除同一规则的新报警。启动时恢复已持久化的未闭合报警。

画面推送以最近一次上报值计算死区，每 150 ms 合并同一测点的最新值。点表 archive 是历史归档总开关。工程的 historyGroups 决定周期、变化或定时触发、布尔条件和采样压缩，独立于画面上报。

### 变量依赖与计算

- `internal` 和 `shared` 在工程内独立保存。启用 `retain` 后，写入先校验权限、类型和范围，再串行持久化，成功后才更新实时库。启动时优先恢复有效保持值，其次取 `initialValue`。两者都不存在时等待首次写入。计算变量只读，启动后从输入重算。
- 点表保存和工程校验时解析 `expression`，按输入 ID 去重，检查引用与类型。拓扑排序后若仍有未处理节点，沿剩余依赖查找闭环，只报告闭环本身。运行中按反向索引标记变更点的下游，每批按拓扑顺序最多计算一次。输入未超过推送死区也会触发计算。
- `GET /api/tags/{id}/dependencies?projectId=…` 查询已保存的依赖图。返回直接输入 `inputs`、包含目标的上游公式计算顺序 `order` 和按拓扑顺序去重的下游计算变量 `affected`。非计算变量只返回下游列表，其他两项为空数组。画面、脚本、历史组等使用位置由同路径下的 `references` 查询。
- `POST /api/calculations/preview?projectId=…` 接收目标 `id`、草稿 `tags` 和删除列表 `removed`。在配置副本上编译，按同一采集批次边界读取所需源点，复用运行时的求值与类型转换。返回依赖图、`tagId`、`ts`、`value`、`quality` 和诊断 `message`。配置错误返回 HTTP 400，正常编译后遇到缺样、除零或越界则在结果中报告质量和原因。试算不会改变工程配置或实时快照。

### 配方执行与回读

工程设置 `recipes` 保存配方及模板，`recipeVersions` 保存服务端分配的快照 ID、版本号、保存人和时间。两者随工程包迁移。历史快照允许保留已删除的变量名，重新保存时按现行点表校验。编辑时提交上次读取的版本列表，防止并发覆盖。

下列接口均带 `projectId` 查询参数。

| 请求 | 用途 |
| --- | --- |
| `GET /api/recipes/{id}/preview` | 校验已保存的非空配方，返回版本、运行配置代次、原值、初始反馈和目标值 |
| `POST /api/recipes/runs` | 复核权限与配置，提交 `recipeId`、`versionId`、`epoch`、唯一 UUID `requestId` 及 `action`。可选操作为 `apply`、`retry`、`restore`，后两者须附 `sourceId`。通过二次确认后返回 202，批次 ID 等于请求 ID |
| `GET /api/recipes/runs` | 返回当前代次与最近批次，按提交时间倒序。请求去重限于保留中的批次 |

每工程同时执行一批，执行中保留全部写入目标，拦截其他常规写入及脚本写入。每次尝试重新检查运行状态、账号授权与原值。外部点等待驱动应答后的新采样，内部点读取本次写入后的实时值。仅接受良好质量，浮点值按绝对容差比较。超时可设为 100–30000 ms。明确未送达、设备明确拒绝或回读不符时可按配置退避重试 0–3 次。超时无新反馈或通信结果未知时禁止直接重试或恢复。多点写入没有跨设备事务保证。

未通过的批次关联报警事件。审计动作 `recipe_submit`、`recipe_item`、`recipe_result` 可通过 `runId` 关联。重试和恢复保留 `sourceId`。脚本事件以批次最终状态为准。

### 脚本执行与调度

工程设置 `scripts` 保存脚本 ID、名称、源码、`trigger`、`enabled`、`intervalMs`、`timeoutMs`、`readTags`、`writeTags` 等字段。服务端核对启用者身份并填写 `owner`。新建或修改自动任务需要确认，调度时按账号名查当前授权，提交写入前复查账号版本。导入、回滚会清除自动运行授权。配置无效时禁止启用。

| 触发方式 | 行为与 scada.event |
| --- | --- |
| `manual` | 只允许手动调用 |
| `recipe` | 配方执行结束，可选 `recipeId` 过滤。事件含 `recipeId`、`name`、`version`、`runId`、`action`、`status` 和 `alarmId` |
| `start` / `stop` | 启动完成初始化后、停止清除快照前按配置顺序运行。服务异常退出无法保证停止脚本执行 |
| `interval` | 单调时钟调度，100–86400000 ms，错过的时隙只计数 |
| `change` | 按 `tagId` 订阅首次样本、数值或质量变化，独立于显示死区。事件含 `previous` 和 `point` |
| `alarm` | 按可选 `ruleId` 和 `alarmState` 筛选可读的报警事件，事件含 `alarm` 和 `tagId` |

每个工程最多 128 个脚本。自动任务在工程内串行执行，更新配置会替换调度任务。事件流有界，单个事件脚本每秒最多执行 20 次，超出计入跳过。每次执行创建独立 QuickJS 运行时，在阻塞线程池执行，最多 4 个并发执行槽位。脚本代码上限 64 KiB，堆上限 16 MiB，栈上限 256 KiB，默认超时 1000 ms，可设 20–5000 ms。启动、停止各阶段的配置超时总和分别不得超过 10 秒。宿主通过中断回调和异步超时限制执行，脚本不能直接访问设备。未显式等待的后台异步工作不会跨次保留。

- `POST /api/automation/debug?projectId=…` 提交脚本草稿，可附带 `sample` 对象作为调试事件。返回 `success`、`error`、`lines`、`writes`、`applied` 和 `elapsedMs`。调试不提交写入。
- `POST /api/automation/run?projectId=…` 对运行中的工程实际执行，沿用二次确认机制。脚本运行错误通过响应中的 `success=false` 表示。写入顺序与脚本调用顺序一致，超时不会自动重发设备命令。
- `GET /api/automation/status?projectId=…` 返回当前调度状态、任务统计、丢失事件数和最近执行记录，仅工程管理员可读取。
- 每次最多 1024 次宿主调用、32 次写入、4 次查询。单次历史查询最多 1440 分钟、120 条，审计查询限本工程且需要全工程读取权限，最多 100 条。脚本读取同次已暂存的点时会得到拟写值。实际写入复用实时库类型、范围、只读和断电保持校验。

### 报警接口和统计口径

以下接口均须指定 `projectId`。有该工程访问权限的账号可查询，操作员和管理员可确认，只有管理员能维护和抑制规则。

| 接口 | 行为 |
| --- | --- |
| GET /api/alarm-rules | 本工程规则，生效中的抑制包含操作人、原因、开始与截止时间 |
| POST /api/alarm-rules | 新增或更新规则，delaySecs 为 0–86400 的整数，deadband 非负，eq_bool 的 threshold 为 0 或 1，comm_bad 判断 Bad 质量 |
| DELETE /api/alarm-rules/{id} | 结束当前报警并保留历史及待确认记录 |
| POST /api/alarm-rules/{id}/suppress | 提交 durationSecs（1–86400）和 reason（去掉首尾空格后 1–500 字），抑制期间禁止再次抑制 |
| POST /api/alarm-rules/{id}/release | 提前解除当前抑制 |
| POST /api/alarms/{id}/ack | 按事件 UUID 确认，可提交 note（最多 500 字），保留首次确认的身份、时间和说明 |
| GET /api/alarms/history | 按触发时间倒序分页并返回整个筛选范围的 stats |
| GET /api/audits | 按 eventId 查确认记录，按 ruleId 查规则及相关事件操作。两个条件同时提供时返回指定事件操作和规则操作，排除其他事件的确认 |

- 高限触发后将判定阈值下移 deadband，低限则上移。沿用原始比较符，故 gt 在等于恢复阈值时结束，gte 要低于恢复阈值才结束。开关量和通信中断不使用死区。抑制取消待触发计时，仍评估已触发事件的恢复条件。到期后即使没有变化上报，也会在工程运行时用抑制期间保留的最新样本重新判断。到期时间保存在抑制审计中，自动到期不产生手工解除记录。
- 查询参数 start、end 为 RFC 3339 时间，按触发时间包含两端，默认截至当前时间的 7 天。可叠加 severity、state、tagId、ruleId 和 keyword。关键词匹配事件 ID、规则 ID 或名称、测点、消息和确认人。page 从 1 开始，pageSize 默认为 50，上限 200。
- 服务端按工程、触发时间索引读取记录，逐条过滤和统计，仅返回请求页。total 为匹配总数，active 为尚未结束数，unacked 包括已结束但待确认的事件。severity、states 为各级别和状态计数。avgAckSecs 仅计已确认事件，avgDurationSecs 仅计已结束事件，空集为 null。topRules 按次数返回前 5 个规则 ID 及次数。历史显示事件当前状态，筛选截止时间不会回放当时状态。
- detail.rule 保存触发时的配置，detail.clearReason 区分 recovered、rule_changed、disabled 和 deleted。规则变更落库后若进程中断，启动时会对照快照补记旧事件的结束，时间取启动检查时刻。成功的规则保存审计含变更前后配置。确认及抑制的人员取自认证上下文。
- 每个工程按事件 ID 保留最新待写状态，串行写库，失败后每秒重试。确认、规则操作和历史查询会尝试刷写并上报错误。报警待写队列仅在内存中，写库失败期间进程退出可能丢失未提交变更。审计与业务操作分开提交，审计写入失败会记服务日志。两者都不使用历史采样的 SQLite 补传队列。

### 多输入报警与事件快照

- 四限条件为 `high_high`、`high`、`low`、`low_low`。位条件为 `bit`，`bitIndex` 从零计，`threshold` 为 0 或 1。变化率使用 `rate_rise`、`rate_fall`、`rate_change`，单位为工程量每秒。
- 数值条件支持 `thresholdTagId`。设置后使用该测点的实时工程值，固定阈值置空。规则支持 `inhibitTagId`，仅质量正常的布尔真值会抑制新事件。两个引用均参与类型校验、交叉引用和删除保护。PostgreSQL 迁移 `0012_alarm_logic.sql` 增加 JSONB 配置列，旧规则缺省为无引用。
- 实时库在同一批次的源变量和计算变量全部就绪后通知报警引擎。引擎按监控变量、动态阈值和抑制变量建立反向索引，使用未经过上报死区筛选的样本，每批每条受影响规则判断一次。无效阈值不清除已触发事件。变化率使用实际采样时间差，非正时间差和坏质量不会产生有效速率。
- 事件 `detail.effectiveThreshold` 记录触发时生效的阈值。位报警和变化率的 `triggerValue` 分别为位值和带符号速率，`detail.sourceValue` 记录对应的原始字或工程值。追溯使用事件快照。

### 报警组策略与统计

- `settings.alarmGroups[].policy` 持久化 `stormEnabled`、`windowSecs`、`stormCount`、`minSeverity`、`popup`、`sound` 和 `cooldownSecs`。父组包含下级成员，同一测点在一个组中只索引一次。
- `POST /api/alarm-groups/suppression` 接受 `action` 和 `groupId`。操作 `suppress` 另传 `reason` 和 `durationSecs`，`release` 用于提前解除。接口沿用工程授权、管理员身份、二次确认和审计。临时状态由服务端管理，普通工程更新不能直接写入 `settings.alarmGroupHolds`。引擎按测点合并各组最晚到期时间。
- Server 为每组保留最近 N 条触发时刻，判断区间为 (t − W, t]。首次越过阈值时，将组 ID 写到事件 `detail.groupNotice.stormStarts`。重启从报警历史重建当前窗口和限频时间，不重发通知。事件快照中记录通知决策，不能据此断定客户端已实际播放。
- `GET /api/alarm-groups/storms` 返回活跃组 ID 和预计退出时间。新增触发通过既有 WebSocket 报警事件更新 `stormUntil`。客户端只对当前连接的新事件发出声音或弹窗。风暴提示独立于声音和普通弹窗开关。
- `GET /api/alarm-groups/analysis?projectId=…&hours=24` 支持 1–744 小时，按触发时间倒序读取历史，返回 `all`、`groups`、`storms`、`start` 和 `end`。组内按当前成员聚合，峰值使用移动窗口，频次分布为 24 段，按次数降序返回最多 10 条高频规则。

## 3. 协议驱动地址规范 (`scada-driver`)

### 变量换算与量程

`TagDefinition.numeric` 可选，包含 `decimals`、`readMin`、`readMax` 和 `scale`。旧工程缺少该字段时继续直接使用原始值。SQLite 随变量定义序列化，PostgreSQL 通过迁移 `0011_numeric_config.sql` 增加 JSONB 配置列。

- 驱动上报原始类型，由实时库在死区判断和下游分发前执行 `engineering_sample`。线性换算为 `engMin + (raw - rawMin) / (rawMax - rawMin) × (engMax - engMin)`。换算时实时点的 `rawValue` 保留原值，`value` 为浮点工程值。读取越界会改变质量，质量变化绕过死区。历史库继续记录工程值和质量。
- 上层读写、脚本和配方使用工程单位。实时库通过 `raw_command` 校验可写范围并在入驱动队列时反向换算。整型按最近刻度取整，恰好半格时向远离零的方向取整，回算后越界则拒绝。
- `decimals` 只影响显示。写入限制沿用 `minValue` 和 `maxValue`。界面试算不发送控制指令，服务端独立校验配置及写入请求。

### 设备通信诊断

- 每个驱动通过 watch 发布最新统计，通过独立的状态变化通知交给服务端监视任务。重试等待期间维持离线状态。离线延时采用单调时钟，不依赖浏览器轮询。使用设备配置中的 `config.offlineAlarm` 保存 `enabled`、`delaySecs` 和 `severity`。
- 设备报警使用独立的 `device-offline/{deviceId}` 事件来源，复用现有的报警确认、生命周期持久化及推送。连接事件使用工程审计的 `device_connection` 动作，不保存 MQTT 消息正文。
- 查询工程全部状态使用 `GET /api/device-diagnostics`，查询单台设备使用 `GET /api/devices/{id}/diagnostics`。`GET /api/device-events` 支持可选的 `deviceId`、`start`、`end` 和 `beforeId`。修改策略使用 `PUT /api/devices/{id}/offline-alarm`，需要工程管理权限和二次确认。所有接口均需传入 `projectId`。
- 诊断计数属于当前驱动会话，历史日志和报警由工程存储管理。连接日志沿用审计直写策略，数据库写失败时在服务端报错，不进入采样补传队列。

### 内置驱动注册与生命周期

scada-driver 的 DRIVERS 注册表提供协议 ID、名称、协议族、传输类型、默认端口、校验函数和驱动构造函数。Server 使用同一注册表校验工程与启动采集。驱动实现 ProtocolDriver，接收通道配置、点表和实时库，通过 Reporter 发布诊断和状态变化。配置改变时由工程管理器停止旧任务并重新建立受影响通道。新增协议在编译期注册，无需外置插件。

- GET /api/drivers?projectId=工程UUID 返回当前服务的注册项，Studio 据此展示可选驱动。
- GET /api/serial-ports?projectId=工程UUID 仅允许有该工程权限的管理员读取 Server 所在主机枚举到的串口名称。枚举结果不代表端口空闲。
- modbus_tcp 使用 TCP 和 MBAP。modbus_rtu 使用异步串口和 RTU。modbus_rtu_tcp 使用 TCP 字节流和 RTU。三者共用点表编解码、合并计划、队列、读写校验、异常拆分及诊断。RTU 帧由 tokio-modbus 处理站号、功能码和 CRC。
- serialPort 为串口名称。baudRate 默认 9600，dataBits 固定 8，parity 支持 none、odd、even，stopBits 为 1 或 2，flowControl 支持 none 或 hardware。串口以 8N1、无流控为初始设置。frameGapMs 为 0–60000 毫秒，串口在 19200 及以下保证至少 3.5 个字符时间，较高波特率及 RTU over TCP 至少 1.75 毫秒。标准 Modbus TCP 默认为 0。
- 变量可用站号前缀覆盖通道 unitId。示例 3@hr:10 表示站 3 的保持寄存器。两种 RTU 模式限制 1–247，标准 TCP 保留 0–255。诊断响应的 stations 按站号提供点数、质量、请求及错误计数和最近成功、异常信息。

### Omron FINS 通道

omron_fins 注册为 fins 族，transport 元数据为 tcp_udp。config.plcType 可选 CJ、CS、CP、NJ、NX，config.transport 为 TCP 或 UDP。host、port、localPort、sna、sa1、sa2、dna、da1、da2、gct 定义端点与路由。wordOrder 支持 lowFirst 和 highFirst，点级 byteOrder 可选 device、CDAB 和 ABCD。maxWords、maxBits、maxGap 及超时、退避参数沿用共享调度。详见[工程手册](ENGINEERING.md#omron-fins-通信)。

- FINS/TCP 在建立连接时交换节点号，检查帧头、长度、命令及错误码，接收时处理连接确认帧。FINS/UDP 使用连接式 IPv4 数据报套接字，按原始超时期限跳过过期 SID。两种链路均验证响应标志、反向路由、服务编号、命令、结束码和数据长度。
- 0101 读和 0102 写按字或位寻址。位偏移在调度器内按字地址乘 16 加位号计算，发包时还原为字地址与位号。每个 EM 区单独分组。结构体按区域和字地址记录占用位，检查别名造成的重叠。
- FINS 复用 ProtocolDriver、polling、Reporter、MemberLayout 和配方写入预检。诊断字段 fins 含实际路由、传输、协商对端节点和本地端口。运行 cargo test -p scada-driver fins:: 可执行回环和编解码测试。

### Mitsubishi MC 通道

注册项 mitsubishi_mc 使用 family=mc、transport=tcp_udp，设备 config.transport 决定实际链路。plcType 为 FX、Q、L、iQ-R、iQ-F，frame 为 3E、4E 或 FX 系列可选的 1E。host、port、networkNo、pcNo、moduleIo、stationNo 定位端点。monitorTimer 为 250 ms 的倍数。maxWords、maxBits、maxGap 控制合并。pollMs、connectTimeoutSec、responseTimeoutMs、reconnectInitialMs、reconnectMaxMs 与 S7 语义一致。参数示例见[工程手册](ENGINEERING.md#mitsubishi-mc-通信)。

- MC、S7 和 FINS 通过 ProtocolDriver 注册，复用 polling 模块的周期调度、合并块拆分、质量变更、退避重连、写队列与 Reporter。驱动定义原生地址单位和解码步长。配方预检从 DriverSpec 获取写入校验函数，结构体同步通过 MemberLayout 保留旧成员占用的地址。
- MC 使用二进制 0401 批量读和 1401 批量写，区分字和位。iQ-R 使用 4 字节编号和 2 字节软元件代码。1E 使用单独的操作码和响应长度规则。TCP 按帧精确接收，UDP 按数据报检查来源、帧长和路由，4E 比对序列号。
- PLC 拒绝访问与传输故障分别统计。驱动确认写入后由后续采样更新实时反馈，超时不跨会话重放。可运行 cargo test -p scada-driver mc:: 验证本机模拟链路。

### Siemens S7 通道

注册项 siemens_s7 通过 ProtocolDriver 接入采集，family 为 s7，transport 为 tcp。设备 config 的 host 和 port 指定 ISO-on-TCP 端点，plcType 支持 S200Smart、S300、S400、S1200、S1500。可选参数包括 rack、slot、localTsap、remoteTsap、requestedPdu、pollMs、maxBlockLength、maxGap、connectTimeoutSec、responseTimeoutMs、reconnectInitialMs 和 reconnectMaxMs。型号默认值见[工程手册](ENGINEERING.md#siemens-s7-通信)。

- 每个连接完成 COTP 和 Setup Communication 协商后串行收发 S7ANY ReadVar / WriteVar。按 TPKT 长度接收并重组 COTP 分段，检查报文序号、长度、服务和返回码。诊断字段 s7 记录 CPU、两端 TSAP 和请求、协商 PDU。
- 读取块按周期、区域、DB 号和字节偏移排序。合并上限取 maxBlockLength 和协商 PDU 减 18 的较小值，间隙不超过 maxGap。单个长值可以分段读取，跨请求无法保证同一扫描周期的一致性。写入要求完整值能在一个 PDU 中发送，预留 28 字节。
- 合并块收到 PLC 否定应答时按点重排至当前连接结束。传输失败或应答不匹配时注销写通道，按指数退避重连。位写入直接寻址目标位。驱动不缓存跨连接的写命令。
- 地址解析、结构体字节布局、位报警宽度和配方预检共用 S7 地址与编码规则。实时库负责量程、死区和上下限。可用 cargo test -p scada-driver s7 运行本机回环测试。

### Modbus TCP 通道

在变量工作区选择设备，展开“通信诊断”可查看采集状态。编辑通道时在通信参数中设置主机、端口、站号、地址基准、默认周期和超时。“高级配置”设置各类型的字节序、PDU 上限、异常块拆分和重连等待。保存后由工程运行管理器重新加载相关驱动。

#### 旧工程升级

旧驱动直接把冒号后的数字当作协议偏移，忽略了通道首地址。现在 `baseAddr` 生效。如果原来使用 `hr:10` 表示协议偏移 10，请设置 `baseAddr=0`。如果保留 `baseAddr=1`，则同一偏移应填写 `hr:11`。旧驱动对浮点点位也只读取一个寄存器。现在 `float` 读取两个寄存器，现场实际提供单个无符号寄存器时请改用 `uint16`。升级前应核对读写点表、站号及设备文档，先用只读点确认偏移和顺序。

#### 地址与类型

| 区域 | 偏移语法（首地址 0） | 等价参考地址 | 访问 |
| --- | --- | --- | --- |
| 线圈 | `coil:0` | `00001` | 布尔，读 FC01、写 FC05 |
| 离散输入 | `di:0` | `10001` | 布尔，只读 FC02 |
| 输入寄存器 | `ir:0` | `30001` | 只读 FC04 |
| 保持寄存器 | `hr:0` | `40001` | 读 FC03、单字写 FC06、多字写 FC16 |

- 首地址可选 0 或 1，缺省为 0。五位或六位数字参考地址固定从 1 起算，`400001` 和 `40001` 均为保持寄存器偏移 0。
- 寄存器布尔点使用位号 0–15，0 为原始寄存器最低位。例如 `hr:10.3`、`400001.0`。位写使用 FC22 掩码写，不支持该功能的设备会返回异常，驱动不会改写整个寄存器。
- `int16`、`uint16` 占一个寄存器，`int32`、`uint32`、`float32` 占两个，`int64`、`uint64`、`float64` 占四个。兼容旧类型 `int`（Uint16）与 `float`（Float32）。浮点按 IEEE 754 解析。超出 JavaScript 安全整数范围的 64 位整数以十进制字符串返回，写入大整数也请使用字符串。用于聚合、报警阈值和趋势的浮点数仍有精度限制。
- `string` 用 `hr:30/8` 指定从 30 开始的 8 个寄存器，最多容纳 16 字节 UTF-8。遇 NUL 结束，写入时补零，过长或含 NUL 的字符串被拒绝。
- `byteOrder` 指定点位顺序，选择 `device`（随通道）时使用 `advanced` 中的 `bo16`、`boInt32`、`boUint32`、`boInt64`、`boUint64`、`boFloat32`、`boFloat64`、`boString`。未设置时默认大端。位号直接作用于原始寄存器。

| 顺序 | 等价数字 | 处理方式 | 64 位示例 |
| --- | --- | --- | --- |
| ABCD | 1234 | 高字在前、字内高字节在前 | ABCDEFGH |
| BADC | 2143 | 每字交换高低字节 | BADCFEHG |
| CDAB | 3412 | 逆序排列所有寄存器 | GHEFCDAB |
| DCBA | 4321 | 同时交换字序与字内字节序 | HGFEDCBA |

#### 调度与错误恢复

`pollIntervalMs` 可设 10–86400000 毫秒，0 继承设备 `pollMs`（默认 1000 毫秒）。同一设备按周期、站号、区域、地址排序，在相同周期、站号与区域内合并连续或重叠范围。单次最多读 125 个寄存器或 2000 个位，受 `advanced.pduLength`（默认 253 字节）进一步限制。多字点不会拆到不同请求。各块按到期时间调度，单连接串行收发，超期跳过已错过的周期。Modbus 当前持续轮询，COV 过滤在实时库中完成，未按画面订阅启停采集。

首地址为 0 时，下面的前三个变量共用一次 FC03 读取，最后一个变量独立按秒读取。

| 点位 | 地址 | 类型 | 周期 | 字节序 |
| --- | --- | --- | --- | --- |
| 温度 | hr:0 | int16 | 100 ms | ABCD |
| 压力 | hr:1 | float32 | 100 ms | CDAB |
| 流量 | hr:3 | uint32 | 100 ms | ABCD |
| 累计量 | hr:5 | uint64 | 1000 ms | ABCD |

默认连接超时 `connectTimeoutSec=3` 秒，响应超时 `responseTimeoutMs=1000` 毫秒。超时、断线或响应不匹配时丢弃当前连接。多从站模式标记出错站的点为坏质量，按站独立退避，保留其他站的采样进度。物理连接建立失败或通道只有单站时，全部关联点标记为坏质量。重试等待从 `reconnectInitialMs=500` 毫秒开始，逐次翻倍至 `reconnectMaxMs=30000` 毫秒，成功通信后复位。重连立即重采，按各点实际返回恢复质量。离线写入会失败，旧连接的写请求不会自动重放。写成功只代表设备返回匹配的协议确认，实际点值由后续采样更新。服务端写请求仍有 5 秒总体等待上限。

非法地址或非法数量异常可触发 `advanced.pduDiag`（默认开启）将问题块拆成单点，当前连接内保持拆分，重连后恢复合并计划。其余协议异常仅影响对应块。非有限浮点或无效 UTF-8 只影响对应点，标记为坏质量。

#### 诊断接口

`GET /api/devices/{id}/diagnostics?projectId={工程 UUID}` 使用与点表相同的身份认证及工程授权。设备状态为 `stopped`、`disabled`、`idle`、`connecting`、`online`、`degraded`、`offline` 或 `fault`。面板每 2 秒刷新。统计包含点数、当前读取块数、好坏质量、读写请求数、成功次数、响应耗时、通信失败、超时、协议异常、解码错误、重连次数、跳过周期数、最后成功及最后错误。驱动重建时重置计数，普通断线重连保留计数。

## 4. 持久化存储

### 历史趋势查询

两个历史接口共用以下 JSON 请求体，需使用有工程读权限的个人令牌。工程范围由 URL 中的 projectId 决定。原单点 GET /api/tags/{id}/history 保留，自动化脚本仍可使用 minutes 和 limit。

```json
{
  "tagIds": ["PIPE.PRESSURE", "PIPE.FLOW"],
  "start": "2026-12-24T08:00:00+08:00",
  "end": "2026-12-25T08:00:00+08:00",
  "mode": "minmax",
  "maxPoints": 1200
}
```

- tagIds 接受 1–8 个互不重复的变量 ID。时间采用含时区的 RFC 3339 格式，起止均包含，结束时间必须晚于开始时间。无数据时返回空曲线，缺失统计值为 null。
- maxPoints 为单条曲线绘图上限，默认 1,200，范围 16–4,096。默认 minmax 在样本未超限时返回所有绘图点，超限后按时间等宽分桶，保留区间首尾和桶内极值。avg、min、max 分别取非空桶内算术均值、最小值、最大值。均值使用桶内最后一个有效样本时间，极值使用实际采样时间。每桶最多保留一个无效点用于断线。桶宽由区间和点数上限确定，空桶不补值。
- 响应按请求顺序返回 series。每组包含 tagId、stats、points、downsampled 和 bucketMs。stats.count、firstSample、lastSample 对应整个区间，badCount 和 uncertainCount 按原始质量统计。validCount、min、max、avg、first、last 只计算质量为 good 且可转换为有限数值的样本。布尔量转换为 0 或 1。均值按样本计权，未对曲线做时间积分。绘图及统计用双精度浮点数，查看大整数原值优先使用 CSV。
- 每个变量按工程、变量和时间范围顺序扫描，SQLite 还按行 ID 排序。后端单遍更新统计并分桶，每条曲线占用的应用内存与 maxPoints 成正比。耗时仍随区间内原始样本量增长。历史查询和导出在服务进程内合计最多并行两项，繁忙时返回 429。前端切换查询会取消旧请求，Canvas 只绘制返回点，光标以二分查找定位。
- 导出接口忽略降采样结果，重新读取区间内原始历史。按 tag_id 分组、时间升序分块传输，列为 tag_id、timestamp_utc、value、quality。CSV 文本会转义双引号、逗号和换行，以公式字符开头的文本加单引号前缀。导出最长 30 分钟。查询和导出各自读取时已提交的数据，期间补传或过期清理可能改变记录数。

### 历史组调度

工程设置通过现有 PUT /api/projects/{id} 更新。保存前会校验参数，失败返回 400 并保留原配置。下面是 settings 中的历史配置示例，更新时保留工程的其他设置。

```json
{
  "retentionDays": 90,
  "diskWarningPercent": 85,
  "historyGroups": [
    {
      "id": "flow", "name": "流量", "folder": "",
      "tagIds": ["PIPE.FLOW"], "triggerMode": "cycle",
      "archiveIntervalMs": 1000, "archiveDeadband": 0, "retentionDays": 30,
      "compressionEnabled": false
    },
    {
      "id": "pressure", "name": "压力", "folder": "",
      "tagIds": ["PIPE.PRESSURE"], "triggerMode": "cov",
      "archiveIntervalMs": 500, "archiveDeadband": 0.02, "retentionDays": 180,
      "compressionEnabled": false
    }
  ]
}
```

- 点表 archive 开关优先。每个点采用列表中首个匹配组的触发和保留策略。未分组时按零死区变化归档，使用工程的 retentionDays。组 ID 必须唯一。已保存的旧配置若无法解析，启动时记录警告，退回变化归档并暂停该工程过期删除。
- cycle 的 archiveIntervalMs 范围为 100–86400000 ms。每个工程独立运行一个周期任务，同周期合并，按单调时钟推进，错过的周期直接跳过。周期点记录归档时刻与最近样本的值和质量，不改动实时快照时间，也不触发报警或广播。首个周期前无样本的点跳过，工程停止时取消采样任务。
- cov 每次采样都与上次归档值比较，archiveDeadband 以工程量绝对值表示，必须非负，缺省为 0。首个样本、达到死区的数值变化、质量变化、布尔值或文本变化都会归档。变更触发策略会重置对应点的比较基准。
- scheduled 的 scheduleTimes 为 1–24 个不重复的 HH:mm 或 HH:mm:ss 北京时间。转换为 UTC 日内秒数后按时刻合并。定时调度至少每分钟核对系统时间。误差达到一分钟的过期时刻跳过，实际采样使用当前时间。
- conditionTagId 可绑定工程内布尔变量，conditionValue 默认 true。实时库在同批计算结束后读取条件。条件异常或不匹配会重置比较基准。工程校验与交叉引用跟踪条件变量。
- compressionEnabled 启用采样压缩。compressionTolerance 为非负绝对容差，compressionMaxSecs 默认 300。达到间隔后下一有效采样强制记录。此逻辑仅适用于周期和变化采样。组策略保存后热更新，TimescaleDB 的存储压缩仍由数据库管理。
- POST /api/history/details 与 /api/history/export 共用时间范围、变量和可选 quality。明细每页 100 行，next 用作下一页 cursor，以变量、时间戳和同时间记录序号定位。导出从区间起点流式读取。GET /api/archive/usage 按工程统计各点历史记录数和估算字节，archiveBudgetMiB 用于客户端预算提示。
- POST /api/history/backfill 接收 reason 和 points 数组，要求工程管理员及操作确认。服务先等待此前的归档请求提交本地队列，再检查待传帧，最后在目标库事务内检查时间点冲突并插入。核对队列超时会中止补录。补录不修改队列进度。SQLite 按纳秒、PostgreSQL 按微秒比较，审计动作是 history_backfill。

### 保留期限与磁盘预警

保留天数为 0–36500，0 表示永久，按 UTC 归档时间计算，每天 24 小时。配置缺省时工程永久保留。只清理严格早于截止时间的已提交原始历史，使用当前组成员关系。移动或移除变量会改变已有历史的保留策略。未确认队列、补传进度、报警、审计及聚合视图不在清理范围。补传完成的旧样本仍适用保留策略。

每个工程在启动、保留策略或阈值变化后检查，常规每小时清理。停止采集仍执行维护。每批按 2,000 个历史记录选取过期项，批间让出 50 ms。PostgreSQL 按变量和时间戳删除，同一键同一时刻的记录会一起删除。旧时序键按 legacy_tag_owners 识别归属。清理失败后记录错误，一分钟后重试。

每分钟检查本机数据目录所在卷的可用空间。diskWarningPercent 设为 1–100 的已用百分比，默认 85。达到阈值后立即检查过期数据，持续预警时每五分钟清理，保留期限不变。状态接口的 diskTotalBytes、diskAvailableBytes、diskWarning 和 diskError 反映磁盘情况。lastCleanupMs 为最近成功维护时间，cleanedPoints 为本次运行累计删除点数，cleanupError 为最近清理错误。内存模式不检查磁盘。

### 历史归档和补传

1. 实时库先更新快照、报警和订阅，再按驱动采样批次提交历史。持久化模式使用独立 SQLite 队列，开启 WAL 和 FULL 同步。入口限 64 个待处理请求，每个请求按最多 1,000 个点分块，写入提交后才返回。磁盘错误会保留当前请求并退避重试，队列满时生产者等待。尚未完成本地提交的样本在异常断电时仍可能丢失。
2. 每个目标数据库有独立 UUID。队列文件保存来源 UUID、工程 ID、单调递增的批次序号、原始采样时间、值和质量。补传服务随进程启动，按工程选择最久未尝试的可用队列，每次最多 64 批、1,000 点。工程停止后仍处理已有积压。
3. 目标库在同一事务中检查来源和工程的确认序号，跳过已提交的前缀，写入剩余历史并推进确认序号。SQLite 使用写事务，PostgreSQL 使用行锁和 UNNEST。目标提交后，本地事务删除该工程已确认的批次并更新进度。两次提交之间重启会重放待确认批次，时间戳相同的不同样本仍可分别保存。
4. 目标写入单次超时 10 秒。失败后间隔从 500 ms 指数增加至 30 秒，重启保留失败次数与下次尝试时间。手动重试只解除等待，成功后清除失败状态。状态接口的 pendingPoints 与 pendingBatches 统计已落盘且未确认的样本和批次。lastSeq 是本地已确认序号，时间字段使用 Unix 毫秒，bufferError 表示本地写入受阻，lastError 表示该工程最近的补传错误。
5. 断点补传范围为历史采样。配置、审计和报警事件仍直接写目标库。未确认历史不会按容量自动清除，需监测磁盘和积压。遇到持续失败时应先修复空间、权限或目标库问题，再观察确认序号是否推进。切换目标库时保留旧队列，切回原库和原目录后自动续传。

### SQLite 单机库

工程配置、画面、设备、点表、报警规则及事件、审计和历史均保存在 scada.sqlite3。点表批量保存使用事务。历史按工程和变量分区索引，使用采样时间和行号排序。工程删除会清理所属配置和报警事件，历史和审计保留。新 SQLite 文件启用增量回收，过期删除后分批释放空页。旧库复用空闲页，不强制执行全库 VACUUM，文件大小可能保持不变。

### TimescaleDB 时序存储策略 (`migrations/0001_init.sql`)

- `tag_history` 使用 `create_hypertable` 按 1 天分片，索引 `(tag_id, ts DESC)`。
- 新历史的时序键为工程 UUID 加斜杠和变量 ID，旧历史按迁移时保存的归属查询。
- 超过 7 天的分片自动开启列式压缩 (`segmentby = 'tag_id'`)。
- 连续聚合视图 `tag_history_1m` 每分钟增量物化 `avg / min / max / count`。

## OPC UA 会话边界

`scada-driver::opcua` 注册为 `opc_ua`，与其他协议共用配置校验、设备任务、实时库写入队列和状态报告。Rust 端为每个运行通道启动同目录下的 `scada-opcua.exe`，使用标准输入输出传递 UTF-8 JSON 行。取消驱动任务时结束子进程，宿主意外退出时客户端检测到管道关闭后结束会话。重连通过新进程重新发现指定策略的端点、验证证书、登录、读取初始值和创建监视项。运行时只允许一条待确认的写入，写入失败或结果未知时不自动重发。

`apps/opcua` 使用 [OPC Foundation .NET 客户端](https://github.com/OPCFoundation/UA-.NETStandard) 实现 Discovery、Browse/BrowseNext、Read、Write 和 Subscription。工程运行时将证书根目录固定为采集数据目录下的 `opcua/<工程 UUID>`。客户端用设备 ID 的 SHA-256 作为子目录名，互不共享信任。安全端点要同时匹配已确认的服务器证书并通过 SDK 的证书校验。用户名密码用 Windows DPAPI CurrentUser 保存，附加绑定目录、端点、模式、策略、用户名和服务器指纹。客户端应用证书用于安全通道，用户身份支持匿名和用户名密码。PKI 目录及其备份需要与数据库同等级的访问控制。

管理工具使用 `POST /api/opcua/{operation}?projectId=...`，仅限获授权的工程管理员。允许的操作为 discover、certificates、trust、revoke、credentials、forget、test、browse。请求携带 deviceId 和 config，浏览可附带 nodeId，信任和撤销附带 fingerprint，只有 credentials 接受 password。请求体不进入通用审计载荷。工具请求限制为 4 个并发、35 秒超时，独立于持续采集连接。点值写入始终走现有的变量写入接口。

### 本地回归

Windows x64 下先执行 `pnpm build:opcua`。Rust 工作区测试覆盖端点、权限、NodeId 和工程凭据边界。以下命令在独立的测试目录安装模拟服务器依赖，仅在回环接口运行互操作测试。

```powershell
npm install --prefix target/ua-qa --no-save node-opcua@2.198.5
$env:NODE_PATH = "$PWD/target/ua-qa/node_modules"
node --test apps/opcua/interop.test.cjs
```

## 采集策略与实时快照

点表通过 acquisitionMode 和可选 acquisition 对象配置，PostgreSQL 由 0013_acquisition.sql 增加 JSONB 列，SQLite 沿用工程 JSON。未配置有效期与回读时保持原有行为。外部变量的采集条件、写入条件、独立回读点进入交叉引用及工程校验。

轮询计划把涉及手动、按需、条件点的合并块按点拆开。WebSocket 连接拥有独立的订阅计数，退出时释放。报警、计算、归档等后台消费者可保持按需采集。时间检查在实时库计算计划锁内执行，使用单调时钟，不会以过期计算覆盖刚到达的新样本。过期只改变状态，不修改设备源时间和接收时间。

- GET /api/tags/{id}/snapshot 查询现有实时点，尚无样本时返回 null。读取快照不会触发采集。
- POST /api/tags/{id}/sample 请求一次手动采样，限工程管理员，最长等待 10 秒。
- POST /api/tags/{id}/write 沿用原有授权与确认。响应的 elapsedMs 是处理耗时，feedback 是已验证的新样本或 null。反馈超时返回 502，禁止将该结果视为明确未执行并自动重发。
- 所有上述接口均需 projectId。实时点 details 包含 reason、receivedAt、sourceTs、lastGoodAt、changedAt 和 failures。ts 仍为服务端快照更新时间。历史明细按原有存储格式查询，未扩展所有时间戳列。
