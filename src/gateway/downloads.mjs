import {createHash,verify} from 'node:crypto';
import {createReadStream,readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {pipeline} from 'node:stream/promises';

const publicKey=readFileSync(new URL('../../packaging/signer.pem',import.meta.url));
export const archive='Shoggoth-Connector-Windows-x64.zip';
export const payload=m=>Buffer.from(['Shoggoth-Connector-Windows-x64',m.version,m.size,m.sha256].join('\n'));

export function release(dir,send,fail,key=publicKey) {
  const folder=join(dir,'release');
  let checked;
  async function check(m,path) {
    const hash=createHash('sha256');
    for await(const part of createReadStream(path)) hash.update(part);
    if(hash.digest('hex')!==m.sha256) fail(503,'invalid_release');
  }
  return async function download(res,zip,range) {
    let m;
    try {m=JSON.parse(readFileSync(join(folder,'latest.json'),'utf8'));}
    catch {fail(503,'release_unavailable');}
    if(!/^\d+\.\d+\.\d+$/.test(m.version)||!Number.isSafeInteger(m.size)||m.size<1||m.size>256*1024*1024||
      !/^[a-f0-9]{64}$/.test(m.sha256)||!verify('sha256',payload(m),key,Buffer.from(m.signature||'','base64')))
      fail(503,'invalid_release');
    const path=join(folder,m.sha256+'.zip');
    const stat=statSync(path,{throwIfNoEntry:false});
    if(!stat || stat.size!==m.size) fail(503,'release_unavailable');
    const identity=m.sha256+':'+stat.mtimeMs+':'+stat.ino;
    if(checked?.identity!==identity) checked={identity,ready:check(m,path)};
    await checked.ready;
    if(!zip) return send(res,200,{version:m.version,size:m.size,sha256:m.sha256,signature:m.signature});
    const headers={'Content-Type':'application/zip','Cache-Control':'private, no-store',
      'Content-Disposition':'attachment; filename="'+archive+'"','Accept-Ranges':'bytes',
      'X-Content-Type-Options':'nosniff','X-Accel-Buffering':'no'};
    let start=0,end=m.size-1;
    if(range!==undefined) {
      // Only a single range of the authenticated current release is available.
      const match=/^bytes=(\d*)-(\d*)$/.exec(range);
      const [,first,last]=match||[];
      start=first ? Number(first) : Math.max(0,m.size-Number(last));
      if(first && last) end=Math.min(end,Number(last));
      if(!match || (!first && !last) || !Number.isSafeInteger(start) || start>end) {
        res.writeHead(416,{'Content-Range':'bytes */'+m.size,'Cache-Control':'no-store'});
        return res.end();
      }
      headers['Content-Range']='bytes '+start+'-'+end+'/'+m.size;
    }
    res.writeHead(range===undefined ? 200 : 206,{...headers,'Content-Length':end-start+1});
    await pipeline(createReadStream(path,{start,end}),res);
  };
}
