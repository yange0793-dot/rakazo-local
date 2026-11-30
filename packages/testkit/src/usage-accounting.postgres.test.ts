import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { automaticMemoryJob, historyCompactJob, reflectRunJob } from "@rakazo/adapter-kit";
import { ComposioConnector, FakeComposioClient } from "@rakazo/adapters";
import type { AppHandles } from "@rakazo/api/app";
import type { UsageSummary } from "@rakazo/contracts";
import { UsageRecordSchema, UsageSummarySchema } from "@rakazo/contracts";
import { recordUsage, runAsSystem } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { runAutoReviewJudge } from "../../adapters/src/auto-review.js";
import { compactHistory } from "../../adapters/src/history-compaction.js";
import { discardBotIntroRun } from "./discard-bot-intro.js";
import { createTestSpace, testSpaceHeaders } from "./index.js";

import { startModelEmulator } from "./model-emulator.js";
import { asSystem } from "./system-db.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const usage = {
  prompt_tokens: 100,
  completion_tokens: 30,
  total_tokens: 130,
  prompt_tokens_details: { cached_tokens: 40 },
  completion_tokens_details: { reasoning_tokens: 10 },
  cost: 0.00012,
};

function usageRpc(handles: AppHandles, scope: Awaited<ReturnType<typeof createTestSpace>>) {
  return async <T>(procedure: string, input: unknown = {}): Promise<T> => {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...testSpaceHeaders(scope), origin },
      body: JSON.stringify({ json: input }),
    });
    const body = (await response.json()) as { json: T; error?: { message: string } };
    if (response.status >= 400 || body.error)
      throw new Error(`${procedure}: ${body.error?.message ?? response.status}`);
    return body.json;
  };
}

