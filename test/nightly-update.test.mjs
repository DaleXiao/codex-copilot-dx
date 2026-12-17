import test from 'node:test';
import assert from 'node:assert/strict';
import { eligiblePatch, inspectNightlyRuntimes, listActiveProcessCommands, lookupNightlyRelease, nightlyWindow, NIGHTLY_IDLE_MS, pruneNightlyRuntimes, readProcessStartTime, retainCurrentRuntime } from '../src/nightly-update.mjs';
import { prepareNightlyRelease } from '../src/nightly-update.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { runtimeReleaseTarget } from '../src/release-install.mjs';
import { privateWindowsCommand, inspectWindowsCommand } from '../src/windows-command.mjs';
import { createNightlyScheduler, switchServiceVersion } from '../src/service-supervisor.mjs';
const localDate=()=>new Date(2026,9,25,0,10);

test('nightly preparation recovers an npm policy refusal offline before touching the installed service', async t => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-nightly-fallback-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const prefix=path.join(root,'global'),target=path.join(prefix,...(process.platform==='win32'?[]:['lib']),'node_modules/codex-copilot-dx');
 fs.mkdirSync(target,{recursive:true});fs.writeFileSync(path.join(target,'old.txt'),'old runtime');
 const make=extra=>{const b=Buffer.from(JSON.stringify({name:'codex-copilot-dx',version:'1.2.999',...extra})),h=Buffer.alloc(512);h.write('package/package.json');h.write(b.length.toString(8).padStart(11,'0'),124);h[156]=48;return gzipSync(Buffer.concat([h,b,Buffer.alloc((512-b.length%512)%512),Buffer.alloc(1024)]));};
 const normal=make({}),complete=make({ccdx_runtime:{schema:1,target:runtimeReleaseTarget()},bundleDependencies:['sharp','smol-toml','ajv','@azure/msal-node-runtime']});
 const name='codex-copilot-dx-1.2.999',manifest=`${createHash('sha256').update(normal).digest('hex')}  ${name}.tgz\n${createHash('sha256').update(complete).digest('hex')}  ${name}-${runtimeReleaseTarget()}.tgz\n`;
 const calls=[],candidate=await prepareNightlyRelease({version:'1.2.999'},{environment:{prefix,target,npmCli:process.execPath},root:path.join(root,'candidate'),env:{},
  fetchImpl:async url=>new Response(url.endsWith('SHA256SUMS')?manifest:url.endsWith(`${name}.tgz`)?normal:complete),verify:async()=>{},
  execute:async(_command,args)=>{
   calls.push(args);if(calls.length===1)throw Object.assign(Error('npm failed'),{stderr:'npm error code EALLOWREMOTE\n'});
   const destination=path.join(args[args.indexOf('--prefix')+1],...(process.platform==='win32'?[]:['lib']),'node_modules/codex-copilot-dx');
   fs.mkdirSync(path.join(destination,'bin'),{recursive:true});
   fs.writeFileSync(path.join(destination,'package.json'),JSON.stringify({name:'codex-copilot-dx',version:'1.2.999',bin:{ccdx:'bin/cli.mjs'}}));
   const commands=path.dirname(path.dirname(destination));
   for(const [name,script] of [['ccdx','cli.mjs']]){
    const cli=path.join(destination,'bin',script);fs.writeFileSync(cli,'// synthetic installer fixture\n');
    fs.writeFileSync(path.join(commands,name+'.cmd'),privateWindowsCommand({node:process.execPath,cli,prefix:commands}));
   }
   return {stdout:''};}});
 t.after(()=>candidate.cleanup());assert.equal(calls.length,2);assert.equal(calls[1].includes('--offline'),true);
 assert.equal(inspectWindowsCommand({platform:'win32',packageRoot:candidate.target}).status,'ready');
 assert.equal(fs.readFileSync(path.join(target,'old.txt'),'utf8'),'old runtime');
 const transaction=await candidate.install();assert.equal(calls[2].includes('--offline'),true);transaction.rollback();
 assert.equal(fs.readFileSync(path.join(target,'old.txt'),'utf8'),'old runtime');
 assert.ok(calls.every(args=>!args.some(arg=>arg.includes('--allow-remote'))));
});

