import { DurableObject } from 'cloudflare:workers';

// Only forward headers the upstream API actually needs. Never pass through
// anything from the inbound request that could reveal the true client
// origin (cf-connecting-ip, cf-ipcountry, cf-ray, x-forwarded-for, via, ...) —
// forwarding those defeats the point of proxying and can get the request
// blocked by upstream anti-abuse/geo rules.
const ANTHROPIC_FORWARD_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta'];
const BRAVE_FORWARD_HEADERS = ['accept'];

function pickHeaders(request: Request, allowlist: string[]): Headers {
  const headers = new Headers();
  for (const name of allowlist) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const proxySecret = request.headers.get('x-proxy-secret');
    if (!proxySecret || proxySecret !== env.PROXY_SECRET) {
      return new Response('Unauthorized', { status: 401 });
    }

    const url = new URL(request.url);
    // Normalize pathname: collapse multiple leading slashes
    const pathname = '/' + url.pathname.replace(/^\/+/, '');
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';

    // Diagnostics: where this Worker runs and how a Cloudflare-fronted site
    // (api.anthropic.com is one) sees its outbound requests. Behind the secret.
    if (pathname === '/debug/egress') {
      const trace = await fetch('https://www.cloudflare.com/cdn-cgi/trace').then((r) => r.text(), (e) => `trace failed: ${e}`);
      const cf = request.cf as { colo?: string; country?: string } | undefined;
      const inbound = `inbound colo=${cf?.colo ?? '?'} country=${cf?.country ?? '?'}`;
      // The same trace, but fetched from a Durable Object pinned to North America
      const stub = env.EGRESS.get(env.EGRESS.idFromName('egress-na'), { locationHint: 'wnam' });
      const doTrace = await stub.fetch('https://egress/cdn-cgi-trace').then((r) => r.text(), (e) => `do trace failed: ${e}`);
      return new Response(`${inbound}\n--- outbound trace ---\n${trace}\n--- durable object trace ---\n${doTrace}`, { headers: { 'content-type': 'text/plain' } });
    }

    // Forward to Anthropic API
    // Handles both /anthropic/v1/* (when ANTHROPIC_PROXY_URL ends with /anthropic)
    // and /v1/* (when ANTHROPIC_PROXY_URL is the root URL)
    if (pathname.startsWith('/anthropic/') || pathname.startsWith('/v1/')) {
      const apiPath = pathname.startsWith('/anthropic/') ? pathname.slice('/anthropic'.length) : pathname;
      // Through Cloudflare, Anthropic sees the caller's country (loc=RU via /debug/egress) and answers 403.
      // With ANTHROPIC_RELAY_URL set, requests go to a relay outside Cloudflare (Vercel, US), which forwards
      // them to api.anthropic.com; the relay checks the same x-proxy-secret.
      const relay = env.ANTHROPIC_RELAY_URL?.replace(/\/+$/, '');
      const target = relay ? `${relay}${apiPath}${url.search}` : `https://api.anthropic.com${apiPath}${url.search}`;
      const headers = pickHeaders(request, ANTHROPIC_FORWARD_HEADERS);
      headers.set('x-api-key', env.ANTHROPIC_API_KEY);
      if (relay) headers.set('x-proxy-secret', env.PROXY_SECRET);
      return fetch(target, {
        method: request.method,
        headers,
        body: request.body,
        ...(hasBody ? { duplex: 'half' as const } : {}),
      });
    }

    // Forward to Brave Search
    // Handles both /brave/res/* (when BRAVE_PROXY_URL ends with /brave)
    // and /res/* (when BRAVE_PROXY_URL is the root URL)
    if (pathname.startsWith('/brave/') || pathname.startsWith('/res/')) {
      const apiPath = pathname.startsWith('/brave/') ? pathname.slice('/brave'.length) : pathname;
      const target = `https://api.search.brave.com${apiPath}${url.search}`;
      const headers = pickHeaders(request, BRAVE_FORWARD_HEADERS);
      headers.set('X-Subscription-Token', env.BRAVE_SEARCH_API_KEY);
      return fetch(target, {
        method: request.method,
        headers,
        body: request.body,
        ...(hasBody ? { duplex: 'half' as const } : {}),
      });
    }

    return new Response('Not Found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// Durable Object used as an egress point in North America (diagnostics for now)
export class EgressDO extends DurableObject {
  async fetch(_request: Request): Promise<Response> {
    const trace = await fetch('https://www.cloudflare.com/cdn-cgi/trace').then((r) => r.text(), (e) => `trace failed: ${e}`);
    return new Response(trace, { headers: { 'content-type': 'text/plain' } });
  }
}
