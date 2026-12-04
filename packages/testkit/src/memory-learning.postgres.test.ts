import { randomUUID } from "node:crypto";
import type { AgentRuntime, JobPublisher } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import {
  asSystem,
  createDb,
  createThreadMessage,
  readReflectionSource,
  runAsTenant,
  SemanticFactStore,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { consolidateMemory, learnRunMemory } from "../../adapters/src/memory-learning.js";
import { readNotebook } from "../../adapters/src/memory-notebook.js";
import { MarkdownMemoryStore } from "../../memory/src/index.js";

const database = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
describe.skipIf(!database)("task memory and notebook lifecycle (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  const stamp = randomUUID();
  const actor = { spaceId: `memory-space-${stamp}`, userId: `memory-user-${stamp}` };
  const organizationId = `memory-org-${stamp}`;
  const previousEvolution = process.env.SELF_EVOLUTION;

  beforeAll(async () => {
    process.env.SELF_EVOLUTION = "on";
    db = createDb(process.env.DATABASE_URL!, { encryptContent: true });
    const fixtures = asSystem(db.prisma);
    await fixtures.user.create({
      data: { id: actor.userId, name: "Owner", email: `${stamp}@example.test` },
    });
    await fixtures.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        name: "Memory",
        createdAt: new Date(),
      },
    });
    await fixtures.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: actor.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await fixtures.space.create({ data: { id: actor.spaceId, organizationId, name: "Memory" } });
    await fixtures.spaceMember.create({
      data: {
        id: randomUUID(),
        ...actor,
        organizationId,
        role: "owner",
        createdAt: new Date(),
      },
    });
  });
  afterAll(async () => {
    if (previousEvolution === undefined) delete process.env.SELF_EVOLUTION;
    else process.env.SELF_EVOLUTION = previousEvolution;
    await db?.prisma.$disconnect();
    await db?.pool.end();
  });

  async function fixture(scope: "isolated" | "shared") {
    return runAsTenant(actor, async () => {
      const prisma = db.prisma;
      const bot = await prisma.bot.create({
        data: { ...actor, name: "Writer", color: "ink", memoryScope: scope },
      });
      const other = await prisma.bot.create({ data: { ...actor, name: "Reader", color: "ink" } });
      const thread = await prisma.thread.create({ data: { ...actor, botId: bot.id } });
      const message = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "user",
        authorUserId: actor.userId,
        blocks: [
          {
            kind: "text",
            text: "I checked the export checksum and it matches. Keep this checksum check before publishing exports.",
          },
        ],
      });
      const task = await prisma.task.create({
        data: {
          ...actor,
          botId: bot.id,
          threadId: thread.id,
          status: "completed",
          prompt: "Publish the verified export.",
        },
      });
      const run = await prisma.run.create({
        data: {
          ...actor,
          botId: bot.id,
          threadId: thread.id,
          taskId: task.id,
          sourceMessageId: message.id,
          status: "completed",
          trigger: "user",
          completedAt: new Date(),
          learningSourceChecked: true,
        },
      });
      const calls: string[] = [];
      const runtime = {
        async *run(request: { prompt: string; instructions?: string }) {
          calls.push(request.instructions ?? "");
          if (request.instructions?.includes("extract reusable")) {
            const input = JSON.parse(request.prompt);
            const source = input.segment.find((entry: { kind: string }) => entry.kind === "user");
            yield {
              type: "done",
              text: JSON.stringify({
                experiences: [
                  {
                    topic: "Export checks",
                    when: "Publishing an export",
                    method: "Compare the checksum before publication.",
                    verification: "user_confirmed",
                    evidence: [{ id: source.id, quote: source.text.slice(0, 300) }],
                  },
                ],
              }),
            };
          } else {
            const facts = JSON.parse(request.prompt);
            yield {
              type: "done",
              text: JSON.stringify({
                topics: [
                  {
                    title: "Export checks",
                    sections: [
                      {
                        text: "Before publication, compare the export checksum.",
                        sources: facts.map((fact: { id: string }) => fact.id),
                      },
                    ],
                  },
                ],
              }),
            };
          }
        },
      } as unknown as AgentRuntime;
      const memory = new MarkdownMemoryStore(prisma);
      const store = new SemanticFactStore(prisma);
      const deps = {
        prisma,
        runtime,
        memory,
        jobs: { enqueue: vi.fn(async () => undefined) } as unknown as JobPublisher,
        memoryProviders: {
          resolve: async () => ({
            defaultScope: scope,
            provider: { describe: () => ({ capabilities: { managedFacts: true } }) },
          }),
        } as never,
        resolveModel: async () => ({ provider: "test", id: "test" }),
      };
      return { bot, other, thread, run, message, store, deps, memory, calls };
    });
  }

  it.each(["isolated", "shared"] as const)(
    "extracts, consolidates, reads and forgets %s experience",
    async (scope) => {
      const f = await fixture(scope);
      const ctx = createAdapterContext(actor, f.bot.id, randomUUID());
      await runAsTenant(actor, async () => {
        await learnRunMemory(f.deps, f.run.id);
        const facts = await f.store.list({ botId: f.bot.id, scope }, ctx);
        const fact = facts.items.find((item) => item.provenance.runId === f.run.id)!;
        expect(fact.content).toContain("Compare the checksum");
        expect(fact.provenance.experience?.verification).toBe("user_confirmed");
        const before = f.calls.length;
        await learnRunMemory(f.deps, f.run.id);
        expect(f.calls).toHaveLength(before);
        await consolidateMemory(f.deps, f.bot.id);
        const documents = await f.memory.read(
          scope === "shared" ? { scope: "user" } : { scope: "bot", botId: f.bot.id },
          ctx,
        );
        const topic = documents.documents.find(
          (doc) => doc.path.startsWith("knowledge/topics/") && doc.content.includes("checksum"),
        )!;
        expect(topic).toBeDefined();
        expect(topic.sources?.some((source) => source.id === fact.id)).toBe(true);
        expect(documents.documents.some((doc) => doc.path.startsWith("knowledge/state/"))).toBe(
          false,
        );
        const reader = createAdapterContext(actor, f.other.id, randomUUID());
        const read = await readNotebook(
          f.memory,
          f.other.id,
          {
            scope: "current",
            offset: 0,
          },
          reader,
          [],
        );
        if (scope === "shared")
          expect(read.entries?.some((entry) => entry.path === topic.path)).toBe(true);
        else expect(read.entries?.some((entry) => entry.path === topic.path)).toBe(false);
        await f.store.forget(
          { botId: f.bot.id, scope, id: fact.id, expectedRevision: fact.revision },
          ctx,
        );
        const forgotten = await f.memory.read(
          {
            scope: scope === "shared" ? "user" : "bot",
            ...(scope === "isolated" ? { botId: f.bot.id } : {}),
            path: topic.path,
          },
          ctx,
        );
        expect(forgotten.documents[0]?.content ?? "").not.toContain("checksum");
      });
    },
  );

  it("rejects an experience write after its source generation is cleared", async () => {
    const f = await fixture("isolated");
    const ctx = createAdapterContext(actor, f.bot.id, randomUUID());
    await runAsTenant(actor, async () => {
      const source = await readReflectionSource(db.prisma, f.run);
      expect(source).not.toBeNull();
      await db.prisma.thread.update({
        where: { id: f.thread.id },
        data: { historyCompactionGeneration: { increment: 1 } },
      });
      expect(
        await f.store.saveExperience(
          {
            botId: f.bot.id,
            scope: "isolated",
            content: "Late experience",
            segmentKey: "segment",
            runId: f.run.id,
            reflectionSource: source!,
            derivedFrom: [],
            verification: "observed",
          },
          ctx,
        ),
      ).toBeNull();
    });
  });

  it("resumes a long task after four segments and does not resurrect forgotten output on replay", async () => {
    const f = await fixture("isolated");
    const ctx = createAdapterContext(actor, f.bot.id, randomUUID());
    await runAsTenant(actor, async () => {
      await db.prisma.message.update({
        where: { id: f.message.id },
        data: { blocks: [{ kind: "text", text: "Confirmed checksum procedure. ".repeat(5_000) }] },
      });
      await learnRunMemory(f.deps, f.run.id);
      const statePath = `knowledge/state/run-${f.run.id}.json`;
      const first = (await f.memory.read({ scope: "bot", botId: f.bot.id, path: statePath }, ctx))
        .documents[0]!;
      expect(JSON.parse(first.content).completed).toHaveLength(4);
      expect(JSON.parse(first.content).done).not.toBe(true);
      await learnRunMemory(f.deps, f.run.id, { drain: true });
      const completed = (
        await f.memory.read({ scope: "bot", botId: f.bot.id, path: statePath }, ctx)
      ).documents[0]!;
      const progress = JSON.parse(completed.content);
      expect(progress.done).toBe(true);
      expect(progress.completed.length).toBeGreaterThan(4);
      expect(f.calls).toHaveLength(progress.completed.length);
      const fact = (await f.store.list({ botId: f.bot.id, scope: "isolated" }, ctx)).items[0]!;
      await f.store.forget(
        { id: fact.id, botId: f.bot.id, scope: "isolated", expectedRevision: fact.revision },
        ctx,
      );
      await f.memory.remove(
        {
          scope: "bot",
          botId: f.bot.id,
          id: completed.id,
          path: statePath,
          expectedRevision: completed.revision,
        },
        ctx,
      );
      await learnRunMemory(f.deps, f.run.id, { drain: true });
      const replay = await f.store.list(
        { botId: f.bot.id, scope: "isolated", includeHistory: true },
        ctx,
      );
      expect(replay.items.find((item) => item.id === fact.id)?.status).toBe("forgotten");
      expect(replay.items).toHaveLength(progress.completed.length);
    });
  });

  it("keeps unverified observations outside automatic recall and notebooks", async () => {
    const f = await fixture("isolated");
    const ctx = createAdapterContext(actor, f.bot.id, randomUUID());
    await runAsTenant(actor, async () => {
      const runtime = f.deps.runtime;
      f.deps.runtime = {
        ...runtime,
        async *run(...args: Parameters<AgentRuntime["run"]>) {
          for await (const event of runtime.run(...args)) {
            if (event.type === "done" && event.text?.includes('"experiences"')) {
              const output = JSON.parse(event.text);
              for (const experience of output.experiences) experience.verification = "observed";
              yield { ...event, text: JSON.stringify(output) };
            } else yield event;
          }
        },
      };
      await learnRunMemory(f.deps, f.run.id);
      expect((await f.store.list({ botId: f.bot.id, scope: "isolated" }, ctx)).items).toEqual([]);
      const all = await f.store.list(
        { botId: f.bot.id, scope: "isolated", includeHistory: true },
        ctx,
      );
      expect(all.items[0]?.provenance.experience?.verification).toBe("observed");
      await consolidateMemory(f.deps, f.bot.id);
      expect(
        (await readNotebook(f.memory, f.bot.id, { scope: "isolated", offset: 0 }, ctx, [])).entries,
      ).toEqual([]);
    });
  });

  it("checkpoints each consolidation page before a later model failure", async () => {
    const f = await fixture("isolated");
    const ctx = createAdapterContext(actor, f.bot.id, randomUUID());
    await runAsTenant(actor, async () => {
      for (let index = 0; index < 33; index += 1)
        await f.store.save(
          {
            botId: f.bot.id,
            scope: "isolated",
            content: `Export constraint ${index}.`,
            source: { kind: "durable" },
          },
          ctx,
        );
      const runtime = f.deps.runtime;
      let attempts = 0;
      f.deps.runtime = {
        ...runtime,
        async *run(...args: Parameters<AgentRuntime["run"]>) {
          attempts += 1;
          if (attempts === 2) throw new Error("Synthetic second-page failure");
          yield* runtime.run(...args);
        },
      };
      await expect(consolidateMemory(f.deps, f.bot.id)).rejects.toThrow("second-page failure");
      await consolidateMemory(f.deps, f.bot.id);
      expect(attempts).toBe(3);
      const count = f.calls.length;
      await consolidateMemory(f.deps, f.bot.id);
      expect(f.calls).toHaveLength(count);
      expect(
        (await readNotebook(f.memory, f.bot.id, { scope: "isolated", offset: 0 }, ctx, [])).entries,
      ).toHaveLength(2);
    });
  });

  it("defers background model work while its owner has an active task", async () => {
    const f = await fixture("isolated");
    const active = await fixture("isolated");
    await runAsTenant(actor, async () => {
      await db.prisma.run.update({ where: { id: active.run.id }, data: { status: "running" } });
      try {
        await learnRunMemory(f.deps, f.run.id);
        await consolidateMemory(f.deps, f.bot.id);
        expect(f.calls).toEqual([]);
        expect(f.deps.jobs.enqueue).toHaveBeenCalledWith(
          expect.objectContaining({ name: "memory.learn", availableAt: expect.any(Date) }),
        );
        expect(f.deps.jobs.enqueue).toHaveBeenCalledWith(
          expect.objectContaining({ name: "memory.consolidate", availableAt: expect.any(Date) }),
        );
      } finally {
        await db.prisma.run.update({ where: { id: active.run.id }, data: { status: "completed" } });
      }
    });
  });
});