test('nightly updates select only stable, aged patch versions in the local window',()=>{
 const now=localDate().getTime(),release={version:'1.2.23',published_at:new Date(now-86400001).toISOString()};
 assert.equal(eligiblePatch('1.2.22',release,now),true);
 for(const version of ['1.2.22','1.3.0','2.0.0','1.2.23-beta','bad'])assert.equal(eligiblePatch('1.2.22',{...release,version},now),false);
 assert.equal(eligiblePatch('1.2.22',{...release,published_at:new Date(now-1000).toISOString()},now),false);
 assert.equal(nightlyWindow(new Date(2026,9,25,3,59)),true);assert.equal(nightlyWindow(new Date(2026,9,25,4)),false);
});
test('disabled scheduling does no reads; busy work and tool gaps reset the idle interval',async()=>{
 let enabled=false,clock=localDate(),reads=0,checks=0,applied=0,total=0,busy=false;const saved=[];
 const scheduler=createNightlyScheduler({enabled:()=>enabled,now:()=>clock,currentVersion:()=> '1.2.22',
  inspect:async()=>{reads++;return {busy,activity:{active:0,total}};},
  lookup:async()=>{checks++;return {version:'1.2.23',published_at:new Date(clock-90000000).toISOString()};},
  prepare:async()=>({cleanup(){}}),apply:async()=>{applied++;},persist:value=>saved.push(value),
 });
 await scheduler.tick();assert.equal(reads,0);enabled=true;await scheduler.tick();
 total++;for(let i=0;i<10;i++){clock=new Date(+clock+60000);await scheduler.tick();}assert.equal(checks,0);
 busy=true;clock=new Date(+clock+60000);await scheduler.tick();assert.equal(checks,0);
 busy=false;for(let i=0;i<10;i++){clock=new Date(+clock+60000);await scheduler.tick();}assert.equal(checks,1);assert.equal(applied,1);
 await scheduler.tick();assert.equal(checks,1);assert.equal(saved.length,1);await scheduler.close();
});
test('work arriving during candidate preparation discards it without switching',async()=>{
 let clock=localDate(),total=0,cleaned=0;
 const scheduler=createNightlyScheduler({enabled:()=>true,now:()=>clock,currentVersion:()=> '1.2.22',inspect:async()=>({busy:false,activity:{active:0,total}}),
  lookup:async()=>({version:'1.2.23',published_at:new Date(clock-90000000).toISOString()}),prepare:async()=>{total++;return {cleanup(){cleaned++;}};},apply:async()=>assert.fail('must defer')});
 await scheduler.tick();for(let i=0;i<10;i++){clock=new Date(+clock+60000);await scheduler.tick();}assert.equal(cleaned,1);await scheduler.close();
});
function transactionFixture(failure=false){
 const events=[],business=[{id:'codex',models:[['github','gpt-probe']],default_model:'stable-route'}];
 const baseline={version:'1.2.22',fingerprint:'same',business,busy:false,activity:{active:0,total:7}};
 const state={version:1,history:'synthetic'};
 const old={call:async action=>{events.push('old:'+action);return {...baseline,...(action==='quiesce'?{state}:{})};},stop:async()=>events.push('old:stop')};
 const candidate={version:'1.2.23',target:'candidate',cleanup(){events.push('candidate:clean');},install:async()=>{events.push('install');return {commit(){events.push('commit');},rollback(){events.push('rollback');}};}};
 const current={target:'old',cleanup(){events.push('old:clean');}};
 const launch=(target,options)=>{events.push('launch:'+target);assert.equal(options.warm,true);assert.equal(options.preserve,true);return {
  ready:Promise.resolve({...baseline,version:'1.2.23'}),
  call:async (action,value)=>{events.push(target+':'+action);if(action==='import')assert.equal(value,state);if(failure&&action==='promote')throw Error('promotion failed');return {...baseline,version:'1.2.23'};},stop:async()=>events.push(target+':stop')};};
 return {events,worker:old,candidate,current,launch,baseline};
}
test('version transaction preserves business state, commits only after startup acknowledgement',async()=>{
 const f=transactionFixture();const value=await switchServiceVersion(f);assert.equal(value.version,'1.2.23');
 assert.deepEqual(f.events,['old:inspect','launch:candidate','install','old:quiesce','candidate:import','old:release','candidate:promote','candidate:commit','commit','old:stop','old:clean']);
});
test('failed promotion restores installation and resumes the original running instance',async()=>{
 const f=transactionFixture(true);await assert.rejects(switchServiceVersion(f),error=>Boolean(error.restoredWorker));
 assert.deepEqual(f.events,['old:inspect','launch:candidate','install','old:quiesce','candidate:import','old:release','candidate:promote','candidate:stop','rollback','old:resume','candidate:clean']);
});
test('a deliberate stop never resurrects either runtime',async()=>{
 const f=transactionFixture();let stopped=false;f.candidate.install=async()=>{stopped=true;return {commit(){assert.fail();},rollback(){f.events.push('rollback');}};};
 await assert.rejects(switchServiceVersion({...f,stopped:()=>stopped}));assert.equal(f.events.includes('old:stop'),false);
});

test('wake from sleep requires a newly observed idle interval before updating',async()=>{
 let clock=localDate(),checks=0;
 const scheduler=createNightlyScheduler({enabled:()=>true,now:()=>clock,currentVersion:()=> '1.2.22',inspect:async()=>({busy:false,activity:{active:0,total:0}}),lookup:async()=>{checks++;return {version:'1.2.22'};},prepare:async()=>assert.fail(),apply:async()=>assert.fail()});
 await scheduler.tick();clock=new Date(+clock+3600000);await scheduler.tick();assert.equal(checks,0);
 for(let i=0;i<10;i++){clock=new Date(+clock+60000);await scheduler.tick();}assert.equal(checks,1);await scheduler.close();
});

for(const fails of [false,true])test(`foreground supervisor keeps control after ${fails?'rollback':'a version switch'} and stops without respawning`,{timeout:5000},async t=>{
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const {EventEmitter}=await import('node:events');const {runServiceSupervisor}=await import('../src/service-supervisor.mjs');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-supervisor-unit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const before=path.join(root,'old'),globalTarget=path.join(root,'global');for(const dir of [before,globalTarget]){fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({version:'1.2.22'}));}
 const env={XDG_CONFIG_HOME:path.join(root,'config')};const {writeNightlyUpdatePreference}=await import('../src/user-settings.mjs');writeNightlyUpdatePreference(true,{env});
 const processObj=new EventEmitter(),workers=[],business=[{id:'codex',models:[['github','gpt-probe']]}];let clock=localDate(),tick,phase,cleaned=0;
 const launch=(target,options)=>{
  let finish,closed=false;const exited=new Promise(resolve=>{finish=resolve;});
  const data={version:target===before?'1.2.22':'1.2.23',fingerprint:'same',business,busy:false,activity:{active:0,total:0}};
  const worker={ready:fails&&target!==before?Promise.reject(Error('startup failed')):Promise.resolve(data),exited,
   call:async action=>({...data,...(action==='quiesce'?{state:{synthetic:true}}:{})}),
   status:value=>{phase=value.phase;},notice(){},stop:async()=>{if(!closed){closed=true;finish({code:0});}},options,target};
  Object.defineProperty(worker,'stopped',{get:()=>closed});workers.push(worker);return worker;
 };
 const run=runServiceSupervisor({environment:{target:globalTarget,package_root:before},env,now:()=>clock,processObj,launch,
  retain:()=>({target:before,cleanup(){cleaned++;}}),verify:async()=>{},timers:{setInterval(fn){tick=fn;return {unref(){}};},clearInterval(){}},
  lookup:async()=>({version:'1.2.23',published_at:new Date(+clock-90000000).toISOString()}),
  prepare:async()=>({target:'candidate',version:'1.2.23',cleanup(){cleaned++;},install:async()=>{fs.writeFileSync(path.join(globalTarget,'package.json'),JSON.stringify({version:'1.2.23'}));return {commit(){},rollback(){fs.writeFileSync(path.join(globalTarget,'package.json'),JSON.stringify({version:'1.2.22'}));}};}}),log(){} });
 while(!tick)await new Promise(resolve=>setImmediate(resolve));await tick();
 for(let i=0;i<10;i++){clock=new Date(+clock+60000);await tick();}
 assert.equal(phase,fails?'paused':'updated');assert.equal(workers.length,2);assert.equal(workers[0].stopped,!fails);assert.equal(workers.at(-1).target,'candidate');
 processObj.emit('SIGINT');assert.equal(await run,0);const count=workers.length;
 await new Promise(resolve=>setImmediate(resolve));assert.equal(workers.length,count);assert.ok(cleaned>=1);
});

