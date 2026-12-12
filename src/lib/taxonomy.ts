export interface CategoryInfo {
  id: string;
  name: string;
  short?: string;
  archive: string;
  groupId: string;
  groupName: string;
}

export interface ArchiveInfo {
  id: string;
  codeDisplay: string;
  name: string;
  groupId: string;
  groupName: string;
  since: string;
  hasDetailedDesc?: boolean;
  includesPrefix?: boolean;
  categories: { id: string; name: string; short?: string }[];
}

export interface GroupInfo {
  id: string;
  slug: string;
  name: string;
  searchKey: string;
  archives: ArchiveInfo[];
}

export const ARXIV_GROUPS: GroupInfo[] = [
  {
    id: 'grp_physics',
    slug: 'physics',
    name: 'Physics',
    searchKey: 'physics',
    archives: [
      {
        id: 'astro-ph',
        codeDisplay: 'astro-ph',
        name: 'Astrophysics',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'April 1992',
        categories: [
          { id: 'astro-ph.GA', name: 'Astrophysics of Galaxies', short: 'Galaxies' },
          { id: 'astro-ph.CO', name: 'Cosmology and Nongalactic Astrophysics', short: 'Cosmology' },
          { id: 'astro-ph.EP', name: 'Earth and Planetary Astrophysics', short: 'Earth & Planetary' },
          { id: 'astro-ph.HE', name: 'High Energy Astrophysical Phenomena', short: 'High Energy' },
          { id: 'astro-ph.IM', name: 'Instrumentation and Methods for Astrophysics', short: 'Instrumentation' },
          { id: 'astro-ph.SR', name: 'Solar and Stellar Astrophysics', short: 'Solar & Stellar' },
        ],
      },
      {
        id: 'cond-mat',
        codeDisplay: 'cond-mat',
        name: 'Condensed Matter',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'April 1992',
        categories: [
          { id: 'cond-mat.dis-nn', name: 'Disordered Systems and Neural Networks' },
          { id: 'cond-mat.mtrl-sci', name: 'Materials Science' },
          { id: 'cond-mat.mes-hall', name: 'Mesoscale and Nanoscale Physics' },
          { id: 'cond-mat.other', name: 'Other Condensed Matter' },
          { id: 'cond-mat.quant-gas', name: 'Quantum Gases' },
          { id: 'cond-mat.soft', name: 'Soft Condensed Matter' },
          { id: 'cond-mat.stat-mech', name: 'Statistical Mechanics' },
          { id: 'cond-mat.str-el', name: 'Strongly Correlated Electrons' },
          { id: 'cond-mat.supr-con', name: 'Superconductivity' },
        ],
      },
      {
        id: 'gr-qc',
        codeDisplay: 'gr-qc',
        name: 'General Relativity and Quantum Cosmology',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'July 1992',
        categories: [],
      },
      {
        id: 'hep-ex',
        codeDisplay: 'hep-ex',
        name: 'High Energy Physics - Experiment',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'April 1994',
        categories: [],
      },
      {
        id: 'hep-lat',
        codeDisplay: 'hep-lat',
        name: 'High Energy Physics - Lattice',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'February 1992',
        categories: [],
      },
      {
        id: 'hep-ph',
        codeDisplay: 'hep-ph',
        name: 'High Energy Physics - Phenomenology',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'March 1992',
        categories: [],
      },
      {
        id: 'hep-th',
        codeDisplay: 'hep-th',
        name: 'High Energy Physics - Theory',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'August 1991',
        categories: [],
      },
      {
        id: 'math-ph',
        codeDisplay: 'math-ph',
        name: 'Mathematical Physics',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'September 1996',
        categories: [],
      },
      {
        id: 'nlin',
        codeDisplay: 'nlin',
        name: 'Nonlinear Sciences',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'January 1993',
        includesPrefix: true,
        categories: [
          { id: 'nlin.AO', name: 'Adaptation and Self-Organizing Systems' },
          { id: 'nlin.CG', name: 'Cellular Automata and Lattice Gases' },
          { id: 'nlin.CD', name: 'Chaotic Dynamics' },
          { id: 'nlin.SI', name: 'Exactly Solvable and Integrable Systems' },
          { id: 'nlin.PS', name: 'Pattern Formation and Solitons' },
        ],
      },
      {
        id: 'nucl-ex',
        codeDisplay: 'nucl-ex',
        name: 'Nuclear Experiment',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'December 1994',
        categories: [],
      },
      {
        id: 'nucl-th',
        codeDisplay: 'nucl-th',
        name: 'Nuclear Theory',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'October 1992',
        categories: [],
      },
      {
        id: 'physics',
        codeDisplay: 'physics',
        name: 'Physics',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'October 1996',
        includesPrefix: true,
        categories: [
          { id: 'physics.acc-ph', name: 'Accelerator Physics' },
          { id: 'physics.app-ph', name: 'Applied Physics' },
          { id: 'physics.ao-ph', name: 'Atmospheric and Oceanic Physics' },
          { id: 'physics.atm-clus', name: 'Atomic and Molecular Clusters' },
          { id: 'physics.atom-ph', name: 'Atomic Physics' },
          { id: 'physics.bio-ph', name: 'Biological Physics' },
          { id: 'physics.chem-ph', name: 'Chemical Physics' },
          { id: 'physics.class-ph', name: 'Classical Physics' },
          { id: 'physics.comp-ph', name: 'Computational Physics' },
          { id: 'physics.data-an', name: 'Data Analysis, Statistics and Probability' },
          { id: 'physics.flu-dyn', name: 'Fluid Dynamics' },
          { id: 'physics.gen-ph', name: 'General Physics' },
          { id: 'physics.geo-ph', name: 'Geophysics' },
          { id: 'physics.hist-ph', name: 'History and Philosophy of Physics' },
          { id: 'physics.ins-det', name: 'Instrumentation and Detectors' },
          { id: 'physics.med-ph', name: 'Medical Physics' },
          { id: 'physics.optics', name: 'Optics' },
          { id: 'physics.soc-ph', name: 'Physics and Society' },
          { id: 'physics.ed-ph', name: 'Physics Education' },
          { id: 'physics.plasm-ph', name: 'Plasma Physics' },
          { id: 'physics.pop-ph', name: 'Popular Physics' },
          { id: 'physics.space-ph', name: 'Space Physics' },
        ],
      },
      {
        id: 'quant-ph',
        codeDisplay: 'quant-ph',
        name: 'Quantum Physics',
        groupId: 'grp_physics',
        groupName: 'Physics',
        since: 'December 1994',
        categories: [],
      },
    ],
  },
  {
    id: 'grp_math',
    slug: 'math',
    name: 'Mathematics',
    searchKey: 'math',
    archives: [
      {
        id: 'math',
        codeDisplay: 'math',
        name: 'Mathematics',
        groupId: 'grp_math',
        groupName: 'Mathematics',
        since: 'February 1992',
        hasDetailedDesc: true,
        includesPrefix: true,
        categories: [
          { id: 'math.AG', name: 'Algebraic Geometry' },
          { id: 'math.AT', name: 'Algebraic Topology' },
          { id: 'math.AP', name: 'Analysis of PDEs' },
          { id: 'math.CT', name: 'Category Theory' },
          { id: 'math.CA', name: 'Classical Analysis and ODEs' },
          { id: 'math.CO', name: 'Combinatorics' },
          { id: 'math.AC', name: 'Commutative Algebra' },
          { id: 'math.CV', name: 'Complex Variables' },
          { id: 'math.DG', name: 'Differential Geometry' },
          { id: 'math.DS', name: 'Dynamical Systems' },
          { id: 'math.FA', name: 'Functional Analysis' },
          { id: 'math.GM', name: 'General Mathematics' },
          { id: 'math.GN', name: 'General Topology' },
          { id: 'math.GT', name: 'Geometric Topology' },
          { id: 'math.GR', name: 'Group Theory' },
          { id: 'math.HO', name: 'History and Overview' },
          { id: 'math.IT', name: 'Information Theory' },
          { id: 'math.KT', name: 'K-Theory and Homology' },
          { id: 'math.LO', name: 'Logic' },
          { id: 'math.MP', name: 'Mathematical Physics' },
          { id: 'math.MG', name: 'Metric Geometry' },
          { id: 'math.NT', name: 'Number Theory' },
          { id: 'math.NA', name: 'Numerical Analysis' },
          { id: 'math.OA', name: 'Operator Algebras' },
          { id: 'math.OC', name: 'Optimization and Control' },
          { id: 'math.PR', name: 'Probability' },
          { id: 'math.QA', name: 'Quantum Algebra' },
          { id: 'math.RT', name: 'Representation Theory' },
          { id: 'math.RA', name: 'Rings and Algebras' },
          { id: 'math.SP', name: 'Spectral Theory' },
          { id: 'math.ST', name: 'Statistics Theory' },
          { id: 'math.SG', name: 'Symplectic Geometry' },
        ],
      },
    ],
  },
  {
    id: 'grp_cs',
    slug: 'cs',
    name: 'Computer Science',
    searchKey: 'computer_science',
    archives: [
      {
        id: 'cs',
        codeDisplay: 'CoRR',
        name: 'Computing Research Repository',
        groupId: 'grp_cs',
        groupName: 'Computer Science',
        since: 'January 1993',
        hasDetailedDesc: true,
        includesPrefix: true,
        categories: [
          { id: 'cs.AI', name: 'Artificial Intelligence' },
          { id: 'cs.CL', name: 'Computation and Language' },
          { id: 'cs.CC', name: 'Computational Complexity' },
          { id: 'cs.CE', name: 'Computational Engineering, Finance, and Science' },
          { id: 'cs.CG', name: 'Computational Geometry' },
          { id: 'cs.GT', name: 'Computer Science and Game Theory' },
          { id: 'cs.CV', name: 'Computer Vision and Pattern Recognition' },
          { id: 'cs.CY', name: 'Computers and Society' },
          { id: 'cs.CR', name: 'Cryptography and Security' },
          { id: 'cs.DS', name: 'Data Structures and Algorithms' },
          { id: 'cs.DB', name: 'Databases' },
          { id: 'cs.DL', name: 'Digital Libraries' },
          { id: 'cs.DM', name: 'Discrete Mathematics' },
          { id: 'cs.DC', name: 'Distributed, Parallel, and Cluster Computing' },
          { id: 'cs.ET', name: 'Emerging Technologies' },
          { id: 'cs.FL', name: 'Formal Languages and Automata Theory' },
          { id: 'cs.GL', name: 'General Literature' },
          { id: 'cs.GR', name: 'Graphics' },
          { id: 'cs.AR', name: 'Hardware Architecture' },
          { id: 'cs.HC', name: 'Human-Computer Interaction' },
          { id: 'cs.IR', name: 'Information Retrieval' },
          { id: 'cs.IT', name: 'Information Theory' },
          { id: 'cs.LO', name: 'Logic in Computer Science' },
          { id: 'cs.LG', name: 'Machine Learning' },
          { id: 'cs.MS', name: 'Mathematical Software' },
          { id: 'cs.MA', name: 'Multiagent Systems' },
          { id: 'cs.MM', name: 'Multimedia' },
          { id: 'cs.NI', name: 'Networking and Internet Architecture' },
          { id: 'cs.NE', name: 'Neural and Evolutionary Computing' },
          { id: 'cs.NA', name: 'Numerical Analysis' },
          { id: 'cs.OS', name: 'Operating Systems' },
          { id: 'cs.OH', name: 'Other Computer Science' },
          { id: 'cs.PF', name: 'Performance' },
          { id: 'cs.PL', name: 'Programming Languages' },
          { id: 'cs.RO', name: 'Robotics' },
          { id: 'cs.SI', name: 'Social and Information Networks' },
          { id: 'cs.SE', name: 'Software Engineering' },
          { id: 'cs.SD', name: 'Sound' },
          { id: 'cs.SC', name: 'Symbolic Computation' },
          { id: 'cs.SY', name: 'Systems and Control' },
        ],
      },
    ],
  },
  {
    id: 'grp_q-bio',
    slug: 'q-bio',
    name: 'Quantitative Biology',
    searchKey: 'q_bio',
    archives: [
      {
        id: 'q-bio',
        codeDisplay: 'q-bio',
        name: 'Quantitative Biology',
        groupId: 'grp_q-bio',
        groupName: 'Quantitative Biology',
        since: 'September 2003',
        hasDetailedDesc: true,
        includesPrefix: true,
        categories: [
          { id: 'q-bio.BM', name: 'Biomolecules' },
          { id: 'q-bio.CB', name: 'Cell Behavior' },
          { id: 'q-bio.GN', name: 'Genomics' },
          { id: 'q-bio.MN', name: 'Molecular Networks' },
          { id: 'q-bio.NC', name: 'Neurons and Cognition' },
          { id: 'q-bio.OT', name: 'Other Quantitative Biology' },
          { id: 'q-bio.PE', name: 'Populations and Evolution' },
          { id: 'q-bio.QM', name: 'Quantitative Methods' },
          { id: 'q-bio.SC', name: 'Subcellular Processes' },
          { id: 'q-bio.TO', name: 'Tissues and Organs' },
        ],
      },
    ],
  },
  {
    id: 'grp_q-fin',
    slug: 'q-fin',
    name: 'Quantitative Finance',
    searchKey: 'q_fin',
    archives: [
      {
        id: 'q-fin',
        codeDisplay: 'q-fin',
        name: 'Quantitative Finance',
        groupId: 'grp_q-fin',
        groupName: 'Quantitative Finance',
        since: 'December 2008',
        hasDetailedDesc: true,
        includesPrefix: true,
        categories: [
          { id: 'q-fin.CP', name: 'Computational Finance' },
          { id: 'q-fin.EC', name: 'Economics' },
          { id: 'q-fin.GN', name: 'General Finance' },
          { id: 'q-fin.MF', name: 'Mathematical Finance' },
          { id: 'q-fin.PM', name: 'Portfolio Management' },
          { id: 'q-fin.PR', name: 'Pricing of Securities' },
          { id: 'q-fin.RM', name: 'Risk Management' },
          { id: 'q-fin.ST', name: 'Statistical Finance' },
          { id: 'q-fin.TR', name: 'Trading and Market Microstructure' },
        ],
      },
    ],
  },
  {
    id: 'grp_stat',
    slug: 'stat',
    name: 'Statistics',
    searchKey: 'statistics',
    archives: [
      {
        id: 'stat',
        codeDisplay: 'stat',
        name: 'Statistics',
        groupId: 'grp_stat',
        groupName: 'Statistics',
        since: 'April 2007',
        hasDetailedDesc: true,
        includesPrefix: true,
        categories: [
          { id: 'stat.AP', name: 'Applications' },
          { id: 'stat.CO', name: 'Computation' },
          { id: 'stat.ML', name: 'Machine Learning' },
          { id: 'stat.ME', name: 'Methodology' },
          { id: 'stat.OT', name: 'Other Statistics' },
          { id: 'stat.TH', name: 'Statistics Theory' },
        ],
      },
    ],
  },
  {
    id: 'grp_eess',
    slug: 'eess',
    name: 'Electrical Engineering and Systems Science',
    searchKey: 'eess',
    archives: [
      {
        id: 'eess',
        codeDisplay: 'eess',
        name: 'Electrical Engineering and Systems Science',
        groupId: 'grp_eess',
        groupName: 'Electrical Engineering and Systems Science',
        since: 'September 2017',
        hasDetailedDesc: true,
        includesPrefix: true,
        categories: [
          { id: 'eess.AS', name: 'Audio and Speech Processing' },
          { id: 'eess.IV', name: 'Image and Video Processing' },
          { id: 'eess.SP', name: 'Signal Processing' },
          { id: 'eess.SY', name: 'Systems and Control' },
        ],
      },
    ],
  },
  {
    id: 'grp_econ',
    slug: 'econ',
    name: 'Economics',
    searchKey: 'economics',
    archives: [
      {
        id: 'econ',
        codeDisplay: 'econ',
        name: 'Economics',
        groupId: 'grp_econ',
        groupName: 'Economics',
        since: 'September 2017',
        hasDetailedDesc: true,
        includesPrefix: true,
        categories: [
          { id: 'econ.EM', name: 'Econometrics' },
          { id: 'econ.GN', name: 'General Economics' },
          { id: 'econ.TH', name: 'Theoretical Economics' },
        ],
      },
    ],
  },
  {
    id: 'grp_general', slug: 'general', name: 'General', searchKey: 'general',
    archives: [{
      id: 'unclassified', codeDisplay: 'unclassified', name: 'Unclassified',
      groupId: 'grp_general', groupName: 'General', since: 'December 2026', categories: [],
    }],
  },
];

