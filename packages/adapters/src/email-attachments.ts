import { createHash } from "node:crypto";
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  isAllowedAttachmentMimeType,
} from "@rakazo/contracts";
import { messageBlockForArtifact, redactSecrets } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { z } from "zod";
import type { RunContext } from "./run-context.js";
import type { ToolRequest } from "./run-tool-request.js";

export const EmailArtifactIds = z
  .array(z.string().trim().min(1).max(100))
  .max(ATTACHMENT_MAX_COUNT);

const unavailable = "An attachment is no longer available in this chat. Nothing was sent.";
const changed = "An attachment changed. Review the updated email before sending.";
const select = {
  id: true,
  rootArtifactId: true,
  userId: true,
  version: true,
  name: true,
  size: true,
  mimeType: true,
  hash: true,
  storageKey: true,
} as const;
type EmailFile = Prisma.ArtifactGetPayload<{ select: typeof select }>;

/** A draft refers to the newest version of each selected family, only in this owner's direct chat. */
async function emailFiles(
  ctx: RunContext,
  ids: string[],
): Promise<{ error: string } | { files: EmailFile[] }> {
  if (
    ctx.run.userId !== ctx.bot.userId ||
    ctx.thread.groupId ||
    ctx.source.messagingChannelRun ||
    !ctx.deps.artifacts ||
    !ctx.deps.email?.describe().capabilities.attachments
  )
    return { error: "Attachments are unavailable for email in this chat." };
  const scope = { spaceId: ctx.bot.spaceId, botId: ctx.bot.id, groupId: null };
  const originals = await ctx.deps.prisma.artifact.findMany({
    where: { ...scope, userId: ctx.run.userId, id: { in: ids } },
    select,
  });
  const byId = new Map(originals.map((file) => [file.id, file]));
  const roots: string[] = [];
  for (const id of ids) {
    const file = byId.get(id);
    if (!file) return { error: unavailable };
    const root = file.rootArtifactId ?? file.id;
    if (roots.includes(root)) return { error: "Choose each attachment only once." };
    roots.push(root);
  }
  const versions = await ctx.deps.prisma.artifact.findMany({
    where: { ...scope, rootArtifactId: { in: roots } },
    distinct: ["rootArtifactId"],
    orderBy: [{ rootArtifactId: "asc" }, { version: "desc" }],
    select,
  });
  const latest = new Map(versions.map((file) => [file.rootArtifactId, file]));
  const files = ids.map((id, i) => latest.get(roots[i]!) ?? byId.get(id)!);
  if (files.some((file) => file.userId !== ctx.run.userId)) return { error: unavailable };
  const limit = Math.min(ATTACHMENT_MAX_BYTES, ctx.deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES);
  if (
    files.some(
      (file) =>
        !isAllowedAttachmentMimeType(file.mimeType) ||
        !file.name ||
        /[\r\n/\\\0]/.test(file.name) ||
        redactSecrets(file.name, ctx.secrets) !== file.name,
    ) ||
    files.reduce((sum, file) => sum + file.size, 0) > limit
  )
    return {
      error: "These attachments cannot be sent by email. Check their names, types and total size.",
    };
  return { files };
}

/** If v1 was approved after v2 appeared, retire v1 and show a new card for v2, never reusing its grant. */
export async function prepareEmailAttachments(ctx: RunContext, request: ToolRequest) {
  const ids = EmailArtifactIds.safeParse(request.args.artifactIds);
  if (!ids.success) return { error: `Choose between 1 and ${ATTACHMENT_MAX_COUNT} saved files.` };
  const result = await emailFiles(ctx, ids.data);
  if ("error" in result) return result;
  const { files } = result;
  const updated = files.some((file, i) => file.id !== ids.data[i]);
  if (updated && request.nextApprovedTool === "send_email") {
    if (!request.approvedEffectKey) return { error: changed };
    const retired = await ctx.deps.prisma.externalEffect.updateMany({
      where: {
        runId: ctx.runId,
        spaceId: ctx.bot.spaceId,
        kind: "send_email",
        idempotencyKey: request.approvedEffectKey,
        status: "approved",
        run: { status: "running", leaseOwner: ctx.workerId, leaseFence: ctx.fence },
      },
      data: { status: "completed", result: { sent: false, error: changed } },
    });
    if (retired.count !== 1) return { error: "This email approval was already used." };
    request.nextApprovedTool = undefined;
    request.approvedEffectKey = undefined;
  }
  const args = request.args;
  request.args = { ...args, artifactIds: files.map((file) => file.id) };
  request.effectRequest = request.args;
  request.emailFiles = files.map(messageBlockForArtifact);
  request.heldForApproval = true;
  request.fleetSummary = {
    title: updated ? "Review email with updated attachments" : "Send email with attachments?",
    lines: [
      ...files.map((file) => `${file.name} (v${file.version}, ${file.size} bytes)`),
      `To: ${String(args.to ?? "")}`,
      ...(args.cc ? [`Cc: ${String(args.cc)}`] : []),
      ...(args.subject ? [`Subject: ${String(args.subject)}`] : []),
      ...(args.inReplyTo ? [`Reply to: ${String(args.inReplyTo)}`] : []),
      String(args.text ?? ""),
    ],
    onceOnly: true,
  };
}

/** Send the same verified buffer that was read. A later write to a path cannot change it. */
export async function loadApprovedEmailAttachments(ctx: RunContext, ids: string[]) {
  const result = await emailFiles(ctx, ids);
  if ("error" in result) return result;
  const { files } = result;
  if (files.some((file, i) => file.id !== ids[i])) return { error: changed };
  const attachments = [];
  for (const file of files) {
    const raw = await ctx.deps.artifacts!.get(file.storageKey, ctx.context).catch(() => null);
    if (
      !raw ||
      raw.byteLength !== file.size ||
      createHash("sha256").update(raw).digest("hex") !== file.hash
    )
      return { error: unavailable };
    const bytes = Buffer.from(raw);
    if (ctx.secrets.some((secret) => secret.length > 0 && bytes.includes(Buffer.from(secret))))
      return { error: "An attachment contains a secret used in this run. Nothing was sent." };
    attachments.push({ name: file.name, mimeType: file.mimeType, bytes });
  }
  return {
    attachments,
    stored: files.map(({ id: artifactId, name, mimeType, size }) => ({
      artifactId,
      name,
      mimeType,
      size,
    })),
  };
}
