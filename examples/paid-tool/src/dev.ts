import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {type CallerIdentity} from '@getonlane/mcp-payments';
import {generateLaneKeyPair} from '@getonlane/mcp-payments/signing';
import {createPaidToolServer} from './server.js';

export const DEMO_AGENT_TOKEN = 'demo-agent-token';

async function toWebRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const url = new URL(req.url ?? '/', origin);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((item) => headers.append(k, item));
    else if (v !== undefined) headers.set(k, v);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const chunks: Buffer[] = [];
  if (hasBody) {
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Request(url, {
    method: req.method,
    headers,
    ...(hasBody && chunks.length > 0 ? {body: Buffer.concat(chunks)} : {}),
  });
}

async function writeWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => res.setHeader(key, value));
  const buf = Buffer.from(await webRes.arrayBuffer());
  res.end(buf);
}

export async function startPaidToolDemoServer(opts?: {port?: number; host?: string}) {
  const host = opts?.host ?? process.env.HOST ?? '127.0.0.1';
  const port = opts?.port ?? Number(process.env.PORT ?? 3000);
  const localOrigin = `http://${host}:${port}`;
  const resource = new URL('/mcp', localOrigin);

  const clientId = process.env.LANE_CLIENT_ID;
  const clientSecret = process.env.LANE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('Set LANE_CLIENT_ID and LANE_CLIENT_SECRET to a Lane sandbox server credential to start the demo server');
  }
  const signing = await generateLaneKeyPair({kid: 'demo-sig-1'});

  const srv = createPaidToolServer({
    resource,
    clientId,
    clientSecret,
    signingKeys: signing,
    ...(process.env.LANE_WEBHOOK_SECRET ? {webhookSecret: process.env.LANE_WEBHOOK_SECRET} : {}),
    authenticateRequest(req): CallerIdentity | null {
      const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
      if (token === DEMO_AGENT_TOKEN) return {sub: 'user_demo_1', clientResource: 'https://id.lane.xyz/c/demo-agent'};
      return null;
    },
  });

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const webReq = await toWebRequest(req, localOrigin);
        const webRes = await srv.fetch(webReq);
        await writeWebResponse(res, webRes);
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({error: err instanceof Error ? err.message : 'Internal server error'}));
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    sigJwksUrl: `${baseUrl}/.well-known/lane-sig-jwks.json`,
    catalogUrl: `${baseUrl}/.well-known/lane-catalog.json`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
