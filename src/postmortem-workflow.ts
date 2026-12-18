import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { ChatAgent } from "./server";
import { POSTMORTEM_PROMPT } from "./prompt";

type Params = { requestedAt: string };

export class PostMortemWorkflow extends AgentWorkflow<ChatAgent, Params> {
  async run(event: AgentWorkflowEvent<Params>, step: AgentWorkflowStep) {
    await step.mergeAgentState({
      postMortem: { status: "gathering", markdown: "" }
    });

    // Step 1: ask the agent (over RPC) for a condensed snapshot of the incident
    const snapshot = await step.do("gather incident data", async () => {
      return await this.agent.getIncidentSnapshot();
    });

    await step.mergeAgentState({
      postMortem: { status: "drafting", markdown: "" }
    });

    // Step 2: a dedicated LLM call. Retried on failure; the result is saved once it succeeds
    const markdown = await step.do(
      "draft post-mortem",
      {
        retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
        timeout: "2 minutes"
      },
      async () => {
        const res = await this.env.AI.run(
          "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
          {
            messages: [
              { role: "system", content: POSTMORTEM_PROMPT },
              { role: "user", content: snapshot }
            ],
            max_tokens: 2048
          }
        );
        const text = (res as { response?: string }).response?.trim();
        if (!text) throw new Error("Model returned an empty post-mortem");
        return text;
      }
    );

    // Step 3: save it to the agent's state (pushed live to the browser)
    await step.mergeAgentState({
      postMortem: {
        status: "done",
        markdown,
        createdAt: event.payload.requestedAt
      }
    });
    await step.reportComplete({ chars: markdown.length });
  }
}
