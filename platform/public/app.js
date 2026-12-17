'use strict';
const $ = id => document.getElementById(id);
const node = (name,text) => {
  const element=document.createElement(name);
  if (text!=null) element.textContent=String(text);
  return element;
};
function button(title,action) {
  const b=node('button',title);
  b.onclick=action;
  return b;
}
const content=$('content');
let epoch=0, timer, deadline=0, current='dashboard';
const format = n=>Number(n).toLocaleString('en-IN');
const date = value=>value ? new Date(value).toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata'}) : '—';
const money = value=>value===null || !Number.isSafeInteger(Number(value)) ? '—' :
  (Number(value)/100).toLocaleString('en-IN',{style:'currency',currency:'INR'});
const range=new Date();
let period=new Date(Date.UTC(range.getUTCFullYear(),range.getUTCMonth()-1,1)).toISOString().slice(0,7);
let page=1, search='';
async function request(path,data={}) {
  const r=await fetch('/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Platform':'1'},
    credentials:'same-origin',mode:'same-origin',cache:'no-store',redirect:'error',body:JSON.stringify(data)});
  if (!r.ok) throw Error(r.status===403?'Access denied or expired. Sign in with an approved passkey.':
    r.status===429?'Please wait a minute before trying again.':'Data unavailable. Try again later.');
  return r.json();
}
function clear(message='') {
  epoch++;clearTimeout(timer);deadline=0;current='dashboard';page=1;search='';
  content.replaceChildren();$('who').textContent='';$('invite').value='';
  $('console').hidden=true;$('login').hidden=false;$('notice').textContent=message;
}
async function ceremony(enrol) {
  $('enter').disabled=$('enrol').disabled=true;
  $('notice').textContent='Waiting for device verification…';
  try {
    if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON || !PublicKeyCredential.parseRequestOptionsFromJSON)
      throw Error('Open the staff site in a current browser that supports passkeys.');
    const path=enrol?'enrol':'login',invite=$('invite').value.trim();
    $('invite').value='';
    const opts=await request(path+'/start',enrol?{invite}:{});
    const credential=enrol
      ?await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(opts)})
      :await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(opts)});
    const response=await request(path+'/finish',{credential:credential.toJSON()});
    if (enrol) {
      $('notice').textContent='Pending approval. Compare this fingerprint with your trusted operator before approval. '+response.fingerprint;
    } else await show('dashboard');
  } catch (err) {
    $('notice').textContent=err.name==='Error'?err.message:'Passkey verification could not finish. Please try again.';
  } finally { $('enter').disabled=$('enrol').disabled=false; }
}
function grid(headers,rows) {
  const wrapper=node('div'),table=node('table'),head=node('tr');
  wrapper.className='table';
  for(const name of headers) head.append(node('th',name));
  table.append(head);
  for (const cells of rows) {
    const tr=node('tr');
    for(const value of cells) {
      const cell=node('td');
      if (value instanceof Node) cell.append(value);
      else cell.textContent=String(value ?? '—');
      tr.append(cell);
    }
    table.append(tr);
  }
  wrapper.append(rows.length?table:node('p','No matching records.'));
  content.append(wrapper);
}
function cards(list) {
  const area=node('div');area.className='cards';
  for (const [k,v] of list) {
    const card=node('article',k);
    card.append(node('strong',format(v||0))); area.append(card);
  }
  content.append(area);
}
function dashboard(r,staff) {
  content.append(node('h1','Platform overview'),node('p','Current workspace records, including personal and internal accounts. Active status alone does not confirm collection.'));
  cards([['Open workspaces',r.workspaces],['Active subscriptions',r.active],['Payment attention',r.attention],['Setup incomplete',r.setup],
    ['WhatsApp connected',r.whatsapp],['Shopify connected',r.shopify],['Active memberships',r.seats],['No active owner',r.missing_owner]]);
  if (staff.role!=='support') {
    content.append(node('h2','Active monthly INR subscriptions'));
    grid(['Basic','Growth','Other active subscriptions'],[[r.basic,r.growth,r.active-r.basic-r.growth]]);
    content.append(node('p','Recurring revenue and bank settlements await reconciliation. Customer store sales are excluded.'));
  }
  content.append(button('Review subaccounts',()=>show('directory')));
}
function directory(r,staff) {
  content.append(node('h1','Subaccounts'),node('p','Search by workspace name or exact ID. Flags are internal reminders. Confirm each change with your passkey.'));
  const input=node('input'),row=node('div');
  input.type='search';input.maxLength=80;input.value=search;input.placeholder='Workspace name or ID';input.ariaLabel='Search workspaces';
  const go=()=>{search=input.value.trim();page=1;show('directory')};
  input.onkeydown=e=>{if(e.key==='Enter')go()};
  row.className='row';row.append(input,button('Search',go));content.append(row);
  grid(['Workspace','Plan','Subscription','Next period end','Onboarding','Owners / seats','Connections','Review flag','ID'],
    r.items.map(a=>{
      const flags={'clear':'Clear','check-billing':'Check billing','check-setup':'Check setup'};
      const choice=a.review?.flag||'clear';
      let control=flags[choice];
      if (staff.role==='owner') {
        control=node('select');control.ariaLabel='Review '+a.name;
        for(const [value,label] of Object.entries(flags)) control.add(new Option(label,value,false,choice===value));
        control.onchange=async()=>{
          const seq=epoch;
          control.disabled=true;
          try {
            const intent={id:a.id,flag:control.value,version:a.review?.version||0};
            const options=await request('review/start',intent);
            if(seq!==epoch)return;
            const assertion=await navigator.credentials.get({
              publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options),
            });
            if(seq!==epoch)return;
            await request('review',{...intent,credential:assertion.toJSON()});
            if (seq===epoch) await show('directory');
          } catch {if (seq===epoch)clear('Could not confirm that change. Sign in and check the current flag.')}
        };
      }
      return [a.name,a.plan,a.status||'No subscription',date(a.renewal),a.onboarding,a.owners+' / '+a.seats,
        [a.whatsapp?'WhatsApp':'',a.shopify?'Shopify':''].filter(Boolean).join(', ')||'—',control,a.id];
    }));
  const pages=node('div');pages.className='row';
  if(page>1)pages.append(button('Previous',()=>{page--;show('directory')}));
  pages.append(node('span','Page '+page));
  if(r.more)pages.append(button('Next',()=>{page++;show('directory')}));
  content.append(pages);
}
function usage(rows) {
  content.append(node('h1','Usage & GST'),node('p','INR usage charges only, grouped by UTC service month. Base plans, merchant invoices and bank settlements are excluded.'));
  const input=node('input');input.type='month';input.value=period;input.ariaLabel='Usage month';
  input.onchange=()=>{if(/^20\d\d-\d\d$/.test(input.value)){period=input.value;show('usage')}};
  content.append(input);
  grid(['Usage status','Bills','Before tax','GST recorded','Gross','Incomplete'],rows.map(r=>[
    r.status,r.bills,...[r.subtotal,r.tax,r.total].map(n=>r.incomplete?'Review':money(n)),r.incomplete]));
  content.append(node('p','Only PAID indicates recorded payment. ADDED and LINK_SENT are outstanding. These figures are for review only. Subscription tax invoices and filing remain disabled.'));
}
function audit(rows) {
  content.append(node('h1','Staff activity'),node('p','Last 100 console events · India time'));
  grid(['Time','Staff device','Action','Subject'],rows.map(a=>[new Date(a.happened).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'}),a.actor,a.action,a.subject]));
}
async function show(key) {
  const seq=++epoch;current=key;content.replaceChildren(node('p','Loading…'));
  try {
    const {staff,result}=await request(key,key==='usage'?{period}:key==='directory'?{page,search}:{});
    if (seq!==epoch)return;
    $('who').textContent=staff.label+' · '+staff.role;
    $('login').hidden=true;$('console').hidden=false;
    const nav=document.querySelector('nav');nav.replaceChildren();
    for(const [k,title] of Object.entries({dashboard:'Overview',directory:'Subaccounts',usage:'Usage & GST',audit:'Audit'})){
      if ((k==='usage'&&staff.role==='support')||(k==='audit'&&staff.role!=='owner'))continue;
      const b=button(title,()=>show(k));if(k===key)b.setAttribute('aria-current','page');nav.append(b);
    }
    content.replaceChildren();
    ({dashboard,directory,usage,audit})[key](result,staff);
    clearTimeout(timer);deadline=staff.expires;
    timer=setTimeout(()=>clear('Session expired.'),Math.max(0,Math.min(600000,deadline-Date.now())));
  } catch(err){if(seq===epoch)clear(err.message)}
}
$('enter').onclick=()=>ceremony(false);
$('enrol').onclick=()=>ceremony(true);
$('leave').onclick=async()=>{
  clear('Signing out…');$('enter').disabled=$('enrol').disabled=true;
  try {await request('logout');clear('Signed out.')}
  catch {clear('Sign-out unconfirmed. Close the browser and have the operator revoke the session.')}
  finally {$('enter').disabled=$('enrol').disabled=false}
};
window.addEventListener('pagehide',()=>clear());
document.addEventListener('visibilitychange',()=>{
  if (deadline && document.hidden) content.replaceChildren();
  else if (deadline && !document.hidden) {
    if(Date.now()>=deadline)clear('Session expired.');
    else show(current);
  }
});
