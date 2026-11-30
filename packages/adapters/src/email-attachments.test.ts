import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadApprovedEmailAttachments } from "./email-attachments.js";

const original = Buffer.from("month,total\n10,15\n");
const owner = "file-owner";
const file = {
  id: "file-1",
  rootArtifactId: null,
  version: 1,
  userId: owner,
  name: "report.csv",
  size: original.length,
  mimeType: "text/csv",
  storageKey: "file-key",
  hash: createHash("sha256").update(original).digest("hex"),
};
function fixture(options: { newerOwner?: string; bytes?: Buffer; secrets?: string[] } = {}) {
  const get = vi.fn(async () => options.bytes ?? original);
  const findMany = vi
    .fn()
    .mockResolvedValueOnce([file])
    .mockResolvedValueOnce(
      options.newerOwner
        ? [
            {
              ...file,
              id: "file-2",
              rootArtifactId: file.id,
              version: 2,
              userId: options.newerOwner,
            },
          ]
        : [],
    );
  const ctx = {
    deps: {
      artifacts: { get },
      email: { describe: () => ({ capabilities: { attachments: true } }) },
      prisma: { artifact: { findMany } },
    },
    bot: { id: "bot", spaceId: "space", userId: owner },
    run: { userId: owner },
    thread: { groupId: null },
    source: {},
    secrets: options.secrets ?? [],
    context: {},
  };
  return { read: () => loadApprovedEmailAttachments(ctx as never, [file.id]), get, findMany };
}
describe("reviewed email file bytes", () => {
  it("neither exposes nor reads a different member's replacement", async () => {
    const f = fixture({ newerOwner: "another-member" });
    expect(await f.read()).toEqual({ error: expect.stringContaining("no longer available") });
    expect(f.findMany.mock.calls[0]?.[0].where).toMatchObject({
      spaceId: "space",
      botId: "bot",
      groupId: null,
      userId: owner,
    });
    expect(f.get).not.toHaveBeenCalled();
  });
  it("refuses an equal-sized file when its stored bytes do not match the approved version", async () => {
    expect(await fixture({ bytes: Buffer.from("month,total\n10,99\n") }).read()).toEqual({
      error: expect.stringContaining("no longer available"),
    });
  });
  it("refuses files that contain a secret used in this run", async () => {
    expect(await fixture({ secrets: ["total\n10"] }).read()).toEqual({
      error: expect.stringContaining("contains a secret"),
    });
  });
});