test('worker spawn failure rejects readiness and never waits for a nonexistent process to exit',{timeout:1000},async()=>{
 const {EventEmitter}=await import('node:events');const {launchServiceWorker}=await import('../src/service-supervisor.mjs');
 const child=new EventEmitter();child.connected=false;child.exitCode=null;child.signalCode=null;
 const worker=launchServiceWorker('/synthetic/missing',{forkImpl:()=>{queueMicrotask(()=>child.emit('error',Error('synthetic denied')));return child;}});
 await assert.rejects(worker.ready,/worker_failed/);await worker.stop();assert.equal((await worker.exited).code,1);
});

test('pruneNightlyRuntimes preserves complete unowned runtimes and cleans partial residue', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-prune-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const complete = path.join(root, 'current-abc123');
  const residue = path.join(root, 'candidate-def456');
  const excluded = path.join(root, 'current-ghi789');
  fs.mkdirSync(path.join(complete, 'codex-copilot-dx'), { recursive: true });
  fs.writeFileSync(path.join(complete, 'codex-copilot-dx', 'package.json'), '{"version":"1.5.0"}');
  fs.mkdirSync(residue, { recursive: true });
  fs.writeFileSync(path.join(residue, 'leftover.tmp'), 'partial');
  fs.mkdirSync(path.join(excluded, 'codex-copilot-dx'), { recursive: true });
  fs.writeFileSync(path.join(excluded, 'codex-copilot-dx', 'package.json'), '{"version":"1.6.0"}');
  const old = new Date(Date.now() - 600_000);
  for (const dir of [complete, residue, excluded]) fs.utimesSync(dir, old, old);

  fs.utimesSync(complete, new Date(0), new Date(0));
  await pruneNightlyRuntimes(root, { exclude: [excluded] });
  assert.equal(fs.existsSync(complete), true, 'complete lease-less runtime must survive default prune');
  assert.equal(fs.existsSync(residue), false, 'partial-delete residue must be cleaned');
  assert.equal(fs.existsSync(excluded), true);

  const epermDir = path.join(root, 'current-epm111');
  const liveDir = path.join(root, 'current-liv222');
  for (const [dir, owner] of [[epermDir, 424242], [liveDir, 525252]]) {
    fs.mkdirSync(path.join(dir, 'codex-copilot-dx'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'codex-copilot-dx', 'package.json'), '{"version":"1.6.4"}');
    fs.writeFileSync(path.join(dir, '.ccdx-runtime-owner.json'), JSON.stringify({ owner }));
    fs.utimesSync(path.join(dir, '.ccdx-runtime-owner.json'), old, old);
    fs.utimesSync(dir, old, old);
  }
  const fakeKill = pid => {
    if (pid === 424242) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    if (pid === 525252) return true;
    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
  };
  const result = await pruneNightlyRuntimes(root, { exclude: [excluded], kill: fakeKill });
  assert.equal(result.removed, 0);
  assert.equal(fs.existsSync(epermDir), true, 'a PID that cannot be inspected is preserved');
  assert.equal(fs.existsSync(liveDir), true);
  assert.equal(fs.existsSync(complete), true, 'a complete runtime without a lease is preserved');
});

test('manual update refreshes the idle baseline after requests finish during preparation', { timeout: 5000 }, async t => {
  const { EventEmitter } = await import('node:events');
  const { runServiceSupervisor } = await import('../src/service-supervisor.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-sup-manual-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, 'runtimes'), globalTarget = path.join(root, 'global');
  const oldUnowned = path.join(runtimeRoot, 'current-old111'), curDir = path.join(runtimeRoot, 'current-new222');
  const curTarget = path.join(curDir, 'codex-copilot-dx');
  for (const dir of [path.join(oldUnowned, 'codex-copilot-dx'), curTarget, globalTarget]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.2.22' }));
  }
  const stale = new Date(Date.now() - 600_000);
  fs.utimesSync(oldUnowned, stale, stale);
  const env = { XDG_CONFIG_HOME: path.join(root, 'config') };

  // Reused boot must NOT prune unowned runtimes.
  const reusedExit = await runServiceSupervisor({
    environment: { target: globalTarget, package_root: curTarget }, env, processObj: new EventEmitter(),
    retain: () => ({ directory: curDir, target: curTarget, cleanup() {} }), verify: async () => {},
    launch: () => ({ ready: Promise.resolve({ reused: true, version: '1.2.22' }), exited: Promise.resolve({ code: 0 }), stop: async () => {} }), log() {},
  });
  assert.equal(reusedExit, 0);
  assert.equal(fs.existsSync(oldUnowned), true);

  // A new default-port listener does not establish ownership of old runtimes.
  const processObj = new EventEmitter(), phases = [];
  let triggerManual, total = 3, active = 0;
  const business = [{ id: 'codex', models: [['github', 'gpt-probe']] }];
  const launch = (target, options) => {
    if (target === curTarget) triggerManual = options.onManualUpdate;
    let finish, closed = false; const exited = new Promise(resolve => { finish = resolve; });
    const snap = () => ({ version: target === curTarget ? '1.2.22' : '1.2.23', fingerprint: 'same', business, busy: false, activity: { active, total } });
    return {
      ready: Promise.resolve(snap()), exited,
      call: async action => ({ ...snap(), ...(action === 'quiesce' ? { state: { version: 1 } } : {}) }),
      status: value => phases.push(value.phase), notice() {},
      stop: async () => { if (!closed) { closed = true; finish({ code: 0 }); } },
    };
  };
  const run = runServiceSupervisor({
    environment: { target: globalTarget, package_root: curTarget }, env, processObj, launch,
    retain: () => ({ directory: curDir, target: curTarget, cleanup() {} }), verify: async () => {},
    timers: { setInterval: () => ({ unref() {} }), clearInterval() {} },
    lookup: async () => ({ version: '1.2.23' }),
    prepare: async () => {
      total += 1; // A request finished while preparing; worker is idle again.
      return { target: 'candidate', version: '1.2.23', cleanup() {}, install: async () => ({ commit() {}, rollback() {} }) };
    },
    log() {},
  });
  while (!triggerManual) await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(oldUnowned), true);
  triggerManual();
  while (!phases.includes('updated') && !phases.includes('failed') && !phases.includes('deferred')) await new Promise(resolve => setImmediate(resolve));
  assert.equal(phases.includes('updated'), true, `expected updated phase, got ${JSON.stringify(phases)}`);
  processObj.emit('SIGINT');
  assert.equal(await run, 0);
});

