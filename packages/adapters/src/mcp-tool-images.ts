import type { AgentToolResultContent } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";

/** Independent of the text budget, and shared across all images in one MCP result. */
const MAX_IMAGE_BASE64_BYTES = 1_000_000;
const MODEL_IMAGE_RECEIPT = "__rakazoMcpModelImages";

type McpImageBlock = { type: "image"; data?: unknown; mimeType?: unknown };
type ImagePart = Extract<AgentToolResultContent, { type: "image" }>;
type McpEnvelope = Record<string, unknown> & { content: unknown[] };

function isMcpImageBlock(value: unknown): value is McpImageBlock {
  return value !== null && typeof value === "object" && "type" in value && value.type === "image";
}

function hasMcpImages(value: unknown): value is McpEnvelope {
  return (
    value !== null &&
    typeof value === "object" &&
    "content" in value &&
    Array.isArray(value.content) &&
    value.content.some(isMcpImageBlock)
  );
}

export function mcpToolResultWithoutImages(value: unknown): McpEnvelope | undefined {
  if (!hasMcpImages(value)) return undefined;
  const { [MODEL_IMAGE_RECEIPT]: _internal, content, ...rest } = value;
  return { ...rest, content: content.filter((part) => !isMcpImageBlock(part)) };
}

/** The effect's copy is replayable, but its textual readback and app card have no image bytes. */
export function mcpImageReceiptText(value: unknown): unknown {
  if (
    !value ||
    typeof value !== "object" ||
    !(MODEL_IMAGE_RECEIPT in value) ||
    value[MODEL_IMAGE_RECEIPT] !== true
  )
    return value;
  return mcpToolResultWithoutImages(value) ?? value;
}

/**
 * Keep bounded images in the connector receipt for server-side replay, but not in the copy
 * serialized as text or used for result details. Unusable images become a note, never base64
 * that was clipped, redacted in place, or sent to the model as text.
 */
export function projectMcpToolImages(result: unknown, secrets: readonly string[] = []) {
  if (!hasMcpImages(result)) return undefined;
  const { [MODEL_IMAGE_RECEIPT]: _internal, content, ...rest } = result;
  const images: ImagePart[] = [];
  const omissions = new Set<string>();
  let remaining = MAX_IMAGE_BASE64_BYTES;
  const kept = content.filter((part) => {
    if (!isMcpImageBlock(part)) return true;
    const { data, mimeType } = part;
    let reason: string;
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
      reason = "unsupported image format";
    } else if (typeof data === "string" && data.length > remaining) {
      reason = "the result exceeds the 1 MB encoded image budget";
    } else if (images.length >= ATTACHMENT_MAX_COUNT) {
      reason = `the result exceeds ${ATTACHMENT_MAX_COUNT} images`;
    } else if (
      typeof data !== "string" ||
      !data ||
      Buffer.from(data, "base64").toString("base64") !== data ||
      redactSecrets(data, secrets) !== data
    ) {
      reason = "invalid or redacted image data";
    } else {
      images.push({ type: "image", data, mimeType });
      remaining -= data.length;
      return true;
    }
    omissions.add(reason);
    return false;
  });
  const notices = [...omissions].map((reason) => ({
    type: "text" as const,
    text: `[MCP image omitted: ${reason}.]`,
  }));
  return {
    receipt: {
      content: [...notices, ...kept],
      ...rest,
      ...(images.length > 0 ? { [MODEL_IMAGE_RECEIPT]: true } : {}),
    },
    // Put omission notices ahead of the text that can consume the result budget.
    details: { content: [...notices, ...kept.filter((part) => !isMcpImageBlock(part))], ...rest },
    images,
  };
}
