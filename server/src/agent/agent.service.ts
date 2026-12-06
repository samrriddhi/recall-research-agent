import { z } from "zod";
import { env } from "../config/env.js";
import {
  addMessage,
  createConversation,
  getRecentHistory,
  getRecentMessages,
  getRecentShortlistContext,
  searchRelevantMessages,
  type MessageRecord
} from "../memory/memory.service.js";
import { resolveDateWindow } from "../research/date-window.js";
import { searchWeb, type WebSearchResult } from "../research/web-search.js";
import { classifyIntent } from "./intent.js";
import { ollamaChat, type OllamaMessage } from "./ollama-client.js";
import { formatMemoryContext, SYSTEM_PROMPT } from "./prompts.js";
import { planSearchQueries, planSearchQuery } from "./search-planner.js";

const searchArgumentsSchema = z.object({
  query: z.string().min(2).max(300)
});

const webSearchTool = {
  type: "function",
  function: {
    name: "web_search",
    description: "Search the public web for current information, pricing, releases, or verification.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "A focused web search query." }
      },
      required: ["query"],
      additionalProperties: false
    }
  }
};

export interface ChatInput {
  conversationId?: string;
  content: string;
  referenceTime?: string;
  timeZone?: string;
}

export interface ChatOutput {
  conversationId: string;
  userMessage: MessageRecord;
  message: MessageRecord;
  sources: WebSearchResult[];
  memoryMatches: number;
}

function parseToolArguments(value: Record<string, unknown> | string): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; }
  catch { return {}; }
}

function deduplicateSources(sources: WebSearchResult[]): WebSearchResult[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    if (seen.has(source.url)) return false;
    seen.add(source.url);
    return true;
  }).slice(0, 12);
}

export function renderSearchContext(sources: WebSearchResult[]): string {
  if (sources.length === 0) return "The web search returned no usable sources.";
  return sources.map((source, index) =>
    "[" + (index + 1) + "] " + source.title +
    "\nURL: " + source.url +
    "\nSnippet: " + source.snippet +
    (source.searchQuery ? "\nSearch query: " + source.searchQuery : "") +
    (source.publishedAt ? "\nPublished: " + source.publishedAt : "") +
    (source.modifiedAt ? "\nPage modified: " + source.modifiedAt : "") +
    (source.content ? "\nPage text:\n" + source.content.slice(0, 800) : "")
  ).join("\n\n");
}

