import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";
import { SecurityCheckError } from "../../services/credential-file-access.ts";
import {
  credentialInitError,
  normalizeCredentialInstance,
  prepareCredentialValidation,
  writeCredentials,
  type CredentialInput,
  type CredentialWriteResult,
} from "../../services/credentials.ts";
import type { CentralDestination } from "../../services/setup-registration.ts";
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
  central?: CentralDestination;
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

function page(
  baseUrl: string,
  accountHint = "",
  central?: CentralDestination,
): string {
  const notice = central
    ? "登录时将把禅道账号和密码发送至集中服务 " +
      escapeAttribute(central.origin) +
      "（实例 " +
      escapeAttribute(central.instance) +
      "）验证。请核对地址后再提交。凭据保存在本机当前用户目录。"
    : "better-zentao 只在本机使用禅道。账号和密码只保存在这台电脑的当前用户目录，不会出现在 Agent 对话里";
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 better-zentao</title>
<style>
  :root {
    --bg: #f4f6fb;
    --card: #ffffff;
    --ink: #0f172a;
    --muted: #475569;
    --border: #d8e0ec;
    --field: #ffffff;
    --readonly: #f8fafc;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --ring: rgba(37, 99, 235, 0.22);
    --ok-bg: #ecfdf5;
    --ok-fg: #047857;
    --err-bg: #fef2f2;
    --err-fg: #b91c1c;
    --info-bg: #eff6ff;
    --info-fg: #1d4ed8;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b1220;
      --card: #111827;
      --ink: #f1f5f9;
      --muted: #94a3b8;
      --border: #263244;
      --field: #0f172a;
      --readonly: #162033;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --ring: rgba(59, 130, 246, 0.32);
      --ok-bg: rgba(16, 185, 129, 0.14);
      --ok-fg: #6ee7b7;
      --err-bg: rgba(239, 68, 68, 0.14);
      --err-fg: #fca5a5;
      --info-bg: rgba(59, 130, 246, 0.14);
      --info-fg: #93c5fd;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    display: grid;
    place-items: center;
    padding: 24px 16px;
    background: var(--bg);
    color: var(--ink);
    font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .card {
    width: min(100%, 440px);
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 28px 26px;
    box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
  }
  .badge {
    display: inline-block;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: var(--info-bg);
    color: var(--info-fg);
    margin-bottom: 10px;
  }
  h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.3; }
  .lead { margin: 0 0 18px; font-size: 13.5px; color: var(--muted); }
  form { display: grid; gap: 14px; }
  label { display: grid; gap: 6px; font-size: 13.5px; font-weight: 500; }
  input, button { font: inherit; border-radius: 8px; }
  input {
    width: 100%;
    padding: 9px 11px;
    border: 1px solid var(--border);
    background: var(--field);
    color: var(--ink);
  }
  input[readonly] { background: var(--readonly); color: var(--muted); }
  input:focus-visible, button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    box-shadow: 0 0 0 3px var(--ring);
  }
  .hint { font-size: 12px; font-weight: 400; color: var(--muted); }
  button {
    margin-top: 4px;
    padding: 10px 14px;
    border: 0;
    background: var(--accent);
    color: #fff;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover:not(:disabled) { background: var(--accent-hover); }
  button:disabled { opacity: 0.65; cursor: wait; }
  #status {
    margin: 14px 0 0;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 13.5px;
    display: none;
  }
  #status[data-state] { display: block; }
  #status[data-state="loading"] { background: var(--info-bg); color: var(--info-fg); }
  #status[data-state="ok"] { background: var(--ok-bg); color: var(--ok-fg); }
  #status[data-state="error"] { background: var(--err-bg); color: var(--err-fg); }
