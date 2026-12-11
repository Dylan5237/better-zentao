# CR-017 路线 B：隔离 MariaDB 10.6.20 直读 POC

本目录只用于隔离验证，证明 `src/api/internal/sql/` 的 provider 与真实
MariaDB 10.6.20 的驱动、预算、只读和缺口语义。合成库只包含
`zt_product` / `zt_productplan` / `zt_planstory` / `zt_story` /
`zt_project` / `zt_task`，账号、产品、计划、需求与任务编号全部为合成值。

## 运行

```bash
corepack pnpm build
export BZT_CR017_SQL_DATABASE=zentao_cr017b
export BZT_CR017_SQL_USER=bzt_read
export MARIADB_DATABASE="$BZT_CR017_SQL_DATABASE"
export MARIADB_USER="$BZT_CR017_SQL_USER"
export MARIADB_PASSWORD="$BZT_CR017_SQL_PASSWORD"
export MARIADB_ROOT_PASSWORD="$BZT_CR017_SQL_ROOT_PASSWORD"
docker run -d --name bzt-cr017-b-mariadb -p 127.0.0.1::3306 \
  -e MARIADB_DATABASE -e MARIADB_USER -e MARIADB_PASSWORD -e MARIADB_ROOT_PASSWORD \
  mariadb:10.6.20
```

先在当前进程环境中准备 `BZT_CR017_SQL_PASSWORD` 与 `BZT_CR017_SQL_ROOT_PASSWORD` 两个合成密码。等待 MariaDB 启动后执行以下命令。脚本从容器读取回环端口，并核验镜像、库名与应用账号。

```bash
node poc/cr-017/sql/setup.mjs
node poc/cr-017/sql/run.mjs
```

`setup.mjs` 以 root 建立合成结构、写入种子数据，并把应用账号收紧为
仅 `SELECT`。`run.mjs` 以应用账号运行 provider；脚本只输出对象编号、
计数、缺口和驱动错误号，不输出密码或 SQL 参数值。

## 2026-12-11 实测结果（MariaDB 10.6.20）

| 用例                                                        | 结果                                                              |
| ----------------------------------------------------------- | ----------------------------------------------------------------- |
| 计划 17101 全部关联                                         | 12 条；IDs 101–112；`Rows_read` 25；2 ms                          |
| 计划 + 已确认 story IDs [101,103]                           | 2 条；`Rows_read` 5；1 ms                                         |
| 产品 17001 本人指派研发需求                                 | 4 条；`Rows_read` 13；2 ms                                        |
| 本人直派任务（可见执行 17011/17012/17013）                  | 4 条；`Rows_read` 18；1 ms                                        |
| 空产品 17005                                                | 0 条，完整空集；`Rows_read` 1                                     |
| 产品 17003 的 101 条指派需求                                | `sql_page_limit`，不交付候选                                      |
| 产品 17004 的 2,500 条他人需求                              | `sql_rows_examined`（1931），不交付候选                           |
| `SELECT SLEEP(2)`，300 ms 驱动预算                          | 1969 `ER_STATEMENT_TIMEOUT`，301 ms；同一连接随后 `SELECT 1` 成功 |
| root 会话执行 `SET SESSION TRANSACTION READ ONLY` 后 INSERT | 1792 `ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION`                   |

## 边界与限制

- 真实对照使用 `storyIds` 限定已获原生确认的对象集合，并用
  `confirmed_story_ids` 绑定 ID 与产品。返回行越界或缺少已确认 ID 时整段保留缺口。
  省略 `storyIds` 的全计划范围仅用合成夹具验证。
- `assigned_stories` 只覆盖 `assignedTo` + `type=story` + `vision` 含 `rnd`
  的研发需求；不含用户需求、评审、子需求展开。
- `assigned_tasks` 只覆盖 `assignedTo` 直派且能通过未删除 story 绑定产品的任务；
  不含仅通过 `zt_taskteam` 参与的多人步骤，也不含无 story 任务。
  以上窄段不得当作 `get_my_work` 的完整任务段。
- 本脚本使用合成证明验证数据库机制。真实对照从员工 Token 的原生计划读取取得证明，
  并在执行 SQL 前和交付前复核同一范围。 [同库与完整服务对照](../../../docs/research/database-read/isolation-results.md)
- 未覆盖：真实私有对象、真实产品 ACL、`zt_projectstory` /
  `zt_projectproduct` 关系、父级分支证据、真实分页 API 对照。证据不足时保持
  SQL 不可用，由同一员工的受保护 API 补读。
- 驱动连接未协商 TLS；现网经加密通道访问数据库，连接配置由部署层提供。
