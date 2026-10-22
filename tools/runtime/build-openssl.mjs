import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync,cpSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('./',import.meta.url)),spec=JSON.parse(readFileSync(join(root,'vendor/versions.json'),'utf8')).openssl
const cache=join(root,'.build/openssl'),run=(command,args,options={})=>{const r=spawnSync(command,args,{stdio:'inherit',...options});if(r.error)throw r.error;if(r.status!==0)throw new Error(`${command} exited ${r.status??r.signal}`);return r.stdout;}
const hash=bytes=>createHash('sha256').update(bytes).digest('hex'),zig=run('zig',['version'],{encoding:'utf8',stdio:'pipe'})
const fingerprint=hash(spec.sha256+zig+readFileSync(fileURLToPath(import.meta.url))),marker=join(cache,'ready'),libraries=['libssl.a','libcrypto.a']
if(existsSync(marker)&&readFileSync(marker,'utf8')===fingerprint&&libraries.every(name=>existsSync(join(cache,name))))process.exit(0)
mkdirSync(cache,{recursive:true})
const archive=join(cache,`openssl-${spec.version}.tar.gz`)
if(!existsSync(archive)){const response=await fetch(spec.source);if(!response.ok)throw new Error(`OpenSSL download failed: ${response.status}`);const bytes=Buffer.from(await response.arrayBuffer());if(hash(bytes)!==spec.sha256)throw new Error('OpenSSL source checksum mismatch');writeFileSync(archive+'.tmp',bytes);renameSync(archive+'.tmp',archive);}
if(hash(readFileSync(archive))!==spec.sha256)throw new Error('Cached OpenSSL source checksum mismatch')
const upstream=join(cache,`source-${spec.sha256.slice(0,12)}`),source=join(upstream,`openssl-${spec.version}`),build=join(cache,`build-${fingerprint.slice(0,12)}`)
if(!existsSync(join(source,'Configure'))){mkdirSync(upstream,{recursive:true});run('tar',['-xzf',archive,'-C',upstream,'--no-same-owner']);}
mkdirSync(build,{recursive:true})
const env={...process.env,CC:`${join(root,'../zigcc')} -target x86_64-linux-musl`,AR:'zig ar',RANLIB:'zig ranlib'}
if(!existsSync(join(build,'Makefile')))run('perl',[join(source,'Configure'),'linux-x86_64','no-shared','no-module','no-dso','no-tests','no-apps','no-docs','-fPIC',`--prefix=${join(cache,'install')}`,'--libdir=lib'],{cwd:build,env})
run('make',['-j8','build_libs'],{cwd:build,env})
mkdirSync(join(cache,'include'),{recursive:true});cpSync(join(source,'include/openssl'),join(cache,'include/openssl'),{recursive:true});cpSync(join(build,'include/openssl'),join(cache,'include/openssl'),{recursive:true})
for(const name of libraries){copyFileSync(join(build,name),join(cache,name+'.tmp'));renameSync(join(cache,name+'.tmp'),join(cache,name));}
mkdirSync(join(root,'vendor/openssl'),{recursive:true});copyFileSync(join(source,'LICENSE.txt'),join(root,'vendor/openssl/LICENSE.txt'))
writeFileSync(marker+'.tmp',fingerprint);renameSync(marker+'.tmp',marker);console.log(`Built static OpenSSL ${spec.version}`)
