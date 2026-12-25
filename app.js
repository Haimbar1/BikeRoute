const VER='v20'; // raise with every change: open apps compare it and offer to refresh
const $=id=>document.getElementById(id);
const map=L.map('map',{zoomControl:false,zoomSnap:.25,rotate:true,rotateControl:false,touchRotate:false,shiftKeyRotate:false}).setView([32.08,34.78],13);
const layers={
  'רחובות':L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',{maxZoom:19,attribution:'Tiles © Esri'}),
  'לוויין':L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{maxZoom:19,attribution:'Tiles © Esri'})
};
let baseName='רחובות';try{baseName=localStorage.getItem('base')||baseName}catch{}
(layers[baseName]||layers['רחובות']).addTo(map);
L.control.layers(layers,null,{position:'topleft'}).addTo(map);
map.on('baselayerchange',e=>{try{localStorage.setItem('base',e.name)}catch{}});

let route=null,routeLayer=null,meMarker=null,trail=L.polyline([],{color:'#f59e0b',weight:5}).addTo(map);
let watchId=null,following=true,wakeLock=null,timer=null,S=null;
let turns=[],climbs=[],turnMarker=null;
const msg=t=>$('msg').textContent=t||'';

/* ---------- geo helpers ---------- */
const R=6371000,rad=d=>d*Math.PI/180;
function hav(a,b){
  const dLa=rad(b[0]-a[0]),dLo=rad(b[1]-a[1]);
  const x=Math.sin(dLa/2)**2+Math.cos(rad(a[0]))*Math.cos(rad(b[0]))*Math.sin(dLo/2)**2;
  return 2*R*Math.asin(Math.sqrt(x));
}

/* ---------- GPX ---------- */
function parseGPX(text){
  const xml=new DOMParser().parseFromString(text,'application/xml');
  let pts=[...xml.getElementsByTagName('trkpt')];
  if(!pts.length)pts=[...xml.getElementsByTagName('rtept')];
  if(!pts.length)throw new Error('לא נמצאו נקודות ב-GPX');
  const ll=[],ele=[];
  pts.forEach(p=>{
    ll.push([+p.getAttribute('lat'),+p.getAttribute('lon')]);
    const e=p.getElementsByTagName('ele')[0];
    ele.push(e?+e.textContent:NaN);
  });
  return buildRoute(ll,ele);
}
function buildRoute(ll,ele){
  let last=ele.find(v=>!isNaN(v))||0;
  for(let i=0;i<ele.length;i++){if(isNaN(ele[i]))ele[i]=last;else last=ele[i];}
  const sm=ele.map((_,i)=>{let s=0,n=0;for(let k=-2;k<=2;k++){const v=ele[i+k];if(v!==undefined){s+=v;n++}}return s/n;});
  const cum=[0],gain=[0];
  for(let i=1;i<ll.length;i++){
    cum.push(cum[i-1]+hav(ll[i-1],ll[i]));
    gain.push(gain[i-1]+Math.max(0,sm[i]-sm[i-1]));
  }
  return{ll,ele:sm,cum,gain,total:cum[cum.length-1],totalGain:gain[gain.length-1]};
}
function showRoute(r){
  route=r;if(S){S.idx=null;S.pos=null;S.est=null;S.tp=null}
  if(routeLayer)routeLayer.remove();
  routeLayer=L.layerGroup([
    L.polyline(r.ll,{color:'#ef4444',weight:6,opacity:.85}),
    L.circleMarker(r.ll[0],{radius:8,color:'#fff',fillColor:'#16a34a',fillOpacity:1}),
    L.circleMarker(r.ll[r.ll.length-1],{radius:8,color:'#fff',fillColor:'#111',fillOpacity:1})
  ]).addTo(map);
  map.fitBounds(L.latLngBounds(r.ll),{padding:[60,20]});
  $('left').textContent=(r.total/1000).toFixed(1);
  $('climbleft').textContent=Math.round(r.totalGain);
  turns=routeTurns(r);climbs=findClimbs(r);hideGuidance();
  if(watchId!=null)updateGuidance(0);
  msg(`מסלול: ${(r.total/1000).toFixed(1)} ק"מ, טיפוס ${Math.round(r.totalGain)} מ' · ${turns.length} פניות, ${climbs.length} עליות`);
}
/* ---------- route library (IndexedDB) ---------- */
const db=new Promise((res,rej)=>{
  const q=indexedDB.open('bike',1);
  q.onupgradeneeded=()=>q.result.createObjectStore('routes',{keyPath:'id',autoIncrement:true});
  q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error);
});
const tx=async(mode,fn)=>{
  const s=(await db).transaction('routes',mode).objectStore('routes');
  return new Promise((res,rej)=>{const q=fn(s);q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error)});
};
const saveRoute=(name,route)=>tx('readwrite',s=>s.add({name,added:Date.now(),route}));
const listRoutes=()=>tx('readonly',s=>s.getAll());
const getRoute=id=>tx('readonly',s=>s.get(id));
const delRoute=id=>tx('readwrite',s=>s.delete(id));
const lastId=()=>{try{return +localStorage.getItem('lastRoute')||0}catch{return 0}};
const setLast=id=>{try{localStorage.setItem('lastRoute',id)}catch{}};

/* ---------- shared routes: saved for everyone who uses the app (api/routes.js) ---------- */
const hex=n=>[...crypto.getRandomValues(new Uint8Array(n))].map(b=>b.toString(16).padStart(2,'0')).join('');
const store=(k,v)=>{try{if(v===undefined)return JSON.parse(localStorage.getItem(k));localStorage.setItem(k,JSON.stringify(v))}catch{return null}};
function myKey(){let k=store('routeKey');if(!k){k=hex(16);store('routeKey',k)}return k}
async function api(q,opt){
  const x=await fetch('api/routes'+q,opt);
  if(!x.ok)throw Object.assign(new Error('שגיאה במאגר'),{status:x.status});
  return x.json();
}
const round=(v,n)=>Math.round(v*10**n)/10**n;
const packRoute=r=>({ll:r.ll.map(p=>[round(p[0],6),round(p[1],6)]),ele:r.ele.map(v=>round(v,1)),
  ...(r.hints?{hints:r.hints.map(h=>({cum:round(h.cum,1),k:h.k,exit:h.exit||0,a:round(h.a||0,1)})),gaps:r.gaps.map(g=>g.map(v=>round(v,1)))}:{})});
// the elevation was already smoothed when the route was first made
function unpackRoute(o){
  const cum=[0],gain=[0];
  for(let i=1;i<o.ll.length;i++){cum.push(cum[i-1]+hav(o.ll[i-1],o.ll[i]));gain.push(gain[i-1]+Math.max(0,o.ele[i]-o.ele[i-1]))}
  return{...o,cum,gain,total:cum[cum.length-1],totalGain:gain[gain.length-1]};
}
const version=r=>`${r.ll.length}/${Math.round(r.total)}/${r.hints?1:0}`;
let syncing=false,again=false;
// Uploads this phone's own routes (new and changed) and removes deleted ones; whatever fails, e.g.
// with no reception, is tried again at the next opening or when the phone is back online.
async function syncShared(){
  if(syncing){again=true;return}
  syncing=true;
  try{do{
    again=false;
    for(const id of store('delShared')||[]){
      try{await api('?id='+id,{method:'DELETE',headers:{'x-route-key':myKey()}})}catch(e){if(e.status!==403)throw e}
      store('delShared',(store('delShared')||[]).filter(x=>x!==id));
    }
    for(const it of await listRoutes()){
      if(it.from||it.synced===version(it.route))continue;
      let sid=it.sid;
      if(!sid){                                          // keep the id first: a retry must not make a copy
        sid=hex(12);const now=await getRoute(it.id);if(!now)continue;
        await tx('readwrite',s=>s.put({...now,sid}));
      }
      const v=version(it.route);
      try{
        await api('',{method:'POST',headers:{'content-type':'application/json','x-route-key':myKey()},
          body:JSON.stringify({id:sid,name:it.name,added:it.added,total:it.route.total,gain:it.route.totalGain,route:packRoute(it.route)})});
      }catch(e){if(e.status===400||e.status===413)console.warn('route not accepted',it.name);else throw e;continue}
      const now=await getRoute(it.id);
      if(now)await tx('readwrite',s=>s.put({...now,synced:v}));
      else store('delShared',[...(store('delShared')||[]),sid]);   // deleted while it was uploading
    }
  }while(again)}catch{}
  finally{syncing=false}
}
async function renderShared(){
  const box=$('shared');box.innerHTML='<div class="empty">טוען...</div>';
  let rows;
  try{rows=(await api('')).routes}catch{box.innerHTML='<div class="empty">המאגר המשותף לא זמין כרגע (אין קליטה?)</div>';return}
  const mine=await listRoutes(),gone=store('delShared')||[];
  rows=rows.filter(x=>!gone.includes(x.id)&&!mine.some(m=>m.sid===x.id||m.from===x.id));
  box.innerHTML=rows.length?'':'<div class="empty">אין כרגע מסלולים של אחרים.</div>';
  rows.forEach(x=>{
    const d=document.createElement('div');d.className='item';
    const n=document.createElement('div');n.className='name';n.textContent=x.name;
    const sm=document.createElement('small');sm.textContent=`${(x.total/1000).toFixed(1)} ק"מ · ${x.gain} מ' טיפוס`;n.appendChild(sm);
    const open=document.createElement('button');open.className='btn primary';open.textContent='פתח';
    open.onclick=async()=>{
      open.disabled=true;open.textContent='טוען...';
      try{
        const g=await api('?id='+x.id),route=unpackRoute(g.route);
        const id=await tx('readwrite',s=>s.add({name:g.name,added:Date.now(),route,from:x.id,up:1})); // kept on the phone, works with no reception
        setLast(id);showRoute(route);$('sheet').hidden=true;
      }catch{open.disabled=false;open.textContent='פתח';sm.textContent='הטעינה נכשלה, נסה שוב'}
    };
    d.append(n,open);box.appendChild(d);
  });
}

