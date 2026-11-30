import type { BrowserActionDescription } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "./run-context.js";
import type { ToolRequest } from "./run-tool-request.js";
import { prepareToolRequest } from "./run-tool-request.js";
import { applyExecutionDirective, selfExecutionRefusal } from "./run-tool-request-scope.js";
import { refusalCode } from "./tool-refusal.js";

function ownBotUpdateCall() {
  const ctx = {
    deps: {
      prisma: {
        bot: {
          findUnique: async () => ({
            fleetManagement: true,
            modelProvider: "openrouter",
            modelId: "current-model",
          }),
          findUniqueOrThrow: async () => ({ instructions: "" }),
        },
      },
    },
    run: { trigger: "user", threadId: "thread-1" },
    bot: { id: "bot-1" },
    source: { ownerStartedRun: true },
    state: { tainted: true, earlierAttempt: Promise.resolve(false) },
    trust: {
      loadAutoReviewPreference: async () => ({ mode: "auto" }),
      receivedOutsideMessage: async () => false,
    },
    secrets: [],
  };
  const request: ToolRequest = {
    name: "update_bot",
    args: { model: "test-model" },
    executionId: JSON.stringify(["pi-tool", "main", "call-1"]),
    connectorCall: {
      tool: "update_bot",
      args: { model: "test-model" },
      executionId: JSON.stringify(["pi-tool", "main", "call-1"]),
      route: undefined,
    },
    effectRequest: { model: "test-model" },
    resolvedTool: undefined,
    catalogRemapped: false,
    nextApprovedTool: undefined,
    approvedEffectKey: undefined,
    replayEffectToolName: "update_bot",
    fleetSummary: undefined,
    heldForApproval: false,
    purchase: undefined,
    cardUse: undefined,
  };
  return { ctx, request: () => structuredClone(request) };
}

describe("prepareToolRequest: update_bot owner settings after outside content", () => {
  it("refuses once, then ends the turn instead of repeating the refusal", async () => {
    const { ctx, request } = ownBotUpdateCall();
    await expect(prepareToolRequest(ctx as never, request())).resolves.toEqual({
      error: expect.stringContaining("outside content"),
    });
    const repeat = await prepareToolRequest(ctx as never, request());
    expect(repeat).toMatchObject({
      kind: "agent_tool_result",
      terminate: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining("Settings"),
        },
      ],
    });
    expect(JSON.stringify(repeat)).not.toContain("outside content");
  });

  it("keeps preparing the change while the run is untainted", async () => {
    const { ctx, request } = ownBotUpdateCall();
    ctx.state.tainted = false;
    for (let index = 0; index < 3; index += 1) {
      await expect(prepareToolRequest(ctx as never, request())).resolves.toBeUndefined();
    }
  });
});

describe("private task tools after shared-channel messages", () => {
  it.each([
    "schedule_create",
    "schedule_list",
    "schedule_update",
    "schedule_cancel",
    "skill_read",
    "skill_create",
    "skill_update",
    "skill_delete",
  ])("refuses %s for original and claimed shared-channel messages", async (name) => {
    for (const originalChannel of [true, false]) {
      const ctx = {
        deps: {
          prisma: { steeringMessage: { findFirst: vi.fn(async () => ({ id: "claimed" })) } },
        },
        run: {},
        bot: {},
        runId: "run-1",
        source: { messagingChannelRun: originalChannel },
      };
      const request = { name, args: {}, executionId: "call-1" } as ToolRequest;
      await expect(prepareToolRequest(ctx as never, request)).resolves.toEqual({
        error: "This tool is unavailable after a shared-channel message.",
      });
    }
  });

  it.each(["user", "bot_message", "webhook"])(
    "keeps %s task tools available without a channel message",
    async (trigger) => {
      const ctx = {
        deps: { prisma: { steeringMessage: { findFirst: async () => null } } },
        run: { trigger },
        bot: {},
        runId: "run-1",
        source: { messagingChannelRun: false },
      };
      for (const name of ["schedule_update", "skill_read"]) {
        await expect(
          prepareToolRequest(
            ctx as never,
            { name, args: {}, executionId: "call-1" } as ToolRequest,
          ),
        ).resolves.toBeUndefined();
      }
    },
  );
});

