import type { AdapterContext, AgentToolCompletion } from "@rakazo/adapter-kit";
import sharp from "sharp";
import { expect, it } from "vitest";
import { redactConnectorPayload } from "./connector-safety.js";
import { DIRECT_TOOL_LIMIT } from "./lazy-tool-catalog.js";
import { mcpAppViewResult } from "./mcp-app.js";
import { McpConnector } from "./mcp-connector.js";
import { PiAgentRuntime } from "./pi-runtime.js";
import { toolCompletionAuditPayload } from "./tool-completion-audit.js";

const caption = { type: "text", text: "Captured the test screen." };
const page = {
  content: [{ type: "text", text: '{"ids":["row-1"],"nextCursor":"opaque:next+/="}' }],
  structuredContent: { ids: ["row-1"], nextCursor: "opaque:next+/=" },
  _meta: { page: 2 },
};
const wrapper = "connectors_execute_tool";

async function jpeg(edge: number) {
  const pixels = Buffer.alloc(edge * edge * 3);
  let seed = 1;
  for (let i = 0; i < pixels.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    pixels[i] = seed & 255;
  }
  const bytes = await sharp(pixels, { raw: { width: edge, height: edge, channels: 3 } })
    .jpeg({ quality: 98 })
    .toBuffer();
  return { type: "image", mimeType: "image/jpeg", data: bytes.toString("base64") };
}

type ToolOutput = {
  type: "function_call_output";
  call_id: string;
  output: string | Array<{ type: string; text?: string; image_url?: string }>;
};