$('file').onchange=async e=>{
  const f=e.target.files[0];if(!f)return;
  try{
    const r=parseGPX(await f.text());showRoute(r);$('sheet').hidden=true;
    setLast(await saveRoute(f.name.replace(/\.(gpx|xml)$/i,''),r));syncShared();
  }catch(err){msg(err.message);if(!$('sheet').hidden)alert('הקובץ לא נטען: '+err.message)}
  e.target.value='';
};
async function renderLib(){
  const items=(await listRoutes()).sort((a,b)=>b.added-a.added),box=$('list');
  box.innerHTML=items.length?'':'<div class="empty">אין מסלולים שמורים במכשיר הזה.</div>';
  items.forEach(it=>{
    const d=document.createElement('div');d.className='item';
    const n=document.createElement('div');n.className='name';
    n.textContent=it.name;
    const sm=document.createElement('small');
    sm.textContent=`${(it.route.total/1000).toFixed(1)} ק"מ · ${Math.round(it.route.totalGain)} מ' טיפוס${needsUpdate(it)?' · ממתין לעדכון':''}${it.from?' · מהמאגר המשותף':''}`;
    n.appendChild(sm);
    const open=document.createElement('button');open.className='btn primary';open.textContent='פתח';
    open.onclick=()=>{showRoute(it.route);setLast(it.id);$('sheet').hidden=true};
    const gpx=document.createElement('button');gpx.className='btn';gpx.textContent='GPX';
    gpx.onclick=()=>downloadGPX(it.name,it.route);
    const del=document.createElement('button');del.className='btn del';del.textContent='מחק';
    del.onclick=async()=>{if(!confirm(it.from?`להסיר את "${it.name}" מהטלפון? הוא יישאר במאגר המשותף.`:`למחוק את "${it.name}"? הוא יימחק גם מהמאגר המשותף.`))return;
      const now=await getRoute(it.id);await delRoute(it.id);
      if(!it.from&&now&&now.sid){store('delShared',[...(store('delShared')||[]),now.sid]);await syncShared()}
      renderLib();if(it.from)renderShared();};
    d.append(n,open,gpx,del);box.appendChild(d);
  });
}
function downloadGPX(name,r){
  const esc=s=>s.replace(/[<&>]/g,'');
  const pts=r.ll.map((p,i)=>`<trkpt lat="${p[0]}" lon="${p[1]}"><ele>${r.ele[i].toFixed(1)}</ele></trkpt>`).join('\n');
  const x=`<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="BikeRoute" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${esc(name)}</name><trkseg>\n${pts}\n</trkseg></trk></gpx>`;
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([x],{type:'application/gpx+xml'}));
  a.download=name+'.gpx';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}

/* ---------- route creator ---------- */
let cr=null;
// BRouter profiles: "moped" takes main roads (trunk/primary) the direct way but never motorways or
// dirt tracks; "fastbike" (road bike) avoids trunk roads, so it detours on quieter streets.
const PROFILES={main:'moped',quiet:'fastbike'};
// The free router refuses requests that come too close together: one at a time, with retries.
let brQueue=Promise.resolve();
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const osrm=async(a,b)=>(await(await fetch(`https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`)).json()).routes[0].geometry.coordinates;
const brouterOnce=async(a,b,p)=>{
  const q=await fetch(`https://brouter.de/brouter?lonlats=${a[1]},${a[0]}|${b[1]},${b[0]}&profile=${p}&alternativeidx=0&format=geojson&timode=2`);
  if(q.status===400&&!/watchdog|killed|timeout/i.test(await q.text()))throw Object.assign(new Error('no route'),{noRoute:true});
  if(!q.ok)throw new Error('router busy');
  return(await q.json()).features[0];
};
const brouter=(a,b,p,tries=3)=>{
  const q=brQueue.then(async()=>{for(let i=1;;i++){try{return await brouterOnce(a,b,p)}catch(e){if(e.noRoute||i>=tries)throw e;await pause(1500*i)}}});
  brQueue=q.catch(()=>{}).then(()=>pause(300));
  return q;
};
// BRouter's answer as [lat,lon,elevation] points, with its list of junctions (.hints: point index,
// command, roundabout exit, angle)
const fromBrouter=f=>{
  const c=f.geometry.coordinates.map(p=>typeof p[2]==='number'?[p[1],p[0],p[2]]:[p[1],p[0]]);
  if(Array.isArray(f.properties&&f.properties.voicehints))c.hints=f.properties.voicehints.map(h=>({i:h[0],k:h[1],exit:h[2],a:h[4]||0}));
  return c;
};
async function snap(a,b,mode){
  if(mode==='line')return[a,b];
  try{
    try{return fromBrouter(await brouter(a,b,PROFILES[mode]||PROFILES.main))}
    catch{msg('הניתוב נכשל, מנתב לפי כבישי רכב');return(await osrm(a,b)).map(p=>[p[1],p[0]])}
  }catch{msg('הניתוב נכשל, משתמש בקו ישר');return[a,b]}
}
try{const m=localStorage.getItem('crMode');if(m&&[...$('crMode').options].some(o=>o.value===m))$('crMode').value=m}catch{}
$('crMode').onchange=()=>{try{localStorage.setItem('crMode',$('crMode').value)}catch{}};
// A point tapped a little off the road (a parking lot, a side street) sends the route on a small
// detour through it. If the direct way between its neighbours passes right by it, use that instead.
const JOIN_NEAR=80;
async function joinAround(leg,a,mid,b,mode){
  let c;try{c=fromBrouter(await brouter(a,b,PROFILES[mode]))}catch{return}   // no answer = keep the route as it is
  if(!cr||!leg.prev||!leg.prev.coords||!leg.coords||c.length<3)return;
  const kx=111320*Math.cos(rad(mid[0])),ky=110540;let d=1e9;
  for(let i=1;i<c.length;i++){
    const ax=(c[i-1][1]-mid[1])*kx,ay=(c[i-1][0]-mid[0])*ky,dx=(c[i][1]-c[i-1][1])*kx,dy=(c[i][0]-c[i-1][0])*ky;
    const l=dx*dx+dy*dy,t=l?Math.min(1,Math.max(0,-(ax*dx+ay*dy)/l)):0;
    d=Math.min(d,Math.hypot(ax+dx*t,ay+dy*t));
  }
  if(d<=JOIN_NEAR&&lineLen(c)<lineLen(leg.prev.coords)+lineLen(leg.coords)-20)leg.join=c;
}
const lineLen=l=>{let s=0;for(let i=1;i<l.length;i++)s+=hav(l[i-1],l[i]);return s};
function crCoords(){
  const parts=[];
  for(let i=0;i<cr.legs.length;i++){
    const nx=cr.legs[i+1];
    if(nx&&nx.join){parts.push(nx.join);i++}
    else if(cr.legs[i].coords)parts.push(cr.legs[i].coords);
  }
  return joinParts(parts);
}
function joinParts(parts){
  // junctions the router named; "gaps" are stretches it said nothing about (a straight line, the
  // other router, and around each tapped point), where turns are worked out from the line's shape
  const out=[],hints=[],gaps=[];
  parts.forEach((p,n)=>{
    const idx=p.map(q=>{const l=out[out.length-1];if(!l||l[0]!==q[0]||l[1]!==q[1])out.push(q);return out.length-1});
    if(n)gaps.push([idx[0],idx[0]]);
    if(p.hints)p.hints.forEach(h=>{if(idx[h.i]!=null)hints.push({...h,i:idx[h.i]})});
    else gaps.push([idx[0],idx[idx.length-1]]);
  });
  out.hints=hints;out.gaps=gaps;
  return out;
}
// Drop points that are within tol meters of the line, so corners stay exactly on the road.
function simplify(ll,tol){
  const keep=new Uint8Array(ll.length);keep[0]=keep[ll.length-1]=1;
  const st=[[0,ll.length-1]];
  while(st.length){
    const [a,b]=st.pop(),kx=111320*Math.cos(rad(ll[a][0])),ky=110540;
    const dx=(ll[b][1]-ll[a][1])*kx,dy=(ll[b][0]-ll[a][0])*ky,l=dx*dx+dy*dy;
    let m=0,mi=-1;
    for(let i=a+1;i<b;i++){
      const x=(ll[i][1]-ll[a][1])*kx,y=(ll[i][0]-ll[a][0])*ky,t=l?Math.min(1,Math.max(0,(x*dx+y*dy)/l)):0;
      const d=Math.hypot(x-dx*t,y-dy*t);if(d>m){m=d;mi=i}
    }
    if(m>tol){keep[mi]=1;st.push([a,mi],[mi,b])}
  }
  return ll.filter((_,i)=>keep[i]);
}
// Elevation is taken at even spacing along the route and those points are added to the line itself.
// It comes from the router when it gave it for every point (raw = the line before simplify), else
// from the elevation service, which has a daily limit.
async function withElevation(ll,raw){
  const total=lineLen(ll),step=Math.max(100,total/800),out=[ll[0]],at=[0];
  let pos=0,next=step;
  for(let i=1;i<ll.length;i++){
    const a=ll[i-1],b=ll[i],d=hav(a,b);
    while(d>0&&next<pos+d){
      const t=(next-pos)/d;at.push(out.length);
      out.push([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]);next+=step;
    }
    pos+=d;out.push(b);
  }
  if(at[at.length-1]!==out.length-1)at.push(out.length-1);
  let e;
  if(raw.every(p=>p.length>2)){
    const c=[0];for(let i=1;i<raw.length;i++)c.push(c[i-1]+hav(raw[i-1],raw[i]));
    const k=c[c.length-1]/total;let j=0;
    e=at.map((_,q)=>{
      const d=(q===at.length-1?total:q*step)*k;
      while(j<raw.length-2&&c[j+1]<d)j++;
      const t=c[j+1]>c[j]?Math.min(1,(d-c[j])/(c[j+1]-c[j])):0;
      return raw[j][2]+(raw[j+1][2]-raw[j][2])*t;
    });
  }else e=await elevations(at.map(i=>out[i]));
  if(e.length!==at.length||e.some(v=>typeof v!=='number'))throw new Error('elevation');
  const sm=e.map((_,i)=>{const w=e.slice(Math.max(0,i-1),i+2);return w.reduce((x,y)=>x+y,0)/w.length});
  const cum=[0];for(let i=1;i<out.length;i++)cum.push(cum[i-1]+hav(out[i-1],out[i]));
  const ele=[];
  for(let k=0;k<at.length-1;k++)for(let i=at[k];i<=at[k+1];i++){
    const l=cum[at[k+1]]-cum[at[k]];ele[i]=sm[k]+(sm[k+1]-sm[k])*(l?(cum[i]-cum[at[k]])/l:0);
  }
  return{ll:out,ele};
}
function crRedraw(){
  const all=crCoords();
  cr.line.setLatLngs(all);
  const ready=cr.legs.every(l=>l.ready);
  let len=0;for(let i=1;i<all.length;i++)len+=hav(all[i-1],all[i]);
  $('crUndo').disabled=!cr.pts.length;
  $('crInfo').textContent=cr.pts.length?`${cr.pts.length} נקודות · ${(len/1000).toFixed(1)} ק"מ${ready?'':' (מחשב...)'}`:'הקש על המפה כדי להוסיף נקודות';
}
function crAdd(e){
  const p=[e.latlng.lat,e.latlng.lng];
  const m=L.marker(p,{icon:L.divIcon({className:'',html:`<div class="pt">${cr.pts.length+1}</div>`,iconSize:[22,22]})}).addTo(cr.layer);
  if(cr.pts.length){
    const mode=$('crMode').value,mid=cr.pts[cr.pts.length-1],before=cr.pts[cr.pts.length-2];
    const leg={coords:null,ready:false,prev:cr.legs[cr.legs.length-1]};cr.legs.push(leg);
    leg.done=(async()=>{
      leg.coords=await snap(mid,p,mode);if(cr)crRedraw();
      if(before&&mode==='main'){await leg.prev.done;if(!leg.prev.join)await joinAround(leg,before,mid,p,mode)}
      leg.ready=true;if(cr)crRedraw();
    })();
  }
  cr.pts.push(p);cr.markers.push(m);crRedraw();
}
function crReset(){
  cr.layer.clearLayers();cr.line=L.polyline([],{color:'#2563eb',weight:6}).addTo(cr.layer);
  cr.pts=[];cr.legs=[];cr.markers=[];crRedraw();
}
function startCreate(){
  $('sheet').hidden=true;$('creator').hidden=false;$('bar').hidden=true;
  document.body.classList.add('creating');
  cr={layer:L.layerGroup().addTo(map)};crReset();
  setFollow(false);turnMap(0);
  map.on('click',crAdd);
  // start building where the rider is
  const here=p=>{if(cr&&!cr.pts.length)map.setView(p,Math.max(map.getZoom(),15))};
  if(meMarker){const l=meMarker.getLatLng();here([l.lat,l.lng])}
  else if(navigator.geolocation)navigator.geolocation.getCurrentPosition(pos=>{
    const p=[pos.coords.latitude,pos.coords.longitude];
    if(watchId==null)showMe(p);
    here(p);
  },()=>msg('לא ניתן לאתר את המיקום שלך'),{enableHighAccuracy:true,timeout:10000,maximumAge:60000});
}
function exitCreate(){
  map.off('click',crAdd);cr.layer.remove();cr=null;
  $('creator').hidden=true;$('bar').hidden=false;document.body.classList.remove('creating');
}
$('newRoute').onclick=startCreate;
$('crExit').onclick=exitCreate;
$('crClear').onclick=crReset;
$('crUndo').onclick=()=>{
  if(!cr.pts.length)return;
  cr.pts.pop();cr.layer.removeLayer(cr.markers.pop());
  if(cr.legs.length)cr.legs.pop();
  crRedraw();
};
async function elevations(pts){
  const out=[];
  for(let i=0;i<pts.length;i+=100){
    const s=pts.slice(i,i+100);
    const u=`https://api.open-meteo.com/v1/elevation?latitude=${s.map(p=>p[0].toFixed(5)).join(',')}&longitude=${s.map(p=>p[1].toFixed(5)).join(',')}`;
    out.push(...(await(await fetch(u)).json()).elevation);
  }
  return out;
}
async function finishRoute(raw){
  let ll=simplify(raw,3),ele,flat=false;
  try{({ll,ele}=await withElevation(ll,raw))}catch{ele=ll.map(()=>0);flat=true}
  ll=ll.map(p=>[p[0],p[1]]);
  const r=buildRoute(ll,ele),rc=[0];
  for(let i=1;i<raw.length;i++)rc.push(rc[i-1]+hav(raw[i-1],raw[i]));
  const k=rc[rc.length-1]?r.total/rc[rc.length-1]:1;
  r.hints=raw.hints.map(h=>({cum:rc[h.i]*k,k:h.k,exit:h.exit,a:h.a}));
  r.gaps=raw.gaps.map(([a,b])=>[rc[a]*k-30,rc[b]*k+30]);
  return{r,flat};
}
$('crSave').onclick=async()=>{
  if(cr.pts.length<2)return msg('צריך לפחות 2 נקודות');
  if(!cr.legs.every(l=>l.ready))return msg('המתן, המסלול עדיין מחושב');
  const name=(prompt('שם למסלול:')||'').trim();
  if(!name)return;
  msg('שומר...');
  const {r,flat}=await finishRoute(crCoords());
  const id=await saveRoute(name,r);setLast(id);
  exitCreate();showRoute(r);syncShared();
  if(flat)msg('נתוני הגובה לא זמינים כרגע, המסלול נשמר בלי גובה ובלי עליות');
};

