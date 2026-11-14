import { parseArgs } from 'node:util';
import { randomBytes,createHash,randomUUID } from 'node:crypto';
import { mkdir,writeFile,unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { configuration,command } from './config.mjs';
const {values,positionals}=parseArgs({allowPositionals:true,options:{email:{type:'string'},name:{type:'string'},'init-database':{type:'boolean'}}});
try{
  const{settings,path}=await configuration(positionals[0]??'staging');
  if(values['init-database']){
    command(['node_modules/wrangler/bin/wrangler.js','d1','execute',String(settings.databaseName),'--remote','--config',path,'--file','db/schema.sql']);
    console.log(`Initialised fresh D1 database ${settings.databaseName} from db/schema.sql.`);
  }else{
    if(!values.email?.match(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)||!values.name)throw new Error('Usage: npm run bootstrap -- staging --email owner@company.com --name "Company"');
    const token=randomBytes(32).toString('base64url');const digest=createHash('sha256').update(token).digest('base64url');const org=randomUUID();const invitation=randomUUID();const time=Math.floor(Date.now()/1000);
    /** @param {string} s */
    const quote=s=>`'${s.replaceAll("'","''")}'`;
    const sql=`INSERT INTO organisations(id,name,created_at) VALUES(${quote(org)},${quote(values.name)},${time});\nINSERT INTO invitations(id,organisation_id,email,role,token_hash,created_by,expires_at) VALUES(${quote(invitation)},${quote(org)},${quote(values.email.toLowerCase())},'owner',${quote(digest)},'deployment-bootstrap',${time+604800});\n`;
    await mkdir('.data',{recursive:true});const file=resolve(`.data/bootstrap-${invitation}.sql`);await writeFile(file,sql,{mode:0o600});
    try{command(['node_modules/wrangler/bin/wrangler.js','d1','execute',String(settings.databaseName),'--remote','--config',path,'--file',file]);}finally{await unlink(file);}
    console.log(`Owner invitation (share privately with ${values.email}; no email was sent):\n${settings.appOrigin}/?invite=${token}`);
  }
}catch(e){console.error(e instanceof Error ? e.message : String(e));process.exitCode=1;}
