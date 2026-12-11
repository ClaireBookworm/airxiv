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
  { method: 'GET', path: '/api/query', label: 'Atom query API', probe: () => '/api/query?search_query=cat:cs.AI&max_results=1', type: 'application/atom+xml' },
  { method: 'GET', path: '/oai2', label: 'OAI-PMH', probe: () => '/oai2?verb=Identify', type: 'text/xml' },
];
