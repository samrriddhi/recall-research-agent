const CONTEXT_TERMS = /\b(shortlist(?:ed)?|compare[ds]?|postgres(?:ql)?|crm|hosting|database|providers?|vendors?|tools?)\b/i;
const CANDIDATE_PATTERN = /\b[A-Z][A-Za-z0-9&+.-]{1,}(?:\s+[A-Z][A-Za-z0-9&+.-]{1,}){0,2}\b/g;
const IGNORED_NAMES = new Set([
  "We", "The", "Our", "For", "From", "Your", "You", "This", "That",
  "Last", "On", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday",
  "Saturday", "Sunday", "November", "December", "January", "February",
  "March", "April", "May", "June", "July", "August", "September",
  "October", "Team", "Tools", "Providers", "Vendors", "CRM",
  "Here", "Based", "Free Tier", "Pro Plan", "Pricing", "Postgres",
  "PostgreSQL", "Summary", "Option", "Note", "Has", "Is", "What", "Which", "Search", "Verify", "Changed", "Compare", "Earlier", "Stored", "Redis API"
]);

const RESEARCH_TERMS = /\b(pricing|prices?|plans?|features?|releases?|changelog|updates?|shipped|changed?|hosting|database|sales|cloud|CRM|(?:PostgreSQL|Postgres))\b/gi;

function extractEntities(memory: Array<{ content: string }>): string[] {
  const relevantHistory = memory
    .filter((message) => CONTEXT_TERMS.test(message.content))
    .map((message) => message.content)
    .join(" ");

  const names = relevantHistory.match(CANDIDATE_PATTERN) ?? [];
  return [...new Set(names)]
    .filter((name) => !IGNORED_NAMES.has(name))
    .filter((name) => !/^(?:Has|Is|What|Which|Search|Verify|Compare|Earlier|Stored|The|For|These|Results|Benchmark|Redis API)\b/i.test(name))
    .filter((name) => !IGNORED_NAMES.has(name.charAt(0).toUpperCase() + name.slice(1).toLowerCase()))
    .slice(0, 5);
}

/**
 * Build a compact query for a single search call. This is also used when the
 * local model declines to invoke its web_search tool.
 */
export function planSearchQuery(
  question: string,
  memory: Array<{ content: string }>
): string {
  const entities = extractEntities(memory);
  const attributes = [...new Set(question.match(RESEARCH_TERMS) ?? [])].filter(term => !/^changed?$/i.test(term));
  if (/\b(changed?|verify|still correct|still accurate)\b/i.test(question)) attributes.push("release notes");
  if (/\b(memory|benchmark|caching)\b/i.test(question + " " + memory.map(m => m.content).join(" "))) attributes.push("memory benchmark");
  const query = [...new Set([...entities, ...attributes])]
    .join(" ")
    .slice(0, 300);

  return query.length >= 2 ? query : question.trim().slice(0, 300);
}

/**
 * A single broad result page often misses some members of a shortlist.
 * For comparisons, search each recovered entity separately. The caller caps
 * the number of calls and batches them to avoid flooding a public search page.
 */
export function planSearchQueries(
  question: string,
  memory: Array<{ content: string }>
): string[] {
  const entities = extractEntities(memory);
  const attributes = [...new Set(question.match(RESEARCH_TERMS) ?? [])].filter(term => !/^changed?$/i.test(term));
  if (/\b(changed?|verify|still correct|still accurate)\b/i.test(question)) attributes.push("release notes");
  if (/\b(memory|benchmark|caching)\b/i.test(question + " " + memory.map(m => m.content).join(" "))) attributes.push("memory benchmark");
  if (entities.length <= 1 || attributes.length === 0) {
    return [planSearchQuery(question, memory)];
  }

  return entities.map((entity) =>
    (entity + " " + attributes.join(" ")).slice(0, 300)
  );
}
