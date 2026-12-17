import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { Denied, requireThat, lifetime } from './state.mjs';

const assets = new Map([['/','index.html'],['/app.js','app.js'],['/style.css','style.css']].map(([path,name],i)=>
  [path, { body: readFileSync(new URL('./public/'+name,import.meta.url)), type:['text/html','text/javascript','text/css'][i] }]));
const security = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
  'Cross-Origin-Opener-Policy':'same-origin', 'Cross-Origin-Resource-Policy':'same-origin',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
  'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
};
const cookie = (key,value,seconds) =>
  '__Host-'+key+'='+value+'; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age='+seconds;
function getCookie(req,key) {
  const name='__Host-'+key+'=';
  const parts=(req.headers.cookie || '').split(/;\s*/).filter(item=>item.startsWith(name));
  return parts.length===1 ? parts[0].slice(name.length) : '';
}
async function json(req) {
  requireThat(req.headers['content-type']==='application/json');
  const buffers=[];
  let size=0;
  for await (const b of req) {
    size+=b.length;
    requireThat(size<=24000);
    buffers.push(b);
  }
  let body;
  try { body=JSON.parse(Buffer.concat(buffers).toString()); } catch { throw new Denied(); }
  requireThat(body && typeof body==='object' && !Array.isArray(body));
  return body;
}
async function verify(fn,options) {
  try {
    const result=await fn(options);
    requireThat(result.verified);
    return result;
  } catch { throw new Denied(); }
}

