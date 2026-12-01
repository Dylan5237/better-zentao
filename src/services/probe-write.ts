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
  ProbeCompletionPhase,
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
import { getTaskEfforts, listExecutionTasks } from "../api/task.ts";
import {
  getStoryChangeForm,
  prepareStoryChangeBody,
} from "../api/story-change.ts";
import { latestId, storyChangeInvariants } from "./lifecycle-evidence.ts";
import { formatLocalDate, parseZentaoDateTime } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import { loadConfig, PROBE_PRODUCT_ID } from "../core/config.ts";
import type { ConfigEnv } from "../core/config.ts";
import type { StoryDetail } from "../core/dto/story.ts";
import type { Task, TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import { featureProgress } from "../domain/progress.ts";
import { detectStage, summarizeStages } from "../domain/stage.ts";
import {
  buildStoryHtmlSpec,
  parseStoryRoleTag,
  updateStoryHtmlSpec,
} from "../domain/story-html-spec.ts";
import type { StoryRoleTagFormat } from "../domain/story-html-spec.ts";
import { isCancelledTask, selectLeafTasks } from "../domain/task.ts";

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
  | "story.close.done"
  | "story.unlinkStory"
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
  readonly taskAssignee?: string;
  readonly visibleTag?: boolean;
  readonly out?: string;
  readonly issue12?: boolean;
  readonly requirement?: string;
  readonly manualFacts?: boolean;
  readonly completeValidation?: boolean;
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
    plannedNewStory?: boolean,
  ): Promise<Readonly<Record<string, string | number>> | undefined>;
  confirm(preview: ProbeManualPreview): Promise<boolean>;
  approveCompletionStage?(preview: {
    phase: ProbeCompletionPhase;
    storyId: number;
    executionId: number;
  }): Promise<boolean>;
}

interface Attempt {
  readonly capability: Probe;
  readonly status: "confirmed" | "unknown" | "not_executed" | "failed";
  readonly route?: string;
  readonly httpStatus?: number;
  readonly storyId?: number;
  readonly taskId?: number;
  readonly requirementId?: number;
  readonly phase?: ProbeCompletionPhase;
  readonly peerStoryId?: number;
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
    readonly completionValidation?: {
      enabledForAccount: boolean;
      scopeReason?: string;
    };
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
  const reservations = rows.flatMap((row, index) => {
    const parsed = ledgerReservation.safeParse(row);
    return parsed.success && parsed.data.name.includes(reference)
      ? [{ ...parsed.data, index }]
      : [];
  });
  const results = rows.flatMap((row) => {
    const parsed = ledgerResult.safeParse(row);
    return parsed.success ? parsed.data.attempts : [];
  });
  return reservations.map(({ index, ...entry }) => {
    const create =
      entry.kind === "story"
        ? "story.create"
        : entry.parent === undefined
          ? "task.create"
          : "task.create.subtask";
    // 派发回执以预留顺序和名称绑定；有编号时不合并同需求的其他创建操作。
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
    if (ids.size > 0) return { ...entry, ids: [...ids] };
    const uniqueLegacyTaskReservation =
      entry.kind === "task" &&
      reservations.filter(
        (candidate) =>
          candidate.kind === "task" &&
          candidate.storyId === entry.storyId &&
          (candidate.parent === undefined) === (entry.parent === undefined),
      ).length === 1;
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
        uniqueLegacyTaskReservation &&
        result.capability === create &&
        result.storyId === entry.storyId &&
        result.taskId !== undefined
      )
        ids.add(result.taskId);
    }
    return { ...entry, ids: [...ids] };
  });
}
const ledgerRelationKey = z
  .string()
  .regex(/^(?:story|requirement|epic):[1-9]\d*$/u);
const ledgerLink = z.object({
  event: z.literal("requirement-link-before"),
  storyId: localId,
  requirementId: z.literal(ISSUE_12_PROBE_SCOPE.requirement),
  forward: z.array(ledgerRelationKey),
  reverse: z.array(ledgerRelationKey),
});
const ledgerConfirmedLink = ledgerLink
  .pick({ storyId: true, requirementId: true })
  .extend({
    event: z.literal("requirement-link-confirmed"),
  });
const ledgerStoryLink = ledgerLink.omit({ requirementId: true }).extend({
  event: z.literal("story-link-before"),
  peerStoryId: localId,
});
const ledgerConfirmedStoryLink = ledgerStoryLink
  .pick({ storyId: true, peerStoryId: true })
  .extend({ event: z.literal("story-link-confirmed") });

function equalLinks(
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  return (
    actual.length === expected.length &&
    actual.every((id) => expected.includes(id))
  );
}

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
      ? session.readScopedTasks().catch(() => undefined)
      : undefined,
  ]);
  const objects: {
    kind: "story" | "task";
    id?: number;
    name?: string;
    status: string;
  }[] = [];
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
    const taskIdentity = {
      name,
      alternateName: `${name} 字段探查`,
      openedBy: account,
      execution: ISSUE_12_PROBE_SCOPE.execution,
      story: storyId ?? null,
      parent: parent ?? null,
    };
    const listed =
      kind === "story"
        ? stories?.truncated === false
          ? stories.items.filter(storyMatches)
          : []
        : (tasks?.filter((task) =>
            matchesTaskReservation(task, taskIdentity),
          ) ?? []);
    const candidates = ids.length > 0 ? ids : listed.map(({ id }) => id);
    const id = candidates.length === 1 ? candidates[0] : undefined;
    let status: string | undefined;
    if (id !== undefined && kind === "story") {
      const current = await ownedStory(client, id).catch(() => undefined);
      if (current && storyMatches(current)) status = current.status;
    } else if (id !== undefined && kind === "task") {
      const current = await session.readTask(id).catch(() => undefined);
      if (
        current?.id === id &&
        current.project === ISSUE_12_PROBE_SCOPE.project &&
        matchesTaskReservation(current, taskIdentity)
      )
        status = current.status;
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
    const toStory = `story:${storyId}`;
    const toRequirement = `requirement:${requirementId}`;
    if (
      !objects.some(
        (entry) => entry.kind === "story" && entry.id === storyId,
      ) ||
      forward.includes(toStory) ||
      reverse.includes(toRequirement)
    ) {
      links.push({ ...target, status: "unknown" });
      continue;
    }
    try {
      const [actualForward, actualReverse] = await Promise.all([
        session.readStoryRelationSet(requirementId, "requirement"),
        session.readStoryRelationSet(storyId, "story"),
      ]);
      const fromRequirement = actualForward.includes(toStory);
      const fromStory = actualReverse.includes(toRequirement);
      const restored =
        equalLinks(actualForward, forward) &&
        equalLinks(actualReverse, reverse);
      const confirmed = rows.some((entry) => {
        const proof = ledgerConfirmedLink.safeParse(entry);
        return proof.success && proof.data.storyId === storyId;
      });
      const linked =
        confirmed &&
        equalLinks(actualForward, [...forward, toStory]) &&
        equalLinks(actualReverse, [...reverse, toRequirement]);
      links.push({
        ...target,
        fromRequirement,
        fromStory,
        status: restored ? "absent" : linked ? "linked" : "unknown",
      });
    } catch {
      links.push({ ...target, status: "unknown" });
    }
  }
  const storyLinks = [];
  for (const row of rows) {
    const parsed = ledgerStoryLink.safeParse(row);
    if (!parsed.success) continue;
    const { storyId, peerStoryId, forward, reverse } = parsed.data;
    const target = { storyId, peerStoryId };
    const toPeer = `story:${peerStoryId}`;
    const toStory = `story:${storyId}`;
    if (
      storyId === peerStoryId ||
      forward.includes(toPeer) ||
      reverse.includes(toStory) ||
      ![storyId, peerStoryId].every((id) =>
        objects.some((item) => item.kind === "story" && item.id === id),
      )
    ) {
      storyLinks.push({ ...target, status: "unknown" });
      continue;
    }
    try {
      const actual = await session.readStoryPair(storyId, peerStoryId);
      const restored =
        equalLinks(actual.forward, forward) &&
        equalLinks(actual.reverse, reverse);
      const confirmed = rows.some((entry) => {
        const proof = ledgerConfirmedStoryLink.safeParse(entry);
        return (
          proof.success &&
          proof.data.storyId === storyId &&
          proof.data.peerStoryId === peerStoryId
        );
      });
      const linked =
        confirmed &&
        equalLinks(actual.forward, [...forward, toPeer]) &&
        equalLinks(actual.reverse, [...reverse, toStory]);
      storyLinks.push({
        ...target,
        status: restored ? "absent" : linked ? "linked" : "unknown",
      });
    } catch {
      storyLinks.push({ ...target, status: "unknown" });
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
    storyLinks,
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

function probePreflightFailure(
  error: unknown,
): Pick<Attempt, "status" | "reason" | "skipped"> {
  if (
    error instanceof BztError &&
    [
      "taskStatsScope",
      "taskSubtask",
      "taskEditFacts",
      "taskParentStatus",
      "storyWriteScope",
      "storyNativeForm",
      "storyRelation",
    ].includes(String(error.details?.probeGuard))
  )
    return { status: "not_executed", reason: error.message, skipped: true };
  return { status: "not_executed", reason: errorCode(error) };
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
    // 专项回执误指其他需求时保留原编号，防止改用另一个对象进行收尾。
    const story = await ownedStory(state.client, id);
    if (!isRunDraft(story, body)) {
      const found = state.ledger
        ? undefined
        : await findCreatedStory(state.client, body, state.startedAt);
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
    const found =
      state.ledger && id !== undefined
        ? undefined
        : await findCreatedStory(state.client, body, state.startedAt).catch(
            () => undefined,
          );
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
  readonly confirmedFinishes: Set<number>;
  readonly holdStoryCleanup: Map<number, string>;
  readonly operator: string;
  readonly testLead?: string;
  readonly clock: Clock;
  readonly canValidateCompletion: boolean;
  readonly approvalByPhase: Map<ProbeCompletionPhase, string>;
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
    return [...attempts, { ...report, ...probePreflightFailure(error) }];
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
        identity:
          state.ledger && expectedDraft
            ? { title: expectedDraft.title, openedBy: expectedDraft.assignedTo }
            : undefined,
      },
    ],
    (story) => story.status === "closed",
    undefined,
    expectedDraft,
  );
}

