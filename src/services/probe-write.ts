import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { getCapability } from "../api/capabilities.ts";
import { createZentaoReadClient } from "../api/client.ts";
import type { ZentaoReadClient } from "../api/client.ts";
import { getCurrentUser, getInstanceConfig } from "../api/org.ts";
import {
  createProbeWriteSession,
  ISSUE_12_PROBE_SCOPE,
  isManualProbeAction,
  parseManualProbeRequest,
} from "../api/probe-write.ts";
import type {
  ManualProbeAction,
  ProbeDraft,
  ProbeManualPreview,
  ProbeRequest,
  ProbeWriteResponse,
  ProbeWriteScope,
} from "../api/probe-write.ts";
import {
  getStoryDetailV2,
  getStoryDetail,
  listProductStories,
} from "../api/story.ts";
import { listExecutionTasks } from "../api/task.ts";
import { formatLocalDate, parseZentaoDateTime } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import { loadConfig, PROBE_PRODUCT_ID } from "../core/config.ts";
import type { ConfigEnv } from "../core/config.ts";
import type { StoryDetail } from "../core/dto/story.ts";
import type { Task, TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import { detectStage } from "../domain/stage.ts";
import {
  buildStoryHtmlSpec,
  parseStoryRoleTag,
  updateStoryHtmlSpec,
} from "../domain/story-html-spec.ts";
import type { StoryRoleTagFormat } from "../domain/story-html-spec.ts";

const storyCandidates = [
  "story.edit.fields",
  "story.change",
  "story.reopen",
] as const;
const taskCandidates = [
  "task.create.subtask",
  "task.edit",
  "task.assign",
  "task.start",
  "task.pause",
  "task.restart",
  "task.cancel",
  "task.activate",
  "task.comment",
] as const;
type StoryCandidate = (typeof storyCandidates)[number];
type TaskCandidate = (typeof taskCandidates)[number];
const storyProbes = [
  "story.create",
  "story.assign",
  "story.comment",
  "story.edit",
  "story.activate",
  "story.close",
  "story.create.plan",
  "story.create.design",
  "story.create.feedbackBy",
] as const;
const executionProbes = [
  "story.linkExecution",
  "task.create",
  "task.close",
] as const;
const relationProbes = ["story.linkStory", "requirement.linkStory"] as const;
type StoryProbe = (typeof storyProbes)[number];
type ExecutionProbe = (typeof executionProbes)[number];
type Probe =
  | StoryProbe
  | ExecutionProbe
  | StoryCandidate
  | TaskCandidate
  | ManualProbeAction
  | (typeof relationProbes)[number]
  | "requirement.unlinkStory";
type IdRequest = Extract<ProbeRequest, { action: StoryProbe; id: number }>;
type Session = Awaited<ReturnType<typeof createProbeWriteSession>>;

type WriteCli = {
  readonly action: "write";
  readonly product?: string;
  readonly config?: string;
  readonly capability?: string;
  readonly all?: boolean;
  readonly assignee?: string;
  readonly visibleTag?: boolean;
  readonly out?: string;
  readonly issue12?: boolean;
  readonly requirement?: string;
  readonly manualFacts?: boolean;
  readonly dryRun?: boolean;
};
type CleanupCli = {
  readonly action: "cleanup";
  readonly product?: string;
  readonly config?: string;
  readonly story?: string;
};

interface ProbeOptions {
  readonly env: ConfigEnv;
  readonly homeDir?: string;
  readonly clock: Clock;
  readonly logSink: (line: string) => void;
  readonly cli: WriteCli | CleanupCli;
  readonly manual?: ManualProbeInput;
}

export interface ManualProbeInput {
  read(
    action: ManualProbeAction,
    id: number,
  ): Promise<Readonly<Record<string, string | number>> | undefined>;
  confirm(preview: ProbeManualPreview): Promise<boolean>;
}

interface Attempt {
  readonly capability: Probe;
  readonly status: "confirmed" | "unknown" | "not_executed" | "failed";
  readonly route?: string;
  readonly httpStatus?: number;
  readonly storyId?: number;
  readonly taskId?: number;
  readonly requirementId?: number;
  readonly skipped?: boolean;
  readonly fields?: readonly string[];
  readonly readback?: { htmlStructure: boolean; roleTag: boolean };
  readonly reason?: string;
}

interface ProbeReport {
  readonly ok: boolean;
  readonly productId: 29;
  readonly reference?: string;
  readonly scope?: ProbeWriteScope;
  readonly attempts: readonly Attempt[];
  readonly cleanup: readonly Attempt[];
  readonly fixtureCount?: number;
  readonly error?: string;
  readonly invalidArgs?: boolean;
  readonly preview?: {
    readonly version: string;
    readonly alreadyRecorded: boolean;
    readonly limits: { stories: number; tasks: number };
    readonly plannedAtMost: { stories: number; tasks: number };
    readonly requirementId?: number;
    readonly manualFacts: boolean;
    readonly recovery?: Awaited<ReturnType<typeof inspectIssue12Ledger>>;
  };
}

function emptyReport(error: string, invalidArgs = false): ProbeReport {
  return {
    ok: false,
    productId: PROBE_PRODUCT_ID,
    attempts: [],
    cleanup: [],
    error,
    invalidArgs,
  };
}

function supportedProbe(value: string | undefined): Probe | undefined {
  if (value !== undefined && isManualProbeAction(value)) return value;
  return [
    ...storyProbes,
    ...executionProbes,
    ...relationProbes,
    ...storyCandidates,
    ...taskCandidates,
  ].find((probe) => probe === value);
}

function journalPath(homeDir: string): string {
  return join(homeDir, ".better-zentao", "probe-issue-12.jsonl");
}

function ledgerExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return false;
      throw error;
    },
  );
}

async function beginIssue12Ledger(
  homeDir: string,
  reference: string,
  startedAt: number,
  identityHash: string,
) {
  await mkdir(join(homeDir, ".better-zentao"), {
    recursive: true,
    mode: 0o700,
  });
  // 独占创建和刷盘早于每一笔远程写。关闭或结果不明均不会释放本轮名额。
  const file = await open(journalPath(homeDir), "wx", 0o600);
  const counts = { story: 0, task: 0 };
  let writeFailed = false;
  const append = async (entry: Record<string, unknown>) => {
    try {
      await file.appendFile(JSON.stringify(entry) + "\n", "utf8");
      await file.sync();
    } catch (error) {
      writeFailed = true;
      throw error;
    }
  };
  try {
    await append({
      event: "begin",
      reference,
      startedAt,
      identityHash,
      productId: PROBE_PRODUCT_ID,
      ...ISSUE_12_PROBE_SCOPE,
    });
  } catch (error) {
    await file.close();
    throw error;
  }
  return {
    append,
    async reserve(
      kind: "story" | "task",
      name: string,
      target: { parent?: number; storyId?: number } = {},
    ) {
      if (writeFailed || counts[kind] >= (kind === "story" ? 4 : 6))
        throw new BztError(
          "PERMISSION_DENIED",
          "Issue #12 本轮创建配额已用尽。",
        );
      counts[kind]++;
      await append({ event: "reserve", kind, name, ...target });
    },
    close: () => file.close(),
  };
}

const localId = z.int().positive();
const ledgerHeader = z.object({
  event: z.literal("begin"),
  reference: z.uuid(),
  identityHash: z.string(),
});
const ledgerReservation = z.object({
  event: z.literal("reserve"),
  kind: z.enum(["story", "task"]),
  name: z.string().max(300),
  storyId: localId.optional(),
  parent: localId.optional(),
});
const ledgerCreateReceipt = z.object({
  event: z.literal("receipt"),
  capability: z.enum(["story.create", "task.create", "task.create.subtask"]),
  reservation: z.string().optional(),
  storyId: localId.optional(),
  taskIds: z.array(localId).optional(),
});
const ledgerResult = z.object({
  event: z.literal("result"),
  attempts: z.array(
    z.object({
      capability: z.string(),
      status: z.string(),
      storyId: localId.optional(),
      taskId: localId.optional(),
    }),
  ),
});

function recoveryReservations(rows: unknown[], reference: string) {
  const results = rows.flatMap((row) => {
    const parsed = ledgerResult.safeParse(row);
    return parsed.success ? parsed.data.attempts : [];
  });
  return rows.flatMap((row, index) => {
    const parsed = ledgerReservation.safeParse(row);
    if (!parsed.success || !parsed.data.name.includes(reference)) return [];
    const entry = parsed.data;
    const create =
      entry.kind === "story"
        ? "story.create"
        : entry.parent === undefined
          ? "task.create"
          : "task.create.subtask";
    // 旧台账按连续的预留、创建回执绑定。新回执还携带创建时的预留名称。
    const next = ledgerCreateReceipt.safeParse(rows[index + 1]);
    const ids = new Set<number>();
    if (
      next.success &&
      next.data.capability === create &&
      (next.data.reservation === undefined ||
        next.data.reservation === entry.name)
    ) {
      if (entry.kind === "task") {
        for (const id of next.data.taskIds ?? []) ids.add(id);
      } else if (next.data.storyId !== undefined) ids.add(next.data.storyId);
    }
    // 只有明确确认的创建结果才能补足首次响应缺失的 ID，且需与预留及回执一致。
    for (const result of results) {
      if (result.status !== "confirmed") continue;
      if (
        entry.kind === "story" &&
        result.storyId !== undefined &&
        (result.capability === "story.create" ||
          result.capability.startsWith("story.create.")) &&
        entry.name === `【WP-05 探查】${result.capability} ${reference}`
      )
        ids.add(result.storyId);
      if (
        entry.kind === "task" &&
        result.capability === create &&
        result.storyId === entry.storyId &&
        result.taskId !== undefined
      )
        ids.add(result.taskId);
    }
    return [{ ...entry, ids: [...ids] }];
  });
}
const ledgerRelationKey = z
  .string()
  .regex(/^(?:story|requirement|epic):[1-9]\d*$/u);
