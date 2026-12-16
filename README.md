# Elasticsearch On-Call Copilot

An AI assistant for engineers who get paged about an Elasticsearch cluster. You describe the problem, and it walks you through the investigation one command at a time: what to run, what the output means, what to check next, how to fix it, and how to confirm the fix. When you're done, it writes the post-mortem.

Built on Cloudflare with the Agents SDK, Workers AI (gpt-oss-120b), Durable Objects and Workflows.

**Live demo:** https://misty-disk-6f7d.shy-flower-2c4f.workers.dev/ (pick a scenario from ▶ Play a demo)

---

## Why this exists

When a cluster goes red at 3 a.m., the hard part isn't typing commands. It's knowing which command to run next, reading 80 lines of `_cat/shards` output correctly while half asleep, and not doing something destructive in a panic. This agent acts like a calm senior engineer sitting next to you.

It is **read-only by design**. The agent never connects to your cluster. It suggests a command, you run it (in Kibana Dev Tools or a terminal), and you paste the output back. A human runs every command and the agent never needs credentials. That's the right safety posture for an AI tool near production infrastructure.

## Assignment requirements

| Requirement | Implementation |
|---|---|
| **LLM** | gpt-oss-120b (`@cf/openai/gpt-oss-120b`) on Workers AI. Started on the recommended Llama 3.3 70B; see [Choosing the model](#choosing-the-model) |
| **Workflow / coordination** | A Durable Object agent runs the multi-step investigation loop; a **Cloudflare Workflow** generates the post-mortem in durable, retryable steps, with human approval before it starts |
| **User input via chat** | React chat UI served from Workers static assets, connected to the agent over WebSocket |
| **Memory / state** | Chat history saved in the Durable Object's SQLite, plus an **incident notebook** (facts, a timestamped command timeline, the current hypothesis) kept in agent state and put back into the prompt every turn |

## Architecture

```
Browser (React chat UI; one agent instance per browser)
   │  WebSocket
   ▼
ChatAgent (Durable Object, AIChatAgent)
   │  gpt-oss-120b via Workers AI
   │
   │  Tools:
   │   • askEngineerToRun (client-side): shows a command; the engineer's next message is its output
   │   • writePostMortem  (server-side, needs approval): starts the Workflow
   │
   │  State (persisted in the Durable Object's SQLite, synced live to the browser):
   │   • facts[]         established facts, deduplicated (incl. the engineer's own corrections)
   │   • commandsRun[]   timeline, timestamped by code (not by the model)
   │   • hypothesis      current root-cause theory and goal (replaced each turn)
   │   • postMortem      status + markdown
   │
   │  this.runWorkflow("POSTMORTEM_WORKFLOW")
   ▼
PostMortemWorkflow (Cloudflare Workflow)
   1. gather   → RPC to the agent: notebook + timeline + condensed transcript
   2. draft    → separate LLM call with its own post-mortem prompt (retries on failure)
   3. save     → merged into agent state → panel appears in the UI
```

## How it works

### The investigation loop

1. The engineer describes the problem ("I got paged, the EU cluster is red").
2. The model calls `askEngineerToRun` with a command, an `analysis` of the previous output, any new `facts`, and its current `hypothesis`.
3. The UI shows the analysis and the command, with a Copy button.
4. Whatever the engineer sends next becomes that tool's result. Usually it's the command output, but it can be a question ("is that safe?") or a correction ("there's only one node"), and the agent responds to it.
5. The code records the facts, timestamps the command, and updates the hypothesis in agent state, then puts all of it into the next turn's system prompt.

The system prompt (`src/prompt.ts`) structures the investigation as **diagnose → fix → verify**. It contains:

- branching diagnosis paths, not a flat checklist
- a reference for reading `allocation/explain` deciders, which is usually where the answer is
- playbooks for missing nodes and Kubernetes scheduling problems
- the Elasticsearch facts the models got wrong during testing (replica promotion, disk watermarks, what a blank `docs.count` means)

### Memory: the incident notebook

The notebook is a structured, persistent summary of the incident that's rebuilt into the system prompt every turn:

```
## Incident notebook
Current time (UTC): 2026-12-14T16:23Z
Last cluster status seen in pasted output: RED
Facts (established: trust these, don't re-ask): ...
Commands already run (UTC): ...
CURRENT HYPOTHESIS AND GOAL: es-data-3 is Pending because worker-3 is cordoned...
```

It does three jobs:

- **Keeps the investigation on track.** The hypothesis goes *last* in the system prompt on purpose. Models pay the most attention to the start and end of their input, and this keeps the agent working toward a fix instead of collecting more diagnostics. The hypothesis is also explicitly revisable when new evidence or the engineer contradicts it (see [Lessons learned](#lessons-learned-and-debugging-notes)).
- **Survives long transcripts.** Pasted output is large. The notebook carries the important facts forward however long the conversation gets. This mattered most with Llama 3.3's 24k context window.
- **Grounds the post-mortem.** The timeline and facts come from state, so the write-up doesn't depend on the model remembering them.

### The post-mortem Workflow

When the engineer asks for a write-up, the agent starts a Workflow instead of writing it in chat:

- **Separate context:** the draft uses its own LLM call with a condensed incident snapshot, rather than competing with the whole conversation for context (the in-chat version kept getting cut off).
- **Durable:** each step is saved and retried on failure.
- **Grounded:** the timeline comes from timestamps recorded by code, so the model can't invent them.
- **Gated:** it needs human approval, and it refuses to start while the last cluster health seen is red. Other statuses are allowed, including *unknown*: some incidents (like disk flood stage) never touch cluster health and are verified another way, and the post-mortem says how.

## Design decisions

**The LLM proposes, the code enforces.** The biggest lesson of this project. Rules in the prompt are suggestions that the model follows most of the time. Anything that has to be right is enforced in code:

| Behavior | Prompt rule alone | Enforced in code |
|---|---|---|
| Don't claim the cluster is green without evidence | Ignored once ("health is now green" with no output) | Last health status is parsed from pasted output and put in the notebook |
| Only write a post-mortem when asked | Called it unprompted | Approval required; the request is detected in code and the tool is forced once |
| Don't retry a refused post-mortem | Retried in a loop | `prepareStep` removes the tool for the rest of the turn after a refusal |
| Don't keep re-calling a started post-mortem | Repeated approval cards | Tool is not forced again once called; `toolChoice: "none"` after it starts |
| Don't write up an incident that's still broken | Would happily do it | `postMortemBlocker` refuses while the last health seen is red |
| Don't invent timestamps | Invented them | Timestamps recorded by code at each tool call |
| Remember the engineer's corrections | Acknowledged, then ignored | Short plain-text replies are recorded as facts in code |

**A client-side tool for commands, rather than plain text.** Llama 3.3 has a strong built-in habit of calling tools, so when it was asked to write commands as text it kept emitting fake tool calls as JSON. Giving it a real tool (`askEngineerToRun`) turned that habit into a feature and gave the code structured data (command → output → facts) to work with. The design carried over unchanged to gpt-oss-120b.

**The engineer's next message is the tool result.** An earlier version had a separate paste box inside each command card, which felt awkward. Now the normal chat box is the paste box. Anything sent while a command is waiting becomes its result, and the model works out whether it's output, a question, or a correction.

**Lenient tool schemas.** Different models produce different shapes for the same field: Llama sent `facts` as a newline-separated string; gpt-oss sent an array, an empty object, or `null` when it had nothing to report. Models express "nothing" in many ways (missing, `""`, `[]`, `{}`, `null`), so every optional field is `.nullish()`, `facts` accepts any of those shapes, and the code normalizes them. Switching models doesn't break tool calls.

**No JSON inside strings.** Commands with a request body (`PUT _cluster/settings {...}`) made gpt-oss fumble the nested escaping (JSON inside a string inside a JSON tool call) and write the whole call as plain text. The tool now takes the body as its own `body` object field, and the UI joins command and body for display and copying.

### Choosing the model

I started on Llama 3.3 70B as the assignment recommends, and most of the prompt and code-side guards were built against it. It handled the first scenario well after tuning, but testing more scenarios showed its limits. Each prompt fix shifted the failures somewhere else: it fixated on wrong hypotheses, used the wrong API paths, and in one case described output that contradicted what it had just read, with details copied from the prompt's own text.

Switching to **gpt-oss-120b** on Workers AI was a one-line change and immediately handled all four demo scenarios much better. It also has a 128k context window (vs. 24k). The code-side guards stayed in place, because they don't depend on the model behaving well.

## Lessons learned and debugging notes

- **Token duplication in `workers-ai-provider` 3.3.1.** With Llama 3.3, every token arrived twice ("ToTo start start"). Reading the provider's source showed it takes text from both the native `response` field and the OpenAI-style `choices[0].delta.content` in the same streaming event, with nothing to remove duplicates, and Llama 3.3 fills in both. The same bug doubled tool-call arguments, which produced invalid JSON. Fixed with a small wrapper around the AI binding (`src/dedupe-ai.ts`) that removes the duplicate field before the provider reads it. Upgrading to provider 4.x wasn't possible because it requires AI SDK v7, and the Agents SDK is still on v6. The first version of the wrapper dropped the native copy whenever both fields were present; after the switch to gpt-oss, where the two fields aren't duplicates, that risked silently losing fragments. It now only removes **exact** duplicates, and is only applied when the model is Llama.
- **Tool calls written as text.** Llama 3.3 consistently failed to mix text and a tool call in one reply. Once it starts writing prose, the tool call comes out as plain JSON. Fixed by moving the explanation into an `analysis` field of the tool itself.
- **The starter's message pruning deleted the evidence.** The template prunes old tool calls to save tokens. In this design every pasted output *is* a tool result, so the agent forgot earlier outputs after two turns and asked for the same commands again. Pruning was removed, and the notebook carries the important facts forward.
- **Tuning against one scenario overfits.** The prompt was tuned against a single Kubernetes incident until it worked well. A second scenario (a single-node cluster stuck on yellow) exposed gaps in general reasoning, especially reading allocation deciders. That led to the decider reference and a suite of four scenarios that every prompt change is tested against.
- **A fix in one scenario caused a failure in another.** The notebook's "your next step must move toward this goal" line stopped the agent wandering in the Kubernetes scenario, but caused tunnel vision in the single-node one: it kept looking for "missing" nodes after the engineer said there was only one. The fix was to make the hypothesis explicitly revisable, and to record the engineer's corrections as facts in code.
- **A guard can be too strict.** The post-mortem originally required a pasted green or yellow `_cluster/health`. In the disk flood-stage scenario the cluster was green the whole time and the agent (correctly) never checked it, so the guard refused a valid post-mortem. It now only blocks on RED, and the post-mortem prompt describes how recovery was actually verified when health is unknown.
- **Finding the limits of the model's knowledge.** Failures fell into distinct types, each with its own fix: missing facts (add them to the prompt), failure to connect facts (write a playbook), losing track of the process (phases, and the hypothesis in state), ignoring rules (enforce in code), information no model could have (ask the human: expected node count, deployment type), and plain model capability (switch models).

## Known limitations

- The model can still get details wrong or take a suboptimal path. The scenarios in `demo/` are the regression tests I used, not a guarantee of coverage.
- Every turn re-sends the full transcript, so long incidents use more tokens.
- Post-mortem drafts can still misjudge things (e.g. incident duration) and are meant to be edited by a human.
- `internal error; reference = ...` lines sometimes appear in local dev while the app is idle. They appear to be noise from the local dev server's remote connection and don't affect requests.
- gpt-oss-120b occasionally writes a tool call as plain text instead of calling the tool. The demo player recovers it; in normal use the engineer sees raw JSON for that turn.
- The stronger model's mistakes are subtler: in testing it applied a fix to one index out of six, aimed for 95% disk instead of the 90% that lifts a read-only block, and once called a correct "green" status "incorrect." Its configuration advice needs human review, which is why a human runs every command.

## Demo scenarios

Reviewers probably don't have a broken Elasticsearch cluster, so `demo/` contains command outputs from four realistic incidents.

**The easy way:** open the app and pick a scenario from **▶ Play a demo** in the header. The app plays the engineer: each time the agent asks for a command, it sends the matching output from the scenario after a short pause, answers the agent's common questions ("how many nodes should there be?"), and runs commands the agent writes in plain text instead of a command card. **The agent itself is not scripted.** It runs live and decides what to ask for, so every run is a real investigation. When the fix has been applied, the player asks for a post-mortem, and approving it is left to you. Type in the chat at any point to take over.

**By hand:** each scenario's README explains the situation, gives an opening message to type, and lists which file to paste for each command. Click **Clear** to start a fresh incident between scenarios.

| Scenario | Opening message | What it tests |
|---|---|---|
| [`k8s-cordoned-node`](./demo/k8s-cordoned-node/) | "I got paged, the elastic cluster is red" | Following a cause from Elasticsearch into Kubernetes; fix, verify, post-mortem |
| [`single-node-yellow`](./demo/single-node-yellow/) | "Our dev elastic cluster has been yellow for days" | Reading allocation deciders (`same_shard`); not assuming nodes are missing; fixing the template, not just the indices |
| [`allocation-disabled-after-restart`](./demo/allocation-disabled-after-restart/) | "We finished a rolling restart an hour ago and prod-search is still yellow" | The `enable` decider; checking cluster settings |
| [`disk-flood-stage`](./demo/disk-flood-stage/) | "Logstash is failing to write to elastic, but the cluster says green" | Not stopping at "green"; disk watermarks and read-only blocks; treating `DELETE` carefully |

After a scenario's cluster is healthy again, ask *"Can you write up a post-mortem?"*, approve the card, and the draft appears in a panel.

### How I tested it

I didn't have broken clusters to test against, so I used a second Claude conversation as a simulated environment: I described a failure scenario (e.g. "single-node dev cluster with replicas set to 1") and had it play the cluster, producing realistic output for whatever command the agent asked for. I checked the simulated output against my own Elasticsearch experience, and the best runs became the `demo/` scenarios. The same conversation also graded the agent's runs, and near the end it corrected and extended the demo output files.

## Running locally

```bash
npm install
npx wrangler login      # Workers AI has no local simulator; dev uses your Cloudflare account
npm run dev             # http://localhost:5173
```

Deploy:

```bash
npm run deploy
```


## Tests

```bash
npm test
```

83 unit tests (Vitest) cover the deterministic code, mainly the code-side guards and the demo data:

- **Streaming fix:** `dedupe-ai.ts` against real doubled events, events split across chunks, and fields that differ (which must be kept).
- **Guards:** parsing the last cluster status from pasted output (in command cards or pasted as a normal message), the post-mortem gate, detecting post-mortem requests, the approval-loop check, telling corrections apart from pasted output.
- **Model-shape tolerance:** `facts` as Llama's string, gpt-oss's array, empty object and `null` (each one was a real bug).
- **Demo player:** command matching before and after the fix, tolerance for a missing underscore, answering only real questions, running commands the agent wrote in plain text.
- **Demo data:** every `scenario.json` parses, every regex compiles, every referenced output file exists, and the Kubernetes scenario's full path returns the right outputs before and after the fix.

The model's *behavior* isn't unit tested; it isn't deterministic. That's covered by the demo scenarios (see Future work for automating them).

## Project structure

```
src/
  server.ts               ChatAgent: tools, notebook state, code-side guards
  incident-helpers.ts     Pure functions behind the guards (status parsing, post-mortem checks, facts)
  prompt.ts               System prompt (diagnosis paths, decider reference, playbooks, facts) + post-mortem prompt
  postmortem-workflow.ts  PostMortemWorkflow (AgentWorkflow): gather → draft → save
  dedupe-ai.ts            Workaround for the duplicated-token streaming bug
  app.tsx                 Chat UI: command bubbles, reply routing, post-mortem panel
  demo-player.tsx         "Play a demo": React hook + UI
  demo-scenarios.ts       Scenario loading and command → output matching
  demo-files.ts           Bundles demo/ into the frontend at build time
test/                     Vitest unit tests
demo/                     Four incident scenarios: sample outputs, walkthrough READMEs,
                          and scenario.json (command → output file, scripted answers)
PROMPTS.md                AI-assisted development prompt history
```

## Cost ##
A full demo scenario, including the post-mortem, averages about 40k input tokens and 1.5k output tokens with gpt-oss-120b, roughly $0.015 per run (measured over 2 runs; range $0.014–$0.017; about 1,400 neurons, so the free tier covers about 7 runs a day). A similar session on Llama 3.3 used about 3,750 neurons. Input tokens dominate (over 95%) because every turn re-sends the full transcript; context compaction (see Future work) would cut this the most.


## Future work

These ideas would turn this into a product. They were left out deliberately to keep the scope right for the assignment.

- **Slack instead of a web UI.** Each Slack thread becomes an incident and maps to its own agent instance. Teammates can join and see every command and output. Cloudflare has an Agents SDK Slack example to build from.
- **Context from ops channels.** At the start of an incident, read recent messages in channels like `#ops` / `#k8s-maintenance` and pull out relevant events ("worker-3 being drained for maintenance at 10:00"). In the Kubernetes demo scenario, that would have pointed straight at the root cause.
- **Long-term incident memory.** When an incident closes, a Workflow writes a structured record (cluster, node, index, symptom, root cause, fix) to a shared knowledge-base Durable Object. New incidents look up past ones, and recurring patterns ("es-data-3, disk, 1st of every month") are **computed in SQL** rather than left for the LLM to notice.
- **Team runbooks via retrieval.** Sync Confluence runbooks into Cloudflare AI Search and retrieve only the sections relevant to the current hypothesis, citing the source page. This scales better than putting everything in the system prompt.
- **Context compaction.** Summarize old command outputs into the notebook and drop the raw text, to keep long incidents cheap.
- **Automated scenario tests.** The demo player already answers the agent from `scenario.json`; the next step is running it headless after every prompt change, with checks on each transcript (asked for the right command, didn't repeat itself, never claimed green early) and pass rates over several runs.



## AI-assisted development

This project was built with an AI coding assistant, as encouraged by the assignment. The full prompt history is in [`PROMPTS.md`](./PROMPTS.md). The domain knowledge, scenario design and testing are mine: I ran each scenario, found where the agent went wrong, and decided whether the fix belonged in the prompt, in a playbook, in code, or in the choice of model.
