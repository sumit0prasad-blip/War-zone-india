'use strict';
/* WAR ZONE INDIA server: accounts + real-time multiplayer. No npm packages needed. */
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=+process.env.PORT||3000,DATA=process.env.DATA_FILE||path.join(__dirname,'data.json'),INDEX=path.join(__dirname,'index.html');
let db={users:{},sessions:{}};try{db=JSON.parse(fs.readFileSync(DATA,'utf8'));}catch(e){}
db.users=db.users||{};db.sessions=db.sessions||{};
let dirty=false;const save=()=>{dirty=true;};
setInterval(()=>{if(!dirty)return;dirty=false;try{fs.writeFileSync(DATA+'.tmp',JSON.stringify(db));fs.renameSync(DATA+'.tmp',DATA);}catch(e){console.error('save failed',e.message);}},3000);
/* ---------- accounts ---------- */
const AL='ABCDEFGHJKMNPQRSTUVWXYZ23456789',rnd=n=>{let s='';const b=crypto.randomBytes(n);for(let i=0;i<n;i++)s+=AL[b[i]%AL.length];return s;};
const hp_=(s,salt)=>crypto.scryptSync(s,salt,32).toString('hex');
const same=(a,b)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y);};
const sha=t=>crypto.createHash('sha256').update(t).digest('hex');
const acct=u=>({uid:u.uid,username:u.username,ch:u.ch||0,xp:u.xp||0});
const byUid=uid=>Object.values(db.users).find(u=>u.uid===uid);
function newRecovery(u){const c=rnd(4)+'-'+rnd(4)+'-'+rnd(4);u.recSalt=crypto.randomBytes(16).toString('hex');u.recHash=hp_(c,u.recSalt);return c;}
function newToken(u){const t=crypto.randomBytes(32).toString('hex');db.sessions[sha(t)]={uid:u.uid,t:Date.now()};save();return t;}
function authTok(t){if(!t)return null;const s=db.sessions[sha(t)];return s?byUid(s.uid):null;}
const tries={};function limited(ip){const n=Date.now(),e=tries[ip]=(tries[ip]&&n-tries[ip].t<60000)?tries[ip]:{n:0,t:n};return ++e.n>12;}
function api(req,res,p,body){
  const ip=req.socket.remoteAddress,tok=(req.headers.authorization||'').replace('Bearer ','');
  const J=(c,o)=>{res.writeHead(c,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(o));};
  const E=(c,m)=>J(c,{error:m});
  if(p==='/api/health')return J(200,{ok:true,players:online()});
  if(['/api/login','/api/register','/api/reset'].includes(p)){
    if(limited(ip))return E(429,'Too many attempts. Wait a minute.');
    const un=String(body.username||'').trim(),pw=String(body.password||''),key=un.toLowerCase();
    if(p==='/api/register'){
      if(!/^[A-Za-z0-9_.-]{3,16}$/.test(un))return E(400,'Username: 3-16 letters, numbers, _ . -');
      if(pw.length<8||pw.length>64)return E(400,'Password must be 8 to 64 characters');
      if(db.users[key])return E(409,'That username is taken');
      let uid;do{uid='WZI-'+rnd(8);}while(byUid(uid));
      const u={uid,username:un,salt:crypto.randomBytes(16).toString('hex'),ch:0,xp:0,stats:{matches:0,wins:0,kills:0},created:Date.now()};
      u.hash=hp_(pw,u.salt);const code=newRecovery(u);db.users[key]=u;save();
      return J(200,{token:newToken(u),account:acct(u),recoveryCode:code});}
    const u=db.users[key];
    if(p==='/api/login'){if(!u||!same(hp_(pw,u.salt),u.hash))return E(401,'Wrong username or password');return J(200,{token:newToken(u),account:acct(u)});}
    if(pw.length<8)return E(400,'New password must be 8+ characters');
    const code=String(body.code||'').trim().toUpperCase();
    if(!u||!u.recHash||!same(hp_(code,u.recSalt),u.recHash))return E(401,'Wrong username or recovery code');
    u.salt=crypto.randomBytes(16).toString('hex');u.hash=hp_(pw,u.salt);
    Object.keys(db.sessions).forEach(k=>{if(db.sessions[k].uid===u.uid)delete db.sessions[k];});
    return J(200,{recoveryCode:newRecovery(u)},save());}
  const u=authTok(tok);if(!u)return E(401,'Please log in again');
  if(p==='/api/me')return J(200,{account:acct(u)});
  if(p==='/api/profile'&&req.method==='PUT'){const c=+body.ch;if(c>=0&&c<6){u.ch=c|0;save();}return J(200,{account:acct(u)});}
  if(p==='/api/logout'){delete db.sessions[sha(tok)];save();return J(200,{ok:true});}
  return E(404,'Not found');}
