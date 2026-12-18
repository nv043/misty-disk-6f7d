import { describe, it, expect } from "vitest";
import { DEMO_FILES } from "../src/demo-files";
import {
  SCENARIOS,
  questionsIn,
  findCommandInText,
  matchAnswer,
  newRun,
  resolveFile,
  toList,
  type Scenario
} from "../src/demo-scenarios";

// ── Matching logic, on a small made-up scenario ─────────────────────────

const fake: Scenario = {
  id: "fake",
  title: "Fake",
  opening: "help",
  responses: [
    { match: "allocation/explain", file: "explain.json" },
    {
      match: "_cluster/health",
      before: "red.json",
      after: ["yellow.json", "green.json"]
    },
    { match: "uncordon", file: "uncordoned.txt", fixes: true },
    { match: "_cat/nodes", before: "nodes-2.txt", after: "nodes-3.txt" }
  ],
  answers: [{ match: "how many nodes", reply: "3 nodes" }],
  defaultReply: "not sure",
  unknownCommand: "no output",
  finale: "post-mortem please"
};

describe("resolveFile", () => {
  it("matches the first response whose regex fits", () => {
    expect(resolveFile(fake, newRun(), "GET _cluster/allocation/explain")).toBe(
      "explain.json"
    );
  });

  it("only looks at the command's first line", () => {
    expect(
      resolveFile(fake, newRun(), 'GET _cat/nodes?v\n{"_cluster/health": 1}')
    ).toBe("nodes-2.txt");
  });

  it("matches commands with a missing underscore", () => {
    expect(resolveFile(fake, newRun(), "GET cluster/health")).toBe("red.json");
  });

  it("returns null for unknown commands", () => {
    expect(resolveFile(fake, newRun(), "kubectl get events")).toBeNull();
  });

  it("switches to after-fix outputs once the fix command is run", () => {
    const run = newRun();
    expect(resolveFile(fake, run, "GET _cluster/health")).toBe("red.json");
    expect(resolveFile(fake, run, "GET _cat/nodes")).toBe("nodes-2.txt");
    expect(resolveFile(fake, run, "kubectl uncordon worker-3")).toBe(
      "uncordoned.txt"
    );
    expect(run.fixed).toBe(true);
    expect(resolveFile(fake, run, "GET _cat/nodes")).toBe("nodes-3.txt");
  });

  it("walks through an after-fix sequence, then repeats the last one", () => {
    const run = newRun();
    resolveFile(fake, run, "kubectl uncordon worker-3");
    expect(resolveFile(fake, run, "GET _cluster/health")).toBe("yellow.json");
    expect(resolveFile(fake, run, "GET _cluster/health")).toBe("green.json");
    expect(resolveFile(fake, run, "GET _cluster/health")).toBe("green.json");
  });
});

describe("findCommandInText", () => {
  it("runs a fix command written in plain text (with backticks)", () => {
    const run = newRun();
    const found = findCommandInText(
      fake,
      run,
      "Run this to fix it:\n```\nkubectl uncordon worker-3\n```"
    );
    expect(found?.command).toBe("kubectl uncordon worker-3");
    expect(found?.output).toContain("uncordoned.txt");
    expect(run.fixed).toBe(true);
  });

  it("runs a non-fix command asked for in text", () => {
    const found = findCommandInText(
      fake,
      newRun(),
      "Please run:\nGET _cluster/health"
    );
    expect(found?.output).toContain("red.json");
  });

  it("skips commands that were already run (closing summaries)", () => {
    const run = newRun();
    resolveFile(fake, run, "kubectl uncordon worker-3");
    expect(
      findCommandInText(
        fake,
        run,
        "We fixed it with:\nkubectl uncordon worker-3"
      )
    ).toBeNull();
  });

  it("ignores prose and unknown commands", () => {
    expect(
      findCommandInText(fake, newRun(), "Let's check health next.")
    ).toBeNull();
    expect(findCommandInText(fake, newRun(), "kubectl get events")).toBeNull();
  });
});

describe("questionsIn", () => {
  it("splits sentences and keeps only questions", () => {
    expect(
      questionsIn(
        "Status is red. How many nodes? Run this.\nIs it on Kubernetes?"
      )
    ).toEqual(["How many nodes?", "Is it on Kubernetes?"]);
  });
});

