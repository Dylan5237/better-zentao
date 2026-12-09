import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadNotificationDirectory } from "../../src/services/background-notifications.ts";
import type { ZentaoReadClient } from "../../src/api/client.ts";
import type { WecomApplicationWithVisibility } from "../../src/api/wecom-application.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { departmentNodeDto, userDto } from "../../src/core/dto/org.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import { createNotificationHub } from "../../src/services/notification-hub.ts";
import {
  buildTaskDeadlineChangedMessage,
  createTaskDeadlineAdjustService,
} from "../../src/services/task-deadline-adjust.ts";
import { scanTaskInventory } from "../../src/services/task-deadline-notify.ts";
import { createTargetWriteCoordinator } from "../../src/services/write-coordinator.ts";
import {
  activeNotification,
  changeRequest,
  deadlineAction,
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

it("WP-M1-A baselines complete inventory silently and routes every later native edit", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31)!;
  const round = async () =>
    fx.service.discoverNativeDeadlineChanges([
      { scope: fx.scope, inventory: await scanTaskInventory(fx.scope) },
    ]);
  task.actions.push(deadlineAction(10, "", task.deadline, "pm"));
  await round();
  expect(fx.send).not.toHaveBeenCalled();
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 10),
  ).toBeUndefined();
  task.actions.unshift(
    deadlineAction(13, task.deadline, "", "pm"),
    deadlineAction(12, "2026-12-04", task.deadline, "pm", "   "),
    deadlineAction(11, task.deadline, "2026-12-04", "pm", "周小雪 周三复查"),
  );
  task.deadline = "";
  await round();
  await round();
  expect(fx.send).toHaveBeenCalledTimes(3);
  for (const id of [11, 12, 13])
    expect(
      fx.hub.findDeadlineChangeByZentaoAction("instanceA", id),
    ).toMatchObject({
      source: "zentao_native",
      operatorAccount: "pm",
      actionLinkState: "linked",
      writeState: "confirmed",
      notifyState: "accepted",
    });
  expect(fx.hub.findDeadlineChangeByZentaoAction("instanceA", 12)?.reason).toBe(
    "未填写（禅道原生修改）",
  );
  expect(fx.hub.findDeadlineChangeByZentaoAction("instanceA", 11)?.reason).toBe(
    "详情请在禅道查看",
  );
  expect(JSON.stringify(fx.send.mock.calls)).not.toContain("周小雪 周三复查");
  using db = new DatabaseSync(join(fx.dataDir, "notifications.db"), {
    readOnly: true,
  });
  const outbox = db
    .prepare(
      "SELECT payload_json FROM notification_outbox WHERE event_version = ?",
    )
    .get("zentao-action:instanceA:11");
  expect(outbox?.payload_json).toEqual(
    expect.stringContaining("详情请在禅道查看"),
  );
  expect(outbox?.payload_json).not.toContain("周小雪 周三复查");
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 13)?.newDeadline,
  ).toBe("");
});

it("removes legacy native free text from rows and archived outbox payloads during migration", async () => {
  const fx = fixture();
  await fx.nativeRound();
  const task = fx.tasks.get(31)!;
  task.actions.push(deadlineAction(701, "", task.deadline));
  await fx.nativeRound();
  using db = new DatabaseSync(join(fx.dataDir, "notifications.db"));
  const legacyText = "周小雪 周三复查";
  const requestId = "zentao-action:instanceA:701";
  db.prepare(
    "UPDATE task_deadline_changes SET reason = ? WHERE request_id = ?",
  ).run(legacyText, requestId);
  db.prepare(
    "UPDATE notification_outbox SET payload_json = json_set(payload_json, '$.message.content', ?) WHERE event_version = ?",
  ).run(legacyText, requestId);
  const migrated = openNotificationStore({
    dataDir: fx.dataDir,
    clock: () => taskNow,
  });
  try {
    expect(migrated.findDeadlineChangeByRequestId(requestId)?.reason).toBe(
      "详情请在禅道查看",
    );
    expect(
      db
        .prepare(
          "SELECT payload_json FROM notification_outbox WHERE event_version = ?",
        )
        .get(requestId)?.payload_json,
    ).not.toContain(legacyText);
  } finally {
    migrated.close();
  }
});

let resources: DisposableStack;
const emptyManagerDirectory = async () => ({
  directory: new Map(),
  departments: [],
  departmentDirectoryComplete: true,
  validDepartments: new Set<number>(),
});

beforeEach(() => {
  resources = new DisposableStack();
});
afterEach(() => {
  try {
    resources.dispose();
  } finally {
    vi.unstubAllGlobals();
  }
});

function fixture(
  overrides: Partial<
    Parameters<typeof createTaskDeadlineAdjustService>[0]
  > = {},
  clock: () => number = () => taskNow,
) {
  const fake = fakeDeadlineApi();
  vi.stubGlobal("fetch", fake.handler);
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-adjust-"));
  resources.defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const identities = createWecomIdentityResolver([
    ...(activeNotification.identities ?? []),
    {
      instanceId: "instanceA",
      zentaoAccount: "bob",
      wecomUserId: "wx-bob",
      status: "approved",
    },
  ]);
  const send = vi.fn<WecomApplicationWithVisibility["send"]>(async () => ({
    status: "accepted",
    retryable: false,
  }));
  const checkRecipientVisible = vi.fn<
    WecomApplicationWithVisibility["checkRecipientVisible"]
  >(async () => ({ visible: true }));
  const hub = createNotificationHub({
    dataDir,
    clock,
    identityResolver: identities,
    channel: { send },
    logSink: () => {},
  });
  resources.defer(() => hub.close());
  const invalidate = vi.fn();
  const scope = {
    client: fake.client(),
    clock,
    team: fake.team,
    instanceId: "instanceA",
    instanceHash: "offline",
    account: "alice",
    timezone: "Asia/Shanghai",
    isAuthorized: () => true,
    invalidate,
  };
  const cancelObsolete = vi.fn();
  const service = createTaskDeadlineAdjustService({
    hub,
    identities,
    mode: "send",
    channel: { checkRecipientVisible },
    coordinator: createTargetWriteCoordinator(),
    cancelObsolete,
    loadManagerDirectory: emptyManagerDirectory,
    capabilityGuard: () => {},
    adminAccounts: ["admin"],
    managerScopes: [
      {
        id: "scope",
        instanceId: "instanceA",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "employees", accounts: ["alice"] },
      },
    ],
    authorizedManagers: [
      { instanceId: "instanceA", managerAccount: "manager", products: [29] },
    ],
    ...overrides,
  });
  return {
    ...fake,
    dataDir,
    service,
    hub,
    scope,
    send,
    checkRecipientVisible,
    cancelObsolete,
    invalidate,
    createService: (
      mode: "dry-run" | "send",
      overrides: Partial<
        Parameters<typeof createTaskDeadlineAdjustService>[0]
      > = {},
    ) =>
      createTaskDeadlineAdjustService({
        hub,
        identities,
        mode,
        channel: { checkRecipientVisible },
        coordinator: createTargetWriteCoordinator(),
        cancelObsolete,
        loadManagerDirectory: emptyManagerDirectory,
        adminAccounts: ["admin"],
        managerScopes: [
          {
            id: "scope",
            instanceId: "instanceA",
            managerAccount: "manager",
            enabled: true,
            scope: { type: "employees", accounts: ["alice"] },
          },
        ],
        authorizedManagers: [
          {
            instanceId: "instanceA",
            managerAccount: "manager",
            products: [29],
          },
        ],
        ...overrides,
      }),
    async nativeRound(
      options: Partial<
        typeof scope & {
          includeParentTasks: boolean;
          isParentTasksEnabled: () => boolean;
          includesProduct: (id: number | null | undefined) => boolean;
        }
      > = {},
    ) {
      const current = { ...scope, ...options };
      const inventory = await scanTaskInventory(current);
      await service.discoverNativeDeadlineChanges([
        { scope: current, inventory },
      ]);
      return inventory;
    },
  };
}

it("WP-M1-FIX advances only the tasks fully processed during a partial scan", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31)!;
  fx.tasks.set(33, { ...task, id: 33, actions: [] });
  const delayed = fx.tasks.get(33)!;
  const key = "native-deadline-actions:instanceA:send";
  const snapshot = z.object({
    establishedAt: z.number(),
    version: z.literal(2),
    taskWatermarks: z.record(z.string(), z.number()),
  });
  const blocked = "/api.php/v1/tasks/33";
  fx.fall.set(blocked, 403);
  task.actions.push(deadlineAction(20, "", task.deadline, "pm"));
  await fx.nativeRound();
  expect(fx.hub.getBaseline(key, snapshot)).toBeUndefined();
  fx.fall.delete(blocked);
  await fx.nativeRound();
  expect(fx.hub.getBaseline(key, snapshot)).toEqual({
    establishedAt: taskNow,
    version: 2,
    taskWatermarks: { "31": 20, "32": 0, "33": 0 },
  });
  fx.fall.set(blocked, 403);
  delayed.actions.push(deadlineAction(21, "", delayed.deadline, "pm"));
  task.actions.push(
    deadlineAction(22, "2026-12-01", task.deadline, "pm", "电话 13800000000"),
  );
  const result = await fx.nativeRound();
  expect(result.completeness).toBe("partial");
  expect(fx.hub.getBaseline(key, snapshot)?.taskWatermarks).toEqual({
    "31": 22,
    "32": 0,
    "33": 0,
  });
  expect(fx.hub.findDeadlineChangeByZentaoAction("instanceA", 22)?.reason).toBe(
    "详情请在禅道查看",
  );
  expect(fx.send).toHaveBeenCalledTimes(1);
  fx.fall.delete(blocked);
  await fx.nativeRound();
  expect(fx.hub.getBaseline(key, snapshot)?.taskWatermarks).toEqual({
    "31": 22,
    "32": 0,
    "33": 21,
  });
  expect(fx.send).toHaveBeenCalledTimes(2);
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 21)?.notifyState,
  ).toBe("accepted");
});

