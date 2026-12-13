const DEFAULT_FRAME_ANCESTORS = "'self' https://streamflix.stream https://www.streamflix.stream";

export async function onRequest(context) {
    const response = await context.next();
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
        return response;
    }

    const allowed = (context.env && context.env.ALLOWED_FRAME_ANCESTORS) || DEFAULT_FRAME_ANCESTORS;
    const headers = new Headers(response.headers);
    headers.delete('X-Frame-Options');

    const csp = headers.get('Content-Security-Policy');
    if (csp) {
        const updatedCsp = /frame-ancestors\s+[^;]+/i.test(csp)
            ? csp.replace(/frame-ancestors\s+[^;]+/i, `frame-ancestors ${allowed}`)
            : `${csp.replace(/;\s*$/, '')}; frame-ancestors ${allowed};`;
        headers.set('Content-Security-Policy', updatedCsp);
    } else {
        headers.set('Content-Security-Policy', `frame-ancestors ${allowed};`);
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}
