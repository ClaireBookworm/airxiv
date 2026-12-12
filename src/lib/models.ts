import { escHtml } from './format';
import { modelDisplayName } from './provenance';

// Only disclosed model identifiers belong here. Authors are never a fallback.
export function validateModels(raw: unknown): { ok: true; models: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, models: [] };
  if (!Array.isArray(raw) || raw.length > 32) {
    return { ok: false, error: 'ai_models must be an array of at most 32 model names.' };
  }
  const models = new Map<string, string>();
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\x00-\x1f,\x7f]/.test(value)) {
      return { ok: false, error: 'Each AI model must be a nonempty name of up to 160 characters without commas or control characters.' };
    }
    const name = value.trim().replace(/\s+/g, ' ');
    const key = name.toLowerCase();
    if (!models.has(key)) models.set(key, name);
  }
  return { ok: true, models: [...models.values()] };
}

export function parseModels(json: string): string[] {
  try {
    const result = validateModels(JSON.parse(json));
    return result.ok ? result.models : [];
  } catch {
    return [];
  }
}

export function modelDisclosure(json: string): { label: string; linksHtml: string } | null {
  const names = parseModels(json);
  if (!names.length) return null;
  const links = names.map((name) =>
    `<a title="Search by AI model" href="/search/?searchtype=model&amp;query=${encodeURIComponent(name)}">${escHtml(modelDisplayName(name))}</a>`
  );
  return { label: names.length === 1 ? 'AI model' : 'AI models', linksHtml: links.join(', ') };
}

// Keep model links outside the author element and all citation/export fields.
export function renderByline(models: ReturnType<typeof modelDisclosure>, authorsHtml: string): string {
  const credit = models
    ? `<span class="model-credit" role="group" aria-label="${models.label}">${models.linksHtml}</span>`
    : '';
  const authors = authorsHtml ? `<span class="authors">${authorsHtml}</span>` : '';
  return credit + authors;
}