test('nightly scheduler and version transaction defer without pausing while Antigravity gateway is active', async () => {
  let clock = localDate(), gatewayActive = true, checks = 0, applied = 0;
  const phases = [], saved = [];
  const scheduler = createNightlyScheduler({
    enabled: () => true, now: () => clock, currentVersion: () => '1.6.4',
    inspect: async () => ({ busy: false, antigravity_gateway_active: gatewayActive, activity: { active: 0, total: 0 } }),
    lookup: async () => { checks++; return { version: '1.6.5', published_at: new Date(+clock - 90000000).toISOString() }; },
    prepare: async () => ({ cleanup() {} }),
    apply: async () => { applied++; },
    status: value => phases.push(value.phase),
    persist: value => saved.push(value),
  });
  await scheduler.tick();
  for (let i = 0; i < 12; i++) { clock = new Date(+clock + 60000); await scheduler.tick(); }
  assert.equal(checks, 0);
  assert.equal(applied, 0);
  assert.equal(saved.length, 0);

  gatewayActive = false;
  for (let i = 0; i < 10; i++) { clock = new Date(+clock + 60000); await scheduler.tick(); }
  assert.equal(checks, 1);
  assert.equal(applied, 1);
  assert.equal(phases.at(-1), 'updated');
  await scheduler.close();

  const f = transactionFixture();
  f.worker = {
    ...f.worker,
    call: async action => {
      f.events.push('old:' + action);
      return { ...f.baseline, antigravity_gateway_active: true };
    },
  };
  await assert.rejects(switchServiceVersion(f), { message: 'antigravity_gateway_active' });
  assert.equal(f.events.includes('old:stop'), false);
  assert.equal(f.events.includes('install'), false);
});

test('readProcessStartTime parses Linux, macOS, and Windows start times and stays conservative on errors', async () => {
  const linuxFields = ['S', ...Array(18).fill('0'), '987654321', '0'];
  const linux = await readProcessStartTime(42, {
    platform: 'linux',
    readFile: async file => {
      assert.equal(file, '/proc/42/stat');
      return `42 (ccdx (worker) 1) ${linuxFields.join(' ')}`;
    },
  });
  assert.equal(linux, 'linux:987654321');

  const darwin = await readProcessStartTime(99, {
    platform: 'darwin',
    exec: async (cmd, args, opts) => {
      assert.equal(cmd, '/bin/ps');
      assert.deepEqual(args, ['-ww', '-o', 'lstart=', '-p', '99']);
      assert.equal(opts.env.TZ, 'UTC');
      return { stdout: 'Tue Dec  8 02:45:31 2026\n' };
    },
  });
  assert.equal(darwin, 'darwin:2026-12-08T02:45:31.000Z');

  const win32 = await readProcessStartTime(108, {
    platform: 'win32',
    exec: async (cmd, args, opts) => {
      assert.equal(cmd, 'powershell.exe');
      assert.equal(opts.windowsHide, true);
      assert.match(args.at(-1), /GetProcessById\(108\)/);
      assert.doesNotMatch(args.at(-1), /Get-CimInstance/);
      return { stdout: '2026-12-08T02:45:31.1234567Z\r\n' };
    },
  });
  assert.equal(win32, 'win32:2026-12-08T02:45:31.1234567Z');

  assert.equal(await readProcessStartTime(0, { platform: 'darwin' }), null);
  assert.equal(await readProcessStartTime(99, { platform: 'darwin', exec: async () => { throw new Error('ps failed'); } }), null);
  assert.equal(await readProcessStartTime(99, { platform: 'freebsd' }), null);

  if (['darwin', 'linux', 'win32'].includes(process.platform)) {
    const self = await readProcessStartTime(process.pid);
    assert.ok(typeof self === 'string' && self.startsWith(`${process.platform}:`), `unexpected self start time: ${self}`);
  }
});

