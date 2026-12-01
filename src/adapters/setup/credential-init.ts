import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  credentialInitError,
  normalizeCredentialInstance,
  prepareCredentialValidation,
  writeCredentials,
  type CredentialInput,
  type CredentialWriteResult,
} from "../../services/credentials.ts";
import type { WorkbenchRuntime } from "../../services/workbench.ts";

const loopback = "127.0.0.1";
const deadline = 10 * 60_000;
const attemptLimit = 5;
const maxBody = 32 * 1024;
const failed = { ok: false, message: "无法验证或保存凭据，请检查后重试。" };
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'",
  Connection: "close",
};

const credentialForm = z
  .object({
    account: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((value) => !/[\r\n\0]/u.test(value)),
    password: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => Boolean(value.trim()) && !/[\r\n\0]/u.test(value)),
  })
  .strict();

interface CredentialInitPage {
  baseUrl: string;
  accountHint?: string;
  open: (url: string) => void | Promise<void>;
  timeoutMs?: number;
}

interface CredentialInitOptions extends CredentialInitPage {
  /** Resolved BZT_HOME, or the default .better-zentao state directory. */
  homeDir: string;
  validate: (input: CredentialInput, signal: AbortSignal) => Promise<void>;
  windowsSystemRoot?: string;
}

type SavedCredentials = Extract<CredentialWriteResult, { saved: true }>;
type CredentialInitResult =
  | ({ status: "saved" } & SavedCredentials)
  | { status: "attempt-limit"; acl?: "failed" }
  | { status: "timeout" };

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function page(baseUrl: string, accountHint = ""): string {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 better-zentao</title>
<style>
  body { font: 16px system-ui, sans-serif; max-width: 32rem; margin: 8vh auto; padding: 0 1rem; }
  label, input { display: block; width: 100%; box-sizing: border-box; }
  label { margin: 1rem 0; } input, button { font: inherit; padding: .5rem; }
</style>
<h1>登录 better-zentao</h1>
<p>better-zentao 只在本机使用禅道。账号和密码只保存在这台电脑的当前用户目录，不会出现在 Agent 对话里</p>
<form autocomplete="off">
  <label>禅道实例<input value="${escapeAttribute(baseUrl)}" readonly></label>
  <label>禅道登录名（不是姓名）<input id="account" value="${escapeAttribute(accountHint)}" autocomplete="off" required maxlength="256"></label>
  <label>密码<input id="password" type="password" autocomplete="off" required maxlength="4096"></label>
  <button id="save" type="submit">验证并保存</button>
</form>
<p id="status" role="status"></p>
<script>
  const token = new URLSearchParams(location.hash.slice(1)).get("init");
  history.replaceState(null, "", "/");
  const account = document.getElementById("account");
  const password = document.getElementById("password");
  const save = document.getElementById("save");
  const status = document.getElementById("status");
  if (!token) {
    status.textContent = "请通过本机接入入口打开此页面。";
    save.disabled = true;
  }
  document.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!token || save.disabled) return;
    save.disabled = true;
    status.textContent = "正在验证…";
    const body = JSON.stringify({ account: account.value, password: password.value });
    password.value = "";
    try {
      const response = await fetch("/api/credential", {
        method: "POST", mode: "same-origin", credentials: "omit", redirect: "error",
        headers: { "Content-Type": "application/json", "X-Bzt-Init": token },
        body,
      });
      if (response.ok) {
        status.textContent = "已保存，可以关闭此页，回到 WorkBuddy 继续";
        return;
      }
      status.textContent = "无法验证或保存凭据，请检查后重试。";
    } catch {
      status.textContent = "初始化页面已关闭，请重新打开本机接入入口。";
    }
    save.disabled = false;
  });
