import type { AdapterContext, MemoryStore } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { experienceSegments, parseExperience } from "./memory-learning.js";
import { memoryTextPage, notebookPromptDocuments, readNotebook } from "./memory-notebook.js";

const context = { signal: new AbortController().signal } as AdapterContext;

describe("memory pages", () => {
  it("reconstructs long Unicode text including escaped markup, without gaps or split characters", () => {
    const original = "中文😀<&>\n".repeat(3_000);
    let offset = 0;
    const parts: string[] = [];
    for (;;) {
      const page = memoryTextPage(original, offset, [], 1_000);
      expect(page.text).not.toContain("\uFFFD");
      parts.push(page.text);
      if (page.nextOffset === null) break;
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(parts.join("")).toBe(original);
    expect(parts.length).toBeGreaterThan(10);
  });

  it("rejects offsets beyond the body and inside a surrogate pair", () => {
    expect(() => memoryTextPage("😀", 1, [])).toThrow("offset");
    expect(() => memoryTextPage("abc", 4, [])).toThrow("offset");
  });

  it("keeps generated details and processing state out of the prompt while retaining navigation", () => {
    const result = notebookPromptDocuments([
      { scope: "bot", path: "MEMORY.md", content: "Standing preference", revision: 1 },
      {
        scope: "bot",
        path: "knowledge/state/run-a.json",
        content: "INTERNAL_CHECKPOINT",
        revision: 1,
      },
      {
        scope: "bot",
        path: "knowledge/topics/0-0.md",
        content: "# Build validation\n\nLONG_PROCEDURE",
        revision: 3,
      },
    ]);
    expect(JSON.stringify(result)).toContain("Build validation");
    expect(JSON.stringify(result)).toContain("knowledge/topics/0-0.md");
    expect(JSON.stringify(result)).not.toContain("LONG_PROCEDURE");
    expect(JSON.stringify(result)).not.toContain("INTERNAL_CHECKPOINT");
  });

  it("browses past the first page and prevents reading a revised topic with a stale citation", async () => {
    const documents = Array.from({ length: 26 }, (_, index) => ({
      id: `doc-${index}`,
      path: `knowledge/topics/topic-${String(index).padStart(2, "0")}.md`,
      content: `# Topic ${index}\n\nMethod ${index}`,
      revision: 2,
    }));
    const memory = {
      read: vi.fn(async (request) => ({
        documents:
          request.scope === "user"
            ? []
            : request.path
              ? documents.filter((doc) => doc.path === request.path)
              : documents,
      })),
    } as unknown as MemoryStore;
    const first = await readNotebook(memory, "bot-a", { scope: "current", offset: 0 }, context, []);
    expect(first.entries).toHaveLength(20);
    expect(first.nextRead).toMatchObject({ offset: 20 });
    const second = await readNotebook(
      memory,
      "bot-a",
      { scope: "current", offset: 20 },
      context,
      [],
    );
    expect(second.entries).toHaveLength(6);
    expect(second.nextRead).toBeNull();
    await expect(
      readNotebook(
        memory,
        "bot-a",
        {
          scope: "isolated",
          path: documents[0]!.path,
          expected_revision: 1,
          offset: 0,
        },
        context,
        [],
      ),
    ).rejects.toThrow("revision changed");
  });

  it("rejects continuation after a source change alters the projected text without a revision", async () => {
    const document = {
      id: "doc",
      path: "knowledge/topics/0-0.md",
      revision: 1,
      content: `# Method\n\n${"Verified steps. ".repeat(1_000)}`,
    };
    const memory = {
      read: vi.fn(async () => ({ documents: [document] })),
    } as unknown as MemoryStore;
    const first = await readNotebook(
      memory,
      "bot",
      { scope: "isolated", path: document.path, expected_revision: 1, offset: 0 },
      context,
      [],
    );
    expect(first.nextRead).toMatchObject({ expected_projection: expect.any(String) });
    document.content = document.content.replace("Verified steps. ", "");
    await expect(readNotebook(memory, "bot", first.nextRead as never, context, [])).rejects.toThrow(
      "sources changed",
    );
  });
});

describe("task experience input and evidence", () => {
  it("covers every byte of a long source including JSON escapes across bounded requests", () => {
    const text = '中文😀"\\\n'.repeat(10_000);
    const segments = experienceSegments([{ id: "source", kind: "tool_result", text }], 8_000);
    expect(segments.length).toBeGreaterThan(10);
    expect(
      segments
        .flat()
        .map((part) => part.text)
        .join(""),
    ).toBe(text);
    for (const segment of segments)
      expect(Buffer.byteLength(JSON.stringify(segment))).toBeLessThanOrEqual(8_002);
  });

  it("accepts an exact tool receipt but rejects invented quotes and unsupported confirmation", () => {
    const evidence = [
      { id: "tool-1", kind: "tool_result" as const, text: "Rows verified: 18; checksum matched." },
    ];
    const entry = {
      topic: "Report verification",
      when: "Publishing this report",
      method: "Check row count and checksum before attaching the result.",
      verification: "tool_verified",
      evidence: [{ id: "tool-1", quote: "Rows verified: 18" }],
    };
    expect(parseExperience(JSON.stringify({ experiences: [entry] }), evidence)).toHaveLength(1);
    expect(() =>
      parseExperience(
        JSON.stringify({
          experiences: [
            {
              ...entry,
              evidence: [{ id: "tool-1", quote: "All tasks succeeded" }],
            },
          ],
        }),
        evidence,
      ),
    ).toThrow("missing evidence");
    expect(() =>
      parseExperience(
        JSON.stringify({
          experiences: [
            {
              ...entry,
              verification: "user_confirmed",
            },
          ],
        }),
        evidence,
      ),
    ).toThrow("User confirmation");
    expect(parseExperience('{"experiences":[]}', evidence)).toEqual([]);
    for (const kind of ["tool_request", "tool_error"] as const)
      expect(() =>
        parseExperience(
          JSON.stringify({ experiences: [entry] }),
          evidence.map((item) => ({ ...item, kind })),
        ),
      ).toThrow("completed tool result");
    expect(
      parseExperience(
        JSON.stringify({ experiences: [{ ...entry, verification: "observed" }] }),
        evidence.map((item) => ({ ...item, kind: "tool_request" as const })),
      ),
    ).toEqual([]);
  });
});
