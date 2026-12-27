/**
 * @file `poppyManifest`: the Personal Agent Protocol 1.0 discovery document that lists the
 * merchant's MCP server.
 */


import {isIpLiteral, isPrivateOrLocalHost, trimTrailingDots} from './common.js';

/** A Personal Agent Protocol 1.0 manifest that lists one MCP server and declares no `auth` block. */
export type PoppyManifest = {
  protocol_version: '1.0';
  organization: {name: string; domain: string};
  apis: [{type: 'mcp'; url: string; description: string}];
};

/**
 * Returns the manifest that a merchant serves as JSON at `POPPY_PATH` on the host of `resource`. Personal agents
 * refuse a manifest whose `organization.domain` is not the host that served it. Throws `TypeError` for a resource
 * that is not https on a public domain, carries credentials, a query or fragment, or for a blank name or description.
 */
export function poppyManifest(input: {resource: URL; name: string; description: string}): PoppyManifest {
  const resource = input.resource;
  if (!(resource instanceof URL) || resource.protocol !== 'https:') {
    throw new TypeError('poppyManifest requires an https resource on a public domain; Poppy refuses http and localhost');
  }
  if (resource.username !== '' || resource.password !== '') {
    throw new TypeError('poppyManifest refuses a resource with embedded credentials');
  }
  if (resource.search !== '' || resource.hash !== '') {
    throw new TypeError('poppyManifest requires a canonical resource URL without a query string or fragment');
  }
  const hostname = trimTrailingDots(resource.hostname.toLowerCase());
  if (!hostname.includes('.') || isIpLiteral(hostname) || isPrivateOrLocalHost(hostname)) {
    throw new TypeError('poppyManifest requires an https resource on a public domain; Poppy refuses localhost, IP literals and private hosts');
  }
  const name = nonBlank(input.name, 'name: the name agents show for your business');
  const description = nonBlank(input.description, 'description: what agents can do with your MCP server');
  return {
    protocol_version: '1.0',
    organization: {name, domain: resource.hostname},
    apis: [{type: 'mcp', url: resource.href, description}],
  };
}

function nonBlank(value: unknown, what: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new TypeError(`poppyManifest requires a non-blank ${what}`);
  return text;
}
