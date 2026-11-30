import { CloudAgentArtifactIssue, MessageBlock } from "@rakazo/contracts";

type CloudAgentBlock = Extract<MessageBlock, { kind: "cloud_agent" }>;
type AttachmentBlock = Extract<MessageBlock, { kind: "image" | "file" }>;

export function cloudAgentHttpsUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? value : undefined;
  } catch {
    return undefined;
  }
}

export function cloudAgentBlockFromPayload(payload: Record<string, unknown>): CloudAgentBlock {
  const status = payload.status;
  const issue = CloudAgentArtifactIssue.safeParse(payload.artifactIssue);
  return {
    kind: "cloud_agent",
    agentId: String(payload.agentId ?? ""),
    title: String(payload.title ?? "Cloud agent"),
    status:
      status === "finished" || status === "failed" || status === "cancelled" || status === "expired"
        ? status
        : "running",
    url: cloudAgentHttpsUrl(String(payload.url ?? "")) ?? "",
    ...(payload.branch ? { branch: String(payload.branch) } : {}),
    ...(cloudAgentHttpsUrl(String(payload.prUrl ?? "")) ? { prUrl: String(payload.prUrl) } : {}),
    ...(payload.latestRunId ? { latestRunId: String(payload.latestRunId) } : {}),
    ...(issue.success ? { artifactIssue: issue.data } : {}),
  };
}

export function cloudAgentAttachmentsFromPayload(value: unknown): AttachmentBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const parsed = MessageBlock.safeParse(candidate);
    if (!parsed.success) return [];
    const block = parsed.data;
    return block.kind === "file" || (block.kind === "image" && block.artifactId) ? [block] : [];
  });
}

/** Settles this card and adds ordinary, durable chat attachments only once. */
export function updateCloudAgentBlocks(
  blocks: readonly MessageBlock[],
  snapshot: CloudAgentBlock,
  attachments: readonly AttachmentBlock[],
): MessageBlock[] {
  if (!blocks.some((block) => block.kind === "cloud_agent" && block.agentId === snapshot.agentId))
    return [...blocks];
  const seen = new Set(
    blocks.flatMap((block) =>
      block.kind === "image" || block.kind === "file" ? [block.artifactId] : [],
    ),
  );
  const next = blocks.map((block) =>
    block.kind === "cloud_agent" && block.agentId === snapshot.agentId ? snapshot : block,
  );
  for (const block of attachments) {
    if (seen.has(block.artifactId)) continue;
    seen.add(block.artifactId);
    next.push(block);
  }
  return next;
}