it("R4-P1-1 reports missing action views and preserves the legacy floor until recovery", async () => {
  const fx = fixture();
  const inventory = await scanTaskInventory(fx.scope);
  const task = inventory.tasks.find(({ id }) => id === 31)!;
  const key = "native-deadline-actions:instanceA:send";
  const snapshot = z.object({
    version: z.literal(2),
    taskWatermarks: z.record(z.string(), z.number()),
    legacyFloorActionId: z.number().optional(),
  });
  const round = (tasks: typeof inventory.tasks) =>
    fx.service.discoverNativeDeadlineChanges([
      { scope: fx.scope, inventory: { ...inventory, tasks } },
    ]);
  fx.hub.saveBaseline(key, { establishedAt: taskNow, baselineActionId: 12 });
  await expect(
    round([{ ...task, actionsPresent: false, actions: [] }]),
  ).resolves.toContainEqual(
    expect.objectContaining({
      source: "任务 #31",
      reasonCode: "schema_mismatch",
    }),
  );
  expect(fx.hub.getBaseline(key, snapshot)).toEqual({
    version: 2,
    taskWatermarks: {},
    legacyFloorActionId: 12,
  });
  fx.tasks
    .get(31)!
    .actions.push(deadlineAction(20, "", task.deadline ?? "", "pm"));
  const recovered = await scanTaskInventory(fx.scope);
  await expect(round(recovered.tasks)).resolves.toEqual([]);
  expect(fx.hub.getBaseline(key, snapshot)?.taskWatermarks["31"]).toBe(20);
  expect(
    fx.hub.getBaseline(key, snapshot)?.legacyFloorActionId,
  ).toBeUndefined();
  expect(fx.send).not.toHaveBeenCalled();

  fx.hub.saveBaseline(key, { establishedAt: taskNow, baselineActionId: 12 });
  await expect(round([])).resolves.toEqual([]);
  expect(fx.hub.getBaseline(key, snapshot)).toEqual({
    version: 2,
    taskWatermarks: {},
  });
});

it("dry-run actions do not consume real delivery or remediation identities", async () => {
  const fx = fixture();
  const dry = fx.createService("dry-run");
  const round = async () =>
    dry.discoverNativeDeadlineChanges([
      { scope: fx.scope, inventory: await scanTaskInventory(fx.scope) },
    ]);
  await fx.nativeRound();
  await round();
  const first = fx.tasks.get(31)!;
  const second = fx.tasks.get(32)!;
  second.product = 29;
  second.assignedTo = "bob";
  first.actions.push(deadlineAction(301, "", first.deadline));
  second.actions.push(deadlineAction(302, "", second.deadline, "bob"));
  await round();
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 301, "dry-run"),
  ).toMatchObject({ notifyState: "simulated" });
  expect(
    fx.hub.listDeadlineChangeNotifications(
      "zentao-action:dry-run:instanceA:302",
    ),
  ).toMatchObject([{ state: "unrouted" }]);
  await expect(
    fx.service.remediateDeadlineChangeNotifications(
      { ...fx.scope, account: "admin" },
      "zentao-action:dry-run:instanceA:302",
    ),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  second.assignedTo = "alice";
  await fx.nativeRound();
  expect(fx.send).toHaveBeenCalledTimes(2);
});

it.each(["simulated", "outbox-only"] as const)(
  "migrates legacy dry-run history and releases formal delivery identity (%s)",
  async (evidence) => {
    const fx = fixture();
    await fx.nativeRound();
    const dry = fx.createService("dry-run");
    const round = async () =>
      dry.discoverNativeDeadlineChanges([
        { scope: fx.scope, inventory: await scanTaskInventory(fx.scope) },
      ]);
    await round();
    const task = fx.tasks.get(31)!;
    task.actions.push(deadlineAction(301, "", task.deadline));
    await round();
    const oldId = "zentao-action:instanceA:301";
    const dryId = "zentao-action:dry-run:instanceA:301";
    using db = new DatabaseSync(join(fx.dataDir, "notifications.db"));
    db.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON");
    db.prepare(
      "UPDATE task_deadline_changes SET delivery_mode = 'send', request_id = ?, notify_state = ? WHERE request_id = ?",
    ).run(oldId, evidence === "simulated" ? "simulated" : "skipped", dryId);
    db.prepare(
      "UPDATE task_deadline_change_scopes SET request_id = ? WHERE request_id = ?",
    ).run(oldId, dryId);
    db.prepare(
      "UPDATE task_deadline_change_notifications SET request_id = ?, state = 'skipped' WHERE request_id = ?",
    ).run(oldId, dryId);
    db.prepare(
      "UPDATE notification_outbox SET event_version = ? WHERE event_version = ?",
    ).run(oldId, dryId);
    db.exec("PRAGMA user_version = 0");
    db.exec("COMMIT");
    const reopened = openNotificationStore({
      dataDir: fx.dataDir,
      clock: () => taskNow,
    });
    resources.defer(() => reopened.close());
    expect(reopened.findDeadlineChangeByRequestId(oldId)).toBeUndefined();
    expect(reopened.findDeadlineChangeByRequestId(dryId)?.deliveryMode).toBe(
      "dry-run",
    );
    expect(
      db.prepare("SELECT request_id FROM task_deadline_change_scopes").get()
        ?.request_id,
    ).toBe(dryId);
    expect(reopened.listDeadlineChangeNotifications(dryId)).toHaveLength(1);
    expect(
      db.prepare("SELECT event_version FROM notification_outbox").get()
        ?.event_version,
    ).toBe(dryId);
    await fx.nativeRound();
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.hub.findDeadlineChangeByRequestId(oldId)?.notifyState).toBe(
      "accepted",
    );
  },
);

it("requires review for a legacy unrouted native record alongside a dry-run baseline", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31)!;
  const requestId = "zentao-action:instanceA:301";
  const record = {
    requestId,
    instanceId: "instanceA",
    taskId: 31,
    operatorAccount: "alice",
    managerAccount: "__unrouted__",
    oldDeadline: "",
    newDeadline: task.deadline,
    reason: "未记录原因",
    changedAt: taskNow,
    source: "zentao_native",
    zentaoActionId: 301,
    writeState: "confirmed",
    actionLinkState: "linked",
    notifyState: "skipped",
  } as const;
  fx.hub.recordDeadlineChange(record);
  fx.hub.saveDeadlineChangeNotification({
    requestId,
    instanceId: "instanceA",
    taskId: 31,
    recipientKey: "__unrouted__",
    managerAccount: null,
    matchedRuleIds: [],
    state: "unrouted",
  });
  fx.hub.saveBaseline("native-deadline-actions:instanceA:dry-run", {
    establishedAt: taskNow,
    baselineActionId: 300,
  });
  using db = new DatabaseSync(join(fx.dataDir, "notifications.db"));
  db.exec("PRAGMA user_version = 0");
  const reopened = openNotificationStore({
    dataDir: fx.dataDir,
    clock: () => taskNow,
  });
  resources.defer(() => reopened.close());
  expect(reopened.findDeadlineChangeByRequestId(requestId)).toMatchObject({
    actionLinkState: "needs_review",
    notifyState: "skipped",
  });
  expect(reopened.listDeadlineChangeNotifications(requestId)).toMatchObject([
    {
      recipientKey: "__review__",
      reasonCode: "legacy_delivery_mode_unverified",
    },
  ]);
});

it("lets administrators link a reviewed native action to a confirmed matching workbench receipt", async () => {
  const fx = fixture();
  const { expectedOldDeadline: old, newDeadline: next } = changeRequest;
  fx.setPut(200, true, false);
  await fx.nativeRound();
  const wb = await fx.service.change(fx.scope, changeRequest);
  const task = fx.tasks.get(31)!;
  task.actions.push(deadlineAction(301, old, next));
  await fx.nativeRound();
  const native = fx.hub.findDeadlineChangeByZentaoAction("instanceA", 301)!;
  expect(native.actionLinkState).toBe("needs_review");
  const input = {
    requestId: native.requestId,
    resolution: "link_workbench" as const,
    workbenchRequestId: wb.requestId,
  };
  await expect(
    fx.service.resolveDeadlineReview(fx.scope, input),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const admin = { ...fx.scope, account: "admin" };
  const dry = fx.createService("dry-run");
  await expect(dry.resolveDeadlineReview(admin, input)).rejects.toMatchObject({
    code: "RULE_VIOLATION",
  });
  await expect(
    dry.resolveDeadlineReview(admin, {
      requestId: native.requestId,
      resolution: "confirm_native",
    }),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  await expect(
    dry.remediateDeadlineChangeNotifications(admin, wb.requestId),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  fx.hub.updateDeadlineChange(wb.requestId, { previousMaxActionId: null });
  await expect(
    fx.service.resolveDeadlineReview(admin, input),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  fx.hub.updateDeadlineChange(wb.requestId, { previousMaxActionId: 0 });
  await expect(
    fx.service.resolveDeadlineReview({ ...fx.scope, account: "admin" }, input),
  ).resolves.toMatchObject({
    requestId: wb.requestId,
    zentaoActionId: 301,
    actionLinkState: "linked",
  });
  expect(fx.hub.findDeadlineChangeByRequestId(native.requestId)).toMatchObject({
    zentaoActionId: null,
    actionLinkState: "unlinked",
  });
  expect(fx.send).toHaveBeenCalledTimes(1);
});

it("does not let a different task's watermark suppress a later-discovered edit", async () => {
  const fx = fixture();
  const first = fx.tasks.get(31)!;
  const second = fx.tasks.get(32)!;
  first.actions.push(deadlineAction(99, "", first.deadline, "pm"));
  await fx.nativeRound();
  second.actions.push(deadlineAction(102, "", second.deadline, "pm"));
  await fx.nativeRound();
  first.actions.push(deadlineAction(101, "2026-12-01", first.deadline, "pm"));
  await fx.nativeRound();
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 101)?.notifyState,
  ).toBe("accepted");
});

it("silently baselines a previously unseen task, then notifies for its new edits", async () => {
  const fx = fixture();
  await fx.nativeRound();
  const original = fx.tasks.get(31)!;
  const task = {
    ...original,
    id: 33,
    actions: [deadlineAction(301, "", original.deadline)],
  };
  fx.tasks.set(33, task);
  await fx.nativeRound();
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 301),
  ).toBeUndefined();
  task.actions.push(deadlineAction(302, "2026-12-01", task.deadline));
  await fx.nativeRound();
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 302)?.notifyState,
  ).toBe("accepted");
});

it("silently baselines the history of an existing parent when the pilot enables parent tasks", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31)!;
  task.isParent = true;
  task.actions.push(deadlineAction(301, "", task.deadline));
  await fx.nativeRound();
  await fx.nativeRound({ includeParentTasks: true });
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 301),
  ).toBeUndefined();
  task.actions.push(deadlineAction(302, "2026-12-02", task.deadline));
  await fx.nativeRound({ includeParentTasks: true });
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 302)?.notifyState,
  ).toBe("accepted");
});