const ledgerLink = z.object({
  event: z.literal("requirement-link-before"),
  storyId: localId,
  requirementId: z.literal(ISSUE_12_PROBE_SCOPE.requirement),
  forward: z.array(localId),
  reverse: z.array(localId),
});

async function inspectIssue12Ledger(
  homeDir: string,
  identityHash: string,
  account: string,
  client: ZentaoReadClient,
  session: Session,
) {
  const raw = await readFile(journalPath(homeDir), "utf8");
  if (raw.length > 1_000_000)
    throw new BztError("INVALID_INPUT", "专项台账异常，请人工核对原始回执。");
  const rows: unknown[] = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        const parsed: unknown = JSON.parse(line);
        return parsed;
      } catch {
        return null;
      }
    });
  const header = ledgerHeader.safeParse(rows[0]);
  if (!header.success || header.data.identityHash !== identityHash)
    throw new BztError(
      "PERMISSION_DENIED",
      "请使用原专项探查实例和账号查看台账。",
    );
  const { reference } = header.data;
  const reservations = recoveryReservations(rows, reference);
  const [stories, tasks] = await Promise.all([
    reservations.some(({ kind, ids }) => kind === "story" && ids.length === 0)
      ? listProductStories(client, PROBE_PRODUCT_ID).catch(() => undefined)
      : undefined,
    reservations.some(({ kind, ids }) => kind === "task" && ids.length === 0)
      ? listExecutionTasks(client, ISSUE_12_PROBE_SCOPE.execution).catch(
          () => undefined,
        )
      : undefined,
  ]);
  const objects = [];
  for (const { kind, name, storyId, parent, ids } of reservations) {
    const matchName = (actual: string) =>
      actual === name || actual === `${name} 字段探查`;
    const storyMatches = (
      story: Pick<
        StoryDetail,
        "title" | "openedBy" | "product" | "module" | "deleted"
      >,
    ) =>
      matchName(story.title) &&
      story.openedBy === account &&
      story.product === PROBE_PRODUCT_ID &&
      story.module === ISSUE_12_PROBE_SCOPE.module &&
      !story.deleted;
    const taskMatches = (
      task: Pick<
        Task,
        | "name"
        | "openedBy"
        | "execution"
        | "module"
        | "story"
        | "parent"
        | "deleted"
        | "project"
        | "product"
      >,
    ) =>
      matchName(task.name) &&
      task.openedBy === account &&
      task.execution === ISSUE_12_PROBE_SCOPE.execution &&
      task.module === ISSUE_12_PROBE_SCOPE.module &&
      task.story === storyId &&
      task.parent === (parent ?? null) &&
      !task.deleted &&
      (task.project == null || task.project === ISSUE_12_PROBE_SCOPE.project) &&
      (task.product == null || task.product === PROBE_PRODUCT_ID);
    const listed =
      kind === "story"
        ? stories?.truncated === false
          ? stories.items.filter(storyMatches)
          : []
        : tasks?.truncated === false
          ? tasks.items.filter(taskMatches)
          : [];
    const candidates = ids.length > 0 ? ids : listed.map(({ id }) => id);
    const id = candidates.length === 1 ? candidates[0] : undefined;
    let status: string | undefined;
    if (id !== undefined && kind === "story") {
      const current = await ownedStory(client, id).catch(() => undefined);
      if (current && storyMatches(current)) status = current.status;
    } else if (id !== undefined && kind === "task") {
      const current = await session.readTask(id).catch(() => undefined);
      if (current?.id === id && taskMatches(current)) status = current.status;
    }
    objects.push(
      status === undefined
        ? { kind, name, status: "unknown" }
        : { kind, id, status },
    );
  }
  const links = [];
  for (const row of rows) {
    const parsed = ledgerLink.safeParse(row);
    if (!parsed.success) continue;
    const { storyId, requirementId, forward, reverse } = parsed.data;
    const target = { storyId, requirementId };
    if (
      !objects.some(
        (entry) => entry.kind === "story" && entry.id === storyId,
      ) ||
      forward.includes(storyId) ||
      reverse.includes(requirementId)
    ) {
      links.push({ ...target, status: "unknown" });
      continue;
    }
    try {
      const [actualForward, actualReverse] = await Promise.all([
        session.readStoryLinks(requirementId, "requirement"),
        session.readStoryLinks(storyId, "story", "requirement"),
      ]);
      const intact =
        forward.every((id) => actualForward.includes(id)) &&
        reverse.every((id) => actualReverse.includes(id));
      const fromRequirement = actualForward.includes(storyId);
      const fromStory = actualReverse.includes(requirementId);
      links.push({
        ...target,
        fromRequirement,
        fromStory,
        status:
          !intact || fromRequirement !== fromStory
            ? "unknown"
            : fromRequirement
              ? "linked"
              : "absent",
      });
    } catch {
      links.push({ ...target, status: "unknown" });
    }
  }
  const finalized = rows.some(
    (row) => z.object({ event: z.literal("result") }).safeParse(row).success,
  );
  return {
    reference,
    finalized,
    incomplete: !finalized || rows.includes(null),
    objects,
    links,
  };
}

function validPath(input?: string): boolean {
  return input === undefined || (input.trim() !== "" && !input.includes("\0"));
}

function validId(input?: string): number | undefined {
  if (input !== undefined && /^[1-9]\d*$/u.test(input)) {
    const id = Number(input);
    if (Number.isSafeInteger(id)) return id;
  }
  return undefined;
}

function errorCode(error: unknown): string {
  return error instanceof BztError ? error.code : "ZENTAO_UNAVAILABLE";
}

