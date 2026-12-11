import { beforeEach, describe, expect, it, vi } from "vitest";

const { createConnection } = vi.hoisted(() => ({
  createConnection: vi.fn(),
}));

vi.mock("mariadb", () => ({
  default: { createConnection },
}));

const { createMariaDbSqlTransport } =
  await import("../../src/api/internal/sql/mariadb-transport.ts");
type TransportConfig = Parameters<typeof createMariaDbSqlTransport>[0];

const config = {
  host: "127.0.0.1",
  port: 43317,
  user: "synthetic_reader",
  password: "synthetic-local-password",
  database: "zentao_synthetic",
};

function fakeConnection(result: unknown = []) {
  return {
    query: vi.fn(async () => result),
    end: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  createConnection.mockReset();
});

describe("CR-017 MariaDB 传输", () => {
  it("校验连接配置且不记录密码", () => {
    expect(() =>
      createMariaDbSqlTransport({ ...config, host: "" }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() =>
      createMariaDbSqlTransport({ ...config, port: 70000 }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() =>
      createMariaDbSqlTransport({
        ...config,
        extra: "not-allowed",
      } as unknown as TransportConfig),
    ).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("连接超时取调用方预算与配置上限的较小值", async () => {
    const connection = fakeConnection();
    createConnection.mockResolvedValue(connection);
    const transport = createMariaDbSqlTransport({
      ...config,
      connectTimeoutMs: 500,
    });
    await transport.connect(1500);
    expect(createConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database: config.database,
        connectTimeout: 500,
        multipleStatements: false,
        dateStrings: true,
      }),
    );
    await expect(transport.connect(0)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("SET 不走语句超时前缀，SELECT 使用服务端超时", async () => {
    const connection = fakeConnection([]);
    createConnection.mockResolvedValue(connection);
    const transport = createMariaDbSqlTransport(config);
    const session = await transport.connect(1000);

    await expect(
      session.query("SET SESSION TRANSACTION READ ONLY", [], 900),
    ).resolves.toEqual([]);
    expect(connection.query).toHaveBeenNthCalledWith(
      1,
      { sql: "SET SESSION TRANSACTION READ ONLY", dateStrings: true },
      [],
    );

    connection.query.mockResolvedValueOnce([{ id: 101 }]);
    await expect(
      session.query("SELECT id FROM zt_story WHERE id = ?", [101], 900),
    ).resolves.toEqual([{ id: 101 }]);
    expect(connection.query).toHaveBeenNthCalledWith(
      2,
      {
        sql: "SELECT id FROM zt_story WHERE id = ?",
        timeout: 900,
        dateStrings: true,
      },
      [101],
    );

    connection.query.mockResolvedValueOnce([{ Variable_name: "x" }]);
    await expect(session.query("SHOW WARNINGS", [], 900)).resolves.toEqual([
      { Variable_name: "x" },
    ]);
    expect(connection.query).toHaveBeenNthCalledWith(
      3,
      { sql: "SHOW WARNINGS", timeout: 900, dateStrings: true },
      [],
    );

    await expect(session.query("SELECT 1", [], 0)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("非数组结果按结构错误抛出，关闭连接", async () => {
    const connection = fakeConnection({ affectedRows: 0 });
    createConnection.mockResolvedValue(connection);
    const transport = createMariaDbSqlTransport(config);
    const session = await transport.connect(1000);
    await expect(session.query("SELECT 1", [], 1000)).rejects.toBeTruthy();
    await session.close();
    expect(connection.end).toHaveBeenCalledTimes(1);
  });

  it("驱动错误原样上抛，由 provider 分类", async () => {
    const failure = { errno: 2002, code: "ER_CON_COUNT_ERROR" };
    createConnection.mockRejectedValue(failure);
    const transport = createMariaDbSqlTransport(config);
    await expect(transport.connect(1000)).rejects.toBe(failure);
  });
});