describe("matchAnswer", () => {
  it("answers a matching question once", () => {
    const run = newRun();
    expect(
      matchAnswer(fake, run, "How many nodes should this cluster have?")
    ).toBe("3 nodes");
    expect(matchAnswer(fake, run, "How many nodes again?")).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(matchAnswer(fake, newRun(), "Is Kibana up?")).toBeNull();
  });

  it("ignores statements that only mention the topic", () => {
    expect(
      matchAnswer(fake, newRun(), "We know how many nodes are present: two.")
    ).toBeNull();
  });

  it("finds the question inside a longer analysis", () => {
    const analysis =
      "Health is red with 2 nodes.\nHow many nodes should this cluster have? Meanwhile, run this.";
    expect(matchAnswer(fake, newRun(), analysis)).toBe("3 nodes");
  });
});

// ── The real demo scenarios: catch a broken demo before a reviewer does ──

const fileExists = (s: Scenario, name: string) =>
  `../demo/${s.id}/${name}` in DEMO_FILES;

describe("demo scenarios", () => {
  it("loads all four", () => {
    expect(SCENARIOS.map((s) => s.id).sort()).toEqual([
      "allocation-disabled-after-restart",
      "disk-flood-stage",
      "k8s-cordoned-node",
      "single-node-yellow"
    ]);
  });

  describe.each(SCENARIOS.map((s) => [s.id, s] as const))("%s", (_id, s) => {
    it("has the required fields", () => {
      for (const key of [
        "title",
        "opening",
        "defaultReply",
        "unknownCommand",
        "finale"
      ] as const) {
        expect(s[key], key).toBeTruthy();
      }
      expect(s.responses.length).toBeGreaterThan(0);
    });

    it("references only files that exist", () => {
      const names = s.responses.flatMap((r) => [
        ...toList(r.file),
        ...toList(r.before),
        ...toList(r.after)
      ]);
      if (s.openingFile) names.push(s.openingFile);
      for (const name of names) expect(fileExists(s, name), name).toBe(true);
    });

    it("has valid regexes", () => {
      for (const r of [...s.responses, ...s.answers])
        expect(() => new RegExp(r.match, "i")).not.toThrow();
    });

    it("has at least one way to apply the fix", () => {
      expect(s.responses.filter((r) => r.fixes).length).toBeGreaterThanOrEqual(
        1
      );
    });

    it("answers the opening health check", () => {
      expect(resolveFile(s, newRun(), "GET _cluster/health")).not.toBeNull();
    });

    it("ships valid JSON output files", () => {
      for (const [path, text] of Object.entries(DEMO_FILES)) {
        if (path.startsWith(`../demo/${s.id}/`) && path.endsWith(".json")) {
          expect(() => JSON.parse(text), path).not.toThrow();
        }
      }
    });
  });
});

// ── End-to-end path through the Kubernetes scenario ─────────────────────

describe("k8s-cordoned-node happy path", () => {
  const s = SCENARIOS.find((x) => x.id === "k8s-cordoned-node")!;

  it("returns the right outputs before and after the uncordon", () => {
    const run = newRun();
    const steps: [string, string][] = [
      ["GET _cluster/health", "01-cluster-health-red.json"],
      ["GET _cat/indices?v&health=red", "02-cat-indices-red.txt"],
      ["GET _cat/shards/metrics-2026.12.12?v", "03-cat-shards-metrics.txt"],
      ["GET _cat/nodes?v", "05-cat-nodes-before.txt"],
      ["kubectl get pods -n elastic -o wide", "06-kubectl-get-pods-before.txt"],
      [
        "kubectl describe pod es-data-3 -n elastic",
        "07-kubectl-describe-pod-es-data-3.txt"
      ],
      ["kubectl get nodes", "08-kubectl-get-nodes-before.txt"],
      ["kubectl uncordon worker-3", "10-kubectl-uncordon.txt"],
      ["kubectl get pods -n elastic", "11-kubectl-get-pods-after.txt"],
      ["GET _cat/nodes?v", "12-cat-nodes-after.txt"],
      ["GET _cluster/health", "13-cluster-health-yellow-recovering.json"],
      ["GET _cluster/health", "15-cluster-health-green.json"]
    ];
    for (const [cmd, expected] of steps)
      expect(resolveFile(s, run, cmd), cmd).toBe(expected);
  });
});