async function cleanupDraft(state: ProbeRun, id: number): Promise<boolean> {
  const hold = state.holdStoryCleanup.get(id);
  if (hold !== undefined) {
    state.cleanup.push({
      capability: "story.close",
      storyId: id,
      status: "unknown",
      reason: hold,
    });
    return false;
  }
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
    return result.status === "not_executed"
      ? { ...result, ...probePreflightFailure(error) }
      : { ...result, reason: errorCode(error) };
  }
}

type TaskIdentity = Pick<Task, "name" | "openedBy" | "execution" | "story"> & {
  alternateName?: string;
  parent: number | null;
};

function sameTask(
  task: Pick<Task, "name" | "openedBy" | "execution" | "story" | "deleted">,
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

function matchesTaskReservation(
  task: Pick<
    Task,
    | "name"
    | "openedBy"
    | "execution"
    | "story"
    | "deleted"
    | "parent"
    | "module"
    | "project"
    | "product"
  >,
  identity: TaskIdentity,
): boolean {
  const { module, project, execution } = ISSUE_12_PROBE_SCOPE;
  return (
    sameTask(task, identity) &&
    task.parent === identity.parent &&
    task.module === module &&
    task.execution === execution &&
    (task.project == null || task.project === project) &&
    (task.product == null || task.product === PROBE_PRODUCT_ID)
  );
}

async function probeTask(
  state: ProbeRun,
  execution: number,
  storyId: number,
  draft: ProbeDraft,
  parent?: number,
  capability: "task.create" | "task.create.subtask" = "task.create",
  phase?: ProbeCompletionPhase,
): Promise<Attempt> {
  const { module, assignedTo } = draft;
  const date = formatLocalDate(state.startedAt, state.timezone);
  const stage = phase ?? "dev";
  const fields = {
    name: phase
      ? `${phase === "test" ? "【测试】" : "【验收】"}${draft.title}`
      : `${draft.title} ${parent === undefined ? "父任务" : "子任务"}`,
    type: "devel" as const,
    story: storyId,
    module,
    assignedTo,
    pri: 3,
    estimate: 2,
    estStarted: date,
    deadline: date,
    desc:
      state.tagFormat === "visible"
        ? `<p>WP-30 #29 探查任务</p>\n<p style="color:#999;font-size:12px">[bzt:stage=${stage}]</p>`
        : "<!-- bzt:stage=dev -->\n<p>WP-30 #29 探查任务</p>",
  };
  const identity = {
    name: fields.name,
    openedBy: assignedTo,
    execution,
    story: storyId,
    parent: parent ?? null,
  };
  let response: ProbeWriteResponse;
  try {
    if (parent !== undefined) {
      const source = await state.session.readTask(parent, true);
      const registered = state.tasks.get(parent);
      if (
        !registered ||
        !sameTask(source, registered) ||
        source.execution !== execution ||
        source.story !== storyId ||
        source.parent !== null
      )
        throw new BztError("PERMISSION_DENIED", "父任务的本轮归属已变化。");
      await state.session.checkSubtaskScope(source);
    }
    await state.ledger?.reserve("task", fields.name, { storyId, parent });
    const target = {
      action: capability,
      productId: PROBE_PRODUCT_ID,
      id: execution,
    } as const;
    response = await state.session.send(
      phase !== undefined
        ? {
            ...target,
            action: "task.create",
            phase,
            body: { ...fields, execution, type: "test" },
          }
        : parent === undefined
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
                estimate: [fields.estimate],
                level: [0],
                isParent: [0],
              },
            },
    );
  } catch (error) {
    return {
      capability,
      storyId,
      ...probePreflightFailure(error),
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
  for (const id of state.ledger && ids.length > 1 ? [] : ids) {
    // 回执若误指本次已登记的其他任务，保留原任务的清理凭据。
    if (state.tasks.has(id)) continue;
    // 先登记回执 ID，清理阶段独立重读并核对创建人和标题。
    state.tasks.set(id, identity);
    const task = await state.session
      .readTask(id, parent !== undefined)
      .catch(() => undefined);
    if (
      task &&
      (state.ledger
        ? task.project === ISSUE_12_PROBE_SCOPE.project &&
          matchesTaskReservation(task, identity)
        : sameTask(task, identity))
    )
      matched.push(task);
    else if (task || state.ledger) state.tasks.delete(id);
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
      task.type === (phase === undefined ? "devel" : "test") &&
      detectStage({ name: "", desc: task.desc }).stage === stage &&
      (parent === undefined || (await readExactProbeChild(state, parent, task)))
    ) {
      state.recordFixture(capability, task.id, response);
      return { ...report, status: "confirmed", taskId: task.id };
    }
  }
  if (state.ledger && ids.length > 0) {
    if (matched.length !== 1)
      state.holdStoryCleanup.set(
        storyId,
        "任务创建回执编号缺少唯一归属证据，保留专项回执并等待复核。",
      );
    return {
      ...report,
      status: "unknown",
      taskId: ids.length === 1 ? ids[0] : undefined,
      reason: "按创建回执编号复核，不使用列表中的其他任务替代。",
    };
  }
  // 结果不明时只反查并收尾，禁止重发创建请求。
  const found = await (
    state.ledger
      ? state.session
          .readScopedTasks()
          .then((items) => ({ items, truncated: false }))
      : listExecutionTasks(state.client, execution)
  ).catch(() => undefined);
  const recovered =
    found?.items.filter((task) =>
      state.ledger
        ? matchesTaskReservation(task, identity)
        : sameTask(task, identity),
    ) ?? [];
  if (state.ledger) {
    const candidate = recovered.length === 1 ? recovered[0] : undefined;
    if (candidate !== undefined && !state.tasks.has(candidate.id)) {
      const detail = await state.session
        .readTask(candidate.id, true)
        .catch(() => undefined);
      if (
        detail &&
        detail.project === ISSUE_12_PROBE_SCOPE.project &&
        matchesTaskReservation(detail, identity)
      ) {
        state.tasks.set(candidate.id, identity);
        return {
          ...report,
          status: "unknown",
          taskId: candidate.id,
          reason: "反查已核对唯一任务，保留创建结果供复核。",
        };
      }
    }
    if (response.clearlyRejected && found && recovered.length === 0)
      return { ...report, status: "failed" };
    const reason =
      "不能从完整回读确认唯一的本轮任务，保留预留与原回执，停止该需求收尾。";
    state.holdStoryCleanup.set(storyId, reason);
    return { ...report, status: "unknown", reason };
  }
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

async function readExactProbeChild(
  state: ProbeRun,
  parent: number,
  task: TaskDetail,
) {
  const identity = state.tasks.get(parent);
  if (
    !identity ||
    task.isParent ||
    task.children.length ||
    task.path !== `,${parent},${task.id},`
  )
    return false;
  const [owner, list] = await Promise.all([
    state.session.readTask(parent, true).catch(() => undefined),
    listExecutionTasks(state.client, task.execution).catch(() => undefined),
  ]);
  if (!owner || !list || list.truncated) return false;
  const active = list.items.filter(({ deleted }) => !deleted);
  const children = active.filter((row) => row.parent === parent);
  return (
    sameTask(owner, identity) &&
    owner.isParent &&
    owner.path === `,${parent},` &&
    owner.children.length === 1 &&
    owner.children[0]?.id === task.id &&
    children.length === 1 &&
    children[0]?.id === task.id &&
    active.some((row) => row.id === parent && row.parent === null) &&
    !active.some((row) => row.parent === task.id)
  );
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
  const scope = ISSUE_12_PROBE_SCOPE;
  const matches = (task: TaskDetail) =>
    sameTask(task, identity) &&
    (state.ledger === undefined ||
      (task.parent === identity.parent &&
        task.module === scope.module &&
        (task.project == null || task.project === scope.project)));
  const evidence = (status: Task["status"]) => {
    if (!state.ledger) return;
    const { name, alternateName, openedBy, story, parent, execution } =
      identity;
    if (
      openedBy == null ||
      story == null ||
      execution !== scope.execution ||
      status === "changed" ||
      status === "closed"
    )
      throw new BztError(
        "PERMISSION_DENIED",
        "探查任务缺少已核实的身份或允许的收尾状态。",
      );
    const children = [...state.tasks].flatMap(([childId, child]) => {
      if (child.parent !== id) return [];
      if (
        child.openedBy == null ||
        child.story !== story ||
        child.execution !== scope.execution
      )
        throw new BztError("PERMISSION_DENIED", "子任务回执缺少同轮归属证据。");
      return [
        {
          id: childId,
          name: child.name,
          alternateName: child.alternateName,
          openedBy: child.openedBy,
        },
      ];
    });
    return {
      name,
      alternateName,
      openedBy,
      story,
      parent,
      execution,
      status,
      project: scope.project,
      module: scope.module,
      children,
    };
  };
  try {
    const initial = await state.session.readTask(id);
    if (!matches(initial))
      return { ...report, reason: "无法确认这是本次探查创建的任务。" };
    if (initial.status === "closed")
      return { ...report, status: "confirmed", skipped: true };
    let closeFrom = initial.status;
    if (initial.status !== "done" && initial.status !== "cancel") {
      // 禅道 22.6 未开始/进行中任务需先取消再关闭。
      const cancelResponse = await state.session.send({
        action: "task.close",
        candidate: "cancel",
        productId: PROBE_PRODUCT_ID,
        id,
        body: {},
        identity: evidence(initial.status),
      });
      report = {
        ...report,
        route: cancelResponse.route,
        httpStatus: cancelResponse.httpStatus,
        status: "unknown",
      };
      const afterCancel = await state.session.readTask(id);
      if (
        !matches(afterCancel) ||
        afterCancel.status !== "cancel" ||
        !cancelResponse.accepted
      ) {
        return report;
      }
      state.recordFixture("task.cancel", id, cancelResponse);
      closeFrom = "cancel";
    }
    const response = await state.session.send({
      action: "task.close",
      ...(state.ledger === undefined ? {} : { candidate: "v2" as const }),
      productId: PROBE_PRODUCT_ID,
      id,
      body: {},
      identity: evidence(closeFrom),
    });
    report = {
      ...report,
      route: response.route,
      httpStatus: response.httpStatus,
      status: "unknown",
    };
    const task = await state.session.readTask(id);
    if (matches(task) && task.status === "closed" && response.accepted) {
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
    if (
      state.ledger &&
      error instanceof BztError &&
      error.details?.probeGuard === "taskCleanupAncestor"
    ) {
      if (identity.story !== null)
        state.holdStoryCleanup.set(identity.story, error.message);
      return { ...report, status: "not_executed", reason: error.message };
    }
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
  target: {
    storyId?: number;
    taskId?: number;
    requirementId?: number;
    peerStoryId?: number;
  },
): Promise<Attempt> {
  const initial = { capability: request.action, ...target };
  let response: ProbeWriteResponse;
  try {
    response = await state.session.send(request);
  } catch (error) {
    return { ...initial, ...probePreflightFailure(error) };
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
  alternate?: string,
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
  try {
    const before = await ownedStory(state.client, storyId);
    if (
      !isRunDraft(before, draft) ||
      before.version == null ||
      before.lastEditedDate == null
    ) {
      attempts.push({
        ...notExecuted(action, "未取得本轮需求的版本与最后编辑时间。"),
        ...evidence,
        skipped: true,
      });
      return;
    }
    const basis = { version: before.version, editedAt: before.lastEditedDate };
    const form = await getStoryChangeForm(state.client, storyId);
    if (
      form.reviewer.some(
        (reviewer) => reviewer !== draft.assignedTo && reviewer !== alternate,
      )
    ) {
      attempts.push({
        ...notExecuted(action, "原生审核人配置含本轮未指定的账号。"),
        ...evidence,
        skipped: true,
      });
      return;
    }
    const spec = updateStoryHtmlSpec(before.spec ?? draft.spec, {
      scope: "#29 隔离产品的正文变更探查。",
    });
    const verify = `#29 验收探查 ${reference}`;
    const body = prepareStoryChangeBody(
      form,
      { id: storyId, product: PROBE_PRODUCT_ID, module: draft.module },
      basis,
      {
        title: before.title,
        spec,
        verify,
      },
    );
    const original = storyChangeInvariants(before);
    const prior = (
      await getStoryDetailV2(state.client, storyId)
    ).actions.reduce((max, { id }) => Math.max(max, id), 0);
    await state.ledger?.append({
      event: "story-change-before",
      ...evidence,
      version: basis.version,
      editedAt: basis.editedAt,
    });
    attempts.push(
      await probeCandidate(
        state,
        { ...target, action: "story.change", body, basis },
        async () => {
          const [persisted, { actions }, after] = await Promise.all([
            ownedStory(state.client, storyId),
            getStoryDetailV2(state.client, storyId),
            getStoryChangeForm(state.client, storyId),
          ]);
          return (
            persisted.status === "changing" &&
            persisted.version === basis.version + 1 &&
            persisted.lastEditedDate != null &&
            persisted.lastEditedDate >= basis.editedAt &&
            persisted.title === before.title &&
            persisted.spec === spec &&
            persisted.verify === verify &&
            storyChangeInvariants(persisted) === original &&
            after.id === storyId &&
            after.product === PROBE_PRODUCT_ID &&
            after.color === body.color &&
            after.version === persisted.version &&
            after.status === "changing" &&
            after.editedAt === persisted.lastEditedDate &&
            after.reviewer.length === body.reviewer.length &&
            after.reviewer.every((reviewer) =>
              body.reviewer.includes(reviewer),
            ) &&
            actions.filter(
              (row) =>
                row.id > prior &&
                row.actor === draft.assignedTo &&
                row.action.toLowerCase() === "changed",
            ).length === 1
          );
        },
        evidence,
      ),
    );
  } catch (error) {
    attempts.push({
      ...notExecuted(
        action,
        error instanceof BztError && error.details?.phase === "pre_send"
          ? error.message
          : "未验证原生变更配置、无孪生、内容或版本时间证据。",
      ),
      ...evidence,
      skipped: true,
    });
  }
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
        if (!sameTask(task, identity) || task.status !== status) return false;
        if (request.action === "task.activate")
          return (
            task.left === request.body.left &&
            task.assignedTo === request.body.assignedTo &&
            task.realStarted === initial.realStarted &&
            task.consumed === initial.consumed
          );
        if (request.action === "task.restart")
          return (
            task.left === request.body.left &&
            task.assignedTo === request.body.assignedTo &&
            task.realStarted === initial.realStarted &&
            task.consumed === initial.consumed
          );
        return (
          task.realStarted === initial.realStarted &&
          task.consumed === initial.consumed
        );
      },
      evidence,
    );
  if (action === "task.edit") {
    const facts = (task: TaskDetail) => [
      task.project,
      task.parent,
      task.path,
      task.type,
      task.mode,
      task.fromBug,
      task.status,
      task.assignedTo,
      task.assignedDate,
      task.openedDate,
      task.realStarted,
      task.finishedBy,
      task.finishedDate,
      task.closedDate,
      task.closedReason,
      task.consumed,
      task.left,
    ];
    let estimate: number;
    try {
      estimate = await state.session.checkTaskEditFacts(initial);
    } catch (error) {
      attempts.push({
        capability: action,
        ...evidence,
        ...probePreflightFailure(error),
      });
      return;
    }
    const date = formatLocalDate(state.startedAt, state.timezone);
    const name = `${initial.name} 字段探查`;
    state.tasks.set(taskId, { ...identity, alternateName: name });
    const keys = {
      name,
      estStarted: date,
      deadline: date,
      estimate,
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
            task.module === keys.module &&
            facts(task).every(
              (value, index) => value === facts(initial)[index],
            ) &&
            (await state.session.checkTaskEditFacts(task)) === estimate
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
        {
          ...target,
          action,
          executionId: initial.execution,
          body: { assignedTo: alternate },
        },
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
    const skip = (reason: string) =>
      attempts.push({ ...notExecuted(action, reason), taskId, skipped: true });
    if (action === "task.start") {
      skip("首次开始需要本人录入实际开始时间并确认。");
    } else if (action === "task.pause") {
      if (initial.status !== "doing") skip("没有已开始的任务可暂停。");
      else attempts.push(await run({ ...target, action, body: {} }, "pause"));
    } else if (action === "task.cancel") {
      if (!["wait", "doing", "pause"].includes(initial.status))
        skip("当前状态不可取消。");
      else attempts.push(await run({ ...target, action, body: {} }, "cancel"));
    } else if (action === "task.restart") {
      const { realStarted, left, consumed, assignedTo } = initial;
      if (
        initial.status !== "pause" ||
        realStarted == null ||
        left == null ||
        left <= 0 ||
        consumed == null ||
        assignedTo !== draft.assignedTo
      ) {
        skip("重新开始需要暂停状态和已读回的实际开始、累计已耗、正数剩余。");
        return;
      }
      const realStartedText = new Intl.DateTimeFormat("sv-SE", {
        timeZone: state.timezone,
        dateStyle: "short",
        timeStyle: "medium",
      }).format(realStarted);
      attempts.push(
        await run(
          {
            ...target,
            action,
            body: { assignedTo, consumed, left, realStarted: realStartedText },
          },
          "doing",
        ),
      );
    } else {
      if (
        !state.ledger &&
        initial.status === "wait" &&
        !disabled.includes("task.cancel")
      ) {
        const cancelled = await run(
          { ...target, action: "task.cancel", body: {} },
          "cancel",
        );
        attempts.push(cancelled);
        if (cancelled.status === "confirmed")
          await probeTaskLifecycle(
            state,
            action,
            taskId,
            draft,
            disabled,
            attempts,
          );
        return;
      }
      const { left } = initial;
      if (
        !["cancel", "done", "closed"].includes(initial.status) ||
        left == null ||
        left <= 0
      ) {
        skip("当前任务未满足激活状态或没有正数剩余工时回读。");
        return;
      }
      const status =
        initial.status === "cancel" && initial.realStarted == null
          ? "wait"
          : "doing";
      if (status === "doing" && initial.realStarted == null) {
        skip("没有已记录的实际开始时间，不能激活为进行中。");
        return;
      }
      attempts.push(
        await run(
          {
            ...target,
            action,
            body: { assignedTo: draft.assignedTo, left, status },
          },
          status,
        ),
      );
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
  action: Exclude<ManualProbeAction, "story.submitReview">,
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
  const initial =
    action === "story.review" ? undefined : await state.session.readTask(id);
  const identity = state.tasks.get(id);
  if (
    action !== "story.review" &&
    (!initial ||
      !identity ||
      !sameTask(initial, identity) ||
      initial.isParent ||
      initial.children.length ||
      initial.team.length ||
      initial.assignedTo !== account ||
      initial.status !== (action === "task.start" ? "wait" : "doing") ||
      (action !== "task.start" && initial.realStarted == null))
  ) {
    return {
      ...notExecuted(action, "缺少本人负责的本轮叶子任务或所需的已记录状态。"),
      ...target,
      skipped: true,
    };
  }
  if (action === "task.recordEffort" || action === "task.finish") {
    try {
      await state.session.checkCompletionScope();
    } catch (error) {
      const failure = probePreflightFailure(error);
      return {
        ...notExecuted(
          action,
          failure.skipped
            ? (failure.reason ?? "未核定统计范围。")
            : "缺少已开始的上级或可核对的项目统计范围。",
        ),
        ...target,
        skipped: true,
      };
    }
  }
  const bodyInput = await manual.read(action, id);
  const request = parseManualProbeRequest({
    action,
    id,
    productId: PROBE_PRODUCT_ID,
    body:
      action === "task.start" && initial && bodyInput
        ? { ...bodyInput, assignedTo: account }
        : bodyInput,
  });
  if (!request || request.action === "story.submitReview")
    return {
      ...notExecuted(action, "未收到完整有效的人工事实字段。"),
      ...target,
      skipped: true,
    };
  if (request.action === "story.review") {
    const body = await state.session
      .prepareStoryReview(id, request.body.result, request.body.comment)
      .catch(() => undefined);
    if (!body)
      return {
        ...notExecuted(
          action,
          "本轮仅可核实首次审核的通过或有待明确。原生权限、保留字段、必填项或通知范围未能通过复核。",
        ),
        ...target,
        skipped: true,
      };
    const before = await getStoryDetailV2(state.client, id);
    const previousActions = latestId(before.actions);
    return probeCandidate(
      state,
      { ...request, body },
      async () => {
        const { story, actions } = await getStoryDetailV2(state.client, id);
        return (
          story.id === id &&
          story.product === PROBE_PRODUCT_ID &&
          !story.deleted &&
          story.version === before.story.version &&
          story.assignedTo === body.assignedTo &&
          story.pri === body.pri &&
          (story.estimate ?? 0) === body.estimate &&
          story.status === (body.result === "pass" ? "active" : "draft") &&
          actions.filter(
            (row) =>
              row.id > previousActions &&
              row.actor === account &&
              row.action.toLowerCase() === "reviewed" &&
              row.reviewResult === body.result &&
              (row.comment?.trim() === body.comment ||
                row.comment?.trim() === `<p>${body.comment}</p>`),
          ).length === 1
        );
      },
      target,
    );
  }
  if (!initial || !identity)
    return {
      ...notExecuted(action, "无法确认本次创建的任务身份。"),
      ...target,
    };
  if (request.action === "task.start") {
    const { body } = request;
    const realStarted = parseZentaoDateTime(body.realStarted, state.timezone);
    return probeCandidate(
      state,
      request,
      async () => {
        const task = await state.session.readTask(id);
        return (
          sameTask(task, identity) &&
          task.status === "doing" &&
          task.assignedTo === body.assignedTo &&
          task.realStarted === realStarted &&
          task.consumed === body.consumed &&
          task.left === body.left
        );
      },
      target,
    );
  }
  const beforeEfforts = await getTaskEfforts(state.client, id).catch(
    () => undefined,
  );
  if (!beforeEfforts)
    return {
      ...notExecuted(action, "无法读取现有工时记录。"),
      ...target,
      skipped: true,
    };
  const newEfforts = async () =>
    (await getTaskEfforts(state.client, id)).filter(
      (row) => !beforeEfforts.some(({ id }) => id === row.id),
    );
  if (request.action === "task.recordEffort") {
    const { body } = request;
    return probeCandidate(
      state,
      request,
      async () => {
        const task = await state.session.readTask(id);
        const added = await newEfforts();
        return (
          sameTask(task, identity) &&
          task.status === "doing" &&
          task.realStarted === initial.realStarted &&
          task.left === body.left &&
          task.assignedTo === account &&
          task.consumed != null &&
          initial.consumed != null &&
          Math.abs(task.consumed - initial.consumed - body.consumed) < 1e-8 &&
          added.length === 1 &&
          added.some(
            (row) =>
              row.account === account &&
              row.date === body.date &&
              row.consumed === body.consumed &&
              row.left === body.left &&
              row.work === body.work,
          )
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
      const added = await newEfforts();
      return (
        sameTask(task, identity) &&
        task.status === "done" &&
        task.finishedBy === account &&
        realStarted != null &&
        task.realStarted === Math.floor(realStarted / 60_000) * 60_000 &&
        finishedDate != null &&
        task.finishedDate === finishedDate &&
        initial.consumed !== null &&
        task.consumed !== null &&
        Math.abs(task.consumed - initial.consumed - body.currentConsumed) <
          1e-8 &&
        task.left === 0 &&
        (body.currentConsumed === 0
          ? added.length === 0
          : added.length === 1 &&
            added.some(
              (row) =>
                row.account === account &&
                row.date === body.finishedDate.slice(0, 10) &&
                row.consumed === body.currentConsumed &&
                row.left === 0,
            ))
      );
    },
    target,
  );
}

const completionStages = [
  { id: "dev", name: "研发" },
  { id: "test", name: "测试" },
  { id: "acceptance", name: "验收" },
] as const;

function completionSubject(story: StoryDetail): string {
  return JSON.stringify([
    story.id,
    story.version,
    story.title,
    story.spec,
    story.verify,
  ]);
}

function maintainsProbeStory(story: StoryDetail, operator: string): boolean {
  return (
    story.openedBy === operator &&
    parseStoryRoleTag(story.spec ?? "")?.maintainer === operator
  );
}

async function readClosureTasks(session: Session, story: StoryDetail) {
  const { plan, execution, project, module } = ISSUE_12_PROBE_SCOPE;
  if (
    story.category !== "feature" ||
    !["active", "changing"].includes(story.status) ||
    story.module !== module ||
    story.plan?.length !== 1 ||
    story.plan[0] !== plan
  )
    return { reason: "需求缺少正常完成关闭所需的范围或状态。" };
  if (
    story.executions.length !== 1 ||
    !story.executions.some(
      (item) =>
        item.id === execution &&
        (item.project == null || item.project === project),
    )
  )
    return { reason: "无法完整确认需求只关联专项执行。" };

  const tasks = (await session.readScopedTasks()).filter(
    (task) => task.story === story.id && !task.deleted,
  );
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const details = new Map<number, TaskDetail>();
  const children = Map.groupBy(tasks, (task) => task.parent);
  const storyTaskIds = new Set(story.tasks?.map(({ id }) => id));
  const incomplete = { reason: "需求任务、父子关系或归属回读不完整。" };
  if (
    byId.size !== tasks.length ||
    !story.tasks ||
    storyTaskIds.size !== story.tasks.length ||
    story.tasks.some(({ id, status }) => byId.get(id)?.status !== status) ||
    tasks.some(
      (task) =>
        task.execution !== execution ||
        task.module !== module ||
        (task.project != null && task.project !== project) ||
        (task.product != null && task.product !== PROBE_PRODUCT_ID) ||
        (task.parent === null && !storyTaskIds.has(task.id)) ||
        (task.parent != null && byId.get(task.parent)?.parent !== null) ||
        (task.isParent && !children.has(task.id)),
    )
  )
    return incomplete;
  for (const task of tasks) {
    const detail = await session.readTask(task.id, true).catch(() => undefined);
    const childIds = new Set(children.get(task.id)?.map(({ id }) => id));
    if (
      !detail ||
      detail.story !== story.id ||
      detail.execution !== execution ||
      detail.project !== project ||
      detail.module !== module ||
      detail.parent !== task.parent ||
      detail.status !== task.status ||
      detail.finishedDate !== task.finishedDate ||
      detail.closedReason !== task.closedReason ||
      detail.isParent !== childIds.size > 0 ||
      detail.children.length !== childIds.size ||
      !detail.children.every((child) => childIds.delete(child.id))
    )
      return incomplete;
    details.set(task.id, detail);
  }
  const summary = summarizeStages(
    tasks.map((task) => ({
      ...task,
      isParent: children.has(task.id),
    })),
  );
  return { tasks, byId, details, summary };
}

type CompletionFactContext = Pick<
  ProbeRun,
  "client" | "operator" | "testLead" | "clock" | "timezone"
>;

async function hasCompletionFacts(
  context: CompletionFactContext,
  details: ReadonlyMap<number, TaskDetail>,
  phase?: "dev" | ProbeCompletionPhase,
): Promise<boolean> {
  const now = context.clock();
  let verified = 0;
  for (const task of selectLeafTasks([...details.values()])) {
    const parent = task.parent === null ? undefined : details.get(task.parent);
    const inherited = parent && detectStage(parent).stage;
    const stage =
      inherited && inherited !== "unknown"
        ? inherited
        : detectStage(task).stage;
    if (phase !== undefined && phase !== stage) continue;
    const finisher =
      stage === "test"
        ? context.testLead
        : stage === "acceptance"
          ? context.operator
          : task.finishedBy;
    const { realStarted, finishedDate, consumed } = task;
    if (
      stage === "unknown" ||
      !finisher ||
      task.finishedBy !== finisher ||
      !["done", "closed"].includes(task.status) ||
      isCancelledTask(task) ||
      task.left !== 0 ||
      realStarted == null ||
      finishedDate == null ||
      realStarted > finishedDate ||
      finishedDate > now ||
      consumed == null ||
      consumed <= 0
    )
      return false;
    const started = formatLocalDate(realStarted, context.timezone);
    const finished = formatLocalDate(finishedDate, context.timezone);
    const efforts = await getTaskEfforts(context.client, task.id).catch(
      () => undefined,
    );
    if (
      !efforts ||
      !efforts.some((row) => row.account === finisher && row.consumed > 0) ||
      efforts.some(({ date }) => date < started || date > finished) ||
      Math.abs(
        efforts.reduce((total, row) => total + row.consumed, 0) - consumed,
      ) >= 0.005
    )
      return false;
    verified++;
  }
  return verified > 0;
}

async function readCompletionDefects(
  session: Session,
  story: StoryDetail,
  taskIds: ReadonlyMap<number, Task>,
) {
  const defects = await session.readOpenBugs().catch(() => undefined);
  if (!defects || !story.bugs)
    return { reason: "缺陷列表不完整，无法核对测试门禁。" };
  const related = defects.filter(
    (bug) =>
      bug.story === story.id || (bug.task != null && taskIds.has(bug.task)),
  );
  const matched = new Set(related.map(({ id }) => id));
  if (
    story.bugs.some(({ id, status }) => status !== "closed" && !matched.has(id))
  )
    return { reason: "需求与产品缺陷回读不一致，无法核对测试门禁。" };
  return { related };
}

async function readDoneClosureEvidence(
  context: CompletionFactContext &
    Pick<ProbeRun, "session" | "confirmedFinishes" | "approvalByPhase">,
  story: StoryDetail,
): Promise<
  { reason: string } | { leafTasks: { id: number; status: string }[] }
> {
  const { session, operator, confirmedFinishes, approvalByPhase } = context;
  if (confirmedFinishes.size === 0)
    return { reason: "本轮没有本人确认且已回读的任务完成事实。" };
  if (!maintainsProbeStory(story, operator))
    return { reason: "当前账号不是回读确认的需求状态维护人。" };
  if (
    [...approvalByPhase.values()].some(
      (subject) => subject !== completionSubject(story),
    )
  )
    return { reason: "需求版本或验收内容在测试、验收准备后发生变化。" };
  const read = await readClosureTasks(session, story);
  if (read.reason !== undefined) return { reason: read.reason };
  const { tasks, byId, details, summary } = read;
  if (
    !tasks.some(
      ({ id, status }) => confirmedFinishes.has(id) && status === "done",
    )
  )
    return { reason: "缺少仍归属该需求的本轮人工完成任务。" };
  const missing = completionStages.filter(
    ({ id }) => summary.stages[id]?.status !== "completed",
  );
  if (missing.length > 0)
    return {
      reason: `缺少阶段完成证据（${missing.map(({ name }) => name).join("、")}）。`,
    };
  if (summary.hasUnknownTasks || !(await hasCompletionFacts(context, details)))
    return {
      reason: "叶子任务缺少与阶段角色及对象匹配的实际开始、完成和工时证据。",
    };
  const defects = await readCompletionDefects(session, story, byId);
  if (defects.reason !== undefined) return { reason: defects.reason };
  if (
    featureProgress({
      ...story,
      ...summary,
      bugs: defects.related,
      tasksComplete: true,
    }).progress !== "可关闭"
  )
    return { reason: "尚有未关闭的严重缺陷，测试门禁未满足。" };
  return {
    leafTasks: selectLeafTasks(tasks).map(({ id, status }) => ({ id, status })),
  };
}

async function probeCompletionStages(
  state: ProbeRun,
  storyId: number,
  draft: ProbeDraft,
  disabled: readonly string[],
  attempts: Attempt[],
  manual: ManualProbeInput | undefined,
): Promise<void> {
  const executionId = ISSUE_12_PROBE_SCOPE.execution;
  const skip = (phase: ProbeCompletionPhase, reason: string) => {
    attempts.push({
      ...notExecuted("task.create", reason),
      phase,
      storyId,
      skipped: true,
    });
  };
  if (!state.canValidateCompletion || !manual?.approveCompletionStage) {
    skip("test", "需要明确登记的模块测试负责人和本人阶段确认。");
    return;
  }
  if (
    [
      "task.create",
      "task.start",
      "task.recordEffort",
      "task.finish",
      "task.close",
    ].some((action) => disabled.includes(action))
  ) {
    skip("test", "阶段所需的创建、实际录入或收尾能力已禁用。");
    return;
  }
  const initial = await ownedStory(state.client, storyId);
  const subject = completionSubject(initial);
  const eligibility = async (
    phase: ProbeCompletionPhase,
  ): Promise<{ complete: boolean } | { reason: string }> => {
    const current = await ownedStory(state.client, storyId);
    if (
      !maintainsProbeStory(current, state.operator) ||
      current.version == null ||
      completionSubject(current) !== subject
    )
      return { reason: "无法确认状态维护人，或者需求版本与验收内容已变化。" };
    const read = await readClosureTasks(state.session, current);
    if (read.reason !== undefined) return { reason: read.reason };
    const { tasks, byId, details, summary } = read;
    if (
      summary.stages.dev?.status !== "completed" ||
      !tasks.some(
        ({ id, status }) =>
          state.confirmedFinishes.has(id) && status === "done",
      ) ||
      !(await hasCompletionFacts(state, details, "dev"))
    )
      return { reason: "先核对研发叶子任务的实际完成回执。" };
    if (summary.stages[phase]?.status === "completed")
      return (await hasCompletionFacts(state, details, phase))
        ? { complete: true }
        : {
            reason:
              "已有阶段只有完成状态或缺少真实时间、对应角色与可核对的工时，请核对已有任务。",
          };
    if (summary.stages[phase] !== undefined || summary.hasUnknownTasks)
      return {
        reason: "同一需求已有该阶段任务或任务阶段不明，请按现有对象核对。",
      };
    if (phase === "acceptance") {
      const defects = await readCompletionDefects(state.session, current, byId);
      if (
        summary.stages.test?.status !== "completed" ||
        !(await hasCompletionFacts(state, details, "test")) ||
        defects.reason !== undefined ||
        defects.related?.some(
          (bug) => !bug.deleted && (bug.severity === 1 || bug.severity === 2),
        )
      )
        return {
          reason: defects.reason ?? "测试阶段尚未完成或仍有未关闭的严重缺陷。",
        };
    }
    try {
      await state.session.checkCompletionScope();
    } catch {
      return {
        reason: "专项执行、项目或项目集状态与统计范围无法证明允许继续。",
      };
    }
    return { complete: false };
  };
  const check = (phase: ProbeCompletionPhase) =>
    eligibility(phase).catch(() => ({
      reason: "无法回读阶段任务范围或测试门禁。",
    }));
  for (const phase of ["test", "acceptance"] as const) {
    const before = await check(phase);
    if ("reason" in before) {
      skip(phase, before.reason);
      return;
    }
    if (before.complete) continue;
    if (
      !(await manual.approveCompletionStage({ phase, storyId, executionId }))
    ) {
      skip(phase, "操作者未选择在本轮执行这个阶段。");
      return;
    }
    const fresh = await check(phase);
    if ("reason" in fresh) {
      skip(phase, fresh.reason);
      return;
    }
    if (fresh.complete) continue;
    state.approvalByPhase.set(phase, subject);
    const created = await probeTask(
      state,
      executionId,
      storyId,
      draft,
      undefined,
      "task.create",
      phase,
    );
    attempts.push({ ...created, phase });
    if (created.status !== "confirmed" || created.taskId === undefined) return;
    for (const action of [
      "task.start",
      "task.recordEffort",
      "task.finish",
    ] as const) {
      const result = await probeManual(
        state,
        action,
        created.taskId,
        state.operator,
        manual,
        disabled,
      );
      attempts.push({ ...result, phase });
      if (result.status !== "confirmed") return;
    }
    state.confirmedFinishes.add(created.taskId);
  }
}

async function probeDoneClosure(
  state: ProbeRun,
  storyId: number,
): Promise<Attempt> {
  const capability = "story.close.done";
  const evidence = await ownedStory(state.client, storyId)
    .then((story) => readDoneClosureEvidence(state, story))
    .catch(() => ({ reason: "无法读取正常完成关闭所需的阶段或测试证据。" }));
  if ("reason" in evidence)
    return {
      ...notExecuted(capability, evidence.reason),
      storyId,
      skipped: true,
    };

  const result = await probeCandidate(
    state,
    {
      action: capability,
      productId: PROBE_PRODUCT_ID,
      id: storyId,
      body: { closedReason: "done" },
    },
    async () => {
      const closed = await ownedStory(state.client, storyId);
      return closed.status === "closed" && closed.closedReason === "done";
    },
    { storyId },
  );
  if (result.status === "unknown")
    state.holdStoryCleanup.set(
      storyId,
      "完成关闭回读未确认，保留专项回执并等待复核。",
    );
  return result;
}

async function probeRequirementPair(
  state: ProbeRun,
  storyId: number,
  attempts: Attempt[],
) {
  const requirementId = ISSUE_12_PROBE_SCOPE.requirement;
  const target = { storyId, requirementId };
  const toStory = `story:${storyId}`;
  const toRequirement = `requirement:${requirementId}`;
  const readBoth = async () => {
    const [forward, reverse] = await Promise.all([
      state.session.readStoryRelationSet(requirementId, "requirement"),
      state.session.readStoryRelationSet(storyId, "story"),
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
    before.forward.includes(toStory) ||
    before.reverse.includes(toRequirement)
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
  const expectedForward = [...before.forward, toStory];
  const expectedReverse = [...before.reverse, toRequirement];
  const exactAddition = ({
    forward,
    reverse,
  }: Awaited<ReturnType<typeof readBoth>>) =>
    equalLinks(forward, expectedForward) &&
    equalLinks(reverse, expectedReverse);
  const base = { id: requirementId, productId: PROBE_PRODUCT_ID } as const;
  const linked = await probeCandidate(
    state,
    {
      ...base,
      action: "requirement.linkStory",
      body: { stories: [storyId] },
      baseline: { forward: [...before.forward], reverse: [...before.reverse] },
    },
    async () => exactAddition(await readBoth()),
    target,
  );
  attempts.push(linked);
  if (linked.status !== "confirmed") {
    state.cleanup.push({
      ...notExecuted(
        "requirement.unlinkStory",
        "未确认本轮写入使双方仅新增这条边，冻结撤销并保留回读证据。",
      ),
      ...target,
    });
    return;
  }

  try {
    await state.ledger?.append({
      event: "requirement-link-confirmed",
      ...target,
    });
    const after = await readBoth();
    if (!exactAddition(after)) {
      await state.ledger?.append({
        event: "requirement-unlink-held",
        ...target,
        ...after,
      });
      state.cleanup.push({
        ...notExecuted(
          "requirement.unlinkStory",
          "撤销前双向关系集合已变化，等待人工核对。",
        ),
        ...target,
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
            equalLinks(cleaned.forward, before.forward) &&
            equalLinks(cleaned.reverse, before.reverse)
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

async function probeIssue12StoryPair(
  state: ProbeRun,
  storyId: number,
  peerStoryId: number,
  attempts: Attempt[],
) {
  const target = { storyId, peerStoryId };
  const read = () => state.session.readStoryPair(storyId, peerStoryId);
  const baseline = await read().catch(() => undefined);
  if (
    !baseline ||
    [...baseline.forward, ...baseline.reverse].some(
      (link) =>
        link.endsWith(":" + storyId) || link.endsWith(":" + peerStoryId),
    )
  ) {
    attempts.push({
      ...notExecuted(
        "story.linkStory",
        "未取得两端完整关联基线，或所选关系已经存在。",
      ),
      ...target,
    });
    return true;
  }

  const afterLink = {
    forward: [...baseline.forward, "story:" + peerStoryId],
    reverse: [...baseline.reverse, "story:" + storyId],
  };
  const matches = async (expected: typeof baseline) => {
    const actual = await read();
    return (["forward", "reverse"] as const).every(
      (key) =>
        actual[key].length === expected[key].length &&
        actual[key].every((link) => expected[key].includes(link)),
    );
  };
  await state.ledger?.append({
    event: "story-link-before",
    ...target,
    ...baseline,
  });
  const ref = { productId: PROBE_PRODUCT_ID, id: storyId } as const;
  const linked = await probeCandidate(
    state,
    {
      ...ref,
      action: "story.linkStory",
      body: { stories: [peerStoryId] },
      baseline,
    },
    () => matches(afterLink),
    target,
  );
  attempts.push(linked);
  if (linked.status !== "confirmed") {
    if (linked.status === "unknown")
      state.cleanup.push({
        ...notExecuted(
          "story.unlinkStory",
          "新增关系的双向证据不足，保留台账等待核对。",
        ),
        ...target,
      });
    return linked.status !== "unknown";
  }
  await state.ledger?.append({ event: "story-link-confirmed", ...target });
  await state.ledger?.append({ event: "story-unlink-before", ...target });
  const cleaned = await probeCandidate(
    state,
    {
      ...ref,
      action: "story.unlinkStory",
      linkedStoryId: peerStoryId,
      body: {},
    },
    () => matches(baseline),
    target,
  );
  state.cleanup.push(cleaned);
  return cleaned.status === "confirmed";
}

async function probeIssue12StorySubmission(
  state: ProbeRun,
  storyId: number,
  account: string,
  alternate: string | undefined,
  manual: ManualProbeInput | undefined,
  attempts: Attempt[],
  dedicatedDraft?: ProbeDraft,
): Promise<Attempt | undefined> {
  const action = "story.submitReview";
  const skipped = (reason: string) => ({
    ...notExecuted(action, reason),
    storyId,
    skipped: true,
  });
  if (!manual) return skipped("需在专项交互中明确选择并确认测试审核人。");
  const available = await state.session
    .readStorySubmission(storyId)
    .catch(() => undefined);
  if (available?.status !== "draft" || !available.reviewerAllowed)
    return skipped("未验证原生待审配置、可用测试审核人或独立无孪生草稿。");
  const request = parseManualProbeRequest({
    action,
    id: storyId,
    productId: PROBE_PRODUCT_ID,
    body: await manual.read(action, storyId, dedicatedDraft !== undefined),
  });
  if (request?.action !== action) return skipped("缺少有效的人工审核人选择。");
  const [reviewer] = request.body.reviewer;
  if (reviewer !== account && reviewer !== alternate)
    return skipped("审核人须为本轮已经指定的测试账号。");
  let before = await state.session
    .readStorySubmission(storyId, reviewer)
    .catch(() => undefined);
  if (before?.status !== "draft" || !before.reviewerAllowed)
    return skipped("所选测试账号不在原生审核人目录，或草稿已变化。");

  if (dedicatedDraft) {
    const created = await createDraft(
      state,
      "story.create.design",
      dedicatedDraft,
    );
    attempts.push(created);
    if (created.status !== "confirmed" || created.storyId === undefined)
      return created.status === "unknown"
        ? undefined
        : skipped("未能创建独立送审草稿。");
    storyId = created.storyId;
    before = await state.session
      .readStorySubmission(storyId, reviewer)
      .catch(() => undefined);
    if (before?.status !== "draft" || !before.reviewerAllowed)
      return skipped("新建草稿未回读为独立可送审样本。");
  }

  const baseline = before;
  const priorActionId = baseline.actions.reduce(
    (max, { id }) => Math.max(max, id),
    0,
  );
  await state.ledger?.append({
    event: "story-submit-review-before",
    storyId,
    priorActionId,
  });
  return probeCandidate(
    state,
    { ...request, id: storyId },
    async () => {
      const after = await state.session.readStorySubmission(storyId, reviewer);
      return (
        after.status === "reviewing" &&
        after.assignedTo === baseline.assignedTo &&
        after.version === baseline.version &&
        after.stage === baseline.stage &&
        after.currentReviewers.length === 1 &&
        after.currentReviewers[0] === reviewer &&
        after.actions.filter(
          (entry) =>
            entry.id > priorActionId &&
            entry.actor === account &&
            entry.action.toLowerCase() === "submitreview" &&
            entry.history?.some(
              ({ field, old, new: next }) =>
                field === "status" && old === "draft" && next === "reviewing",
            ),
        ).length === 1
      );
    },
    { storyId },
  );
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
  let changeSampleId: number | undefined;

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
      if (!unavailable("story.linkStory")) {
        if (unavailable("story.unlinkStory"))
          attempts.push(
            notExecuted("story.linkStory", "撤销能力已禁用，跳过本轮链接。"),
          );
        else if (
          !(await probeIssue12StoryPair(state, storyId, peer.storyId, attempts))
        )
          return;
      }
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
      const reopenAvailable = !unavailable("story.reopen");
      const submitted = unavailable("story.submitReview")
        ? undefined
        : await probeIssue12StorySubmission(
            state,
            peer.storyId,
            account,
            cli.assignee,
            manual,
            attempts,
            reopenAvailable
              ? { ...peerDraft, title: `${peerDraft.title} 专用送审` }
              : undefined,
          );
      if (submitted) attempts.push(submitted);
      if (halted()) return;
      const submittedId = submitted?.storyId;
      if (
        submitted?.status === "confirmed" &&
        submittedId !== undefined &&
        !unavailable("story.review")
      ) {
        const pending = await state.session
          .readStorySubmission(submittedId)
          .catch(() => undefined);
        const reviewed =
          pending?.status === "reviewing" &&
          pending.currentReviewers.length === 1 &&
          pending.currentReviewers[0] === account
            ? await probeManual(
                state,
                "story.review",
                submittedId,
                account,
                manual,
                disabled,
              )
            : {
                ...notExecuted(
                  "story.review",
                  "当前登录账号不是本轮唯一待审人。",
                ),
                storyId: submittedId,
                skipped: true,
              };
        attempts.push(reviewed);
        if (halted()) return;
        if (
          reviewed.status === "confirmed" &&
          !disabled.includes("story.change") &&
          (await ownedStory(state.client, submittedId).catch(() => undefined))
            ?.status === "active"
        )
          changeSampleId = submittedId;
      }
      if (reopenAvailable)
        await probeStoryLifecycle(
          state,
          "story.reopen",
          peer.storyId,
          state.created.get(peer.storyId) ?? peerDraft,
          reference,
          disabled,
          attempts,
        );
      if (halted()) return;
    }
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

  const selectedTask = unavailable("task.create.subtask")
    ? "task.create"
    : "task.create.subtask";
  await probeExecution(
    state,
    selectedTask,
    execution,
    storyId,
    draft,
    disabled,
    attempts,
    cli.assignee,
  );
  if (halted()) return;
  const taskSample = attempts.find(
    ({ capability }) => capability === selectedTask,
  );
  const taskId =
    taskSample?.status === "confirmed"
      ? taskSample.taskId
      : selectedTask === "task.create.subtask" &&
          taskSample?.skipped &&
          taskSample.status === "not_executed" &&
          taskSample.route === undefined
        ? attempts.find(
            ({ capability, status }) =>
              capability === "task.create" && status === "confirmed",
          )?.taskId
        : undefined;
  if (taskId !== undefined) {
    if (!unavailable("task.edit")) {
      await probeTaskLifecycle(
        state,
        "task.edit",
        taskId,
        draft,
        disabled,
        attempts,
        cli.assignee,
      );
      if (halted()) return;
    }
    if (!unavailable("task.start")) {
      attempts.push(
        await probeManual(
          state,
          "task.start",
          taskId,
          account,
          manual,
          disabled,
        ),
      );
      if (halted()) return;
    }
    for (const action of [
      "task.comment",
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
    for (const action of ["task.recordEffort", "task.finish"] as const) {
      const result = await probeManual(
        state,
        action,
        taskId,
        account,
        manual,
        disabled,
      );
      attempts.push(result);
      if (action === "task.finish" && result.status === "confirmed")
        state.confirmedFinishes.add(taskId);
      if (halted()) return;
    }
    if (!unavailable("task.assign")) {
      if (
        ["wait", "doing", "pause"].includes(
          (await state.session.readTask(taskId)).status,
        )
      )
        await probeTaskLifecycle(
          state,
          "task.assign",
          taskId,
          draft,
          disabled,
          attempts,
          cli.taskAssignee ?? cli.assignee,
        );
      else
        attempts.push({
          ...notExecuted("task.assign", "没有可改派的未完成测试任务。"),
          taskId,
          skipped: true,
        });
      if (halted()) return;
    }
  }
  if (!unavailable("story.change")) {
    const changeDraft =
      changeSampleId === undefined
        ? undefined
        : state.created.get(changeSampleId);
    if (changeDraft && changeSampleId !== undefined) {
      await probeStoryLifecycle(
        state,
        "story.change",
        changeSampleId,
        changeDraft,
        reference,
        disabled,
        attempts,
        cli.assignee,
      );
    } else if (
      !state.canValidateCompletion ||
      disabled.includes("story.close.done")
    ) {
      await probeStoryLifecycle(
        state,
        "story.change",
        storyId,
        draft,
        reference,
        disabled,
        attempts,
        cli.assignee,
      );
    } else {
      attempts.push({
        ...notExecuted(
          "story.change",
          "主需求用于正常完成；本轮缺少已通过审核的独立变更样本。",
        ),
        skipped: true,
      });
    }
  }
  if (!attempts.some(({ capability }) => capability === "story.review"))
    attempts.push({
      ...notExecuted(
        "story.review",
        "正式变更候选只保存待提交。本轮缺少原生送审回读和本人待审证据。",
      ),
      storyId,
      skipped: true,
    });
  if (!halted() && !unavailable("story.close.done")) {
    if (cli.completeValidation)
      await probeCompletionStages(
        state,
        storyId,
        draft,
        disabled,
        attempts,
        manual,
      );
    if (!halted()) attempts.push(await probeDoneClosure(state, storyId));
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
  if (
    cli.action === "write" &&
    cli.taskAssignee !== undefined &&
    (!issue12 || cli.assignee !== undefined || !cli.taskAssignee.trim())
  )
    return emptyReport(
      "--task-assignee 仅用于 Issue #12 专项，须指定任务接收账号并与 --assignee 分开使用。",
      true,
    );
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
        (cli.completeValidation === true && cli.manualFacts !== true) ||
        (cli.manualFacts === true && manual === undefined && !dryRun)
      : (cli.all === true
          ? cli.capability !== undefined
          : capability === undefined) ||
        cli.requirement !== undefined ||
        cli.completeValidation === true ||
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
    const confirmedFinishes = new Set<number>();
    const testLead =
      config.modules[`${PROBE_PRODUCT_ID}:${ISSUE_12_PROBE_SCOPE.module}`]
        ?.testLead ??
      config.moduleDefaults[PROBE_PRODUCT_ID]?.testLead ??
      config.teams.qa?.lead;
    const canValidateCompletion =
      issue12 && cli.completeValidation === true && testLead === account;
    const approvalByPhase = new Map<ProbeCompletionPhase, string>();
    const completion = {
      client,
      operator: account,
      testLead,
      clock,
      timezone: config.timezone,
      confirmedFinishes,
      approvalByPhase,
    };
    const session: Session = await createProbeWriteSession(client, {
      account,
      password,
      clock,
      timeoutMs: config.zentao.timeoutMs,
      capture: out !== undefined && !dryRun,
      cleanupOnly: cleanupId !== undefined,
      issue12,
      allowIssue12Requirement: issue12 && cli.requirement !== undefined,
      issue12Reviewer:
        issue12 && cli.action === "write" ? cli.assignee : undefined,
      confirmManual: manualInput && ((preview) => manualInput.confirm(preview)),
      canCreateCompletionStage: canValidateCompletion
        ? (phase, story) =>
            maintainsProbeStory(story, account) &&
            approvalByPhase.get(phase) === completionSubject(story)
        : undefined,
      isStoryDoneEligible: issue12
        ? async (story) => {
            const proof = await readDoneClosureEvidence(
              { ...completion, session },
              story,
            );
            if (!ledger || "reason" in proof) return false;
            await ledger.append({
              event: "story-close-done-before",
              storyId: story.id,
              status: story.status,
              stages: completionStages.map(({ id }) => id),
              leafTasks: proof.leafTasks,
            });
            return true;
          }
        : undefined,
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
      await session.readStoryRelationSet(fixed.requirement, "requirement");
    if (dryRun && homeDir && version) {
      const scopeReason = await session.checkCompletionScope().then(
        () => undefined,
        (cause: unknown) => {
          const failure = probePreflightFailure(cause);
          return failure.skipped
            ? failure.reason
            : "缺少可核对的任务上级或完整统计写入范围。";
        },
      );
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
          plannedAtMost: {
            stories: disabled.includes("story.create.design")
              ? 1
              : cli.manualFacts === true &&
                  !disabled.includes("story.submitReview") &&
                  !disabled.includes("story.reopen")
                ? 3
                : 2,
            tasks: scopeReason
              ? 1
              : (disabled.includes("task.create.subtask") ? 1 : 2) +
                (canValidateCompletion ? 2 : 0),
          },
          requirementId:
            cli.requirement === undefined ? undefined : fixed.requirement,
          manualFacts: cli.manualFacts === true,
          completionValidation: cli.completeValidation
            ? { enabledForAccount: canValidateCompletion, scopeReason }
            : undefined,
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
    }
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
      confirmedFinishes,
      holdStoryCleanup: new Map(),
      operator: account,
      testLead,
      clock,
      canValidateCompletion,
      approvalByPhase,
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