</script>
</html>`;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function single(values?: string[]): string | undefined {
  return values?.length === 1 ? values[0] : undefined;
}

async function readForm(chunks: AsyncIterable<unknown>) {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    if (!Buffer.isBuffer(chunk)) return undefined;
    size += chunk.length;
    if (size > maxBody) return undefined;
    buffers.push(chunk);
  }
  const input: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers)),
  );
  return credentialForm.safeParse(input).data;
}

const exec = promisify(execFile);

async function restrictWindowsAcl(
  path: string,
  systemRoot = "C:\\Windows",
): Promise<boolean> {
  if (!win32.isAbsolute(systemRoot)) return false;
  const system32 = win32.join(systemRoot, "System32");
  // A SID identifies the current security principal across local and domain accounts.
  const options = {
    windowsHide: true,
    timeout: 5000,
    env: { SystemRoot: systemRoot },
  };
  const { stdout } = await exec(
    win32.join(system32, "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    options,
  );
  const sid = /,"(S-1-(?:\d+-)*\d+)"\s*$/u.exec(stdout)?.[1];
  if (!sid) return false;
  // Atomic replacement and cleanup also need DELETE when the parent grants no DELETE_CHILD.
  await exec(
    win32.join(system32, "icacls.exe"),
    [path, "/inheritance:r", "/grant:r", "*" + sid + ":(R,W,DE)"],
    options,
  );
  return true;
}

export async function runCredentialInit(
  options: CredentialInitOptions,
): Promise<CredentialInitResult> {
  const baseUrl = normalizeCredentialInstance(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? deadline;
  if (
    !options.homeDir.trim() ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  ) {
    throw credentialInitError("本机凭据初始化参数不合法。");
  }

  let token = randomBytes(32).toString("hex");
  const expected = digest(token);
  const outcome = Promise.withResolvers<CredentialInitResult>();
  const active = new AbortController();
  let authority = "";
  let origin = "";
  let busy = false;
  let saving = false;
  let attempts = 0;
  let aclFailed = false;
  let closed: Promise<void> | undefined;

  function stop(force = false) {
    active.abort();
    expected.fill(0);
    closed ??= new Promise<void>((resolve) => server.close(() => resolve()));
    if (force) server.closeAllConnections();
    return closed;
  }

  const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, {
        ...headers,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(value));
    };
    const finish = async (
      result: CredentialInitResult,
      status: number,
      value: unknown,
    ) => {
      if (!res.destroyed) {
        const flushed = new Promise<void>((resolve) => {
          res.once("finish", resolve);
          res.once("close", resolve);
        });
        reply(status, value);
        void stop();
        await flushed;
      }
      void stop(true);
      outcome.resolve(result);
    };
    const requestHeaders = req.headersDistinct;
    if (active.signal.aborted || single(requestHeaders.host) !== authority) {
      reply(403, failed);
      return;
    }
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
      });
      res.end(page(baseUrl, options.accountHint));
      return;
    }
    if (req.method !== "POST" || req.url !== "/api/credential") {
      reply(404, failed);
      return;
    }
    if (
      single(requestHeaders.origin) !== origin ||
      !timingSafeEqual(
        expected,
        digest(single(requestHeaders["x-bzt-init"]) ?? ""),
      )
    ) {
      reply(403, failed);
      return;
    }
    if (single(requestHeaders["content-type"]) !== "application/json") {
      reply(415, failed);
      return;
    }
    if (busy) {
      reply(409, failed);
      return;
    }
    busy = true;
    try {
      const form = await readForm(req.iterator({ destroyOnReturn: false }));
      if (!form || !req.complete) throw credentialInitError("凭据表单不合法。");
      active.signal.throwIfAborted();
      const input = { baseUrl, ...form };
      await options.validate(input, active.signal);
      active.signal.throwIfAborted();
      saving = true;
      const result = await writeCredentials(
        { homeDir: options.homeDir, ...input },
        {
          restrictToCurrentUser: (path) =>
            restrictWindowsAcl(path, options.windowsSystemRoot),
          signal: active.signal,
        },
      );
      if (!result.saved) {
        aclFailed = true;
        throw credentialInitError("Windows 凭据权限收紧失败。", true);
      }
      await finish({ status: "saved", ...result }, 200, { ok: true });
    } catch {
      if (active.signal.aborted) return;
      attempts++;
      if (attempts >= attemptLimit) {
        await finish(
          { status: "attempt-limit", ...(aclFailed && { acl: "failed" }) },
          400,
          failed,
        );
      } else if (!res.destroyed) {
        reply(400, failed);
      }
    } finally {
      saving = false;
      busy = false;
      if (active.signal.aborted) outcome.resolve({ status: "timeout" });
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, loopback, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch {
    throw credentialInitError("无法启动本机凭据初始化页面。");
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    await stop(true);
    throw credentialInitError("无法确定本机凭据初始化地址。");
  }
  authority = loopback + ":" + address.port;
  origin = "http://" + authority;
  const timer = setTimeout(() => {
    void stop(true);
    // A rename already submitted to the OS may still succeed. Report the actual outcome.
    if (!saving) outcome.resolve({ status: "timeout" });
  }, timeoutMs);
  try {
    const opening = options.open(origin + "/#init=" + token);
    token = "";
    void Promise.resolve(opening).catch(() => {
      if (!active.signal.aborted)
        outcome.reject(credentialInitError("无法打开本机凭据初始化页面。"));
    });
    return await outcome.promise;
  } catch {
    throw credentialInitError("无法打开本机凭据初始化页面。");
  } finally {
    clearTimeout(timer);
    await stop(true);
  }
}

export async function runSetupCredentialInit(
  runtime: WorkbenchRuntime,
  options: CredentialInitPage,
): Promise<CredentialInitResult> {
  return runCredentialInit({
    ...options,
    windowsSystemRoot: runtime.env.SystemRoot ?? runtime.env.SYSTEMROOT,
    ...(await prepareCredentialValidation(runtime)),
  });
}
