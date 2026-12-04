import { createMcpHandler, McpServer as ModernMcpServer } from '@modelcontextprotocol/server';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createServer } from './tools.mjs';

const maxRequestBodySize = 16384;

export function makeHandler({ allowedOrigins = [], create = createServer,
  createModern = () => createServer({ Server: ModernMcpServer }) } = {}) {
  const modern = createMcpHandler(createModern, { legacy: 'reject', maxRequestBodySize });
  const origins = new Set(allowedOrigins);
  return async (request) => {
    const { pathname, origin } = new URL(request.url);
    const requestedOrigin = request.headers.get('origin');
    if (requestedOrigin && requestedOrigin !== origin && !origins.has(requestedOrigin)) {
      return new Response('Origen no permitido', { status: 403 });
    }
    if (pathname === '/health' && request.method === 'GET') return Response.json({ ok: true });
    if (pathname !== '/mcp') return new Response('No encontrado', { status: 404 });
    if (request.method !== 'POST') {
      return new Response('Este servidor MCP no mantiene sesiones ni streams GET.', {
        status: 405, headers: { Allow: 'POST' },
      });
    }
    if (request.headers.get('mcp-protocol-version') === '2026-07-28') {
      return modern.fetch(request);
    }
    const server = create();
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true, maxRequestBodySize,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  };
}
