// The safety property belongs to the registry, not to the notification handler's whole call chain.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const tools=fileURLToPath(new URL('../skills/invaria-flow/scripts/',import.meta.url));
const binary=process.env.INVARIA_TEST_EVERYSTATE && resolve(process.env.INVARIA_TEST_EVERYSTATE);

function run(cmd,args,status=0){
  const child=spawnSync(cmd,args,{encoding:'utf8',windowsHide:true,timeout:30000});
  if(child.error)throw child.error;
  assert.equal(child.status,status,child.stderr||child.stdout);
  return child.stdout;
}
const cli=(script,args)=>run(python,['-B','-X','utf8',join(tools,script+'.py'),...args]);

function fixture(root,mode){
  mkdirSync(root);
  const save=(file,lines)=>writeFileSync(join(root,file),lines.join('\n')+'\n');
  const guard=['    if invoice in registry:','        return False'];
  save('claims.py',[
    'from asyncio import sleep as yield_io','','',
    'async def mark_paid(registry: dict[str, str], invoice: str, attempt: str) -> bool:',
    ...guard,'    await yield_io(0)',...(mode==='broken'?[]:guard),
    '    registry[invoice] = attempt','    return True',
  ]);
  const debit='    record_debit(entries, invoice, attempt, cents)';
  const reject=['    if not accepted:','        return "DUPLICATE"'];
  save('payments.py',[
    'from claims import mark_paid','from journal import record_debit','','',
    'async def post_invoice(registry, entries, invoice, attempt, cents):',
    '    accepted = await mark_paid(registry, invoice, attempt)',
    ...(mode==='caller'?[debit,...reject]:[...reject,debit]),
    '    return "POSTED"',
  ]);
  save('journal.py',[
    'def record_debit(entries, invoice, attempt, cents):','    entries.append((invoice, attempt, cents))',
  ]);
  save('webhook.py',[
    'from payments import post_invoice','','',
    'async def receive(registry, entries, notification):',
    '    return await post_invoice(registry, entries, notification["invoice"], notification["attempt"], notification["cents"])',
  ]);
}

// CPython reports a suspension as a return event with value None. Capture registry changes and
// the actual ledger independently so a matching trace cannot be mistaken for end-to-end safety.
const experiment=[
  'import asyncio,json,sys',
  'sys.path.insert(0,sys.argv[1])',
  'import claims,webhook',
  'registry,entries,trace,changes={},[],[],[]',
  'phase={"v_A":"new","v_B":"new"}',
  'def record(action):',
  '    trace.append({"action":action, "state":{**phase,"v_writes":len(changes)}})',
  'def observe(frame,event,value):',
  '    if frame.f_code is not claims.mark_paid.__code__: return None',
  '    if event=="return":',
  '        actor=frame.f_locals["attempt"]',
  '        who="v_"+actor',
  '        if value is None: action,phase[who]="Check","waiting"',
  '        elif value is True:',
  '            assert registry[frame.f_locals["invoice"]]==actor',
  '            changes.append(dict(registry))',
  '            action,phase[who]="Write","done"',
  '        else:',
  '            assert value is False',
  '            action="Recheck" if phase[who]=="waiting" else "Reject"',
  '            phase[who]="rejected"',
  '        record("Act_"+actor+action)',
  '    return observe',
  'async def exercise():',
  '    invoices=["INV-42","INV-43" if sys.argv[2]=="distinct" else "INV-42"]',
  '    calls=[webhook.receive(registry,entries,dict(invoice=n,attempt=a,cents=1250)) for n,a in zip(invoices,"AB")]',
  '    record(None)',
  '    sys.settrace(observe)',
  '    try: return await asyncio.gather(*calls)',
  '    finally: sys.settrace(None)',
  'replies=asyncio.run(exercise())',
  'print(json.dumps(dict(trace=trace,writes=changes,replies=replies,ledger=entries)))',
].join('\n');

