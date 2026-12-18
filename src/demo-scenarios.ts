// Scenario data and matching logic for the demo player. No React here, so it
// can be unit tested directly (see test/demo-scenarios.test.ts).

import { DEMO_FILES } from "./demo-files";
import { normalizeCommand } from "./incident-helpers";

export type FileRef = string | string[];

export type ScenarioResponse = {
  match: string; // regex tested against the command the agent asked for
  file?: FileRef; // same output before and after the fix
  before?: FileRef; // output before the fix
  after?: FileRef; // output after the fix (arrays are used in order, last one repeats)
  fixes?: boolean; // sending this output means the fix has been applied
};

export type ScenarioAnswer = { match: string; reply: string };

export type Scenario = {
  id: string;
  title: string;
  opening: string;
  openingFile?: string;
  responses: ScenarioResponse[];
  answers: ScenarioAnswer[];
  defaultReply: string;
  unknownCommand: string;
  finale: string;
};

export type RunState = {
  fixed: boolean;
  counters: Record<string, number>;
  handled: Set<string>;
  usedAnswers: Set<number>;
  ran: Set<string>; // first lines of commands already answered
  finales: number; // how many times the player has asked for the post-mortem
  steps: number;
};

export function demoFile(scenarioId: string, name: string): string {
  return (
    DEMO_FILES[`../demo/${scenarioId}/${name}`] ??
    `[missing demo file: ${name}]`
  );
}

export function parseScenarios(files: Record<string, string>): Scenario[] {
  return Object.entries(files)
    .filter(([path]) => path.endsWith("/scenario.json"))
    .map(
      ([path, text]) =>
        ({ id: path.split("/")[2], ...JSON.parse(text) }) as Scenario
    )
    .sort((a, b) => a.title.localeCompare(b.title));
}

export const SCENARIOS: Scenario[] = parseScenarios(DEMO_FILES);

export const newRun = (): RunState => ({
  fixed: false,
  counters: {},
  handled: new Set(),
  usedAnswers: new Set(),
  ran: new Set(),
  finales: 0,
  steps: 0
});

export function toList(ref: FileRef | undefined): string[] {
  return ref === undefined ? [] : Array.isArray(ref) ? ref : [ref];
}

// Which output file answers this command, honoring before/after-fix state.
// Updates the run state (per-response counters, fixed flag).
export function resolveFile(
  s: Scenario,
  run: RunState,
  command: string
): string | null {
  // Match on the corrected command, so "PUT cluster/settings" still finds "_cluster/settings"
  const firstLine = normalizeCommand(command.trim()).split("\n")[0];
  for (let i = 0; i < s.responses.length; i++) {
    const r = s.responses[i];
    if (!new RegExp(r.match, "i").test(firstLine)) continue;
    const phase = run.fixed ? "after" : "before";
    const files = toList(
      r.file ?? (run.fixed ? (r.after ?? r.before) : r.before)
    );
    if (files.length === 0) continue;
    const key = `${i}:${phase}`;
    const n = run.counters[key] ?? 0;
    run.counters[key] = n + 1;
    if (r.fixes) run.fixed = true;
    run.ran.add(firstLine);
    return files[Math.min(n, files.length - 1)];
  }
  return null;
}

export function resolveOutput(
  s: Scenario,
  run: RunState,
  command: string
): string | null {
  const name = resolveFile(s, run, command);
  return name === null ? null : demoFile(s.id, name);
}

// If the agent wrote a command in plain text instead of a command card
// (e.g. "please run GET _cluster/health"), find it so the player can "run" it.
// Commands that were already run are skipped, so a closing summary that repeats
// the fix doesn't get run again.
const COMMAND_LINE =
  /^(GET|PUT|POST|DELETE|HEAD|kubectl|sudo|systemctl|journalctl|curl)\b/i;

export function findCommandInText(
  s: Scenario,
  run: RunState,
  text: string
): { command: string; output: string } | null {
  const lines = text.split("\n").map((l) => l.replace(/`/g, "").trim());
  for (const line of lines) {
    if (!COMMAND_LINE.test(line)) continue;
    if (run.ran.has(normalizeCommand(line))) continue;
    const output = resolveOutput(s, run, line);
    if (output !== null) return { command: line, output };
  }
  return null;
}

// The sentences in a piece of text that are questions
export function questionsIn(text: string): string[] {
  return text
    .split(/(?<=[?.!])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.endsWith("?"));
}

// Answer a question the agent asked (each scripted answer is used once).
// Only questions count: an analysis that merely mentions "Kubernetes" isn't asking.
export function matchAnswer(
  s: Scenario,
  run: RunState,
  text: string
): string | null {
  const questions = questionsIn(text).join("\n");
  if (!questions) return null;
  for (let i = 0; i < s.answers.length; i++) {
    if (run.usedAnswers.has(i)) continue;
    if (new RegExp(s.answers[i].match, "i").test(questions)) {
      run.usedAnswers.add(i);
      return s.answers[i].reply;
    }
  }
  return null;
}
