/**
 * Serves TibiaWiki (Fandom) creature images behind a URL that ends in .gif,
 * so Discord's embed proxy recognises them as animated GIFs.
 *
 *   GET /Demon.gif           -> File:Demon.gif
 *   GET /Squidgy_Slime.gif   -> File:Squidgy_Slime.gif, a wiki redirect to File:Slime.gif
 *
 * Resolution is two-tier:
 *   1. MediaWiki stores uploads at images/<h[0]>/<h[0..2]>/<name>, where h is the
 *      md5 of the file name. Computed locally, so the common case costs no API call.
 *   2. If that 404s the File: page is usually a redirect to the canonical sprite
 *      (the game reuses sprites heavily). api.php?redirects=1 resolves it. That
 *      endpoint is the one part of tibia.fandom.com Cloudflare does not challenge.
 *
 * format=original is essential: without it Fandom transcodes to animated WebP,
 * which Discord renders as a still frame.
 */

const WIKI = 'tibia';
const PATH_PREFIX = 'en';
const API = 'https://tibia.fandom.com/api.php';
const ALLOWED = /^[A-Za-z0-9 _.,'()\-!]+\.(gif|png|jpe?g)$/;
const MAX_NAME_LENGTH = 128;
const UPSTREAM_TTL = 604800; // 7 days
const ERROR_TTL = 300;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const IMAGE_HEADERS = {
  'user-agent': BROWSER_UA,
  accept: 'image/gif,image/*;q=0.8',
  'accept-language': 'en-GB,en;q=0.9',
  referer: 'https://tibia.fandom.com/',
};

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 });
    }

    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/favicon.ico') {
      return new Response('Usage: /<WikiFileName>.gif\n', {
        status: url.pathname === '/' ? 200 : 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    const name = normalise(url.pathname);
    if (!name) return new Response('Not found\n', { status: 404 });

    // Cache on the full request URL, so a ?v= bump forces a complete refresh.
    // The Cache API only handles GET, so HEAD skips it.
    const cacheable = request.method === 'GET';
    const cache = caches.default;
    if (cacheable) {
      const hit = await cache.match(request);
      if (hit) return hit;
    }

    const resolved = await resolve(name);
    if (!resolved) {
      return new Response(`Could not resolve ${name}\n`, {
        status: 404,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': `public, max-age=${ERROR_TTL}`,
        },
      });
    }

    const { response, upstream, via } = resolved;
    const type = response.headers.get('content-type') || '';
    const body = await response.arrayBuffer();

    const out = new Response(body, {
      status: 200,
      headers: {
        'content-type': type.startsWith('image/') ? type : 'image/gif',
        'cache-control': `public, max-age=86400, s-maxage=${UPSTREAM_TTL}`,
        'access-control-allow-origin': '*',
        'x-wiki-source': upstream,
        'x-wiki-resolved-via': via,
      },
    });

    if (cacheable) {
      ctx.waitUntil(cache.put(request, out.clone()));
      return out;
    }
    return new Response(null, { status: 200, headers: out.headers });
  },
};

/** Validate and apply MediaWiki title normalisation, or return null. */
function normalise(pathname) {
  let name;
  try {
    name = decodeURIComponent(pathname.slice(1));
  } catch {
    return null;
  }
  if (!name || name.includes('/') || name.length > MAX_NAME_LENGTH) return null;
  name = name.replace(/ /g, '_');
  name = name.charAt(0).toUpperCase() + name.slice(1);
  // Keep this a narrow image resolver rather than an open proxy.
  if (!ALLOWED.test(name.replace(/_/g, ' '))) return null;
  return name;
}

async function resolve(name) {
  const direct = md5Url(name);
  let response = await fetchImage(direct);
  if (response.ok) return { response, upstream: direct, via: 'md5' };

  // 404 means no such sprite at that name, which a wiki redirect explains.
  // 403 would be an upstream challenge, where a retry via the API is also worth a shot.
  if (response.status !== 404 && response.status !== 403) return null;

  const viaApi = await apiResolve(name);
  if (!viaApi || viaApi === direct) return null;

  response = await fetchImage(viaApi);
  if (!response.ok) return null;
  return { response, upstream: viaApi, via: 'api-redirect' };
}

function md5Url(name) {
  const h = md5(name);
  return (
    `https://static.wikia.nocookie.net/${WIKI}/images/${h[0]}/${h.slice(0, 2)}/` +
    `${wikiEncode(name)}/revision/latest?path-prefix=${PATH_PREFIX}&format=original`
  );
}

/** Follow File: page redirects to the canonical sprite. */
async function apiResolve(name) {
  const u = new URL(API);
  u.searchParams.set('action', 'query');
  u.searchParams.set('titles', `File:${name}`);
  u.searchParams.set('redirects', '1');
  u.searchParams.set('prop', 'imageinfo');
  u.searchParams.set('iiprop', 'url');
  u.searchParams.set('format', 'json');

  const r = await fetch(u.toString(), {
    headers: { 'user-agent': BROWSER_UA, accept: 'application/json' },
    cf: { cacheEverything: true, cacheTtl: UPSTREAM_TTL },
  });
  if (!r.ok) return null;

  let data;
  try {
    data = await r.json();
  } catch {
    return null;
  }

  const pages = data && data.query && data.query.pages;
  if (!pages) return null;
  const page = Object.values(pages)[0];
  const found = page && page.imageinfo && page.imageinfo[0] && page.imageinfo[0].url;
  if (!found) return null;

  // Drop the API's cb= cache-buster and apply our own params.
  return `${found.split('?')[0]}?path-prefix=${PATH_PREFIX}&format=original`;
}

function fetchImage(url) {
  return fetch(url, {
    headers: IMAGE_HEADERS,
    cf: { cacheEverything: true, cacheTtl: UPSTREAM_TTL },
  });
}

/** Percent-encoding that matches MediaWiki's stored paths (%27, %28, %29). */
function wikiEncode(s) {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

// --- md5 ---------------------------------------------------------------
// Workers' crypto.subtle has no MD5, so this is a self-contained implementation.

const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const K = new Int32Array(64);
for (let i = 0; i < 64; i++) K[i] = (Math.abs(Math.sin(i + 1)) * 4294967296) | 0;

function md5(input) {
  const msg = new TextEncoder().encode(input);
  const len = msg.length;
  const blocks = Math.ceil((len + 1 + 8) / 64);
  const total = blocks * 64;
  const buf = new Uint8Array(total);
  buf.set(msg);
  buf[len] = 0x80;

  const dv = new DataView(buf.buffer);
  const bitLen = len * 8;
  dv.setUint32(total - 8, bitLen >>> 0, true);
  dv.setUint32(total - 4, Math.floor(bitLen / 0x100000000), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Int32Array(16);

  for (let i = 0; i < blocks; i++) {
    for (let j = 0; j < 16; j++) M[j] = dv.getInt32(i * 64 + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let j = 0; j < 64; j++) {
      let F, g;
      if (j < 16) { F = (B & C) | (~B & D); g = j; }
      else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) % 16; }
      else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * j) % 16; }
      F = (F + A + K[j] + M[g]) | 0;
      A = D; D = C; C = B;
      B = (B + ((F << S[j]) | (F >>> (32 - S[j])))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  return hexLE(a0) + hexLE(b0) + hexLE(c0) + hexLE(d0);
}

function hexLE(n) {
  let s = '';
  for (let i = 0; i < 4; i++) s += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
  return s;
}

// Exported for tests only; the Workers runtime uses the default export above.
export { md5Url, apiResolve, normalise, resolve };
