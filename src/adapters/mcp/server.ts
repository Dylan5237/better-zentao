import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { allTools } from "../../contracts/tools/index.ts";
import { centralReadTools } from "../../contracts/central-agent.ts";
import { createWorkbench, projectToolError } from "../../services/workbench.ts";
import type { Workbench, WorkbenchRuntime } from "../../services/workbench.ts";
import { renderScheduleHtml } from "../cli/render/schedule-html.ts";
import type { AgentCallResult } from "./central-client.ts";

interface CentralBackend {
  call(tool: string, input: unknown): Promise<AgentCallResult>;
  close(): Promise<void>;
}

type McpBackend =
  { local: ReturnType<typeof createWorkbench> } | { central: CentralBackend };

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dereferenceSchema(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

function expandSchemaNodes(
  root: unknown,
  nodes: readonly unknown[],
): Record<string, unknown>[] {
  const queue: unknown[] = [...nodes];
  const seen = new Set<object>();
  const expanded: Record<string, unknown>[] = [];
  while (queue.length) {
    const node = queue.shift();
    if (!isRecord(node) || seen.has(node)) continue;
    seen.add(node);
    expanded.push(node);
    if (typeof node.$ref === "string") {
      const target = dereferenceSchema(root, node.$ref);
      if (target !== undefined) queue.push(target);
    }
    for (const combinator of ["oneOf", "anyOf", "allOf"] as const) {
      const branches = node[combinator];
      if (Array.isArray(branches)) {
        for (const branch of branches) {
          const item: unknown = branch;
          queue.push(item);
        }
      }
    }
  }
  return expanded;
}

export function sanitizeIssuePath(
  rootSchema: unknown,
  path: readonly PropertyKey[],
): string {
  let current: unknown[] = [rootSchema];
  const sanitized: string[] = [];
  for (const segment of path) {
    const nodes = expandSchemaNodes(rootSchema, current);
    if (typeof segment === "number") {
      sanitized.push(String(segment));
      const next: unknown[] = [];
      for (const node of nodes) {
        const items = node.items;
        if (Array.isArray(items)) {
          if (segment >= 0 && segment < items.length) next.push(items[segment]);
        } else if (isRecord(items)) {
          next.push(items);
        }
        const prefixItems = node.prefixItems;
        if (
          Array.isArray(prefixItems) &&
          segment >= 0 &&
          segment < prefixItems.length
        )
          next.push(prefixItems[segment]);
      }
      current = next;
      continue;
    }
    if (typeof segment === "string") {
      const staticMatches: unknown[] = [];
      for (const node of nodes) {
        const properties = node.properties;
        if (isRecord(properties) && Object.hasOwn(properties, segment))
          staticMatches.push(properties[segment]);
      }
      if (staticMatches.length) {
        sanitized.push(segment);
        current = staticMatches;
        continue;
      }
      sanitized.push("*");
      const dynamicNext: unknown[] = [];
      for (const node of nodes) {
        if (isRecord(node.additionalProperties))
          dynamicNext.push(node.additionalProperties);
        if (isRecord(node.patternProperties))
          dynamicNext.push(...Object.values(node.patternProperties));
      }
      current = dynamicNext;
      continue;
    }
    sanitized.push("*");
    current = [];
  }
  return sanitized.join(".");
}

function register<Input extends z.ZodType>(
  contract: { input: Input; output: z.ZodType; description: string },
  run: (services: Workbench, input: z.output<Input>, raw: unknown) => unknown,
) {
  const inputSchema = ToolSchema.shape.inputSchema.parse({
    ...z.toJSONSchema(contract.input, {
      io: "input",
      target: "draft-07",
      unrepresentable: "any",
    }),
    // MCP requires an object at the root, including for unions of strict objects.
    type: "object",
  });
  return {
    description: contract.description,
    inputSchema,
    async call(name: string, raw: unknown, backend: McpBackend) {
      const input = contract.input.safeParse(raw);
      if (!input.success) {
        let hasUnrecognized = false;
        const fields = [
          ...new Set(
            input.error.issues.flatMap((issue) => {
              if (issue.code === "unrecognized_keys") {
                hasUnrecognized = true;
                return [];
              }
              const safePath = sanitizeIssuePath(inputSchema, issue.path);
              return safePath ? [safePath] : [];
            }),
          ),
        ].slice(0, 8);
        const hintParts: string[] = [];
        if (fields.length) hintParts.push(`请检查字段：${fields.join("、")}`);
        if (hasUnrecognized)
          hintParts.push("存在未定义字段，请核对工具输入 Schema");
        return jsonResult(
          {
            ok: false,
            code: "INVALID_INPUT",
            message: hintParts.length
              ? `工具参数不合法（${hintParts.join("；")}）。`
              : "工具参数不合法，请检查输入字段。",
            ...(fields.length || hasUnrecognized
              ? {
                  details: {
                    ...(fields.length ? { fields } : {}),
                    ...(hasUnrecognized ? { unrecognizedKeys: true } : {}),
                  },
                }
              : {}),
            retryable: false,
          },
          true,
        );
      }
      if ("central" in backend) {
        const result = await backend.central.call(name, raw);
        return result.ok
          ? jsonResult(contract.output.parse(result.value))
          : jsonResult(result.error, true);
      }
      return jsonResult(
        contract.output.parse(
          await run(await backend.local.get(), input.data, raw),
        ),
      );
    },
  };
}

const tools = {
  resolve_context: register(
    allTools.resolve_context,
    ({ directory }, _input, raw) => directory.resolveContext(raw),
  ),
  get_my_work: register(allTools.get_my_work, ({ tracking }, _input, raw) =>
    tracking.getMyWork(raw),
  ),
  get_team_work: register(allTools.get_team_work, ({ tracking }, _input, raw) =>
    tracking.getTeamWork(raw),
  ),
  get_member_schedule: register(
    allTools.get_member_schedule,
    async ({ schedule, reportDir }, input, raw) => {
      const result = allTools.get_member_schedule.output.parse(
        await schedule.getMemberSchedule(raw),
      );
      if (input.format !== "html") return result;
      try {
        await mkdir(reportDir, { recursive: true, mode: 0o700 });
        const stamp = result.scope.asOf.replaceAll(/[^\d]/gu, "");
        const file = join(reportDir, `schedule-${stamp}-${randomUUID()}.html`);
        await writeFile(file, renderScheduleHtml(result), {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx",
        });
        return {
          ...result,
          links: [
            ...(result.links ?? []),
            { label: "本地成员排期报告", url: pathToFileURL(file).href },
          ],
          hints: [...(result.hints ?? []), "可打开本地成员排期报告查看 HTML。"],
        };
      } catch {
        return {
          ...result,
          hints: [
            ...(result.hints ?? []),
            "本地排期 HTML 报告写入失败，已返回表格数据。",
          ],
        };
      }
    },
  ),
  query_stories: register(allTools.query_stories, ({ tracking }, _input, raw) =>
    tracking.queryStories(raw),
  ),
  get_story_progress: register(
    allTools.get_story_progress,
    ({ tracking }, _input, raw) => tracking.getStoryProgress(raw),
  ),
  create_story: register(allTools.create_story, (services, _input, raw) =>
    services.createStory(raw),
  ),
  import_stories: register(allTools.import_stories, (services, _input, raw) =>
    services.importStories(raw),
  ),
  assign_story: register(allTools.assign_story, (services, _input, raw) =>
    services.assignStory(raw),
  ),
  scan_workflow_risks: register(
    allTools.scan_workflow_risks,
    ({ risk }, _input, raw) => risk.scanWorkflowRisks(raw),
  ),
  confirm_operation: register(allTools.confirm_operation, (services, input) =>
    services.confirmOperation(input),
  ),
  get_operation: register(allTools.get_operation, (services, input) =>
    services.getOperation(input),
  ),
  get_plan_progress: register(
    allTools.get_plan_progress,
    ({ management }, _input, raw) => management.getPlanProgress(raw),
  ),
  get_monthly_dev_queue: register(
    allTools.get_monthly_dev_queue,
    ({ management }, _input, raw) => management.getMonthlyDevQueue(raw),
  ),
  decompose_stories: register(
    allTools.decompose_stories,
    (services, _input, raw) => services.decomposeStories(raw),
  ),
  handoff_story: register(allTools.handoff_story, (services, _input, raw) =>
    services.handoffStory(raw),
  ),
  reschedule_story: register(
    allTools.reschedule_story,
    (services, _input, raw) => services.rescheduleStory(raw),
  ),
  close_stories: register(allTools.close_stories, (services, _input, raw) =>
    services.closeStories(raw),
  ),
  set_story_meta: register(allTools.set_story_meta, (services, _input, raw) =>
    services.setStoryMeta(raw),
  ),
} satisfies Record<keyof typeof allTools, unknown>;

function isDeleteToolRequest(name: string): boolean {
  return /(?:^|[._-])delete(?:$|[._-])|delete_story/iu.test(name);
}

function isToolName(name: string): name is keyof typeof tools {
  return Object.hasOwn(tools, name);
}

// docs/07 §1。get_my_work 可推进已读，成员排期可导出文件，预览会落操作计划。
const readOnlyTools: ReadonlySet<string> = new Set([
  "resolve_context",
  "get_team_work",
  "query_stories",
  "get_story_progress",
  "scan_workflow_risks",
  "get_operation",
  "get_plan_progress",
  "get_monthly_dev_queue",
] satisfies Array<keyof typeof tools>);

// 与分发清单使用同一构建参数，避免升级后宿主仍把所有版本显示成 0.0.0。
declare const __BZT_BUNDLE_VERSION__: string;

export function createMcpServer(
  runtime?: WorkbenchRuntime,
  central?: CentralBackend,
): Server {
  const backend: McpBackend = central
    ? { central }
    : { local: createWorkbench(runtime) };
  const server = new Server(
    {
      name: "better-zentao",
      version:
        typeof __BZT_BUNDLE_VERSION__ === "undefined"
          ? "0.0.0-dev"
          : __BZT_BUNDLE_VERSION__,
    },
    { capabilities: { tools: {} } },
  );
  server.onclose = () => {
    if ("local" in backend) backend.local.close();
    else void backend.central.close();
  };
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(tools)
      .filter(([name]) => "local" in backend || centralReadTools.has(name))
      .map(([name, { description, inputSchema }]) => ({
        name,
        description,
        inputSchema,
        ...(readOnlyTools.has(name)
          ? { annotations: { readOnlyHint: true } }
          : {}),
      })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      if ("central" in backend && !centralReadTools.has(params.name))
        return jsonResult(
          {
            ok: false,
            code: "PERMISSION_DENIED",
            message: "当前集中入口未开放该工具。",
            retryable: false,
          },
          true,
        );
      if (!isToolName(params.name))
        return jsonResult(
          isDeleteToolRequest(params.name)
            ? {
                ok: false,
                code: "CAPABILITY_CLI_ONLY",
                message:
                  "删除操作属于 W3 高危能力，不开放给 MCP，请改用 CLI（bzt delete）。",
                retryable: false,
              }
            : {
                ok: false,
                code: "INVALID_INPUT",
                message: "当前没有此 MCP 工具。",
                retryable: false,
              },
          true,
        );
      return await tools[params.name].call(
        params.name,
        params.arguments ?? {},
        backend,
      );
    } catch (error) {
      return jsonResult(projectToolError(error, runtime?.env), true);
    }
  });
  return server;
}

export async function startMcpServer(
  runtime?: WorkbenchRuntime,
  central?: CentralBackend,
): Promise<void> {
  await createMcpServer(runtime, central).connect(new StdioServerTransport());
}
