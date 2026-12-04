// Rotterdam VII als app: eerst internet (nieuwste versie), zonder internet uit de opslag.
const C='r7-web-1';
const PRE=['speel.html','manifest.webmanifest','lib/three.min.js','lib/i18n.js','icons/app-180.png','icons/app-192.png','icons/app-512.png','favicon.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(PRE)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.origin!==location.origin)return;
  if(!/(speel\.html|game\.html|dict\.json|update\.json|manifest\.webmanifest|favicon\.png|\/lib\/|\/icons\/|\/fonts\/)/.test(u.pathname))return;
  const key=u.pathname.endsWith('game.html')||u.pathname.endsWith('dict.json')?new Request(u.origin+u.pathname):e.request;   // één kopie van het spel bewaren, ook met ?v=
  e.respondWith(fetch(e.request).then(r=>{if(r.ok&&!u.pathname.endsWith('update.json')){const c=r.clone();caches.open(C).then(x=>x.put(key,c));}return r;})
    .catch(()=>caches.match(key,{ignoreSearch:true}).then(r=>r||caches.match(e.request,{ignoreSearch:true}))));});
