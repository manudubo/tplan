// Usage: node scripts/perf/server.mjs [distDir=frontend/dist] [port=4175]
// Static server that mimics the production Caddy headers (gzip, immutable hashed assets). Serves under /tplan/ (default build base).
// Static server that mimics deploy/selfhost/caddy/frontend-selfhost.caddy: gzip, hashed immutable, media 1d, else no-cache+ETag.
import http from 'http'; import fs from 'fs'; import path from 'path'; import zlib from 'zlib'; import crypto from 'crypto';
import { fileURLToPath } from 'url';
const root = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../../frontend/dist', import.meta.url))), port = +process.argv[3] || 4175, base = '/tplan/';
const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.avif':'image/avif','.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
const cache = new Map();
http.createServer((req,res)=>{
  let u = new URL(req.url,'http://x').pathname;
  if(!u.startsWith(base)){res.statusCode=404;return res.end('nf');}
  let rel = u.slice(base.length)||'index.html'; const f = path.join(root, rel);
  if(!f.startsWith(root)||!fs.existsSync(f)||fs.statSync(f).isDirectory()){res.statusCode=404;return res.end('Not found');}
  const ext = path.extname(f); let body = fs.readFileSync(f); const h={'Content-Type':types[ext]||'application/octet-stream'};
  const etag='"'+crypto.createHash('md5').update(body).digest('hex').slice(0,16)+'"'; h.ETag=etag;
  if(rel.startsWith('assets/')) h['Cache-Control']='public, max-age=31536000, immutable';
  else if(/^(icons\/|landing-photo)/.test(rel)) h['Cache-Control']='public, max-age=86400';
  else h['Cache-Control']='no-cache';
  if(req.headers['if-none-match']===etag){res.writeHead(304,h);return res.end();}
  if(/\.(html|js|css|json)$/.test(ext) && /gzip/.test(req.headers['accept-encoding']||'')){ if(!cache.has(f)) cache.set(f, zlib.gzipSync(body,{level:6})); body=cache.get(f); h['Content-Encoding']='gzip'; h['Vary']='Accept-Encoding'; }
  h['Content-Length']=body.length; res.writeHead(200,h); res.end(body);
}).listen(port,()=>console.log('up',port));
