// Pure helpers behind the agent's code-side guards. No Workers or SDK imports,
// so they can be unit tested directly (see test/incident-helpers.test.ts).

// Minimal shape of a chat message: enough to read parts without the SDK types
export type ChatMessage = { role: string; parts: unknown[] };

type Part = {
  type: string;
  text?: string;
  output?: { engineerReply?: string };
};

export type ClusterStatus = "green" | "yellow" | "red" | "unknown";

// The most recent cluster status seen in pasted output. Computed in code, not by the model.
// Reads command outputs, and output pasted as a normal chat message (but not short comments).
export function lastClusterStatus(messages: ChatMessage[]): ClusterStatus {
  let status: ClusterStatus = "unknown";
  for (const msg of messages) {
    for (const part of msg.parts as Part[]) {
      let pasted: string | undefined;
      if (part.type === "tool-askEngineerToRun")
        pasted = part.output?.engineerReply;
      else if (
        msg.role === "user" &&
        part.type === "text" &&
        part.text &&
        !isPlainComment(part.text)
      ) {
        pasted = part.text;
      }
      const m = pasted?.match(/"status"\s*:\s*"(green|yellow|red)"/);
      if (m) status = m[1] as ClusterStatus;
    }
  }
  return status;
}

// Why a post-mortem can't start right now, or null if it can.
// Only a RED cluster blocks it: some incidents (e.g. disk flood stage) never touch
// cluster health, and their recovery is verified another way.
export function postMortemBlocker(
  health: ClusterStatus,
  postMortemStatus: string
): string | null {
  if (postMortemStatus === "gathering" || postMortemStatus === "drafting") {
    return "A post-mortem is already being drafted.";
  }
  if (health === "red") {
    return "Not started: the last cluster health seen is RED, so the incident isn't resolved. Help the engineer recover first, then verify with GET _cluster/health.";
  }
  return null;
}

// The engineer's most recent message, whether it was a normal chat message
// or sent as the output of a pending command.
export function lastEngineerText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i].parts as Part[];
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j];
      if (messages[i].role === "user" && p.type === "text" && p.text)
        return p.text;
      if (p.type === "tool-askEngineerToRun" && p.output?.engineerReply) {
        return p.output.engineerReply;
      }
    }
  }
  return "";
}

// True if writePostMortem was already called after the engineer's latest message
export function postMortemAlreadyCalled(messages: ChatMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i].parts as Part[];
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j];
      if (p.type === "tool-writePostMortem") return true;
      // Reached the engineer's latest message without seeing a call
      if (messages[i].role === "user" && p.type === "text") return false;
      if (p.type === "tool-askEngineerToRun" && p.output?.engineerReply)
        return false;
    }
  }
  return false;
}

// Does this message ask for a post-mortem?
export function isPostMortemRequest(text: string): boolean {
  return /post.?mortem|incident report|write.?up|write (this|it|all this) up/i.test(
    text
  );
}

// Short plain-text replies (corrections, context) as opposed to pasted command output
export function isPlainComment(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length < 300 && !/[{}[\]]|\n|\s{3,}/.test(t);
}

// The model sends `facts` in whatever shape it likes: Llama sends a newline-separated
// string, gpt-oss sends an array, or an empty object when there's nothing to report.
export function normalizeFacts(facts: unknown): string[] {
  const raw = Array.isArray(facts)
    ? facts
    : typeof facts === "string"
      ? facts.split("\n")
      : facts && typeof facts === "object"
        ? Object.values(facts)
        : [];
  return raw
    .map((f) =>
      String(f)
        .replace(/^[-*]\s*/, "")
        .trim()
    )
    .filter(Boolean);
}

// Add new facts: no duplicates, keep the newest 30
export function mergeFacts(
  existing: string[],
  added: string[],
  max = 30
): string[] {
  return [...new Set([...existing, ...added])].slice(-max);
}

// Models sometimes drop the leading underscore on API paths (cat/shards → _cat/shards)
export function normalizeCommand(cmd: string): string {
  return cmd.replace(
    /^(GET|POST|PUT|DELETE|HEAD)\s+\/?(cat|cluster|nodes|tasks|snapshot|ilm|index_template|security|license|ingest)\b/i,
    (_m, method: string, api: string) => `${method.toUpperCase()} _${api}`
  );
}
