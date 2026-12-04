import type { AdapterContext, MemoryStore } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { buildMemoryReadPrompt } from "./memory-context.js";
import { experienceSegments, parseExperience } from "./memory-learning.js";
import {
  MEMORY_HANDBOOK_PATH,
  memoryTextPage,
  notebookPromptDocuments,
  readNotebook,
} from "./memory-notebook.js";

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
    const first = await readNotebook(
      memory,
      "bot-a",
      { scope: "current", offset: 0, max_output_tokens: 1_500 },
      context,
      [],
    );
    expect(first.entries!.length).toBeGreaterThan(0);
    expect(first.entries!.length).toBeLessThan(26);
    expect(first.nextRead).toMatchObject({ offset: first.entries!.length });
    const second = await readNotebook(
      memory,
      "bot-a",
      { ...first.nextRead!, max_output_tokens: 10_000 } as never,
      context,
      [],
    );
    expect(first.entries!.length + second.entries!.length).toBe(26);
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
      content: `# Method\n\n${"Verified steps. ".repeat(10_000)}`,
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

  it("routes from a compact summary to an old topic outside the first thirty entries", async () => {
    const documents = Array.from({ length: 90 }, (_, index) => ({
      path: `knowledge/topics/topic-${String(index).padStart(2, "0")}.md`,
      scope: "bot" as const,
      revision: 2,
      content: `# Topic ${index}\n\n${index === 61 ? "LegacyOrion workflow\nThe verified value is 2719." : "Other procedure."}`,
    }));
    const prompt = buildMemoryReadPrompt(documents);
    expect(prompt.text).not.toContain("The verified value is 2719");
    expect(prompt.text).toContain("knowledge/MEMORY.md");
    expect(prompt.plan.usedBytes).toBeLessThanOrEqual(prompt.plan.limitBytes);
    const memory = {
      read: vi.fn(async (request) => ({
        documents:
          request.scope === "user"
            ? []
            : request.path
              ? documents.filter((document) => document.path === request.path)
              : documents,
      })),
    } as unknown as MemoryStore;
    const search = await readNotebook(
      memory,
      "bot",
      {
        scope: "current",
        query: "no-match|LegacyOrion",
        offset: 0,
      },
      context,
      [],
    );
    expect(search.matched).toBe(1);
    expect(search.entries![0]).toMatchObject({ path: documents[61]!.path, line: 3 });
    const read = await readNotebook(memory, "bot", search.entries![0]!.read, context, []);
    if (!("text" in read)) throw new Error("Expected a memory read");
    expect(read.text).toContain("The verified value is 2719.");
    expect(read.startLine).toBe(3);
    const registry = await readNotebook(
      memory,
      "bot",
      {
        ...search.handbooks![0]!.read,
        max_output_tokens: 20_000,
      } as never,
      context,
      [],
    );
    if (!("text" in registry)) throw new Error("Expected a handbook read");
    expect(registry.path).toBe(MEMORY_HANDBOOK_PATH);
    expect(registry.text).toContain("LegacyOrion");
  });

  it("continues all search matches and invalidates the cursor after visible memory changes", async () => {
    const documents = Array.from({ length: 80 }, (_, index) => ({
      path: `knowledge/topics/${index}.md`,
      revision: 1,
      content: `# Topic ${index}\n\nShared keyword line.\n`,
    }));
    const memory = {
      read: vi.fn(async (request) => ({ documents: request.scope === "bot" ? documents : [] })),
    } as unknown as MemoryStore;
    const first = await readNotebook(
      memory,
      "bot",
      {
        scope: "isolated",
        query: "keyword",
        offset: 0,
        max_output_tokens: 1_000,
      },
      context,
      [],
    );
    expect(first.matched).toBe(80);
    expect(first.nextRead).not.toBeNull();
    const found = [...first.entries!];
    let next = first.nextRead;
    while (next) {
      const page = await readNotebook(memory, "bot", next as never, context, []);
      found.push(...page.entries!);
      next = page.nextRead;
    }
    expect(new Set(found.map((entry) => entry.path)).size).toBe(80);
    documents[0]!.content = "# Corrected\n";
    await expect(readNotebook(memory, "bot", first.nextRead as never, context, [])).rejects.toThrow(
      "sources changed",
    );
  });

  it("reads beyond the former 6KB page and supports line-addressed reads", async () => {
    const content = `# Large notebook\n${"verified details\n".repeat(3_000)}LAST_LINE`;
    const memory = {
      read: async () => ({
        documents: [
          {
            path: "knowledge/topics/large.md",
            revision: 1,
            content,
          },
        ],
      }),
    } as unknown as MemoryStore;
    const first = await readNotebook(
      memory,
      "bot",
      {
        scope: "isolated",
        path: "knowledge/topics/large.md",
        expected_revision: 1,
        offset: 0,
      },
      context,
      [],
    );
    if (!("text" in first)) throw new Error("Expected a memory read");
    expect(Buffer.byteLength(first.text!)).toBeGreaterThan(10_000);
    const second = await readNotebook(memory, "bot", first.nextRead as never, context, []);
    if (!("text" in second)) throw new Error("Expected a continued read");
    expect(first.text! + second.text!).toBe(content);
    const last = await readNotebook(
      memory,
      "bot",
      {
        scope: "isolated",
        path: "knowledge/topics/large.md",
        expected_revision: 1,
        offset: 0,
        start_line: 3_002,
      },
      context,
      [],
    );
    if (!("text" in last)) throw new Error("Expected a line read");
    expect(last.text).toBe("LAST_LINE");
    expect(last.startLine).toBe(3_002);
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
