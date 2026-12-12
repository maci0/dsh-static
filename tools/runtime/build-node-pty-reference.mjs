// Build the maintained Node-API implementation as an independent test peer, outside production packages.
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cpSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('../../',import.meta.url)),require=createRequire(join(root,'deepseek-harness/packages/subprocess/subprocess-local/package.json'))
const manifest=require.resolve('node-pty/package.json'),pkg=dirname(manifest),api=dirname(createRequire(manifest).resolve('node-addon-api/package.json')),header=join(dirname(dirname(process.execPath)),'include/node')
const destination=join(root,'tools/runtime/.build/node-pty-reference'),binding=join(destination,'build/Release/pty.node'),marker=join(destination,'ready.json')
const run=(command,args)=>{const result=spawnSync(command,args,{encoding:'utf8'});if(result.error)throw result.error;if(result.status!==0)throw new Error(result.stderr||`${command} exited ${result.status}`);return result.stdout}
const source=join(pkg,'src/unix/pty.cc'),zig=run('zig',['version']).trim(),fingerprint=createHash('sha256').update(readFileSync(source)).update(readFileSync(manifest)).update(readFileSync(join(api,'napi.h'))).update(readFileSync(join(api,'napi-inl.h'))).update(process.version).update(zig).digest('hex')
mkdirSync(join(destination,'build/Release'),{recursive:true});rmSync(join(destination,'lib'),{recursive:true,force:true});cpSync(join(pkg,'lib'),join(destination,'lib'),{recursive:true});cpSync(manifest,join(destination,'package.json'));cpSync(join(pkg,'LICENSE'),join(destination,'LICENSE'))
if(!existsSync(binding)||!existsSync(marker)||JSON.parse(readFileSync(marker)).fingerprint!==fingerprint){
 run('zig',['c++','-target','x86_64-linux-gnu','-shared','-fPIC','-std=c++17','-O2','-DNAPI_CPP_EXCEPTIONS','-I'+api,'-I'+header,source,'-o',binding,'-lutil','-pthread'])
 writeFileSync(marker,JSON.stringify({fingerprint,node:process.version,zig,nodePty:JSON.parse(readFileSync(manifest)).version,source},null,2)+'\n')
}
console.log('Built maintained node-pty Node-API reference (test only)')