// Fast O(1) lookup maps built once at module load
export const CATEGORY_MAP = new Map<string, CategoryInfo>();
export const ARCHIVE_MAP = new Map<string, ArchiveInfo>();
export const GROUP_MAP = new Map<string, GroupInfo>();

for (const g of ARXIV_GROUPS) {
  GROUP_MAP.set(g.id, g);
  GROUP_MAP.set(g.slug, g);
  for (const a of g.archives) {
    ARCHIVE_MAP.set(a.id, a);
    if (a.categories.length === 0) {
      CATEGORY_MAP.set(a.id, {
        id: a.id,
        name: a.name,
        archive: a.id,
        groupId: g.id,
        groupName: g.name,
      });
    } else {
      for (const c of a.categories) {
        CATEGORY_MAP.set(c.id, {
          id: c.id,
          name: c.name,
          short: c.short,
          archive: a.id,
          groupId: g.id,
          groupName: g.name,
        });
      }
    }
  }
}

export function getCategoryName(code: string): string {
  return CATEGORY_MAP.get(code)?.name ?? ARCHIVE_MAP.get(code)?.name ?? code;
}

export function getArchiveForCategory(code: string): string {
  const cat = CATEGORY_MAP.get(code);
  if (cat) return cat.archive;
  if (ARCHIVE_MAP.has(code)) return code;
  const dot = code.indexOf('.');
  return dot > 0 ? code.slice(0, dot) : code;
}

