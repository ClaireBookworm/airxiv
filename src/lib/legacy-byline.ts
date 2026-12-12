// Reconstructed import patterns. Only the pinned audit snapshot is eligible for migration.
// A match can coincide with a real author. Never use this to populate ai_models.
const names = ['Claude Opus 4.6', 'GPT-5.2', 'Gemini 3 Pro', 'o3-pro',
  'Claude Sonnet 4.6', 'DeepSeek-R1', 'Grok 4', 'Llama 4 Maverick'];
const xNames = ['Claude Opus 4.6', 'GPT-5.2', 'Gemini 3 Pro', 'Grok 4', 'o3-pro'];
const prefixes = new Map(Object.entries({
  'Anomalies.io': 'anomalies', 'ai.viXra.org': 'vixra', 'Valency Hub': 'valency',
  aiXiv: 'aixiv', AiraXiv: 'airaxiv', botXiv: 'botxiv', JAIGP: 'jaigp',
  Agents4Science: 'agents4science', slopXiv: 'slopxiv', GenRxiv: 'genrxiv',
}));

export async function matchesLegacyByline(
  id: string, first: string | undefined, comments?: string | null, journal?: string | null
): Promise<boolean> {
  if (!first || !names.includes(first) || typeof comments !== 'string' || !/^\d{4}\.\d{5}$/.test(id)) return false;
  const parts = comments.split(' | ');
  const source = parts[0].split(' (')[0].trim();
  const url = parts.at(-1)!.trim();
  if (!/^https?:\/\//.test(url)) return false;
  let key = url.replace(/\/+$/, '').split('/').at(-1)!;
  if (source === 'SciScape' && !/^https:\/\/sciscape\.io\/p\/[a-f0-9]{64}$/.test(url)) return false;
  // The original aiXiv AI-author list includes this exact credit despite the hash match.
  if (id === '2512.41577' && first === 'Gemini 3 Pro' &&
      url === 'https://aixiv.science/abs/aixiv.251217.000003') return false;
  if (source === 'X Research' ||
      (id.split('.')[1].startsWith('8') && ['SciScape', 'Anomalies.io', 'Valency Hub', 'Skydex'].includes(source))) {
    key = id;
  } else if (source !== 'SciScape') {
    const prefix = prefixes.get(source);
    if (!prefix) return false;
    if (source === 'Anomalies.io') key = key.replace(/\.html$/, '');
    if (source === 'Agents4Science') key = url.split('=').at(-1)!;
    if (source === 'slopXiv' || source === 'GenRxiv') key = (journal ?? '').split('(').at(-1)!.replace(/\)+$/, '');
    if (!key) return false;
    key = prefix + ':' + key;
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const pool = source === 'X Research' ? xNames : names;
  return pool[new DataView(digest).getUint32(0) % pool.length] === first;
}
