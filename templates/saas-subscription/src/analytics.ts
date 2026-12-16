import {createHash} from 'node:crypto';

export const SITES = {
  'demo-shop': {name: 'Juniper Tea Shop', baseVisitors: 1800},
  'demo-blog': {name: 'Trailhead Journal', baseVisitors: 950},
} as const;
export type SiteId = keyof typeof SITES;

export type DailyMetrics = {date: string; visitors: number; pageviews: number; conversions: number; revenue_usd: number};

const LAST_DAY = Date.UTC(2026, 10, 30);
const DAY_MS = 86_400_000;

const isSite = (siteId: string): siteId is SiteId => Object.hasOwn(SITES, siteId);

function day(siteId: SiteId, daysAgo: number): DailyMetrics {
  const at = LAST_DAY - daysAgo * DAY_MS;
  const h = createHash('sha256').update(`${siteId}:${at}`).digest();
  const weekend = [0, 6].includes(new Date(at).getUTCDay()) ? 0.7 : 1;
  const visitors = Math.round(SITES[siteId].baseVisitors * weekend * (0.85 + (h[0]! / 255) * 0.3));
  const conversions = Math.round(visitors * (0.015 + (h[1]! / 255) * 0.02));
  return {
    date: new Date(at).toISOString().slice(0, 10),
    visitors,
    pageviews: Math.round(visitors * (2.2 + (h[2]! / 255) * 1.6)),
    conversions,
    revenue_usd: Math.round(conversions * (28 + (h[3]! / 255) * 20) * 100) / 100,
  };
}

const range = (siteId: SiteId, days: number) => Array.from({length: days}, (_, i) => day(siteId, days - 1 - i));

export function siteOverview(siteId: string) {
  if (!isSite(siteId)) return {error: 'unknown_site', site_id: siteId, sites: Object.keys(SITES)};
  const week = range(siteId, 7);
  return {
    site_id: siteId,
    name: SITES[siteId].name,
    period: {from: week[0]!.date, to: week[6]!.date},
    visitors: week.reduce((sum, d) => sum + d.visitors, 0),
    pageviews: week.reduce((sum, d) => sum + d.pageviews, 0),
  };
}

export function exportReport(siteId: string, rangeDays: number, format: 'csv' | 'json') {
  if (!isSite(siteId)) return {error: 'unknown_site', site_id: siteId, sites: Object.keys(SITES)};
  const rows = range(siteId, rangeDays);
  const header = 'date,visitors,pageviews,conversions,revenue_usd';
  const content =
    format === 'csv' ? [header, ...rows.map((r) => `${r.date},${r.visitors},${r.pageviews},${r.conversions},${r.revenue_usd.toFixed(2)}`)].join('\n') : JSON.stringify(rows);
  return {
    site_id: siteId,
    format,
    rows: rows.length,
    period: {from: rows[0]!.date, to: rows.at(-1)!.date},
    mime_type: format === 'csv' ? 'text/csv' : 'application/json',
    content,
  };
}