test('runtime leases record owner/worker start times and pruneNightlyRuntimes reclaims proven PID reuse safely', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-lease-id-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourcePkg = path.join(root, 'pkg');
  fs.mkdirSync(sourcePkg, { recursive: true });
  fs.writeFileSync(path.join(sourcePkg, 'package.json'), '{"version":"1.6.5"}');

  // 1) retainCurrentRuntime + setWorker populate ownerStartedAt and workerStartedAt cleanly and cleanup prevents late writes.
  const runtimeRoot = path.join(root, 'runtime');
  const gate = Promise.withResolvers();
  const retained = retainCurrentRuntime({ package_root: sourcePkg }, {
    root: runtimeRoot,
    readProcessStartTime: async pid => {
      if (pid === process.pid) return 'darwin:2026-12-08T01:00:00.000Z';
      if (pid === 77777) { await gate.promise; return 'darwin:2026-12-08T01:00:02.000Z'; }
      return null;
    },
  });
  t.after(() => retained.cleanup());
  retained.setWorker(77777);
  const immediateLease = JSON.parse(fs.readFileSync(path.join(retained.directory, '.ccdx-runtime-owner.json'), 'utf8'));
  assert.equal(immediateLease.owner, process.pid);
  assert.equal(immediateLease.worker, 77777);
  gate.resolve();
  await retained.flushLease();
  const fullLease = JSON.parse(fs.readFileSync(path.join(retained.directory, '.ccdx-runtime-owner.json'), 'utf8'));
  assert.deepEqual(fullLease, {
    owner: process.pid,
    ownerStartedAt: 'darwin:2026-12-08T01:00:00.000Z',
    worker: 77777,
    workerStartedAt: 'darwin:2026-12-08T01:00:02.000Z',
  });
  retained.cleanup();
  assert.equal(fs.existsSync(retained.directory), false);

  // 2) pruneNightlyRuntimes prunes proven PID reuse (live & EPERM) while preserving matching, unreadable, and legacy leases.
  const pruneRoot = path.join(root, 'prune');
  fs.mkdirSync(pruneRoot, { recursive: true });
  const old = new Date(Date.now() - 600_000);
  const makeRuntime = (name, lease) => {
    const dir = path.join(pruneRoot, name);
    fs.mkdirSync(path.join(dir, 'codex-copilot-dx'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'codex-copilot-dx', 'package.json'), '{"version":"1.6.5"}');
    const leaseFile = path.join(dir, '.ccdx-runtime-owner.json');
    fs.writeFileSync(leaseFile, JSON.stringify(lease));
    fs.utimesSync(leaseFile, old, old);
    fs.utimesSync(dir, old, old);
    return dir;
  };

  const reusedLive = makeRuntime('current-reu111', { owner: 1001, ownerStartedAt: 'darwin:2026-12-07T00:00:00.000Z' });
  const reusedEperm = makeRuntime('current-epm222', { owner: 1002, ownerStartedAt: 'darwin:2026-12-07T00:00:00.000Z' });
  const reusedBoth = makeRuntime('current-bth333', {
    owner: 1001, ownerStartedAt: 'darwin:2026-12-07T00:00:00.000Z',
    worker: 1003, workerStartedAt: 'darwin:2026-12-07T00:00:01.000Z',
  });
  const liveMatch = makeRuntime('current-liv444', { owner: 1004, ownerStartedAt: 'darwin:2026-12-08T02:00:00.000Z' });
  const liveWorker = makeRuntime('current-wrk555', {
    owner: 1001, ownerStartedAt: 'darwin:2026-12-07T00:00:00.000Z',
    worker: 1005, workerStartedAt: 'darwin:2026-12-08T02:00:05.000Z',
  });
  const unreadableEperm = makeRuntime('current-unr666', { owner: 1006, ownerStartedAt: 'darwin:2026-12-07T00:00:00.000Z' });
  const legacyLive = makeRuntime('current-leg777', { owner: 1007 });
  const mismatchedNs = makeRuntime('current-nsp888', { owner: 1001, ownerStartedAt: 'linux:12345' });
  const invalidTime = makeRuntime('current-bad999', { owner: 1001, ownerStartedAt: 'darwin:invalid' });
  const win32CompatMatch = makeRuntime('current-win108', { owner: 1008, ownerStartedAt: 'win32:2026-12-08T02:00:00.1234560Z' });
  const win32Reused = makeRuntime('current-win109', { owner: 1009, ownerStartedAt: 'win32:2026-12-08T02:00:00.1234560Z' });

  const inspected = [];
  const fakeKill = pid => {
    if (pid === 1002 || pid === 1006) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    if (pid === 1003) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    return true;
  };
  const liveStartTimes = new Map([
    [1001, 'darwin:2026-12-08T02:30:00.000Z'],
    [1002, 'darwin:2026-12-08T02:31:00.000Z'],
    [1004, 'darwin:2026-12-08T02:00:00.000Z'],
    [1005, 'darwin:2026-12-08T02:00:05.000Z'],
    [1006, null],
    [1007, 'darwin:2026-12-08T02:32:00.000Z'],
    [1008, 'win32:2026-12-08T02:00:00.1234567Z'],
    [1009, 'win32:2026-12-08T02:00:00.5000000Z'],
  ]);
  const result = await pruneNightlyRuntimes(pruneRoot, {
    kill: fakeKill,
    readProcessStartTime: async pid => { inspected.push(pid); return liveStartTimes.get(pid) ?? null; },
  });

  assert.equal(result.removed, 4);
  assert.equal(result.kept, 7);
  assert.equal(fs.existsSync(reusedLive), false, 'live PID with mismatched start time is pruned');
  assert.equal(fs.existsSync(reusedEperm), false, 'EPERM PID with verified mismatched start time is pruned');
  assert.equal(fs.existsSync(reusedBoth), false, 'reused owner + ESRCH worker is pruned');
  assert.equal(fs.existsSync(liveMatch), true, 'matching start time is preserved');
  assert.equal(fs.existsSync(liveWorker), true, 'dead owner with live matching worker is preserved');
  assert.equal(fs.existsSync(unreadableEperm), true, 'EPERM PID with unreadable start time is preserved');
  assert.equal(fs.existsSync(legacyLive), true, 'legacy lease without startedAt is preserved');
  assert.equal(fs.existsSync(mismatchedNs), true, 'incompatible start-time namespace is preserved');
  assert.equal(fs.existsSync(invalidTime), true, 'malformed process identity is preserved');
  assert.equal(fs.existsSync(win32CompatMatch), true, 'Windows WMI vs Process.StartTime sub-ms rounding matches safely');
  assert.equal(fs.existsSync(win32Reused), false, 'Windows reused PID with distinct start time is pruned');
  assert.equal(inspected.includes(1003), false, 'ESRCH PID skips start-time inspection');
  assert.equal(inspected.includes(1007), false, 'legacy lease skips start-time inspection');
});

test('switchServiceVersion skips resume before quiesce and scheduler cleans candidate if post-prepare inspect fails', async () => {
  // 1) Failure before quiesce (e.g. antigravity_gateway_active or install error) must NOT call worker.call('resume').
  const f1 = transactionFixture();
  f1.candidate = { ...f1.candidate, install: async () => { throw new Error('install_boom'); } };
  await assert.rejects(switchServiceVersion(f1), { message: 'install_boom' });
  assert.equal(f1.events.includes('old:quiesce'), false);
  assert.equal(f1.events.includes('old:resume'), false);

  // 2) Failure AFTER quiesce still calls worker.call('resume').
  const f2 = transactionFixture();
  const baseLaunch = f2.launch;
  f2.launch = (target, options) => {
    const launched = baseLaunch(target, options);
    return { ...launched, call: async (action, value) => { if (action === 'import') throw new Error('import_boom'); return launched.call(action, value); } };
  };
  await assert.rejects(switchServiceVersion(f2), { message: 'import_boom' });
  assert.equal(f2.events.includes('old:quiesce'), true);
  assert.equal(f2.events.includes('old:resume'), true);

  // 3) Post-prepare inspect failure must clean up the prepared candidate runtime.
  let clock = localDate(), prepared = false, cleaned = 0;
  const failures = [];
  const scheduler = createNightlyScheduler({
    enabled: () => true, now: () => clock, currentVersion: () => '1.6.4',
    inspect: async () => {
      if (prepared) throw new Error('worker_inspect_failed');
      return { busy: false, antigravity_gateway_active: false, activity: { active: 0, total: 0 } };
    },
    lookup: async () => ({ version: '1.6.5', published_at: new Date(+clock - 90000000).toISOString() }),
    prepare: async () => { prepared = true; return { cleanup() { cleaned++; } }; },
    apply: async () => { assert.fail('apply should not run when inspect throws'); },
    onFailure: code => failures.push(code),
    status() {}, persist() {},
  });
  await scheduler.tick();
  for (let i = 0; i < 10; i++) { clock = new Date(+clock + 60000); await scheduler.tick(); }
  assert.equal(prepared, true);
  assert.equal(cleaned, 1);
  assert.deepEqual(failures, ['update_failed']);
  await scheduler.close();
});

