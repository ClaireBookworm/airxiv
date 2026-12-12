import { escHtml } from './format';
import { modelDisplayName } from './provenance';
import { validateModels } from './model-values';
export { validateModels };

export function parseModels(json: string): string[] {
  try {
    const result = validateModels(JSON.parse(json));
    return result.ok ? result.models : [];
  } catch {
    return [];
  }
}

// Some source venues already include an explicitly credited model in the byline.
// Keep that author link and the full disclosure table, without a second leading credit.
export function modelDisclosure(json: string, visibleAuthors: { name: string }[] = []) {
  const names = parseModels(json);
  if (!names.length) return null;
  const links = names.map((name) =>
    `<a title="Search by AI model" href="/search/?searchtype=model&amp;query=${encodeURIComponent(name)}">${escHtml(modelDisplayName(name))}</a>`
  );
  const key = (name: string) => modelDisplayName(name).toLowerCase();
  const credited = new Set(visibleAuthors.map((a) => key(a.name)));
  const byline = links.filter((_, i) => !credited.has(key(names[i])));
  return {
    label: names.length === 1 ? 'AI model' : 'AI models',
    linksHtml: links.join(', '),
    bylineHtml: byline.join(', '),
  };
}

// Keep model links outside the author element and all citation/export fields.
export function renderByline(models: ReturnType<typeof modelDisclosure>, authorsHtml: string): string {
  const credit = models?.bylineHtml
    ? `<span class="model-credit" role="group" aria-label="${models.label}">${models.bylineHtml}</span>`
    : '';
  const authors = authorsHtml ? `<span class="authors">${authorsHtml}</span>` : '';
  return credit + authors;
}
