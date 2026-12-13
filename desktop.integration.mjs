import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gateway } from './server.mjs';
import { credentials, secret } from './access.mjs';
import { issueInvite } from './accounts.mjs';
import { gatewayUrl } from './connector.mjs';

const root=mkdtempSync(join(tmpdir(),'connector-integration-'));
const servers=[];
const start=async s=>{
  servers.push(s);
  s.listen(0,'127.0.0.1');
  await once(s,'listening');
  return 'http://127.0.0.1:'+s.address().port;
};
async function run(args) {
  const child=spawn('dotnet',args,{windowsHide:true,stdio:'inherit',env:{...process.env,LOCALAPPDATA:root}});
  const [code]=await once(child,'close');
  if (code!==0) throw Error('Desktop integration failed');
}
try {
  const dir=join(root,'fixture'),bin=join(root,'bin');
  const base=await start(gateway({dir,hold:100}));
  const {link,code,until}=issueInvite(credentials(dir));
  const admin=secret();
  credentials(dir).grant('admin',admin);
  const url=gatewayUrl+'/account/#join='+link;
  writeFileSync(join(root,'invite.shoggoth'),JSON.stringify({version:1,url,code,until}));
  writeFileSync(join(root,'legacy.shoggoth'),url);
  const engines=[];
  const unexpectedRequests=[];
  for (const i of [0,1]) {
    engines.push(await start(createServer((req,res)=>{
      if (req.method!=='GET') unexpectedRequests.push([req.method,req.url]);
      if(req.headers.authorization!=='Bearer engine-'+i) return res.writeHead(401).end();
      if(req.url!=='/v1/models') return res.writeHead(404).end();
      res.end(JSON.stringify({data:[{id:'model-'+i,context_length:32768,owned_by:i===0?'basalt':'llamacpp'}]}));
    })));
  }
  await run(['build','DesktopTests/DesktopTests.csproj','-c','Release','-o',bin,'-v','quiet']);
  mkdirSync(join(bin,'runtime'));
  copyFileSync(process.execPath,join(bin,'runtime','node.exe'));
  for(const name of ['profiles','chat','providers','metadata']) copyFileSync(name+'.mjs',join(bin,name+'.mjs'));
  const connector=readFileSync('connector.mjs','utf8').replace(gatewayUrl,base);
  if (connector.includes(gatewayUrl)) throw Error('Не удалось изолировать тестовый коннектор');
  writeFileSync(join(bin,'connector.mjs'),connector);
  await run([join(bin,'DesktopTests.dll'),base+'/',root,...engines,admin]);
  if (unexpectedRequests.length) throw Error('Unexpected engine requests: '+JSON.stringify(unexpectedRequests));
} finally {
  for(const s of servers){s.closeAllConnections();s.close();}
  rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:200});
}