test('service worker resume skips handlers.resume when unreleased and resets draining even if resume throws', async () => {
  const { createServiceWorker } = await import('../src/service-worker.mjs');
  const { EventEmitter } = await import('node:events');
  const proc = new EventEmitter();
  const sent = [];
  proc.send = msg => { sent.push(msg); };
  const pending = createServiceWorker({ processObj: proc });
  proc.emit('message', { type: 'ccdx:init', protocol: 1 });
  const worker = await pending;
  let resumeCalls = 0, releaseCalls = 0, failResume = false;
  await worker.ready({
    inspect: () => ({ busy: false, activity: { active: 0, total: 0 }, fingerprint: 'fp', business: [] }),
    exportState: () => ({ version: 1, history: { bytes: 0 }, optional: { bytes: 0 } }),
    release: async () => { releaseCalls++; },
    resume: async () => { resumeCalls++; if (failResume) throw new Error('resume_boom'); },
    stop: async () => {},
  });
  let seq = 0;
  const rpc = async action => {
    const id = ++seq;
    proc.emit('message', { type: 'ccdx:call', id, action });
    while (!sent.some(m => m.type === 'ccdx:reply' && m.id === id)) await new Promise(resolve => setImmediate(resolve));
    return sent.find(m => m.type === 'ccdx:reply' && m.id === id);
  };
  // Quiesce without release, then resume: handlers.resume must NOT run, and draining must clear so a subsequent quiesce succeeds.
  assert.equal((await rpc('quiesce')).error, undefined);
  assert.equal(worker.draining, true);
  assert.equal((await rpc('resume')).error, undefined);
  assert.equal(worker.draining, false);
  assert.equal(releaseCalls, 0);
  assert.equal(resumeCalls, 0);
  // Quiesce + release, then resume throws: draining MUST still clear via finally.
  assert.equal((await rpc('quiesce')).error, undefined);
  assert.equal((await rpc('release')).error, undefined);
  assert.equal(releaseCalls, 1);
  failResume = true;
  const failed = await rpc('resume');
  assert.equal(failed.error, 'handoff_unavailable');
  assert.equal(resumeCalls, 1);
  assert.equal(worker.draining, false, 'draining must be cleared even after handlers.resume throws');
  failResume = false;
  assert.equal((await rpc('quiesce')).error, undefined);
});

test('deferred nightly attempt resets attempted_day so the same window can retry once idle returns', async () => {
  let clock = localDate(), total = 0, checks = 0, applied = 0, cleaned = 0;
  const phases = [];
  const scheduler = createNightlyScheduler({
    enabled: () => true, now: () => clock, currentVersion: () => '1.6.9',
    inspect: async () => ({ busy: false, activity: { active: 0, total } }),
    lookup: async () => { checks++; return { version: '1.6.10', published_at: new Date(+clock - 90000000).toISOString() }; },
    prepare: async () => { if (checks === 1) total++; return { cleanup() { cleaned++; } }; },
    apply: async () => { applied++; },
    status: value => phases.push(value.phase),
  });
  await scheduler.tick();
  for (let i = 0; i < 10; i++) { clock = new Date(+clock + 60000); await scheduler.tick(); }
  assert.equal(checks, 1); assert.equal(cleaned, 1); assert.equal(applied, 0); assert.equal(phases.at(-1), 'deferred');
  for (let i = 0; i < 10; i++) { clock = new Date(+clock + 60000); await scheduler.tick(); }
  assert.equal(checks, 2); assert.equal(applied, 1); assert.equal(phases.at(-1), 'updated');
  await scheduler.close();
});

test('lookupNightlyRelease preserves release_unavailable when cancelling a non-OK body rejects', async () => {
  let cancelled = 0;
  await assert.rejects(
    lookupNightlyRelease(async () => ({
      ok: false,
      status: 503,
      body: { cancel: async () => { cancelled++; throw new Error('cancel boom'); } },
    })),
    { message: 'release_unavailable' },
  );
  assert.equal(cancelled, 1);
});

test('listActiveProcessCommands validates self presence, resolves relevant cwds, and fails closed on errors', async () => {
  const selfPid = process.pid;
  const darwin = await listActiveProcessCommands({
    platform: 'darwin',
    exec: async (bin) => bin.endsWith('lsof')
      ? { stdout: `p42\nn/tmp/other-cwd\n` }
      : { stdout: `  1 /sbin/launchd\n 42 /opt/homebrew/bin/node bin/cli.mjs\n ${selfPid} /usr/local/bin/node /tmp/test.mjs\n` },
  });
  assert.deepEqual(darwin, [
    { pid: 1, command: '/sbin/launchd', cwd: null },
    { pid: 42, command: '/opt/homebrew/bin/node bin/cli.mjs', cwd: '/tmp/other-cwd' },
    { pid: selfPid, command: '/usr/local/bin/node /tmp/test.mjs', cwd: process.cwd() },
  ]);
  assert.equal(await listActiveProcessCommands({
    platform: 'darwin',
    exec: async () => ({ stdout: '  1 /sbin/launchd\n' }),
  }), null, 'missing self PID must fail closed');
  const win = await listActiveProcessCommands({
    platform: 'win32',
    exec: async () => ({ stdout: `4\tSystem\r\n${selfPid}\tnode.exe C:\\\\ccdx\\\\cli.mjs\r\n` }),
  });
  assert.deepEqual(win, [
    { pid: 4, command: 'System', cwd: null },
    { pid: selfPid, command: 'node.exe C:\\\\ccdx\\\\cli.mjs', cwd: process.cwd() },
  ]);
  assert.equal(await listActiveProcessCommands({
    platform: 'linux',
    exec: async () => { throw new Error('ps failed'); },
  }), null);
});