/* ---------- bringing older saved routes up to date ---------- */
// Routes saved before the router's junction list was used have few points and no junctions. When the
// app opens they're routed again in short sections; a section is replaced only when the answer
// follows the same road, otherwise it stays as it was. The original is kept in the record (prev).
const offLine=(p,l)=>{       // distance in meters from a point to a line
  const kx=111320*Math.cos(rad(p[0])),ky=110540;let m=1e9;
  for(let i=1;i<l.length;i++){
    const ax=(l[i-1][1]-p[1])*kx,ay=(l[i-1][0]-p[0])*ky,dx=(l[i][1]-l[i-1][1])*kx,dy=(l[i][0]-l[i-1][0])*ky;
    const q=dx*dx+dy*dy,t=q?Math.min(1,Math.max(0,-(ax*dx+ay*dy)/q)):0;
    m=Math.min(m,Math.hypot(ax+dx*t,ay+dy*t));
  }
  return m;
};
const uTurnish=(L,i)=>i>0&&i<L.length-1&&Math.abs(((bearing(L[i],L[i+1])-bearing(L[i-1],L[i])+540)%360)-180)>110;
function sameRoad(old,now,near){
  const a=lineLen(old),b=lineLen(now),off=old.map(p=>offLine(p,now));
  if(Math.max(...off)<=40)return b<=a*1.2+60&&now.every(p=>offLine(p,old)<=near);
  // a small detour that turns back on itself = a point that was tapped just off the road
  const bad=off.map((d,i)=>d>40?i:-1).filter(i=>i>=0),lo=bad[0],hi=bad[bad.length-1];
  if(Math.max(...off)>250||a-b<20||a-b>800||cumLen(old,lo,hi)>800)return false;
  let back=false;for(let i=Math.max(1,lo-2);i<=Math.min(old.length-2,hi+2);i++)back=back||uTurnish(old,i);
  const rest=old.filter((_,i)=>i<lo||i>hi);
  return back&&now.every(p=>offLine(p,rest)<=near);
}
const cumLen=(l,a,b)=>lineLen(l.slice(a,b+1));
async function rebuildRoute(r,stop){
  const hasEle=r.totalGain>0,L=r.ll.map((p,i)=>hasEle?[p[0],p[1],r.ele[i]]:[p[0],p[1]]);
  const n=L.length,near=Math.min(150,40+r.total/n/2),parts=[];let fresh=0,missed=0;
  const section=async(a,b)=>{
    const old=L.slice(a,b+1),len=r.cum[b]-r.cum[a];
    if(stop())throw new Error('stopped');
    if(len>30&&(fresh||missed<8))for(const p of ['moped','fastbike']){
      try{const c=fromBrouter(await brouter(L[a],L[b],p,6));if(c.length>1&&sameRoad(old,c,near)){parts.push(c);fresh+=len;return}}
      catch(e){if(!e.noRoute)throw e}
    }
    missed++;
    if(b-a>=2&&len>1200&&(fresh||missed<8)){
      let m=a+1;while(m<b-1&&r.cum[m]-r.cum[a]<len/2)m++;
      await section(a,m);await section(m,b);
    }else parts.push(old);
  };
  let a=0;
  while(a<n-1){
    let b=a+1;while(b<n-1&&r.cum[b]-r.cum[a]<4000)b++;
    // don't cut in the middle of a detour
    const messy=k=>{for(let i=k;i>0&&r.cum[k]-r.cum[i]<500;i--)if(uTurnish(L,i))return true;for(let i=k;i<n-1&&r.cum[i]-r.cum[k]<500;i++)if(uTurnish(L,i))return true;return false};
    while(b<n-1&&r.cum[b]-r.cum[a]<7000&&messy(b))b++;
    if(r.total-r.cum[b]<500)b=n-1;
    await section(a,b);a=b;
  }
  return fresh?(await finishRoute(joinParts(parts))).r:null;
}
const needsUpdate=it=>!it.up&&!it.route.hints;
let updating=false;
async function updateOldRoutes(){
  if(updating||watchId!=null||cr)return;
  updating=true;let done=0;
  try{
    const list=(await listRoutes()).filter(needsUpdate);
    const cur=lastId();list.sort((a,b)=>(b.id===cur)-(a.id===cur)||b.added-a.added);
    const busy=()=>watchId!=null||!!cr;                // never touch a route during a ride
    for(const it of list){
      msg(`מעדכן מסלולים שמורים (${done+1}/${list.length}): ${it.name}...`);
      const r=await rebuildRoute(it.route,busy);
      if(busy())return;
      const now=await getRoute(it.id);
      if(now){                                          // still there (not deleted meanwhile)
        await tx('readwrite',s=>s.put(r?{...now,route:r,prev:now.route,up:1}:{...now,up:1}));
        if(r&&lastId()===it.id&&!busy())showRoute(r);
      }
      done++;
      if(!$('sheet').hidden)renderLib();
    }
    if(done)msg(`${done===1?'המסלול השמור עודכן':done+' מסלולים שמורים עודכנו'} ✓`);
  }catch(e){if(watchId==null&&!cr)msg('עדכון המסלולים השמורים ימשיך בפתיחה הבאה של האפליקציה')}
  finally{updating=false}
}
window.addEventListener('online',()=>syncShared().then(updateOldRoutes).then(syncShared));
$('lib').onclick=async()=>{await renderLib();$('sheet').hidden=false;renderShared()};
$('sheetClose').onclick=()=>$('sheet').hidden=true;
(async()=>{
  await 0;   // let the rest of this file load first: with no saved route nothing else here waits for it
  try{
    // migrate the old single saved route
    const old=localStorage.getItem('route');
    if(old){setLast(await saveRoute('מסלול שמור',JSON.parse(old)));localStorage.removeItem('route')}
    const id=lastId();if(id){const it=await getRoute(id);if(it)showRoute(it.route)}
  }catch{}
  resumeRide();syncShared().then(updateOldRoutes).then(syncShared);
})();

