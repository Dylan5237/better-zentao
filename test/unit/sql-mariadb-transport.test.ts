import { beforeEach, describe, expect, it, vi } from "vitest";

const { createPool, getConnection, endPool } = vi.hoisted(() => ({
  createPool: vi.fn(),
  getConnection: vi.fn(),
  endPool: vi.fn(async () => {}),
}));

vi.mock("mariadb", () => ({
  default: { createPool },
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
    release: vi.fn(async () => {}),
    destroy: vi.fn(),
  };
}

beforeEach(() => {
  createPool.mockReset();
  getConnection.mockReset();
  endPool.mockClear();
  createPool.mockReturnValue({ getConnection, end: endPool });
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

  it("单连接池在租用结束后释放连接，复用相同数据库配置", async () => {
    const connection = fakeConnection();
    getConnection.mockResolvedValue(connection);
    const transport = createMariaDbSqlTransport({
      ...config,
      connectTimeoutMs: 500,
    });
    const session = await transport.connect(1500);
    expect(createPool).toHaveBeenCalledWith(
      expect.objectContaining({
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database: config.database,
        connectTimeout: 500,
        connectionLimit: 1,
        multipleStatements: false,
        dateStrings: true,
      }),
    );
    await session.close();
    expect(connection.release).toHaveBeenCalledOnce();
    await transport.close();
    expect(endPool).toHaveBeenCalledOnce();
    await expect(transport.connect(0)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("SET 不走语句超时前缀，SELECT 使用服务端超时", async () => {
    const connection = fakeConnection([]);
    getConnection.mockResolvedValue(connection);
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
    getConnection.mockResolvedValue(connection);
    const transport = createMariaDbSqlTransport(config);
    const session = await transport.connect(1000);
    await expect(session.query("SELECT 1", [], 1000)).rejects.toBeTruthy();
    await session.close();
    expect(connection.release).toHaveBeenCalledTimes(1);
  });

  it("驱动错误原样上抛，由 provider 分类", async () => {
    const failure = { errno: 2002, code: "ER_CON_COUNT_ERROR" };
    getConnection.mockRejectedValue(failure);
    const transport = createMariaDbSqlTransport(config);
    await expect(transport.connect(1000)).rejects.toBe(failure);
  });

  it("取消等待时拒绝本请求，迟到的连接归还连接池", async () => {
    const connection = fakeConnection();
    let complete: (
      connection: ReturnType<typeof fakeConnection>,
    ) => void = () => {};
    getConnection.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const transport = createMariaDbSqlTransport(config);
    const abort = new AbortController();
    const pending = transport.connect(1000, abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    complete(connection);
    await vi.waitFor(() => expect(connection.release).toHaveBeenCalledOnce());
  });

  it("取消在途读取时销毁物理连接，后续结果丢弃", async () => {
    const connection = fakeConnection();
    let complete: (rows: unknown) => void = () => {};
    connection.query.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    getConnection.mockResolvedValue(connection);
    const abort = new AbortController();
    const session = await createMariaDbSqlTransport(config).connect(
      1000,
      abort.signal,
    );
    const pending = session.query("SELECT 1", [], 1000);
    abort.abort();
    complete([{ value: 1 }]);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(connection.destroy).toHaveBeenCalledOnce();
    await session.close();
    expect(connection.release).not.toHaveBeenCalled();
  });
});
