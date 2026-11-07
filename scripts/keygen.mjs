import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { secretNames } from './config.mjs';
const environment=process.argv[2]??'staging';if(!['staging','production'].includes(environment))throw new Error('Choose staging or production');
const file=`.secrets.${environment}.json`;const values=Object.fromEntries(secretNames.map(name=>[name,'']));values.TOKEN_ENCRYPTION_KEYS=JSON.stringify({v1:randomBytes(32).toString('base64url')});
await writeFile(file,JSON.stringify(values,null,2)+'\n',{mode:0o600,flag:'wx'});console.log(`Created ${file} with a new encryption key. Fill the remaining fields locally. Existing files are never overwritten.`);