/* ---------- ride ---------- */
const fmtT=s=>{
  s=Math.floor(s);const h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;
  return h?`${h}:${String(m).padStart(2,'0')}:${String(x).padStart(2,'0')}`:`${m}:${String(x).padStart(2,'0')}`;
};
const bearing=(a,b)=>Math.atan2(Math.sin(rad(b[1]-a[1]))*Math.cos(rad(b[0])),
  Math.cos(rad(a[0]))*Math.sin(rad(b[0]))-Math.sin(rad(a[0]))*Math.cos(rad(b[0]))*Math.cos(rad(b[1]-a[1])))*180/Math.PI;
// Match the rider to a spot on the route line (projected onto segments, since GPX points can be
// hundreds of meters apart). Out-and-back routes pass the same road twice, so follow progress
// (search only near the last match) and, when re-acquiring, prefer the direction of travel.
function nearest(p,heading){
  const L=route.ll,cum=route.cum,n=L.length,kx=111320*Math.cos(rad(p[0])),ky=110540;
  const seg=i=>{               // distance from p to segment i..i+1, and position along it
    if(i>=n-1)return{i:n-1,t:0,d:Math.hypot((L[i][1]-p[1])*kx,(L[i][0]-p[0])*ky)};
    const ax=(L[i][1]-p[1])*kx,ay=(L[i][0]-p[0])*ky,bx=(L[i+1][1]-p[1])*kx,by=(L[i+1][0]-p[0])*ky;
    const dx=bx-ax,dy=by-ay,ll=dx*dx+dy*dy,t=ll?Math.min(1,Math.max(0,-(ax*dx+ay*dy)/ll)):0;
    return{i,t,d:Math.hypot(ax+dx*t,ay+dy*t)};
  };
  const done=r=>{S.idx=r.i;const i=Math.min(r.i,n-2);r.pos=cum[r.i]+(r.i<n-1?(cum[i+1]-cum[i])*r.t:0);return r};
  const scan=(a,b)=>{let best=null;for(let i=a;i<=b;i++){const r=seg(i);if(!best||r.d<best.d)best=r}return best};
  if(S.idx!=null){
    let lo=S.idx,hi=S.idx;
    while(lo>0&&cum[S.idx]-cum[lo]<300)lo--;
    while(hi<n-1&&cum[hi]-cum[S.idx]<800)hi++;
    const w=scan(lo,Math.min(hi,n-2));
    if(w.d<80)return done(w);
  }
  const g=scan(0,Math.max(0,n-2)),lim=g.d+30;
  let pick=null,first=null;
  for(let i=0;i<n-1;i++){
    const r=seg(i);if(r.d>lim)continue;
    if(first==null)first=r;
    if(heading!=null&&!isNaN(heading)){
      const diff=Math.abs(((bearing(L[i],L[i+1])-heading+540)%360)-180);
      if(diff<90){pick=r;break}
    }
  }
  return done(pick||first||g);
}
// route elevation / cumulative gain at a distance along the route (linear between points)
function along(arr,d){
  const c=route.cum,n=c.length;
  if(d<=0)return arr[0];if(d>=c[n-1])return arr[n-1];
  let lo=0,hi=n-1;while(hi-lo>1){const m=(lo+hi)>>1;if(c[m]<=d)lo=m;else hi=m}
  const t=c[hi]>c[lo]?(d-c[lo])/(c[hi]-c[lo]):0;
  return arr[lo]+(arr[hi]-arr[lo])*t;
}
// keep the rider in the middle of the visible map, at whatever zoom the rider chose
function centerOn(p,z=map.getZoom()){
  map.setView(centreFor(p,z),z,{animate:true});
}
function centreFor(p,z){
  const b=rad(map.getBearing?map.getBearing():0);
  const top=$('stats').offsetHeight+($('turn').hidden?0:$('turn').offsetHeight+8);
  const bot=$('bar').offsetHeight+($('climbCard').hidden?0:$('climbCard').offsetHeight+8);
  return map.unproject(map.project(p,z).add([Math.sin(b)*(bot-top)/2,Math.cos(b)*(bot-top)/2]),z);
}
// The rider on the map: a dot, or an arrow once the direction of travel is known.
let dir=null;
function showMe(p,weak){
  if(!meMarker)meMarker=L.marker(p,{icon:L.divIcon({className:'',html:'<div class="me"></div>',iconSize:[34,34]}),zIndexOffset:1000}).addTo(map);
  meMarker.setLatLng(p);
  const el=meMarker.getElement();if(el)el.firstChild.classList.toggle('weak',!!weak);
  aimMe();
}
function aimMe(){
  const el=meMarker&&meMarker.getElement();if(!el)return;
  el.firstChild.classList.toggle('arrow',dir!=null);
  el.firstChild.style.transform=dir==null?'':`rotate(${dir+(map.getBearing?map.getBearing():0)}deg)`;
}
map.on('rotate',aimMe);
const angle=(a,b)=>Math.abs(((a-b+540)%360+360)%360-180);
// Which way the rider is going: along the road ahead when riding the route, else by the GPS.
// The road is steadier than the GPS, but it's used only when the rider really goes that way.
function updateDir(c,p,n){
  let gps=c.speed>1.5&&c.heading!=null&&!isNaN(c.heading)?c.heading:null;
  if(!S.from)S.from=p;
  else if(hav(S.from,p)>10){if(gps==null)gps=bearing(S.from,p);S.from=p}
  const ref=gps??dir;
  if(n&&n.d<GRADE_MAX_OFF&&n.pos<route.total-10){
    const road=bearing(pointAt(route,n.pos),pointAt(route,n.pos+40));
    if(ref==null||angle(road,ref)<=60){dir=road;return}
  }
  if(gps!=null)dir=gps;
}
const TURN_MS=350;
// turn the map so that `up` (degrees from north) is at the top
function turnMap(up){
  if(!map.setBearing)return false;
  const to=((-up)%360+360)%360;
  if(angle(to,map.getBearing())<(up?6:.1))return false;      // no shaking on small changes
  map.setBearing(to,{animate:true,duration:TURN_MS/1000});
  return true;
}
// centre on the rider with the direction of travel up
let recentre=null;
function follow(p,z){
  clearTimeout(recentre);
  const go=()=>{if(following)centerOn(p,z)};
  if(dir!=null&&turnMap(dir))recentre=setTimeout(go,TURN_MS+50);else go();
}
// Checked every second of a ride, whatever moved the map (a turn, a zoom, a panel that changed its
// height): with rough GPS the next position, which used to put it right, can be long in coming.
let fingers=0;
const count=e=>{fingers=e.touches.length};
['touchstart','touchend','touchcancel'].forEach(t=>document.addEventListener(t,count,{passive:true,capture:true}));
function keepCentred(){
  if(!following||fingers||!meMarker||cr||map._animatingZoom)return;
  const l=meMarker.getLatLng(),z=map.getZoom();
  if(map.project(centreFor([l.lat,l.lng],z),z).distanceTo(map.project(map.getCenter(),z))>12)follow([l.lat,l.lng]);
}
const GOOD_ACC=50;   // meters: good enough to measure with
const MAX_ACC=300;   // beyond this the spot is too far off to show at all
// A weak fix can be a kilometer aside although the phone claims 200 m, so it never takes the rider off
// the route: only a real GPS fix does. (WEAK_START: how near the route a ride that hasn't begun on it is.)
const WEAK_OFF=5000,WEAK_START=1000;
const MAX_SPEED=35;  // m/s
let fixAt=0,goodAt=0,watchAt=0,rideAt=0,denied=false;
// the spot on the route closest to p, between two distances along it
function closestOn(p,from,to){
  const L=route.ll,cum=route.cum,kx=111320*Math.cos(rad(p[0])),ky=110540;let best=null;
  for(let i=0;i<L.length-1;i++){
    if(cum[i+1]<from||cum[i]>to)continue;
    const ax=(L[i][1]-p[1])*kx,ay=(L[i][0]-p[0])*ky,dx=(L[i+1][1]-L[i][1])*kx,dy=(L[i+1][0]-L[i][0])*ky,q=dx*dx+dy*dy;
    const len=cum[i+1]-cum[i],t=q?Math.min(1,Math.max(0,-(ax*dx+ay*dy)/q)):0;
    const pos=Math.min(to,Math.max(from,cum[i]+len*t)),u=len?(pos-cum[i])/len:0,d=Math.hypot(ax+dx*u,ay+dy*u);
    if(!best||d<best.d)best={pos,d};
  }
  return best;
}
// Back on the route after losing it: near the last known spot, no further than could be ridden since.
function reacquire(p,acc){
  // nothing known yet: a rough fix can fall nearer to the way back than to the road the rider is on
  if(S.pos==null)return firstPass(p,0,route.total,Math.max(30,acc*.7));
  const since=S.estT?(fixAt-S.estT)/1000:0;
  return firstPass(p,Math.max(0,S.pos-1000),Math.min(route.total,S.pos+2000+12*since));
}
// The same on a part of the route, taking the first time the route passes there (out-and-back roads).
function firstPass(p,from,to,slack=30){
  const b=closestOn(p,from,to);if(!b)return null;
  for(let d=from;d<b.pos;d+=200){
    const m=closestOn(p,d,Math.min(b.pos,d+200));
    if(m&&m.d<=b.d+slack)return closestOn(p,Math.max(from,m.pos-200),Math.min(route.total,m.pos+200));
  }
  return b;
}
// Where the rider is along the route and how fast, worked out from all the fixes so far (a Kalman
// filter on [position, speed]): each one counts by its accuracy, so rough fixes barely shift the arrow
// and it moves on at the speed they show together. Starts from an ordinary riding speed.
const RIDE_V=5.5,V_DRIFT=.02,SD_K=.6;   // m/s; how freely the speed changes (m²/s³); the claimed accuracy is a radius, along the road the error is smaller
function track(pos,sd){
  const k=S.kf,dt=k?(fixAt-k.t)/1000:0;
  if(!k||dt>300||dt<0){S.kf={t:fixAt,x:pos,v:RIDE_V,a:sd*sd,b:0,c:9};return S.kf}
  // on to now ...
  k.x+=k.v*dt;k.a+=2*k.b*dt+k.c*dt*dt+V_DRIFT*dt**3/3;k.b+=k.c*dt+V_DRIFT*dt*dt/2;k.c+=V_DRIFT*dt;k.t=fixAt;
  // ... and towards the new fix
  const s=k.a+sd*sd,g=k.a/s,h=k.b/s,e=pos-k.x;
  k.x+=g*e;k.v+=h*e;k.c-=h*k.b;k.b*=1-g;k.a*=1-g;
  k.v=Math.min(20,Math.max(0,k.v));k.x=Math.min(route.total,Math.max(0,k.x));
  return k;
}
// known well enough to show?
const trackedSpeed=()=>S.kf&&S.kf.c<4?S.kf.v:null;
const showSpeed=(v,real)=>{$('speed').textContent=v==null?'--':(v*3.6).toFixed(real?1:0)};   // a whole number when it's only worked out
// Grade of the road around a spot on the route, from `back` meters behind it to `ahead` meters on
// (shifted inward at the ends), lightly smoothed. null = the rider isn't on the route.
function showGrade(pos,back,ahead){
  const len=back+ahead,a=pos==null?0:Math.max(0,Math.min(pos-back,route.total-len)),b=pos==null?0:Math.min(route.total,a+len);
  if(b-a<30){S.grade=null;$('grade').textContent='--';return}
  const g=(along(route.ele,b)-along(route.ele,a))/(b-a)*100;
  S.grade=S.grade==null?g:S.grade*.5+g*.5;
  $('grade').textContent=S.grade.toFixed(1);
}
// the ridden line is drawn where the rider is shown, not where a rough fix fell
// (and along the road between two spots on the route, not straight across its bends)
function addTrail(q,pos){
  if(pos!=null&&S.tp!=null){
    if(pos<=S.tp&&S.tp-pos<300)return;                 // a rough fix stepping back a little
    if(pos-S.tp<5000)for(let i=0;i<route.ll.length;i++)if(route.cum[i]>S.tp&&route.cum[i]<pos)trail.addLatLng(route.ll[i]);
  }
  S.tp=pos;
  const l=trail.getLatLngs(),e=l[l.length-1];
  if(!e||hav([e.lat,e.lng],q)>3)trail.addLatLng(q);
}
// A weak fix can be hundreds of meters to the side. On the route the rider stays on the road: moved
// on at the last known speed and pulled only gently towards the weak fix. Off the route the arrow
// moves only part of the way to it.
function weakFix(p,acc){
  if(acc>1000)return;
  // only a recent good fix can tell that the rider really left the route; otherwise keep looking for it
  if(route&&(S.est!=null||fixAt-goodAt>120000)){
    const first=S.est==null,dt=first?0:Math.max(0,(fixAt-S.estT)/1000);
    const m=first?reacquire(p,acc):closestOn(p,Math.max(0,S.est-acc),Math.min(route.total,S.est+20*dt+acc));
    if(m&&m.d<=(S.pos!=null&&S.dist>0?WEAK_OFF:Math.max(WEAK_START,acc*3))){
      if(first)S.kf=null;
      else if(!S.kf)S.kf={t:S.estT,x:S.est,v:RIDE_V,a:250**2,b:0,c:9};   // a ride begun in an older version
      S.est=track(m.pos,Math.max(acc,m.d,60)*SD_K).x;
      // with no good fix at all, the ride's distance and climb come from the progress along the route
      if(first&&!S.onRoute)S.pos=S.est;
      else if(S.est>S.pos){
        const d=S.est-S.pos;S.dist+=d;S.weakD=(S.weakD||0)+d;S.climb+=along(route.gain,S.est)-along(route.gain,S.pos);S.pos=S.est;
        $('dist').textContent=(S.dist/1000).toFixed(1);$('climb').textContent=Math.round(S.climb);
      }
      S.onRoute=true;$('warn').hidden=true;
      S.estT=fixAt;S.at=pointAt(route,S.est);
      addTrail(S.at,S.est);
      if(S.est<route.total-10)dir=bearing(S.at,pointAt(route,S.est+40));
      $('left').textContent=((route.total-S.est)/1000).toFixed(1);
      $('climbleft').textContent=Math.max(0,Math.round(route.totalGain-along(route.gain,S.est)));
      showSpeed(trackedSpeed());showGrade(S.est,100,100);   // a longer stretch: the spot itself is rough
      updateGuidance(S.est);
      showMe(S.at,true);if(following)follow(S.at);
      if(fixAt-savedAt>5000)saveRide();
      return;
    }
    S.est=null;
  }
  if(acc>MAX_ACC)return;
  const k=S.at?Math.min(1,GOOD_ACC/acc):1,o=S.at||p;
  S.at=[o[0]+(p[0]-o[0])*k,o[1]+(p[1]-o[1])*k];
  showMe(S.at,true);if(following)follow(S.at);
}
function onPos(pos){
  const c=pos.coords,p=[c.latitude,c.longitude];
  fixAt=Date.now();
  // A weak fix still shows where the rider is (dropping it froze the map until the next good one),
  // but it's too rough for distance, climb and guidance: those catch up on the next good fix.
  let acc=c.accuracy;
  // a jump no bicycle can make is a bad fix too, whatever accuracy it claims (unless it keeps coming)
  if(S.last&&S.lastT&&acc<=GOOD_ACC){
    const d=hav(S.last,p),dt=Math.max(1,(fixAt-S.lastT)/1000);
    if(d>100&&d/dt>MAX_SPEED&&(S.odd=(S.odd||0)+1)<=8)acc=Math.max(d,GOOD_ACC+1);
  }
  // no speed = not from the satellites (cell towers / Wi-Fi), so its claimed accuracy can't be trusted
  if(acc<=GOOD_ACC&&c.speed==null&&route){
    const m=closestOn(p,0,route.total);
    if(m&&m.d>20)acc=Math.max(m.d,GOOD_ACC+1);
  }
  if(acc>GOOD_ACC){
    msg(c.accuracy>1000||fixAt-Math.max(goodAt,rideAt)>60000
      ?`הטלפון נותן מיקום גס (${Math.round(acc)} מ'). בהגדרות: להפעיל "מיקום מדויק" לדפדפן ולכבות חיסכון בסוללה`
      :`אות GPS חלש (דיוק ${Math.round(acc)} מ')`);
    if(fixAt-goodAt>=5000){showSpeed(null);if(route)showGrade(null);weakFix(p,acc)}   // not known (it's not 0), unless weakFix can tell
    return;
  }
  goodAt=S.lastT=fixAt;S.odd=0;msg(noWake?NO_WAKE:'');
  if(S.last){
    const d=hav(S.last,p);
    if(d>3){S.dist+=Math.max(0,d-(S.weakD||0));S.weakD=0;}            // ignore GPS jitter
    if(c.altitude!=null&&!S.onRoute){                              // climb with 3m hysteresis
      S.altSm=S.altSm==null?c.altitude:S.altSm*.8+c.altitude*.2;
      if(S.altRef==null)S.altRef=S.altSm;
      const df=S.altSm-S.altRef;
      if(df>=3){S.climb+=df;S.altRef=S.altSm}else if(df<=-3)S.altRef=S.altSm;
    }
  }
  S.last=p;
  let v=c.speed!=null&&c.speed>=0?c.speed:null;
  $('dist').textContent=(S.dist/1000).toFixed(1);
  let n=null;
  if(route){
    n=nearest(p,c.speed>1.5?c.heading:null);
    // on the route, count its own climb (GPS altitude is noisy and adds climb that isn't there)
    const on=n.d<GRADE_MAX_OFF&&route.totalGain>0;
    if(on&&S.onRoute&&S.pos!=null){
      if(n.pos>S.pos){if(n.pos-S.pos<1000)S.climb+=along(route.gain,n.pos)-along(route.gain,S.pos);S.pos=n.pos}
      else if(S.pos-n.pos>100)S.pos=n.pos;
    }else S.pos=n.pos;
    S.onRoute=on;if(on)S.altSm=S.altRef=null;
    $('left').textContent=Math.max(0,(route.total-n.pos)/1000).toFixed(1);
    $('climbleft').textContent=Math.max(0,Math.round(route.totalGain-along(route.gain,n.pos)));
    const near=n.d<GRADE_MAX_OFF;
    showGrade(near?n.pos:null,40,60);
    if(!near)S.kf=null;
    else if(v!=null)S.kf={t:fixAt,x:n.pos,v,a:acc*acc,b:0,c:.25};   // the satellites' own speed
    else{track(n.pos,Math.max(acc,30));v=trackedSpeed()}
    $('warn').hidden=n.d<OFF_ROUTE;
    updateGuidance(n.pos);
    S.est=n.d<GRADE_MAX_OFF?n.pos:null;S.estT=fixAt;
  }else{S.onRoute=false;S.est=null}
  showSpeed(v,c.speed!=null);
  $('climb').textContent=Math.round(S.climb);
  updateDir(c,p,n);
  // on the route, within what the GPS can be off by: show the rider on the road itself
  const at=n&&n.d<=Math.min(GRADE_MAX_OFF,Math.max(20,acc))?pointAt(route,n.pos):p;
  S.at=at;addTrail(at,at===p?null:n.pos);showMe(at);
  if(following)follow(at);
  if(Date.now()-savedAt>5000)saveRide();
}
/* ---------- guidance: off-route alert, next turn, next climb ---------- */
const TURN_AHEAD=1000;  // a turn is announced from this distance
const THEN_AHEAD=200;   // the turn right after it is shown too when it's this close
const CLIMB_AHEAD=2000; // a climb is shown from this distance before it starts
const OFF_ROUTE=500;   // meters from the route before the "off route" alert
const GRADE_MAX_OFF=60; // beyond this the route's grade isn't the road you're on
const fmtD=m=>m<1000?`${Math.max(10,Math.round(m/10)*10)} מ'`:`${(m/1000).toFixed(1)} ק"מ`;

