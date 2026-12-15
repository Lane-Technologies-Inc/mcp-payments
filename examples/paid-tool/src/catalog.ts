import {defineLineItem} from '@getonlane/mcp-payments';

export const REPORT_SUMMARY = defineLineItem({
  id: 'report-summary',
  title: 'Equity Research Brief — Summary',
  description: '2-page executive research summary with key financial multiples.',
  extensions: {'acme.report/v1': {depth: 'summary', format: 'markdown'}},
  metadata: {internal_sku: 'RPT-SUM'},
});

export const REPORT_DEEP = defineLineItem({
  id: 'report-deep',
  title: 'Equity Research Brief — Deep Dive',
  description: '10-section institutional analysis with full DCF valuation model.',
  extensions: {'acme.report/v1': {depth: 'deep', format: 'markdown+json'}},
  metadata: {internal_sku: 'RPT-DEEP'},
});

export const SEAT_BOOKING = defineLineItem({
  id: 'seat-reservation',
  title: 'Cabin Seat Reservation',
  description: 'Confirmed seat reservation (standard or front cabin).',
  extensions: {'acme.seat/v1': {cabin: 'standard'}},
});

export const PRINTED_BRIEF = defineLineItem({
  id: 'printed-brief',
  title: 'Printed Bound Equity Brief',
  description: 'Print-and-ship bound copy of an equity research report.',
  extensions: {'acme.print/v1': {binding: 'hardcover'}},
  fulfillment: {requiredBuyerFields: ['email', 'shipping_address']},
});

export const SCREENED_TICKER = defineLineItem({
  id: 'screened-ticker',
  title: 'Ticker Screen',
  description: 'One ticker screened against a factor model, billed per ticker.',
});
