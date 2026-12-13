import { createWorkersAI } from "workers-ai-provider";
import { callable, routeAgentRequest, type Schedule } from "agents";
import { getSchedulePrompt, scheduleSchema } from "agents/schedule";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  tool
} from "ai";
import { z } from "zod";
import { dedupeAiBinding } from "./dedupe-ai";
import { SYSTEM_PROMPT } from "./prompt";

type Incident = { facts: string[]; commandsRun: string[] };

export class ChatAgent extends AIChatAgent<Env, Incident> {
  initialState: Incident = { facts: [], commandsRun: [] };

  @callable()
  resetIncident() {
    this.setState(this.initialState);
  }
  maxPersistedMessages = 100;
  chatRecovery = true;
  // Wait for MCP connections to be re-established after hibernation before
  // processing a message, so MCP tools aren't intermittently missing.
  waitForMcpConnections = true;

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
    const mcpTools = this.mcp.getAITools();
    const workersai = createWorkersAI({ binding: dedupeAiBinding(this.env.AI) });
    const { facts, commandsRun } = this.state;
    const notebook = `## Incident notebook (established facts: trust these and do not re-ask)
    Facts:
    ${facts.length ? facts.map((f) => `- ${f}`).join("\n") : "- none yet"}

    Commands already run (do NOT ask for these again unless something changed):
    ${commandsRun.length ? commandsRun.map((c) => `- ${c}`).join("\n") : "- none yet"}`;

    const result = streamText({
      model: workersai("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
        sessionAffinity: this.sessionAffinity
      }),
        system: SYSTEM_PROMPT + "\n\n" + getSchedulePrompt({ date: new Date() }),
      // Prune old tool calls and reasoning to save tokens on long conversations
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages)
      }),
      tools: {
        // Client-side tool: no execute function. The browser shows a card,
        // the engineer runs the command and pastes the output, and that
        // becomes the tool result.
        askEngineerToRun: tool({
          description:
            "Ask the engineer to run ONE Elasticsearch command and send back the output. The result's engineerReply is whatever the engineer sent next: usually the command output, but it may be a question or comment.",          inputSchema: z.object({
            analysis: z
              .string()
              .optional()
              .describe(
                "Your interpretation of the PREVIOUS command's output: the key numbers, what they mean, and your current hypothesis. Leave empty for the first command."
              ),
            facts: z
              .string()
              .optional()
              .describe(
                "NEW durable facts learned from the previous output, one per line. E.g. 'Cluster should have 3 nodes, only 2 present' or 'metrics-2026.12.12: both primaries unassigned, NODE_LEFT, 0 replicas'"
              ),
            command: z
              .string()
              .describe(
                "Exact command in Kibana Dev Tools syntax, e.g. 'GET _cluster/health' or 'GET _cat/shards?v'. Elasticsearch API paths ALWAYS start with an underscore: _cluster, _cat, _nodes."
              ),
            reason: z
              .string()
              .optional()
              .describe("One sentence explaining why this is the next step")
          })                                   // closes z.object({
        })                                     // closes tool({
      },                                       // closes tools: {
      stopWhen: stepCountIs(5),
      abortSignal: options?.abortSignal,
      onStepFinish: ({ toolCalls, content }) => {
        for (const call of toolCalls) {
          console.log("[tool call]", call.toolName, JSON.stringify(call.input));
          if (call.toolName === "askEngineerToRun") {
            const input = call.input as { command?: string; facts?: string };
            const newFacts = (input.facts ?? "")
              .split("\n")
              .map((f) => f.replace(/^[-*]\s*/, "").trim())
              .filter(Boolean);
            this.setState({
              facts: [...this.state.facts, ...newFacts].slice(-30),
              commandsRun: input.command
                ? [...this.state.commandsRun, input.command]
                : this.state.commandsRun
            });
          }
        }
        // ...tool-error logging unchanged
      },
    });

    return result.toUIMessageStreamResponse({
      onError: (error) => {
        console.error("[stream error]", error);
        return error instanceof Error ? error.message : String(error);
      }
});
  }

  async executeTask(description: string, _task: Schedule<string>) {
    // Do the actual work here (send email, call API, etc.)
    console.log(`Executing scheduled task: ${description}`);

    // Notify connected clients via a broadcast event.
    // We use broadcast() instead of saveMessages() to avoid injecting
    // into chat history — that would cause the AI to see the notification
    // as new context and potentially loop.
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
