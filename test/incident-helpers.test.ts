import { describe, it, expect } from "vitest";
import {
  isPlainComment,
  isPostMortemRequest,
  lastClusterStatus,
  lastEngineerText,
  mergeFacts,
  normalizeCommand,
  normalizeFacts,
  postMortemAlreadyCalled,
  postMortemBlocker,
  type ChatMessage
} from "../src/incident-helpers";

// Small builders for chat messages in the shape the agent stores them
const user = (text: string): ChatMessage => ({
  role: "user",
  parts: [{ type: "text", text }]
});
const assistantText = (text: string): ChatMessage => ({
  role: "assistant",
  parts: [{ type: "text", text }]
});
const command = (cmd: string, engineerReply?: string): ChatMessage => ({
  role: "assistant",
  parts: [
    {
      type: "tool-askEngineerToRun",
      input: { command: cmd },
      ...(engineerReply !== undefined ? { output: { engineerReply } } : {})
    }
  ]
});
const postMortemCall = (): ChatMessage => ({
  role: "assistant",
  parts: [{ type: "tool-writePostMortem", output: { started: true } }]
});

const health = (status: string, pretty = true) =>
  pretty
    ? `{\n  "cluster_name" : "prod",\n  "status" : "${status}"\n}`
    : `{"cluster_name":"prod","status":"${status}"}`;

describe("lastClusterStatus", () => {
  it("is unknown before any health output", () => {
    expect(lastClusterStatus([user("cluster is red")])).toBe("unknown");
    expect(
      lastClusterStatus([user("hi"), command("GET _cluster/health")])
    ).toBe("unknown");
  });

  it("reads pretty-printed and compact JSON", () => {
    expect(
      lastClusterStatus([command("GET _cluster/health", health("red"))])
    ).toBe("red");
    expect(
      lastClusterStatus([
        command("GET _cluster/health", health("yellow", false))
      ])
    ).toBe("yellow");
  });

  it("returns the most recent status", () => {
    const msgs = [
      command("GET _cluster/health", health("red")),
      command("kubectl uncordon worker-3", "node/worker-3 uncordoned"),
      command("GET _cluster/health", health("green"))
    ];
    expect(lastClusterStatus(msgs)).toBe("green");
  });

  it("ignores a status mentioned in a short comment", () => {
    expect(lastClusterStatus([user('it says "status": "green" now')])).toBe(
      "unknown"
    );
  });

  it("reads health output pasted as a normal chat message", () => {
    const msgs = [
      command("GET _cluster/health", health("red")),
      user(health("green"))
    ];
    expect(lastClusterStatus(msgs)).toBe("green");
  });
});

describe("lastEngineerText", () => {
  it("returns a normal chat message", () => {
    expect(
      lastEngineerText([user("first"), assistantText("ok"), user("second")])
    ).toBe("second");
  });

  it("returns a reply sent as a command's output", () => {
    expect(
      lastEngineerText([
        user("hi"),
        command("GET _cluster/health", "is that safe?")
      ])
    ).toBe("is that safe?");
  });

  it("skips a command that hasn't been answered yet", () => {
    expect(lastEngineerText([user("hi"), command("GET _cluster/health")])).toBe(
      "hi"
    );
  });

  it("is empty for an empty chat", () => {
    expect(lastEngineerText([])).toBe("");
  });
});

describe("postMortemAlreadyCalled", () => {
  it("is false right after the request", () => {
    expect(postMortemAlreadyCalled([user("write up a post-mortem")])).toBe(
      false
    );
  });

  it("is true once the tool was called after the request (approval continuation)", () => {
    expect(
      postMortemAlreadyCalled([
        user("write up a post-mortem"),
        postMortemCall()
      ])
    ).toBe(true);
  });

  it("works when the request was sent as a command's output", () => {
    const msgs = [
      command("GET _cluster/health", "can you write a postmortem?"),
      postMortemCall()
    ];
    expect(postMortemAlreadyCalled(msgs)).toBe(true);
  });

  it("resets after a new engineer message", () => {
    const msgs = [
      user("post-mortem please"),
      postMortemCall(),
      user("write it up again")
    ];
    expect(postMortemAlreadyCalled(msgs)).toBe(false);
  });
});

