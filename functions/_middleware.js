import { withProjectHeaders } from './utils/projectHeaders.js';

// 可选开关：部署后如发现 JS/CSS 异常，把 ENABLE_PRECOMPRESSED_BR 改为 false 即回退到 Cloudflare 原压缩。
const ENABLE_PRECOMPRESSED_BR = true;
const ENABLE_EARLY_HINTS = true;

const COMPRESSIBLE = /\.(?:js|css)$/i;
const PRELOAD_LINKS = [
    '</js/chunk-vendors.afbfd4cf.js>; rel=preload; as=script',
    '</js/app.29e6cfda.js>; rel=preload; as=script',
    '</css/chunk-vendors.c8a4c1c7.css>; rel=preload; as=style',
];

function contentTypeOf(pathname) {
    if (pathname.endsWith('.js')) return 'application/javascript; charset=utf-8';
    if (pathname.endsWith('.css')) return 'text/css; charset=utf-8';
    return null;
}

// 直接返回仓库内 brotli q11 预压缩文件（521 KB -> 400 KB），避免 Cloudflare 低质量重压。
async function tryPrecompressedBr(context) {
    const { request, env } = context;
    if (!ENABLE_PRECOMPRESSED_BR) return null;
    if (request.method !== 'GET' && request.method !== 'HEAD') return null;
    const acceptEncoding = request.headers.get('Accept-Encoding') || '';
    if (!/\bbr\b/i.test(acceptEncoding)) return null;

    const url = new URL(request.url);
    if (!COMPRESSIBLE.test(url.pathname)) return null;
    if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return null;

    try {
        const brRequest = new Request(new URL(url.pathname + '.br', url).toString(), {
            method: 'GET',
            headers: { 'Accept-Encoding': 'identity' },
        });
        const asset = await env.ASSETS.fetch(brRequest);
        if (!asset.ok) return null;

        // 上游若对 .br 又套了一层编码，直接回退，避免浏览器解压失败。
        if ((asset.headers.get('Content-Encoding') || '').trim()) return null;

        const headers = new Headers();
        const contentType = contentTypeOf(url.pathname);
        if (contentType) headers.set('Content-Type', contentType);
        headers.set('Content-Encoding', 'br');
        headers.set('Vary', 'Accept-Encoding');
        // 只让浏览器缓存：CF 边缘不区分 Accept-Encoding 缓存本响应，
        // 否则 br 正文会被当作原文发给 gzip/identity 客户端导致 JS 解析失败。
        headers.set('Cache-Control', 'private, max-age=31536000, immutable');

        const etag = asset.headers.get('ETag');
        if (etag) headers.set('ETag', etag);

        return new Response(request.method === 'HEAD' ? null : await asset.arrayBuffer(), {
            status: 200,
            headers,
        });
    } catch {
        return null;
    }
}

// 让 Cloudflare 在 103 Early Hints 阶段提前下发主资源，抵消连接排队与 TLS 抖动。
function withEarlyHints(response, request) {
    if (!ENABLE_EARLY_HINTS || request.method !== 'GET') return response;
    if (!(response.headers.get('Content-Type') || '').includes('text/html')) return response;

    const headers = new Headers(response.headers);
    const existing = headers.get('Link');
    headers.set('Link', PRELOAD_LINKS.concat(existing ? [existing] : []).join(', '));
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

export async function onRequest(context) {
    const runtime = context.data.serverRuntime;
    context.env.SERVER_RUNTIME = runtime === 'node' || runtime === 'worker' ? runtime : 'pages';

    const precompressed = await tryPrecompressedBr(context);
    const response = precompressed || withEarlyHints(await context.next(), context.request);
    return withProjectHeaders(response);
}
