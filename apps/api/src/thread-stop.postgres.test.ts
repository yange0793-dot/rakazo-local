import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  asSystem,
  clearThread,
  createDb,
  createThreadMessage,
  LocalKeyProvider,
  runAsTenant,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cancelThreadRuns } from "./thread-stop.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("thread cancellation follows run delegation (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let scope: { userId: string; spaceId: string };
  let owner: { botId: string; threadId: string; groupId: string };
  let other: typeof owner;
  let recipient: { botId: string; threadId: string };
  let specialist: typeof recipient;

  beforeAll(() => {
    db = createDb(databaseUrl!, {
      encryptContent: true,
      keyProvider: new LocalKeyProvider([{ id: "delegation-test", key: randomBytes(32) }]),
    });
    system = asSystem(db.prisma);
  });

  beforeEach(async () => {
    const id = randomUUID();
    scope = { userId: `delegation-user-${id}`, spaceId: `delegation-space-${id}` };
    await system.user.create({
      data: { id: scope.userId, name: "Test owner", email: `${id}@example.test` },
    });
    await system.organization.create({
      data: { id: scope.spaceId, name: "Test organization", slug: id, createdAt: new Date() },
    });
    await system.member.create({
      data: {
        id: randomUUID(),
        organizationId: scope.spaceId,
        userId: scope.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await system.space.create({
      data: { id: scope.spaceId, organizationId: scope.spaceId, name: "Test space" },
    });
    await system.spaceMember.create({
      data: {
        id: randomUUID(),
        ...scope,
        organizationId: scope.spaceId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const coordinator = await createBot("Coordinator");
    owner = await createGroup(coordinator.botId, "Origin");
    other = await createGroup(coordinator.botId, "Independent origin");
    recipient = await createBot("Recipient");
    specialist = await createBot("Specialist");
  });

  afterEach(async () => {
    await system.organization.deleteMany({ where: { id: scope.spaceId } });
    await system.user.deleteMany({ where: { id: scope.userId } });
  });

  afterAll(async () => {
    await db?.prisma.$disconnect();
    await db?.pool.end();
  });

  async function createBot(name: string) {
    const bot = await system.bot.create({ data: { ...scope, name, color: "ink" } });
    const thread = await system.thread.create({ data: { ...scope, botId: bot.id } });
    return { botId: bot.id, threadId: thread.id };
  }

  async function createGroup(botId: string, name: string) {
    const group = await system.chatGroup.create({ data: { ...scope, name } });
    await system.chatGroupMember.create({ data: { groupId: group.id, botId } });
    const thread = await system.thread.create({ data: { ...scope, groupId: group.id } });
    return { botId, threadId: thread.id, groupId: group.id };
  }

  async function createRun(
    target: { botId: string; threadId: string },
    input: {
      id?: string;
      status?: string;
      trigger?: string;
      delegatedFromRunId?: string;
      sourceMessageId?: string;
      ticketId?: string;
    } = {},
    tx: Pick<Prisma.TransactionClient, "task" | "run"> = system,
  ) {
    const { botId, threadId } = target;
    const task = await tx.task.create({
      data: { ...scope, botId, threadId, prompt: "Synthetic delegated work", status: "running" },
    });
    return tx.run.create({
      data: {
        ...scope,
        botId,
        threadId,
        taskId: task.id,
        trigger: "bot_message",
        status: "running",
        ...input,
      },
    });
  }

  const stop = (helperMessageId?: string) =>
    runAsTenant(scope, () =>
      db.prisma.$transaction(
        cancelThreadRuns(
          scope,
          { kind: "group", threadId: owner.threadId, memberBotIds: [owner.botId] },
          undefined,
          helperMessageId,
        ),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      ),
    );
  const clear = () => runAsTenant(scope, () => clearThread(db.prisma, { ...scope, ...owner }));
  const status = async (id: string) =>
    (await system.run.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  async function helper(status = "running") {
    const card = await createThreadMessage(system, {
      threadId: owner.threadId,
      botId: owner.botId,
      role: "bot",
      blocks: [
        {
          kind: "subagent",
          agentId: randomUUID(),
          name: "Helper",
          task: "Work",
          status: "running",
        },
      ],
    });
    const thread = await system.thread.create({
      data: { ...scope, helperBotId: owner.botId },
    });
    const run = await createRun(
      { botId: owner.botId, threadId: thread.id },
      { trigger: "helper", sourceMessageId: card.id, status },
    );
    await createThreadMessage(system, {
      threadId: thread.id,
      botId: owner.botId,
      role: "bot",
      blocks: [{ kind: "text", text: "Helper progress" }],
    });
    return { card, run };
  }

  for (const action of ["stop", "clear"] as const) {
    it.each(["running", "completed"])(
      `${action} cancels only this origin's delegates and helpers when its source is %s`,
      async (parentStatus) => {
        const root = await createRun(owner, { trigger: "user", status: parentStatus });
        const child = await createRun(recipient, { delegatedFromRunId: root.id });
        const grandchild = await createRun(specialist, {
          delegatedFromRunId: child.id,
          status: "waiting_input",
        });
        const finishedChild = await createRun(recipient, {
          delegatedFromRunId: root.id,
          status: "completed",
        });
        const unfinishedDescendant = await createRun(specialist, {
          delegatedFromRunId: finishedChild.id,
          status: "queued",
        });
        const independentRoot = await createRun(other, { status: "completed" });
        const independent = await createRun(recipient, {
          delegatedFromRunId: independentRoot.id,
          status: "queued",
        });
        const recipientMessage = await createThreadMessage(system, {
          threadId: recipient.threadId,
          role: "user",
          blocks: [{ kind: "text", text: "The independent conversation stays here" }],
        });
        const background = await helper(parentStatus);
        const helperChild = await createRun(recipient, { delegatedFromRunId: background.run.id });
        const board = await system.board.create({ data: { spaceId: scope.spaceId } });
        const ticket = await system.ticket.create({
          data: {
            boardId: board.id,
            spaceId: scope.spaceId,
            number: 1,
            title: "Existing managed work",
            createdByUserId: scope.userId,
            originThreadId: owner.threadId,
            managedVersion: 1,
          },
        });
        const managed = await createRun(recipient, { ticketId: ticket.id });

        const result = await (action === "stop" ? stop() : clear());
        const cancelled = "runIds" in result ? result.runIds : result.cancelledRunIds;
        expect(cancelled.toSorted()).toEqual(
          [
            child.id,
            grandchild.id,
            unfinishedDescendant.id,
            helperChild.id,
            managed.id,
            ...(parentStatus === "running" ? [root.id, background.run.id] : []),
          ].toSorted(),
        );
        for (const id of cancelled) expect(await status(id)).toBe("cancelled");
        expect(await status(root.id)).toBe(parentStatus === "running" ? "cancelled" : "completed");
        expect(await status(finishedChild.id)).toBe("completed");
        expect(await status(independent.id)).toBe("queued");
        expect(
          await system.message.findUnique({ where: { id: recipientMessage.id } }),
        ).not.toBeNull();
        expect(
          (await system.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).stopRequestedAt,
        ).not.toBeNull();
        if (action === "clear") {
          expect(await system.message.count({ where: { threadId: owner.threadId } })).toBe(0);
          expect(await system.message.count({ where: { threadId: background.run.threadId } })).toBe(
            0,
          );
          expect(
            (await system.run.findUniqueOrThrow({ where: { id: child.id } })).delegatedFromRunId,
          ).toBe(root.id);
        }
      },
    );

    it(`${action} includes a descendant committed while cancellation waits for its source fence`, async () => {
      const root = await createRun(owner, { status: "completed" });
      const child = await createRun(recipient, { delegatedFromRunId: root.id });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: (id: string) => void;
      const sourceLocked = new Promise<string>((resolve) => {
        locked = resolve;
      });
      const dispatch = runAsTenant(scope, () =>
        db.prisma.$transaction(async (tx) => {
          for (const threadId of [recipient.threadId, specialist.threadId].sort())
            await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
          const sources = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM runs WHERE id = ${child.id} AND status = 'running' FOR SHARE`;
          expect(sources).toHaveLength(1);
          const [transaction] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT pg_current_xact_id()::text AS id`;
          locked(transaction!.id);
          await released;
          // Sort before the already-discovered rows, exercising release and ordered reacquisition.
          return createRun(
            specialist,
            {
              id: `000-descendant-${randomUUID()}`,
              delegatedFromRunId: child.id,
              status: "queued",
            },
            tx,
          );
        }, THREAD_LOCK_TRANSACTION_OPTIONS),
      );
      const transactionId = await sourceLocked;
      const cancellation = action === "stop" ? stop() : clear();
      try {
        await expect
          .poll(
            async () => {
              const result = await runAsTenant(scope, () =>
                db.pool.query<{ count: number }>(
                  "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted AND transactionid::text = $1",
                  [transactionId],
                ),
              );
              return result.rows[0]!.count;
            },
            { timeout: 5_000, interval: 20 },
          )
          .toBeGreaterThan(0);
      } finally {
        release();
        await Promise.allSettled([dispatch, cancellation]);
      }
      const late = await dispatch;
      await cancellation;
      expect(await status(child.id)).toBe("cancelled");
      expect(await status(late.id)).toBe("cancelled");
      expect(await status(root.id)).toBe("completed");
    });
  }

  it("stopping one finished helper still cancels its delegates without stopping the chat or sibling work", async () => {
    const root = await createRun(owner);
    const chatChild = await createRun(recipient, { delegatedFromRunId: root.id });
    const chosen = await helper("completed");
    const chosenChild = await createRun(recipient, { delegatedFromRunId: chosen.run.id });
    const sibling = await helper();
    const siblingChild = await createRun(recipient, { delegatedFromRunId: sibling.run.id });
    const result = await stop(chosen.card.id);
    expect(result.runIds).toEqual([chosenChild.id]);
    expect(await status(chosenChild.id)).toBe("cancelled");
    expect(await status(chosen.run.id)).toBe("completed");
    for (const run of [root, chatChild, sibling.run, siblingChild])
      expect(await status(run.id)).toBe("running");
  });

  it("deleting a parent only detaches the nullable delegation link", async () => {
    const root = await createRun(owner, { status: "completed" });
    const child = await createRun(recipient, { delegatedFromRunId: root.id });
    await system.run.delete({ where: { id: root.id } });
    expect(await system.run.findUniqueOrThrow({ where: { id: child.id } })).toMatchObject({
      delegatedFromRunId: null,
      status: "running",
    });
  });
});
