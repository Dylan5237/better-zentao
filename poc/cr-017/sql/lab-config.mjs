import { execFileSync } from "node:child_process";

export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

export function sqlLabConfig() {
  const container = "bzt-cr017-b-mariadb";
  const image = execFileSync(
    "docker",
    ["inspect", "--format", "{{.Config.Image}}", container],
    { encoding: "utf8" },
  ).trim();
  const mapping = execFileSync("docker", ["port", container, "3306/tcp"], {
    encoding: "utf8",
  }).trim();
  const port = Number(/^127\.0\.0\.1:(\d+)$/u.exec(mapping)?.[1]);
  const user = required("BZT_CR017_SQL_USER");
  const database = required("BZT_CR017_SQL_DATABASE");
  if (
    image !== "mariadb:10.6.20" ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    (process.env.BZT_CR017_SQL_HOST ?? "127.0.0.1") !== "127.0.0.1" ||
    (process.env.BZT_CR017_SQL_PORT !== undefined &&
      Number(process.env.BZT_CR017_SQL_PORT) !== port) ||
    user !== "bzt_read" ||
    database !== "zentao_cr017b"
  )
    throw new Error("SQL 夹具只允许使用本机 CR-017 合成容器、专用库与账号。");
  return { host: "127.0.0.1", port, user, database };
}
