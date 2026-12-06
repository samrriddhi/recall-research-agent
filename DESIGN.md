# Recall — Design

## Problem

The challenge is not ordinary text generation. The agent must retrieve what was actually discussed, resolve temporal references, verify current information, and compare old and new evidence without inventing a change.

## Architecture

```mermaid
flowchart LR
  UI[React + Vite] --> API[Express API]
  API --> DB[(SQLite + FTS5)]
  API --> Intent[Intent + date resolver]
  Intent --> Agent[Agent orchestrator]
  Agent --> Ollama[Ollama / Qwen3 4B]
  Agent --> Search[DuckDuckGo search]
  Search --> Fetch[Public source pages]
  Agent --> DB
```

Recall is a local-first TypeScript application. React handles chat and history. Express exposes a narrow HTTP API. SQLite stores conversations, messages and source snapshots attached to assistant responses. FTS5 retrieves relevant prior messages; explicit dates are resolved before retrieval so "on 3 November" narrows the search to that day.

The agent orchestrator classifies the request, retrieves historical context, resolves calendar dates in the user's IANA timezone, and calls a local Ollama model. The model has one callable tool: web_search. Explicit research intent routes directly to the same search implementation before a single bounded synthesis call, avoiding a redundant planning inference on CPU. Ambiguous requests retain model-driven tool calling. For follow-ups about a previous shortlist, a bounded query planner issues separate searches for recovered entities. The final synthesis receives a single stable, numbered evidence list so citations map to the displayed sources.

## Why this design

- Local model: Qwen3 4B through Ollama avoids per-token charges and keeps conversation history off hosted model services. It is a practical CPU-first starting point for a 16 GB laptop.
- SQLite + FTS5: no database service to operate. Exact terms and date filters are an inspectable baseline for the challenge examples.
- One search tool: the model has a deliberately small tool surface. The backend owns persistence and retrieval; only web search is exposed as an agent tool.
- Evidence-led comparison: the model must distinguish changed, apparently unchanged and unverified. A recent snippet is not proof of a historical change.

## Date-window semantics

Date references resolve in the caller's IANA timezone. Each local calendar date becomes a half-open UTC interval, `[from, to)`, where `from` is local midnight converted to UTC and `to` is the following local midnight converted to UTC. This prevents a timezone-shifted message from leaking into the adjacent day and ensures stored ISO timestamps are queried with a bounded upper exclusive endpoint.

## SSRF protections

Source fetching allows only HTTP(S) URLs without credentials or nonstandard ports. It rejects localhost, reserved-name and private-network hosts, literal private IP addresses and DNS results that contain any unsafe address. Redirect targets are checked again, with a three-hop limit. Responses are size-limited, use bounded read and request timeouts, require HTML content and extract only a small amount of text. These controls reduce but do not eliminate all SSRF and public-network abuse risks.

## Search and evidence limitations

The no-key search adapter parses DuckDuckGo's public HTML and Lite pages. These are public interfaces, not a contracted API; they can throttle automated traffic or change markup. The application has a fallback endpoint and surfaces failures. It does not silently use paid providers. Search snippets are leads, not authoritative proof; Recall also extracts a bounded amount of text from a small number of public result pages. Search terms are sent to DuckDuckGo and the selected public source domains receive page requests; full conversation history and model prompts stay local. Page extraction is best-effort, and sites may block automated requests or render content only in JavaScript. It stores source URLs, snippets, extracted text, search queries and available publication metadata, but is not a complete historical price archive.

## Alternatives considered

- Hosted LLM + commercial search API: rejected because this project must have zero API billing.
- Public SearXNG JSON only: rejected as sole provider because many public instances disable JSON output or rate-limit automated requests.
- Vector database from day one: rejected until FTS5 is measured against a retrieval benchmark.
- Multi-agent orchestration: rejected because it increases latency and failure modes without improving the core retrieval-and-compare task.
- Cloud database: rejected; local SQLite is adequate for the first release.

## Evaluation

The CI pipeline requires passing unit and HTTP integration tests, deterministic date-resolution and evaluation cases, search-planner and intent checks, a dependency audit and a production build. Evaluation success means: date windows are timezone-correct and half-open; historical recall distinguishes exact and fuzzy matches; shortlist entities are recovered per vendor without generic-name leakage; search calls remain bounded; and cited sources correspond to returned evidence.

The CPU-oriented synthesis path caps output at 256 tokens and compacts evidence; this trades answer length for latency. The criteria do not claim to measure local-model answer quality. Live evaluation remains manual and should cover historical recall, missing baselines, plan/billing/region mismatches, conflicting sources and search outages. Track date-window accuracy, retrieval recall, per-entity search coverage, citation coverage and unsupported-claim rate.

## With another week

Grow the labeled evaluation corpus with real conversations and graded expected evidence; add local semantic retrieval only if FTS5 misses paraphrases; fetch and normalize first-party pricing/release pages with source snapshots; improve publication and effective-date extraction; and test model/tool behavior on the target laptop. Any deployment remains optional and must not introduce unannounced paid dependencies.
