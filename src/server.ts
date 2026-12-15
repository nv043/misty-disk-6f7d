import { createWorkersAI } from "workers-ai-provider";
import { callable, routeAgentRequest, type Schedule } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { convertToModelMessages, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { dedupeAiBinding } from "./dedupe-ai";
import { SYSTEM_PROMPT } from "./prompt";

export type PostMortem = {
  status: "idle" | "gathering" | "drafting" | "done" | "error";
  markdown: string;
  createdAt?: string;
  error?: string;
};


export type Incident = {
  facts: string[];
  commandsRun: string[];
  hypothesis: string;
  postMortem: PostMortem;
};

export { PostMortemWorkflow } from "./postmortem-workflow";

function lastClusterStatus(messages: { parts: unknown[] }[]): "green" | "yellow" | "red" | "unknown" {
  let status: "green" | "yellow" | "red" | "unknown" = "unknown";
  for (const msg of messages) {
    for (const part of msg.parts as { type: string; output?: { engineerReply?: string } }[]) {
      if (part.type !== "tool-askEngineerToRun") continue;
      const m = part.output?.engineerReply?.match(/"status"\s*:\s*"(green|yellow|red)"/);
      if (m) status = m[1] as typeof status;
    }
  }
  return status;
}

function lastEngineerText(messages: { role: string; parts: unknown[] }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i].parts as {
      type: string;
      text?: string;
      output?: { engineerReply?: string };
    }[];
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j];
      if (messages[i].role === "user" && p.type === "text" && p.text) return p.text;
      if (p.type === "tool-askEngineerToRun" && p.output?.engineerReply) return p.output.engineerReply;
    }
  }
  return "";
}

// True if writePostMortem was already called after the engineer's latest message
function postMortemAlreadyCalled(messages: { role: string; parts: unknown[] }[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i].parts as {
      type: string;
      output?: { engineerReply?: string };
    }[];
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j];
      if (p.type === "tool-writePostMortem") return true;
      // Reached the engineer's latest message without seeing a call
      if (messages[i].role === "user" && p.type === "text") return false;
      if (p.type === "tool-askEngineerToRun" && p.output?.engineerReply) return false;
    }
  }
  return false;
}

export class ChatAgent extends AIChatAgent<Env, Incident> {
  initialState: Incident = {
  facts: [],
  commandsRun: [],
  hypothesis: "",
  postMortem: { status: "idle", markdown: "" }
};
  maxPersistedMessages = 100;
  chatRecovery = true;
  // Wait for MCP connections to be re-established after hibernation before
  // processing a message, so MCP tools aren't intermittently missing.
  waitForMcpConnections = true;

  @callable()
  resetIncident() {
    this.setState(this.initialState);
  }

  // Called by PostMortemWorkflow over RPC
    getIncidentSnapshot(): string {
      const { facts, commandsRun, hypothesis } = this.state;
      const lines: string[] = [];

      for (const msg of this.messages) {
        for (const part of msg.parts) {
          if (part.type === "text" && part.text.trim()) {
            lines.push(`${msg.role === "user" ? "ENGINEER" : "ASSISTANT"}: ${part.text.trim()}`);
          } else if (part.type === "tool-askEngineerToRun") {
            const p = part as {
              input?: { command?: string; analysis?: string };
              output?: { engineerReply?: string };
            };
            if (p.input?.analysis) lines.push(`ASSISTANT ANALYSIS: ${p.input.analysis}`);
            if (p.input?.command) lines.push(`COMMAND: ${p.input.command}`);
            if (p.output?.engineerReply) {
              lines.push(`ENGINEER REPLY:\n${p.output.engineerReply.slice(0, 1500)}`);
            }
          }
        }
      }

      return `CLUSTER STATUS AT TIME OF WRITING: ${lastClusterStatus(this.messages).toUpperCase()}

        FACTS:
    ${facts.map((f) => `- ${f}`).join("\n") || "- none"}

    FINAL HYPOTHESIS:
    ${hypothesis || "none"}

    TIMELINE (UTC):
    ${commandsRun.join("\n") || "none"}

    TRANSCRIPT:
    ${lines.join("\n").slice(-40000)}`;
    }

    async onWorkflowError(_workflowName: string, _instanceId: string, error: string) {
      console.error("[postmortem workflow error]", error);
      this.setState({ ...this.state, postMortem: { status: "error", markdown: "", error } });
    }