// point on the route line at a distance from its start
function pointAt(r,d){
  const c=r.cum,n=c.length;if(d<=0)return r.ll[0];if(d>=c[n-1])return r.ll[n-1];
  let lo=0,hi=n-1;while(hi-lo>1){const m=(lo+hi)>>1;if(c[m]<=d)lo=m;else hi=m}
  const t=c[hi]>c[lo]?(d-c[lo])/(c[hi]-c[lo]):0,a=r.ll[lo],b=r.ll[hi];
  return[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
}
// Going straight on through a roundabout bends the line but isn't a turn.
function straightThrough(r,d){
  if(d<110||d>r.total-110)return false;
  const [A,B,C,D]=[-110,-55,55,110].map(x=>pointAt(r,d+x)),h=[bearing(A,B),bearing(B,C),bearing(C,D)];
  const df=(x,y)=>Math.abs(((x-y+540)%360)-180);
  return df(h[0],h[1])<25&&df(h[1],h[2])<25&&df(h[0],h[2])<25;
}
// A turn = heading change of 55°+ between the 40m before and the 40m after a point.
function findTurns(r){
  const L=r.ll,cum=r.cum,n=L.length,raw=[];
  for(let i=1;i<n-1;i++){
    let a=i;while(a>0&&cum[i]-cum[a]<40)a--;
    let b=i;while(b<n-1&&cum[b]-cum[i]<40)b++;
    if(cum[i]-cum[a]<20||cum[b]-cum[i]<20)continue;
    const d=((bearing(L[i],L[b])-bearing(L[a],L[i])+540)%360)-180;
    if(Math.abs(d)>=55&&!straightThrough(r,cum[i]))raw.push({i,d});
  }
  const out=[];
  raw.forEach(t=>{           // merge neighbours within 50m, keep the sharpest
    const last=out[out.length-1];
    if(last&&cum[t.i]-cum[last.i]<50){if(Math.abs(t.d)>Math.abs(last.d))out[out.length-1]=t}
    else out.push(t);
  });
  return out.map(t=>({cum:cum[t.i],d:roadAngle(r,cum[t.i],t.d),ll:L[t.i],i:t.i}));
}
// How sharp the turn really is: the road's direction before the junction against its direction after
// it. A rounded corner measured only next to the junction looks like a slight turn.
function roadAngle(r,d,near){
  if(d<100||d>r.total-100)return near;
  const w=((bearing(pointAt(r,d+30),pointAt(r,d+100))-bearing(pointAt(r,d-100),pointAt(r,d-30))+540)%360)-180;
  return Math.sign(w)===Math.sign(near)&&Math.abs(w)>Math.abs(near)&&Math.abs(w)<=115?w:near;
}
// Turns for a route: the router's own junction list when the route has one, else from its shape.
const CMD={2:-1,3:-1,4:-1,5:1,6:1,7:1,8:-1,9:1};   // left / right; 8, 9 = keep left / right at a fork
function routeTurns(r){
  const shape=findTurns(r);
  if(!r.hints)return shape;
  const out=[];
  r.hints.forEach(h=>{
    const t={cum:h.cum,ll:pointAt(r,h.cum)},last=out[out.length-1];
    if(h.k===13||h.k===14)t.exit=Math.abs(h.exit),t.d=wideAngle(r,h.cum);
    else if(h.k===10||h.k===11||h.k===15)t.d=180;
    else if(h.k===8||h.k===9){t.keep=true;t.d=CMD[h.k]*30}
    else if(CMD[h.k]){
      if(Math.abs(h.a)<20)return;
      // one junction can come as two small turns the same way
      if(last&&last.d0&&h.cum-last.cum<40&&Math.sign(last.d0)===CMD[h.k]){last.d0+=h.a;last.d=last.d0;return}
      t.d0=h.a;t.d=roadAngle(r,h.cum,h.a);
    }else return;
    out.push(t);
  });
  shape.forEach(t=>{if(r.gaps.some(g=>t.cum>=g[0]&&t.cum<=g[1])&&!out.some(o=>Math.abs(o.cum-t.cum)<40))out.push(t)});
  return out.sort((a,b)=>a.cum-b.cum);
}
function wideAngle(r,d){
  return((bearing(pointAt(r,d+70),pointAt(r,d+120))-bearing(pointAt(r,d-80),pointAt(r,d-20))+540)%360)-180;
}
function turnInfo(t){
  const d=t.d;
  if(t.exit){
    const x=Math.abs(d)<40?['↑','ישר']:Math.abs(d)>150?['↩','פרסה']:d>0?['↱','ימינה']:['↰','שמאלה'];
    return{arrow:x[0],text:`בכיכר ${x[1]} (יציאה ${t.exit})`};
  }
  if(t.keep)return{arrow:d>0?'↗':'↖',text:`להיצמד ${d>0?'ימינה':'שמאלה'}`};
  const a=Math.abs(d);
  if(a>150)return{arrow:'↩',text:'פרסה'};
  return{arrow:d>0?'↱':'↰',text:`${a>120?'פנייה חדה':a>=60?'פנייה':'פנייה קלה'} ${d>0?'ימינה':'שמאלה'}`};
}

// A climb = sustained rise (2.5m per 100m) that gains 15m+ over 200m+ at 2%+ on average. It ends at
// its peak, or where the road stays nearly flat (under 1.5%) for 500m.
function findClimbs(r){
  const step=25,m=Math.floor(r.total/step)+1,e=[];
  if(r.cum.length<2||m<10)return[];
  let j=0;
  for(let k=0;k<m;k++){
    const d=k*step;while(j<r.cum.length-2&&r.cum[j+1]<d)j++;
    const c0=r.cum[j],c1=r.cum[j+1],t=c1>c0?Math.min(1,Math.max(0,(d-c0)/(c1-c0))):0;
    e.push(r.ele[j]+(r.ele[j+1]-r.ele[j])*t);
  }
  const s=e.map((_,k)=>{let a=0,c=0;for(let q=-2;q<=2;q++)if(e[k+q]!==undefined){a+=e[k+q];c++}return a/c});
  const out=[];let k=0;
  while(k<m-4){
    if(s[k+4]-s[k]<2.5){k++;continue}
    let st=k,back=0;while(st>0&&back<8&&s[st-1]<s[st]-0.3){st--;back++}
    let peak=k,q=k;
    while(q<m-1&&s[q]>s[peak]-6&&!(q-st>=20&&s[q]-s[q-20]<7.5)){if(s[q]>=s[peak])peak=q;q++}
    while(peak-4>st&&s[peak]-s[peak-4]<1.5)peak--;     // cut the flat tail
    const gain=s[peak]-s[st],len=(peak-st)*step;
    if(gain>=15&&len>=200&&gain/len>=.02){
      let mx=0;for(let z=st;z+4<=peak;z++)mx=Math.max(mx,s[z+4]-s[z]);
      out.push({startCum:st*step,endCum:peak*step,gain,len,avg:gain/len*100,max:mx});
      k=peak+1;
    }else k=Math.max(k+1,st+1);
  }
  return out;
}
// The stretch of the route the map shows now: from the rider back and ahead to the map's edges
// (or the visible stretch closest to the rider, when the map was moved away).
function viewRange(pos){
  const box=map.getSize(),top=$('stats').offsetHeight,bot=box.y-$('bar').offsetHeight-$('climbCard').offsetHeight;
  const seen=d=>{const q=map.latLngToContainerPoint(pointAt(route,d));return q.x>=0&&q.x<=box.x&&q.y>=top&&q.y<=bot};
  const c=map.getCenter(),mpp=40075016*Math.cos(rad(c.lat))/256/2**map.getZoom(),step=Math.max(4,mpp*8);
  let at=Math.min(route.total,Math.max(0,pos));
  if(!seen(at)){
    let hit=null;
    for(let d=0;d<=route.total;d+=Math.max(step,route.total/3000))if(seen(d)&&(hit==null||Math.abs(d-pos)<Math.abs(hit-pos)))hit=d;
    if(hit!=null)at=hit;
  }
  let a=at,b=at;
  while(a>0&&seen(a-step))a-=step;
  while(b<route.total&&seen(b+step))b+=step;
  const least=Math.min(route.total,200);
  if(b-a<least){const m=(a+b)/2;a=Math.min(route.total-least,Math.max(0,m-least/2));b=a+least}
  return[Math.max(0,a),Math.min(route.total,b)];
}
let profPos=0;
function drawProfile(pos){
  profPos=pos;
  const cv=$('climbCv'),ctx=cv.getContext('2d'),dpr=window.devicePixelRatio||1;
  const W=cv.clientWidth,H=cv.clientHeight;if(!W||!H)return;
  cv.width=W*dpr;cv.height=H*dpr;ctx.scale(dpr,dpr);
  const [from,to]=viewRange(pos),len=to-from,n=Math.max(2,Math.round(W/2)),at=k=>from+len*k/(n-1),ele=d=>along(route.ele,d);
  const p=[...Array(n)].map((_,k)=>ele(at(k))),min=Math.min(...p),max=Math.max(...p);
  // a nearly flat stretch must not look like a mountain
  const rng=Math.max(max-min,Math.min(40,Math.max(10,len*.04)));
  const x=k=>k/(n-1)*W,y=v=>H-6-(v-min)/rng*(H-38);
  for(let k=0;k<n-1;k++){
    const m=(at(k)+at(k+1))/2,half=Math.max(50,len/n),a=Math.max(0,m-half),b=Math.min(route.total,m+half);
    const g=Math.max(0,(ele(b)-ele(a))/(b-a)*100);
    ctx.fillStyle=`hsl(${120-Math.min(g,12)/12*120},75%,45%)`;
    ctx.beginPath();ctx.moveTo(x(k),H);ctx.lineTo(x(k),y(p[k]));ctx.lineTo(x(k+1)+0.5,y(p[k+1]));ctx.lineTo(x(k+1)+0.5,H);ctx.closePath();ctx.fill();
  }
  // "you are here": a red arrow standing on the road, the part already ridden dimmed
  const px=(pos-from)/len*W;
  if(px>0){ctx.fillStyle='#111827a6';ctx.fillRect(0,0,Math.min(W,px),H)}
  if(px>=-1&&px<=W+1){
    const py=y(ele(pos)),ax=Math.min(W-9,Math.max(9,px));
    ctx.beginPath();ctx.moveTo(px,py-1);ctx.lineTo(ax-8,py-15);ctx.lineTo(ax+8,py-15);
    ctx.closePath();ctx.lineWidth=3;ctx.lineJoin='round';ctx.strokeStyle='#fff';ctx.stroke();ctx.fillStyle='#ef1c1c';ctx.fill();
  }
  ctx.fillStyle='#fff';ctx.font='11px system-ui';
  ctx.textAlign='left';ctx.fillText(`\u2066${Math.round(max)}\u2069 מ'`,4,11);
  ctx.textAlign='right';ctx.fillText(len<1000?`${Math.round(len/10)*10} מ'`:`${(len/1000).toFixed(1)} ק"מ`,W-4,11);
}
// zooming or moving the map changes the profile's range with it
let profQ=0;
const redrawProfile=()=>{if(!profQ)profQ=requestAnimationFrame(()=>{profQ=0;if(route&&!$('climbCard').hidden)drawProfile(profPos)})};
map.on('zoom move rotate resize zoomend moveend',redrawProfile);
// and a two-finger zoom on the profile zooms the map
let pinch=null;
const gap=e=>Math.hypot(e.touches[0].clientX-e.touches[1].clientX,e.touches[0].clientY-e.touches[1].clientY);
$('climbCard').addEventListener('touchstart',e=>{pinch=e.touches.length===2?{d:Math.max(20,gap(e)),z:map.getZoom()}:null},{passive:true});
$('climbCard').addEventListener('touchmove',e=>{
  if(!pinch||e.touches.length!==2)return;
  e.preventDefault();
  const z=Math.min(19,Math.max(8,Math.round((pinch.z+Math.log2(Math.max(20,gap(e))/pinch.d))*4)/4));
  if(z===map.getZoom())return;
  const l=following&&meMarker&&meMarker.getLatLng();
  map.setView(l?centreFor([l.lat,l.lng],z):map.getCenter(),z,{animate:false});
},{passive:false});
['touchend','touchcancel'].forEach(t=>$('climbCard').addEventListener(t,()=>{pinch=null}));
function hideGuidance(){
  $('turn').hidden=true;$('climbCard').hidden=true;document.body.classList.remove('hasclimb');
  if(turnMarker){turnMarker.remove();turnMarker=null}
}
function updateGuidance(pos){
  const el=$('turn'),ti=turns.findIndex(t=>t.cum>pos+10),t=turns[ti],end=route.total-pos;
  // say nothing about a turn that's still far away
  if(t&&t.cum-pos<=TURN_AHEAD){
    const inf=turnInfo(t),key=t.cum+inf.arrow,nx=turns[ti+1];
    el.textContent=`${inf.arrow} ${inf.text} בעוד ${fmtD(t.cum-pos)}`;
    if(nx&&nx.cum-t.cum<=THEN_AHEAD){const n=turnInfo(nx);el.append(Object.assign(document.createElement('small'),{textContent:`ואז אחרי ${fmtD(nx.cum-t.cum)}: ${n.arrow} ${n.text}`}))}
    el.hidden=false;
    if(!turnMarker||turnMarker._key!==key){
      if(turnMarker)turnMarker.remove();
      turnMarker=L.marker(t.ll,{icon:L.divIcon({className:'',html:`<div class="tm">${inf.arrow}</div>`,iconSize:[34,34]}),interactive:false,zIndexOffset:500}).addTo(map);
      turnMarker._key=key;
    }
  }else{
    if(turnMarker){turnMarker.remove();turnMarker=null}
    el.hidden=!!t||end>TURN_AHEAD;
    if(!el.hidden)el.textContent=`🏁 סוף המסלול בעוד ${fmtD(Math.max(0,end))}`;
  }
  const c=climbs.find(c=>c.endCum>pos+10),card=$('climbCard');
  if(!c||c.startCum-pos>CLIMB_AHEAD){
    if(!(route.totalGain>0)){card.hidden=true;document.body.classList.remove('hasclimb');return}   // no elevation in this route
    card.hidden=false;document.body.classList.add('hasclimb');
    $('climbTxt').textContent=c?`העלייה הבאה בעוד ${fmtD(c.startCum-pos)}`:'אין עוד עליות משמעותיות עד הסוף';
    $('climbTxt2').textContent=`גובה כאן ${Math.round(along(route.ele,pos))} מ' · נותרו ${Math.max(0,Math.round(route.totalGain-along(route.gain,pos)))} מ' טיפוס`;
    drawProfile(pos);return;
  }
  card.hidden=false;document.body.classList.add('hasclimb');
  $('climbTxt').textContent=pos<c.startCum?`עלייה בעוד ${fmtD(c.startCum-pos)}`:`בעלייה · נותרו ${fmtD(c.endCum-pos)} לפסגה`;
  $('climbTxt2').textContent=`אורך ${(c.len/1000).toFixed(1)} ק"מ · +${Math.round(c.gain)} מ' · ממוצע ${c.avg.toFixed(1)}% · מקס' ${c.max.toFixed(0)}%`;
  drawProfile(pos);
}

// The ride is kept on the phone while riding: Android may close the page in the background.
let savedAt=0;
const RIDE_KEY='ride',RESUME_MS=3*3600e3;
function saveRide(){
  if(watchId==null)return;savedAt=Date.now();
  const tr=[];trail.getLatLngs().forEach(q=>{const l=tr[tr.length-1],c=[+q.lat.toFixed(5),+q.lng.toFixed(5)];if(!l||hav(l,c)>=20)tr.push(c)});
  try{localStorage.setItem(RIDE_KEY,JSON.stringify({S,savedAt,trail:tr}))}catch{}
}
function resumeRide(){
  if(watchId!=null)return;
  let o;try{o=JSON.parse(localStorage.getItem(RIDE_KEY))}catch{}
  if(!o||!o.S)return;
  if(Date.now()-o.savedAt>RESUME_MS){localStorage.removeItem(RIDE_KEY);return}
  startRide(o);msg('הרכיבה ממשיכה מאיפה שנעצרה');
}
async function startRide(old){
  if(!navigator.geolocation)return msg('אין תמיכה ב-GPS');
  S=old?old.S:{dist:0,climb:0,altSm:null,altRef:null,last:null,idx:null,pos:null,onRoute:false,grade:null,t0:Date.now()};
  trail.setLatLngs(old?old.trail||[]:[]);
  $('dist').textContent=(S.dist/1000).toFixed(1);$('climb').textContent=Math.round(S.climb);   // also after a reload
  setFollow(true);dir=null;S.from=null;
  if(S.at||S.last)centerOn(S.at||S.last,16);else map.setZoom(16);
  goodAt=0;rideAt=Date.now();denied=false;watchGPS();
  if(route&&S.pos!=null){
    $('left').textContent=Math.max(0,(route.total-S.pos)/1000).toFixed(1);
    $('climbleft').textContent=Math.max(0,Math.round(route.totalGain-along(route.gain,S.pos)));
  }
  if(route)updateGuidance(S.est??S.pos??0);           // the profile shows at once, before the first GPS fix
  timer=setInterval(()=>{$('time').textContent=fmtT((Date.now()-S.t0)/1000);checkGPS();keepCentred()},1000);
  $('go').textContent='סיים רכיבה';$('go').classList.add('stop');
  saveRide();
  keepAwake();
}
function watchGPS(){
  if(watchId!=null)navigator.geolocation.clearWatch(watchId);
  watchAt=fixAt=Date.now();
  watchId=navigator.geolocation.watchPosition(onPos,e=>{
    denied=e.code===1;
    msg(denied?'אין הרשאת מיקום. צריך לאפשר מיקום לאתר בהגדרות הטלפון':'מחפש אות GPS...');
  },{enableHighAccuracy:true,maximumAge:0,timeout:20000});
}
// The phone can silently stop sending positions (after the screen was off, or another app was open):
// ask again when nothing came for a while. Not sooner: every restart makes the phone look for the
// satellites again, which can itself take over half a minute.
const SILENT_MS=60000;
function checkGPS(){
  if(watchId==null||document.visibilityState!=='visible')return;
  if(!denied&&Date.now()-Math.max(fixAt,watchAt)>SILENT_MS){watchGPS();msg('מחפש אות GPS...')}
  if(Date.now()-wakeTry>10000)keepAwake();
}
// A web page gets no GPS while the screen is off, so the screen must stay on for the whole ride.
const NO_WAKE='המסך עלול להיכבות ואז ה-GPS נעצר. כדאי לכבות "חיסכון בסוללה"';
let noWake=false,wakeTry=0;
async function keepAwake(){
  if(watchId==null||document.visibilityState!=='visible'||(wakeLock&&!wakeLock.released))return;
  wakeTry=Date.now();
  try{
    const w=await navigator.wakeLock.request('screen');
    if(watchId==null||(wakeLock&&!wakeLock.released))return w.release();   // stopped, or already held
    wakeLock=w;noWake=false;
  }catch{noWake=document.visibilityState==='visible'}
}
function stopRide(){
  if(!confirm('לסיים את הרכיבה?'))return;
  try{localStorage.removeItem(RIDE_KEY)}catch{}
  navigator.geolocation.clearWatch(watchId);watchId=null;clearInterval(timer);
  try{wakeLock&&wakeLock.release()}catch{}
  wakeLock=null;
  $('go').textContent='התחל רכיבה';$('go').classList.remove('stop');
  dir=null;turnMap(0);aimMe();
  hideGuidance();$('warn').hidden=true;
  msg(`סיכום: ${(S.dist/1000).toFixed(2)} ק"מ, ${Math.round(S.climb)} מ' טיפוס, ${$('time').textContent}`);
}
$('go').onclick=()=>watchId==null?startRide():stopRide();
window.addEventListener('pagehide',saveRide);
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='hidden')saveRide();
  if(document.visibilityState==='visible'&&watchId!=null){checkGPS();keepAwake()}
});
function setFollow(on){following=on;$('follow').classList.toggle('on',on)}
// back to the rider; with no ride going on, find where we are first
$('follow').onclick=()=>{
  const z=Math.max(map.getZoom(),16);
  if(watchId!=null){setFollow(true);if(meMarker){const l=meMarker.getLatLng();follow([l.lat,l.lng],z)}else msg('מחפש אות GPS...');return}
  if(!navigator.geolocation)return msg('אין תמיכה ב-GPS');
  msg('מחפש את המיקום שלך...');
  navigator.geolocation.getCurrentPosition(pos=>{
    if(watchId!=null||cr)return;
    const p=[pos.coords.latitude,pos.coords.longitude];msg();showMe(p);centerOn(p,z);
  },()=>msg('לא ניתן לאתר את המיקום שלך'),{enableHighAccuracy:true,timeout:10000,maximumAge:10000});
};
// moving the map by hand stops following; during a ride it comes back after 10 quiet seconds
let back=null;
const REFOLLOW_MS=10000;
const later=()=>{clearTimeout(back);back=setTimeout(()=>{if(watchId!=null&&!cr&&!following){setFollow(true);if(S.at||S.last)follow(S.at||S.last)}},REFOLLOW_MS)};
// (a two-finger zoom often starts as a small drag: that one keeps following)
let dragAt=0,wasOn=false;
map.on('dragstart',()=>{dragAt=Date.now();wasOn=following;setFollow(false);later()});
map.on('zoomstart',()=>{if(watchId!=null&&wasOn&&!following&&Date.now()-dragAt<600)setFollow(true)});
map.on('dragend zoomend',()=>{if(!following)later()});

