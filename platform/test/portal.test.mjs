import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openState, Denied, token } from '../state.mjs';
import { createPortal } from '../portal.mjs';

const origin='https://admin.collabo.store';
function fixture(t) {
  let time=Date.now();
  const state=openState(':memory:',()=>time);
  t.after(()=>state.close());
  const setup=(role='owner')=>{
    const code=state.invite('ops-'+role,role);
    const {handle}=state.invited(code);
    const id=token();
    const fingerprint=state.enrol(handle,{id,publicKey:Buffer.from(token()),counter:0});
    return {code,id,fingerprint,approve:()=>state.approval('ops-'+role,fingerprint)};
  };
  const login=role=>{
    const d=setup(role);
    d.approve();
    return state.login(state.active(d.id),1);
  };
  return {state,setup,login,tick:ms=>time+=ms};
}
test('one-use enrolment, approval binding, expiry and revocation',t=>{
  const {setup,state,tick}=fixture(t);
  const a=setup();
  assert.throws(()=>state.invited(a.code),Denied);
  assert.throws(()=>state.active(a.id),Denied);
  assert.throws(()=>state.approval('ops-owner','a'.repeat(32)),Denied);
  a.approve();
  const key=state.login(state.active(a.id),1);
  assert.equal(state.session(key).role,'owner');
  state.revoke('ops-owner');
  assert.throws(()=>state.session(key),Denied);
  assert.throws(()=>state.active(a.id),Denied);
  const b=setup('finance'),code=state.invite('other','support');
  tick(600000);
  assert.throws(b.approve,Denied);
  assert.throws(()=>state.invited(code),Denied);
  assert.throws(()=>state.invite('invalid','root'),Denied);
});
test('ceremonies are short-lived, single-use and bound to the correct purpose',t=>{
  const {state,tick}=fixture(t);
  const nonce=state.challenge('challenge');
  assert.equal(state.consume(nonce,false).challenge,'challenge');
  assert.throws(()=>state.consume(nonce,false),Denied);
  assert.throws(()=>state.consume(state.challenge('other'),true),Denied);
  const expired=state.challenge('test'); tick(120000);
  assert.throws(()=>state.consume(expired,false),Denied);
});
test('idle expiry, absolute expiry, new login and logout end sessions',t=>{
  const {state,login,tick}=fixture(t);
  const secret=login('support');
  tick(600000);assert.throws(()=>state.session(secret),Denied);
  const active=login('finance');
  for(let i=0;i<5;i++){tick(300000);state.read(active,'dashboard')}
  tick(300000);assert.throws(()=>state.session(active),Denied);
  const a=login('owner');
  const row=state.session(a);
  const b=state.login({...row,counter:1},2);
  assert.throws(()=>state.session(a),Denied);
  state.logout(b);
  assert.throws(()=>state.session(b),Denied);
});
test('roles and versions are enforced on the server, changes are audited',t=>{
  const {state,login}=fixture(t);
  const support=login('support'),finance=login('finance'),owner=login('owner');
  assert.throws(()=>state.read(support,'usage'),Denied);
  assert.throws(()=>state.read(finance,'audit'),Denied);
  assert.throws(()=>state.review(finance,'a','clear',0),Denied);
  assert.throws(()=>state.review(owner,'a','suspend',0),Denied);
  state.review(owner,'a','check-setup',0);
  assert.throws(()=>state.review(owner,'a','clear',0),Denied);
  assert.equal(state.reviewFor('a').version,1);
  assert.equal(state.logs()[0].actor,'ops-owner');
  assert.equal(state.logs()[0].subject,'a');
  assert.equal(state.reviewFor('b'),undefined);
});
async function http(t) {
  const ctx=fixture(t);
  const reports={dashboard:async()=>({workspaces:15}),exists:async()=>true};
  const server=createPortal({origin,state:ctx.state,reports});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>server.close());
  const send=(path,options={},data={})=>fetch('http://127.0.0.1:'+server.address().port+path,
    {method:'POST',headers:{origin,'X-Platform':'1','Sec-Fetch-Site':'same-origin','Content-Type':'application/json',...options},
    body:JSON.stringify(data)});
  return {...ctx,send,server,reports};
}
test('only the HTTPS staff origin can serve the console',async t=>{
  const {send}=await http(t);
  assert.equal((await send('/dashboard')).status,403);
  assert.throws(()=>createPortal({origin:'http://admin.collabo.store'}),Denied);
});

test('merchant sessions cannot grant access and revocation takes effect before returning data',async t=>{
  const {state,login}=fixture(t),reports={dashboard:async()=>({workspaces:15})};
  const app=createPortal({origin,state,reports});
  const processRequest=app.listeners('request')[0];
  const key=login('owner');
  const call=async(path,headers={})=>{
    const req={url:path,method:'POST',headers:{host:'admin.collabo.store',origin,
      'x-platform':'1','content-type':'application/json','sec-fetch-site':'same-origin',
      cookie:'__Host-staff='+key,...headers},async *[Symbol.asyncIterator](){yield Buffer.from('{}')}};
    const res={headers:{},setHeader(k,v){this.headers[k]=v},writeHead(code){this.code=code},end(body){this.body=JSON.parse(body)}};
    await processRequest(req,res);
    return res;
  };
  const ok=await call('/dashboard');
  assert.equal(ok.code,200);
  assert.equal(ok.body.result.workspaces,15);
  assert.equal(ok.headers['Cache-Control'],'private, no-store');
  assert.equal((await call('/dashboard',{cookie:'session=merchant'})).code,403);
  assert.equal((await call('/dashboard',{authorization:'Bearer merchant'})).code,403);
  assert.equal((await call('/dashboard',{origin:'https://app.collabo.store'})).code,403);
  assert.equal((await call('/dashboard',{'sec-fetch-site':'same-site'})).code,403);
  assert.equal((await call('/dashboard',{host:'app.collabo.store'})).code,403);
  assert.equal((await call('/dashboard',{'x-platform':''})).code,403);
  assert.equal((await call('/admin')).code,403);
  reports.dashboard=async()=>{state.revoke('ops-owner');return {workspaces:15}};
  assert.equal((await call('/dashboard')).code,403);
});
