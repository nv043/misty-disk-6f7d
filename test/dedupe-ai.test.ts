import { describe, it, expect } from "vitest";
import { fixLine, fixSseLines } from "../src/dedupe-ai";

const parse = (line: string) => JSON.parse(line.slice("data: ".length));

describe("fixLine", () => {
  it("drops the native text when the OpenAI-style delta has it too", () => {
    const fixed = parse(
      fixLine('data: {"response":"To","choices":[{"delta":{"content":"To"}}]}')
    );
    expect(fixed.response).toBe("");
    expect(fixed.choices[0].delta.content).toBe("To");
  });

  it("keeps native-only text untouched", () => {
    const fixed = parse(fixLine('data: {"response":"To"}'));
    expect(fixed.response).toBe("To");
  });

  it("drops native tool calls when the delta has them too", () => {
    const line =
      'data: {"tool_calls":[{"index":0,"function":{"arguments":"{\\"com"}}],' +
      '"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"com"}}]}}]}';
    const fixed = parse(fixLine(line));
    expect(fixed.tool_calls).toBeUndefined();
    expect(fixed.choices[0].delta.tool_calls).toHaveLength(1);
  });

  it("keeps both copies when they differ (not a duplicate)", () => {
    const fixed = parse(
      fixLine(
        'data: {"response":"_","choices":[{"delta":{"content":"cluster"}}]}'
      )
    );
    expect(fixed.response).toBe("_");
    expect(fixed.choices[0].delta.content).toBe("cluster");
  });

  it("keeps native tool calls when the fragments differ", () => {
    const line =
      'data: {"tool_calls":[{"index":0,"function":{"arguments":"\\\""}}],' +
      '"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"primaries"}}]}}]}';
    const fixed = parse(fixLine(line));
    expect(fixed.tool_calls).toHaveLength(1);
  });

  it("passes through [DONE], non-data lines and invalid JSON", () => {
    expect(fixLine("data: [DONE]")).toBe("data: [DONE]");
    expect(fixLine("event: ping")).toBe("event: ping");
    expect(fixLine("data: {not json")).toBe("data: {not json");
  });
});

describe("fixSseLines", () => {
  it("fixes events that are split across chunks", async () => {
    const event =
      'data: {"response":"Hi","choices":[{"delta":{"content":"Hi"}}]}\n';
    const chunks = [event.slice(0, 20), event.slice(20)];
    const input = new ReadableStream<string>({
      start(c) {
        chunks.forEach((x) => c.enqueue(x));
        c.close();
      }
    });
    let out = "";
    const reader = input.pipeThrough(fixSseLines()).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += value;
    }
    const fixed = parse(out.trim());
    expect(fixed.response).toBe("");
    expect(fixed.choices[0].delta.content).toBe("Hi");
  });
});