/* ---------- layout: panels sit below / above each other by their real height ---------- */
const fit=()=>{
  const st=document.documentElement.style;
  st.setProperty('--top',$('stats').offsetHeight+'px');
  if(!$('bar').hidden)st.setProperty('--bar',$('bar').offsetHeight+'px');
  st.setProperty('--turn',$('turn').hidden?'0px':$('turn').offsetHeight+8+'px');
  st.setProperty('--card',$('climbCard').hidden?'0px':$('climbCard').offsetHeight+8+'px');
};
const ro=new ResizeObserver(fit);['stats','bar','turn','climbCard'].forEach(i=>ro.observe($(i)));fit();

/* ---------- Bluetooth heart rate (Garmin HR broadcast / any BLE HR strap) ---------- */
let hrDev=null;
async function connectHR(){
  if(!navigator.bluetooth)return msg('Web Bluetooth נתמך רק ב-Chrome באנדרואיד (לא באייפון)');
  try{
    const dev=await navigator.bluetooth.requestDevice({filters:[{services:['heart_rate']}]});
    const link=async()=>{
      const srv=await dev.gatt.connect();
      const ch=await(await srv.getPrimaryService('heart_rate')).getCharacteristic('heart_rate_measurement');
      ch.addEventListener('characteristicvaluechanged',e=>{
        const v=e.target.value;
        $('hr').textContent=v.getUint8(0)&1?v.getUint16(1,true):v.getUint8(1);
      });
      await ch.startNotifications();
      $('ble').classList.add('on');
    };
    let trying=false;
    dev.addEventListener('gattserverdisconnected',async()=>{   // out of range / sensor asleep: keep trying
      if(hrDev!==dev)return;
      $('hr').textContent='--';$('ble').classList.remove('on');
      if(trying)return;trying=true;msg('הדופק התנתק, מתחבר מחדש...');
      for(let i=0;i<60&&hrDev===dev;i++){
        await new Promise(r=>setTimeout(r,Math.min(30000,3000*(i+1))));
        try{if(hrDev===dev)await link();break}catch{}
      }
      trying=false;
    });
    hrDev=dev;await link();
    $('ble').classList.add('on');msg('דופק מחובר: '+(dev.name||''));
  }catch(e){msg('חיבור נכשל: '+e.message)}
}
$('ble').onclick=connectHR;