it("uses the legacy floor only for tasks with local evidence of prior coverage", async () => {
  const fx = fixture();
  const key = "native-deadline-actions:instanceA:send";
  fx.hub.saveBaseline(key, {
    establishedAt: taskNow - 10,
    baselineActionId: 100,
  });
  const task = fx.tasks.get(31)!;
  const covered = {
    requestId: "zentao-action:instanceA:99",
    instanceId: "instanceA",
    taskId: 31,
    operatorAccount: "alice",
    managerAccount: "__unrouted__",
    oldDeadline: "",
    newDeadline: task.deadline,
    reason: "未记录原因",
    changedAt: taskNow - 10,
    writeState: "confirmed",
    notifyState: "skipped",
    source: "zentao_native",
    zentaoActionId: 99,
  } as const;
  fx.hub.recordDeadlineChange(covered);
  fx.hub.recordDeadlineChange({
    ...covered,
    requestId: "zentao-action:instanceA:95",
    taskId: 32,
    zentaoActionId: 95,
  });
  fx.tasks.set(33, {
    ...task,
    id: 33,
    actions: [deadlineAction(103, "", task.deadline)],
  });
  task.actions.push(
    deadlineAction(99, "", task.deadline),
    deadlineAction(101, "", task.deadline),
  );
  await fx.nativeRound();
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.hub.getBaseline(key, z.json())).toEqual({
    version: 2,
    establishedAt: taskNow - 10,
    taskWatermarks: { "31": 101, "32": 100, "33": 103 },
  });
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 103),
  ).toBeUndefined();
  fx.tasks.set(34, {
    ...task,
    id: 34,
    actions: [deadlineAction(104, "", task.deadline)],
  });
  const coveredWithDelayedHistory = fx.tasks.get(32)!;
  coveredWithDelayedHistory.actions.push(
    deadlineAction(98, "", coveredWithDelayedHistory.deadline),
  );
  await fx.nativeRound();
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 98),
  ).toBeUndefined();
});

it("silently baselines an expanded task whose only receipt is a failed workbench write", async () => {
  const fx = fixture();
  const key = "native-deadline-actions:instanceA:send";
  fx.hub.saveBaseline(key, {
    establishedAt: taskNow - 10,
    baselineActionId: 100,
  });
  const task = fx.tasks.get(31)!;
  task.actions.push(deadlineAction(103, "", task.deadline));
  fx.hub.recordDeadlineChange({
    instanceId: "instanceA",
    requestId: "failed-workbench",
    taskId: task.id,
    operatorAccount: "alice",
    managerAccount: "__unrouted__",
    oldDeadline: "",
    newDeadline: task.deadline,
    reason: "离线改期",
    changedAt: taskNow,
    writeState: "failed",
    notifyState: "skipped",
  });

  await fx.nativeRound();

  expect(fx.hub.getBaseline(key, z.json())).toMatchObject({
    version: 2,
    taskWatermarks: { "31": 103 },
  });
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 103),
  ).toBeUndefined();
  expect(fx.send).not.toHaveBeenCalled();
});

it("does not claim old action evidence when the PUT preflight omits actions", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31)!;
  const { expectedOldDeadline: old, newDeadline: next } = changeRequest;
  task.actions.push(deadlineAction(101, old, next));
  let showActions = false;
  const handle = fx.handler.getMockImplementation()!;
  fx.handler.mockImplementation(async (url, init) => {
    const response = await handle(url, init);
    if (
      !showActions &&
      new URL(String(url)).pathname === "/api.php/v1/tasks/31" &&
      init?.method !== "PUT"
    )
      return Response.json({ ...task, actions: undefined });
    return response;
  });
  fx.setPut(503, false);
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "unknown",
    previousMaxActionId: null,
  });
  task.deadline = next;
  task.actions.push(deadlineAction(102, old, next, "other"));
  showActions = true;
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "unknown",
    actionLinkState: "needs_review",
    previousMaxActionId: null,
    zentaoActionId: null,
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.comments).toHaveLength(0);
  expect(fx.send).not.toHaveBeenCalled();
});

it.each([
  "replay",
  "scheduled scan",
  "scheduled scan with uncertain comment",
] as const)(
  "finishes a committed action claim after a restart via %s only once",
  async (entry) => {
    const fx = fixture();
    const { expectedOldDeadline: old, newDeadline: next } = changeRequest;
    await fx.nativeRound();
    fx.setPut(503, true, false);
    await expect(
      fx.service.change(fx.scope, changeRequest),
    ).resolves.toMatchObject({
      writeState: "unknown",
      previousMaxActionId: 0,
    });
    fx.tasks.get(31)!.actions.push(deadlineAction(501, old, next));
    await fx.nativeRound();
    const native = fx.hub.findDeadlineChangeByZentaoAction("instanceA", 501)!;
    expect(native.actionLinkState).toBe("needs_review");

    // Only the SQLite transaction runs before the process is interrupted.
    const db = new DatabaseSync(join(fx.dataDir, "notifications.db"));
    try {
      db.prepare(
        "DELETE FROM task_deadline_change_scopes WHERE request_id = ?",
      ).run(changeRequest.requestId);
    } finally {
      db.close();
    }
    fx.hub.claimNativeReviewActionForWorkbench(
      changeRequest.requestId,
      native.requestId,
      501,
      fx.tasks.get(31)!,
    );
    const commentInterrupted =
      entry === "scheduled scan with uncertain comment";
    if (commentInterrupted)
      expect(fx.hub.claimDeadlineComment(changeRequest.requestId)).toBe(true);
    const reopened = openNotificationStore({
      dataDir: fx.dataDir,
      clock: () => taskNow,
    });
    try {
      expect(
        reopened.findDeadlineChangeByRequestId(changeRequest.requestId),
      ).toMatchObject({
        writeState: "confirmed",
        actionLinkState: "linked",
        notifyState: "pending",
        commentState: commentInterrupted ? "unknown" : "skipped",
      });
      expect(
        reopened
          .listDeadlineChangeProducts([changeRequest.requestId])
          .get(changeRequest.requestId),
      ).toBe(29);
      expect(
        reopened.listDeadlineChangeNotifications(changeRequest.requestId),
      ).toMatchObject([
        {
          recipientKey: "__unrouted__",
          state: "unrouted",
          reasonCode: "routing_unfinished",
        },
      ]);
      expect(
        reopened.findDeadlineChangeByRequestId(native.requestId),
      ).toMatchObject({
        actionLinkState: "unlinked",
        notifyState: "cancelled",
      });
    } finally {
      reopened.close();
    }
    const restarted = fx.createService("send");
    for (let i = 0; i < 2; i++) {
      if (entry === "replay") {
        await restarted.change(fx.scope, changeRequest);
      } else {
        const inventory = await scanTaskInventory(fx.scope);
        await restarted.discoverNativeDeadlineChanges(
          [{ scope: fx.scope, inventory }],
          [fx.scope],
        );
      }
    }
    expect(
      fx.hub.findDeadlineChangeByRequestId(changeRequest.requestId),
    ).toMatchObject({
      notifyState: "accepted",
      commentState: commentInterrupted ? "unknown" : "confirmed",
    });
    expect(
      fx.hub.listDeadlineChangeNotifications(changeRequest.requestId),
    ).toMatchObject([{ recipientKey: "manager", state: "accepted" }]);
    expect(fx.cancelObsolete).toHaveBeenCalledExactlyOnceWith(
      "instanceA",
      31,
      old,
    );
    expect(fx.puts).toHaveLength(1);
    expect(fx.comments).toHaveLength(commentInterrupted ? 0 : 1);
    expect(fx.send).toHaveBeenCalledTimes(1);
  },
);

function recordInput(
  row: NonNullable<
    ReturnType<
      ReturnType<typeof fixture>["hub"]["findDeadlineChangeByRequestId"]
    >
  >,
) {
  const {
    id: _id,
    updatedAt: _updatedAt,
    commentReasonCode: _commentReasonCode,
    ...input
  } = row;
  return input;
}

it.each([false, true])(
  "R4-P1-2 restores a skipped comment after background routing (superseded: %s)",
  async (superseded) => {
    const fx = fixture();
    fx.failReadback(500);
    await fx.service.change(fx.scope, changeRequest);
    fx.failReadback(0);
    fx.fall.delete("/api.php/v1/tasks/31");
    const row = fx.hub.findDeadlineChangeByRequestId(changeRequest.requestId)!;
    const inventory = await scanTaskInventory(fx.scope);
    const background = { ...fx.scope, backgroundRead: true as const };
    const round = (
      scopes: Parameters<typeof fx.service.discoverNativeDeadlineChanges>[1],
    ) =>
      fx.service.discoverNativeDeadlineChanges(
        [{ scope: background, inventory }],
        scopes,
      );
    fx.hub.updateDeadlineChange(row.requestId, {
      writeState: "confirmed",
      notifyState: "pending",
    });
    await round([]);
    expect(fx.hub.findDeadlineChangeByRequestId(row.requestId)).toMatchObject({
      notifyState: "accepted",
      commentState: "skipped",
    });
    if (superseded) {
      fx.hub.recordDeadlineChange({
        ...recordInput(row),
        requestId: "req-r4-newer-adjustment",
        changedAt: row.changedAt + 1,
        writeState: "confirmed",
        notifyState: "accepted",
        commentState: "confirmed",
      });
    }
    await round([
      { ...fx.scope, account: "bob" },
      { ...fx.scope, isAccountAllowed: () => false },
    ]);
    expect(fx.comments).toHaveLength(0);
    expect(
      fx.hub.findDeadlineChangeByRequestId(row.requestId)?.commentState,
    ).toBe("skipped");
    await round([fx.scope]);
    await round([fx.scope]);
    expect(fx.hub.findDeadlineChangeByRequestId(row.requestId)).toMatchObject({
      notifyState: "accepted",
      commentState: superseded ? "failed" : "confirmed",
      commentReasonCode: superseded ? "superseded_deadline_change" : null,
    });
    expect(fx.comments).toHaveLength(superseded ? 0 : 1);
    expect(fx.send).toHaveBeenCalledTimes(1);
  },
);