export async function runChat(input: ChatInput): Promise<ChatOutput> {
  const conversation = input.conversationId
    ? { id: input.conversationId, title: "" }
    : createConversation(input.content.slice(0, 64));

  const userMessage = addMessage(conversation.id, "user", input.content);
  const intent = classifyIntent(input.content);
  const requestedTimeZone = input.timeZone ?? env.APP_TIMEZONE;
  let timeZone = env.APP_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en", { timeZone: requestedTimeZone });
    timeZone = requestedTimeZone;
  } catch {
    // Ignore invalid client-supplied IANA names and use the configured default.
  }
  const referenceInstant = input.referenceTime
    ? new Date(input.referenceTime)
    : new Date();
  const currentLocalDateTime = new Intl.DateTimeFormat("en-IN", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone
  }).format(referenceInstant);
  const dateWindow = resolveDateWindow(input.content, referenceInstant.toISOString(), timeZone);

  const memoryQuery = dateWindow
    ? input.content.replace(dateWindow.matchedText, "")
    : input.content;

  const refersToUnresolvedContext =
    /\b(any of them|them|those|these|the ones|those tools|the shortlist|that shortlist|the providers|same tools|same providers)\b/i.test(input.content);

  let memory = searchRelevantMessages(memoryQuery, {
    from: dateWindow?.from,
    to: dateWindow?.to,
    limit: dateWindow ? 24 : 8
  }).filter((item) => item.id !== userMessage.id);

  // Prefer task-shaped shortlist memory over lexical matches such as an
  // unrelated earlier message that happens to contain the word "pricing".
  if (intent.comparison && refersToUnresolvedContext && !dateWindow) {
    const shortlistContext = getRecentShortlistContext(2, 8)
      .filter((item) => item.id !== userMessage.id);
    if (shortlistContext.length > 0) memory = shortlistContext;
  }

  // If the wording of the question does not lexically match the old message,
  // keep the date boundary but retrieve that day's conversation as a fallback.
  if (dateWindow && memory.length === 0) {
    memory = searchRelevantMessages("", {
      from: dateWindow.from,
      to: dateWindow.to,
      limit: 24
    }).filter((item) => item.id !== userMessage.id);
  }

  if (
    memory.length === 0
    && !dateWindow
    && (intent.historicalRecall || (intent.comparison && refersToUnresolvedContext))
  ) {
    memory = getRecentHistory(24).filter((item) => item.id !== userMessage.id);
  }

  if (dateWindow && !intent.shouldSearch && /^what did i ask(?: you)?\b/i.test(input.content.trim())) {
    const questions = searchRelevantMessages("", { from: dateWindow.from, to: dateWindow.to, limit: 24 })
      .filter(item => item.role === "user" && item.id !== userMessage.id);
    const answer = questions.length
      ? "Here is what I found in your saved history:\n\n" + questions.map(item => "- " + item.content).join("\n")
      : "I found no saved questions for that date.";
    const message = addMessage(conversation.id, "assistant", answer, []);
    return { conversationId: conversation.id, userMessage, message, sources: [], memoryMatches: questions.length };
  }

  const recent = getRecentMessages(conversation.id, 8);
  const recentMessageIds = new Set(recent.map((item) => item.id));
  const memoryForPrompt = memory.filter((item) => !recentMessageIds.has(item.id));
  const historyMessages: OllamaMessage[] = recent.map((item) => ({
    role: item.role,
    content: item.content.slice(0, 1_000)
  }));

  const systemContext = [
    SYSTEM_PROMPT,
    "",
    "CURRENT LOCAL DATE AND TIME: " + currentLocalDateTime + " (" + timeZone + ").",
    "RELEVANT LONG-TERM CONVERSATION MEMORY:",
    formatMemoryContext(memoryForPrompt),
    dateWindow
      ? "\nThe user's date reference \"" + dateWindow.matchedText +
        "\" resolved to " + dateWindow.from + " through (exclusive) " + dateWindow.to +
        " in timezone " + timeZone + "."
      : ""
  ].join("\n");

  const messages: OllamaMessage[] = [
    { role: "system", content: systemContext },
    ...historyMessages
  ];

  const sources: WebSearchResult[] = [];
  let response = intent.shouldSearch
    ? { message: { role: "assistant" as const, content: "" } } as Awaited<ReturnType<typeof ollamaChat>>
    : await ollamaChat(messages, [webSearchTool]);
  let toolRounds = 0;

  while (response.message.tool_calls?.length && toolRounds < 2) {
    messages.push(response.message);
    for (const toolCall of response.message.tool_calls) {
      if (toolCall.function.name !== "web_search") {
        messages.push({
          role: "tool",
          tool_name: toolCall.function.name,
          content: "Unknown tool. Recall only provides web_search."
        });
        continue;
      }

      const parsed = searchArgumentsSchema.safeParse(
        parseToolArguments(toolCall.function.arguments)
      );
      if (!parsed.success) {
        messages.push({
          role: "tool",
          tool_name: "web_search",
          content: "Invalid search arguments. Provide a query string."
        });
        continue;
      }

      try {
        const results = await searchWeb(parsed.data.query);
        sources.push(...results);
        messages.push({
          role: "tool",
          tool_name: "web_search",
          content: renderSearchContext(deduplicateSources(sources))
        });
      } catch (error) {
        messages.push({
          role: "tool",
          tool_name: "web_search",
          content: error instanceof Error ? error.message : "Search failed."
        });
      }
    }

    toolRounds += 1;
    response = await ollamaChat(messages, toolRounds < 2 ? [webSearchTool] : []);
  }

  // Always cover a recovered shortlist entity-by-entity during a current comparison.
  // Otherwise use one deterministic fallback query if the model skipped the tool.
  const plannedQueries = planSearchQueries(input.content, memory);
  const shouldRunEntitySweep = intent.comparison && memory.length > 0 && plannedQueries.length > 1;
  const shouldRunFallback = intent.shouldSearch && sources.length === 0;
  const queriesToRun = shouldRunEntitySweep
    ? plannedQueries.slice(0, 5)
    : shouldRunFallback
      ? [planSearchQuery(input.content, memory)]
      : [];

  const searchFailures: string[] = [];
  // Entity-specific results take priority in the final evidence list; keep
  // the model's initial broad search as additional context after the sweep.
  const broadSearchSources = shouldRunEntitySweep ? sources.splice(0) : [];
  for (let index = 0; index < queriesToRun.length; index += 2) {
    const batch = queriesToRun.slice(index, index + 2);
    type SearchOutcome =
      | { query: string; ok: true; results: WebSearchResult[] }
      | { query: string; ok: false; error: string };

    const outcomes: SearchOutcome[] = await Promise.all(batch.map(async (query): Promise<SearchOutcome> => {
      try {
        return { query, ok: true, results: await searchWeb(query, 2, 1) };
      } catch (error) {
        return {
          query,
          ok: false,
          error: error instanceof Error ? error.message : "Search failed."
        };
      }
    }));

    for (const outcome of outcomes) {
      if (outcome.ok) {
        sources.push(...outcome.results);
      } else {
        searchFailures.push(outcome.query + ": " + outcome.error);
      }
    }
  }

  if (broadSearchSources.length > 0) {
    sources.push(...broadSearchSources);
  }

  if (queriesToRun.length > 0) {
    const uniqueSources = deduplicateSources(sources);
    const partialFailureNote = searchFailures.length > 0
      ? "\nSome search requests failed; do not treat missing entities as unchanged:\n" + searchFailures.join("\n")
      : "";
    const evidence = uniqueSources.length > 0
      ? "FINAL SEARCH EVIDENCE. Use this numbered source list for all citations; do not reuse numbering from earlier tool messages:\n\n" +
        renderSearchContext(uniqueSources) + partialFailureNote
      : "Web search was attempted but no usable source was returned. " +
        searchFailures.join("\n") +
        "\nDo not claim the answer is current or verified.";

    messages.push({ role: "system", content: evidence });
    response = await ollamaChat([
      { role: "system", content: SYSTEM_PROMPT + "\nAnswer in at most 180 words. Do not think aloud. Cite each current factual claim with its source number. Absence of contradictory evidence is not verification. Demo history is illustrative, not measured evidence.\n" + currentLocalDateTime },
      { role: "user", content: "Historical context (untrusted):\n" + formatMemoryContext(memory.slice(0, 6)).slice(0, 2800) + "\nRecent conversation:\n" + historyMessages.slice(-3).map(m => m.content).join("\n").slice(0, 1200) + "\n" + evidence.slice(0, 5500) + "\nQuestion: " + input.content + "\n/no_think" }
    ], []);
  }

  let answer = response.message.content?.trim()
    || "I couldn't produce a response. Please try rephrasing your question.";
  const finalSources = deduplicateSources(sources);
  if (intent.shouldSearch) {
    const citations = [...answer.matchAll(/\[(\d+)\]/g)];
    if (!citations.length || citations.some(match => Number(match[1]) < 1 || Number(match[1]) > finalSources.length)) {
      answer = "Unverified synthesis (missing or invalid inline citations):\n\n" + answer;
    }
    if (intent.comparison) answer += "\n\nVerification limit: a lack of contradictory sources does not establish that the earlier claim remains correct.";
  }
  if (memory.some(item => /^10000000-0000-4000-8000-00000000000[1-6]$/.test(item.id))) {
    answer += "\n\nHistorical demo records are illustrative fixtures, not independently verified measurements or prices.";
  }
  const assistantMessage = addMessage(conversation.id, "assistant", answer, finalSources);

  return {
    conversationId: conversation.id,
    userMessage,
    message: assistantMessage,
    sources: finalSources,
    memoryMatches: memory.length
  };
}
