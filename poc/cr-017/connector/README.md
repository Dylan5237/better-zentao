# CR-017 路线 A 隔离验证

禅道开源版 22.6 通过 `extension/custom` 加载新增控制器和权限配置。REST v2 路由先用员工的原生 REST Token 恢复请求身份，再按对应原生功能权限检查。扩展复用产品、项目和执行可见性。业务读取仅返回指定范围的字段投影。 [禅道控制器扩展](https://www.zentao.net/book/extension-new/extend-control-1254.html) · [禅道 REST v2](https://www.zentao.net/book/api/2309.html)

## HTTP 契约

两条入口均为 GET，只接受 `Token` 请求头和下表所列参数。应用原有安装子路径可以保留。

| 入口 | 参数 | 成功响应的 `coverage` |
| --- | --- | --- |
| `/api.php/v2/productplan/bztcr017` | `productId`、`planId` | `planStories` |
| `/api.php/v2/my/bztcr017` | `productId`、`kind=story` | `directAssignedStories` |
| `/api.php/v2/my/bztcr017` | `productId`、`kind=task` | `directAssignedStoryLinkedTasks` |

HTTP 200 的成功体包含 `version: 1`、`completeness: "complete"`、`coverage`、`scope` 和 `rows`。范围对象回显 `productId` 与 `planId` 或 `kind`。空数组表示该范围和覆盖口径内已完成的空结果。

- 需求公共字段为 `id,product,branch,type,status,parent,isParent`。计划追加 `title,category,module,openedBy,assignedTo,closedReason,deleted`。
- 任务字段为 `id,product,branch,project,execution,story,type,status,parent,isParent,mode,deadline`。候选限本人直接指派、单人、模块为 0、关联研发需求且在同执行验证产品和分支的任务。多人、模块来源、无需求和其他待办入口继续由原生读取补齐。
- 计划关系来自 `zt_planstory`。三条路径都核对父级，需求按产品和分支，任务还按执行、项目和关联需求。无法证明父级时整个切片返回 partial。
- 扩展主动拦截时返回 `version: 1`、`completeness: "partial"`、`gaps`、空 `rows` 和非 2xx 状态。原生路由可以在扩展之前拒绝，调用侧将所有非 2xx、未知格式及不匹配范围视为缺少结果。
- 响应可作为当前读取的有限对象或计划关联证据。调用方仍应复核自身授权版本和请求范围，及时丢弃迟到结果。个人候选覆盖范围小于现有待办服务。

## 本机复跑

要求 Docker Linux 引擎、Python 3.10 或以上和一次性容器。以下 PowerShell 命令创建独立验证容器。Docker 动态分配回环端口。合成密码只保存在容器内，输出只含聚合结果。

```powershell
$name = 'bzt-cr017-a-62068c4b-verify'
$image = 'hub.zentao.net/app/zentao@sha256:01fe3eeaa4c174c12bcbd3a6a969bf7bc4283c2adc5ab0c6f64fd69dc38e3204'
docker network create --label bzt.cr017=62068c4b $name
docker run --detach --name $name --label bzt.cr017=62068c4b --network $name --publish '127.0.0.1::80' -e MYSQL_INTERNAL=true -e TZ=UTC $image
docker port $name 80/tcp
$env:BZT_CR017_VERIFY = '1'
$lab = 'poc/cr-017/connector/lab.py'
# Wait for the native installer to respond at the printed loopback port.
python -B $lab initialize
python -B $lab seed
python -B $lab lifecycle
python -B $lab scope-boundaries
python -B $lab moved-relation
python -B $lab revocation
python -B $lab budgets
python -B $lab aggregate-native
```

用 `install` 和 `uninstall` 单独执行安装或移除。脚本会核对容器标记、官方镜像引用、回环端口和扩展字节。并发锁定与临时变更只允许在 `-verify` 容器执行。

路线 C 联调可使用同一实例的只读 MariaDB。对实际目标设置或清除 `BZT_CR017_VERIFY`，运行 `python -B poc/cr-017/connector/bridge.py provision` 和 `verify`。运行 `serve PORT_FILE` 时，端口文件必须指向该任务临时目录中的新文件。应用和数据库服务无需改变监听配置。调用方通过 `bridge.reader_config(PORT_FILE)` 在内存或子进程环境读取连接参数。联调完成后停止代理，再按容器标签核对任务归属后移除该容器及其专用网络。

## 脱敏实测

固定镜像运行禅道开源 22.6、PHP 8.1.31、MariaDB 10.6.20。基础提交为 `3d43639f`，父提交为 M2 `95ad3b6c`。原生源码参考 `d5bfff8c91cea48018275381e0a127ed6fa5c79f`。 [官方 22.6 镜像说明](https://www.zentao.net/book/zentaopms/docker-1111.html) · [公开 22.6 源码](https://github.com/easysoft/zentaopms/tree/d5bfff8c91cea48018275381e0a127ed6fa5c79f)

| 验证 | 观察 |
| --- | --- |
| Token 与功能权限 | 普通员工原生登录后成功读取。缺少 Token、无效 Token 和已登录零分组账号均被拦截。身份来自原生请求上下文。 |
| 计划与直属需求 | 公共和私有授权计划各 1 行，与同一员工的原生计划详情集合一致。冗余 `story.plan` 字段单独关联的需求未入计划结果。公开产品直属需求 2 行，与原生个人工作相同产品切片一致。空计划返回完整空集。 |
| 私有执行与跨产品 | 公开产品本人任务 2 行，含一个本人有权的私有执行任务。只属于另一个产品的任务出现在该产品的候选里。同组受限员工只获得自己的 1 条公开执行任务。受限员工访问私有计划时，原生响应为 HTTP 200 加业务失败，扩展为 403。 |
| 父级关系 | 六个跨产品、跨分支、跨执行或缺少关联的情况全部返回 409 和空行。三条原生可见、同范围父级的正向样本返回预期父编号。 |
| 在途撤权与归属变化 | 先观察到 SQL 到达数据库，再移除合成账号的原生组，在途请求为 403，原生新旧 Token 后续读取亦为 403。另一次在首次读取后的身份复核处暂停请求，移除计划关联后，末尾重读拦下旧关系，返回 409。 |
| 安装兼容 | 已实测安装、卸载和重新安装。卸载后扩展入口失效，原生计划详情仍返回相同编号集合，八个核心文件摘要始终相同。普通员工完整聚合所依赖的 11 个原生入口返回 200。 |
| 只读联调 | 回环代理收到 MariaDB 握手。目标关系允许读取，用户表读取及更新均由 MariaDB 拒绝。 |

扩展 SQL 单条语句的上限为 600 ms，锁等待设为 1 秒，每条限制 2,000 行扫描，业务响应最多 100 行和 192 KiB。隔离测试触发了 101 行边界、锁等待超时和大量悬空链接的扫描上限，均未返回不完整行。处理过程有 1.25 秒累计结果发布预算，尚无单独触发累计门槛的样本。原生框架在调用扩展前运行的认证、加载和权限初始化仍使用禅道自身设置。

范围末读核对同一投影中的实际关系与归属，并重查原生权限和 ACL 更新时间。原生 `grantUserView` 会复用本机缓存，ACL 更新时间是秒级。短时间内连续变更、两次读取间变更又恢复和末次核验后的撤权仍需生产门禁处理。现有证据覆盖固定镜像和合成数据，现场扩展加载、原生权限缓存、代理超时和负载需要部署方专项复核。