it.each([false, true])(
  "R4-P1-3 resumes an unknown parent with unfinished routing (superseded: %s)",
  async (superseded) => {
    const fx = fixture();
    fx.failReadback(500);
    await fx.service.change(fx.scope, changeRequest);
    fx.failReadback(0);
    fx.fall.delete("/api.php/v1/tasks/31");
    const row = fx.hub.findDeadlineChangeByRequestId(changeRequest.requestId)!;
    fx.hub.updateDeadlineChange(row.requestId, {
      writeState: "confirmed",
      notifyState: "unknown",
    });
    const base = {
      requestId: row.requestId,
      instanceId: row.instanceId,
      taskId: row.taskId,
    };
    fx.hub.saveDeadlineChangeNotification({
      ...base,
      recipientKey: "__unrouted__",
      managerAccount: null,
      matchedRuleIds: [],
      state: "unrouted",
      reasonCode: "routing_unfinished",
    });
    for (const [recipientKey, state] of [
      ["previously-accepted", "accepted"],
      ["previously-unknown", "unknown"],
      ["bob", "simulated"],
      ["previously-remediated", "remediated"],
    ] as const) {
      fx.hub.saveDeadlineChangeNotification({
        ...base,
        recipientKey,
        managerAccount: recipientKey,
        matchedRuleIds: [],
        state,
      });
    }
    const outbox = openNotificationStore({
      dataDir: fx.dataDir,
      clock: () => taskNow,
    });
    try {
      for (const [account, state] of [
        ["outbox-accepted", "accepted"],
        ["outbox-unknown", "unknown"],
        ["outbox-simulated", "simulated"],
      ] as const) {
        const { row: delivery } = outbox.enqueue({
          dedupeKey: `send:deadline-change:${row.requestId}:${row.taskId}:${account}`,
          instanceId: row.instanceId,
          recipientAccount: account,
          wecomUserId: account,
          scenario: "task_deadline_changed",
          objectType: "task",
          objectId: row.taskId,
          eventVersion: row.requestId,
          maxAttempts: 3,
          nextAttemptAt: taskNow,
          payload: {
            mode: "send",
            quietHoursPolicy: "immediate",
            message: { type: "markdown", content: "Fixture" },
          },
        });
        expect(outbox.claimForDelivery(delivery.id, taskNow).status).toBe(
          "claimed",
        );
        outbox.settleClaim(delivery.id, taskNow, state);
      }
      if (superseded) {
        fx.hub.recordDeadlineChange({
          ...recordInput(row),
          requestId: "req-r4-newer-adjustment",
          changedAt: row.changedAt + 1,
          writeState: "confirmed",
          notifyState: "accepted",
          commentState: "confirmed",
        });
      }
      const accounts = [
        "manager",
        "bob",
        "outbox-accepted",
        "outbox-unknown",
        "outbox-simulated",
      ];
      const routing = fx.createService("send", {
        managerScopes: accounts.map((managerAccount) => ({
          id: managerAccount,
          instanceId: row.instanceId,
          managerAccount,
          enabled: true,
          scope: { type: "employees", accounts: ["alice"] },
        })),
        authorizedManagers: accounts.map((managerAccount) => ({
          instanceId: row.instanceId,
          managerAccount,
          products: [29],
        })),
      });
      const inventory = await scanTaskInventory(fx.scope);
      const round = () =>
        routing.discoverNativeDeadlineChanges([
          { scope: { ...fx.scope, backgroundRead: true }, inventory },
        ]);
      await round();
      await round();
      const notices = fx.hub.listDeadlineChangeNotifications(row.requestId);
      const expected = [
        ["bob", "simulated"],
        ["previously-accepted", "accepted"],
        ["previously-unknown", "unknown"],
        ["previously-remediated", "remediated"],
      ];
      if (!superseded)
        expected.push(
          ["manager", "accepted"],
          ["outbox-accepted", "accepted"],
          ["outbox-unknown", "unknown"],
          ["outbox-simulated", "simulated"],
        );
      expect(
        notices.map(({ recipientKey, state }) => [recipientKey, state]).sort(),
      ).toEqual(expected.sort());
      expect(fx.send).toHaveBeenCalledTimes(superseded ? 0 : 1);
      expect(fx.comments).toHaveLength(0);
    } finally {
      outbox.close();
    }
  },
);

it("requires action proof when an unknown PUT already reads back the target deadline", async () => {
  const fx = fixture();
  fx.setPut(503, true, false);
  const task = fx.tasks.get(31)!;
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "unknown",
  });
  task.actions.push(
    deadlineAction(
      501,
      changeRequest.expectedOldDeadline,
      task.deadline,
      "other",
    ),
  );
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "unknown",
    actionLinkState: "needs_review",
  });
  expect(fx.comments).toHaveLength(0);
  expect(fx.send).not.toHaveBeenCalled();
});

it.each([false, true])(
  "claims an action from the native review only without competitors (%s)",
  async (competing) => {
    const fx = fixture();
    await fx.nativeRound();
    fx.setPut(200, true, false);
    fx.failReadback(500);
    await expect(
      fx.service.change(fx.scope, changeRequest),
    ).resolves.toMatchObject({
      writeState: "unknown",
    });
    fx.fall.clear();
    const task = fx.tasks.get(31)!;
    task.actions.push(
      deadlineAction(501, changeRequest.expectedOldDeadline, task.deadline),
    );
    await fx.nativeRound();
    const native = fx.hub.findDeadlineChangeByZentaoAction("instanceA", 501)!;
    expect(native.actionLinkState).toBe("needs_review");
    if (competing) {
      const receipt = fx.hub.findDeadlineChangeByRequestId(
        changeRequest.requestId,
      )!;
      const {
        instanceId,
        taskId,
        operatorAccount,
        managerAccount,
        oldDeadline,
        newDeadline,
        reason,
        changedAt,
      } = receipt;
      fx.hub.recordDeadlineChange({
        instanceId,
        taskId,
        operatorAccount,
        managerAccount,
        oldDeadline,
        newDeadline,
        reason,
        changedAt,
        requestId: "competing-request",
        writeState: "unknown",
        notifyState: "skipped",
      });
    }
    await expect(
      fx.service.change(fx.scope, changeRequest),
    ).resolves.toMatchObject(
      competing
        ? { writeState: "unknown", actionLinkState: "needs_review" }
        : {
            writeState: "confirmed",
            actionLinkState: "linked",
            zentaoActionId: 501,
          },
    );
    expect(fx.comments).toHaveLength(competing ? 0 : 1);
    expect(fx.send).toHaveBeenCalledTimes(competing ? 0 : 1);
    if (!competing) {
      expect(
        fx.hub.findDeadlineChangeByRequestId(native.requestId),
      ).toMatchObject({
        zentaoActionId: null,
        actionLinkState: "unlinked",
        notifyState: "cancelled",
      });
      expect(
        fx.hub.listDeadlineChangeNotifications(native.requestId),
      ).toMatchObject([
        {
          recipientKey: "__review__",
          state: "cancelled",
          reasonCode: "linked_to_workbench",
        },
      ]);
    }
  },
);

it("recovers interrupted writes as unknown and never assumes a missing pre-write watermark", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31)!;
  task.deadline = changeRequest.newDeadline;
  task.actions.push(
    deadlineAction(501, changeRequest.expectedOldDeadline, task.deadline),
  );
  fx.hub.recordDeadlineChange({
    requestId: changeRequest.requestId,
    instanceId: "instanceA",
    taskId: 31,
    operatorAccount: "alice",
    managerAccount: "__unrouted__",
    oldDeadline: changeRequest.expectedOldDeadline,
    newDeadline: task.deadline,
    reason: changeRequest.reason,
    changedAt: taskNow,
    writeState: "pending",
    notifyState: "pending",
  });
  const reopened = openNotificationStore({
    dataDir: fx.dataDir,
    clock: () => taskNow,
  });
  try {
    expect(
      reopened.findDeadlineChangeByRequestId(changeRequest.requestId)
        ?.writeState,
    ).toBe("unknown");
  } finally {
    reopened.close();
  }
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "unknown",
    actionLinkState: "needs_review",
  });
  expect(fx.comments).toHaveLength(0);
  expect(fx.send).not.toHaveBeenCalled();
});

it.each(["directory_error", "department_changed"] as const)(
  "rechecks department routing from the latest directory before dispatch (%s)",
  async (failure) => {
    const fx = fixture({
      departmentForAccount: (_, account) =>
        account === "alice" ? 12 : undefined,
      loadManagerDirectory: loadNotificationDirectory,
      managerScopes: [
        {
          id: "department",
          instanceId: "instanceA",
          managerAccount: "manager",
          enabled: true,
          scope: { type: "team_or_department", deptIds: [12] },
        },
      ],
    });
    let dept = 12;
    let unavailable = false;
    let userReads = 0;
    let departmentReads = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/api.php/v2/users") {
        userReads++;
        return Response.json({
          users: [
            {
              id: 1,
              account: "alice",
              realname: "Alice",
              dept,
              role: null,
              deleted: false,
            },
          ],
          total: 1,
        });
      }
      if (path === "/api.php/v1/departments") {
        departmentReads++;
        if (unavailable) return new Response(null, { status: 500 });
        return Response.json([
          { id: 12, name: "A", parent: 0 },
          { id: 13, name: "B", parent: 0 },
        ]);
      }
      return fx.handler(url, init);
    });
    const scope = { ...fx.scope, client: fx.client() };
    const firstDirectory = await loadNotificationDirectory(scope);
    expect(firstDirectory.departmentDirectoryComplete).toBe(true);
    await fx.nativeRound(scope);
    const task = fx.tasks.get(31)!;
    task.actions.push(deadlineAction(501, "", task.deadline));
    fx.checkRecipientVisible.mockImplementationOnce(async () => {
      unavailable = failure === "directory_error";
      dept = 13;
      return { visible: true };
    });
    const round = fx.nativeRound(scope);
    if (failure === "directory_error")
      await expect(round).rejects.toMatchObject({ code: "ZENTAO_UNAVAILABLE" });
    else await round;
    expect(userReads).toBe(2);
    expect(departmentReads).toBeGreaterThanOrEqual(2);
    expect(fx.send).not.toHaveBeenCalled();
    expect(
      fx.hub.listDeadlineChangeNotifications("zentao-action:instanceA:501"),
    ).toMatchObject([
      failure === "directory_error"
        ? { state: "pending", reasonCode: "revalidation_unavailable" }
        : { state: "failed", reasonCode: "manager_or_deadline_changed" },
    ]);
  },
);

it.each(["disabled", "execution-only"] as const)(
  "checks current parent eligibility before sending a native edit (%s)",
  async (scenario) => {
    const fx = fixture();
    const task = fx.tasks.get(31)!;
    let parentEnabled = scenario === "disabled";
    const options = {
      includeParentTasks: parentEnabled,
      isParentTasksEnabled: () => parentEnabled,
    };
    if (parentEnabled) task.isParent = true;
    await fx.nativeRound(options);
    task.actions.push(deadlineAction(401, "", task.deadline));
    fx.checkRecipientVisible.mockImplementationOnce(async () => {
      if (scenario === "disabled") parentEnabled = false;
      else fx.tasks.set(33, { ...task, id: 33, parent: 31, actions: [] });
      return { visible: true };
    });
    await fx.nativeRound(options);
    expect(fx.send).toHaveBeenCalledTimes(0);
    expect(
      fx.hub.listDeadlineChangeNotifications("zentao-action:instanceA:401"),
    ).toMatchObject([{ state: "failed", reasonCode: "parent_task_blocked" }]);
  },
);

