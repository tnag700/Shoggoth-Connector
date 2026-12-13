import { credentials, secret } from './access.mjs';
import { issueInvite } from './accounts.mjs';
import { newFactor } from './security.mjs';
import { writeFileSync } from 'node:fs';
const dir = process.env.GATEWAY_DATA || '/data';
const keys = credentials(dir);
const [action, id] = process.argv.slice(2);
if (action === 'list') console.log(keys.list().join('\n'));
else if (action==='factor') {
  const path=dir+'/admin.totp';
  writeFileSync(path,newFactor(),{mode:0o600,flag:'wx'});
  console.log('Created '+path);
}
else if (action === 'revoke') keys.revoke(id);
else if (action === 'code') {
  const {link,code}=issueInvite(keys);
  console.log('account/#join='+link);
  console.log(code);
}
else if (['consumer', 'admin'].includes(action)) {
  const token = secret();
  const path = dir + '/' + action + '.txt';
  writeFileSync(path, token, { mode: 0o600, flag: 'wx' });
  keys.grant(action, token);
  console.log('Created ' + path);
} else throw Error('Expected list, revoke ID, code, admin, factor or consumer');