test('inspectNightlyRuntimes and reclaimLegacyUnowned enforce age, process table, and boot-time proofs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-legacy-prune-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preBootUnused = path.join(root, 'current-old111');
  const postBootUnused = path.join(root, 'current-old333');
  const inUse = path.join(root, 'current-old222');
  const fresh = path.join(root, 'current-new444');
  const partial = path.join(root, 'current-inc555');
  fs.mkdirSync(partial, { recursive: true });
  for (const dir of [preBootUnused, postBootUnused, inUse, fresh]) {
    fs.mkdirSync(path.join(dir, 'codex-copilot-dx'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'codex-copilot-dx', 'package.json'), '{"version":"1.6.4"}');
  }
  const nowMs = Date.now();
  const bootTimeMs = nowMs - 36 * 60 * 60 * 1000;
  const beforeBoot = new Date(bootTimeMs - 2 * 60 * 60 * 1000);
  const afterBoot = new Date(nowMs - 25 * 60 * 60 * 1000);
  for (const [dir, ts] of [[preBootUnused, beforeBoot], [postBootUnused, afterBoot], [inUse, beforeBoot], [partial, afterBoot]]) {
    fs.utimesSync(dir, ts, ts);
    const pkg = path.join(dir, 'codex-copilot-dx', 'package.json');
    if (fs.existsSync(pkg)) fs.utimesSync(pkg, ts, ts);
  }

  const summary = await inspectNightlyRuntimes(root, { now: () => nowMs });
  assert.equal(summary.total, 5);
  assert.equal(summary.legacyUnowned, 3);
  assert.equal(summary.partial, 1);

  // Default prune preserves all complete unowned runtimes and cleans partial residue.
  await pruneNightlyRuntimes(root, { now: () => nowMs, listProcessCommands: async () => [] });
  assert.equal(fs.existsSync(preBootUnused), true);
  assert.equal(fs.existsSync(postBootUnused), true);
  assert.equal(fs.existsSync(inUse), true);
  assert.equal(fs.existsSync(partial), false);

  // Opt-in legacy reclaim with null process table fails closed.
  await pruneNightlyRuntimes(root, {
    now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: false, listProcessCommands: async () => null,
  });
  assert.equal(fs.existsSync(preBootUnused), true);
  assert.equal(fs.existsSync(postBootUnused), true);

  // While adapter is running, strictly pre-boot unused orphan is safely reclaimed while post-boot and in-use survive.
  const runningPrune = await pruneNightlyRuntimes(root, {
    now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: true,
    listProcessCommands: async () => [`/opt/homebrew/bin/node ${path.join(inUse, 'codex-copilot-dx', 'bin', 'cli.mjs')}`],
  });
  assert.equal(runningPrune.removed, 1);
  assert.equal(runningPrune.skippedRunningLegacy, 1);
  assert.equal(fs.existsSync(preBootUnused), false);
  assert.equal(fs.existsSync(postBootUnused), true);
  assert.equal(fs.existsSync(inUse), true);

  // When adapter is stopped, post-boot verified-unused >24h orphan is also reclaimed while in-use and fresh survive.
  const stoppedPrune = await pruneNightlyRuntimes(root, {
    now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: false,
    listProcessCommands: async () => [`/opt/homebrew/bin/node ${path.join(inUse, 'codex-copilot-dx', 'bin', 'cli.mjs')}`],
  });
  assert.equal(stoppedPrune.removed, 1);
  assert.equal(stoppedPrune.skippedRunningLegacy, 0);
  assert.equal(fs.existsSync(postBootUnused), false);
  assert.equal(fs.existsSync(inUse), true);
  assert.equal(fs.existsSync(fresh), true);
});

test('nightly scheduler skips worker probes outside the nightly window and uses lightweight probes until update apply', async () => {
  let clock = new Date(2026, 9, 25, 14, 0), probes = 0, inspects = 0, appliedBaseline = null;
  const phases = [];
  const scheduler = createNightlyScheduler({
    enabled: () => true,
    now: () => clock,
    currentVersion: () => '1.7.3',
    probe: async () => { probes++; return { busy: false, antigravity_gateway_active: false, activity: { active: 0, total: 5 } }; },
    inspect: async () => { inspects++; return { busy: false, antigravity_gateway_active: false, fingerprint: 'fp-full', business: [], activity: { active: 0, total: 5 } }; },
    lookup: async () => ({ version: '1.7.4', published_at: new Date(+clock - 90_000_000).toISOString() }),
    prepare: async () => ({ cleanup() {} }),
    apply: async (_candidate, baseline) => { appliedBaseline = baseline; },
    status: value => phases.push(value.phase),
  });

  // Outside 00:00-03:59: zero probe/inspect IPC calls and deduplicated 'watching' status.
  for (let i = 0; i < 5; i++) {
    clock = new Date(+clock + 60_000);
    await scheduler.tick();
  }
  assert.equal(probes, 0);
  assert.equal(inspects, 0);
  assert.deepEqual(phases, ['watching']);

  // Enter the nightly window at 00:00: must observe a full 10-minute idle interval via lightweight probe, then full inspect once on apply.
  clock = new Date(2026, 9, 26, 0, 0);
  await scheduler.tick();
  for (let i = 0; i < 10; i++) {
    clock = new Date(+clock + 60_000);
    await scheduler.tick();
  }
  assert.equal(probes, 11);
  assert.equal(inspects, 1);
  assert.equal(appliedBaseline?.fingerprint, 'fp-full');

  // Subsequent ticks on the same attempted day skip probes completely.
  clock = new Date(+clock + 60_000);
  await scheduler.tick();
  assert.equal(probes, 11);
  assert.equal(inspects, 1);
  await scheduler.close();
});