function executionScopeFixture() {
  const describeAction = vi.fn<() => BrowserActionDescription | undefined>();
  const ctx = {
    deps: {},
    run: {},
    bot: { id: "self" },
    state: {},
    providers: { browser: { describeAction } },
    computer: { lazy: { ready: { id: "computer" } }, stored: {} },
    context: {},
  } as unknown as RunContext;
  const prepare = (name: string, args = {}, nextApprovedTool?: string) =>
    prepareToolRequest(ctx, { name, args, executionId: "call", nextApprovedTool } as ToolRequest);
  return { ctx, describeAction, prepare };
}

describe("preparing tools for explicitly self-executed turns", () => {
  it.each(["我要你自己做，别派出去了", "我就要你自己在 rakazo 这里做，你之前那个版本怎么做的？"])(
    "refuses delegation before execution: %s",
    async (message) => {
      const { ctx, prepare } = executionScopeFixture();
      applyExecutionDirective(ctx, message);
      for (const name of [
        "run_subagent",
        "spawn_bot",
        "message_bot",
        "handoff_to_bot",
        "message_agent",
        "cloud_agent_launch",
        "cloud_agent_reply",
      ]) {
        const result = await prepare(name);
        expect(refusalCode(result)).toBe("user_requested_self_execution");
      }
      const replay = await prepare("cloud_agent_launch", {}, "cloud_agent_launch");
      expect(refusalCode(replay)).toBe("user_requested_self_execution");
      expect(refusalCode(await prepare("ticket_update", { ownerBotId: "peer" }))).toBe(
        "user_requested_self_execution",
      );
      await expect(prepare("ticket_create", { ownerBotId: "self" })).resolves.toBeUndefined();
      await expect(prepare("cloud_agent_status")).resolves.toBeUndefined();
      await expect(prepare("web_fetch")).resolves.toBeUndefined();
      await expect(prepare("browser_navigate")).resolves.toBeUndefined();
    },
  );

  it("keeps scope within the attempt and lets a later explicit user instruction change it", async () => {
    const { ctx, prepare } = executionScopeFixture();
    applyExecutionDirective(ctx, "你自己做过这个页面吗？上次我说“我要你自己做，别派出去了”。");
    await expect(prepare("run_subagent")).resolves.toBeUndefined();

    applyExecutionDirective(ctx, "我要你自己做，别派出去了");
    applyExecutionDirective(ctx, "交给用户决定是否公开。");
    applyExecutionDirective(ctx, "现在可以派给别人吗？");
    expect(refusalCode(await prepare("run_subagent"))).toBe("user_requested_self_execution");
    await expect(executionScopeFixture().prepare("run_subagent")).resolves.toBeUndefined();

    applyExecutionDirective(ctx, "现在可以派给研究员做。");
    await expect(prepare("run_subagent")).resolves.toBeUndefined();
  });

  it("only blocks the observed assistant composer, not ordinary websites or reading the chat", async () => {
    const { ctx, describeAction, prepare } = executionScopeFixture();
    const steps = [{ kind: "click" as const, role: "button", name: "Send message" }];
    const args = { actions: [{ kind: "click", ref: "send", label: "Not a chat" }] };
    applyExecutionDirective(ctx, "我要你自己做，别派出去了。");
    describeAction.mockReturnValue({ url: "https://example.test/contact", steps });
    expect(selfExecutionRefusal(ctx, "browser_act", args)).toBeUndefined();
    describeAction.mockReturnValue({ url: "https://gemini.google.com/app/test", steps });
    expect(refusalCode(await prepare("browser_act", args))).toBe("user_requested_self_execution");
    await expect(prepare("browser_snapshot", { view: "reply" })).resolves.toBeUndefined();
  });
});