const server=http.createServer((req,res)=>{
  const p=req.url.split('?')[0];
  if(p.startsWith('/api/')){let b='';req.on('data',d=>{b+=d;if(b.length>10000)req.destroy();});req.on('end',()=>{let j={};try{j=b?JSON.parse(b):{};}catch(e){}try{api(req,res,p,j);}catch(e){console.error(e);res.writeHead(500);res.end('{"error":"Server error"}');}});return;}
  fs.readFile(INDEX,(e,d)=>{if(e){res.writeHead(500);return res.end('index.html missing');}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});res.end(d);});});
/* ---------- minimal WebSocket (RFC 6455) ---------- */
function frame(s){const b=Buffer.from(s),l=b.length;let h;if(l<126)h=Buffer.from([0x81,l]);else if(l<65536){h=Buffer.alloc(4);h[0]=0x81;h[1]=126;h.writeUInt16BE(l,2);}else{h=Buffer.alloc(10);h[0]=0x81;h[1]=127;h.writeBigUInt64BE(BigInt(l),2);}return Buffer.concat([h,b]);}
class Conn{constructor(s,u){this.s=s;this.u=u;this.buf=Buffer.alloc(0);this.p=null;this.alive=true;
  s.on('data',d=>{this.buf=Buffer.concat([this.buf,d]);if(this.buf.length>200000)return s.destroy();this.parse();});
  s.on('close',()=>this.close());s.on('error',()=>this.close());}
  parse(){for(;;){const b=this.buf;if(b.length<2)return;const op=b[0]&15;let len=b[1]&127,off=2;
    if(!(b[1]&128))return this.s.destroy();
    if(len===126){if(b.length<4)return;len=b.readUInt16BE(2);off=4;}else if(len===127){if(b.length<10)return;len=Number(b.readBigUInt64BE(2));off=10;}
    if(len>20000)return this.s.destroy();if(b.length<off+4+len)return;
    const m=b.slice(off,off+4),d=Buffer.from(b.slice(off+4,off+4+len));for(let i=0;i<len;i++)d[i]^=m[i&3];this.buf=b.slice(off+4+len);
    if(op===8){this.s.end();return;}if(op===9){this.s.write(Buffer.concat([Buffer.from([0x8A,Math.min(d.length,125)]),d.slice(0,125)]));continue;}
    if(op===1){let j;try{j=JSON.parse(d.toString());}catch(e){continue;}try{onMsg(this,j);}catch(e){console.error('msg',e);}}}}
  send(o){if(this.alive&&!this.s.destroyed)this.s.write(frame(JSON.stringify(o)));}
  close(){if(!this.alive)return;this.alive=false;onClose(this);}}
