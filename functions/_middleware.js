import { injectAssetCdnHtml } from './utils/assetCdn.js';
import { withProjectHeaders } from './utils/projectHeaders.js';

// 可选开关：部署后如发现 JS/CSS 异常，把 ENABLE_PRECOMPRESSED 改为 false 即回退到 Cloudflare 原压缩。
const ENABLE_PRECOMPRESSED = false;
const ENABLE_EARLY_HINTS = true;

const COMPRESSIBLE = /\.(?:js|css)$/i;
const PRELOAD_LINKS = [
    '</js/chunk-vendors.c56dd4e0.js>; rel=preload; as=script',
    '</js/app.8719ab37.js>; rel=preload; as=script',
    '</css/chunk-vendors.c6cdc793.css>; rel=preload; as=style',
];

function contentTypeOf(pathname) {
    if (pathname.endsWith('.js')) return 'application/javascript; charset=utf-8';
    if (pathname.endsWith('.css')) return 'text/css; charset=utf-8';
    return null;
}

// 从 Assets 读取指定文件的原始字节。强制 identity，避免 Assets/Pages 层再做编码协商，
// 或对同名 .js 自动套用目录里的 .br/.gz —— 这正是 gzip/identity 串味的来源。
async function fetchRawAsset(env, url) {
    return env.ASSETS.fetch(new Request(url, {
        method: 'GET',
        headers: { 'Accept-Encoding': 'identity' },
    }));
}

// 按 Accept-Encoding 精确返回 br / gzip / identity 三者之一：
//   br       -> 仓库内 brotli q11 预压缩 .br（约 409,568 B）
//   gzip     -> 仓库内 .gz（约 521,356 B）
//   identity -> 原始文件（约 1,664,577 B）
// 三种编码都必须由本 middleware 显式读取对应文件，绝不能落到 context.next()，
// 否则 CF Pages 会把同目录的 .br 当作该 URL 的规范表示，串给所有编码客户端。
async function tryCompressed(context) {
    const { request, env } = context || {};
    if (!ENABLE_PRECOMPRESSED || !request) return null;
    if (request.method !== 'GET' && request.method !== 'HEAD') return null;

    const url = new URL(request.url);
    if (!COMPRESSIBLE.test(url.pathname)) return null;
    if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return null;

    const acceptEncoding = request.headers.get('Accept-Encoding') || '';
    const wantsBr = /\bbr\b/i.test(acceptEncoding);
    const wantsGzip = !wantsBr && /\bgzip\b/i.test(acceptEncoding);

    // 候选按优先级排列；前一个缺失或不可用则回退到下一个，保证任何客户端都能拿到内容。
    const candidates = wantsBr
        ? [{ suffix: '.br', encoding: 'br' }, { suffix: '.gz', encoding: 'gzip' }, { suffix: '', encoding: null }]
        : wantsGzip
            ? [{ suffix: '.gz', encoding: 'gzip' }, { suffix: '', encoding: null }]
            : [{ suffix: '', encoding: null }];

    for (const { suffix, encoding } of candidates) {
        try {
            const asset = await fetchRawAsset(env, new URL(url.pathname + suffix, url).toString());
            if (!asset.ok) continue;

            // 上游若对文件又套了一层编码，跳过该候选，避免浏览器解压失败。
            if ((asset.headers.get('Content-Encoding') || '').trim()) continue;

            const headers = new Headers();
            const contentType = contentTypeOf(url.pathname);
            if (contentType) headers.set('Content-Type', contentType);
            if (encoding) headers.set('Content-Encoding', encoding);
            headers.set('Vary', 'Accept-Encoding');
            // 关键：CF 边缘按 URL（不含 Accept-Encoding）缓存。只要缓存了带 Content-Encoding
            // 的响应，就会把 br/gzip 正文当作原文发给其他编码客户端，导致 JS 解析失败；
            // no-store 是 Cloudflare 无条件遵守的“不缓存”指令（即使配了 Cache Everything），
            // 可彻底杜绝串味。代价是本类资源每次回源；如需恢复浏览器长缓存，见部署说明。
            headers.set('Cache-Control', 'private, no-store, max-age=0');

            const etag = asset.headers.get('ETag');
            if (etag) headers.set('ETag', etag);

            return new Response(request.method === 'HEAD' ? null : await asset.arrayBuffer(), {
                status: 200,
                headers,
            });
        } catch {
            // 当前候选读取失败，继续尝试下一个
        }
    }
    return null;
}

// 让 Cloudflare 在 103 Early Hints 阶段提前下发主资源，抵消连接排队与 TLS 抖动。
function withEarlyHints(response, request) {
    if (!ENABLE_EARLY_HINTS || !request || request.method !== 'GET') return response;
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
    context.env.SERVER_RUNTIME = ['node', 'worker', 'edgeone'].includes(runtime) ? runtime : 'pages';

    const compressed = await tryCompressed(context);
    if (compressed) return withProjectHeaders(compressed);
    const nextResponse = await context.next();
    const injected = !runtime ? await injectAssetCdnHtml(context, nextResponse) : nextResponse;
    return withProjectHeaders(withEarlyHints(injected, context.request));
}
