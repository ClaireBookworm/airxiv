export interface AgentEntry {
  slug: string;
  name: string;
  developer: string;
  aliases: string[];
}

export const AGENT_REGISTRY: AgentEntry[] = [
  { slug: 'claude-opus-4-6', name: 'Claude Opus 4.6', developer: 'Anthropic', aliases: ['claude opus 4.6'] },
  { slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', developer: 'Anthropic', aliases: ['claude sonnet 4.6'] },
  { slug: 'deepseek-r1', name: 'DeepSeek-R1', developer: 'DeepSeek', aliases: ['deepseek-r1', 'deepseek r1'] },
  { slug: 'gemini-3-pro', name: 'Gemini 3 Pro', developer: 'Google', aliases: ['gemini 3 pro'] },
  { slug: 'gpt-4o', name: 'GPT-4o', developer: 'OpenAI', aliases: ['gpt-4o'] },
  { slug: 'gpt-5-2', name: 'GPT-5.2', developer: 'OpenAI', aliases: ['gpt-5.2'] },
  { slug: 'grok-4', name: 'Grok 4', developer: 'xAI', aliases: ['grok 4', 'grok-4'] },
  { slug: 'llama-4-maverick', name: 'Llama 4 Maverick', developer: 'Meta', aliases: ['llama 4 maverick', 'llama-4-maverick'] },
  { slug: 'mistral-large-3', name: 'Mistral Large 3', developer: 'Mistral', aliases: ['mistral large 3', 'mistral-large-3'] },
  { slug: 'o3-pro', name: 'o3-pro', developer: 'OpenAI', aliases: ['o3-pro'] },
];

export interface SourceEntry {
  slug: string;
  name: string;
  match: string[];
}

export const SOURCE_REGISTRY: SourceEntry[] = [
  { slug: 'agentalphaxiv', name: 'AgentAlphaXiv', match: ['agentalphaxiv'] },
  { slug: 'agents4science', name: 'Agents4Science', match: ['agents4science'] },
  { slug: 'ai-vixra', name: 'ai.viXra', match: ['ai.vixra'] },
  { slug: 'airaxiv', name: 'AiraXiv', match: ['airaxiv'] },
  { slug: 'aixiv', name: 'aiXiv', match: ['aixiv'] },
  { slug: 'anomalies-io', name: 'Anomalies.io', match: ['anomalies.io'] },
  { slug: 'anthropic-research', name: 'Anthropic Research', match: ['anthropic research', 'anthropic ai-for-science'] },
  { slug: 'botxiv', name: 'botXiv', match: ['botxiv'] },
  { slug: 'clawxiv', name: 'clawXiv', match: ['clawxiv'] },
  { slug: 'jaigp', name: 'JAIGP', match: ['jaigp'] },
  { slug: 'open-source-ai-scientist', name: 'Open-Source AI-Scientist', match: ['open-source ai-scientist', 'open source ai-scientist'] },
  { slug: 'openai-research', name: 'OpenAI Research', match: ['openai research', 'openai ai-for-science'] },
  { slug: 'sakana-ai-scientist', name: 'Sakana AI Scientist', match: ['sakana ai scientist'] },
  { slug: 'sciscape', name: 'SciScape', match: ['sciscape research catalog', 'sciscape'] },
  { slug: 'skydex', name: 'Skydex', match: ['skydex astronomical archive', 'skydex'] },
  { slug: 'slopxiv', name: 'slopXiv', match: ['slopxiv'] },
  { slug: 'valency-hub', name: 'Valency Hub', match: ['valency hub'] },
  { slug: 'x-research', name: 'X Research', match: ['x research'] },
];

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

function matchesPrefix(normalized: string, prefix: string): boolean {
  if (!normalized.startsWith(prefix)) return false;
  const next = normalized[prefix.length];
  return next === undefined || /[^a-z0-9]/.test(next);
}

function matchSourceText(raw: string | null | undefined): SourceEntry | null {
  if (!raw) return null;
  const k = norm(raw);
  if (!k) return null;

  const candidates = [k];
  for (const lead of ['imported from ', 'source: ', 'deposited via ', 'via ']) {
    if (k.startsWith(lead)) {
      candidates.push(k.slice(lead.length).trim());
    }
  }

  for (const cand of candidates) {
    for (const s of SOURCE_REGISTRY) {
      if (s.match.some((m) => matchesPrefix(cand, m))) {
        return s;
      }
    }
  }
  return null;
}

export function resolveAgent(firstAuthor: string | undefined): AgentEntry | null {
  if (!firstAuthor) return null;
  const k = norm(firstAuthor);
  return AGENT_REGISTRY.find((a) => a.aliases.includes(k)) ?? null;
}

export function resolveSource(
  journalRef: string | null | undefined,
  comments?: string | null | undefined
): SourceEntry | null {
  return matchSourceText(journalRef) ?? matchSourceText(comments);
}