describe("isPostMortemRequest", () => {
  it.each([
    "Can you write up a post-mortem?",
    "write a postmortem for this",
    "I need an incident report",
    "can you write this up",
    "write all this up for me"
  ])("matches %j", (text) => expect(isPostMortemRequest(text)).toBe(true));

  it.each(["GET _cluster/health", "the cluster is red", "what's next?"])(
    "does not match %j",
    (text) => expect(isPostMortemRequest(text)).toBe(false)
  );
});

describe("isPlainComment", () => {
  it("accepts short corrections", () => {
    expect(isPlainComment("there's only one node in this cluster")).toBe(true);
    expect(
      isPlainComment(
        "i think it's a problem with elastic. kubernetes seems fine"
      )
    ).toBe(true);
  });

  it("rejects pasted output", () => {
    expect(isPlainComment(health("red", false))).toBe(false);
    expect(isPlainComment("index  health pri\nlogs   red    2")).toBe(false);
    expect(isPlainComment("node/worker-3   uncordoned")).toBe(false);
  });

  it("rejects empty and very long text", () => {
    expect(isPlainComment("   ")).toBe(false);
    expect(isPlainComment("a".repeat(300))).toBe(false);
  });
});

describe("normalizeFacts", () => {
  it("splits Llama's newline-separated string", () => {
    expect(normalizeFacts("- Cluster is red\n* 0 replicas\n\n")).toEqual([
      "Cluster is red",
      "0 replicas"
    ]);
  });

  it("accepts gpt-oss's array", () => {
    expect(normalizeFacts(["Cluster is red", "  "])).toEqual([
      "Cluster is red"
    ]);
  });

  it("treats gpt-oss's empty object (and missing facts) as none", () => {
    expect(normalizeFacts({})).toEqual([]);
    expect(normalizeFacts(undefined)).toEqual([]);
    expect(normalizeFacts(null)).toEqual([]);
    expect(normalizeFacts("")).toEqual([]);
  });

  it("uses the values of a non-empty object", () => {
    expect(normalizeFacts({ a: "Cluster is red" })).toEqual(["Cluster is red"]);
  });
});

describe("mergeFacts", () => {
  it("removes exact duplicates and keeps order", () => {
    expect(mergeFacts(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("keeps only the newest facts", () => {
    const many = Array.from({ length: 35 }, (_, i) => `fact ${i}`);
    const merged = mergeFacts([], many);
    expect(merged).toHaveLength(30);
    expect(merged[0]).toBe("fact 5");
    expect(merged[29]).toBe("fact 34");
  });
});

describe("normalizeCommand", () => {
  it("adds the missing underscore", () => {
    expect(normalizeCommand("GET cat/shards?v")).toBe("GET _cat/shards?v");
    expect(normalizeCommand("get /cluster/health")).toBe("GET _cluster/health");
  });

  it("leaves correct and non-Elasticsearch commands alone", () => {
    expect(normalizeCommand("GET _cat/nodes?v")).toBe("GET _cat/nodes?v");
    expect(normalizeCommand("kubectl get pods -n elastic")).toBe(
      "kubectl get pods -n elastic"
    );
    expect(normalizeCommand("GET logs-*/_settings")).toBe(
      "GET logs-*/_settings"
    );
  });
});

describe("postMortemBlocker", () => {
  it("allows green, yellow and unknown (health never checked)", () => {
    expect(postMortemBlocker("green", "idle")).toBeNull();
    expect(postMortemBlocker("yellow", "idle")).toBeNull();
    expect(postMortemBlocker("unknown", "idle")).toBeNull();
    expect(postMortemBlocker("green", "done")).toBeNull();
  });

  it("blocks while the cluster is red", () => {
    expect(postMortemBlocker("red", "idle")).toMatch(/RED/);
  });

  it("blocks while a draft is in progress", () => {
    expect(postMortemBlocker("green", "drafting")).toMatch(/already/);
    expect(postMortemBlocker("green", "gathering")).toMatch(/already/);
  });
});