// keep the screen upright (works when installed to the home screen; ignored in a plain browser tab)
const lockPortrait=()=>{try{screen.orientation.lock('portrait').catch(()=>{})}catch{}};
lockPortrait();
$('go').addEventListener('click',lockPortrait);

if('serviceWorker' in navigator)navigator.serviceWorker.register('sw.js?v='+VER).catch(()=>{});

/* ---------- a new version is out: offer to refresh (a ride goes on after the reload) ---------- */
async function checkVersion(){
  if(!$('update').hidden||document.visibilityState!=='visible')return;
  const stop=new AbortController(),late=setTimeout(()=>stop.abort(),15000);
  try{
    const r=await fetch('app.js?check='+Date.now(),{cache:'no-store',signal:stop.signal});if(!r.ok)return;
    // the version is in the first line: don't download the rest
    const v=new TextDecoder().decode((await r.body.getReader().read()).value).match(/^const VER='([^']+)'/);
    if(v&&v[1]!==VER)$('update').hidden=false;
  }catch{}                                             // no reception: next time
  finally{clearTimeout(late);stop.abort()}
}
$('update').onclick=()=>{saveRide();location.reload()};
checkVersion();setInterval(checkVersion,30e3);
document.addEventListener('visibilitychange',checkVersion);window.addEventListener('online',checkVersion);
