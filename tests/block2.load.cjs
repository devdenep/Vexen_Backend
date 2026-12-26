const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function optionalRequire(name){try{return require(name);}catch{return null;}}
function normalizeTypeScript(mod){
 const candidates=[mod,mod?.default,mod?.ts,mod?.default?.default];
 return candidates.find(candidate=>candidate&&typeof candidate.transpileModule==='function')||null;
}
const rawTs=optionalRequire('typescript');
const ts=normalizeTypeScript(rawTs);
const esbuild=optionalRequire('esbuild');
if(!ts&&(!esbuild||typeof esbuild.transformSync!=='function')){
 throw new Error('Los tests de Bloque 2 necesitan TypeScript con transpileModule o esbuild. Ejecuta npm ci del workspace antes de validar.');
}
const TS_TARGET_ES2022=ts?.ScriptTarget?.ES2022??ts?.ScriptTarget?.ES2021??9;
const TS_MODULE_COMMONJS=ts?.ModuleKind?.CommonJS??1;
const TS_JSX_REACT_JSX=ts?.JsxEmit?.ReactJSX??4;
const TS_DIAGNOSTIC_ERROR=ts?.DiagnosticCategory?.Error??1;
function flattenDiagnostic(message){return typeof ts?.flattenDiagnosticMessageText==='function'?ts.flattenDiagnosticMessageText(message,'\n'):String(message);}
function transpile(source,filename){
 if(ts){
  const result=ts.transpileModule(source,{fileName:filename,compilerOptions:{target:TS_TARGET_ES2022,module:TS_MODULE_COMMONJS,jsx:TS_JSX_REACT_JSX,esModuleInterop:true},reportDiagnostics:true});
  const errors=(result.diagnostics||[]).filter(d=>d.category===TS_DIAGNOSTIC_ERROR);
  if(errors.length)throw new Error(errors.map(d=>flattenDiagnostic(d.messageText)).join('\n'));
  return result.outputText;
 }
 try{
  return esbuild.transformSync(source,{sourcefile:filename,loader:filename.endsWith('.tsx')?'tsx':'ts',format:'cjs',platform:'node',target:'es2022',jsx:'automatic',sourcemap:false,legalComments:'none'}).code;
 }catch(error){
  const details=Array.isArray(error?.errors)&&error.errors.length?error.errors.map(e=>e.text||String(e)).join('\n'):String(error?.message||error);
  throw new Error(`No se pudo transpilar ${filename}: ${details}`);
 }
}
function loadTs(filename,mocks={},cache=new Map()){
 filename=path.resolve(filename);if(cache.has(filename))return cache.get(filename).exports;
 const module={exports:{}};cache.set(filename,module);
 const source=fs.readFileSync(filename,'utf8');
 const outputText=transpile(source,filename);
 function localRequire(name){
  if(Object.hasOwn(mocks,name))return mocks[name];
  if(name.startsWith('node:'))return require(name);
  if(!name.startsWith('.'))throw new Error(`Dependencia externa no simulada: ${name} (${filename})`);
  const base=path.resolve(path.dirname(filename),name);const candidates=[base.replace(/\.js$/,'.ts'),base.replace(/\.js$/,'.tsx'),base+'.ts',base+'.tsx',base];
  const found=candidates.find(p=>fs.existsSync(p)&&fs.statSync(p).isFile());if(!found)throw new Error(`Import inexistente: ${name} (${filename})`);
  const key=path.basename(found);if(Object.hasOwn(mocks,key))return mocks[key];
  if(found.endsWith('.json'))return JSON.parse(fs.readFileSync(found,'utf8'));
  return loadTs(found,mocks,cache);
 }
 vm.runInThisContext(`(function(require,module,exports,__filename,__dirname){${outputText}\n})`,{filename})(localRequire,module,module.exports,filename,path.dirname(filename));return module.exports;
}
function fakeApp(){const routes=new Map(),hooks={};const app={routes,hooks,addHook(name,fn){hooks[name]=fn;}};for(const method of ['get','post','put','delete','patch'])app[method]=(url,...args)=>routes.set(`${method.toUpperCase()} ${url}`,args.at(-1));return app;}
function reply(){return{statusCode:200,sent:false,body:null,code(n){this.statusCode=n;return this;},send(body){this.body=body;this.sent=true;return this;}};}
function request(extra={}){return{headers:{authorization:'Bearer staff-token'},query:{},params:{},body:{},...extra};}
module.exports={loadTs,fakeApp,reply,request};