/** Real MCP SDK, lazy catalog, Pi agent and Responses serializer with both transports injected. */
async function run(
  screenshot: { content: unknown[]; isError?: boolean },
  {
    acceptsImages = true,
    replay,
    failureNote,
  }: {
    acceptsImages?: boolean;
    replay?: unknown;
    failureNote?: string;
  } = {},
) {
  const context: AdapterContext = {
    operationId: "mcp-image-test",
    traceId: "mcp-image-test",
    runId: "run",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    signal: new AbortController().signal,
  };
  const assignment = {
    serverId: "server-1",
    server: {
      id: "server-1",
      name: "Fixture",
      slug: "fixture",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/mcp",
      revision: 1,
    },
    allowAllTools: true,
  };
  const names = [
    "screenshot",
    "list_rows",
    ...Array.from({ length: DIRECT_TOOL_LIMIT }, (_, i) => `tool_${i}`),
  ];
  const upstreamCalls: string[] = [];
  const connector = new McpConnector(
    {
      mcpServer: { findMany: async () => [] },
      botMcpServer: {
        findMany: async () => [assignment],
        findFirst: async () => assignment,
      },
    } as never,
    {} as never,
    {
      network: {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (input, init) => {
          const request = new Request(input, init);
          if (request.method !== "POST") return new Response(null, { status: 405 });
          const { id, method, params } = await request.json();
          if (id === undefined) return new Response(null, { status: 202 });
          const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
          if (method === "initialize") {
            return reply({
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            });
          }
          if (method === "tools/list") {
            return reply({
              tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
            });
          }
          if (method === "tools/call") {
            upstreamCalls.push(params.name);
            if (params.name === "screenshot") return reply(screenshot);
            if (params.name === "list_rows") return reply(page);
          }
          throw new Error(`Unexpected MCP method: ${method}`);
        },
      },
    },
  );
  const outputs: ToolOutput[] = [];
  const completions: AgentToolCompletion[] = [];
  let screenshotReceipt: unknown;
  let modelRequests = 0;
  const events: unknown[] = [];
  try {
    const tools = await connector.discoverTools(context);
    expect(tools.map((tool) => tool.name)).toEqual([
      "connectors_search_tools",
      "connectors_load_tool",
      wrapper,
    ]);
    const runtime = new PiAgentRuntime({
      modelFetch: async (input, init) => {
        const request = new Request(input, init);
        const { input: items } = await request.json();
        outputs.push(...items.filter((item: ToolOutput) => item.type === "function_call_output"));
        const first = ++modelRequests === 1;
        const output = first
          ? ["screenshot", "list_rows"].map((name) => ({
              type: "function_call",
              id: `fc_${name}`,
              call_id: `call_${name}`,
              name: wrapper,
              arguments: JSON.stringify({ id: `server-1:${name}`, arguments: {} }),
              status: "completed",
            }))
          : [
              {
                type: "message",
                id: "msg_done",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "Done.", annotations: [] }],
              },
            ];
        const stream = [
          ...output.map((item, output_index) => ({
            type: "response.output_item.done",
            item,
            output_index,
          })),
          {
            type: "response.completed",
            response: {
              id: `resp_${modelRequests}`,
              status: "completed",
              output,
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            },
          },
        ];
        return new Response(stream.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    for await (const event of runtime.run(
      {
        runId: "run",
        botId: "bot",
        threadId: "thread",
        instructions: "Use the connector.",
        prompt: "Inspect the screen and list rows.",
        history: [],
        tools,
        model: {
          provider: "openai-compatible",
          id: "fixture",
          baseUrl: "http://127.0.0.1:9/v1",
          apiProtocol: "responses",
          allowPrivateEndpoint: true,
          acceptsImages,
          contextWindow: 16_384,
          maxTokens: 1024,
        },
        contextStrategy: "retrieval",
        onToolCompleted: (completion) => {
          completions.push(completion);
        },
        executeTool: async (tool, args, executionId, route) => {
          if (replay && args.id === "server-1:screenshot") return replay;
          const call = { tool, args, executionId, route };
          const resolved = await connector.resolveCall(call, context);
          for await (const event of connector.execute(resolved?.call ?? call, context)) {
            if (event.type === "error") return { error: event.message };
            if (event.type !== "result") continue;
            if (args.id !== "server-1:screenshot") return event.data;
            screenshotReceipt = event.data;
            return failureNote
              ? {
                  kind: "agent_tool_result",
                  content: [
                    { type: "text", text: JSON.stringify(event.data) },
                    { type: "text", text: failureNote },
                  ],
                  details: event.data,
                }
              : event.data;
          }
          throw new Error("Fixture did not receive a tool result");
        },
      },
      context,
    ))
      events.push(event);
  } finally {
    await connector.close();
  }
  expect(events).toContainEqual(expect.objectContaining({ type: "done", text: "Done." }));
  expect(modelRequests).toBe(2);
  return {
    screenshot: outputs.find((item) => item.call_id === "call_screenshot")?.output,
    page: outputs.find((item) => item.call_id === "call_list_rows")?.output,
    screenshotReceipt,
    upstreamCalls,
    completions,
    events,
  };
}

it("delivers a lazy MCP JPEG as a native image and leaves an ordinary paginated receipt exact", async () => {
  const image = await jpeg(384);
  expect(image.data.length).toBeGreaterThan(169_000);
  const live = await run({ content: [caption, image] });
  const text = { content: [caption] };
  expect(typeof live.page).toBe("string");
  expect(JSON.parse(live.page as string)).toEqual(page);
  expect(live.screenshot).toEqual([
    { type: "input_text", text: JSON.stringify(text) },
    { type: "input_image", detail: "auto", image_url: `data:image/jpeg;base64,${image.data}` },
  ]);
  expect(live.upstreamCalls.sort()).toEqual(["list_rows", "screenshot"]);

  // A persisted receipt keeps the original for effect replay but not for text history or apps.
  const replay = JSON.parse(JSON.stringify(live.screenshotReceipt));
  expect(replay.content).toContainEqual(image);
  expect(redactConnectorPayload({ request: {}, result: replay }, [])).toEqual({
    request: {},
    result: text,
  });
  expect(mcpAppViewResult(replay)).toEqual(text);
  expect(JSON.stringify(live.events)).not.toContain(image.data);
  expect(
    live.completions.map((completion) => toolCompletionAuditPayload(completion)),
  ).toContainEqual(
    expect.objectContaining({ outcome: "succeeded", contentTypes: ["text", "image"] }),
  );

  const resumed = await run({ content: [] }, { replay });
  expect(resumed.screenshot).toEqual(live.screenshot);
  expect(resumed.upstreamCalls).toEqual(["list_rows"]);
  const textOnly = await run({ content: [] }, { replay, acceptsImages: false });
  expect(typeof textOnly.screenshot).toBe("string");
  expect(textOnly.screenshot).toContain(caption.text);
  expect(textOnly.screenshot).not.toContain(image.data.slice(0, 1_000));
});

it("keeps MCP failure diagnostics and notes without serializing a wrapped image", async () => {
  const image = await jpeg(64);
  const content = [{ type: "text", text: "Permission denied by upstream." }, image];
  const failureNote = "The host attached a failure-stage note.";
  const result = await run({ content, isError: true }, { failureNote });
  expect(result.screenshot).toEqual([
    {
      type: "input_text",
      text: `${JSON.stringify({ content: [content[0]], isError: true })}\n${failureNote}`,
    },
    { type: "input_image", detail: "auto", image_url: `data:image/jpeg;base64,${image.data}` },
  ]);
  expect(
    result.completions.map((completion) => toolCompletionAuditPayload(completion)),
  ).toContainEqual(
    expect.objectContaining({ outcome: "error", error: "Permission denied by upstream." }),
  );
});

it("explicitly omits a valid oversized JPEG without clipping it or losing a usable sibling", async () => {
  const big = await jpeg(1024);
  const image = await jpeg(64);
  expect(big.data.length).toBeGreaterThan(1_000_000);
  const result = await run({ content: [caption, big, image] });
  expect(result.screenshot).toEqual([
    {
      type: "input_text",
      text: expect.stringContaining("the result exceeds the 1 MB encoded image budget"),
    },
    { type: "input_image", detail: "auto", image_url: `data:image/jpeg;base64,${image.data}` },
  ]);
  expect(result.screenshotReceipt).toEqual(
    expect.objectContaining({
      content: [
        { type: "text", text: expect.stringContaining("exceeds the 1 MB encoded image budget") },
        caption,
        image,
      ],
    }),
  );
});
