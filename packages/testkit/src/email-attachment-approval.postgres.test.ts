import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioConnector, EmailEmulator, FakeComposioClient } from "@rakazo/adapters";
import { describe, expect, it } from "vitest";
import { discardBotIntroRun } from "./discard-bot-intro.js";
import { createTestSpace, testSpaceHeaders } from "./index.js";
import { startModelEmulator } from "./model-emulator.js";
import { asSystem } from "./system-db.js";

const url = process.env.DATABASE_URL;
const origin = "http://127.0.0.1:5173";
describe.skipIf(process.env.VERIFY_DATABASE !== "1" || !url)("email file review", () => {
  it("reopens a stale draft and sends only the newly approved attachment, once", async () => {
    const key = "offline-attachment-fixture";
    const email = new EmailEmulator();
    let v1 = "";
    const model = await startModelEmulator({
      apiKey: key,
      steps: [
        {
          expect() {},
          response: () => ({
            type: "tool",
            id: "mail",
            name: "send_email",
            arguments: {
              to: ["review@example.test"],
              subject: "Report",
              text: "Attached.",
              artifactIds: [v1],
            },
          }),
        },
        { expect() {}, response: { type: "text", text: "The reviewed report was sent." } },
      ],
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-reviewed-mail-"));
    let stop: (() => Promise<void>) | undefined;
    try {
      const { createApp } = await import("@rakazo/api/app");
      const handles = await createApp({
        databaseUrl: url!,
        realtimeDatabaseUrl: url!,
        webOrigin: origin,
        dataDir,
        email,
        inboundEmail: { domain: "bots.test", secret: "offline-attachment-signing-secret-value" },
        sandboxProvider: "fake",
        agentRuntime: "pi",
        wakeupDriver: "memory",
        composio: new ComposioConnector({ client: new FakeComposioClient() }),
        encryptionKey: "offline-email-fixture-encryption-key",
      });
      stop = handles.stop;
      const scope = await createTestSpace(handles.app, "Mail fixture");
      const raw = (name: string, input: unknown) =>
        handles.app.request(`/rpc/${name}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin, ...testSpaceHeaders(scope) },
          body: JSON.stringify({ json: input }),
        });
      const rpc = async <T>(name: string, input: unknown): Promise<T> => {
        const response = await raw(name, input);
        const body = await response.json();
        if (!response.ok) throw new Error(`${name}: ${JSON.stringify(body)}`);
        return body.json;
      };
      await rpc("models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        apiKey: key,
        contextWindow: 160_000,
        maxTokens: 4096,
      });
      const bot = await rpc<{ id: string }>("bots/create", {
        name: "Reporter",
        title: "",
        description: "",
        instructions: "Send the reviewed report.",
        notifyOnFinish: false,
      });
      const botId = bot.id;
      await discardBotIntroRun(handles, scope, botId);
      await rpc("bots/update", {
        botId,
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      await rpc("bots/claimEmailAddress", { botId, name: `report-${botId.toLowerCase()}` });
      // Ordinary emails run unattended in this mode, but the file is a separate one-time decision.
      await rpc("autoReview/set", { mode: "bypermission" });
      const upload = async (data: string) =>
        (
          await rpc<{ id: string }>("artifacts/create", {
            botId,
            name: "report.csv",
            mimeType: "text/csv",
            contentBase64: Buffer.from(data).toString("base64"),
          })
        ).id;
      v1 = await upload("month,total\n10,15\n");
      const { runId } = await rpc<{ runId: string }>("threads/send", {
        botId,
        text: "Send me the current report.",
      });
      const db = asSystem(handles.prisma);
      const card = async (file: string, version: number) => {
        const find = () =>
          db.message.findFirst({
            where: { runId, role: "bot", blocks: { array_contains: [{ artifactId: file }] } },
            orderBy: { seq: "desc" },
          });
        await expect
          .poll(async () => (await find())?.id, { timeout: 18000, interval: 100 })
          .toBeTruthy();
        const message = (await find())!;
        expect(message.blocks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "file", name: "report.csv", artifactId: file }),
            expect.objectContaining({
              kind: "ask",
              detail: expect.stringContaining(`report.csv (v${version}`),
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "deny", label: "Deny" },
              ],
            }),
          ]),
        );
        return message.id;
      };
      const answer = (messageId: string) => ({ botId, runId, messageId, answer: "allow" });
      const first = await card(v1, 1);
      expect(email.sent).toHaveLength(0);
      const newContent = "month,total\n11,27\n";
      const v2 = await upload(newContent);
      await rpc("threads/answer", answer(first));
      const second = await card(v2, 2);
      expect(email.sent).toHaveLength(0);
      expect((await raw("threads/answer", answer(first))).ok).toBe(false);
      await rpc("threads/answer", answer(second));
      await expect
        .poll(async () => (await db.run.findUniqueOrThrow({ where: { id: runId } })).status, {
          timeout: 18000,
          interval: 100,
        })
        .toBe("completed");
      expect((await raw("threads/answer", answer(second))).ok).toBe(false);
      expect(email.sent).toHaveLength(1);
      expect(email.sent[0]).toMatchObject({
        to: ["review@example.test"],
        subject: "Report",
        attachments: [{ name: "report.csv", mimeType: "text/csv", bytes: Buffer.from(newContent) }],
      });
      const sent = await db.botEmailMessage.findMany({ where: { botId, sent: true } });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.attachments).toEqual([expect.objectContaining({ artifactId: v2 })]);
      model.assertComplete();
    } finally {
      try {
        await stop?.();
      } finally {
        await model.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  }, 60000);
});
