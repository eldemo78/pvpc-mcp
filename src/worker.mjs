import { timingSafeEqual } from 'node:crypto';
import { makeHandler } from './fetch-handler.mjs';

export function makeWorker(handle = makeHandler()) {
  return {
    async fetch(request, env) {
      // Fail closed on the first deploy, before the secret has been set.
      const secret = env?.PVPC_MCP_TOKEN;
      if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) {
        return new Response('Servicio no configurado', { status: 503 });
      }

      const supplied = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      const guest = env?.PVPC_MCP_GUEST_TOKEN;
      const guestConfigured = typeof guest === 'string' && /^[a-f0-9]{64}$/.test(guest);
      const ownerMatches = !!supplied && timingSafeEqual(Buffer.from(supplied), Buffer.from(secret));
      const guestMatches = !!supplied && guestConfigured && timingSafeEqual(Buffer.from(supplied), Buffer.from(guest));
      if (!ownerMatches && !guestMatches) {
        return new Response('Se requiere una clave de acceso', {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="pvpc-mcp"', 'Cache-Control': 'no-store' },
        });
      }
      return handle(request);
    },
  };
}

export default makeWorker();
