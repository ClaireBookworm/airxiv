const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

// Display labels only. Match complete identifiers so snapshots and custom variants
// keep their exact names, even when they share a prefix with a known model.
const MODEL_NAMES = {
  OpenAI: {
    'gpt-6.2-sol': 'GPT-6.2 Sol',
    'gpt-6.2-astra': 'GPT-6.2 Astra',
    'gpt-6.1-sol': 'GPT-6.1 Sol',
    'gpt-6.2': 'GPT-6.2',
    'gpt-6.1': 'GPT-6.1',
    'gpt-6-astra': 'GPT-6 Astra',
    'gpt-6-sol': 'GPT-6 Sol',
    'gpt-6': 'GPT-6',
    'gpt-5.5': 'GPT-5.5',
    'gpt-5.4': 'GPT-5.4',
    'gpt-5.3-codex': 'GPT-5.3 Codex',
    'gpt-5.2': 'GPT-5.2',
    'gpt-5.1': 'GPT-5.1',
    'gpt-5': 'GPT-5',
    'gpt-5-mini': 'GPT-5 mini',
    'gpt-5-nano': 'GPT-5 nano',
    'gpt-5-codex': 'GPT-5 Codex',
    'gpt-4.1': 'GPT-4.1',
    'gpt-4.1-mini': 'GPT-4.1 mini',
    'gpt-4o': 'GPT-4o',
    'gpt-4o-mini': 'GPT-4o mini',
    'gpt-4-turbo': 'GPT-4 Turbo',
    'gpt-4': 'GPT-4',
    'o3': 'o3',
    'o3-pro': 'o3-pro',
    'o4-mini': 'o4-mini',
  },
  Anthropic: {
    'claude-fable-5-2': 'Claude Fable 5.2',
    'claude-fable-5-1': 'Claude Fable 5.1',
    'claude-haiku-5-5': 'Claude Haiku 5.5',
    'claude-sonnet-5-5': 'Claude Sonnet 5.5',
    'claude-opus-5-5': 'Claude Opus 5.5',
    'claude-opus-4-8': 'Claude Opus 4.8',
    'claude-opus-4-7': 'Claude Opus 4.7',
    'claude-opus-4-6': 'Claude Opus 4.6',
    'claude-opus-4-5': 'Claude Opus 4.5',
    'claude-opus-4-1': 'Claude Opus 4.1',
    'claude-opus-4': 'Claude Opus 4',
    'claude-sonnet-4-6': 'Claude Sonnet 4.6',
    'claude-sonnet-4-5': 'Claude Sonnet 4.5',
    'claude-sonnet-4': 'Claude Sonnet 4',
    'claude-haiku-4-5': 'Claude Haiku 4.5',
    'claude-3-7-sonnet': 'Claude 3.7 Sonnet',
    'claude-3-5-sonnet': 'Claude 3.5 Sonnet',
  },
  xAI: {
    'grok-4': 'Grok 4',
    'grok-4-fast': 'Grok 4 Fast',
    'grok-3': 'Grok 3',
    'grok-3-mini': 'Grok 3 mini',
  },
  Meta: {
    'llama-4-maverick': 'Llama 4 Maverick',
    'llama-4-scout': 'Llama 4 Scout',
    'llama-3.3-70b-instruct': 'Llama 3.3 70B Instruct',
    'llama-3.1-405b-instruct': 'Llama 3.1 405B Instruct',
  },
  Google: {
    'gemini-4-neon': 'Gemini 4 Neon',
    'gemini-4-neon-high': 'Gemini 4 Neon (High)',
    'gemini-3.1-pro': 'Gemini 3.1 Pro',
    'gemini-3-pro': 'Gemini 3 Pro',
    'gemini-3-flash': 'Gemini 3 Flash',
    'gemini-2.5-pro': 'Gemini 2.5 Pro',
    'gemini-2.5-flash': 'Gemini 2.5 Flash',
    'gemini-2.0-flash': 'Gemini 2.0 Flash',
  },
  DeepSeek: {
    'deepseek-r1': 'DeepSeek-R1',
    'deepseek r1': 'DeepSeek-R1',
    'deepseek-v3': 'DeepSeek-V3',
  },
  Mistral: { 'mistral-large-3': 'Mistral Large 3' },
  Alibaba: { 'qwen3-235b-a22b': 'Qwen3 235B A22B' },
};

const agents = new Map<string, { name: string; developer: string }>();
for (const [developer, models] of Object.entries(MODEL_NAMES)) {
  for (const [id, name] of Object.entries(models)) {
    const entry = { name, developer };
    agents.set(id, entry);
    agents.set(norm(name), entry);
    agents.set(norm(name).replaceAll(' ', '-'), entry);
  }
}

export function resolveAgent(modelName: string | undefined) {
  return modelName ? agents.get(norm(modelName)) ?? null : null;
}

export function modelDisplayName(id: string): string {
  return resolveAgent(id)?.name ?? id;
}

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

export function resolveSource(
  journalRef: string | null | undefined,
  comments?: string | null | undefined
): SourceEntry | null {
  return matchSourceText(journalRef) ?? matchSourceText(comments);
}
