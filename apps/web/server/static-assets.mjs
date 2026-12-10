import { createBrotliCompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { buffer } from 'node:stream/consumers';
import { acceptsBrotli, fastBrotli, minCompressionBytes } from './response-encoding.mjs';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const contentTypes = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.png':'image/png', '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg', '.svg':'image/svg+xml', '.webp':'image/webp',
  '.docx':'application/octet-stream', '.xlsx':'application/octet-stream', '.pptx':'application/octet-stream',
  '.ico':'image/x-icon', '.woff':'font/woff', '.woff2':'font/woff2',
  '.ttf':'font/ttf', '.wasm':'application/wasm',
  '.bcmap':'application/octet-stream', '.pfb':'application/octet-stream',
};

export async function createRefreshableStaticAssets(options) {
  const manifest = join(options.assetDirectory, '.vite/manifest.json');
  const stamp = async () => {
    const info = await stat(manifest, { bigint:true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  };
  let currentStamp = await stamp();
  let assets = await createStaticAssets(options);
  let refreshing;
  return async (request, response, pathname) => {
    if (refreshing) await refreshing;
    if (await stamp() !== currentStamp) {
      if (!refreshing) refreshing = (async () => {
        const nextStamp = await stamp();
        const nextAssets = await createStaticAssets(options);
        assets = nextAssets;
        currentStamp = nextStamp;
      })();
      try { await refreshing; } finally { refreshing = undefined; }
    }
    return assets(request, response, pathname);
  };
}

/** Source is the legacy default. Built mode is a local integration seam, not production auth.
 * @param {{assetMode?: string, assetDirectory?: string, pages?: string[], assetInventory?: string, cacheControl?: string}} options
 */
export async function createStaticAssets({ assetMode = 'source', assetDirectory, pages = ['index.html', 'admin.html'], assetInventory, cacheControl = 'no-cache' } = {}) {
  if (!['source', 'built'].includes(assetMode)) throw new Error('Unknown Web asset mode');
  const directory = await realpath(assetDirectory ?? join(webRoot, assetMode === 'built' ? 'dist' : 'public'));
  const allowed = new Set(pages);
  const resolvedFile = async name => {
    const path = await realpath(join(directory, name));
    const inside = relative(directory, path);
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error('Web asset escaped output directory');
    if (!(await stat(path)).isFile()) throw new Error('Web asset is not a file');
    return path;
  };
  if (assetMode === 'source') {
    allowed.add('app.js'); allowed.add('style.css'); allowed.add('editor-controller.js');
  } else {
    const manifest = JSON.parse(await readFile(await resolvedFile('.vite/manifest.json'), 'utf8'));
    if (!manifest || Array.isArray(manifest) || typeof manifest !== 'object' || !Object.keys(manifest).length) throw new Error('Invalid Web build manifest');
    // Identical MPA inputs share a chunk, so Vite may omit the HTML entry from its manifest.
    // Allow only this explicit built page, still checked for existence and realpath confinement.
    try { await resolvedFile('legacy.html'); allowed.add('legacy.html'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const add = name => {
      if (typeof name !== 'string' || !/^assets\/[A-Za-z0-9_./-]+$/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..') || !contentTypes[extname(name)]) throw new Error('Unsafe Web build asset');
      allowed.add(name);
    };
    if (assetInventory) {
      const inventory = JSON.parse(await readFile(await resolvedFile(assetInventory), 'utf8'));
      if (!Array.isArray(inventory)) throw new Error('Invalid build inventory');
      for (const name of inventory) add(name);
    }
    for (const entry of Object.values(manifest)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid Web build entry');
      add(entry.file);
      for (const field of ['css', 'assets']) {
        if (entry[field] !== undefined && !Array.isArray(entry[field])) throw new Error('Invalid Web build asset list');
        for (const name of entry[field] ?? []) add(name);
      }
    }
  }
  // Fail startup before creating app state when a selected build is missing/incomplete.
  for (const name of allowed) await resolvedFile(name);
  // Only allowlisted build assets are retained, one representation per filename.
  const compressed = new Map();
  return async function serveStatic(request, response, pathname) {
    const name = pathname === '/' ? 'index.html' : pathname === '/admin' ? 'admin.html' : pathname.slice(1);
    if (!allowed.has(name)) return false;
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { Allow:'GET, HEAD' }); response.end(); return true;
    }
    // Recheck realpath on each request: replacing an asset with an escaping symlink is not allowed.
    const path = await resolvedFile(name);
    const file = await open(path, 'r');
    try {
      const info = await file.stat({bigint:true});
      const headers = { 'Content-Type':contentTypes[extname(name)], 'Cache-Control':cacheControl };
      let body;
      if (assetInventory && /\.(?:js|css)$/.test(name) && info.size >= minCompressionBytes) {
        headers.Vary = 'Accept-Encoding';
        if (acceptsBrotli(request.headers)) {
          const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
          let entry = compressed.get(name);
          if (entry?.stamp !== stamp) {
            // Larger input chunks preserve Brotli quality on multi-megabyte editor bundles.
            const highWaterMark = Math.min(Number(info.size), 1024 * 1024);
            const source = file.createReadStream({autoClose:false, highWaterMark});
            entry = {stamp, bytes:pipeline(source, createBrotliCompress(fastBrotli), buffer)};
            compressed.set(name, entry);
          }
          try { body = await entry.bytes; }
          catch (error) { if (compressed.get(name) === entry) compressed.delete(name); throw error; }
          headers['Content-Encoding'] = 'br';
        }
      }
      if (!body && request.method !== 'HEAD') body = await file.readFile();
      headers['Content-Length'] = body?.length ?? Number(info.size);
      response.writeHead(200, headers);
      response.end(request.method === 'HEAD' ? undefined : body);
    } finally { await file.close(); }
    return true;
  };
}
