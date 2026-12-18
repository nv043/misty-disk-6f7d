// Demo player: plays the engineer's side of a scenario from demo/ so reviewers
// can watch the agent work an incident without copy-pasting outputs.
//
// The agent is NOT scripted. It runs live and decides what to ask for. The player
// only answers: when a command card appears, it finds the matching output file in
// the scenario and sends it after a short delay. It also answers a few common
// questions (e.g. "how many nodes should there be?") and asks for a post-mortem
// once the fix has been applied. Approving the post-mortem is left to the human.

import { useCallback, useEffect, useRef, useState } from "react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { Button, Surface, Text } from "@cloudflare/kumo";

import {
  SCENARIOS,
  demoFile,
  findCommandInText,
  matchAnswer,
  newRun,
  resolveOutput,
  type RunState,
  type Scenario
} from "./demo-scenarios";

export { SCENARIOS, type Scenario };

const REPLY_DELAY_MS = 2500; // time to read the agent's analysis before the reply arrives
const MAX_STEPS = 30; // safety stop if the agent goes in circles
const MAX_FINALES = 2; // ask for the post-mortem again once if it was refused

type PendingCommand = {
  toolCallId: string;
  input?: { command?: string; analysis?: string };
};

function findPendingCommand(messages: UIMessage[]): PendingCommand | undefined {
  const last = messages[messages.length - 1];
  if (last?.role !== "assistant") return undefined;
  for (const p of last.parts) {
    if (
      isToolUIPart(p) &&
      getToolName(p) === "askEngineerToRun" &&
      p.state === "input-available"
    ) {
      return p as unknown as PendingCommand;
    }
  }
  return undefined;
}

function awaitingApproval(messages: UIMessage[]): boolean {
  const last = messages[messages.length - 1];
  return !!last?.parts.some(
    (p) => isToolUIPart(p) && p.state === "approval-requested"
  );
}

// ── Hook ───────────────────────────────────────────────────────────────

export type DemoPhase = "idle" | "starting" | "running" | "done" | "stuck";

export function useDemoPlayer(opts: {
  messages: UIMessage[];
  isStreaming: boolean;
  postMortemStatus?: string;
  sendText: (text: string) => void;
  addToolOutput: (args: { toolCallId: string; output: unknown }) => void;
  resetChat: () => void;
}) {
  const {
    messages,
    isStreaming,
    postMortemStatus,
    sendText,
    addToolOutput,
    resetChat
  } = opts;
  const [scenario, setScenario] = useState<Scenario | null>(null);
  const [phase, setPhase] = useState<DemoPhase>("idle");
  const [paused, setPaused] = useState(false);
  const run = useRef<RunState>(newRun());

  const start = useCallback(
    (s: Scenario) => {
      run.current = newRun();
      resetChat();
      setScenario(s);
      setPaused(false);
      setPhase("starting");
    },
    [resetChat]
  );

  const stop = useCallback(() => {
    setScenario(null);
    setPhase("idle");
    setPaused(false);
  }, []);

  const pause = useCallback(() => setPaused(true), []);
  const resume = useCallback(() => setPaused(false), []);

  useEffect(() => {
    if (!scenario || paused || isStreaming) return;
    const r = run.current;

    // 1. Wait for the cleared chat, then send the opening message
    if (phase === "starting") {
      if (messages.length > 0) return;
      const t = setTimeout(() => {
        const opening = scenario.openingFile
          ? `${scenario.opening}\n\n${demoFile(scenario.id, scenario.openingFile)}`
          : scenario.opening;
        sendText(opening);
        setPhase("running");
      }, 800);
      return () => clearTimeout(t);
    }
    if (phase !== "running") return;

    if (postMortemStatus === "done") {
      setPhase("done");
      return;
    }
    if (r.steps >= MAX_STEPS) {
      setPhase("stuck");
      return;
    }
    // The post-mortem approval is left to the human
    if (awaitingApproval(messages)) return;

    // 2. A command card is waiting: answer with the matching output file
    const pending = findPendingCommand(messages);
    if (pending) {
      if (r.handled.has(pending.toolCallId)) return;
      const t = setTimeout(() => {
        r.handled.add(pending.toolCallId);
        r.steps++;
        const command = pending.input?.command ?? "";
        const answer = matchAnswer(scenario, r, pending.input?.analysis ?? "");
        const output = resolveOutput(scenario, r, command);
        const reply = [answer, output ?? scenario.unknownCommand]
          .filter(Boolean)
          .join("\n\n");
        addToolOutput({
          toolCallId: pending.toolCallId,
          output: { engineerReply: reply }
        });
      }, REPLY_DELAY_MS);
      return () => clearTimeout(t);
    }

    // 3. The agent replied in plain text: answer its question, or ask for the post-mortem
    const last = messages[messages.length - 1];
    if (last?.role !== "assistant") return;
    const key = `${last.id}:${last.parts.length}`;
    if (r.handled.has(key)) return;
    // After asking for the post-mortem, only continue if it didn't start (e.g. the agent
    // first wants a verification command), and only up to MAX_FINALES asks.
    const postMortemIdle = !postMortemStatus || postMortemStatus === "idle";
    if (r.finales > 0 && (!postMortemIdle || r.finales >= MAX_FINALES)) return;
    const t = setTimeout(() => {
      r.handled.add(key);
      r.steps++;
      const text = last.parts
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n");
      let reply = matchAnswer(scenario, r, text);
      if (!reply) {
        const ran = findCommandInText(scenario, r, text);
        if (ran) reply = `Ran ${ran.command}:\n\n${ran.output}`;
      }
      if (!reply && r.fixed) {
        reply = scenario.finale;
        r.finales++;
      }
      sendText(reply ?? scenario.defaultReply);
    }, REPLY_DELAY_MS);
    return () => clearTimeout(t);
  }, [
    scenario,
    phase,
    paused,
    isStreaming,
    messages,
    postMortemStatus,
    sendText,
    addToolOutput
  ]);

  return {
    scenario,
    phase,
    paused,
    waitingForApproval: phase === "running" && awaitingApproval(messages),
    start,
    stop,
    pause,
    resume
  };
}