test('One invoice can still be posted twice when a verified registry rejects the second attempt', {skip:!python&&'需要 Python 3.12'}, t=>{
  const dir=mkdtempSync(join(tmpdir(),'invaria-scope-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  function scenario(mode){
    const repo=join(dir,mode), candidate=join(dir,mode+'.json'),out=join(dir,mode+'-atlas');
    fixture(repo,mode);
    cli('formal_extract',['claims.py::mark_paid','--repo',repo,'--scenario','same-key','--out',candidate]);
    cli('analyze',[repo,'--entry','webhook.py::receive','--model',candidate,'--out',out,
      ...(binary?['--everystate',binary]:[])]);
    const atlas=JSON.parse(readFileSync(join(out,'analysis.json'),'utf8'));
    const [model]=atlas.models;
    assert.deepEqual(Object.keys(model.sources),['claims.py']);
    assert.deepEqual(model.functions,['claims.py::mark_paid']);
    if(mode!=='broken')assert.ok(!model.function);
    assert.deepEqual(new Set(atlas.entries[0].modules),new Set(['webhook.py','payments.py','claims.py','journal.py']));
    const runFixture=(different=false)=>{
      const result=JSON.parse(run(python,['-I','-B','-c',experiment,repo,different?'distinct':'same']));
      if(binary){
        const location=join(dir,mode+'-spec');
        mkdirSync(location,{recursive:true});
        for(const [ext,text] of Object.entries(model.spec))writeFileSync(join(location,'Rough.'+ext),text);
        const trace=join(location,'events.jsonl');
        writeFileSync(trace,result.trace.map(v=>JSON.stringify(v)).join('\n')+'\n');
        const expected=different?20:mode==='broken'?12:0;
        const journal=JSON.parse(run(binary,['conform','-json','-trace',trace,join(location,'Rough.tla')],expected));
        assert.equal(journal.status,different?'mismatch':mode==='broken'?'invariant':'conforms');
        assert.equal(journal.matched,different?4:5);
      }
      return result;
    };
    return {atlas,model,observed:runFixture(),distinct:mode==='fixed'?runFixture(true):null};
  }
  const broken=scenario('broken'),fixed=scenario('fixed'),caller=scenario('caller');
  const issue=broken.atlas.findings.find(v=>v.kind==='model-counterexample');
  assert.equal(broken.model.status,'counterexample');
  assert.deepEqual([issue.confidence,issue.function,issue.line],['model','claims.py::mark_paid',8]);
  assert.ok(broken.atlas.entries[0].findings.includes(broken.atlas.findings.indexOf(issue)));
  assert.equal(broken.atlas.excerpts[issue.file][issue.line].trim(),broken.model.trace.at(-1).match);
  assert.deepEqual(broken.observed.trace.slice(1).map(x=>x.action),broken.model.trace.map(s=>'Act_'+s.action));
  assert.deepEqual(broken.observed.writes,[{'INV-42':'A'},{'INV-42':'B'}]);
  assert.deepEqual(broken.observed.replies,['POSTED','POSTED']);
  assert.deepEqual(broken.observed.ledger,[['INV-42','A',1250],['INV-42','B',1250]]);
  assert.deepEqual(fixed.distinct.ledger,[['INV-42','A',1250],['INV-43','B',1250]]);
  assert.equal(fixed.model.status,'pass');
  assert.equal(caller.model.status,'pass');
  assert.equal(fixed.model.modelSha256,caller.model.modelSha256);
  assert.notEqual(fixed.atlas.pin,caller.atlas.pin);
  assert.deepEqual(fixed.observed.trace,caller.observed.trace);
  assert.deepEqual(fixed.observed.replies,['POSTED','DUPLICATE']);
  assert.deepEqual(fixed.observed.replies,caller.observed.replies);
  assert.deepEqual(fixed.observed.ledger,[['INV-42','A',1250]]);
  assert.deepEqual(caller.observed.ledger,broken.observed.ledger);
});
