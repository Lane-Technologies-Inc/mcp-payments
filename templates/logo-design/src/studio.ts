export const STYLES = {
  minimal: {font: 'Helvetica, Arial, sans-serif', colors: ['#1F2937', '#10B981', '#F9FAFB']},
  vintage: {font: 'Georgia, serif', colors: ['#5B3A29', '#C8A165', '#F4ECD8']},
  playful: {font: 'Verdana, sans-serif', colors: ['#7C3AED', '#F59E0B', '#FFF7ED']},
  geometric: {font: 'Futura, Trebuchet MS, sans-serif', colors: ['#0F172A', '#3B82F6', '#E2E8F0']},
  luxury: {font: 'Didot, Times New Roman, serif', colors: ['#111111', '#B8860B', '#FAF9F6']},
} as const;
export type Style = keyof typeof STYLES;

export const DELIVERABLES = {
  logo: {cents: 4900, title: 'Three logo concepts', criteria: ['3 distinct logo concepts', 'Each concept is a valid SVG that shows the full business name']},
  palette: {cents: 1500, title: 'Brand palette', criteria: ['A brand palette of 3 colors with hex codes']},
  favicon: {cents: 900, title: 'Favicon', criteria: ['A square favicon SVG with the initials']},
  social_banner: {cents: 1900, title: 'Social banner', criteria: ['A 1500x500 social banner SVG']},
} as const;
export type Deliverable = keyof typeof DELIVERABLES;

export const REVISIONS = 2;
export const REVISION_CENTS = 2000;

export type Brief = {business_name: string; style: Style; deliverables: readonly Deliverable[]};

export type DesignPackage = {
  concepts: {name: string; svg: string}[];
  palette?: {role: string; hex: string}[];
  favicon_svg?: string;
  social_banner_svg?: string;
};

const WIDTH = 400;
const FONT_PX = 28;
const fits = (line: string) => line.length * FONT_PX * 0.6 <= WIDTH - 40;
const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]!);
const initialsOf = (name: string) => name.split(/\s+/).filter((w) => /^\p{Lu}/u.test(w)).map((w) => w[0]).join('').slice(0, 3) || name.slice(0, 2).toUpperCase();
const svg = (w: number, h: number, inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${inner}</svg>`;

function stack(name: string): string[] {
  const lines: string[] = [];
  for (const word of name.split(/\s+/)) {
    const last = lines.at(-1);
    if (last !== undefined && fits(`${last} ${word}`)) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

const nameText = (lines: string[], x: number, y: number, fill: string, font: string, anchor = 'middle') =>
  `<text x="${x}" y="${y}" font-family="${font}" font-size="${FONT_PX}" fill="${fill}" text-anchor="${anchor}">${lines
    .map((l, i) => `<tspan x="${x}" dy="${i === 0 ? 0 : FONT_PX + 4}">${escape(l)}</tspan>`)
    .join('')}</text>`;

export function quoteLogo(brief: Brief): {quoteCents: number; criteria: string[]} {
  const picked = Object.keys(DELIVERABLES).filter((d) => brief.deliverables.includes(d as Deliverable)) as Deliverable[];
  return {
    quoteCents: picked.reduce((sum, d) => sum + DELIVERABLES[d].cents, 0) + REVISIONS * REVISION_CENTS,
    criteria: picked.flatMap((d) => [...DELIVERABLES[d].criteria]),
  };
}

export function renderConcepts(brief: Brief, round: number): {package: DesignPackage; checks: Record<string, boolean>; amountCents: number} {
  const {font, colors} = STYLES[brief.style];
  const [ink, accent, paper] = colors;
  const name = brief.business_name.trim();
  const lines = round === 1 ? [name] : stack(name);
  const initials = initialsOf(name);
  const concepts = [
    {name: 'Wordmark', svg: svg(WIDTH, 200, `<rect width="${WIDTH}" height="200" fill="${paper}"/>${nameText(lines, WIDTH / 2, 100, ink, font)}`)},
    {
      name: 'Emblem',
      svg: svg(WIDTH, 200, `<rect width="${WIDTH}" height="200" fill="${paper}"/><circle cx="60" cy="100" r="40" fill="${accent}"/>${nameText(lines, 230, 100, ink, font)}`),
    },
    {
      name: 'Monogram',
      svg: svg(
        WIDTH,
        200,
        `<rect width="${WIDTH}" height="200" fill="${ink}"/><text x="${WIDTH / 2}" y="70" font-family="${font}" font-size="40" fill="${accent}" text-anchor="middle">${escape(initials)}</text>${nameText(lines, WIDTH / 2, 130, paper, font)}`,
      ),
    },
  ];
  const pkg: DesignPackage = {concepts};
  if (brief.deliverables.includes('palette')) pkg.palette = [{role: 'ink', hex: ink}, {role: 'accent', hex: accent}, {role: 'paper', hex: paper}];
  if (brief.deliverables.includes('favicon')) pkg.favicon_svg = svg(64, 64, `<rect width="64" height="64" rx="12" fill="${accent}"/><text x="32" y="42" font-family="${font}" font-size="24" fill="${paper}" text-anchor="middle">${escape(initials)}</text>`);
  if (brief.deliverables.includes('social_banner')) pkg.social_banner_svg = svg(1500, 500, `<rect width="1500" height="500" fill="${ink}"/>${nameText([name], 750, 260, paper, font)}`);

  const shown = (s: string) => [...s.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].filter((m) => fits(m[1]!)).map((m) => m[1]).join(' ') === escape(name);
  const checks: Record<string, boolean> = {
    '3 distinct logo concepts': concepts.length === 3 && new Set(concepts.map((c) => c.svg)).size === 3,
    'Each concept is a valid SVG that shows the full business name': concepts.every((c) => c.svg.startsWith('<svg xmlns=') && c.svg.endsWith('</svg>') && shown(c.svg)),
    'A brand palette of 3 colors with hex codes': pkg.palette?.length === 3 && pkg.palette.every((p) => /^#[0-9A-F]{6}$/.test(p.hex)),
    'A square favicon SVG with the initials': pkg.favicon_svg?.includes('width="64" height="64"') === true && pkg.favicon_svg.includes(escape(initials)),
    'A 1500x500 social banner SVG': pkg.social_banner_svg?.includes('width="1500" height="500"') === true,
  };
  const {quoteCents, criteria} = quoteLogo(brief);
  return {
    package: pkg,
    checks: Object.fromEntries(criteria.map((c) => [c, checks[c] === true])),
    amountCents: quoteCents - REVISIONS * REVISION_CENTS + (round - 1) * REVISION_CENTS,
  };
}
