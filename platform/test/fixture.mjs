// Local synthetic integration test, never included in the container image.
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { openState } from '../state.mjs';
import { createPortal } from '../portal.mjs';
const dir=process.argv[2];
const state=openState(':memory:');
const reports={
  dashboard:async()=>({workspaces:1,active:1,basic:1,growth:0}),
  directory:async()=>({items:[{id:'demo1',name:'Demo brand',plan:'BASIC',status:'ACTIVE',owners:1,seats:2}],page:1}),
  exists:async id=>id==='demo1',
  usage:async()=>[{status:'PAID',bills:1,subtotal:'100000',tax:'18000',total:'118000',incomplete:0}],
};
const server=createServer({key:readFileSync(dir+'/k'),cert:readFileSync(dir+'/c')});
server.listen(0,'127.0.0.1',()=>{
  const port=server.address().port;
  const app=createPortal({origin:'https://localhost:'+port,state,reports});
  server.on('request',app.listeners('request')[0]);
  console.log(port,state.invite('local','owner'));
});
createInterface({input:process.stdin}).on('line',fp=>{state.approval('local',fp);console.log('ok')});