    @callable()
    dismissPostMortem() {
      this.setState({ ...this.state, postMortem: { status: "idle", markdown: "" } });
    }

  onStart() {
    // Configure OAuth popup behavior for MCP servers that require authentication
    this.mcp.configureOAuthCallback({
      customHandler: (result) => {
        if (result.authSuccess) {
          return new Response("<script>window.close();</script>", {
            headers: { "content-type": "text/html" },
            status: 200
          });
        }
        return new Response(
          `Authentication Failed: ${result.authError || "Unknown error"}`,
          { headers: { "content-type": "text/plain" }, status: 400 }
        );
      }
    });
  }

  @callable()
  async addServer(name: string, url: string) {
    return await this.addMcpServer(name, url);
  }

  @callable()
  async removeServer(serverId: string) {
    await this.removeMcpServer(serverId);
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const workersai = createWorkersAI({ binding: dedupeAiBinding(this.env.AI) });
    const clusterStatus = lastClusterStatus(this.messages);

    // The incident notebook: persistent state, injected into the prompt every turn
    // Short plain-text replies from the engineer (corrections, context) become facts automatically
    const lastReply = lastEngineerText(this.messages).trim();
    const looksLikeOutput = /[{}\[\]]|\n|\s{3,}/.test(lastReply);
    if (lastReply && !looksLikeOutput && lastReply.length < 300) {
      const fact = `Engineer said: "${lastReply}"`;
      if (!this.state.facts.includes(fact)) {
        this.setState({ ...this.state, facts: [...this.state.facts, fact].slice(-30) });
      }
    }
    const { facts, commandsRun, hypothesis } = this.state;
    const notebook = `## Incident notebook
    Current time (UTC): ${new Date().toISOString().slice(0, 16)}Z
    Last cluster status seen in pasted output: ${clusterStatus.toUpperCase()}
    (Never state a different health status unless new _cluster/health output shows it.)
    Facts (established: trust these, don't re-ask):
    ${facts.length ? facts.map((f) => `- ${f}`).join("\n") : "- none yet"}

    Commands already run (don't repeat unless something changed):
    ${commandsRun.length ? commandsRun.map((c) => `- ${c}`).join("\n") : "- none yet"}

    CURRENT HYPOTHESIS AND GOAL:
    ${hypothesis || "None yet. Start with GET _cluster/health."}

    
    Your next step must move toward this goal, UNLESS the latest output or the engineer's last message contradicts it. In that case, revise the hypothesis first.`;
    const wantsPostMortem =
      /post.?mortem|incident report|write.?up|write (this|it|all this) up/i.test(
        lastEngineerText(this.messages)
      ) && !postMortemAlreadyCalled(this.messages);
    const result = streamText({
      //model: workersai("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      model: workersai("@cf/openai/gpt-oss-120b", {
      //model: workersai("@cf/meta/llama-3.1-8b-instruct", {
        sessionAffinity: this.sessionAffinity
      }),
      system: SYSTEM_PROMPT + "\n\n" + notebook,
      // No pruning: every pasted output is a tool result, so pruning would erase the evidence
      messages: await convertToModelMessages(this.messages),
      maxOutputTokens: 2048,
      tools: {
        // Client-side tool: no execute function. The browser shows the command,
        // the engineer runs it and sends the output, and that becomes the tool result.
        askEngineerToRun: tool({
          description:
            "Ask the engineer to run ONE command and send back the output. It can be an Elasticsearch API call (Kibana Dev Tools syntax) or a shell command on a host (systemctl, journalctl, kubectl, df). The result's engineerReply is the engineer's next message: usually the output, sometimes a question.",
          inputSchema: z.object({
            analysis: z
              .string()
              .optional()
              .describe(
                "Your interpretation of the PREVIOUS command's output: the key numbers and what they mean. Leave empty for the first command."
              ),
            facts: z
              .union([z.string(), z.array(z.string()), z.record(z.string(), z.unknown())])
              .optional()
              .describe(
                "NEW durable facts learned from the previous output. Omit this field when there are none (e.g. on the first command). E.g. 'Cluster should have 3 nodes, only 2 present' or 'metrics-2026.12.12: both primaries unassigned, NODE_LEFT, 0 replicas'"
              ),
            hypothesis: z
              .string()
              .optional()
              .describe(
                "Your CURRENT best explanation of the root cause and the next goal, restated in full every time. E.g. 'es-data-3 is down; it held the only copies of metrics-2026.12.12. Goal: find why it left and bring it back.'"
              ),
            command: z
              .string()
              .describe(
                "Exact command. Elasticsearch API calls use Dev Tools syntax and paths start with an underscore (GET _cluster/health). Host commands are written as you'd type them in a shell."
              ),
            reason: z
              .string()
              .optional()
              .describe("One sentence explaining why this is the next step")
          })
        }),
        writePostMortem: tool({
          description:
            "Start drafting a post-mortem in the background. ONLY call this when the engineer explicitly asks for a post-mortem, incident report, or write-up. Never call it on your own.",
          inputSchema: z.object({}),
          // Only show the approval card when the post-mortem would actually start
          needsApproval: async () => {
            const pm = this.state.postMortem.status;
            if (pm === "gathering" || pm === "drafting") return false; // execute just says "already drafting"
            const health = lastClusterStatus(this.messages);
            return health === "green" || health === "yellow";
          },
          execute: async () => {
            const status = this.state.postMortem.status;
            if (status === "gathering" || status === "drafting") {
              return { started: false, message: "A post-mortem is already being drafted." };
            }
            const health = lastClusterStatus(this.messages);
            if (health === "red" || health === "unknown") {
              return {
                started: false,
                message: `Not started: the last cluster health seen is ${health.toUpperCase()}. Ask the engineer to run GET _cluster/health first.`
              };
            }
            const workflowId = await this.runWorkflow("POSTMORTEM_WORKFLOW", {
              requestedAt: new Date().toISOString()
            });
            return { started: true, workflowId, message: "Drafting in the background; it will appear in a panel." };
          }
        }),
      },
      stopWhen: stepCountIs(5),
      // If writePostMortem was refused in this turn, remove it so Llama can't keep retrying.
      // It can only ask for a command (e.g. GET _cluster/health) or reply in text.
      prepareStep: ({ steps, stepNumber }) => {
        const results = steps.flatMap((s) =>
          s.toolResults.filter((r) => r.toolName === "writePostMortem")
        );
        if (results.some((r) => (r.output as { started?: boolean })?.started)) {
          // Started: just tell the engineer it's drafting. No more tools this turn.
          return { toolChoice: "none" };
        }
        if (results.length > 0) {
          // Refused: it can only ask for a command (e.g. GET _cluster/health)
          return { activeTools: ["askEngineerToRun"] };
        }
        if (stepNumber === 0 && wantsPostMortem) {
          return { toolChoice: { type: "tool", toolName: "writePostMortem" } };
        }
        return {};
      },
      abortSignal: options?.abortSignal,
      onStepFinish: ({ toolCalls, content }) => {
        for (const call of toolCalls) {
          console.log("[tool call]", call.toolName, JSON.stringify(call.input));
          if (call.toolName === "askEngineerToRun") {
          const input = call.input as {
            command?: string;
            facts?: string | string[] | Record<string, unknown>;
            hypothesis?: string;
          };
          const f = input.facts;
          const rawFacts = Array.isArray(f)
            ? f
            : typeof f === "string"
              ? f.split("\n")
              : f && typeof f === "object"
                ? Object.values(f).map(String)
                : [];
          const newFacts = rawFacts
            .map((x) => x.replace(/^[-*]\s*/, "").trim())
            .filter(Boolean);
            this.setState({
              ...this.state,
              facts: [...new Set([...this.state.facts, ...newFacts])].slice(-30),
              commandsRun: input.command
                ? [...this.state.commandsRun, `${new Date().toISOString().slice(0, 16)}Z  ${input.command}`]
                : this.state.commandsRun,
              hypothesis: input.hypothesis?.trim() || this.state.hypothesis
            });
          }
        }
        for (const part of content) {
          if (part.type === "tool-error") {
            console.error("[tool error]", part.toolName, JSON.stringify(part.input), part.error);
          }
        }
      }
    });

    return result.toUIMessageStreamResponse({
      onError: (error) => {
        console.error("[stream error]", error);
        return error instanceof Error ? error.message : String(error);
      }
    });
  }

  async executeTask(description: string, _task: Schedule<string>) {
    console.log(`Executing scheduled task: ${description}`);
    this.broadcast(
      JSON.stringify({
        type: "scheduled-task",
        description,
        timestamp: new Date().toISOString()
      })
    );
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;