it("confirms a reviewed native action independently and records its outcome", async () => {
  const fx = fixture();
  const { expectedOldDeadline: old, newDeadline: next } = changeRequest;
  fx.setPut(503, false);
  await fx.nativeRound();
  await fx.service.change(fx.scope, changeRequest);
  const task = fx.tasks.get(31)!;
  task.actions.push(deadlineAction(401, old, next));
  task.deadline = next;
  await fx.nativeRound();
  const input = {
    requestId: "zentao-action:instanceA:401",
    resolution: "confirm_native" as const,
  };
  const admin = { ...fx.scope, account: "admin" };
  await expect(
    fx.service.resolveDeadlineReview(admin, input),
  ).resolves.toMatchObject({
    source: "zentao_native",
    actionLinkState: "linked",
    notifyState: "accepted",
  });
  await expect(
    fx.service.resolveDeadlineReview(admin, input),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({ writeState: "unknown" });
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.comments).toHaveLength(0);
});

it.each([0, 2])(
  "keeps an unknown receipt unresolved with %i compatible operator actions",
  async (matches) => {
    const fx = fixture();
    const task = fx.tasks.get(31)!;
    fx.setPut(200, true, false);
    fx.failReadback(500);
    await expect(
      fx.service.change(fx.scope, changeRequest),
    ).resolves.toMatchObject({ writeState: "unknown" });
    fx.fall.clear();
    task.actions.push(
      deadlineAction(
        103,
        changeRequest.expectedOldDeadline,
        changeRequest.newDeadline,
        "other",
      ),
    );
    for (let i = 0; i < matches; i++)
      task.actions.push(
        deadlineAction(
          104 + i,
          changeRequest.expectedOldDeadline,
          changeRequest.newDeadline,
        ),
      );
    await expect(
      fx.service.change(fx.scope, changeRequest),
    ).resolves.toMatchObject({
      writeState: "unknown",
      actionLinkState: "needs_review",
    });
    expect(fx.comments).toHaveLength(0);
    expect(fx.send).toHaveBeenCalledTimes(0);
    expect(fx.puts).toHaveLength(1);
  },
);

it.each([
  { matches: 0, unknown: false, state: "needs_review" },
  { matches: 1, unknown: false, state: "linked" },
  { matches: 1, unknown: true, state: "linked" },
  { matches: 2, unknown: false, state: "needs_review" },
] as const)(
  "WP-M1-A links workbench readback only with one exact action ($matches, unknown=$unknown)",
  async ({ matches, unknown, state }) => {
    const fx = fixture();
    const task = fx.tasks.get(31)!;
    const { expectedOldDeadline: old, newDeadline: next } = changeRequest;
    fx.setPut(200, true, false);
    task.actions.push(deadlineAction(100, old, next));
    await fx.nativeRound();
    if (unknown) fx.failReadback(500);
    const handle = fx.handler.getMockImplementation()!;
    fx.handler.mockImplementation(async (url, init) => {
      const response = await handle(url, init);
      if (init?.method === "PUT") {
        task.actions.push(
          deadlineAction(101, next, old),
          deadlineAction(102, old, next, "pm"),
        );
        for (let i = 0; i < matches; i++)
          task.actions.push({
            ...deadlineAction(103 + i, old, next),
            date: "2026-12-03 11:00:00",
          });
      }
      return response;
    });
    let receipt = await fx.service.change(fx.scope, changeRequest);
    if (unknown) {
      expect(receipt).toMatchObject({
        writeState: "unknown",
        previousMaxActionId: 100,
      });
      fx.fall.clear();
      receipt = await fx.service.change(fx.scope, changeRequest);
    }
    expect(receipt).toMatchObject({
      source: "bzt_workbench",
      writeState: "confirmed",
      previousMaxActionId: 100,
      actionLinkState: state,
      zentaoActionId: matches === 1 ? 103 : null,
    });
    await fx.nativeRound();
    expect(fx.puts).toHaveLength(1);
    expect(fx.send).toHaveBeenCalledTimes(3);
    if (matches === 1) {
      expect(
        fx.hub.findDeadlineChangeByZentaoAction("instanceA", 103)?.requestId,
      ).toBe(changeRequest.requestId);
    } else if (matches === 2) {
      const review = fx.service.listDeadlineNotificationsForRemediation({
        ...fx.scope,
        account: "admin",
      });
      expect(review).toEqual(
        expect.arrayContaining(
          [103, 104].map((id) =>
            expect.objectContaining({
              requestId: "zentao-action:instanceA:" + id,
              source: "zentao_native",
              actionLinkState: "needs_review",
              state: "unrouted",
              recipientKey: "__review__",
              reasonCode: "ambiguous_bzt_action_link",
            }),
          ),
        ),
      );
      await expect(
        fx.service.remediateDeadlineChangeNotifications(
          { ...fx.scope, account: "admin" },
          "zentao-action:instanceA:103",
        ),
      ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
    }
  },
);

it("WP-M1-A dry-run baselines separately and simulates native delivery without sending", async () => {
  const fx = fixture({ mode: "dry-run" });
  const task = fx.tasks.get(31)!;
  await fx.nativeRound();
  task.actions.push(deadlineAction(300, "", task.deadline, "pm"));
  await fx.nativeRound();
  expect(
    fx.hub.getBaseline("native-deadline-actions:instanceA:send", z.json()),
  ).toBeUndefined();
  expect(
    fx.hub.getBaseline("native-deadline-actions:instanceA:dry-run", z.json()),
  ).toMatchObject({ taskWatermarks: { "31": 300 } });
  expect(
    fx.hub.findDeadlineChangeByZentaoAction("instanceA", 300, "dry-run")
      ?.notifyState,
  ).toBe("simulated");
  expect(fx.send).not.toHaveBeenCalled();
});

it("WP-M1-A routes multi-member, linear and opted-in parent edits by responsible accounts", async () => {
  const fx = fixture({
    departmentForAccount: (_, account) => (account === "bob" ? 12 : null),
    loadManagerDirectory: async () => ({
      directory: new Map([
        [
          "bob",
          userDto.parse({
            id: 1,
            account: "bob",
            realname: "离线成员",
            dept: 12,
            role: "dev",
            deleted: false,
          }),
        ],
      ]),
      departments: [
        departmentNodeDto.parse({ id: 12, name: "测试部门", parent: null }),
      ],
      departmentDirectoryComplete: true,
      validDepartments: new Set([12]),
    }),
    managerScopes: [
      {
        id: "employee",
        instanceId: "instanceA",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "employees", accounts: ["alice"] },
      },
      {
        id: "department",
        instanceId: "instanceA",
        managerAccount: "bob",
        enabled: true,
        scope: { type: "team_or_department", deptIds: [12] },
      },
    ],
    authorizedManagers: ["manager", "bob"].map((managerAccount) => ({
      instanceId: "instanceA",
      managerAccount,
      products: [29],
    })),
  });
  const task = fx.tasks.get(31)!;
  const team = [
    { account: "alice", status: "doing" },
    { account: "bob", status: "doing" },
  ];
  fx.tasks.set(31, { ...task, mode: "multi", assignedTo: "pm", team });
  fx.tasks.set(33, {
    ...task,
    id: 33,
    mode: "linear",
    assignedTo: "alice",
    team,
    actions: [],
  });
  fx.tasks.set(34, {
    ...task,
    id: 34,
    isParent: true,
    assignedTo: "",
    team,
    actions: [],
  });
  await fx.nativeRound({ includeParentTasks: true });
  for (const id of [31, 33, 34]) {
    const detail = fx.tasks.get(id)!;
    detail.actions.push(deadlineAction(400 + id, "", detail.deadline, "pm"));
  }
  await fx.nativeRound({ includeParentTasks: true });
  const recipients = (taskId: number) =>
    fx.hub
      .listDeadlineChangeNotifications(
        "zentao-action:instanceA:" + (400 + taskId),
      )
      .map(({ managerAccount }) => managerAccount);
  expect(recipients(31)).toEqual(["bob", "manager"]);
  expect(recipients(33)).toEqual(["manager"]);
  expect(recipients(34)).toEqual(["bob", "manager"]);
  expect(fx.send).toHaveBeenCalledTimes(5);
});

it("WP-M1-A verifies a project route using the current execution when task detail omits project", async () => {
  const fx = fixture({
    managerScopes: [
      {
        id: "project",
        instanceId: "instanceA",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "project_or_execution", projectId: 107 },
      },
    ],
  });
  await fx.nativeRound();
  const task = fx.tasks.get(31)!;
  task.actions.push(deadlineAction(500, "", task.deadline, "pm"));
  await fx.nativeRound();
  expect(
    fx.hub.listDeadlineChangeNotifications("zentao-action:instanceA:500"),
  ).toMatchObject([{ state: "accepted", matchedRuleIds: ["project"] }]);
});

it.each(["confirmed", "failed", "unknown"] as const)(
  "TD-03 备注 %s 时独立保留改期与通知回执，重放仅发一次备注",
  async (commentState) => {
    const fx = fixture();
    const comment = vi.fn(async () => {
      if (commentState === "unknown") throw new Error("offline timeout");
      return commentState === "confirmed"
        ? Response.json({ status: "success", data: 901 })
        : Response.json({ status: "fail" }, { status: 403 });
    });
    const original = fx.handler.getMockImplementation();
    if (!original) throw new Error("禅道夹具缺失");
    fx.handler.mockImplementation((url, init) =>
      new URL(String(url)).pathname === "/api.php/v2/action/comment"
        ? comment()
        : original(url, init),
    );
    for (let count = 0; count < 2; count++)
      await expect(
        fx.service.change(fx.scope, changeRequest),
      ).resolves.toMatchObject({
        writeState: "confirmed",
        commentState,
        commentActionId: commentState === "confirmed" ? 901 : null,
        notifyState: "accepted",
      });
    expect(fx.puts).toHaveLength(1);
    expect(comment).toHaveBeenCalledTimes(1);
    expect(fx.send).toHaveBeenCalledTimes(1);
  },
);

it("候选保留本人负责的并行任务与父任务并显示不可编辑原因", async () => {
  const fx = fixture();
  const base = fx.tasks.get(31);
  if (!base) throw new Error("任务夹具缺失");
  fx.tasks.set(34, {
    ...base,
    id: 34,
    mode: "multi",
    assignedTo: "bob",
    team: [{ account: "alice", status: "doing" }],
  });
  fx.tasks.set(35, { ...base, id: 35, isParent: true });
  await expect(fx.service.candidates(fx.scope)).resolves.toMatchObject({
    tasks: expect.arrayContaining([
      expect.objectContaining({
        id: 34,
        blockedReason: "multi_person_blocked",
      }),
      expect.objectContaining({ id: 35, blockedReason: "parent_task_blocked" }),
    ]),
  });
});

