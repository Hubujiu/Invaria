import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const orbit = join(root, 'orbit-shop');
export const bundle = join(root, 'vendor/orbit-shop.bundle');
export const git = (cwd, ...args) => execFileSync('git', args,
  { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], maxBuffer: 8e6, timeout: 15000 }).replace(/\r\n/g, '\n').trimEnd();
export const sha = val => createHash('sha256').update(val).digest('hex');
const normalize = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

export function withArchive(work) {
  const tmp = mkdtempSync(join(tmpdir(), 'invaria-'));
  try {
    git(tmp, 'clone', '--quiet', '--no-checkout', bundle, '.');
    return work(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function inspect(dir, base) {
  const branch = git(dir, 'branch', '--show-current');
  const commit = git(dir, 'rev-parse', 'HEAD');
  const subject = git(dir, 'show', '-s', '--format=%s', 'HEAD');
  const clean = !git(dir, 'status', '--porcelain', '--', 'src', 'checks', 'spec', '.github', 'package.json');
  const sources = {};
  const paths = git(dir, 'ls-files', '-z').split('\0').filter(Boolean);
  // Only expose the small sample's tracked code and known documentation.
  for (const file of paths) {
    if (!/^(?:(?:src|checks|spec|\.github)\/.+\.(?:mjs|json|tla|cfg|yml)|README\.md|example\.mjs|package\.json|\.gitignore|\.gitattributes)$/.test(file)) continue;
    if (existsSync(join(dir, file))) sources[file] = normalize(join(dir, file));
  }
  const fileStats = git(dir, 'diff', '--numstat', base, '--', 'src', 'checks', 'spec', '.github', 'package.json');
  const changed = fileStats.split('\n').filter(Boolean).map(line => {
    const [add, del, path] = line.split('\t');
    return { path, add: +add || 0, del: +del || 0 };
  });
  const diff = git(dir, 'diff', '--no-color', '--no-ext-diff', base, '--', 'src', 'checks', 'spec', '.github', 'package.json');
  const inputs = { 'package.json': sources['package.json'] };
  for (const d of ['src','checks','spec','.github']) {
    for (const entry of readdirSync(join(dir,d), {recursive:true,withFileTypes:true})) {
      if (entry.isSymbolicLink()) throw new Error('Symbolic links are unsupported');
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const name = relative(dir,path).replaceAll('\\','/');
      if (name.includes('/states/') || name.includes('_TTrace_')) continue;
      inputs[name] = normalize(path);
      if (!(name in sources)) changed.push({path:name,add:0,del:0,untracked:true});
    }
  }
  const fingerprint = sha(JSON.stringify(Object.fromEntries(Object.keys(inputs).sort().map(k=>[k,inputs[k]]))));
  return { branch, commit, subject, clean, sources, fingerprint, changed, diff,
    policyChanges: changed.filter(f => !f.path.startsWith('src/')).map(f => f.path) };
}

export function run(dir, script, args) {
  const processResult = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',script,...args,'--json'],
    {cwd:dir,encoding:'utf8',timeout:32000,maxBuffer:4e6,windowsHide:true,
      env: { ...process.env, JAVA_TOOL_OPTIONS: '-Xmx256m -Xms32m' }});
  if (![0,1].includes(processResult.status)) {
    throw new Error((processResult.stderr || processResult.error?.message || '执行未完成').slice(0,500));
  }
  const report = JSON.parse(processResult.stdout);
  if (script.endsWith('gate.mjs') && (!report.results?.length || !report.fingerprint ||
    report.ok !== (processResult.status === 0))) throw new Error('报告不完整');
  report.exitCode = processResult.status;
  return report;
}

export function verifySnapshot(dir, snapshot, base) {
  const report = run(dir, 'checks/gate.mjs', ['--base', base]);
  if (report.fingerprint !== snapshot.fingerprint || report.commit !== snapshot.commit)
    throw new Error('检查期间源码已改变，需重新加载');
  return report;
}

export function checkout(dir, sha) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid commit');
  git(dir, 'checkout', '--quiet', '--detach', sha);
}

// Deliberately starts with no browser report. The protected path recomputes the
// decision from the base's own checker, in a disposable local Git clone.
export function preflight(base, candidate) {
  return withArchive(dir => {
    checkout(dir,base);
    git(dir,'branch','review-candidate',candidate);
    const result=spawnSync(process.execPath,['checks/merge.mjs','review-candidate'],
      {cwd:dir,windowsHide:true,timeout:25000,encoding:'utf8',maxBuffer:1e6});
    const log=(result.stdout + result.stderr).trim().replaceAll(dir,'<review>');
    if (git(dir,'rev-parse','HEAD')!==base || git(dir,'status','--porcelain'))
      throw new Error('预检意外改变了工作区');
    if (result.status === 0 && !log.includes('PASS '+candidate+' ')) throw new Error('检查器未提供提交凭证');
    if (![0,1].includes(result.status) || (result.status===1 && !log.startsWith('BLOCKED'))) throw new Error('预检没有完整执行');
    return { base,candidate,ok:result.status===0,code:result.status,log,at:new Date().toISOString() };
  });
}
