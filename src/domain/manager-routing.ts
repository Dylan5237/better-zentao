import type { Task } from "../core/dto/task.ts";

type TaskRoute = Pick<
  Task,
  "product" | "module" | "type" | "name" | "desc" | "assignedTo"
>;
type Lead = "testLead" | "designLead" | "devLead";
type Leads = Readonly<Partial<Record<Lead, string>>>;
interface Scope {
  readonly modules: Readonly<Record<string, Leads>>;
  readonly moduleDefaults: Readonly<Record<string, Leads>>;
  readonly teams: Readonly<
    Record<
      string,
      {
        readonly lead: string;
        readonly members: readonly string[];
        readonly executionKinds?: readonly string[];
      }
    >
  >;
}

function classify(value: string): Lead | undefined {
  if (/^(?:test|qa|acceptance|测试|验收)$/iu.test(value)) return "testLead";
  if (/^(?:design|ui|review|handoff|设计|评审|传递|移交|原型)$/iu.test(value))
    return "designLead";
  if (/^(?:devel|dev|interface|integration|研发|开发|接口|联调)$/iu.test(value))
    return "devLead";
}

export function resolveTaskDeadlineManager(
  task: TaskRoute,
  config: Scope,
):
  | { account: string }
  | { reasonCode: "manager_not_configured" | "manager_ambiguous" } {
  const tag = /\[bzt:stage=([a-z_]+)\]/iu.exec(task.desc ?? "")?.[1];
  const prefix = /^(?:【([^】]+)】|\[([^\]]+)\])/u.exec(task.name);
  const plainPrefix = /^([\p{L}]+)(?:[:：\s_-])/u.exec(task.name)?.[1];
  const field =
    classify(tag ?? "") ??
    classify(prefix?.[1] ?? prefix?.[2] ?? plainPrefix ?? "") ??
    classify(task.type) ??
    "devLead";
  const configured =
    config.modules[String(task.product) + ":" + String(task.module)]?.[field] ??
    config.moduleDefaults[String(task.product)]?.[field];
  if (configured) return { account: configured };

  const matches = new Set(
    Object.entries(config.teams)
      .filter(
        ([key, team]) =>
          (team.lead === task.assignedTo ||
            team.members.some((member) => member === task.assignedTo)) &&
          (classify(key) === field ||
            team.executionKinds?.some((kind) => classify(kind) === field)),
      )
      .map(([, team]) => team.lead),
  );
  if (matches.size > 1) return { reasonCode: "manager_ambiguous" };
  const account = matches.values().next().value;
  return account ? { account } : { reasonCode: "manager_not_configured" };
}
