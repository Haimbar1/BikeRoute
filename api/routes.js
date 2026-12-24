// Shared routes: everyone who opens the app sees all of them (no login yet - Haim, 2026-12).
// Each route is one file in the private Vercel Blob store "bike-routes":
//   routes/<id>.<owner>.<details>.json
// details = name / length / climb / date, base64url, so the list needs no file reads.
// owner = hash of a random key kept on the phone that saved it; only that phone can change or delete
// it. When a login is added, `ownerOf` is the one place that decides who the caller is.
const {createHash}=require('crypto');
const {put,get,list,del}=require('@vercel/blob');

const MAX_ROUTES=1000,MAX_POINTS=40000,MAX_BYTES=3e6;
const ownerOf=key=>createHash('sha256').update(key).digest('hex').slice(0,24);
const okId=v=>typeof v==='string'&&/^[a-f0-9]{16,32}$/.test(v);
const okKey=v=>typeof v==='string'&&/^[a-f0-9]{32}$/.test(v);
const num=(v,a,b)=>typeof v==='number'&&isFinite(v)&&v>=a&&v<=b;

function parse(blob){
  const m=/^routes\/([a-f0-9]+)\.([a-f0-9]+)\.([\w-]+)\.json$/.exec(blob.pathname);
  if(!m)return null;
  try{const d=JSON.parse(Buffer.from(m[3],'base64url').toString());return{id:m[1],owner:m[2],name:d.n,total:d.t,gain:d.g,added:d.a,pathname:blob.pathname}}
  catch{return null}
}
async function all(prefix){
  const out=[];let cursor;
  do{const r=await list({prefix,cursor,limit:1000});out.push(...r.blobs);cursor=r.hasMore?r.cursor:null}while(cursor);
  return out.map(b=>({...parse(b),at:+new Date(b.uploadedAt)})).filter(r=>r.id);
}
// only the known fields are stored, checked one by one
function clean(r){
  if(!r||!Array.isArray(r.ll)||!Array.isArray(r.ele))return null;
  const n=r.ll.length;
  if(n<2||n>MAX_POINTS||r.ele.length!==n)return null;
  if(!r.ll.every(p=>Array.isArray(p)&&p.length===2&&num(p[0],-90,90)&&num(p[1],-180,180)))return null;
  if(!r.ele.every(v=>num(v,-1000,9999)))return null;
  const o={ll:r.ll,ele:r.ele};
  if(r.hints!==undefined){
    if(!Array.isArray(r.hints)||r.hints.length>5000||!Array.isArray(r.gaps)||r.gaps.length>5000)return null;
    if(!r.hints.every(h=>h&&num(h.cum,-100,1e7)&&num(h.k,0,99)&&num(h.exit,-99,99)&&num(h.a,-360,360)))return null;
    if(!r.gaps.every(g=>Array.isArray(g)&&g.length===2&&g.every(v=>num(v,-100,1e7))))return null;
    o.hints=r.hints.map(({cum,k,exit,a})=>({cum,k,exit,a}));o.gaps=r.gaps;
  }
  return o;
}

module.exports=async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const bad=(c,error)=>res.status(c).json({error});
  try{
    const id=req.query.id;
    if(req.method==='GET'){
      if(id===undefined){
        const newest=new Map();
        for(const r of await all('routes/'))if(!newest.has(r.id)||newest.get(r.id).at<r.at)newest.set(r.id,r);
        return res.status(200).json({routes:[...newest.values()].sort((a,b)=>b.added-a.added).map(({id,name,total,gain,added})=>({id,name,total,gain,added}))});
      }
      if(!okId(id))return bad(400,'bad id');
      const f=(await all(`routes/${id}.`)).sort((a,b)=>b.at-a.at)[0];
      const b=f&&await get(f.pathname,{access:'private'});
      if(!b||!b.stream)return bad(404,'not found');
      return res.status(200).json({id,name:f.name,route:JSON.parse(await new Response(b.stream).text())});
    }
    const key=req.headers['x-route-key'];
    if(!okKey(key))return bad(400,'bad key');
    const owner=ownerOf(key);
    if(req.method==='POST'){
      const b=req.body||{};
      if(!okId(b.id))return bad(400,'bad id');
      const name=typeof b.name==='string'?[...b.name.replace(/[\u0000-\u001f]/g,' ').trim()].slice(0,80).join(''):'';
      const route=clean(b.route);
      if(!name||!route||!num(b.total,0,1e7)||!num(b.gain,0,1e6)||!num(b.added,0,1e14))return bad(400,'bad route');
      const text=JSON.stringify(route);
      if(text.length>MAX_BYTES)return bad(413,'too big');
      const every=await all('routes/'),old=every.filter(r=>r.id===b.id);
      if(old.some(r=>r.owner!==owner))return bad(403,'not yours');
      if(!old.length&&every.length>=MAX_ROUTES)return bad(507,'full');
      const d=Buffer.from(JSON.stringify({n:name,t:Math.round(b.total),g:Math.round(b.gain),a:Math.round(b.added)})).toString('base64url');
      const path=`routes/${b.id}.${owner}.${d}.json`;
      await put(path,text,{access:'private',allowOverwrite:true,contentType:'application/json',cacheControlMaxAge:60});
      const stale=old.map(r=>r.pathname).filter(p=>p!==path);
      if(stale.length)await del(stale);
      return res.status(200).json({ok:true});
    }
    if(req.method==='DELETE'){
      if(!okId(id))return bad(400,'bad id');
      const old=await all(`routes/${id}.`);
      if(old.some(r=>r.owner!==owner))return bad(403,'not yours');
      if(old.length)await del(old.map(r=>r.pathname));
      return res.status(200).json({ok:true});
    }
    return bad(405,'method');
  }catch(e){
    console.error('[routes]',req.method,e&&e.message);
    return bad(500,'storage');
  }
};
