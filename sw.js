const C='bike-'+(new URL(location.href).searchParams.get('v')||'0'),A=['./','index.html','style.css','app.js','manifest.json','icon.svg','favicon.ico','icon-192.png','icon-512.png','https://unpkg.com/leaflet@1.9.4/dist/leaflet.css','https://unpkg.com/leaflet@1.9.4/dist/leaflet.js','https://unpkg.com/leaflet-rotate@0.6.2/dist/leaflet-rotate.js'];
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(A).catch(()=>{}))));
self.addEventListener('activate',e=>e.waitUntil((async()=>{ // drop older copies once this one is complete
  if(!await(await caches.open(C)).match('app.js'))return;
  for(const k of await caches.keys())if(k.startsWith('bike-')&&k!==C)await caches.delete(k);
})()));
self.addEventListener('fetch',e=>{
  if(/arcgisonline/.test(e.request.url)){ // cache visited tiles for offline
    e.respondWith(caches.open('tiles').then(c=>c.match(e.request).then(r=>r||fetch(e.request).then(n=>{c.put(e.request,n.clone());return n}))));return;}
  e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)));
});