it.each([
  { mode: "dry-run" as const, reasonCode: "manager_notify_not_live" },
  { mode: "off" as const, reasonCode: "notification_disabled" },
])("$mode 时独立确认改期并持久化通知缺口", async ({ mode, reasonCode }) => {
  const fx = fixture({ mode });
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "confirmed",
    notifyState: "skipped",
    notifications: [{ state: "skipped", reasonCode }],
  });
  await expect(fx.service.candidates(fx.scope)).resolves.toMatchObject({
    writeAvailable: true,
    recent: [{ writeState: "confirmed", notifyState: "skipped" }],
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.hub.summary().simulated).toBe(0);
  expect(fx.send).not.toHaveBeenCalled();
});

function productDefaults(team: ReturnType<typeof fakeDeadlineApi>["team"]) {
  return teamConfigSchema.parse({
    ...team,
    products: {
      ...team.products,
      "42": { name: "另一个离线产品", state: "runtime" },
    },
    modules: {},
    moduleDefaults: {
      "29": { devLead: "manager" },
      "42": { devLead: "manager" },
    },
  });
}

it.each([29, 42])(
  "详情省略产品时按产品 #%i 核验离线主管授权",
  async (product) => {
    const fx = fixture();
    fx.omitDetailProduct();
    const task = fx.tasks.get(31);
    if (!task) throw new Error("缺少离线任务");
    task.product = product;
    const scope = { ...fx.scope, team: productDefaults(fx.scope.team) };
    if (product === 42) {
      await expect(
        fx.service.change(scope, changeRequest),
      ).resolves.toMatchObject({
        writeState: "confirmed",
        notifyState: "failed",
        notifications: [
          {
            state: "unauthorized",
            reasonCode: "manager_authorization_unverified",
          },
        ],
      });
      expect(fx.puts).toHaveLength(1);
      expect(fx.send).not.toHaveBeenCalled();
      return;
    }
    await expect(
      fx.service.change(scope, changeRequest),
    ).resolves.toMatchObject({
      writeState: "confirmed",
      notifyState: "accepted",
    });
    expect(fx.puts).toHaveLength(1);
    expect(fx.send).toHaveBeenCalledExactlyOnceWith(
      "wx-manager",
      {
        type: "markdown",
        content: expect.stringContaining("> 归属：离线产品 / 模块 #4"),
      },
      expect.any(AbortSignal),
      { beforeDispatch: expect.any(Function) },
    );
  },
);

it.each([undefined, "/api.php/v1/tasks/31", "/api.php/v1/executions/7/tasks"])(
  "使用主管会话独立核对缺失产品，拒绝路径 %s",
  async (deniedPath) => {
    const fx = fixture({
      managerScope: () => ({ client: managerClient, isAuthorized: () => true }),
    });
    const managerToken = "offline-manager-fixture";
    fx.omitDetailProduct();
    const managerReads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((url, init) => {
        const path = new URL(String(url)).pathname;
        if (new Headers(init?.headers).get("Token") === managerToken) {
          managerReads.push(path);
          if (path === deniedPath)
            return Promise.resolve(new Response(null, { status: 403 }));
        }
        return fx.handler(url, init);
      }),
    );
    const managerClient: ZentaoReadClient = fx.client("manager", managerToken);
    const scope = { ...fx.scope, team: productDefaults(fx.scope.team) };
    if (deniedPath) {
      await expect(
        fx.service.change(scope, changeRequest),
      ).resolves.toMatchObject({
        writeState: "confirmed",
        notifyState: "failed",
        notifications: [
          { state: "unauthorized", reasonCode: "manager_acl_denied" },
        ],
      });
      expect(managerReads).toContain(deniedPath);
      expect(fx.puts).toHaveLength(1);
      expect(fx.send).not.toHaveBeenCalled();
    } else {
      await expect(
        fx.service.change(scope, changeRequest),
      ).resolves.toMatchObject({
        writeState: "confirmed",
        notifyState: "accepted",
      });
      expect(managerReads).toContain("/api.php/v1/tasks/31");
      expect(managerReads).toContain("/api.php/v1/executions/7/tasks");
      expect(fx.puts).toHaveLength(1);
    }
  },
);

it("同一请求并发只写及通知一次，保留原始改期原因", async () => {
  const fx = fixture();
  const results = await Promise.all([
    fx.service.change(fx.scope, changeRequest),
    fx.service.change(fx.scope, changeRequest),
  ]);
  for (const result of results)
    expect(result).toMatchObject({
      writeState: "confirmed",
      notifyState: "accepted",
      reason: changeRequest.reason,
      managerAccount: "manager",
    });
  expect(fx.puts).toEqual(['{"deadline":"2026-12-08"}']);
  expect(fx.checkRecipientVisible).toHaveBeenCalledExactlyOnceWith(
    "wx-manager",
    expect.any(AbortSignal),
  );
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.cancelObsolete).toHaveBeenCalledExactlyOnceWith(
    "instanceA",
    31,
    "2026-12-03",
  );
  expect(fx.invalidate).toHaveBeenCalledTimes(1);
});

it("改期回读已确认时操作人退出，主管通知仍入队等待有效会话", async () => {
  const fx = fixture();
  const lifetime = new AbortController();
  const scope = {
    ...fx.scope,
    signal: lifetime.signal,
    isAuthorized: () => !lifetime.signal.aborted,
  };
  fx.invalidate.mockImplementation(() => lifetime.abort());
  await expect(fx.service.change(scope, changeRequest)).resolves.toMatchObject({
    writeState: "confirmed",
    notifyState: "pending",
    outboxId: expect.any(Number),
  });
  expect(fx.hub.summary().pending).toBe(1);
  expect(fx.send).not.toHaveBeenCalled();
  expect(fx.puts).toHaveLength(1);
});

it("不可见主管不拦写，管理员补救只投递失败接收人且不重复 PUT", async () => {
  const fx = fixture();
  fx.checkRecipientVisible.mockResolvedValueOnce({
    visible: false,
    reasonCode: "not_visible",
    retryable: false,
  });
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "confirmed",
    notifyState: "failed",
    notifications: [{ state: "failed", reasonCode: "not_visible" }],
  });
  expect(fx.send).not.toHaveBeenCalled();
  await expect(
    fx.service.remediateDeadlineChangeNotifications(
      fx.scope,
      changeRequest.requestId,
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const admin = { ...fx.scope, account: "admin" };
  expect(
    fx.service.listDeadlineNotificationsForRemediation(admin),
  ).toMatchObject([{ state: "failed" }]);
  const result = await fx.service.remediateDeadlineChangeNotifications(
    admin,
    changeRequest.requestId,
  );
  expect(result).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
    notifications: [{ state: "remediated", outboxId: expect.any(Number) }],
  });
  await fx.service.remediateDeadlineChangeNotifications(
    admin,
    changeRequest.requestId,
  );
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.puts).toHaveLength(1);
});

it("无显式路由照常确认改期并保留未路由行", async () => {
  const fx = fixture({ managerScopes: [] });
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "confirmed",
    notifyState: "skipped",
    notifications: [{ recipientKey: "__unrouted__", state: "unrouted" }],
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.send).not.toHaveBeenCalled();
});

it("管理员补救保留未知投递", async () => {
  const fx = fixture();
  fx.send.mockResolvedValueOnce({
    status: "unknown",
    reasonCode: "transport_error",
    retryable: false,
  });
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "confirmed",
    notifyState: "unknown",
  });
  await fx.service.remediateDeadlineChangeNotifications(
    { ...fx.scope, account: "admin" },
    changeRequest.requestId,
  );
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.puts).toHaveLength(1);
});

it("多主管独立落账，明确失败的补救复用出箱且不重发已接受的主管", async () => {
  const fx = fixture({
    managerScopes: [
      {
        id: "product",
        instanceId: "instanceA",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "product", productId: 29 },
      },
      {
        id: "module",
        instanceId: "instanceA",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "product_module", productId: 29, moduleId: 4 },
      },
      {
        id: "employee",
        instanceId: "instanceA",
        managerAccount: "bob",
        enabled: true,
        scope: { type: "employees", accounts: ["alice"] },
      },
    ],
    authorizedManagers: ["manager", "bob"].map((managerAccount) => ({
      instanceId: "instanceA",
      managerAccount,
      products: [29],
    })),
  });
  fx.send.mockResolvedValueOnce({
    status: "failed",
    reasonCode: "agent_disabled",
    retryable: false,
  });
  const initial = await fx.service.change(fx.scope, changeRequest);
  expect(initial).toMatchObject({
    managerAccount: "__multiple__",
    writeState: "confirmed",
    notifyState: "failed",
  });
  const records = fx.hub.listDeadlineChangeNotifications(
    changeRequest.requestId,
  );
  const oldId = records.find(
    ({ managerAccount }) => managerAccount === "manager",
  )?.outboxId;
  expect(records).toMatchObject([
    { managerAccount: "bob", matchedRuleIds: ["employee"], state: "accepted" },
    {
      managerAccount: "manager",
      matchedRuleIds: ["module", "product"],
      state: "failed",
      outboxId: expect.any(Number),
    },
  ]);
  const fixed = await fx.service.remediateDeadlineChangeNotifications(
    { ...fx.scope, account: "admin" },
    changeRequest.requestId,
    "manager",
  );
  expect(fixed).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
    notifications: [
      { managerAccount: "bob", state: "accepted" },
      { managerAccount: "manager", state: "remediated", outboxId: oldId },
    ],
  });
  expect(fx.send.mock.calls.map(([recipient]) => recipient)).toEqual([
    "wx-manager",
    "wx-bob",
    "wx-manager",
  ]);
  expect(fx.puts).toHaveLength(1);
});

it("未确认回执反查成功再通知，不重复 PUT", async () => {
  const fx = fixture();
  fx.omitDetailProduct();
  fx.setPut(503, false);
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "unknown",
    notifyState: "skipped",
  });
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "unknown",
  });
  expect(fx.send).not.toHaveBeenCalled();
  const task = fx.tasks.get(31);
  if (task) {
    task.actions.push(
      deadlineAction(77, task.deadline, changeRequest.newDeadline),
    );
    task.deadline = changeRequest.newDeadline;
  }
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.send.mock.calls[0]?.[1]).toMatchObject({
    type: "markdown",
    content: expect.stringContaining("> 归属：离线产品 / 模块"),
  });
});

