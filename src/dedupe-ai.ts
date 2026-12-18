// Workaround: Llama 3.3 on Workers AI can put each token in both `response` and
// `choices[0].delta.content` (and tool-call arguments in both `tool_calls` and
// `choices[0].delta.tool_calls`), and workers-ai-provider 3.3.1 emits both.
// Blank out the native copy whenever the OpenAI-style delta already carries it.
export function dedupeAiBinding(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop !== "run") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        const out = await (
          value as (...a: unknown[]) => Promise<unknown>
        ).apply(target, args);
        if (!(out instanceof ReadableStream)) return out;
        return out
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(fixSseLines())
          .pipeThrough(new TextEncoderStream());
      };
    }
  });
}

export function fixSseLines() {
  let buffer = "";
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) controller.enqueue(fixLine(line) + "\n");
    },
    flush(controller) {
      if (buffer) controller.enqueue(fixLine(buffer));
    }
  });
}

export function fixLine(line: string): string {
  if (!line.startsWith("data:")) return line;
  const data = line.slice(5).trim();
  if (data === "[DONE]") return line;
  try {
    const chunk = JSON.parse(data);
    const delta = chunk.choices?.[0]?.delta;

    // Text: drop the native copy only if it's an exact duplicate of the OpenAI-style delta
    if (chunk.response && delta?.content && chunk.response === delta.content)
      chunk.response = "";

    // Tool calls: same, only when the two copies carry identical fragments
    if (
      Array.isArray(chunk.tool_calls) &&
      Array.isArray(delta?.tool_calls) &&
      sameToolCalls(chunk.tool_calls, delta.tool_calls)
    ) {
      delete chunk.tool_calls;
    }

    return `data: ${JSON.stringify(chunk)}`;
  } catch {
    return line;
  }
}
// Compare the parts that get emitted: name and argument fragment per index
function toolCallKey(calls: unknown[]): string {
  return JSON.stringify(
    (
      calls as {
        index?: number;
        name?: string;
        arguments?: unknown;
        function?: { name?: string; arguments?: unknown };
      }[]
    ).map((c) => [
      c.index ?? 0,
      c.function?.name ?? c.name ?? "",
      c.function?.arguments ?? c.arguments ?? ""
    ])
  );
}

function sameToolCalls(a: unknown[], b: unknown[]): boolean {
  return toolCallKey(a) === toolCallKey(b);
}