test('service worker routes probe action to handlers.probe when provided and falls back to handlers.inspect', async () => {
  const { createServiceWorker } = await import('../src/service-worker.mjs');
  const { EventEmitter } = await import('node:events');
  const proc = new EventEmitter();
  const sent = [];
  proc.send = msg => { sent.push(msg); };
  const pending = createServiceWorker({ processObj: proc });
  proc.emit('message', { type: 'ccdx:init', protocol: 1 });
  const worker = await pending;
  let probeCalls = 0, inspectCalls = 0;
  await worker.ready({
    probe: () => { probeCalls++; return { busy: false, activity: { active: 0, total: 2 } }; },
    inspect: () => { inspectCalls++; return { busy: false, activity: { active: 0, total: 2 }, fingerprint: 'fp', business: [] }; },
    stop: async () => {},
  });
  proc.emit('message', { type: 'ccdx:call', id: 1, action: 'probe' });
  while (!sent.some(m => m.type === 'ccdx:reply' && m.id === 1)) await new Promise(resolve => setImmediate(resolve));
  const reply = sent.find(m => m.type === 'ccdx:reply' && m.id === 1);
  assert.equal(reply.error, undefined);
  assert.equal(reply.value.activity.total, 2);
  assert.equal(probeCalls, 1);
  assert.equal(inspectCalls, 1, 'inspect only ran once during ready()');
});

test('reclaimLegacyUnowned preserves snapshots used via relative entry points and fails closed on unresolved relevant processes', async t => {
  const { spawn } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-legacy-rel-'));
  const unrelated = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-unrelated-cwd-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });
  });
  const snapshot = path.join(root, 'current-rel111');
  const pkgDir = path.join(snapshot, 'codex-copilot-dx');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"version":"1.6.4"}');
  const entry = path.join(pkgDir, 'hold.mjs');
  fs.writeFileSync(entry, 'process.stdout.write("ready\\n"); setInterval(() => {}, 60_000);\n');
  const nowMs = Date.now();
  const bootTimeMs = nowMs - 36 * 60 * 60 * 1000;
  const beforeBoot = new Date(bootTimeMs - 2 * 60 * 60 * 1000);
  fs.utimesSync(snapshot, beforeBoot, beforeBoot);
  fs.utimesSync(path.join(pkgDir, 'package.json'), beforeBoot, beforeBoot);

  const child = spawn(process.execPath, ['codex-copilot-dx/hold.mjs'], { cwd: snapshot, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child ready timeout')), 5000);
    child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`child exited early: ${code}`)); });
  });
  const realArgv = `${process.execPath} codex-copilot-dx/hold.mjs`;

  // 1. Plain argv without cwd must fail closed rather than deleting a running relative-entry snapshot.
  const withoutCwd = await pruneNightlyRuntimes(root, {
    now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: false,
    listProcessCommands: async () => [realArgv],
  });
  assert.equal(withoutCwd.removed, 0);
  assert.equal(fs.existsSync(snapshot), true);

  // 2. Relative entry resolved against snapshot cwd preserves the snapshot.
  const withSnapshotCwd = await pruneNightlyRuntimes(root, {
    now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: false,
    listProcessCommands: async () => [{ pid: child.pid, command: realArgv, cwd: snapshot }],
  });
  assert.equal(withSnapshotCwd.removed, 0);
  assert.equal(fs.existsSync(snapshot), true);

  // 3. Relative entry from parent dir pointing into snapshot also preserves the snapshot.
  const withParentCwd = await pruneNightlyRuntimes(root, {
    now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: false,
    listProcessCommands: async () => [{ pid: child.pid, command: `${process.execPath} current-rel111/codex-copilot-dx/hold.mjs`, cwd: root }],
  });
  assert.equal(withParentCwd.removed, 0);
  assert.equal(fs.existsSync(snapshot), true);

  // 4. Live process-table scan preserves the running child snapshot on macOS/Linux.
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const live = await pruneNightlyRuntimes(root, {
      now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: false,
    });
    assert.equal(live.removed, 0);
    assert.equal(fs.existsSync(snapshot), true);
  }

  // 5. Once the process is proven to run from an unrelated cwd, reclamation succeeds.
  child.kill('SIGKILL');
  const unrelatedPrune = await pruneNightlyRuntimes(root, {
    now: () => nowMs, bootTimeMs, reclaimLegacyUnowned: true, adapterRunning: false,
    listProcessCommands: async () => [{ pid: 999_999, command: `${process.execPath} bin/unrelated.mjs`, cwd: unrelated }],
  });
  assert.equal(unrelatedPrune.removed, 1);
  assert.equal(fs.existsSync(snapshot), false);
});

test('pruneNightlyRuntimes reads uptime lazily and never fails normal cleanup when os.uptime throws EPERM', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-uptime-eperm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const partial = path.join(root, 'current-prt111');
  const legacy = path.join(root, 'current-leg222');
  fs.mkdirSync(partial, { recursive: true });
  fs.mkdirSync(path.join(legacy, 'codex-copilot-dx'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'codex-copilot-dx', 'package.json'), '{"version":"1.6.4"}');
  const nowMs = Date.now();
  const ancient = new Date(nowMs - 48 * 60 * 60 * 1000);
  fs.utimesSync(partial, ancient, ancient);
  fs.utimesSync(legacy, ancient, ancient);
  fs.utimesSync(path.join(legacy, 'codex-copilot-dx', 'package.json'), ancient, ancient);

  let uptimeCalls = 0;
  const throwingUptime = () => {
    uptimeCalls++;
    const error = new Error('operation not permitted');
    error.code = 'EPERM';
    throw error;
  };

  // Normal cleanup (reclaimLegacyUnowned=false) must NOT call uptime at all and still removes stale partials.
  const normal = await pruneNightlyRuntimes(root, { now: () => nowMs, uptime: throwingUptime });
  assert.equal(uptimeCalls, 0);
  assert.equal(normal.removed, 1);
  assert.equal(fs.existsSync(partial), false);
  assert.equal(fs.existsSync(legacy), true);

  // Legacy cleanup with adapterRunning=true treats unavailable uptime as no proof of pre-boot ownership (no throw, kept).
  fs.mkdirSync(partial, { recursive: true });
  fs.utimesSync(partial, ancient, ancient);
  const legacyRun = await pruneNightlyRuntimes(root, {
    now: () => nowMs, uptime: throwingUptime, reclaimLegacyUnowned: true, adapterRunning: true,
    listProcessCommands: async () => [{ pid: process.pid, command: `${process.execPath} /tmp/self.mjs`, cwd: os.tmpdir() }],
  });
  assert.equal(uptimeCalls, 1);
  assert.equal(legacyRun.removed, 1, 'stale partial still removed even when uptime fails');
  assert.equal(legacyRun.skippedRunningLegacy, 1, 'legacy snapshot preserved when boot time is unavailable');
  assert.equal(fs.existsSync(partial), false);
  assert.equal(fs.existsSync(legacy), true);
});