</style>
<main class="card">
  <span class="badge">本机凭据初始化 · ${central ? "集中接入" : "仅本地使用"}</span>
  <h1>登录 better-zentao</h1>
  <p class="lead">${notice}</p>
  <form autocomplete="off">
    <label>禅道实例<input value="${escapeAttribute(baseUrl)}" readonly></label>
    <label>禅道登录名（不是姓名）<input id="account" value="${escapeAttribute(accountHint)}" autocomplete="off" required maxlength="256"><span class="hint">请填写用于登录禅道的英文或工号账号；密码验证通过后才会写入本机。</span></label>
    <label>密码<input id="password" type="password" autocomplete="off" required maxlength="4096"></label>
    <button id="save" type="submit">验证并保存</button>
  </form>
  <p id="status" role="status"></p>
</main>
<script>
  const token = new URLSearchParams(location.hash.slice(1)).get("init");
  history.replaceState(null, "", "/");
  const account = document.getElementById("account");
  const password = document.getElementById("password");
  const save = document.getElementById("save");
  const status = document.getElementById("status");
  function setStatus(state, text) {
    status.dataset.state = state;
    status.textContent = text;
  }
  if (!token) {
    setStatus("error", "请通过本机接入入口打开此页面。");
    save.disabled = true;
  } else {
    (account.value.trim() ? password : account).focus();
  }
  document.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!token || save.disabled) return;
    if (!account.value.trim()) {
      setStatus("error", "请输入禅道登录名。");
      account.focus();
      return;
    }
    save.disabled = true;
    setStatus("loading", "正在验证…");
    const body = JSON.stringify({ account: account.value, password: password.value });
    password.value = "";
    try {
      const response = await fetch("/api/credential", {
        method: "POST", mode: "same-origin", credentials: "omit", redirect: "error",
        headers: { "Content-Type": "application/json", "X-Bzt-Init": token },
        body,
      });
      if (response.ok) {
        setStatus("ok", "已保存，可以关闭此页，回到 WorkBuddy 继续");
        return;
      }
      if (response.status === 503) {
        const failure = await response.json();
        setStatus("error", failure.message);
        return;
      }
      setStatus("error", "无法验证或保存凭据，请检查账号或密码后重试。");
    } catch {
      setStatus("error", "初始化页面已关闭，请重新打开本机接入入口。");
    }
    save.disabled = false;
    password.focus();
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

async function listenForBrowser(server: ReturnType<typeof createServer>) {
  // Custom OS ephemeral ranges may include browser-blocked ports such as 4045.
  // Select from IANA's private range and let listen acquire the port atomically.
  for (let attempt = 0; attempt < 16; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), loopback);
      await once(server, "listening");
      return;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        (error.code === "EADDRINUSE" || error.code === "EACCES")
      ))
        break;
    }
  }
  throw credentialInitError("无法启动本机凭据初始化页面。");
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
      result: CredentialInitResult | SecurityCheckError,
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
      if (result instanceof SecurityCheckError) outcome.reject(result);
      else outcome.resolve(result);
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
      res.end(page(baseUrl, options.accountHint, options.central));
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
          windowsSystemRoot: options.windowsSystemRoot,
          signal: active.signal,
        },
      );
      if (!result.saved) {
        aclFailed = true;
        throw credentialInitError("Windows 凭据权限收紧失败。", true);
      }
      await finish({ status: "saved", ...result }, 200, { ok: true });
    } catch (error) {
      if (active.signal.aborted) return;
      if (error instanceof SecurityCheckError) {
        await finish(error, 503, {
          ok: false,
          code: error.code,
          message: error.message,
        });
        return;
      }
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

  await listenForBrowser(server);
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
  } catch (error) {
    if (error instanceof SecurityCheckError) throw error;
    throw credentialInitError("无法打开本机凭据初始化页面。");
  } finally {
    clearTimeout(timer);
    await stop(true);
  }
}

export async function runSetupCredentialInit(
  runtime: WorkbenchRuntime,
  options: CredentialInitPage,
  validate?: CredentialInitOptions["validate"],
): Promise<CredentialInitResult> {
  return runCredentialInit({
    ...options,
    windowsSystemRoot: runtime.env.SystemRoot ?? runtime.env.SYSTEMROOT,
    ...(await prepareCredentialValidation(runtime)),
    ...(validate && { validate }),
  });
}
