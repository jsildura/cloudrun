/**
 * Cloudflare Pages Function — proxies all /api/* requests to the backend.
 *
 * This catch-all function handles any path under /api/ and forwards it
 * to the EC2 backend specified by the API_URL environment variable.
 *
 * Environment variables (set in Pages dashboard):
 *   API_URL — The backend URL (e.g. https://amdlxd.duckdns.org)
 */

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);

    // ── Handle CORS preflight ────────────────────────────────────────
    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, HEAD',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept, Range, X-Requested-With, X-Reserve-Passcode',
                'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length, Content-Type, Accept-Ranges',
                'Access-Control-Max-Age': '86400',
            },
        });
    }

    // ── Proxy to backend ─────────────────────────────────────────────
    const backendUrl = env.API_URL;
    if (!backendUrl) {
        return new Response(
            JSON.stringify({ detail: 'API_URL not configured' }),
            { status: 502, headers: { 'content-type': 'application/json' } }
        );
    }

    // Build the target URL: backend + original path + query string
    const target = new URL(url.pathname + url.search, backendUrl);

    // Clone the incoming request, forwarding method, headers, and body
    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.delete('cf-connecting-ip');

    const hasBody = !['GET', 'HEAD'].includes(request.method.toUpperCase());
    const proxyRequest = new Request(target.toString(), {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: 'follow',
    });

    try {
        const response = await fetch(proxyRequest);

        // Enrich zip-ticket responses with direct backend URL so large multi-GB ZIP
        // downloads stream directly from the backend VM without Worker buffering/limits.
        if (
            request.method === 'POST' &&
            /^\/api\/downloads\/[^/]+\/zip-ticket$/.test(url.pathname) &&
            response.ok
        ) {
            const data = await response.json();
            if (data.path && data.ticket) {
                const direct = new URL(data.path, backendUrl);
                direct.searchParams.set('ticket', data.ticket);
                data.direct_url = direct.toString();
            }
            const headersOut = new Headers(response.headers);
            headersOut.delete('content-length');
            headersOut.set('content-type', 'application/json');
            const originHeader = request.headers.get('Origin') || '*';
            headersOut.set('Access-Control-Allow-Origin', originHeader);
            headersOut.set('Access-Control-Allow-Credentials', 'true');
            return new Response(JSON.stringify(data), {
                status: response.status,
                headers: headersOut,
            });
        }

        // Clone response and add CORS headers for the frontend
        const proxyResponse = new Response(response.body, response);
        const originHeader = request.headers.get('Origin') || '*';
        proxyResponse.headers.set('Access-Control-Allow-Origin', originHeader);
        proxyResponse.headers.set('Access-Control-Allow-Credentials', 'true');
        proxyResponse.headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, Content-Type, Accept-Ranges');
        return proxyResponse;
    } catch (err) {
        return new Response(
            JSON.stringify({ detail: `Backend unreachable: ${err.message}` }),
            { status: 502, headers: { 'content-type': 'application/json' } }
        );
    }
}
