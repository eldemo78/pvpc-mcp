import { timingSafeEqual } from 'node:crypto';
import { makeHandler } from './fetch-handler.mjs';

export function makeWorker(handle = makeHandler()) {
  return {
    async fetch(request, env) {
      if (env?.PVPC_MCP_PUBLIC_MODE === 'true') {
        // Opt-in anonymous access always requires the Cloudflare limiter.
        const limiter = env.PVPC_MCP_RATE_LIMITER;
        if (typeof limiter?.limit !== 'function') {
          return new Response('Límite de peticiones no configurado', { status: 503 });
        }
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        const { success } = await limiter.limit({ key: ip });
        if (!success) {
          return new Response('Demasiadas peticiones', { status: 429, headers: { 'Retry-After': '60' } });
        }
        return handle(request);
      }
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