export function createPortal({origin,state,reports}) {
  const url=new URL(origin),rpID=url.hostname;
  requireThat(url.protocol==='https:' && url.origin===origin);
  // Single instance, global backstop independent of any client-supplied IP.
  // Apply per-IP limits at the private proxy as well.
  let bucket=0,authCount=0,apiCount=0;
  let alertWindow=-1,denials=0;
  // Emit bounded, redacted signals for the private monitoring service.
  function alert(event) {
    const minute=Math.floor(Date.now()/60000);
    if (alertWindow!==minute) { alertWindow=minute; denials=0; }
    if (event==='denied' && ![1,5,20,100].includes(++denials)) return;
    console.error(JSON.stringify({source:'collabo-platform',event,time:Date.now(),denials}));
  }
  const app=createServer({ maxHeaderSize:16384,requestTimeout:10000,headersTimeout:7000 },async(req,res)=>{
    res.sendDate=true;
    for (const [k,v] of Object.entries(security)) res.setHeader(k,v);
    const respond=(code,body)=> {
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(body));
    };
    const path=req.url;
    const auth=['/enrol/start','/enrol/finish','/login/start','/login/finish'].includes(path);
    try {
      requireThat(req.headers.host===url.host && !req.headers.authorization);
      if (req.method==='GET' && assets.has(path)) {
        const file=assets.get(path);
        res.writeHead(200,{'Content-Type':file.type+'; charset=utf-8'});
        return res.end(file.body);
      }
      // Same-origin POSTs only. No cross-origin exceptions or bearer fallback.
      requireThat(req.method==='POST' && req.headers.origin===origin &&
        req.headers['sec-fetch-site']==='same-origin' && req.headers['x-platform']==='1');
      const minute=Math.floor(Date.now()/60000);
      if (bucket!==minute) { authCount=0; apiCount=0; bucket=minute; }
      if ((auth && ++authCount>60) || (!auth && path!=='/logout' && ++apiCount>300)) {
        if ((auth && authCount===61) || (!auth && apiCount===301)) alert('rate-limit');
        return respond(429,{error:'slow-down'});
      }
      const data=await json(req);
      const secret=getCookie(req,'staff');
      if (path==='/logout') {
        state.logout(secret);
        res.setHeader('Set-Cookie',[cookie('staff','',0),cookie('ceremony','',0)]);
        res.setHeader('Clear-Site-Data','"cache", "storage"');
        return respond(200,{ok:true});
      }
      if (auth) {
        const register=path.startsWith('/enrol/');
        if (path.endsWith('/start')) {
          const invite=register?state.invited(data.invite):null;
          const options=register ? await generateRegistrationOptions({
            rpID, rpName:'Collabo Platform', userName:invite.label,
            userID:Buffer.from(invite.handle,'base64url'), attestationType:'none',
            authenticatorSelection:{residentKey:'required',userVerification:'required'},
            supportedAlgorithmIDs:[-7,-257],timeout:90000,
          }):await generateAuthenticationOptions({rpID,userVerification:'required',timeout:90000});
          res.setHeader('Set-Cookie',cookie('ceremony',state.challenge(options.challenge, invite?.handle),120));
          return respond(200,options);
        }
        const pending=state.consume(getCookie(req,'ceremony'),register);
        const opts={response:data.credential,expectedChallenge:pending.challenge,expectedOrigin:origin,
          expectedRPID:rpID,requireUserVerification:true};
        requireThat(opts.response && typeof opts.response.id==='string');
        const clear=cookie('ceremony','',0);
        res.setHeader('Set-Cookie',clear);
        if (register) {
          const {registrationInfo}=await verify(verifyRegistrationResponse,{...opts,requireUserPresence:true,supportedAlgorithmIDs:[-7,-257]});
          requireThat(registrationInfo.userVerified);
          return respond(200,{fingerprint:state.enrol(pending.handle,registrationInfo.credential)});
        }
        const user=state.active(opts.response.id);
        requireThat(opts.response.response?.userHandle===user.handle);
        const {authenticationInfo}=await verify(verifyAuthenticationResponse,{
          ...opts,credential:{id:user.credential,publicKey:user.public_key,counter:user.counter},
        });
        requireThat(authenticationInfo.userVerified);
        const issued=state.login(user,authenticationInfo.newCounter,pending.generation);
        res.setHeader('Set-Cookie',[clear,cookie('staff',issued,lifetime/1000)]);
        return respond(200,{ok:true});
      }
      const viewer=state.session(secret);
      if (path==='/review/start' || path==='/review') {
        const {id,flag,version,credential}=data;
        requireThat(viewer.role==='owner' && typeof id==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id));
        requireThat(['clear','check-billing','check-setup'].includes(flag) &&
          Number.isSafeInteger(version) && version>=0);
        const intent=JSON.stringify(['review',id,flag,version]);
        if (path==='/review/start') {
          const options=await generateAuthenticationOptions({rpID,userVerification:'required',timeout:60000});
          const key=state.startReview(secret,intent,options.challenge);
          options.allowCredentials=[{type:'public-key',id:key}];
          return respond(200,options);
        }
        const {user,challenge}=state.consumeReview(secret,intent);
        requireThat(credential?.id===user.credential);
        const {authenticationInfo}=await verify(verifyAuthenticationResponse,{
          response:credential,expectedChallenge:challenge,expectedOrigin:origin,
          expectedRPID:rpID,requireUserVerification:true,
          credential:{id:user.credential,publicKey:user.public_key,counter:user.counter},
        });
        requireThat(authenticationInfo.userVerified && await reports.exists(id));
        state.review(secret,id,flag,version,user,authenticationInfo.newCounter);
        return respond(200,{ok:true});
      }
      const page=path.slice(1);
      const staff=state.read(secret,page);
      let result;
      switch(page) {
        case 'dashboard': result=await reports.dashboard(); break;
        case 'directory':
          result=await reports.directory(data);
          for (const row of result.items) row.review=state.reviewFor(row.id);
          break;
        case 'usage': result=await reports.usage(data); break;
        case 'audit': result=state.logs(); break;
        default: throw new Denied();
      }
      state.session(secret); // re-check after asynchronous reporting
      return respond(200,{staff,result});
    } catch (error) {
      if (error instanceof Denied) {
        alert('denied');
        if (auth && authCount<=60 && req.headers.origin===origin && req.method==='POST') {
          try { state.record('anonymous','denied'+path); } catch { /* continue to deny */ }
        }
        return respond(403,{error:'denied'});
      }
      return respond(503,{error:'temporarily-unavailable'});
    }
  });
  app.maxConnections=100;
  return app;
}
