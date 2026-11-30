import type { BrowserActStep } from "@rakazo/adapter-kit";
import { toComputerRef } from "./computer-support.js";
import type { RunContext } from "./run-context.js";
import { refusal } from "./tool-refusal.js";

const selfExecutionAttempts = new WeakSet<RunContext["state"]>();
const delegationTools = new Set([
  "run_subagent",
  "spawn_bot",
  "handoff_to_bot",
  "message_bot",
  "message_agent",
  "cloud_agent_launch",
  "cloud_agent_reply",
]);

const selfDirective =
  /^(?:(?:我(?:就|只)?要|请)\s*你(?:自己|亲自)(?:在\s*rakazo\s*(?:这里|里|内)?\s*)?(?:来做|做(?!过|了|没)|完成|处理|执行)|你(?:自己|亲自)(?:在\s*rakazo\s*(?:这里|里|内)?\s*)?(?:来做|做|完成|处理|执行)(?:吧|就好|就行|即可)?$|(?:别|不要)(?:再)?(?:委派|外包|派出去|派给|用\s*(?:子代理|外部\s*(?:agent|助手|ai))))/i;
const delegateDirective =
  /^(?:(?:(?:你)?可以|允许你|请)\s*(?:再)?(?:委派|外包|派(?:给|出去|\s*(?:一个|个)\s*(?:子代理|助手))|(?:用|启动|启用)\s*(?:一个|个)?\s*(?:子代理|外部\s*(?:agent|助手|ai)))|(?:派给|委派给)\S|改用\s*(?:子代理|外部\s*(?:agent|助手|ai)))/i;

// Recognize only explicit, current directives; a mention of Rakazo, a browser, or past work
// is not a directive. Only call this with the source user's own text or claimed human steering.
export function applyExecutionDirective(ctx: RunContext, text: string) {
  const unquoted = text.replace(
    /```[\s\S]*?```|`[^`\n]*`|“[^”]*”|「[^」]*」|"[^"\n]*"|^ {0,3}>.*$/gm,
    "",
  );
  for (const [, part, question] of unquoted.matchAll(/([^，,。.!！?？;；\n]+)([?？])?/g)) {
    if (question || !part) continue;
    const clause = part.trim().replace(/^(?:这(?:次|一?轮|个任务)|本轮|现在|接下来)\s*/, "");
    if (
      selfDirective.test(clause) ||
      /^(?:please )?(?:do (?:this|it|the work) yourself\b|(?:do not|don't|no) delegat(?:e|ion)\b)/i.test(
        clause,
      )
    ) {
      selfExecutionAttempts.add(ctx.state);
    } else if (
      delegateDirective.test(clause) ||
      /^(?:(?:you (?:may|can)|please|go ahead and) )?(?:(?:use|launch|start) (?:a |the )?(?:subagent|helper)\b|delegate\b)/i.test(
        clause,
      )
    ) {
      selfExecutionAttempts.delete(ctx.state);
    }
  }
}

/** Scope the supported assistant web chat by its observed URL and prompt controls, not all pages. */
function sendsBrowserPrompt(ctx: RunContext, value: unknown): boolean {
  const browser = ctx.providers.browser;
  if (!browser.describeAction || !Array.isArray(value)) return false;
  const stored = ctx.computer.stored;
  const computer =
    ctx.computer.lazy.ready ?? (stored.providerRef ? toComputerRef(stored) : undefined);
  if (!computer) return false;
  const actions: BrowserActStep[] = [];
  for (const step of value) {
    if (typeof step?.ref !== "string") continue;
    if (step.kind === "click") actions.push({ kind: "click", ref: step.ref });
    if (step.kind === "fill" || step.kind === "type")
      actions.push({ kind: step.kind, ref: step.ref, text: "" });
    if (step.kind === "upload") actions.push({ kind: "upload", ref: step.ref, paths: [] });
  }
  if (!actions.length) return false;
  try {
    const description = browser.describeAction(computer, { actions }, ctx.context);
    return Boolean(
      description &&
        /^https:\/\/gemini\.google\.com\/app(?:[/?#]|$)/.test(description.url) &&
        description.steps.some(
          ({ kind, role, name }) =>
            ((kind === "type" || kind === "fill" || kind === "upload") &&
              /^(?:textfield|textbox)$/.test(role) &&
              /^(?:Enter a prompt for Gemini|Ask Gemini|输入提示词|给 Gemini 发消息)$/i.test(
                name,
              )) ||
            (kind === "click" &&
              role === "button" &&
              /^(?:Send message|Send prompt|发送|发送消息)$/i.test(name)),
        ),
    );
  } catch {
    return false;
  }
}

export function selfExecutionRefusal(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
): { error: string } | undefined {
  if (!selfExecutionAttempts.has(ctx.state)) return undefined;
  const assignsAnotherBot =
    (name === "ticket_create" || name === "ticket_update") &&
    typeof args.ownerBotId === "string" &&
    args.ownerBotId.trim() !== "" &&
    args.ownerBotId.trim() !== ctx.bot.id;
  if (
    delegationTools.has(name) ||
    assignsAnotherBot ||
    (name === "browser_act" && sendsBrowserPrompt(ctx, args.actions))
  ) {
    return refusal(
      "user_requested_self_execution",
      "The user asked you to do this turn's work yourself in Rakazo. Continue with your own tools; do not pass the task to another assistant.",
    );
  }
  return undefined;
}