server.on('upgrade',(req,sock)=>{
  const url=new URL(req.url,'http://x'),u=url.pathname==='/ws'?authTok(url.searchParams.get('token')):null,key=req.headers['sec-websocket-key'];
  if(!u||!key){sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n');return sock.destroy();}
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')+'\r\n\r\n');
  sock.setNoDelay(true);const c=new Conn(sock,u);});
/* ---------- matches (server decides health, kills, walls, winners) ---------- */
const WP=[{dmg:20,rate:.28,rng:80,pel:1},{dmg:22,rate:.11,rng:110,pel:1},{dmg:14,rate:.07,rng:60,pel:1}];
const MODES={br:{max:50,min:2,teams:false},cs:{max:8,min:2,teams:true}},CS_WIN=4,MAXG=3,LIM=76;
const rooms=[],byUidP=new Map();let rid=0,pid=0;
const online=()=>[...byUidP.values()].filter(p=>p.conn).length;
const bc=(r,o)=>{for(const p of r.players.values())if(p.conn)p.conn.send(o);};
const fin=(...a)=>a.every(Number.isFinite);
function getRoom(mode){let r=rooms.find(r=>r.mode===mode&&r.players.size<MODES[mode].max&&r.phase!=='over');
  if(!r){r={id:++rid,mode,players:new Map(),phase:'wait',t:0,walls:[],wid:0,scores:{A:0,B:0},round:0,st:0};rooms.push(r);}return r;}
function roster(r){bc(r,{t:'roster',list:[...r.players.values()].map(p=>({id:p.id,name:p.name,team:p.team,ch:p.ch,k:p.k,d:p.d}))});}
function spawn(r,p){const m=r.mode==='cs';let x,z;
  if(process.env.WZI_TEST_SPAWN){x=2.5;z=p.team==='A'||p.id%2?-14:14;}else
  if(m){const i=[...r.players.values()].filter(q=>q.team===p.team).indexOf(p);x=-24+i*12+(Math.random()-.5)*4;z=p.team==='A'?-60:60;}
  else{const a=Math.random()*6.283,rad=30+Math.random()*40;x=Math.cos(a)*rad;z=Math.sin(a)*rad;}
  p.x=Math.max(-LIM,Math.min(LIM,x));p.z=Math.max(-LIM,Math.min(LIM,z));p.y=.12;p.hp=100;p.lp=Date.now();return{t:'spawn',x:p.x,y:p.y,z:p.z,hp:100,face:m?(p.team==='A'?0:Math.PI):0};}
function onMsg(c,m){
  if(m.t==='join'){const mode=MODES[m.mode]?m.mode:'br',u=c.u;let p=byUidP.get(u.uid);
    if(p&&p.conn&&p.conn!==c){p.conn.send({t:'status',msg:'Logged in somewhere else'});const o=p.conn;p.conn=null;o.close();}
    let r;
    if(p&&p.room&&rooms.includes(p.room)&&p.room.players.has(p.id)){r=p.room;p.conn=c;p.dc=0;c.p=p;}
    else{r=getRoom(mode);p={id:++pid,uid:u.uid,name:u.username,ch:u.ch||0,conn:c,room:r,x:0,y:.12,z:0,h:0,hp:100,alive:r.phase!=='live',k:0,d:0,lf:0,lp:Date.now(),gl:[],lg:0,dc:0,team:'',mode};
      p.team=MODES[mode].teams?(([...r.players.values()].filter(q=>q.team==='A').length<=[...r.players.values()].filter(q=>q.team==='B').length)?'A':'B'):String(p.id);
      r.players.set(p.id,p);byUidP.set(u.uid,p);c.p=p;}
    c.send({t:'welcome',id:p.id,mode:r.mode,team:p.team,phase:r.phase,scores:r.scores,round:r.round});
    c.send(spawn(r,p));if(!p.alive)c.send({t:'dead',msg:'Round in progress. You join the next round.'});
    c.send({t:'walls',list:r.walls.map(w=>({id:w.id,cx:w.cx,cz:w.cz,w:w.w,d:w.d,ry:w.ry}))});roster(r);return;}
  const p=c.p;if(!p||!p.conn||p.conn!==c)return;const r=p.room;
  if(m.t==='pos'){if(!p.alive||!fin(m.x,m.y,m.z,m.h))return;const n=Date.now(),dt=Math.max(.03,Math.min(1,(n-p.lp)/1000));
    if(Math.hypot(m.x-p.x,m.z-p.z)>11*dt+1.2||Math.abs(m.x)>LIM+3||Math.abs(m.z)>LIM+3){c.send({t:'fix',x:p.x,y:p.y,z:p.z});return;}
    p.lp=n;p.x=m.x;p.z=m.z;p.y=Math.max(0,Math.min(25,m.y));p.h=m.h;return;}
  if(m.t==='fire'){fire(r,p,m);return;}
  if(m.t==='gloo'){const n=Date.now();if(!p.alive||r.phase==='over'||n-p.lg<500||!fin(m.cx,m.cz))return;
    const ry=m.ry===0?0:Math.PI/2,w=ry?.4:3.2,d=ry?3.2:.4;if(Math.abs(m.cx)>LIM||Math.abs(m.cz)>LIM||Math.hypot(m.cx-p.x,m.cz-p.z)>6)return;
    for(const o of r.walls)if(!(m.cx+w/2<=o.cx-o.w/2||m.cx-w/2>=o.cx+o.w/2||m.cz+d/2<=o.cz-o.d/2||m.cz-d/2>=o.cz+o.d/2)){c.send({t:'status',msg:'Cannot place Gloo Wall here'});return;}
    p.lg=n;const g={id:++r.wid,cx:m.cx,cz:m.cz,w,d,ry,hp:160,own:p.id};r.walls.push(g);p.gl.push(g.id);
    bc(r,{t:'gloo',id:g.id,cx:g.cx,cz:g.cz,w,d,ry});
    while(p.gl.length>MAXG){rmWall(r,p.gl.shift());}return;}}
function rmWall(r,id){const i=r.walls.findIndex(w=>w.id===id);if(i<0)return;r.walls.splice(i,1);bc(r,{t:'gloo_rm',id});}
function fire(r,p,m){
  if(!p.alive||r.phase!=='live')return;const w=WP[m.w|0];if(!w||!Array.isArray(m.o)||!Array.isArray(m.ds))return;
  const n=Date.now();if(n-p.lf<w.rate*800)return;p.lf=n;const o=m.o;if(!fin(o[0],o[1],o[2])||Math.hypot(o[0]-p.x,o[2]-p.z)>9)return;
  const s0=Math.max(0,Math.min(8,+m.s||0));
  for(const dd of m.ds.slice(0,w.pel)){if(!Array.isArray(dd)||!fin(dd[0],dd[1],dd[2]))continue;const L=Math.hypot(dd[0],dd[1],dd[2])||1,d=[dd[0]/L,dd[1]/L,dd[2]/L];
    let best=w.rng,hit=null,head=false;
    for(const q of r.players.values()){if(q===p||!q.alive||(MODES[r.mode].teams&&q.team===p.team))continue;
      const cx=q.x-o[0],cy=q.y+1-o[1],cz=q.z-o[2],t=cx*d[0]+cy*d[1]+cz*d[2];if(t<s0||t>best)continue;
      const px=o[0]+d[0]*t-q.x,py=o[1]+d[1]*t-q.y,pz=o[2]+d[2]*t-q.z;
      if(px*px+pz*pz<.36&&py>0&&py<2.2){best=t;hit=q;head=py>1.65;}}
    let wall=null;for(let t=s0;t<best;t+=.5){const x=o[0]+d[0]*t,y=o[1]+d[1]*t,z=o[2]+d[2]*t;if(y<0||y>2.2)continue;
      for(const g of r.walls)if(x>g.cx-g.w/2&&x<g.cx+g.w/2&&z>g.cz-g.d/2&&z<g.cz+g.d/2){wall=g;break;}if(wall){best=t;hit=null;break;}}
    if(wall){wall.hp-=w.dmg;if(wall.hp<=0){const ow=r.players.get(wall.own);if(ow)ow.gl=ow.gl.filter(i=>i!==wall.id);rmWall(r,wall.id);}}
    else if(hit){const dm=Math.round(w.dmg*(head?1.6:1));hit.hp-=dm;p.conn&&p.conn.send({t:'hit',id:hit.id,dmg:dm,hs:head?1:0});hit.conn&&hit.conn.send({t:'you',hp:Math.max(0,hit.hp)});
      if(hit.hp<=0){hit.alive=false;hit.d++;p.k++;bc(r,{t:'kill',a:p.id,v:hit.id,w:m.w|0});roster(r);}}}}
function startRound(r){r.round++;r.phase='live';for(const g of r.walls);r.walls=[];for(const q of r.players.values())q.gl=[];bc(r,{t:'gloo_clear'});
  for(const q of r.players.values()){q.alive=true;q.dc&&0;const s=spawn(r,q);q.conn&&q.conn.send(s);}
  bc(r,{t:'round',phase:'live',msg:r.mode==='cs'?'Round '+r.round+' - FIGHT!':'Match started - last survivor wins!',scores:r.scores,round:r.round});roster(r);}
function checkEnd(r){const al=[...r.players.values()].filter(q=>q.alive),teams=new Set(al.map(q=>q.team));if(teams.size>1)return;
  const win=[...teams][0];
  if(r.mode==='cs'){if(win)r.scores[win]++;if(r.scores.A>=CS_WIN||r.scores.B>=CS_WIN)return over(r,win);
    r.phase='between';r.t=Date.now()+4000;bc(r,{t:'round',phase:'between',msg:(win?'Team '+win:'Nobody')+' wins the round',scores:r.scores});}
  else over(r,win);}
function over(r,win){r.phase='over';r.t=Date.now()+10000;
  const board=[...r.players.values()].map(q=>({name:q.name,k:q.k,d:q.d,team:q.team})).sort((a,b)=>b.k-a.k);
  const wn=r.mode==='cs'?'Team '+win:(r.players.get(+win)||{}).name||'Nobody';
  for(const q of r.players.values()){const u=byUid(q.uid);if(!u)continue;const won=q.team===win,gain=20+q.k*25+(won?100:0);
    u.xp=(u.xp||0)+gain;u.stats=u.stats||{matches:0,wins:0,kills:0};u.stats.matches++;u.stats.kills+=q.k;if(won)u.stats.wins++;
    q.conn&&q.conn.send({t:'over',winner:wn,won,board,xp:gain,total:u.xp});}save();}
function tickRoom(r){const n=Date.now();
  for(const q of [...r.players.values()])if(!q.conn&&n-q.dc>30000){r.players.delete(q.id);byUidP.delete(q.uid);roster(r);}
  const act=[...r.players.values()].filter(q=>q.conn).length,M=MODES[r.mode];
  if(r.phase==='wait'){if(act>=M.min){r.phase='count';r.t=n+6000;}else if(n-r.st>2000){r.st=n;bc(r,{t:'status',msg:'Waiting for real players: '+act+'/'+M.min}); }}
  else if(r.phase==='count'){if(act<M.min)r.phase='wait';else if(n>=r.t)startRound(r);else if(n-r.st>900){r.st=n;bc(r,{t:'status',msg:'Match starts in '+Math.ceil((r.t-n)/1000)+'s'});}}
  else if(r.phase==='between'){if(n>=r.t)startRound(r);}
  else if(r.phase==='over'){if(n>=r.t){r.scores={A:0,B:0};r.round=0;r.phase='wait';for(const q of r.players.values()){q.k=q.d=0;q.alive=true;q.conn&&q.conn.send(spawn(r,q));}bc(r,{t:'round',phase:'wait',msg:'New match soon',scores:r.scores});roster(r);}}
  else if(r.phase==='live')checkEnd(r);
  bc(r,{t:'state',ph:r.phase,p:[...r.players.values()].map(q=>[q.id,+q.x.toFixed(2),+q.y.toFixed(2),+q.z.toFixed(2),+(+q.h).toFixed(2),Math.max(0,q.hp)|0,q.alive?1:0])});}
setInterval(()=>{for(let i=rooms.length-1;i>=0;i--){const r=rooms[i];if(!r.players.size){rooms.splice(i,1);continue;}tickRoom(r);}},100);
function onClose(c){const p=c.p;if(!p||p.conn!==c)return;p.conn=null;p.dc=Date.now();}
server.listen(PORT,'0.0.0.0',()=>console.log('WAR ZONE INDIA server on port '+PORT));
