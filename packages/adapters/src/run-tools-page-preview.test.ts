import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "./run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { pagePreviewTools } from "./run-tools-page-preview.js";
import { renderSavedPagePreview } from "./saved-page-preview.js";

vi.mock("./saved-page-preview.js", async (original) => ({
  ...(await original<typeof import("./saved-page-preview.js")>()),
  renderSavedPagePreview: vi.fn(),
}));

function context(code?: string, secrets: string[] = []) {
  const findFirst = vi.fn().mockResolvedValue(code === undefined ? null : { versions: [{ code }] });
  const ctx = {
    deps: { prisma: { page: { findFirst } } },
    run: { userId: "owner", spaceId: "space" },
    bot: { id: "bot" },
    thread: { groupId: "group" },
    context: { signal: new AbortController().signal },
    secrets,
  } as unknown as RunContext;
  return { ctx, findFirst };
}

function call(args: Record<string, unknown>) {
  return { args, finish: async (value: unknown) => value } as ToolCall;
}

describe("preview_page", () => {
  it("renders exactly the reachable saved version, as a native image and bounded text", async () => {
    const { ctx, findFirst } = context("compiled version two");
    vi.mocked(renderSavedPagePreview).mockResolvedValueOnce({
      image: "/9j/2Q==",
      visibleText: "On",
      control: { label: "Toggle", clicked: true, visibleTextChanged: true },
    });
    const result = await pagePreviewTools.preview_page!(
      ctx,
      call({ pageId: "page", version: 2, viewport: "mobile", controlLabel: "Toggle" }),
    );
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: "page",
        userId: "owner",
        spaceId: "space",
        OR: [{ botId: "bot" }, { groupId: "group" }],
      },
      select: { versions: { where: { version: 2 }, select: { code: true } } },
    });
    expect(renderSavedPagePreview).toHaveBeenLastCalledWith({
      code: "compiled version two",
      viewport: "mobile",
      controlLabel: "Toggle",
      signal: ctx.context.signal,
    });
    expect(result).toMatchObject({
      kind: "agent_tool_result",
      details: {
        pageId: "page",
        version: 2,
        rendered: true,
        visualEvidence: "screenshot",
        visibleText: "On",
        width: 390,
        height: 844,
      },
      content: [
        { type: "text", text: expect.not.stringContaining("/9j/2Q==") },
        { type: "image", mimeType: "image/jpeg", data: "/9j/2Q==" },
      ],
    });
  });

  it("does not render missing, invalid, or secret-bearing pages", async () => {
    vi.mocked(renderSavedPagePreview).mockClear();
    const missing = context();
    const secret = context("read('private-example-value')", ["private-example-value"]);
    for (const [ctx, version] of [
      [missing.ctx, 2],
      [missing.ctx, 2_147_483_648],
      [secret.ctx, 2],
    ] as const) {
      expect(
        await pagePreviewTools.preview_page!(ctx, call({ pageId: "page", version })),
      ).toMatchObject({
        verification: "not_verified",
        error: expect.any(String),
      });
    }
    expect(renderSavedPagePreview).not.toHaveBeenCalled();
  });

  it("does not report verification when the renderer failed", async () => {
    const { ctx } = context("compiled");
    vi.mocked(renderSavedPagePreview).mockResolvedValueOnce({ error: "The preview timed out." });
    expect(await pagePreviewTools.preview_page!(ctx, call({ pageId: "page", version: 1 }))).toEqual(
      {
        error: "The preview timed out.",
        verification: "not_verified",
        pageId: "page",
        version: 1,
      },
    );
  });
});
