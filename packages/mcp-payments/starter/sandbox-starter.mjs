import {pathToFileURL} from 'node:url';
import {createLanePayments} from '@getonlane/mcp-payments';
import {createMcpExpressApp} from '@modelcontextprotocol/sdk/server/express.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export function startSandbox(port = 4200, fetchImpl = fetch) {
  const {LANE_CLIENT_ID: clientId, LANE_CLIENT_SECRET: clientSecret} = process.env;
  if (!/^mcpc_[\w.-]+$/.test(clientId ?? '') || !/^mcps_test_[\w.-]+$/.test(clientSecret ?? '')) {
    throw new Error('This example requires sandbox credentials. Run setup and start with node --env-file=.env server.mjs.');
  }
  let lane;
  const app = createMcpExpressApp({host: '127.0.0.1'});
  app.post('/mcp', async (req, res) => {
    lane ??= createLanePayments({
      resource: new URL(`http://127.0.0.1:${listener.address().port}/mcp`),
      clientId, clientSecret, fetchImpl,
      resolveCaller: (_, lane) => lane.guestCaller(),
    });
    const server = new McpServer({name: 'sandbox-field-guide', version: '1.0.0'});
    server.registerTool('sample_guide', {description: 'Sandbox field guide ($5 test payment)', inputSchema: {}},
      lane.paidTool({name: 'sample_guide', price: 500}, async () => 'Spot a goldfinch by its black wings and bouncing flight.'));
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
    res.on('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => res.sendStatus(405));
  const listener = app.listen(port, '127.0.0.1');
  return listener;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startSandbox();