export function getGroupForCategory(code: string): { id: string; name: string } {
  const cat = CATEGORY_MAP.get(code);
  if (cat) return { id: cat.groupId, name: cat.groupName };
  const arch = ARCHIVE_MAP.get(code);
  if (arch) return { id: arch.groupId, name: arch.groupName };
  return { id: 'grp_cs', name: 'Computer Science' };
}

export function formatSubjectLabel(code: string): string {
  const name = getCategoryName(code);
  return name === code ? code : `${name} (${code})`;
}

export const ALL_CATEGORIES: CategoryInfo[] = Array.from(CATEGORY_MAP.values());

export const GROUP_SEARCH_KEY: Record<string, string> = {
  grp_physics: 'physics',
  physics: 'physics',
  grp_math: 'mathematics',
  math: 'mathematics',
  grp_cs: 'computer_science',
  cs: 'computer_science',
  'grp_q-bio': 'q_biology',
  'q-bio': 'q_biology',
  'grp_q-fin': 'q_finance',
  'q-fin': 'q_finance',
  grp_stat: 'statistics',
  stat: 'statistics',
  grp_eess: 'eess',
  eess: 'eess',
  grp_econ: 'economics',
  econ: 'economics',
};

// Homepage dropdown order matches live arxiv.org exactly:
// Physics, Mathematics, Quantitative Biology, Computer Science, Quantitative Finance, Statistics, EESS, Economics
export const HOME_DROPDOWN_GROUPS: GroupInfo[] = [
  GROUP_MAP.get('grp_physics')!,
  GROUP_MAP.get('grp_math')!,
  GROUP_MAP.get('grp_q-bio')!,
  GROUP_MAP.get('grp_cs')!,
  GROUP_MAP.get('grp_q-fin')!,
  GROUP_MAP.get('grp_stat')!,
  GROUP_MAP.get('grp_eess')!,
  GROUP_MAP.get('grp_econ')!,
];