it("早于预计开始日期的改期不写入禅道", async () => {
  const fx = fixture();
  const task = fx.tasks.get(changeRequest.taskId);
  if (!task) throw new Error("missing task");
  Object.assign(task, { estStarted: "2026-12-07" });
  await expect(
    fx.service.change(fx.scope, {
      ...changeRequest,
      newDeadline: "2026-12-06",
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(fx.puts).toHaveLength(0);
  expect(fx.send).not.toHaveBeenCalled();
});

it("较早的未知改期回读后不重复通知已由后续记录确认的相同日期", async () => {
  const fx = fixture();
  fx.setPut(503, false);
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "unknown",
  });
  const original = fx.hub.findDeadlineChangeByRequestId(
    changeRequest.requestId,
  );
  if (!original) throw new Error("missing change");
  fx.hub.recordDeadlineChange({
    requestId: "later-confirmed-change",
    instanceId: original.instanceId,
    taskId: original.taskId,
    operatorAccount: original.operatorAccount,
    managerAccount: original.managerAccount,
    oldDeadline: original.oldDeadline,
    newDeadline: original.newDeadline,
    reason: original.reason,
    changedAt: original.changedAt + 1,
    previousMaxActionId: 77,
    writeState: "confirmed",
    notifyState: "accepted",
  });
  const task = fx.tasks.get(changeRequest.taskId);
  if (!task) throw new Error("missing task");
  task.actions.push(
    deadlineAction(77, task.deadline, changeRequest.newDeadline),
  );
  task.deadline = changeRequest.newDeadline;
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "confirmed",
    notifyState: "skipped",
    notifications: [],
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.send).not.toHaveBeenCalled();
});

it("明确拒绝永久记录失败且停止通知", async () => {
  const fx = fixture();
  fx.setPut(400, false);
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "failed",
    notifyState: "skipped",
  });
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "failed",
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.send).not.toHaveBeenCalled();
});

it("拒绝将患者资料落入改期账本", async () => {
  const fx = fixture();
  await expect(
    fx.service.change(fx.scope, { ...changeRequest, reason: "患者 合成姓名" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(fx.puts).toEqual([]);
  expect(
    fx.hub.findDeadlineChangeByRequestId(changeRequest.requestId),
  ).toBeUndefined();
});

it("改期通知使用中文归属和固定时间，并清洗标题及历史原因中的标记", () => {
  const scope = {
    team: fakeDeadlineApi().team,
    account: "alice",
    timezone: "Asia/Shanghai",
  };
  const task = {
    id: 31,
    name: "整理<font>报表\n>查看</font>",
    product: 29,
    module: 4,
  };
  const receipt = {
    oldDeadline: "",
    newDeadline: changeRequest.newDeadline,
    reason: "联调\n> 延期<div>安排</div>",
    changedAt: Date.parse("2026-12-03T16:05:59Z"),
  };
  expect(buildTaskDeadlineChangedMessage(task, receipt, scope)).toEqual({
    type: "markdown",
    content: [
      "**【任务改期】截止日期已调整**",
      "> 任务：#31 整理 font 报表 查看 /font",
      "> 归属：离线产品 / 模块",
      '> 截止日：未设置 → <font color="warning">2026-12-08</font>',
      "> 原因：联调 延期 div 安排 /div",
      '<font color="comment">操作人：alice · 2026-12-04 00:05</font>',
    ].join("\n"),
  });
});

it.each([
  { product: 29, module: undefined, label: "产品 #29" },
  { product: undefined, module: 4, label: "模块 #4" },
  { product: undefined, module: undefined, label: "未指定" },
])("改期通知归属降级为 $label", ({ product, module, label }) => {
  const team = teamConfigSchema.parse({
    products: { "29": { name: "姓名资料", state: "runtime" } },
  });
  const message = buildTaskDeadlineChangedMessage(
    { id: 31, name: "测试工作", product, module },
    {
      oldDeadline: changeRequest.expectedOldDeadline,
      newDeadline: changeRequest.newDeadline,
      reason: "姓名资料",
      changedAt: taskNow,
    },
    { team, account: "alice", timezone: "Asia/Shanghai" },
  );
  expect(message.content).toContain(`> 归属：${label}\n`);
  expect(message.content).toContain("> 原因：详情请在工作台查看\n");
  expect(message.content).not.toContain("姓名资料");
});

it("保留 500 个 emoji 原因，通知按 UTF-8 截断并正常投递", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31);
  if (task) task.name = "🐱".repeat(120);
  const reason = "😀".repeat(500);
  expect(
    await fx.service.change(fx.scope, { ...changeRequest, reason }),
  ).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
    reason,
  });
  const message = fx.send.mock.calls[0]?.[1];
  expect(message?.type).toBe("markdown");
  if (message?.type !== "markdown") throw new Error("缺少测试消息");
  expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(2048);
  expect(message.content).toContain("😀");
  expect(message.content).toContain("操作人：alice · 2026-12-03 10:00");
  expect(message.content).not.toContain("\uFFFD");
  expect(Buffer.from(message.content).toString()).toBe(message.content);
});

it("replays an existing short Unicode receipt while rejecting a new one-character reason", async () => {
  const fx = fixture();
  const request = { ...changeRequest, reason: "😀" };
  await expect(fx.service.change(fx.scope, request)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  fx.hub.recordDeadlineChange({
    requestId: request.requestId,
    instanceId: fx.scope.instanceId,
    taskId: request.taskId,
    operatorAccount: fx.scope.account,
    managerAccount: "manager",
    oldDeadline: request.expectedOldDeadline ?? "",
    newDeadline: request.newDeadline,
    reason: request.reason,
    changedAt: taskNow,
    writeState: "confirmed",
    notifyState: "skipped",
  });
  await expect(fx.service.change(fx.scope, request)).resolves.toMatchObject({
    writeState: "confirmed",
  });
  expect(fx.puts).toHaveLength(0);
});

it("P1-1 候选 GET 在能力检查 await 之后复核账号与产品授权，撤销后不再泄露旧候选与历史明细", async () => {
  let accountAllowed = true;
  let allowedProducts = new Set([29, 30]);
  const fxPre = fixture();
  const initialScope = {
    ...fxPre.scope,
    isAccountAllowed: () => accountAllowed,
    canAdjustTask: (product?: number | null) =>
      typeof product === "number" && allowedProducts.has(product),
  };
  await fxPre.service.change(initialScope, changeRequest);
  await expect(
    fxPre.service.change(initialScope, {
      ...changeRequest,
      taskId: 32,
      requestId: "offline-request-32-confirmed",
      reason: "产品三十首轮延期",
    }),
  ).resolves.toMatchObject({ writeState: "confirmed" });
  fxPre.failReadback(500);
  await expect(
    fxPre.service.change(initialScope, {
      ...changeRequest,
      taskId: 32,
      newDeadline: "2026-12-09",
      expectedOldDeadline: "2026-12-08",
      requestId: "offline-request-32-unknown",
      reason: "产品三十敏感历史原因",
    }),
  ).resolves.toMatchObject({ writeState: "unknown" });

  // 在同一个 hub/store 上以新 service 验证 candidates() await 之后收紧到 {29}：tasks 与 recent 都不得泄露 #32
  const tightService = createTaskDeadlineAdjustService({
    hub: fxPre.hub,
    identities: createWecomIdentityResolver(
      activeNotification.identities ?? [],
    ),
    mode: "send",
    channel: { checkRecipientVisible: fxPre.checkRecipientVisible },
    coordinator: createTargetWriteCoordinator(),
    cancelObsolete: fxPre.cancelObsolete,
    loadManagerDirectory: emptyManagerDirectory,
    capabilityGuard: () => {
      // 模拟 await 能力/读执行列表期间权限已收紧。
      allowedProducts = new Set([29]);
    },
    adminAccounts: ["admin"],
    managerScopes: [],
    authorizedManagers: [],
  });
  const listed = await tightService.candidates(initialScope);
  expect(listed.tasks.map((task) => task.id)).toEqual([31]);
  expect(listed.recent.map((row) => row.requestId)).toEqual([
    changeRequest.requestId,
  ]);
  expect(JSON.stringify(listed.recent)).not.toContain("产品三十");

  allowedProducts = new Set([29, 30]);
  const fxDenied = fixture({
    capabilityGuard: () => {
      accountAllowed = false;
    },
  });
  await expect(
    fxDenied.service.candidates({
      ...fxDenied.scope,
      isAccountAllowed: () => accountAllowed,
      canAdjustTask: () => true,
    }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("P1-2 执行列表存在子任务、列表截断或为空缺失目标时写入门禁均阻断且零 PUT", async () => {
  const fx = fixture();
  const baseFetch = fx.handler;
  let truncated = false;
  let emptyList = false;
  fx.tasks.set(36, { ...fx.tasks.get(31)!, id: 36, parent: 31, execution: 7 });
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    details: { reasonCode: "parent_task_blocked" },
  });
  expect(fx.puts).toHaveLength(0);

  fx.tasks.delete(36);
  vi.stubGlobal("fetch", (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api.php/v1/executions/7/tasks") {
      if (emptyList) {
        return Response.json({ tasks: [], page: 1, limit: 100, total: 0 });
      }
      if (truncated) {
        return Response.json({
          tasks: [fx.tasks.get(31)],
          page: 1,
          limit: 100,
          total: 2,
        });
      }
    }
    return baseFetch(input, init);
  }) satisfies typeof fetch);
  truncated = true;
  await expect(
    fx.service.change(
      {
        ...fx.scope,
        client: fx.client(),
        settings: {
          mode: "send",
          runAt: "09:00",
          workdaysOnly: true,
          overdueMaxPerWorkday: 1,
          maxPagesPerExecution: 1,
        },
      },
      changeRequest,
    ),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    details: { reasonCode: "parent_task_unverified" },
  });
  expect(fx.puts).toHaveLength(0);

  truncated = false;
  emptyList = true;
  await expect(
    fx.service.change({ ...fx.scope, client: fx.client() }, changeRequest),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    details: { reasonCode: "parent_task_unverified" },
  });
  expect(fx.puts).toHaveLength(0);
});

