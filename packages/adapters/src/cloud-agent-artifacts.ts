import { createHash } from "node:crypto";
import type { AdapterContext, ArtifactStore, CloudAgentProvider } from "@rakazo/adapter-kit";
import type { CloudAgentArtifactIssue } from "@rakazo/contracts";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
} from "@rakazo/contracts";
import { inferAttachmentMimeType } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

export function cloudAgentArtifactScope(id: string, generation: number) {
  // Stable on recovery, but a previous run knows only its own scope.
  return createHash("sha256")
    .update(`cloud-agent-artifacts:${id}:${generation}`)
    .digest("hex")
    .slice(0, 32);
}

export async function stageCloudAgentArtifacts(
  collect: NonNullable<CloudAgentProvider["collectArtifacts"]>,
  store: ArtifactStore,
  ids: { agentId: string; runId: string; scope: string },
  context: AdapterContext,
  maxUploadSizeBytes = ATTACHMENT_MAX_BYTES,
) {
  const files: {
    name: string;
    mimeType: string;
    size: number;
    hash: string;
    storageKey: string;
  }[] = [];
  let issue: CloudAgentArtifactIssue | undefined;
  try {
    const maxBytes = Math.min(ATTACHMENT_MAX_BYTES, maxUploadSizeBytes);
    const result = await collect(
      { ...ids, maxFiles: ATTACHMENT_MAX_COUNT, maxBytes },
      context,
    );
    issue = result.issue;
    let remaining = maxBytes;
    for (const { name, bytes } of result.files) {
      const size = bytes.byteLength;
      const mimeType = inferAttachmentMimeType(name);
      if (
        !mimeType ||
        name.length > ARTIFACT_NAME_MAX_LENGTH ||
        /[/\\\p{Cc}]/u.test(name) ||
        size === 0 ||
        size > remaining ||
        files.length >= ATTACHMENT_MAX_COUNT
      ) {
        issue ??= "unavailable";
        continue;
      }
      try {
        context.signal.throwIfAborted();
        const stored = await store.put({ name, mimeType, bytes }, context);
        files.push({
          name,
          mimeType,
          size,
          hash: createHash("sha256").update(bytes).digest("hex"),
          storageKey: stored.id,
        });
        remaining -= size;
      } catch {
        issue ??= "unavailable";
        getLogger().warn("cloud agent artifact storage failed");
        if (context.signal.aborted) break;
      }
    }
  } catch {
    // Files are optional; a failed download must not change the remote run's outcome.
    issue ??= "unavailable";
    getLogger().warn("cloud agent artifacts could not be retrieved");
  }
  return {
    files,
    issue,
    async discard() {
      await Promise.all(
        files.map((file) =>
          store.remove(file.storageKey, context).catch(() => {
            getLogger().warn("cloud agent staged artifact cleanup failed");
          }),
        ),
      );
    },
  };
}
