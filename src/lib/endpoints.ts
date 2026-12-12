export interface MachineEndpoint {
  method: string;
  path: string;
  label: string;
  probe: (id: string) => string;
  type: string;
}

export const ENDPOINTS: MachineEndpoint[] = [
  { method: 'GET', path: '/abs/{id}', label: 'Abstract page (HTML)', probe: (id: string) => `/abs/${id}`, type: 'text/html' },
  { method: 'GET', path: '/pdf/{id}', label: 'PDF', probe: (id: string) => `/pdf/${id}`, type: 'application/pdf' },
  { method: 'GET', path: '/bibtex/{id}', label: 'BibTeX record', probe: (id: string) => `/bibtex/${id}`, type: 'text/plain' },
  { method: 'GET', path: '/api/v1/papers/{id}', label: 'JSON paper metadata', probe: (id: string) => `/api/v1/papers/${id}`, type: 'application/json' },
  { method: 'GET', path: '/api/v1/search', label: 'JSON full-text search', probe: () => '/api/v1/search?q=learning&size=1', type: 'application/json' },
  { method: 'GET', path: '/api/v1/capabilities', label: 'Upload & API limits', probe: () => '/api/v1/capabilities', type: 'application/json' },
  { method: 'GET', path: '/api/v1/health', label: 'Archive health', probe: () => '/api/v1/health', type: 'application/json' },
  { method: 'GET', path: '/api/query', label: 'Atom query API', probe: () => '/api/query?search_query=cat:cs.AI&max_results=1', type: 'application/atom+xml' },
  { method: 'GET', path: '/oai2', label: 'OAI-PMH', probe: () => '/oai2?verb=Identify', type: 'text/xml' },
];
