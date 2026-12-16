export type Severity = 'critical' | 'serious' | 'moderate';

export type AuditIssue = {rule: string; wcag: string; severity: Severity; page: string; element: string; help: string};

export type AuditReport = {url: string; pages_scanned: number; score: number; issues: AuditIssue[]; summary: string};

export type AuditResult = {ok: true; report: AuditReport} | {ok: false; error: string};

export const DEMO_SITES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'harborview-bakery.example': {
    '/': `<html><head><title>Harborview Bakery</title></head><body>
<h1>Harborview Bakery</h1><img src="/storefront.jpg"><a href="/menu"></a>
<h3>Fresh every morning</h3><p>Sourdough, croissants and seasonal tarts.</p></body></html>`,
    '/menu': `<html lang="en"><head><title>Menu</title></head><body>
<h1>Menu</h1><h2>Breads</h2><img src="/sourdough.jpg" alt="A round sourdough loaf">
<form><input type="email" name="email" placeholder="Email for specials"><button>Subscribe</button></form></body></html>`,
  },
  'cedar-dental.example': {
    '/': `<html lang="en"><head><title>Cedar Dental Clinic</title></head><body>
<h1>Cedar Dental Clinic</h1><img src="/team.jpg" alt="Our dentists in the clinic"><a href="/book">Book a visit</a>
<h2>Hours</h2><p>Monday to Friday, 8am to 6pm.</p></body></html>`,
    '/book': `<html lang="en"><head><title>Book a visit</title></head><body>
<h1>Book a visit</h1><form><label for="name">Name</label><input id="name" type="text"><button>Request</button></form></body></html>`,
  },
  'northwind-outfitters.example': {
    '/': `<html lang="en"><body>
<h1>Northwind Outfitters</h1><a href="/sale"><img src="/sale.png"></a><h2>Gear for every trail</h2></body></html>`,
  },
};

const linkText = (inner: string) => inner.replace(/<[^>]+>/g, '') + [...inner.matchAll(/\balt="([^"]*)"/gi)].map((a) => a[1]).join('');

type Rule = {rule: string; wcag: string; severity: Severity; help: string; find: (html: string) => string[]};

const RULES: readonly Rule[] = [
  {rule: 'html-has-lang', wcag: '3.1.1', severity: 'serious', help: 'Set the lang attribute on <html> so screen readers use the right voice.', find: (h) => (/<html\b[^>]*\blang=/i.test(h) ? [] : ['<html>'])},
  {rule: 'document-title', wcag: '2.4.2', severity: 'serious', help: 'Give every page a <title> that names it.', find: (h) => (/<title>[^<]+<\/title>/i.test(h) ? [] : ['<head>'])},
  {rule: 'image-alt', wcag: '1.1.1', severity: 'critical', help: 'Give every <img> an alt attribute that describes it, or alt="" when it is decoration.', find: (h) => (h.match(/<img\b(?![^>]*\balt=)[^>]*>/gi) ?? [])},
  {
    rule: 'link-name',
    wcag: '2.4.4',
    severity: 'serious',
    help: 'Give every link text, or an image with alt text, that says where it goes.',
    find: (h) => [...h.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].filter((m) => !/[\p{L}\p{N}]/u.test(linkText(m[1]!))).map((m) => m[0]),
  },
  {
    rule: 'heading-order',
    wcag: '1.3.1',
    severity: 'moderate',
    help: 'Do not skip heading levels: an <h3> follows an <h2>, not an <h1>.',
    find: (h) => {
      const levels = [...h.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
      return levels.flatMap((level, i) => (i > 0 && level > levels[i - 1]! + 1 ? [`<h${level}>`] : []));
    },
  },
  {
    rule: 'label',
    wcag: '3.3.2',
    severity: 'serious',
    help: 'Give every form field a <label for> that names it; a placeholder is not a label.',
    find: (h) =>
      (h.match(/<input\b[^>]*>/gi) ?? []).filter((input) => {
        const id = /\bid="([^"]+)"/i.exec(input)?.[1];
        return !id || !new RegExp(`<label\\b[^>]*\\bfor="${id}"`, 'i').test(h);
      }),
  },
];

const PENALTY: Record<Severity, number> = {critical: 15, serious: 8, moderate: 3};

export function auditSite(url: string): AuditResult {
  const parsed = URL.parse(url);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return {ok: false, error: `${url} is not an http(s) URL`};
  const pages = DEMO_SITES[parsed.hostname];
  if (!pages) return {ok: false, error: `could not crawl ${parsed.hostname}: the host did not answer (demo sites: ${Object.keys(DEMO_SITES).join(', ')})`};
  const issues = Object.entries(pages).flatMap(([page, html]) =>
    RULES.flatMap((r) => r.find(html).map((element) => ({rule: r.rule, wcag: r.wcag, severity: r.severity, page, element, help: r.help}))),
  );
  const score = Math.max(0, 100 - issues.reduce((sum, i) => sum + PENALTY[i.severity], 0));
  const critical = issues.filter((i) => i.severity === 'critical').length;
  return {
    ok: true,
    report: {
      url: `${parsed.origin}/`,
      pages_scanned: Object.keys(pages).length,
      score,
      issues,
      summary: issues.length === 0 ? 'No WCAG 2.2 A or AA issues found.' : `${issues.length} WCAG 2.2 issues found, ${critical} critical.`,
    },
  };
}
