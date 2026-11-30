import { outsideRunToolRequiresApproval, toolRequiresApproval } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  CORE_BUILTIN_TOOL_NAMES,
  FIND_TOOL,
  findTools,
  partitionTools,
  USE_TOOL,
} from "./builtin-tool-bridge.js";
import { describeToolActivity } from "./pi-runtime-tools.js";
import { BUILTIN_AGENT_TOOL_NAMES, selectBuiltinToolsForRun } from "./run-tool-selection.js";

const ownerChat = selectBuiltinToolsForRun({
  graphicalToolsAllowed: false,
  groupId: null,
  trigger: "user",
  semanticMemoryEnabled: false,
  historyRetrievalEnabled: true,
  messagingChannelRun: false,
  fleetManagement: true,
  followUpFromUser: true,
});

const definitionBytes = (tools: typeof ownerChat) =>
  Buffer.byteLength(
    JSON.stringify(
      tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ),
  );

describe("built-in tool bridge", () => {
  it("lists a pinned tool set within a byte budget on an owner chat run", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    expect(listed.map((tool) => tool.name).sort()).toEqual([
      "ask_user",
      "attach_file",
      "connect_app",
      "find_tool",
      "list_files",
      "message_user",
      "preview_page",
      "read_file",
      "read_history",
      "read_page",
      "remember",
      "request_secret",
      "request_takeover",
      "run_subagent",
      "save_page",
      "schedule_create",
      "schedule_list",
      "search_history",
      "shell",
      "skill_read",
      "update_bot",
      "update_preferences",
      "use_tool",
      "web_fetch",
      "web_search",
      "write_file",
    ]);
    // request_secret carries the card and contact kinds; update_bot carries instructions paging;
    // the history tools point at files from earlier messages; a watch says it takes no other timing;
    // read_file takes a line range; ask_user carries the content being decided about;
    // search_history lists earlier tool work by kind without a keyword;
    // skill_read adds saved-skill identity, revision inspection and project/family scope.
    expect(definitionBytes(listed)).toBeLessThanOrEqual(34_800);
    expect(deferred.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["render_plot", "create_space", "generate_secret", "scratchpad_add"]),
    );
  });

  it("offers page tools directly with a shared version bound and a required preview version", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    const read = listed.find((tool) => tool.name === "read_page");
    const preview = listed.find((tool) => tool.name === "preview_page");
    expect(read).toMatchObject({ readOnly: true, inputSchema: { required: ["pageId"] } });
    expect(preview).toMatchObject({
      readOnly: true,
      inputSchema: {
        properties: {
          version: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
          viewport: { enum: ["desktop", "mobile"] },
        },
        required: ["pageId", "version"],
      },
    });
    expect(
      (preview?.inputSchema.properties as Record<string, unknown> | undefined)?.version,
    ).toEqual((read?.inputSchema.properties as Record<string, unknown> | undefined)?.version);
    expect(
      findTools(deferred, { names: ["read_page", "save_page", "preview_page"] }).tools,
    ).toHaveLength(0);
    for (const name of ["read_page", "preview_page"]) {
      expect(toolRequiresApproval(name, false)).toBe(false);
      expect(outsideRunToolRequiresApproval("webhook", name)).toBe(false);
    }
  });

  it("names only real built-ins as core", () => {
    for (const name of CORE_BUILTIN_TOOL_NAMES) expect(BUILTIN_AGENT_TOOL_NAMES).toContain(name);
  });

  it("lets save_memory name a citation's namespace when correcting", () => {
    const withMemory = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: true,
      semanticMemoryForgets: true,
      historyRetrievalEnabled: true,
      messagingChannelRun: false,
    });
    const save = withMemory.find((tool) => tool.name === "save_memory");
    expect(save?.inputSchema).toMatchObject({
      properties: { entity: { type: "string", minLength: 1 } },
      additionalProperties: false,
    });
  });

  it("lists every tool when none is deferred", () => {
    const core = ownerChat.filter((tool) => CORE_BUILTIN_TOOL_NAMES.has(tool.name));
    expect(partitionTools(core)).toEqual({ listed: core, deferred: [] });
  });

  it("names deferred tools by area in find_tool, without schemas", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    const description = listed.find((tool) => tool.name === FIND_TOOL)!.description;
    for (const tool of deferred) expect(description).toContain(tool.name);
    expect(description).toContain("secrets:\n");
    expect(description).not.toContain("inputSchema");
    expect(listed.some((tool) => tool.name === USE_TOOL)).toBe(true);
  });

  it("finds exact names and ranks a query over names, descriptions and parameters", () => {
    const { deferred } = partitionTools(ownerChat);
    const plot = findTools(deferred, { names: ["render_plot", "shell", "nope"] });
    expect(plot.tools.map((tool) => tool.name)).toEqual(["render_plot"]);
    expect(plot.tools[0]!.inputSchema).toEqual(
      deferred.find((tool) => tool.name === "render_plot")!.inputSchema,
    );
    expect(plot.unknown).toEqual(["shell", "nope"]);

    const names = (query: string) => findTools(deferred, { query }).tools.map((tool) => tool.name);
    expect(names("chart")).toContain("render_plot");
    expect(names("new space")[0]).toBe("create_space");
    expect(names("generate password")[0]).toBe("generate_secret");
    expect(names("scratchpad add")[0]).toBe("scratchpad_add");
    expect(names("scratchpad").length).toBe(3);
    expect(findTools(deferred, { query: "zzzz" })).toMatchObject({
      tools: [],
      hint: expect.any(String),
    });
  });

  it("never finds a tool the bot turned off", () => {
    const { listed, deferred } = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        trigger: "user",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        disabledBuiltinTools: ["render_plot"],
      }),
    );
    expect(findTools(deferred, { names: ["render_plot"] })).toMatchObject({
      tools: [],
      unknown: ["render_plot"],
    });
    expect(listed.find((tool) => tool.name === FIND_TOOL)!.description).not.toContain(
      "render_plot",
    );
  });

  it("shows the real tool as activity", () => {
    expect(
      describeToolActivity(USE_TOOL, { name: "create_space", arguments: { name: "Finance" } }),
    ).toBe("Creating space: Finance");
  });
});
