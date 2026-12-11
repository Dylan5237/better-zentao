// CR-017 路线 B 隔离 POC 初始化。只连接本机合成库。
// 凭据全部来自环境变量；脚本不打印密码。
import { readFileSync } from "node:fs";
import mariadb from "mariadb";

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
};
const identifier = (name, value) => {
  if (!/^[A-Za-z0-9_]+$/u.test(value))
    throw new Error(`${name} 只允许字母、数字和下划线`);
  return value;
};

const host = process.env.BZT_CR017_SQL_HOST ?? "127.0.0.1";
const port = Number(process.env.BZT_CR017_SQL_PORT ?? "3306");
const database = identifier(
  "BZT_CR017_SQL_DATABASE",
  required("BZT_CR017_SQL_DATABASE"),
);
const user = identifier("BZT_CR017_SQL_USER", required("BZT_CR017_SQL_USER"));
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