function unwrapVisibleFooter(footer: string): string {
  const trimBreaks = (value: string) =>
    value
      .trim()
      .replace(/^(?:<br\s*\/?>\s*)+|(?:\s*<br\s*\/?>)+$/giu, "")
      .trim();
  const wrapper =
    /^<(p|div|span)(?=[\s>])(?:[^"'<>]|"[^"]*"|'[^']*')*>([\s\S]*?)<\/\1\s*>$/iu;
  const unwrap = (value: string) =>
    trimBreaks(wrapper.exec(value)?.[2] ?? value);
  return unwrap(unwrap(trimBreaks(footer)));
}

function storySpecReadback(
  actual: string | null | undefined,
  expected: string,
  format: StoryRoleTagFormat,
): NonNullable<Attempt["readback"]> {
  const normalize = (html: string) => html.replace(/\r\n?/gu, "\n").trim();
  // 构造器把角色标签单独写在正文末行。只容许该页脚的包装变化。
  const expectedBody = normalize(expected.slice(0, expected.lastIndexOf("\n")));
  const spec = normalize(actual ?? "");
  if (!spec.startsWith(expectedBody))
    return { htmlStructure: false, roleTag: false };
  const footer = spec.slice(expectedBody.length).trim();
  if (footer === "") return { htmlStructure: true, roleTag: false };

  const comment = /^<!--\s*bzt:v1\s+[^<>]+-->$/u.test(footer);
  const fragment = comment ? footer : unwrapVisibleFooter(footer);
  const returned =
    comment || /^\[bzt:v1\s+([^[\]\r\n<>]*)\]$/u.test(fragment)
      ? parseStoryRoleTag(fragment)
      : undefined;
  const requested = parseStoryRoleTag(expected);
  return {
    htmlStructure: returned !== undefined,
    roleTag:
      (comment ? "comment" : "visible") === format &&
      returned !== undefined &&
      returned.maintainer === requested?.maintainer &&
      returned.receiver === requested?.receiver &&
      returned.intake === requested?.intake,
  };
}

function draftMatches(
  story: StoryDetail,
  expected: ProbeDraft,
  format: StoryRoleTagFormat,
) {
  const readback = storySpecReadback(story.spec, expected.spec, format);
  const plan = story.plan ?? [];
  return {
    matches:
      story.title === expected.title &&
      story.module === expected.module &&
      story.status === "draft" &&
      story.assignedTo === expected.assignedTo &&
      (expected.plan === undefined
        ? plan.length === 0
        : plan.length === 1 && plan[0] === expected.plan) &&
      story.category === expected.category &&
      (expected.feedbackBy === undefined ||
        story.feedbackBy === expected.feedbackBy) &&
      readback.htmlStructure &&
      readback.roleTag,
    readback,
  };
}

async function ownedStory(
  client: ZentaoReadClient,
  id: number,
): Promise<StoryDetail> {
  const story = await getStoryDetail(client, id);
  if (
    story.id !== id ||
    story.product !== PROBE_PRODUCT_ID ||
    story.deleted === true
  ) {
    throw new BztError("PERMISSION_DENIED", "只允许探查 #29 的研发需求。");
  }
  return story;
}

async function findCreatedStory(
  client: ZentaoReadClient,
  body: ProbeDraft,
  startedAt: number,
): Promise<number | undefined> {
  const { items, truncated } = await listProductStories(
    client,
    PROBE_PRODUCT_ID,
  );
  if (truncated) return undefined;
  const matches = items.filter(
    (story) =>
      story.product === PROBE_PRODUCT_ID &&
      story.deleted !== true &&
      story.title === body.title &&
      story.openedBy === body.assignedTo &&
      typeof story.openedDate === "number" &&
      story.openedDate >= startedAt - 600_000 &&
      story.openedDate <= startedAt + 600_000,
  );
  return matches.length === 1 ? matches[0]?.id : undefined;
}

function isRunDraft(story: StoryDetail, draft: ProbeDraft): boolean {
  return story.title === draft.title && story.openedBy === draft.assignedTo;
}

async function createDraft(
  state: ProbeRun,
  capability: StoryProbe,
  body: ProbeDraft,
): Promise<Attempt> {
  let response: ProbeWriteResponse;
  try {
    await state.ledger?.reserve("story", body.title);
    response = await state.session.send({
      action: "story.create",
      productId: PROBE_PRODUCT_ID,
      body,
    });
  } catch (error) {
    return { capability, status: "not_executed", reason: errorCode(error) };
  }
  if (response.missingFields)
    return {
      capability,
      status: "not_executed",
      fields: response.missingFields,
    };
  const { route, httpStatus } = response;
  const report = { capability, route, httpStatus };
  let id = response.storyId;
  try {
    id ??= await findCreatedStory(state.client, body, state.startedAt);
    if (id === undefined)
      return response.clearlyRejected
        ? { ...report, status: "failed" }
        : {
            ...report,
            status: "unknown",
            reason: "反查尚未找到唯一需求，请按探查编号核对。",
          };
    // 回执误指其他需求时，仍按探查标题反查真实的新对象。清理前复核身份。
    const story = await ownedStory(state.client, id);
    if (!isRunDraft(story, body)) {
      const found = await findCreatedStory(state.client, body, state.startedAt);
      if (found !== undefined) state.created.set(found, body);
      return {
        ...report,
        storyId: found ?? id,
        status: "unknown",
        reason: "创建回执与本次探查需求不匹配。",
      };
    }
    state.created.set(id, body);
    const { matches, readback } = draftMatches(story, body, state.tagFormat);
    const confirmed =
      response.accepted && response.storyId !== undefined && matches;
    if (confirmed) state.recordFixture(capability, id, response);
    return {
      ...report,
      storyId: id,
      readback,
      status: confirmed ? "confirmed" : "unknown",
    };
  } catch (error) {
    const found = await findCreatedStory(
      state.client,
      body,
      state.startedAt,
    ).catch(() => undefined);
    const target = found ?? id;
    if (target !== undefined && !state.created.has(target))
      state.created.set(target, body);
    return {
      ...report,
      storyId: target,
      status: "unknown",
      reason: errorCode(error),
    };
  }
}

interface ProbeRun {
  readonly client: ZentaoReadClient;
  readonly session: Session;
  readonly startedAt: number;
  readonly tagFormat: StoryRoleTagFormat;
  readonly created: Map<number, ProbeDraft | undefined>;
  readonly attemptedTitles: Map<number, string>;
  readonly tasks: Map<number, TaskIdentity>;
  readonly timezone: string;
  readonly cleanup: Attempt[];
  readonly ledger?: Awaited<ReturnType<typeof beginIssue12Ledger>>;
  readonly recordFixture: (
    capability: Probe | "task.cancel",
    id: number,
    response: ProbeWriteResponse,
  ) => void;
}

async function probeExisting(
  state: ProbeRun,
  requests: readonly IdRequest[],
  matches: (story: StoryDetail) => boolean,
  unchanged: (story: StoryDetail) => boolean = (story) => !matches(story),
  expectedDraft?: ProbeDraft,
): Promise<Attempt[]> {
  const first = requests[0];
  if (!first) return [];
  const { id, action: capability } = first;
  const report = { capability, storyId: id };
  const attempts: Attempt[] = [];
  try {
    const initial = await ownedStory(state.client, id);
    if (expectedDraft && !isRunDraft(initial, expectedDraft)) {
      return [
        {
          ...report,
          status: "not_executed",
          reason: "无法确认这是本次探查创建的需求。",
        },
      ];
    }
    if (matches(initial)) {
      return [{ ...report, status: "confirmed", skipped: true }];
    }
    for (const request of requests) {
      const response = await state.session.send(request);
      if (response.missingFields)
        return [
          ...attempts,
          { ...report, status: "not_executed", fields: response.missingFields },
        ];
      const receipt = {
        ...report,
        route: response.route,
        httpStatus: response.httpStatus,
      };
      let story: StoryDetail;
      try {
        story = await ownedStory(state.client, id);
      } catch (error) {
        return [
          ...attempts,
          { ...receipt, status: "unknown", reason: errorCode(error) },
        ];
      }
      if (matches(story) && response.accepted) {
        state.recordFixture(capability, id, response);
        return [...attempts, { ...receipt, status: "confirmed" }];
      }
      if (response.clearlyRejected && unchanged(story)) {
        attempts.push({ ...receipt, status: "failed" });
        if (response.candidateUnavailable) continue;
        return attempts;
      }
      return [...attempts, { ...receipt, status: "unknown" }];
    }
    return attempts;
  } catch (error) {
    return [
      ...attempts,
      { ...report, status: "not_executed", reason: errorCode(error) },
    ];
  }
}

async function closeStory(
  state: ProbeRun,
  id: number,
  expectedDraft?: ProbeDraft,
): Promise<Attempt[]> {
  return probeExisting(
    state,
    [
      {
        action: "story.close",
        productId: PROBE_PRODUCT_ID,
        id,
        body: { closedReason: "cancel" },
      },
    ],
    (story) => story.status === "closed",
    undefined,
    expectedDraft,
  );
}

async function cleanupDraft(state: ProbeRun, id: number): Promise<boolean> {
  let draft = state.created.get(id);
  const alternate = state.attemptedTitles.get(id);
  if (draft && alternate) {
    const detail = await ownedStory(state.client, id).catch(() => undefined);
    if (detail?.title === alternate && detail.openedBy === draft.assignedTo)
      draft = { ...draft, title: alternate };
  }
  state.created.delete(id);
  const receipts = await closeStory(state, id, draft);
  state.cleanup.push(...receipts);
  return receipts.every(({ status }) => status === "confirmed");
}

async function probeAction(
  state: ProbeRun,
  capability: StoryProbe,
  storyId: number,
  body: ProbeDraft,
  reference: string,
  alternate?: string,
): Promise<Attempt[]> {
  const target: Pick<IdRequest, "id" | "productId"> = {
    id: storyId,
    productId: PROBE_PRODUCT_ID,
  };
  switch (capability) {
    case "story.assign": {
      const self = await probeExisting(
        state,
        [
          {
            ...target,
            action: capability,
            body: { assignedTo: body.assignedTo },
          },
        ],
        (story) => story.assignedTo === body.assignedTo,
      );
      if (self.at(-1)?.status !== "confirmed") return self;
      if (!alternate || alternate === body.assignedTo) {
        return [
          ...self,
          {
            capability,
            status: "not_executed",
            storyId,
            fields: ["assignedTo"],
            reason: "实际改派需要指定另一个有效的测试账号。",
          },
        ];
      }
      return [
        ...self,
        ...(await probeExisting(
          state,
          [{ ...target, action: capability, body: { assignedTo: alternate } }],
          (story) => story.assignedTo === alternate,
        )),
      ];
    }
    case "story.comment": {
      const comment = "WP-05 探查备注 " + reference;
      const request = {
        ...target,
        action: capability,
        body: { comment },
      } as const;
      const containsComment = (story: StoryDetail) =>
        story.actions?.some(
          (action) =>
            action.comment?.trim() === comment ||
            action.comment?.trim() === `<p>${comment}</p>`,
        );
      return probeExisting(
        state,
        [request, { ...request, candidate: "v2" }],
        (story) => containsComment(story) === true,
        (story) =>
          story.actions !== undefined && containsComment(story) === false,
      );
    }
    case "story.edit": {
      const keywords = "WP-05-" + reference;
      const plan = state.ledger
        ? ISSUE_12_PROBE_SCOPE.plan
        : state.session.scope?.openPlanIds[0];
      const results = await probeExisting(
        state,
        [
          {
            ...target,
            action: capability,
            body: {
              title: body.title,
              keywords,
              ...(plan !== undefined ? { plan } : {}),
            },
          },
        ],
        (story) => {
          const { htmlStructure, roleTag } = storySpecReadback(
            story.spec,
            body.spec,
            state.tagFormat,
          );
          return (
            story.keywords === keywords &&
            story.title === body.title &&
            (plan === undefined ||
              (story.plan?.length === 1 && story.plan[0] === plan)) &&
            htmlStructure &&
            roleTag
          );
        },
      );
      return plan === undefined
        ? results.map((attempt) =>
            attempt.status === "confirmed"
              ? {
                  ...attempt,
                  fields: ["plan"],
                  reason: "#29 无可用未关闭计划，已确认关键词且正文完整。",
                }
              : attempt,
          )
        : results;
    }
    case "story.activate":
      return probeExisting(
        state,
        [
          { ...target, action: capability, body: {} },
          {
            ...target,
            action: capability,
            candidate: "put",
            body: { status: "active" },
          },
        ],
        (story) => story.status === "active",
        (story) => story.status === "draft",
      );
    default:
      return [];
  }
}

function makeDraft(
  account: string,
  module: number,
  reference: string,
  capability: StoryProbe,
  format: StoryRoleTagFormat,
  plan?: number,
): ProbeDraft {
  return {
    product: PROBE_PRODUCT_ID,
    type: "story",
    module,
    modules: [module],
    plan: capability === "story.create.plan" ? plan : undefined,
    category: capability === "story.create.design" ? "design" : "feature",
    feedbackBy:
      capability === "story.create.feedbackBy" ? "WP-05 测试反馈" : undefined,
    source: "user",
    title: `【WP-05 探查】${capability} ${reference}`,
    pri: 3,
    assignedTo: account,
    reviewer: [],
    status: "draft",
    verify: "<p>回读字段、HTML 结构与标签并关闭需求。</p>",
    spec: buildStoryHtmlSpec(
      {
        background: ["WP-05 专用产品探查。\n验证正文段落换行。"],
        scope: ["验证结构列表。", "完成后关闭本测试需求。"],
      },
      { maintainer: account, receiver: account, intake: "probe-p0" },
      format,
    ),
  };
}

function notExecuted(capability: Probe, reason: string): Attempt {
  return { capability, status: "not_executed", reason };
}

async function probeRelation(
  state: ProbeRun,
  request: Extract<
    ProbeRequest,
    {
      action: "story.linkExecution" | "story.linkStory";
    }
  >,
  readback: () => Promise<boolean | undefined>,
): Promise<Attempt> {
  const { action: capability } = request;
  const storyId = request.body.stories[0];
  let result: Attempt = { capability, storyId, status: "not_executed" };
  try {
    if ((await readback()) === true)
      return { ...result, status: "confirmed", skipped: true };
    const candidate =
      request.action === "story.linkExecution"
        ? { ...request, candidate: "v2" as const }
        : request;
    const response = await state.session.send(candidate);
    result = {
      capability,
      storyId,
      route: response.route,
      httpStatus: response.httpStatus,
      status: "unknown",
    };
    const linked = await readback();
    if (linked === true && response.accepted) {
      state.recordFixture(capability, storyId, response);
      return { ...result, status: "confirmed" };
    }
    if (response.clearlyRejected && linked === false)
      return { ...result, status: "failed" };
    return result;
  } catch (error) {
    return { ...result, reason: errorCode(error) };
  }
}

type TaskIdentity = Pick<Task, "name" | "openedBy" | "execution" | "story"> & {
  alternateName?: string;
};

function sameTask(
  task: TaskIdentity & Pick<Task, "deleted">,
  expected: TaskIdentity,
): boolean {
  return (
    !task.deleted &&
    (task.name === expected.name || task.name === expected.alternateName) &&
    task.story === expected.story &&
    task.openedBy === expected.openedBy &&
    task.execution === expected.execution
  );
}

async function probeTask(
  state: ProbeRun,
  execution: number,
  storyId: number,
  draft: ProbeDraft,
  parent?: number,
  capability: "task.create" | "task.create.subtask" = "task.create",
): Promise<Attempt> {
  const { module, assignedTo } = draft;
  const date = formatLocalDate(state.startedAt, state.timezone);
  const fields = {
    name: `${draft.title} ${parent === undefined ? "父任务" : "子任务"}`,
    type: "devel" as const,
    story: storyId,
    module,
    assignedTo,
    pri: 3,
    estStarted: date,
    deadline: date,
    desc:
      state.tagFormat === "visible"
        ? '<p>WP-30 #29 探查任务</p>\n<p style="color:#999;font-size:12px">[bzt:stage=dev]</p>'
        : "<!-- bzt:stage=dev -->\n<p>WP-30 #29 探查任务</p>",
  };
  const identity = {
    name: fields.name,
    openedBy: assignedTo,
    execution,
    story: storyId,
  };
  let response: ProbeWriteResponse;
  try {
    await state.ledger?.reserve("task", fields.name, { storyId, parent });
    const target = {
      action: capability,
      productId: PROBE_PRODUCT_ID,
      id: execution,
    } as const;
    response = await state.session.send(
      parent === undefined
        ? { ...target, action: "task.create", body: { ...fields, execution } }
        : {
            ...target,
            candidate: "batch",
            parent,
            body: {
              name: [fields.name],
              type: [fields.type],
              story: [storyId],
              module: [module],
              assignedTo: [assignedTo],
              pri: [fields.pri],
              estStarted: [date],
              deadline: [date],
              desc: [fields.desc],
            },
          },
    );
  } catch (error) {
    return {
      capability,
      storyId,
      status: "not_executed",
      reason: errorCode(error),
    };
  }
  if (response.missingFields)
    return {
      capability,
      storyId,
      status: "not_executed",
      fields: response.missingFields,
    };
  const report = {
    capability,
    storyId,
    route: response.route,
    httpStatus: response.httpStatus,
  } as const;
  const ids = response.taskIds ?? [];
  const matched: TaskDetail[] = [];
  for (const id of ids) {
    // 回执若误指本次已登记的其他任务，保留原任务的清理凭据。
    if (state.tasks.has(id)) continue;
    // 先登记回执 ID，清理阶段独立重读并核对创建人和标题。
    state.tasks.set(id, identity);
    const task = await state.session.readTask(id).catch(() => undefined);
    if (task && sameTask(task, identity)) matched.push(task);
    else if (task) state.tasks.delete(id);
  }
  if (ids.length === 1 && matched.length === 1 && response.accepted) {
    const task = matched[0];
    if (
      task &&
      task.story === storyId &&
      task.module === module &&
      task.assignedTo === assignedTo &&
      task.estStarted === date &&
      task.deadline === date &&
      task.parent === (parent ?? null) &&
      detectStage({ name: "", desc: task.desc }).stage === "dev"
    ) {
      state.recordFixture(capability, task.id, response);
      return { ...report, status: "confirmed", taskId: task.id };
    }
  }
  // 结果不明时只反查并收尾，禁止重发创建请求。
  const found = await listExecutionTasks(state.client, execution).catch(
    () => undefined,
  );
  const recovered =
    found?.items.filter((task) => sameTask(task, identity)) ?? [];
  for (const task of recovered) {
    if (!state.tasks.has(task.id)) state.tasks.set(task.id, identity);
  }
  const taskId = recovered[0]?.id ?? matched[0]?.id ?? ids[0];
  return {
    ...report,
    status:
      response.clearlyRejected &&
      recovered.length === 0 &&
      found?.truncated === false
        ? "failed"
        : "unknown",
    taskId,
    reason: "创建回读未确认，请按探查编号核对任务。",
  };
}

async function closeTask(
  state: ProbeRun,
  id: number,
  identity: TaskIdentity,
): Promise<Attempt> {
  let report: Attempt = {
    capability: "task.close",
    taskId: id,
    status: "not_executed",
  };
  try {
    const initial = await state.session.readTask(id);
    if (!sameTask(initial, identity))
      return { ...report, reason: "无法确认这是本次探查创建的任务。" };
    if (initial.status === "closed")
      return { ...report, status: "confirmed", skipped: true };
    if (initial.status !== "done" && initial.status !== "cancel") {
      // 禅道 22.6 未开始/进行中任务需先取消再关闭。
      const cancelResponse = await state.session.send({
        action: "task.close",
        candidate: "cancel",
        productId: PROBE_PRODUCT_ID,
        id,
        body: {},
      });
      report = {
        ...report,
        route: cancelResponse.route,
        httpStatus: cancelResponse.httpStatus,
        status: "unknown",
      };
      const afterCancel = await state.session.readTask(id);
      if (
        !sameTask(afterCancel, identity) ||
        afterCancel.status !== "cancel" ||
        !cancelResponse.accepted
      ) {
        return report;
      }
      state.recordFixture("task.cancel", id, cancelResponse);
    }
    const response = await state.session.send({
      action: "task.close",
      ...(state.ledger === undefined ? {} : { candidate: "v2" as const }),
      productId: PROBE_PRODUCT_ID,
      id,
      body: {},
    });
    report = {
      ...report,
      route: response.route,
      httpStatus: response.httpStatus,
      status: "unknown",
    };
    const task = await state.session.readTask(id);
    if (
      sameTask(task, identity) &&
      task.status === "closed" &&
      response.accepted
    ) {
      state.recordFixture("task.close", id, response);
      return { ...report, status: "confirmed" };
    }
    if (
      state.ledger === undefined &&
      (response.accepted || response.candidateUnavailable) &&
      sameTask(task, identity) &&
      (task.status === "cancel" || task.status === "done")
    ) {
      const v2Response = await state.session.send({
        action: "task.close",
        candidate: "v2",
        productId: PROBE_PRODUCT_ID,
        id,
        body: {},
      });
      report = {
        ...report,
        route: v2Response.route,
        httpStatus: v2Response.httpStatus,
        status: "unknown",
      };
      const v2Task = await state.session.readTask(id);
      if (
        sameTask(v2Task, identity) &&
        v2Task.status === "closed" &&
        v2Response.accepted
      ) {
        state.recordFixture("task.close", id, v2Response);
        return { ...report, status: "confirmed" };
      }
    }
    return report;
  } catch (error) {
    return { ...report, reason: errorCode(error) };
  }
}

async function probeExecution(
  state: ProbeRun,
  selected: ExecutionProbe | TaskCandidate | undefined,
  execution: number,
  storyId: number,
  draft: ProbeDraft,
  disabled: readonly string[],
  attempts: Attempt[],
  alternate?: string,
): Promise<void> {
  if (disabled.includes("story.linkExecution")) {
    attempts.push(
      notExecuted(
        selected ?? "story.linkExecution",
        "前置执行关联能力已禁用。",
      ),
    );
    return;
  }
  if (disabled.includes("story.activate")) {
    attempts.push(
      notExecuted(selected ?? "story.linkExecution", "前置激活能力已禁用。"),
    );
    return;
  }
  // 禅道 22.6 仅允许已激活的研发需求关联执行，关联前先激活草稿需求。
  const activated = await probeExisting(
    state,
    [
      {
        id: storyId,
        productId: PROBE_PRODUCT_ID,
        action: "story.activate",
        candidate: "put",
        body: { status: "active" },
      },
    ],
    (story) => story.status === "active",
    (story) => story.status === "draft",
  );
  attempts.push(...activated);
  if (activated.at(-1)?.status !== "confirmed") return;
  const linked = await probeRelation(
    state,
    {
      action: "story.linkExecution",
      productId: PROBE_PRODUCT_ID,
      id: execution,
      body: { stories: [storyId] },
    },
    () => state.session.hasExecutionStory(execution, storyId),
  );
  attempts.push(linked);
  if (linked.status !== "confirmed" || selected === "story.linkExecution")
    return;
  if (disabled.includes("task.create") || disabled.includes("task.close")) {
    attempts.push(
      notExecuted(selected ?? "task.create", "任务创建或清理能力已禁用。"),
    );
    return;
  }
  const parent = await probeTask(state, execution, storyId, draft);
  attempts.push(parent);
  if (
    parent.status !== "confirmed" ||
    parent.taskId === undefined ||
    selected === "task.close"
  )
    return;
  if (selected === "task.create.subtask") {
    attempts.push(
      await probeTask(
        state,
        execution,
        storyId,
        draft,
        parent.taskId,
        selected,
      ),
    );
  } else if (selected !== undefined && selected !== "task.create") {
    await probeTaskLifecycle(
      state,
      selected,
      parent.taskId,
      draft,
      disabled,
      attempts,
      alternate,
    );
  } else {
    // Keep the historical --all and task.create behavior; other candidates require explicit selection.
    if (!disabled.includes("task.create.subtask"))
      attempts.push(
        await probeTask(state, execution, storyId, draft, parent.taskId),
      );
  }
}

async function probeCandidate(
  state: ProbeRun,
  request: ProbeRequest & { id: number },
  verify: () => Promise<boolean>,
  target: { storyId?: number; taskId?: number; requirementId?: number },
): Promise<Attempt> {
  const initial = { capability: request.action, ...target };
  let response: ProbeWriteResponse;
  try {
    response = await state.session.send(request);
  } catch (error) {
    return { ...initial, status: "not_executed", reason: errorCode(error) };
  }
  if (response.missingFields)
    return {
      ...initial,
      status: "not_executed",
      fields: response.missingFields,
    };
  if (response.manualDeclined)
    return {
      ...initial,
      status: "not_executed",
      skipped: true,
      reason: "操作者未确认实际事实。",
    };
  const receipt = {
    ...initial,
    route: response.route,
    httpStatus: response.httpStatus,
  };
  try {
    const matches = await verify();
    if (matches && response.accepted) {
      state.recordFixture(request.action, request.id, response);
      return { ...receipt, status: "confirmed" };
    }
    return {
      ...receipt,
      status: !matches && response.clearlyRejected ? "failed" : "unknown",
    };
  } catch (error) {
    return { ...receipt, status: "unknown", reason: errorCode(error) };
  }
}

async function probeStoryLifecycle(
  state: ProbeRun,
  action: StoryCandidate,
  storyId: number,
  draft: ProbeDraft,
  reference: string,
  disabled: readonly string[],
  attempts: Attempt[],
) {
  const target = { id: storyId, productId: PROBE_PRODUCT_ID } as const;
  const initial = await ownedStory(state.client, storyId);
  if (!isRunDraft(initial, draft)) {
    attempts.push(notExecuted(action, "无法确认本次创建凭据。"));
    return;
  }
  const evidence = { storyId };
  if (action === "story.edit.fields") {
    const title = `${draft.title} 字段探查`;
    state.attemptedTitles.set(storyId, title);
    attempts.push(
      await probeCandidate(
        state,
        {
          ...target,
          action,
          body: { title, pri: 2, category: "design", module: draft.module },
        },
        async () => {
          const story = await ownedStory(state.client, storyId);
          if (story.openedBy !== draft.assignedTo) return false;
          if (story.title === title)
            state.created.set(storyId, { ...draft, title });
          return (
            story.title === title &&
            story.pri === 2 &&
            story.module === draft.module &&
            story.category === "design"
          );
        },
        evidence,
      ),
    );
    return;
  }
  if (action === "story.reopen") {
    const close = await closeStory(state, storyId, draft);
    attempts.push(...close);
    if (close.at(-1)?.status === "confirmed")
      attempts.push(
        await probeCandidate(
          state,
          { ...target, action, body: {} },
          async () =>
            (await ownedStory(state.client, storyId)).status === "active",
          evidence,
        ),
      );
    return;
  }
  if (
    disabled.includes("story.activate") ||
    disabled.includes("story.change")
  ) {
    attempts.push(notExecuted(action, "前置需求激活或正式变更能力不可用。"));
    return;
  }
  const activated = await probeExisting(
    state,
    [
      {
        ...target,
        action: "story.activate",
        candidate: "put",
        body: { status: "active" },
      },
    ],
    (story) => story.status === "active",
  );
  attempts.push(...activated);
  if (activated.at(-1)?.status !== "confirmed") return;
  const spec = updateStoryHtmlSpec(initial.spec ?? draft.spec, {
    scope: "#29 隔离产品的正文变更探查。",
  });
  const verify = `#29 验收探查 ${reference}`;
  const changed = await probeCandidate(
    state,
    {
      ...target,
      action: "story.change",
      body: { title: draft.title, spec, verify },
    },
    async () => {
      const persisted = await ownedStory(state.client, storyId);
      return (
        persisted.status === "changing" &&
        (persisted.version ?? 0) > (initial.version ?? 0) &&
        persisted.spec === spec &&
        persisted.verify === verify
      );
    },
    evidence,
  );
  attempts.push(changed);
}

async function probeTaskLifecycle(
  state: ProbeRun,
  action: Exclude<TaskCandidate, "task.create.subtask">,
  taskId: number,
  draft: ProbeDraft,
  disabled: readonly string[],
  attempts: Attempt[],
  alternate?: string,
) {
  const target = { id: taskId, productId: PROBE_PRODUCT_ID } as const;
  const initial = await state.session.readTask(taskId);
  const identity = state.tasks.get(taskId);
  if (!identity || !sameTask(initial, identity)) {
    attempts.push(notExecuted(action, "无法确认本次创建的任务身份。"));
    return;
  }
  const evidence = { taskId };
  const run = (
    request: ProbeRequest & { id: number },
    status: Task["status"],
  ) =>
    probeCandidate(
      state,
      request,
      async () => {
        const task = await state.session.readTask(taskId);
        return sameTask(task, identity) && task.status === status;
      },
      evidence,
    );
  if (action === "task.edit") {
    const date = formatLocalDate(state.startedAt, state.timezone);
    const name = `${initial.name} 字段探查`;
    state.tasks.set(taskId, { ...identity, alternateName: name });
    const keys = {
      name,
      estStarted: date,
      deadline: date,
      estimate: 2,
      pri: 2,
      module: draft.module,
      execution: initial.execution,
    };
    attempts.push(
      await probeCandidate(
        state,
        { ...target, action, body: keys },
        async () => {
          const task = await state.session.readTask(taskId);
          const renamed = { ...identity, name };
          if (sameTask(task, renamed)) state.tasks.set(taskId, renamed);
          return (
            sameTask(task, renamed) &&
            task.estStarted === keys.estStarted &&
            task.deadline === keys.deadline &&
            task.estimate === keys.estimate &&
            task.pri === keys.pri &&
            task.module === keys.module
          );
        },
        evidence,
      ),
    );
  } else if (action === "task.assign") {
    if (!alternate || alternate === initial.assignedTo) {
      attempts.push(notExecuted(action, "请指定另一个有效的探查账号。"));
      return;
    }
    attempts.push(
      await probeCandidate(
        state,
        { ...target, action, body: { assignedTo: alternate } },
        async () => {
          const task = await state.session.readTask(taskId);
          return sameTask(task, identity) && task.assignedTo === alternate;
        },
        evidence,
      ),
    );
  } else if (action === "task.comment") {
    const comment = `#29 探查备注 ${draft.title}`;
    attempts.push(
      await probeCandidate(
        state,
        { ...target, action, body: { comment } },
        async () => {
          const task = await state.session.readTask(taskId);
          return (
            sameTask(task, identity) &&
            task.actions.some(
              (row) =>
                row.actor === draft.assignedTo &&
                row.action === "commented" &&
                row.comment?.trim() === comment,
            )
          );
        },
        evidence,
      ),
    );
  } else {
    const sequence = state.ledger
      ? ([action] as const)
      : action === "task.restart"
        ? (["task.start", "task.pause", action] as const)
        : action === "task.pause"
          ? (["task.start", action] as const)
          : action === "task.activate"
            ? (["task.cancel", action] as const)
            : ([action] as const);
    for (const transition of sequence) {
      if (disabled.includes(transition)) {
        attempts.push(notExecuted(transition, "前置能力已禁用。"));
        return;
      }
      const result =
        transition === "task.activate"
          ? await run(
              { ...target, action: transition, body: { status: "wait" } },
              "wait",
            )
          : await run(
              { ...target, action: transition, body: {} },
              transition === "task.pause"
                ? "pause"
                : transition === "task.cancel"
                  ? "cancel"
                  : "doing",
            );
      attempts.push(result);
      if (result.status !== "confirmed") return;
    }
  }
}

async function probeStoryRelation(
  state: ProbeRun,
  from: number,
  to: number,
): Promise<Attempt> {
  return probeRelation(
    state,
    {
      action: "story.linkStory",
      productId: PROBE_PRODUCT_ID,
      id: from,
      body: { stories: [to] },
    },
    async () => {
      const links = await state.session.readStoryLinks(from, "story");
      const reverse = await state.session.readStoryLinks(to, "story");
      return links.includes(to) && reverse.includes(from);
    },
  );
}

async function probeManual(
  state: ProbeRun,
  action: ManualProbeAction,
  id: number,
  account: string,
  manual: ManualProbeInput | undefined,
  disabled: readonly string[],
): Promise<Attempt> {
  const target = action === "story.review" ? { storyId: id } : { taskId: id };
  if (!manual || disabled.includes(action))
    return {
      ...notExecuted(action, "需由本人现场录入并确认。"),
      ...target,
      skipped: true,
    };
  const request = parseManualProbeRequest({
    action,
    id,
    productId: PROBE_PRODUCT_ID,
    body: await manual.read(action, id),
  });
  if (!request)
    return {
      ...notExecuted(action, "未收到完整有效的人工事实字段。"),
      ...target,
      skipped: true,
    };
  if (request.action === "story.review") {
    const { body } = request;
    const before = await getStoryDetailV2(state.client, id);
    return probeCandidate(
      state,
      request,
      async () => {
        const { story, actions } = await getStoryDetailV2(state.client, id);
        return (
          story.id === id &&
          story.product === PROBE_PRODUCT_ID &&
          !story.deleted &&
          (body.result === "pass"
            ? story.status === "active"
            : story.status !== before.story.status) &&
          actions.some(
            (row) =>
              row.actor === account &&
              row.reviewResult === body.result &&
              row.comment?.trim() === body.comment &&
              !before.actions.some(({ id }) => id === row.id),
          )
        );
      },
      target,
    );
  }
  const initial = await state.session.readTask(id);
  const identity = state.tasks.get(id);
  if (!identity || !sameTask(initial, identity))
    return {
      ...notExecuted(action, "无法确认本次创建的任务身份。"),
      ...target,
    };
  if (request.action === "task.recordEffort") {
    const { body } = request;
    return probeCandidate(
      state,
      request,
      async () => {
        const task = await state.session.readTask(id);
        return (
          sameTask(task, identity) &&
          task.efforts?.some(
            (row) =>
              row.account === account &&
              row.date === body.date &&
              row.consumed === body.consumed &&
              row.left === body.left &&
              row.work === body.work &&
              !initial.efforts?.some(({ id }) => id === row.id),
          ) === true
        );
      },
      target,
    );
  }
  const { body } = request;
  const realStarted = parseZentaoDateTime(body.realStarted, state.timezone);
  const finishedDate = parseZentaoDateTime(body.finishedDate, state.timezone);
  return probeCandidate(
    state,
    request,
    async () => {
      const task = await state.session.readTask(id);
      return (
        sameTask(task, identity) &&
        task.status === "done" &&
        task.finishedBy === account &&
        task.realStarted === realStarted &&
        task.finishedDate === finishedDate &&
        initial.consumed !== null &&
        task.consumed !== null &&
        Math.abs(task.consumed - initial.consumed - body.currentConsumed) <
          1e-8 &&
        task.left === body.left
      );
    },
    target,
  );
}

async function probeRequirementPair(
  state: ProbeRun,
  storyId: number,
  attempts: Attempt[],
) {
  const requirementId = ISSUE_12_PROBE_SCOPE.requirement;
  const target = { storyId, requirementId };
  const readBoth = async () => {
    const [forward, reverse] = await Promise.all([
      state.session.readStoryLinks(requirementId, "requirement"),
      state.session.readStoryLinks(storyId, "story", "requirement"),
    ]);
    return { forward, reverse };
  };
  let before: Awaited<ReturnType<typeof readBoth>>;
  try {
    before = await readBoth();
  } catch (error) {
    attempts.push({
      ...notExecuted("requirement.linkStory", errorCode(error)),
      ...target,
    });
    return;
  }
  if (
    before.forward.includes(storyId) ||
    before.reverse.includes(requirementId)
  ) {
    attempts.push({
      ...notExecuted("requirement.linkStory", "关联已存在，原链接不可撤销。"),
      ...target,
    });
    return;
  }
  await state.ledger?.append({
    event: "requirement-link-before",
    ...target,
    ...before,
  });
  const base = { id: requirementId, productId: PROBE_PRODUCT_ID } as const;
  const linked = await probeCandidate(
    state,
    {
      ...base,
      action: "requirement.linkStory",
      body: { stories: [storyId] },
    },
    async () => {
      const after = await readBoth();
      return (
        after.forward.includes(storyId) &&
        after.reverse.includes(requirementId) &&
        before.forward.every((id) => after.forward.includes(id)) &&
        before.reverse.every((id) => after.reverse.includes(id))
      );
    },
    target,
  );
  attempts.push(linked);
  if (linked.status === "not_executed") return;

  try {
    const after = await readBoth();
    const expectedForward = after.forward.filter((id) => id !== storyId);
    const expectedReverse = after.reverse.filter((id) => id !== requirementId);
    if (
      expectedForward.length === after.forward.length &&
      expectedReverse.length === after.reverse.length
    ) {
      const intact =
        before.forward.every((id) => expectedForward.includes(id)) &&
        before.reverse.every((id) => expectedReverse.includes(id));
      state.cleanup.push({
        capability: "requirement.unlinkStory",
        ...target,
        status:
          linked.status === "unknown" || !intact ? "unknown" : "confirmed",
        skipped: true,
      });
      return;
    }
    await state.ledger?.append({
      event: "requirement-unlink-before",
      ...target,
    });
    state.cleanup.push(
      await probeCandidate(
        state,
        {
          ...base,
          action: "requirement.unlinkStory",
          linkedStoryId: storyId,
          body: {},
        },
        async () => {
          const cleaned = await readBoth();
          return (
            !cleaned.forward.includes(storyId) &&
            !cleaned.reverse.includes(requirementId) &&
            [...before.forward, ...expectedForward].every((id) =>
              cleaned.forward.includes(id),
            ) &&
            [...before.reverse, ...expectedReverse].every((id) =>
              cleaned.reverse.includes(id),
            )
          );
        },
        target,
      ),
    );
  } catch (error) {
    state.cleanup.push({
      capability: "requirement.unlinkStory",
      ...target,
      status: "unknown",
      reason: errorCode(error),
    });
  }
}

async function probeIssue12(
  state: ProbeRun,
  cli: WriteCli,
  account: string,
  reference: string,
  disabled: readonly string[],
  attempts: Attempt[],
  manual: ManualProbeInput | undefined,
) {
  const { module, execution, requirement } = ISSUE_12_PROBE_SCOPE;
  const unavailable = (capability: Probe) => {
    if (!disabled.includes(capability)) return false;
    attempts.push({
      ...notExecuted(capability, "此能力已由配置禁用。"),
      skipped: true,
    });
    return true;
  };
  const halted = () => attempts.at(-1)?.status === "unknown";
  const draft = makeDraft(
    account,
    module,
    reference,
    "story.create",
    state.tagFormat,
  );
  const created = await createDraft(state, "story.create", draft);
  attempts.push(created);
  if (created.status !== "confirmed" || created.storyId === undefined) return;
  const storyId = created.storyId;

  for (const action of [
    "story.assign",
    "story.comment",
    "story.edit",
  ] as const) {
    if (unavailable(action)) continue;
    attempts.push(
      ...(await probeAction(
        state,
        action,
        storyId,
        draft,
        reference,
        cli.assignee,
      )),
    );
    if (halted()) return;
  }
  if (cli.requirement === undefined) {
    attempts.push({
      ...notExecuted(
        "requirement.linkStory",
        "尚未获得用户确认使用测试 UR #4878。",
      ),
      skipped: true,
    });
  } else if (
    cli.requirement === String(requirement) &&
    !unavailable("requirement.linkStory")
  ) {
    if (disabled.includes("requirement.unlinkStory"))
      attempts.push(
        notExecuted("requirement.linkStory", "撤销配方已被配置禁用。"),
      );
    else {
      await probeRequirementPair(state, storyId, attempts);
      if (
        halted() ||
        state.cleanup.some(({ status }) => status !== "confirmed")
      )
        return;
    }
  }

  if (!unavailable("story.create.design")) {
    const peerDraft = makeDraft(
      account,
      module,
      reference,
      "story.create.design",
      state.tagFormat,
    );
    const peer = await createDraft(state, "story.create.design", peerDraft);
    attempts.push(peer);
    if (halted()) return;
    if (peer.status === "confirmed" && peer.storyId !== undefined) {
      if (!unavailable("story.linkStory"))
        attempts.push(await probeStoryRelation(state, storyId, peer.storyId));
      if (halted()) return;
      if (!unavailable("story.edit.fields"))
        await probeStoryLifecycle(
          state,
          "story.edit.fields",
          peer.storyId,
          peerDraft,
          reference,
          disabled,
          attempts,
        );
      if (halted()) return;
      const current = state.created.get(peer.storyId) ?? peerDraft;
      if (!unavailable("story.reopen"))
        await probeStoryLifecycle(
          state,
          "story.reopen",
          peer.storyId,
          current,
          reference,
          disabled,
          attempts,
        );
      if (halted()) return;
    }
  }

  await probeExecution(
    state,
    unavailable("task.create.subtask") ? "task.create" : "task.create.subtask",
    execution,
    storyId,
    draft,
    disabled,
    attempts,
    cli.assignee,
  );
  if (halted()) return;
  const parent = attempts.find(
    ({ capability, status }) =>
      capability === "task.create" && status === "confirmed",
  );
  if (parent?.taskId !== undefined) {
    const taskId = parent.taskId;
    for (const action of [
      "task.edit",
      "task.comment",
      "task.start",
      "task.pause",
      "task.restart",
      "task.cancel",
      "task.activate",
    ] as const) {
      if (unavailable(action)) continue;
      await probeTaskLifecycle(
        state,
        action,
        taskId,
        draft,
        disabled,
        attempts,
        cli.assignee,
      );
      if (halted()) return;
    }
    if (manual && !unavailable("task.start")) {
      await probeTaskLifecycle(
        state,
        "task.start",
        taskId,
        draft,
        disabled,
        attempts,
      );
      if (halted()) return;
    }
    for (const action of ["task.recordEffort", "task.finish"] as const) {
      attempts.push(
        await probeManual(state, action, taskId, account, manual, disabled),
      );
      if (halted()) return;
    }
    if (!unavailable("task.assign")) {
      const child = attempts.find(
        ({ capability, status }) =>
          capability === "task.create.subtask" && status === "confirmed",
      );
      if (
        child?.taskId !== undefined ||
        (await state.session.readTask(taskId)).status !== "done"
      )
        await probeTaskLifecycle(
          state,
          "task.assign",
          child?.taskId ?? taskId,
          draft,
          disabled,
          attempts,
          cli.assignee,
        );
      else
        attempts.push(
          notExecuted("task.assign", "没有可改派的未完成测试任务。"),
        );
      if (halted()) return;
    }
  }
  if (!unavailable("story.change")) {
    await probeStoryLifecycle(
      state,
      "story.change",
      storyId,
      draft,
      reference,
      disabled,
      attempts,
    );
    if (attempts.at(-1)?.status === "confirmed")
      attempts.push(
        await probeManual(
          state,
          "story.review",
          storyId,
          account,
          manual,
          disabled,
        ),
      );
  }
}

async function probeDrafts(
  state: ProbeRun,
  cli: WriteCli,
  capability: Probe | undefined,
  account: string,
  reference: string,
  disabled: readonly string[],
  attempts: Attempt[],
): Promise<void> {
  const scope = state.session.scope;
  const module = scope?.moduleIds[0];
  const plan = scope?.openPlanIds[0];
  const execution = scope?.executionIds[0];
  const executionProbe = [...executionProbes, ...taskCandidates].find(
    (probe) => probe === capability,
  );
  if (executionProbe && execution === undefined) {
    attempts.push(notExecuted(executionProbe, "#29 无可用验证迭代。"));
    return;
  }
  const main = capability ?? "story.create";
  if (
    module === undefined ||
    disabled.includes("story.create") ||
    disabled.includes("story.close")
  ) {
    attempts.push({
      capability: main,
      status: "not_executed",
      ...(module === undefined
        ? { fields: ["module"], reason: "#29 无可用模块。" }
        : { reason: "探查基础创建或清理能力已禁用。" }),
    });
    return;
  }
  const variants = [...storyProbes].filter((item) =>
    item.startsWith("story.create."),
  );
  const variant = variants.find((item) => item === capability);
  if (variant) {
    if (capability === "story.create.plan" && plan === undefined) {
      attempts.push({
        capability: variant,
        status: "not_executed",
        fields: ["plan"],
        reason: "#29 无可用未关闭计划。",
      });
      return;
    }
    attempts.push(
      await createDraft(
        state,
        variant,
        makeDraft(account, module, reference, variant, state.tagFormat, plan),
      ),
    );
    return;
  }

  const body = makeDraft(
    account,
    module,
    reference,
    "story.create",
    state.tagFormat,
  );
  const created = await createDraft(state, "story.create", body);
  attempts.push(created);
  if (created.status !== "confirmed" || created.storyId === undefined) return;
  const storyCandidate = storyCandidates.find((probe) => probe === capability);
  if (storyCandidate) {
    await probeStoryLifecycle(
      state,
      storyCandidate,
      created.storyId,
      body,
      reference,
      disabled,
      attempts,
    );
    return;
  }
  const actions = cli.all
    ? storyProbes.slice(1, 5)
    : storyProbes.filter((probe) => probe === capability);
  for (const action of actions) {
    if (disabled.includes(action)) {
      attempts.push({
        capability: action,
        status: "not_executed",
        reason: "此能力已由配置禁用。",
      });
      continue;
    }
    const results = await probeAction(
      state,
      action,
      created.storyId,
      body,
      reference,
      cli.assignee,
    );
    attempts.push(...results);
    if (results.at(-1)?.status === "unknown") return;
  }
  if (cli.all && !(await cleanupDraft(state, created.storyId))) return;
  for (const variant of cli.all ? variants : []) {
    if (
      disabled.includes(variant) ||
      (variant === "story.create.plan" && plan === undefined)
    ) {
      attempts.push({
        capability: variant,
        status: "not_executed",
        reason: disabled.includes(variant)
          ? "此能力已由配置禁用。"
          : "#29 无可用未关闭计划。",
      });
      continue;
    }
    const result = await createDraft(
      state,
      variant,
      makeDraft(account, module, reference, variant, state.tagFormat, plan),
    );
    attempts.push(result);
    if (result.status === "unknown") return;
    if (
      result.storyId !== undefined &&
      !(await cleanupDraft(state, result.storyId))
    )
      return;
  }
  const linkPair =
    (cli.all && !disabled.includes("story.linkStory")) ||
    capability === "story.linkStory";
  const useExecution =
    (cli.all || executionProbe !== undefined) && execution !== undefined;
  let target = created;
  let targetDraft = body;
  if (cli.all && (useExecution || linkPair)) {
    targetDraft = makeDraft(
      account,
      module,
      reference + "-links",
      "story.create",
      state.tagFormat,
    );
    target = await createDraft(state, "story.create", targetDraft);
    attempts.push(target);
    if (target.status !== "confirmed") return;
  }
  const storyId = target.storyId;
  if (storyId === undefined) return;
  if (useExecution) {
    await probeExecution(
      state,
      executionProbe,
      execution,
      storyId,
      targetDraft,
      disabled,
      attempts,
      cli.assignee,
    );
    const last = attempts.at(-1);
    if (last?.status === "unknown" || last?.reason === "PERMISSION_DENIED")
      return;
  } else if (cli.all) {
    attempts.push(
      ...executionProbes.map((probe) => ({
        ...notExecuted(probe, "#29 无可用验证迭代。"),
        skipped: true,
      })),
    );
  }
  if (linkPair) {
    if (disabled.includes("story.create.design")) {
      attempts.push(
        notExecuted("story.linkStory", "设计类测试需求创建已禁用。"),
      );
    } else {
      const peer = await createDraft(
        state,
        "story.create.design",
        makeDraft(
          account,
          module,
          reference + "-pair",
          "story.create.design",
          state.tagFormat,
        ),
      );
      attempts.push(peer);
      if (peer.status !== "confirmed" || peer.storyId === undefined) {
        attempts.push(
          notExecuted("story.linkStory", "未确认设计类测试需求创建成功。"),
        );
        return;
      }
      const linked = await probeStoryRelation(state, storyId, peer.storyId);
      attempts.push(linked);
      if (linked.status === "unknown" || linked.reason === "PERMISSION_DENIED")
        return;
    }
  }
}

/** docs/06 §7.1 中固定 #29 的探查闭环。 */
export async function runProbeWrite({
  env,
  homeDir,
  clock,
  logSink,
  cli,
  manual,
}: ProbeOptions): Promise<ProbeReport> {
  if (cli.product !== String(PROBE_PRODUCT_ID))
    return emptyReport(
      "PERMISSION_DENIED 探查仅允许显式指定 --product 29。",
      true,
    );
  if (!validPath(cli.config)) return emptyReport("配置文件路径不合法。", true);
  const capability =
    cli.action === "write" ? supportedProbe(cli.capability) : undefined;
  const issue12 = cli.action === "write" && cli.issue12 === true;
  const dryRun = issue12 && cli.dryRun === true;
  const cleanupId = cli.action === "cleanup" ? validId(cli.story) : undefined;
  if (
    cli.action === "write" &&
    ((issue12
      ? cli.capability !== undefined ||
        cli.all === true ||
        !homeDir ||
        (cli.requirement !== undefined &&
          cli.requirement !== String(ISSUE_12_PROBE_SCOPE.requirement)) ||
        (cli.manualFacts === true && manual === undefined && !dryRun)
      : (cli.all === true
          ? cli.capability !== undefined
          : capability === undefined) ||
        cli.requirement !== undefined ||
        cli.manualFacts === true ||
        cli.dryRun === true) ||
      !validPath(cli.out) ||
      (cli.assignee !== undefined && !cli.assignee.trim()))
  )
    return emptyReport(
      "探查参数不合法。Issue #12 人工模式须在本机交互终端运行。",
      true,
    );
  if (cli.action === "cleanup" && cleanupId === undefined)
    return emptyReport("--story 必须是正整数。", true);

  if (capability !== undefined && isManualProbeAction(capability))
    return {
      ...emptyReport("请由本人在 Issue #12 专用终端录入和确认事实。"),
      attempts: [
        notExecuted(capability, "单项探查不会自动生成审核、工时或完成事实。"),
      ],
    };
  if (capability === "requirement.linkStory")
    return {
      ...emptyReport("关联需要 Issue #12 用户明确批准的 #4878。"),
      attempts: [notExecuted(capability, "仅允许使用专项命令指定 #4878。")],
    };
  const attempts: Attempt[] = [];
  const cleanup: Attempt[] = [];
  const reference = randomUUID();
  let count = 0;
  let fixtureFailed = false;
  let ledgerFailed = false;
  const outputFiles: { name: string; contents: string }[] = [];
  try {
    const alreadyRecorded =
      cli.action === "write" &&
      homeDir !== undefined &&
      (await ledgerExists(journalPath(homeDir)));
    if (alreadyRecorded && !dryRun)
      return emptyReport(
        "Issue #12 本机已登记探查台账。请按原编号回读收尾，禁止重新创建。",
      );
    const config = await loadConfig({ env, homeDir, cli });
    const identityHash = createHash("sha256")
      .update(config.zentao.baseUrl)
      .update("\0")
      .update(config.zentao.account)
      .digest("base64url");
    if (issue12 && homeDir) {
      // 登录会发送凭据。本轮批准的实例与账号须在任何请求之前独立核对。
      const binding = await readFile(
        join(homeDir, ".better-zentao", "probe-issue-12-identity.sha256"),
        "utf8",
      ).catch(() => undefined);
      if (binding?.trim() !== identityHash)
        return emptyReport(
          "PERMISSION_DENIED 专项实例与账号绑定缺失或不匹配，未发起登录。",
        );
    }
    const disabled = config.write.disableCapabilities;
    if (
      capability &&
      (disabled.includes(capability) ||
        getCapability(capability).state === "disabled")
    ) {
      return emptyReport("CAPABILITY_DISABLED 此探查能力已禁用。");
    }
    const password = env.ZENTAO_PASSWORD ?? "";
    const client = createZentaoReadClient({
      ...config.zentao,
      password,
      timezone: config.timezone,
      clock,
      env: {
        ZENTAO_TIMEOUT_MS: String(config.zentao.timeoutMs),
        BZT_LOG_LEVEL: config.logLevel,
      },
      logSink,
    });
    const { account } = await getCurrentUser(client);
    if (account !== config.zentao.account)
      return emptyReport("AUTH_FAILED 登录身份与配置账号不一致。");
    let version: string | undefined;
    if (cli.action === "write") {
      const instance = await getInstanceConfig(client);
      version = instance.version;
      if (!instance.URAndSR || (issue12 && instance.version !== "22.6"))
        return emptyReport(
          "CAPABILITY_UNVERIFIED 需在已绑定且启用三级需求的禅道 22.6 实例运行专项探查。",
        );
    }
    const out = cli.action === "write" ? cli.out : undefined;
    const manualInput =
      issue12 && cli.manualFacts === true ? manual : undefined;
    const session = await createProbeWriteSession(client, {
      account,
      password,
      clock,
      timeoutMs: config.zentao.timeoutMs,
      capture: out !== undefined && !dryRun,
      cleanupOnly: cleanupId !== undefined,
      issue12,
      allowIssue12Requirement: issue12 && cli.requirement !== undefined,
      confirmManual: manualInput && ((preview) => manualInput.confirm(preview)),
      discoverExecutions:
        cli.action === "write" &&
        (issue12 ||
          cli.all === true ||
          [...executionProbes, ...taskCandidates].some(
            (probe) => probe === capability,
          )),
    });
    const fixed = ISSUE_12_PROBE_SCOPE;
    const validScope =
      session.scope?.moduleIds.includes(fixed.module) &&
      session.scope.openPlanIds.includes(fixed.plan) &&
      session.scope.executionIds.includes(fixed.execution) &&
      !["story.create", "story.close", "task.create", "task.close"].some(
        (action) => disabled.includes(action),
      );
    const error =
      issue12 && !validScope
        ? "PERMISSION_DENIED 无法验证专项模块、开放计划、项目与执行归属，或基础创建、关闭能力已禁用。"
        : undefined;
    if (
      issue12 &&
      cli.requirement !== undefined &&
      !disabled.includes("requirement.linkStory") &&
      !alreadyRecorded
    )
      await session.readStoryLinks(fixed.requirement, "requirement");
    if (dryRun && homeDir && version)
      return {
        ok: error === undefined,
        productId: PROBE_PRODUCT_ID,
        scope: session.scope,
        attempts,
        cleanup,
        error,
        preview: {
          version,
          alreadyRecorded,
          limits: { stories: 4, tasks: 6 },
          plannedAtMost: { stories: 2, tasks: 2 },
          requirementId:
            cli.requirement === undefined ? undefined : fixed.requirement,
          manualFacts: cli.manualFacts === true,
          recovery: alreadyRecorded
            ? await inspectIssue12Ledger(
                homeDir,
                identityHash,
                account,
                client,
                session,
              )
            : undefined,
        },
      };
    if (error) return emptyReport(error);
    const startedAt = clock();
    const ledger =
      issue12 && homeDir
        ? await beginIssue12Ledger(homeDir, reference, startedAt, identityHash)
        : undefined;
    const run: ProbeRun = {
      client,
      session: ledger
        ? {
            ...session,
            async send(request) {
              const response = await session.send(request);
              try {
                await ledger.append({
                  event: "receipt",
                  capability: request.action,
                  reservation:
                    request.action === "story.create"
                      ? request.body.title
                      : request.action === "task.create"
                        ? request.body.name
                        : request.action === "task.create.subtask"
                          ? request.body.name[0]
                          : undefined,
                  targetId: "id" in request ? request.id : undefined,
                  httpStatus: response.httpStatus,
                  storyId: response.storyId,
                  taskIds: response.taskIds,
                  accepted: response.accepted,
                });
              } catch {
                // 已发送的一次请求仍须回读并清理。日志故障会停止之后的创建。
                ledgerFailed = true;
              }
              return response;
            },
          }
        : session,
      startedAt,
      ledger,
      tagFormat:
        issue12 || (cli.action === "write" && cli.visibleTag)
          ? "visible"
          : "comment",
      created: new Map(),
      attemptedTitles: new Map(),
      tasks: new Map(),
      timezone: config.timezone,
      cleanup,
      recordFixture(action, id, response) {
        fixtureFailed ||= response.fixtureFailed === true;
        if (!response.fixture) return;
        const { endpoint, status, body } = response.fixture;
        const name = `${action.replaceAll(".", "-")}.${id}.json`;
        if (outputFiles.some((file) => file.name === name)) return;
        outputFiles.push({
          name,
          contents: JSON.stringify({ endpoint, status, body }, null, 2) + "\n",
        });
      },
    };
    try {
      if (cleanupId !== undefined) run.created.set(cleanupId, undefined);
      else if (issue12)
        await probeIssue12(
          run,
          cli,
          account,
          reference,
          disabled,
          attempts,
          manualInput,
        );
      else if (cli.action === "write")
        await probeDrafts(
          run,
          cli,
          capability,
          account,
          reference,
          disabled,
          attempts,
        );
    } catch (error) {
      attempts.push({
        capability: capability ?? "story.create",
        status: "not_executed",
        reason: errorCode(error),
      });
    } finally {
      // 子任务晚于父任务创建，按相反顺序关闭并逐个回读。
      for (const [id, identity] of [...run.tasks].reverse()) {
        const closed = await closeTask(run, id, identity);
        run.cleanup.push(closed);
        if (
          cli.action === "write" &&
          (issue12 || capability === "task.close" || cli.all)
        )
          attempts.push(closed);
      }
      for (const id of run.created.keys()) await cleanupDraft(run, id);
      if (ledger) {
        try {
          await ledger.append({ event: "result", attempts, cleanup });
        } catch {
          ledgerFailed = true;
        } finally {
          await ledger.close().catch(() => {
            ledgerFailed = true;
          });
        }
      }
    }
    if (out !== undefined && outputFiles.length > 0) {
      try {
        await mkdir(out, { recursive: true });
        for (const file of outputFiles) {
          await writeFile(join(out, file.name), file.contents, {
            encoding: "utf8",
            flag: "wx",
          });
          count++;
        }
      } catch {
        fixtureFailed = true;
      }
    }
    const terminal = new Map(
      attempts.map((attempt) => [attempt.capability, attempt]),
    );
    const checked = [...terminal.values()].every(
      ({ capability, status, skipped }) =>
        status === "confirmed" ||
        (cli.action === "write" &&
          (cli.all === true || issue12) &&
          status === "not_executed" &&
          (skipped || capability === "story.create.plan")),
    );
    const closed = cleanup.every(({ status }) => status === "confirmed");
    return {
      ok: checked && closed && !fixtureFailed && !ledgerFailed,
      productId: PROBE_PRODUCT_ID,
      reference: cli.action === "write" ? reference : undefined,
      scope: session.scope,
      attempts,
      cleanup,
      fixtureCount: out === undefined ? undefined : count,
      error: ledgerFailed
        ? "专项台账保存失败，禁止使用新台账重试。"
        : fixtureFailed
          ? "脱敏夹具校验或保存失败。"
          : undefined,
    };
  } catch (error) {
    return emptyReport(`${errorCode(error)} 无法完成禅道探查预检。`);
  }
}
