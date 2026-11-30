import type { AgentToolExecutionResult } from "@rakazo/adapter-kit";
import { containsSecret, redactSecrets } from "@rakazo/core";
import type { ToolHandlers } from "./run-tool-gate.js";
import { reachablePage } from "./run-tools-pages.js";
import { PAGE_PREVIEW_VIEWPORTS, renderSavedPagePreview } from "./saved-page-preview.js";

export const pagePreviewTools: ToolHandlers = {
  async preview_page(ctx, call) {
    const { pageId, version, controlLabel, viewport = "desktop" } = call.args;
    if (
      typeof pageId !== "string" ||
      !pageId.trim() ||
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 1 ||
      version > 2_147_483_647 ||
      (viewport !== "desktop" && viewport !== "mobile") ||
      (controlLabel !== undefined &&
        (typeof controlLabel !== "string" || !controlLabel.trim() || controlLabel.length > 160))
    ) {
      return call.finish({
        error:
          "Send a pageId and saved version; optionally specify desktop or mobile and a button name.",
        verification: "not_verified",
      });
    }
    const page = await ctx.deps.prisma.page.findFirst({
      where: reachablePage(ctx, pageId),
      select: { versions: { where: { version }, select: { code: true } } },
    });
    const saved = page?.versions[0];
    if (!saved) {
      return call.finish({
        error: "No saved version with that pageId and version belongs to this bot or chat.",
        verification: "not_verified",
      });
    }
    if (containsSecret([saved.code], ctx.secrets)) {
      return call.finish({
        error: "This saved page contains a secret value and was not rendered.",
        verification: "not_verified",
      });
    }
    const rendered = await renderSavedPagePreview({
      code: saved.code,
      viewport,
      controlLabel,
      signal: ctx.context.signal,
    });
    if ("error" in rendered) {
      return call.finish({
        error: redactSecrets(rendered.error, ctx.secrets),
        verification: "not_verified",
        pageId,
        version,
      });
    }
    const details = {
      pageId,
      version,
      viewport,
      ...PAGE_PREVIEW_VIEWPORTS[viewport],
      rendered: true,
      visualEvidence: "screenshot",
      visibleText: redactSecrets(rendered.visibleText, ctx.secrets),
      ...(rendered.control
        ? {
            control: {
              ...rendered.control,
              label: redactSecrets(rendered.control.label, ctx.secrets),
            },
          }
        : {}),
    };
    const result: AgentToolExecutionResult = {
      kind: "agent_tool_result",
      details,
      content: [
        { type: "text", text: JSON.stringify(details) },
        { type: "image", mimeType: "image/jpeg", data: rendered.image },
      ],
    };
    return call.finish(result);
  },
};
