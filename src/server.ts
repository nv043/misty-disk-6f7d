import { createWorkersAI } from "workers-ai-provider";
import { callable, routeAgentRequest, type Schedule } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { convertToModelMessages, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { dedupeAiBinding } from "./dedupe-ai";
import { SYSTEM_PROMPT } from "./prompt";
import {
  isPlainComment,
  isPostMortemRequest,
  lastClusterStatus,
  lastEngineerText,
  mergeFacts,
  normalizeFacts,
  postMortemAlreadyCalled,
  postMortemBlocker
} from "./incident-helpers";

const MODEL = "@cf/openai/gpt-oss-120b";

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
          lines.push(
            `${msg.role === "user" ? "ENGINEER" : "ASSISTANT"}: ${part.text.trim()}`
          );
        } else if (part.type === "tool-askEngineerToRun") {
          const p = part as {
            input?: { command?: string; analysis?: string; body?: unknown };
            output?: { engineerReply?: string };
          };
          if (p.input?.analysis)
            lines.push(`ASSISTANT ANALYSIS: ${p.input.analysis}`);
          if (p.input?.command) {
            lines.push(
              `COMMAND: ${p.input.command}${p.input.body ? ` ${JSON.stringify(p.input.body)}` : ""}`
            );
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

  async onWorkflowError(
    _workflowName: string,
    _instanceId: string,
    error: string
  ) {
    console.error("[postmortem workflow error]", error);
    this.setState({
      ...this.state,
      postMortem: { status: "error", markdown: "", error }
    });
  }

  @callable()
  dismissPostMortem() {
    this.setState({
      ...this.state,
      postMortem: { status: "idle", markdown: "" }
    });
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
    const binding = MODEL.includes("llama")
      ? dedupeAiBinding(this.env.AI)
      : this.env.AI;
    const workersai = createWorkersAI({ binding });
    const clusterStatus = lastClusterStatus(this.messages);

    // The incident notebook: persistent state, injected into the prompt every turn
    // Short plain-text replies from the engineer (corrections, context) become facts automatically
    const lastReply = lastEngineerText(this.messages).trim();
    if (isPlainComment(lastReply)) {
      const fact = `Engineer said: "${lastReply}"`;
      if (!this.state.facts.includes(fact)) {
        this.setState({
          ...this.state,
          facts: mergeFacts(this.state.facts, [fact])
        });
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
      isPostMortemRequest(lastEngineerText(this.messages)) &&
      !postMortemAlreadyCalled(this.messages);
    const result = streamText({
      model: workersai(MODEL, { sessionAffinity: this.sessionAffinity }),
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
              .nullish()
              .describe(
                "Written TO the engineer, 1-3 sentences: what the previous output shows, quoting the key values. Not your internal reasoning or plans. Leave empty for the first command."
              ),
            facts: z
              .union([
                z.string(),
                z.array(z.string()),
                z.record(z.string(), z.unknown())
              ])
              .nullish()
              .describe(
                "NEW durable facts learned from the previous output. Omit this field when there are none (e.g. on the first command). E.g. 'Cluster should have 3 nodes, only 2 present'"
              ),
            hypothesis: z
              .string()
              .nullish()
              .describe(
                "Your CURRENT best explanation of the root cause and the next goal, restated in full every time."
              ),
            command: z
              .string()
              .describe(
                "The command line only. For Elasticsearch calls: METHOD and path, e.g. 'GET _cluster/health' or 'PUT _cluster/settings' (paths start with an underscore). Never put a JSON request body here; use the body field. Host commands are written as you'd type them in a shell."
              ),
            body: z
              .record(z.string(), z.unknown())
              .nullish()
              .describe(
                'JSON request body for PUT/POST Elasticsearch calls, as an object, e.g. {"persistent": {"cluster.routing.allocation.enable": null}}. Omit for GET and host commands.'
              ),
            reason: z
              .string()
              .nullish()
              .describe(
                "One short sentence to the engineer on why this command is next. Don't repeat the analysis."
              )
          })
        }),
        writePostMortem: tool({
          description:
            "Start drafting a post-mortem in the background. ONLY call this when the engineer explicitly asks for a post-mortem, incident report, or write-up. Never call it on your own.",
          inputSchema: z.object({}),
          // Only show the approval card when the post-mortem would actually start
          needsApproval: async () =>
            postMortemBlocker(
              lastClusterStatus(this.messages),
              this.state.postMortem.status
            ) === null,
          execute: async () => {
            const blocked = postMortemBlocker(
              lastClusterStatus(this.messages),
              this.state.postMortem.status
            );
            if (blocked) return { started: false, message: blocked };
            const workflowId = await this.runWorkflow("POSTMORTEM_WORKFLOW", {
              requestedAt: new Date().toISOString()
            });
            return {
              started: true,
              workflowId,
              message: "Drafting in the background; it will appear in a panel."
            };
          }
        })
      },
      stopWhen: stepCountIs(5),
      onFinish: ({ totalUsage }) => {
        console.log("[usage]", JSON.stringify(totalUsage));
      },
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
              facts?: unknown;
              hypothesis?: string;
            };
            const newFacts = normalizeFacts(input.facts);
            this.setState({
              ...this.state,
              facts: mergeFacts(this.state.facts, newFacts),
              commandsRun: input.command
                ? [
                    ...this.state.commandsRun,
                    `${new Date().toISOString().slice(0, 16)}Z  ${input.command}`
                  ]
                : this.state.commandsRun,
              hypothesis: input.hypothesis?.trim() || this.state.hypothesis
            });
          }
        }
        for (const part of content) {
          if (part.type === "tool-error") {
            console.error(
              "[tool error]",
              part.toolName,
              JSON.stringify(part.input),
              part.error
            );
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
