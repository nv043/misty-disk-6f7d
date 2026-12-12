// Workaround: Llama 3.3 on Workers AI can put each token in both `response` and
// `choices[0].delta.content`, and workers-ai-provider emits both. Blank out
// `response` whenever the OpenAI-style delta already carries the text.
export function dedupeAiBinding(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop !== "run") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (!(out instanceof ReadableStream)) return out;
        return out
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(fixSseLines())
          .pipeThrough(new TextEncoderStream());
      };
    }
  });
}

function fixSseLines() {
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

function fixLine(line: string): string {
  if (!line.startsWith("data:")) return line;
  const data = line.slice(5).trim();
  if (data === "[DONE]") return line;
  try {
    const chunk = JSON.parse(data);
    if (chunk.response && chunk.choices?.[0]?.delta?.content) chunk.response = "";
    return `data: ${JSON.stringify(chunk)}`;
  } catch {
    return line;
  }
}