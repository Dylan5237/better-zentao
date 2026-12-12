import { loginForm, readForm } from "../../contracts/colleague.ts";
import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { z } from "zod";
import { type createColleagueClient, PortalError } from "./client.ts";

const empty = z.strictObject({});

const nonce = () => randomBytes(32).toString("hex");
const idleMs = 15 * 60_000;

async function parseBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    if (!Buffer.isBuffer(part) || (size += part.length) > 32_768) return;
    chunks.push(part);
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
    return data;
  } catch {
    return;
  }
}

interface PageOptions {
  assets: { html: string; style: string; script: string };
  client: ReturnType<typeof createColleagueClient>;
  clock: () => number;
  onClaim?: () => void;
  onStop?: () => void;
}

export async function startColleaguePage({
  assets,
  client,
  clock,
  onClaim,
  onStop,
}: PageOptions) {
  const host = "127.0.0.1";
  let origin = "";
  let launch = nonce();
  let windowKey = "";
  let generation = 0;
  let signedIn = false;
  let busy = false;
  let last = clock();
  let stopped = false;
  const files = new Map([
    ["/", { type: "text/html", body: assets.html }],
    ["/today.css", { type: "text/css", body: assets.style }],
    ["/today.js", { type: "text/javascript", body: assets.script }],
  ]);
  const expired = () => clock() - last >= (windowKey ? idleMs : 2 * 60_000);

  function invalidate() {
    generation++;
    signedIn = false;
    return client.logout();
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    function json(status: number, value: unknown) {
      res
        .writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
        })
        .end(JSON.stringify(value));
    }
    const deny = () => json(403, { code: "PERMISSION_DENIED" });
    const expiredReply = () => json(401, { code: "AUTH_FAILED" });
    const invalid = () => json(400, { code: "INVALID_INPUT" });
    const missing = () => json(404, { code: "NOT_FOUND" });
    if (stopped || "http://" + req.headers.host !== origin) return deny();
    const path = req.url ?? "";
    if (req.method === "GET") {
      const file = files.get(path);
      if (!file) return missing();
      res
        .writeHead(200, { "Content-Type": file.type + "; charset=utf-8" })
        .end(file.body);
      return;
    }
    if (
      req.method !== "POST" ||
      req.headers.origin !== origin ||
      req.headers["content-type"]?.split(";")[0]?.trim() !==
        "application/json" ||
      (req.headers["sec-fetch-site"] &&
        req.headers["sec-fetch-site"] !== "same-origin")
    )
      return deny();
    const credential = req.headers["x-bzt-window"];
    if (!credential || credential !== (path === "/window" ? launch : windowKey))
      return deny();
    const stamp = generation;
    const body = await parseBody(req);
    if (stopped || stamp !== generation) return expiredReply();
    if (expired()) {
      await invalidate();
      return expiredReply();
    }
    if (path === "/window") {
      if (!launch || windowKey || !empty.safeParse(body).success) return deny();
      launch = "";
      windowKey = nonce();
      last = clock();
      onClaim?.();
      return json(200, { key: windowKey });
    }
    if (path === "/logout" || path === "/close") {
      if (!empty.safeParse(body).success) return invalid();
      const closing = path === "/close";
      if (closing) windowKey = "";
      const ok = await invalidate();
      json(200, { ok });
      if (closing) void close();
      return;
    }
    if (path !== "/login" && path !== "/read") return missing();
    if (busy) return json(409, { code: "BUSY" });
    busy = true;
    try {
      let value: unknown;
      if (path === "/login") {
        if (signedIn) return deny();
        const form = loginForm.safeParse(body);
        if (!form.success) return invalid();
        value = await client.login(form.data);
      } else {
        if (!signedIn) return expiredReply();
        const form = readForm.safeParse(body);
        if (!form.success) return invalid();
        value = await client.read(form.data.group, form.data.month);
      }
      if (stamp !== generation || stopped || res.destroyed) {
        if (stamp === generation) await invalidate();
        return expiredReply();
      }
      signedIn = true;
      last = clock();
      return json(200, value);
    } catch (error) {
      if (stamp !== generation) return expiredReply();
      await invalidate();
      const code =
        error instanceof PortalError ? error.code : "ZENTAO_UNAVAILABLE";
      const status =
        code === "AUTH_FAILED" ? 401 : code === "PERMISSION_DENIED" ? 403 : 502;
      return json(status, { code });
    } finally {
      busy = false;
    }
  }

  const server = createServer(
    { maxHeaderSize: 8192, requestTimeout: 15000 },
    (req, res) => {
      void handle(req, res).catch(() => res.destroy());
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const bound = server.address();
  if (!bound || typeof bound === "string")
    throw new PortalError("CONFIG_MISSING");
  origin = "http://" + host + ":" + bound.port;
  const timer = setInterval(() => {
    if (expired()) void close();
  }, 5000);
  timer.unref();
  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    stopped = true;
    clearInterval(timer);
    closing = Promise.all([
      invalidate(),
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
    ]).then(() => {
      onStop?.();
    });
    return closing;
  }
  return { launchUrl: origin + "/#launch=" + launch, close };
}
