import {price, type LanePayments} from '@getonlane/mcp-payments';

// Calculate actual cost server-side and cap the work at the agreed maximum.
export function variable(lane: LanePayments, cap: number, build: (topic: string) => Promise<{text: string; cents: number}>) {
  return lane.paidTool<{topic: string}>({
    name: 'report',
    price: price.variable(`Up to ${cap} cents per report`, {maxCentsPerCharge: cap}),
  }, async (args, call) => {
    const report = await build(args.topic);
    call.charge({cents: report.cents});
    return report.text;
  });
}
