import { z } from "zod";

export const centralReadTools: ReadonlySet<string> = new Set([
  "get_my_work",
  "query_stories",
  "get_story_progress",
  "get_plan_progress",
]);

export const agentPaths = {
  login: "/api/agent/login",
  call: "/api/agent/call",
  logout: "/api/agent/logout",
} as const;

export const agentLoginSchema = z.strictObject({
  instanceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  baseUrl: z.string().max(2048),
  account: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(4096),
});

export const agentCallSchema = z.strictObject({
  tool: z.string().min(1).max(64),
  input: z.record(z.string(), z.unknown()),
});
