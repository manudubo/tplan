// Usage: node scripts/perf/sizes.mjs [distDir=frontend/dist]
// Initial-load weight per page: HTML, JS (static import graph + modulepreload) and CSS, raw / gzip / brotli.
import fs from 'fs'; import zlib from 'zlib'; import path from 'path';
import { fileURLToPath } from 'url';
const dist = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../../frontend/dist', import.meta.url)));
const gz=b=>zlib.gzipSync(b,{level:9}).length;
const br=b=>zlib.brotliCompressSync(b,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:11}}).length;
const pages=fs.readdirSync(dist).filter(f=>f.endsWith('.html'));
function deps(file,seen=new Set()){ // static imports
  if(seen.has(file))return seen; seen.add(file);
  const t=fs.readFileSync(path.join(dist,file),'utf8');
  for(const m of t.matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)) deps('assets/'+m[1],seen);
  return seen;}
const rows=[];
for(const p of pages){
  const h=fs.readFileSync(path.join(dist,p),'utf8');
  const js=new Set(), css=new Set(), fonts=[];
  for(const m of h.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)){ const f=m[1].replace(/^\/tplan\//,'').replace(/^\//,''); deps(f).forEach(x=>js.add(x)); }
  for(const m of h.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)){ js.add(m[1].replace(/^\/tplan\//,'')); }
  for(const m of h.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)){ css.add(m[1].replace(/^\/tplan\//,'')); }
  for(const m of h.matchAll(/<link[^>]*rel="preload"[^>]*href="([^"]+)"/g)){ fonts.push(m[1]); }
  const sum=(set)=>{let r=0,g=0,b=0;for(const f of set){const buf=fs.readFileSync(path.join(dist,f));r+=buf.length;g+=gz(buf);b+=br(buf);}return [r,g,b]};
  const hb=Buffer.from(h);
  rows.push({page:p,html:[hb.length,gz(hb),br(hb)],js:sum(js),css:sum(css),nJs:js.size,nCss:css.size,preload:fonts.length});
}
console.log('page | htmlRaw/gz/br | JS raw/gz/br (n) | CSS raw/gz/br | preloads');
for(const r of rows)console.log(r.page,'|',r.html.join('/'),'|',r.js.join('/'),`(${r.nJs})`,'|',r.css.join('/'),`(${r.nCss})`,'|',r.preload);
