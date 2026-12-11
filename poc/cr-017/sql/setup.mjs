// CR-017 路线 B 隔离 POC 初始化。只连接本机合成库。
// 凭据全部来自环境变量；脚本不打印密码。
import { readFileSync } from "node:fs";
import mariadb from "mariadb";
import { required, sqlLabConfig } from "./lab-config.mjs";

const { host, port, database, user } = sqlLabConfig();
const rootUser = process.env.BZT_CR017_SQL_ROOT_USER ?? "root";
const rootPassword = required("BZT_CR017_SQL_ROOT_PASSWORD");

const connection = await mariadb.createConnection({
  host,
  port,
  user: rootUser,
  password: rootPassword,
  database,
  multipleStatements: true,
});

try {
  for (const file of ["./schema.sql", "./seed.sql"]) {
    const sql = readFileSync(new URL(file, import.meta.url), "utf8");
    await connection.query(sql);
    console.log(`applied ${file}`);
  }
  // 应用账号只保留 SELECT；连接层仍会设置会话只读。
  // MariaDB 把创建时下划线保存为转义模式，撤销时使用同样形式。
  const grantedDatabase = database.replaceAll("_", "\\_");
  try {
    await connection.query(
      `REVOKE ALL PRIVILEGES ON \`${grantedDatabase}\`.* FROM '${user}'@'%'`,
    );
  } catch (error) {
    // 重复初始化时账号已经只有 SELECT，没有可撤销的 ALL 授权。
    if (error?.errno !== 1141) throw error;
  }
  await connection.query(
    `GRANT SELECT ON \`${grantedDatabase}\`.* TO '${user}'@'%'`,
  );
  await connection.query("FLUSH PRIVILEGES");
  console.log("synthetic schema ready; application account is SELECT-only");
} finally {
  await connection.end();
}