// ── UI ─────────────────────────────────────────────────────────────────

type DemoPlayer = ReturnType<typeof useDemoPlayer>;

// Scenario picker for the header
export function DemoPicker({
  demo,
  disabled
}: {
  demo: DemoPlayer;
  disabled?: boolean;
}) {
  return (
    <select
      aria-label="Play a demo scenario"
      className="px-2 py-1.5 text-sm rounded-lg border border-kumo-line bg-kumo-base text-kumo-default"
      value=""
      disabled={disabled}
      onChange={(e) => {
        const s = SCENARIOS.find((x) => x.id === e.target.value);
        if (s) demo.start(s);
      }}
    >
      <option value="">▶ Play a demo…</option>
      {SCENARIOS.map((s) => (
        <option key={s.id} value={s.id}>
          {s.title}
        </option>
      ))}
    </select>
  );
}

// Status banner shown above the input while a demo is playing
export function DemoBanner({ demo }: { demo: DemoPlayer }) {
  if (!demo.scenario) return null;

  let status: string;
  if (demo.phase === "done")
    status = "Demo complete. The post-mortem is below.";
  else if (demo.phase === "stuck")
    status =
      "The agent went in circles, so the demo stopped. You can take over in the chat.";
  else if (demo.waitingForApproval)
    status =
      "👉 Your turn: approve the post-mortem card. That step is always a human decision.";
  else if (demo.paused)
    status = "Paused. Type in the chat to take over, or resume.";
  else
    status =
      "Playing the engineer: outputs are sent automatically. The agent's reasoning is live.";

  return (
    <Surface className="max-w-3xl mx-auto mb-2 px-4 py-2 rounded-xl ring ring-kumo-line flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <Text size="xs" bold>
          Demo: {demo.scenario.title}
        </Text>
        <div>
          <Text size="xs" variant="secondary">
            {status}
          </Text>
        </div>
      </div>
      {demo.phase === "running" &&
        (demo.paused ? (
          <Button size="sm" variant="secondary" onClick={demo.resume}>
            Resume
          </Button>
        ) : (
          <Button size="sm" variant="secondary" onClick={demo.pause}>
            Pause
          </Button>
        ))}
      <Button size="sm" variant="secondary" onClick={demo.stop}>
        {demo.phase === "done" || demo.phase === "stuck" ? "Close" : "Stop"}
      </Button>
    </Surface>
  );
}
