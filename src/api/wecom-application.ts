import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { requestWecomApplication } from "./internal/wecom-application-transport.ts";

const nonEmpty = z.string().trim().min(1);
const credentialsSchema = z.strictObject({
  corpId: z.string().regex(/^[A-Za-z0-9_-]{3,96}$/u),
  agentId: z.int().positive(),
  recipient: z
    .string()
    .regex(/^[\w.@-]{1,64}$/u)
    .refine((userId) => !/^@?all$/iu.test(userId)),
  secret: z.string().regex(/^[^\s\p{C}]{1,512}$/u),
});
const success = z.object({ errcode: z.literal(0) });
const tokenSchema = success.extend({
  access_token: nonEmpty,
  expires_in: z.int().positive().optional(),
});
const appSchema = success.extend({
  agentid: z.int().positive(),
  close: z.literal(0),
});
const memberSchema = success.extend({
  userid: nonEmpty,
  status: z.literal(1).optional(),
});
const receiptSchema = z.object({
  errcode: z.int(),
  msgid: nonEmpty.optional(),
  invaliduser: z.string().optional(),
  unlicenseduser: z.string().optional(),
  invalidparty: z.string().optional(),
  invalidtag: z.string().optional(),
});

export type WecomDeliveryResult = "accepted" | "failed" | "unknown";
export type PrepareTaskDelivery = (
  signal: AbortSignal,
) => Promise<
  ((signal: AbortSignal) => Promise<WecomDeliveryResult>) | undefined
>;

export function createWecomApplicationSender(
  credentials: z.input<typeof credentialsSchema>,
  entry: string,
  clock: Clock,
): PrepareTaskDelivery {
  const parsed = credentialsSchema.safeParse(credentials);
  const url = URL.parse(entry);
  if (
    !parsed.success ||
    !url ||
    url.protocol !== "https:" ||
    url.href !== url.origin + "/"
  ) {
    return async () => undefined;
  }
  const { corpId, agentId, recipient, secret } = parsed.data;
  let cache: { value: string; validUntil: number } | undefined;
  return async (signal) => {
    if (signal.aborted) return;
    let token = cache && clock() < cache.validUntil ? cache.value : undefined;
    if (!token) {
      const response = await requestWecomApplication(
        "/cgi-bin/gettoken",
        { corpid: corpId, corpsecret: secret },
        signal,
      );
      const result = tokenSchema.safeParse(response.body);
      if (response.http !== 200 || !result.success) return;
      token = result.data.access_token;
      const cacheMs =
        Math.max(0, Math.min(7_200, result.data.expires_in ?? 0) - 60) * 1000;
      cache = { value: token, validUntil: clock() + cacheMs };
    }
    const auth = { access_token: token };
    const app = await requestWecomApplication(
      "/cgi-bin/agent/get",
      { ...auth, agentid: String(agentId) },
      signal,
    );
    const appData = appSchema.safeParse(app.body);
    if (
      app.http !== 200 ||
      !appData.success ||
      appData.data.agentid !== agentId
    ) {
      cache = undefined;
      return;
    }
    // user/get is limited to members the authenticated application can view.
    const member = await requestWecomApplication(
      "/cgi-bin/user/get",
      { ...auth, userid: recipient },
      signal,
    );
    const memberData = memberSchema.safeParse(member.body);
    if (
      member.http !== 200 ||
      !memberData.success ||
      memberData.data.userid.toLowerCase() !== recipient.toLowerCase()
    ) {
      cache = undefined;
      return;
    }
    return async (dispatchSignal) => {
      const result = await requestWecomApplication(
        "/cgi-bin/message/send",
        auth,
        dispatchSignal,
        {
          touser: recipient,
          agentid: agentId,
          msgtype: "textcard",
          textcard: {
            title: "有新任务待处理",
            description: "请打开工作台查看。",
            url: url.href,
            btntxt: "打开工作台",
          },
        },
      );
      const receipt = receiptSchema.safeParse(result.body);
      if (!receipt.success) return "unknown";
      const {
        errcode,
        msgid,
        invaliduser,
        unlicenseduser,
        invalidparty,
        invalidtag,
      } = receipt.data;
      if (errcode === 40014 || errcode === 42001) cache = undefined;
      if (
        errcode !== 0 ||
        invaliduser?.trim() ||
        unlicenseduser?.trim() ||
        invalidparty?.trim() ||
        invalidtag?.trim()
      )
        return "failed";
      return result.http === 200 && msgid ? "accepted" : "unknown";
    };
  };
}