it("P1-3 主管目录复核期间撤销操作人授权时终止通知派发且零外发", async () => {
  let allowed = true;
  const fx = fixture({
    authorizeAdjustmentNotice: () => allowed,
    authorizeManager: async () => {
      allowed = false;
      return true;
    },
  });
  const receipt = await fx.service.change(fx.scope, changeRequest);
  expect(receipt.writeState).toBe("confirmed");
  expect(receipt.notifyState).toBe("failed");
  expect(fx.send).not.toHaveBeenCalled();

  const dataDir = mkdtempSync(join(tmpdir(), "bzt-hub-race-"));
  resources.defer(() => rmSync(dataDir, { recursive: true, force: true }));
  let fingerprint = "v1";
  const send = vi.fn<WecomApplicationWithVisibility["send"]>(async () => ({
    status: "accepted",
    retryable: false,
  }));
  const hub = createNotificationHub({
    dataDir,
    clock: () => taskNow,
    identityResolver: createWecomIdentityResolver([
      {
        instanceId: "instanceA",
        zentaoAccount: "manager",
        wecomUserId: "wx-manager",
        status: "approved",
      },
    ]),
    channel: { send },
    grantFingerprint: () => fingerprint,
  });
  resources.defer(() => hub.close());
  const revalidate = vi
    .fn()
    .mockImplementationOnce(async () => {
      // 模拟首轮复核异步 I/O 期间发生权限变更，紧接着第二次复核发现被撤销。
      fingerprint = "v2";
      return { valid: true };
    })
    .mockResolvedValueOnce({ valid: false, reasonCode: "grant_revoked" });
  const delivery = await hub.enqueueAndDeliver(
    {
      instanceId: "instanceA",
      recipientAccount: "manager",
      dedupeKey: "race-check-1",
      scenario: "task_deadline_changed",
      objectType: "task",
      objectId: 31,
      eventVersion: "req-1",
      quietHoursPolicy: "immediate",
      mode: "send",
      message: { type: "markdown", content: "测试" },
    },
    { revalidate },
  );
  expect(delivery.state).toBe("cancelled");
  expect(delivery.reasonCode).toBe("grant_revoked");
  expect(send).not.toHaveBeenCalled();
});

it("P2-1 GET 候选先行确认改期后，同提交编号 POST 重放补写一次禅道历史备注且不重复 PUT", async () => {
  const fx = fixture();
  fx.failReadback(500);
  const first = await fx.service.change(fx.scope, changeRequest);
  expect(first).toMatchObject({
    writeState: "unknown",
    commentState: "skipped",
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.comments).toHaveLength(0);

  fx.fall.delete("/api.php/v1/tasks/31");
  const list = await fx.service.candidates(fx.scope);
  expect(list.recent[0]).toMatchObject({
    requestId: changeRequest.requestId,
    writeState: "confirmed",
    commentState: "skipped",
  });
  expect(fx.comments).toHaveLength(0);

  const replayed = await fx.service.change(fx.scope, changeRequest);
  expect(replayed).toMatchObject({
    writeState: "confirmed",
    commentState: "confirmed",
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.comments).toHaveLength(1);

  const third = await fx.service.change(fx.scope, changeRequest);
  expect(third).toMatchObject({
    writeState: "confirmed",
    commentState: "confirmed",
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.comments).toHaveLength(1);
});

it("P2-1 重放补写备注前若禅道任务截止日已被其他会话修改，则中止 POST 并标为 failed", async () => {
  const fx = fixture();
  fx.failReadback(500);
  await fx.service.change(fx.scope, changeRequest);
  fx.failReadback(0);
  fx.fall.delete("/api.php/v1/tasks/31");
  await expect(fx.service.candidates(fx.scope)).resolves.toMatchObject({
    recent: [
      expect.objectContaining({
        requestId: changeRequest.requestId,
        writeState: "confirmed",
        commentState: "skipped",
      }),
    ],
  });

  // 第一次 GET /tasks/31 仍返回 2026-12-08，紧随其后的 commentTask pre_send 读取返回新截止日 2026-12-20。
  const baseFetch = fx.handler;
  let replayTaskReads = 0;
  vi.stubGlobal("fetch", (async (input, init) => {
    const url = new URL(String(input));
    if (
      url.pathname === "/api.php/v1/tasks/31" &&
      (!init?.method || init.method === "GET") &&
      ++replayTaskReads === 2
    ) {
      fx.tasks.set(31, { ...fx.tasks.get(31)!, deadline: "2026-12-20" });
    }
    return baseFetch(input, init);
  }) satisfies typeof fetch);

  const replayed = await fx.service.change(
    { ...fx.scope, client: fx.client() },
    changeRequest,
  );
  expect(replayed).toMatchObject({
    writeState: "confirmed",
    commentState: "failed",
  });
  expect(fx.comments).toHaveLength(0);
});

it("P2-3 任务写锁持续被占用时候选 GET 在 roundBudgetMs 内中止锁等待并返回 ZENTAO_UNAVAILABLE", async () => {
  const coordinator = createTargetWriteCoordinator();
  const fx = fixture({ coordinator });
  fx.failReadback(500);
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).resolves.toMatchObject({
    writeState: "unknown",
  });
  fx.fall.delete("/api.php/v1/tasks/31");

  const holder = Promise.withResolvers<void>();
  const holderStarted = Promise.withResolvers<void>();
  const lockPromise = coordinator.withTargets(
    fx.scope.instanceHash,
    [{ type: "task", id: 31 }],
    async () => {
      holderStarted.resolve();
      await holder.promise;
    },
  );
  try {
    await holderStarted.promise;
    const startedAt = Date.now();
    await expect(
      fx.service.candidates({
        ...fx.scope,
        settings: {
          mode: "send",
          runAt: "09:00",
          workdaysOnly: true,
          overdueMaxPerWorkday: 1,
          roundBudgetMs: 80,
        },
      }),
    ).rejects.toMatchObject({ code: "ZENTAO_UNAVAILABLE" });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  } finally {
    holder.resolve();
    await lockPromise;
  }
});

it("P1-1 unknown 回读确认前若任务被转挂至其他产品，保留初次派发时的产品归属记录", async () => {
  const fx = fixture();
  fx.failReadback(500);
  const unknown = await fx.service.change(fx.scope, changeRequest);
  expect(unknown.writeState).toBe("unknown");
  expect(
    fx.hub
      .listDeadlineChangeProducts([changeRequest.requestId])
      .get(changeRequest.requestId),
  ).toBe(29);

  fx.fall.delete("/api.php/v1/tasks/31");
  fx.tasks.set(31, { ...fx.tasks.get(31)!, product: 42 });
  const scope = { ...fx.scope, team: productDefaults(fx.scope.team) };
  const reconciled = await fx.service.candidates(scope);
  expect(reconciled.recent[0]).toMatchObject({
    requestId: changeRequest.requestId,
    writeState: "confirmed",
  });
  expect(
    fx.hub
      .listDeadlineChangeProducts([changeRequest.requestId])
      .get(changeRequest.requestId),
  ).toBe(29);
});

it("P2-1 历史确认改期被后续改期覆盖后再改回原日期时，仍禁止补写被覆盖的备注", async () => {
  const fx = fixture();
  fx.failReadback(500);
  await fx.service.change(fx.scope, changeRequest);
  fx.failReadback(0);
  fx.fall.delete("/api.php/v1/tasks/31");
  const initial = await fx.service.candidates(fx.scope);
  expect(initial.recent[0]).toMatchObject({
    requestId: changeRequest.requestId,
    writeState: "confirmed",
    commentState: "skipped",
  });
  expect(fx.comments).toHaveLength(0);

  const secondRequest = {
    ...changeRequest,
    requestId: "req-deadline-supersede-2",
    expectedOldDeadline: "2026-12-08",
    newDeadline: "2026-12-12",
    reason: "二次延后",
  };
  await expect(
    fx.service.change(fx.scope, secondRequest),
  ).resolves.toMatchObject({
    requestId: secondRequest.requestId,
    writeState: "confirmed",
    commentState: "confirmed",
  });
  expect(fx.comments).toHaveLength(1);

  fx.tasks.set(31, { ...fx.tasks.get(31)!, deadline: "2026-12-08" });

  const replayed = await fx.service.change(fx.scope, changeRequest);
  expect(replayed).toMatchObject({
    requestId: changeRequest.requestId,
    writeState: "confirmed",
    commentState: "failed",
    commentReasonCode: "superseded_deadline_change",
  });
  expect(fx.comments).toHaveLength(1);
});

it("P2-1b 详情未返回 parent/children 时，重放补写备注前复用执行列表检查仍拦截父任务", async () => {
  const fx = fixture();
  fx.failReadback(500);
  await fx.service.change(fx.scope, changeRequest);
  fx.failReadback(0);
  fx.fall.delete("/api.php/v1/tasks/31");
  await expect(fx.service.candidates(fx.scope)).resolves.toMatchObject({
    recent: [
      expect.objectContaining({
        requestId: changeRequest.requestId,
        writeState: "confirmed",
        commentState: "skipped",
      }),
    ],
  });

  // 详情仍不标 isParent/children，但执行任务列表中已出现归属任务 #31 的子任务。
  fx.tasks.set(39, {
    ...fx.tasks.get(31)!,
    id: 39,
    parent: 31,
    assignedTo: "bob",
  });
  const replayed = await fx.service.change(fx.scope, changeRequest);
  expect(replayed).toMatchObject({
    requestId: changeRequest.requestId,
    writeState: "confirmed",
    commentState: "failed",
  });
  expect(fx.comments).toHaveLength(0);
});

it("P2-1c 后台出箱重试前若任务已被后续确认改期覆盖，即便截止日又被改回仍取消重试且不发送企微", async () => {
  let now = taskNow;
  const fx = fixture({}, () => now);
  fx.send.mockResolvedValueOnce({
    status: "failed",
    reasonCode: "rate_limited",
    retryable: true,
  });
  const first = await fx.service.change(fx.scope, changeRequest);
  expect(first).toMatchObject({
    requestId: changeRequest.requestId,
    writeState: "confirmed",
    notifyState: "pending",
  });
  expect(fx.send).toHaveBeenCalledTimes(1);

  now += 1000;
  const secondRequest = {
    ...changeRequest,
    requestId: "req-deadline-supersede-outbox-2",
    expectedOldDeadline: "2026-12-08",
    newDeadline: "2026-12-12",
    reason: "二次延后",
  };
  const second = await fx.service.change(fx.scope, secondRequest);
  expect(second).toMatchObject({
    requestId: secondRequest.requestId,
    writeState: "confirmed",
    notifyState: "accepted",
  });
  expect(fx.send).toHaveBeenCalledTimes(2);

  // 任务截止日被外部改回首次改期目标日，确保后台 flushPending 仍按后续确认改期拦截。
  fx.tasks.set(31, { ...fx.tasks.get(31)!, deadline: "2026-12-08" });
  const receiptA = fx.hub.findDeadlineChangeByRequestId(
    changeRequest.requestId,
  )!;
  const key = `deadline-change:${changeRequest.requestId}:31:manager`;
  expect(fx.hub.findDelivery("send", key)?.state).toBe("pending");
  now += 120_000;
  const flushed = await fx.hub.flushPending({
    scenarios: ["task_deadline_changed"],
    revalidate: fx.service.revalidateAdjustment(fx.scope, receiptA),
  });
  expect(flushed).toEqual([
    expect.objectContaining({
      state: "cancelled",
      reasonCode: "manager_or_deadline_changed",
    }),
  ]);
  expect(fx.hub.findDelivery("send", key)).toMatchObject({
    state: "cancelled",
    reasonCode: "manager_or_deadline_changed",
  });
  expect(fx.send).toHaveBeenCalledTimes(2);
});
