import { env } from "../config/env.js";

export interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  tool_name?: string;
  tool_calls?: Array<{
    function: {
      name: string;
      arguments: Record<string, unknown> | string;
    };
  }>;
}

export interface OllamaChatResponse {
  message: OllamaMessage;
  done?: boolean;
  done_reason?: string;
}

export async function ollamaChat(
  messages: OllamaMessage[],
  tools: Array<Record<string, unknown>> = []
): Promise<OllamaChatResponse> {
  const baseUrl = env.OLLAMA_BASE_URL.endsWith("/")
    ? env.OLLAMA_BASE_URL.slice(0, -1)
    : env.OLLAMA_BASE_URL;

  let response: Response;
  try {
    response = await fetch(baseUrl + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(env.OLLAMA_TIMEOUT_MS),
      body: JSON.stringify({
        model: env.OLLAMA_MODEL,
        messages,
        tools,
        stream: false,
        think: false,
        keep_alive: "30m",
        options: { temperature: 0.15, num_ctx: 4096, num_predict: 256 }
      })
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error("Ollama inference exceeded " + env.OLLAMA_TIMEOUT_MS / 1000 + " seconds. Try a shorter request or a faster local model.");
    }
    const reason = error instanceof Error ? error.message : "connection failed";
    throw new Error(
      "Cannot reach Ollama at " + env.OLLAMA_BASE_URL +
      ". Start Ollama and make sure " + env.OLLAMA_MODEL +
      " is installed. Details: " + reason
    );
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error("Ollama returned HTTP " + response.status + ": " + detail.slice(0, 500));
  }

  const payload = await response.json() as OllamaChatResponse;
  if (!payload.message) throw new Error("Ollama returned an invalid chat response.");
  if (payload.message.content) {
    payload.message.content = payload.message.content
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/^\s*<think>[\s\S]*$/i, "")
      .trim();
  }
  return payload;
}