describe.skipIf(!enabled)("persisted Pi usage accounting", () => {
  it("accounts parent, subagent, failed and background calls once and retains spend after clear/delete", async () => {
    let openedCancellation = () => {};
    const cancellationStarted = new Promise<void>((resolve) => {
      openedCancellation = resolve;
    });
    let openedDeletion = () => {};
    const deletionStarted = new Promise<void>((resolve) => {
      openedDeletion = resolve;
    });
    const model = await startModelEmulator({
      steps: [
        {
          expect: () => {},
          response: {
            type: "tool",
            id: "helper-call",
            name: "run_subagent",
            arguments: { name: "helper", task: "Inspect the synthetic fixture." },
          },
          usage,
        },
        { expect: () => {}, response: { type: "text", text: "Fixture inspected." }, usage },
        { expect: () => {}, response: { type: "text", text: "Done." }, usage },
        { expect: () => {}, response: { type: "text", text: "Helper result received." }, usage },
        // The cut reply is continued once; the continuation is cut too, which fails the run.
        { expect: () => {}, response: { type: "disconnect", text: "Partial result." }, usage },
        { expect: () => {}, response: { type: "disconnect", text: " More." }, usage },
        {
          expect: () => {},
          response: { type: "hold", text: "Still working.", onOpen: openedCancellation },
          usage,
        },
        {
          expect: (request) => {
            expect(request.tools ?? []).toHaveLength(0);
          },
          response: {
            type: "text",
            text: '{"decision":"pass","reason":"Synthetic task matches."}',
          },
          usage,
        },
        {
          expect: (request) => {
            expect(request.tools ?? []).toHaveLength(0);
          },
          response: {
            type: "text",
            text: "The helper inspected the fixture; the next request failed.",
          },
          usage,
        },
        {
          expect: () => {},
          response: { type: "hold", text: "Deleting while pending.", onOpen: openedDeletion },
          usage,
        },
      ],
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-usage-fixture-"));
    let stop: (() => Promise<void>) | undefined;
    try {
      const { createApp } = await import("@rakazo/api/app");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,

        webOrigin: origin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        contextStrategy: "current",
        wakeupDriver: "memory",
        composio: new ComposioConnector({ client: new FakeComposioClient() }),
        encryptionKey: "usage-fixture-encryption-key",
      });
      stop = handles.stop;
      const db = asSystem(handles.prisma);
      const scope = await createTestSpace(handles.app, "Usage fixture");
      const rpc = usageRpc(handles, scope);
      await rpc("models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        cacheCapabilities: {
          scope: "connection",
          retentionMode: "short",
          retentionMs: 300000,
          minimumTokens: 1024,
        },
      });
      const bot = await rpc<{ id: string }>("bots/create", {
        name: "Usage fixture",
        title: "",
        description: "",
        instructions: "Complete the synthetic task.",
        notifyOnFinish: false,
      });
      await discardBotIntroRun(handles, scope, bot.id);
      await rpc("bots/update", {
        botId: bot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      const connectedThread = await db.thread.findFirstOrThrow({
        where: { botId: bot.id },
      });
      expect(
        await runAsSystem("background job run.continue", () =>
          handles.executor.resolveModel({
            userId: connectedThread.userId,
            spaceId: connectedThread.spaceId,
            botId: bot.id,
          }),
        ),
      ).toMatchObject({
        cacheCapabilities: {
          scope: "connection",
          retentionMode: "short",
          retentionMs: 300000,
          minimumTokens: 1024,
        },
      });
      const first = await rpc<{ runId: string }>("threads/send", {
        botId: bot.id,
        text: "Inspect the fixture using one helper.",
      });
      await expect
        .poll(async () => (await db.run.findUnique({ where: { id: first.runId } }))?.status, {
          timeout: 15000,
          interval: 100,
        })
        .toBe("completed");
      await expect
        .poll(
          async () =>
            db.run.count({
              where: { botId: bot.id, trigger: "helper_result", status: "completed" },
            }),
          { timeout: 15000, interval: 100 },
        )
        .toBe(1);
      const failed = await rpc<{ runId: string }>("threads/send", {
        botId: bot.id,
        text: "Inspect the failure fixture.",
      });
      await expect
        .poll(async () => (await db.run.findUnique({ where: { id: failed.runId } }))?.status, {
          timeout: 15000,
          interval: 100,
        })
        .toBe("failed");
      const cancelled = await rpc<{ runId: string }>("threads/send", {
        botId: bot.id,
        text: "Inspect the cancellation fixture.",
      });
      await cancellationStarted;
      await rpc("threads/stop", { botId: bot.id });
      // The API marks durable cancellation; production workers may learn it at lease renewal.
      // Abort explicitly here to deterministically exercise the producer-side accounting boundary.
      await handles.runtime.abort(cancelled.runId);
      await expect
        .poll(async () => db.usageRecord.count({ where: { parentRunId: cancelled.runId } }), {
          timeout: 15000,
          interval: 100,
        })
        .toBe(1);
      expect((await db.run.findUnique({ where: { id: cancelled.runId } }))?.status).toBe(
        "cancelled",
      );
      const thread = await db.thread.findFirstOrThrow({ where: { botId: bot.id } });
      const review = await runAutoReviewJudge({
        runtime: handles.runtime,
        checker: { provider: model.model.provider, model: model.model.id },
        baseUrl: model.baseUrl,
        allowPrivateEndpoint: true,
        contextWindow: 32768,
        maxTokens: 4096,
        prompt: "Review the synthetic fixture.",
        runId: first.runId,
        spaceId: thread.spaceId,
        userId: thread.userId,
        botId: bot.id,
        threadId: thread.id,
        onUsage: (event) =>
          recordUsage(db, event, {
            spaceId: thread.spaceId,
            userId: thread.userId,
            botId: bot.id,
            runId: first.runId,
            parentRunId: first.runId,
            operationKind: "setup",
            operationId: `auto-review:${first.runId}`,
          }),
      });
      expect(review.decision).toBe("pass");
      await runAsSystem("background job history.compact", () =>
        compactHistory(
          {
            prisma: handles.prisma,
            runtime: handles.runtime,
            jobs: handles.jobs,
            memoryProviders: { resolve: async () => null },
            resolveModel: async (scope) => handles.executor.resolveModel(scope),
          },
          thread.id,
        ),
      );
      const rows = await db.usageRecord.findMany({
        where: { botId: bot.id },
        orderBy: { createdAt: "asc" },
      });
      expect(rows).toHaveLength(9);
      expect(new Set(rows.map((row) => row.callId)).size).toBe(9);
      const delivered = rows[0]!;
      const replayEvent = {
        type: "usage" as const,
        provider: delivered.provider,
        model: delivered.model,
        callId: delivered.callId!,
        inputTokens: delivered.inputTokens,
        outputTokens: delivered.outputTokens,
      };
      await Promise.all(
        [1, 2].map(() =>
          recordUsage(db, replayEvent, {
            spaceId: delivered.spaceId,
            userId: delivered.userId,
            botId: bot.id,
            runId: first.runId,
            parentRunId: first.runId,
          }),
        ),
      );
      expect(await db.usageRecord.count({ where: { botId: bot.id } })).toBe(9);
      const summary = await rpc<UsageSummary>("usage/summary");
      expect(summary).toMatchObject({ totalTokens: 1170, modelCalls: 9, runs: 5 });
      expect(summary.costUsd).toBeCloseTo(0.00108);
      expect(summary.models).toHaveLength(1);
      expect(summary.models?.[0]).toMatchObject({
        model: delivered.model,
        modelCalls: 9,
        totalTokens: 1170,
      });
      expect(summary.models?.[0]?.costUsd).toBeCloseTo(0.00108);
      // A call without a price makes its model's cost and the overall cost unknown, not zero.
      const unpriced = await db.usageRecord.create({
        data: {
          spaceId: delivered.spaceId,
          userId: delivered.userId,
          provider: "unpriced-provider",
          model: "unpriced-model",
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
        },
      });
      const mixed = await rpc<UsageSummary>("usage/summary");
      expect(mixed).toMatchObject({ totalTokens: 1172, modelCalls: 10, runs: 5, costUsd: null });
      expect(
        mixed.models?.map(({ model, modelCalls, totalTokens }) => [model, modelCalls, totalTokens]),
      ).toEqual([
        [delivered.model, 9, 1170],
        ["unpriced-model", 1, 2],
      ]);
      expect(mixed.models?.[0]?.costUsd).toBeCloseTo(0.00108);
      expect(mixed.models?.[1]?.costUsd).toBeNull();
      await db.usageRecord.delete({ where: { id: unpriced.id } });
      for (const row of rows)
        expect(row).toMatchObject({
          inputTokens: 60,
          outputTokens: 30,
          cacheReadTokens: 40,
          cacheWriteTokens: null,
          reasoningTokens: 10,
          totalTokens: 130,
          costUsd: 0.00012,
          costSource: "provider-reported",
        });
      expect(rows.filter((row) => row.operationKind === "answer")).toHaveLength(7);
      const helper = await db.run.findFirstOrThrow({
        where: { botId: bot.id, trigger: "helper" },
      });
      expect(rows.find((row) => row.runId === helper.id)).toMatchObject({
        parentRunId: helper.id,
        operationKind: "answer",
      });
      expect(rows.find((row) => row.operationKind === "compaction")).toMatchObject({
        runId: null,
        parentRunId: null,
      });
      await rpc("threads/clear", { botId: bot.id });
      expect(await db.usageRecord.count({ where: { botId: bot.id } })).toBe(9);
      const deletedWhilePending = await rpc<{ runId: string }>("threads/send", {
        botId: bot.id,
        text: "Inspect the deletion fixture.",
      });
      await deletionStarted;
      await rpc("bots/remove", { botId: bot.id, deleteMemories: false });
      await handles.runtime.abort(deletedWhilePending.runId);
      await expect
        .poll(
          async () => db.usageRecord.count({ where: { parentRunId: deletedWhilePending.runId } }),
          { timeout: 15000, interval: 100 },
        )
        .toBe(1);
      model.assertComplete();
      const retained = await db.usageRecord.findMany({ where: { botId: bot.id } });
      expect(retained).toHaveLength(10);
      expect(retained.find((row) => row.parentRunId === deletedWhilePending.runId)).toMatchObject({
        inputTokens: 60,
        cacheReadTokens: 40,
        outputTokens: 30,
        costUsd: 0.00012,
        runId: deletedWhilePending.runId,
      });
      expect(retained.filter((row) => row.parentRunId === first.runId)).toHaveLength(3);
      expect(retained.filter((row) => row.parentRunId === helper.id)).toHaveLength(1);
      expect(retained.every((row) => row.runId === row.parentRunId)).toBe(true);
    } finally {
      await stop?.();
      await model.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 45000);

  it("separates extraction, history summaries, and reflection in persisted usage and RPCs", async () => {
    vi.stubEnv("SELF_EVOLUTION", "on");
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-usage-purposes-"));
    const scriptPath = path.join(dataDir, "extractor.cjs");
    const pythonPath = path.join(dataDir, "extractor");
    const extract = (source: string) => [
      {
        expect: (request: { messages: Array<{ content?: unknown }> }) =>
          expect(request.messages.at(-1)?.content).toBe(source),
        response: { type: "text" as const, text: "Candidate collected." },
        usage,
      },
      {
        expect: (request: { tools?: Array<{ function: { name: string } }> }) =>
          expect(request.tools?.map((tool) => tool.function.name)).toEqual([
            "judge_memory_support",
          ]),
        response: {
          type: "tool" as const,
          id: "support",
          name: "judge_memory_support",
          arguments: { decisions: [{ index: 0, supported: true }] },
        },
        usage,
      },
    ];
    const firstSource = "I prefer dark mode.";
    const secondSource = "I prefer metric units.";
    const summaryText = "The user prefers dark mode.";
    const model = await startModelEmulator({
      steps: [
        { expect: () => {}, response: { type: "text", text: "Noted." }, usage },
        ...extract(firstSource),
        {
          expect: (request) => expect(request.tools ?? []).toHaveLength(0),
          response: { type: "text", text: summaryText },
          usage,
        },
        {
          expect: (request) => expect(request.tools ?? []).toHaveLength(0),
          response: { type: "text", text: '{"skip":true}' },
          usage,
        },
        { expect: () => {}, response: { type: "text", text: "Noted." }, usage },
        ...extract(secondSource),
      ],
    });
    let stop: (() => Promise<void>) | undefined;
    try {
      // A deterministic JSONL child keeps the product extractor bridge and its semantic
      // support call real without requiring a particular Python or LangMem installation.
      await writeFile(pythonPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$2"\n`, {
        mode: 0o755,
      });
      await writeFile(
        scriptPath,
        `const lines = require("node:readline").createInterface({ input: process.stdin });
let source;
lines.on("line", (line) => {
  const event = JSON.parse(line);
  if (event.type === "extract") {
    source = event.request.messages.find((message) => message.role === "user" && message.isNew);
    console.log(JSON.stringify({type: "completion", id: "extract", request: {
      messages: [{ role: "user", content: source.content }], tools: []
    }}));
  } else if (event.type === "completion_result") {
    console.log(JSON.stringify({type: "result", changes: [{
      content: source.content, sourceMessageId: source.id, sourceQuote: source.content,
      category: "preference"
    }]}));
    lines.close();
  }
});`,
      );
      const { createApp } = await import("@rakazo/api/app");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        webOrigin: origin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        contextStrategy: "current",
        wakeupDriver: "memory",
        memoryExtractorPython: pythonPath,
        memoryExtractorScript: scriptPath,
        encryptionKey: "usage-fixture-encryption-key",
      });
      stop = handles.stop;
      const db = asSystem(handles.prisma);
      const scope = await createTestSpace(handles.app, "Usage purposes fixture");
      const rpc = usageRpc(handles, scope);
      await rpc("models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
      });
      const bot = await rpc<{ id: string }>("bots/create", {
        name: "Usage purposes fixture",
        title: "",
        description: "",
        instructions: "Acknowledge the synthetic preference.",
        notifyOnFinish: false,
      });
      await discardBotIntroRun(handles, scope, bot.id);
      await rpc("bots/update", {
        botId: bot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      const thread = await db.thread.findFirstOrThrow({ where: { botId: bot.id } });
      const { id: threadId, spaceId, userId } = thread;
      const legacy = await db.usageRecord.create({
        data: {
          spaceId,
          userId,
          provider: model.model.provider,
          model: model.model.id,
          inputTokens: 5,
          outputTokens: 2,
          totalTokens: 7,
          operationId: "memory.extract:legacy",
          operationKind: "compaction",
        },
      });
      const turn = async (text: string) => {
        const { runId } = await rpc<{ runId: string }>("threads/send", { botId: bot.id, text });
        await handles.awaitIdle!();
        expect(await db.run.findUnique({ where: { id: runId } })).toMatchObject({
          status: "completed",
        });
        return runId;
      };
      const job = async (input: Parameters<typeof handles.jobs.enqueue>[0]) => {
        await handles.jobs.enqueue(input);
        await handles.awaitIdle!();
      };
      const firstRunId = await turn(firstSource);
      // The ordinary turn created the pending pointer; make the queued job due now.
      expect(await db.memoryArchiveProgress.findUnique({ where: { threadId } })).toMatchObject({
        pending: true,
      });
      await job(automaticMemoryJob(threadId, bot.id, userId, new Date()));
      await job(historyCompactJob(threadId, userId));
      expect(await db.thread.findUnique({ where: { id: threadId } })).toMatchObject({
        historyCompactionSummary: summaryText,
      });
      await job(reflectRunJob(firstRunId));
      await turn(secondSource);
      await rpc("threads/clear", { botId: bot.id });
      model.assertComplete();
      // The fixture has no remote index. Its outbox may remain pending; the facts are durable.
      expect(handles.backgroundFailures?.().filter(({ name }) => name !== "memory.sync")).toEqual(
        [],
      );
      const facts = await db.semanticFact.findMany({
        where: { spaceId, status: "active" },
        select: { content: true },
      });
      expect(facts.map(({ content }) => content).sort()).toEqual([firstSource, secondSource]);

      const rows = UsageRecordSchema.array().parse(await rpc("usage/list"));
      const purposeByOperation = (operationId: string) =>
        rows.filter((row) => row.operationId === operationId).map((row) => row.operationKind);
      for (const operationId of [`memory.extract:${threadId}`, `thread-archive:${threadId}`]) {
        expect(purposeByOperation(operationId)).toEqual(["memory-extraction"]);
        expect(
          rows.filter((row) => row.operationId?.startsWith(`${operationId}:memory-support:`)),
        ).toEqual([expect.objectContaining({ operationKind: "memory-extraction" })]);
      }
      expect(purposeByOperation(`reflect:${firstRunId}`)).toEqual(["learning"]);
      expect(rows.filter((row) => row.operationId?.startsWith(`compact:${threadId}:`))).toEqual([
        expect.objectContaining({ operationKind: "compaction", totalTokens: 130 }),
      ]);
      expect(rows).toHaveLength(9);
      expect(new Set(rows.flatMap((row) => (row.callId ? [row.callId] : []))).size).toBe(8);
      expect(rows.find((row) => row.id === legacy.id)).toMatchObject({
        operationId: legacy.operationId,
        operationKind: "compaction",
        totalTokens: 7,
        costUsd: null,
      });

      const summary = UsageSummarySchema.parse(await rpc("usage/summary"));
      expect(summary).toMatchObject({ modelCalls: 9, totalTokens: 1047, runs: 2, costUsd: null });
      expect(summary.operations).toEqual([
        expect.objectContaining({ operationKind: "answer", modelCalls: 2, totalTokens: 260 }),
        expect.objectContaining({
          operationKind: "compaction",
          modelCalls: 2,
          totalTokens: 137,
          costUsd: null,
        }),
        expect.objectContaining({ operationKind: "learning", modelCalls: 1, totalTokens: 130 }),
        expect.objectContaining({
          operationKind: "memory-extraction",
          modelCalls: 4,
          totalTokens: 520,
        }),
      ]);
      expect(
        summary.operations?.find((row) => row.operationKind === "memory-extraction")?.costUsd,
      ).toBeCloseTo(0.00048);
    } finally {
      vi.unstubAllEnvs();
      await stop?.();
      await model.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 45000);
});
