import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { root } from './repository.mjs';

const run = promisify(execFile);
const read = (file) => readFileSync(join(root, 'panorama', file), 'utf8');
const sessions = new Map();

export function startPanorama(token) {
  return read('start.html')
    .replace('content="offline"', 'content="' + token + '"')
    .replace('@CSS@', read('reader.css'))
    .replace(
      '@AGENT@',
      process.env.INVARIA_AGENT
        ? '已启用 Agent，分批发送索引中的符号、参数与声明摘要。'
        : '本地静态模式 · 按源码分组。没有证据的业务解释会保留为待核对。',
    );
}

export function readPanorama(key, token) {
  const session = sessions.get(key);
  if (!session) return;
  return readFileSync(join(session.out, 'index.html'), 'utf8').replace(
    '<body>',
    '<body data-session="' + key + '" data-token="' + token + '">',
  );
}

export async function generatePanorama(req, send) {
  let body = '';
  for await (const piece of req) {
    body += piece;
    if (body.length > 4096) return send(413, { error: '输入过长' });
  }
  let input;
  try {
    input = JSON.parse(body);
  } catch {
    return send(400, { error: '无法读取输入' });
  }
  const previous = sessions.get(input?.session);
  const repo = previous?.repo ?? input?.repo,
    rev = previous?.pin ?? input?.rev;
  if (
    ![repo, rev].every((s) => typeof s === 'string' && s.trim() && !s.startsWith('-') && !/[\0-\x1f]/.test(s))
  )
    return send(400, { error: '需要 Git 仓库与版本。' });
  const key = randomBytes(16).toString('hex');
  const out = join(root, 'output', 'sessions', key);
  const local = join(
    root,
    'output',
    'universal',
    'venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  );
  const python = process.env.INVARIA_PYTHON || (existsSync(local) ? local : 'python');
  const args = ['-B', '-X', 'utf8', 'panorama/cli.py', repo.trim(), rev.trim(), '--out', out];
  if (previous) {
    if (!/^[1-9]\d{0,8}$/.test(input.pr) || !/^[a-f0-9]{40}$/.test(input.base))
      return send(400, { error: '请填写 PR 编号和完整的 base SHA。' });
    args.push('--pr', String(input.pr), '--base', input.base, '--attach', previous.out);
  }
  try {
    await run(python, args, {
      cwd: root,
      timeout: 300000,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const { pin } = JSON.parse(readFileSync(join(out, 'graph.json'), 'utf8'));
    sessions.set(key, { repo, pin, out });
    return send(200, { url: '/panorama/' + key });
  } catch (error) {
    const message =
      error.code === 'ENOENT'
        ? '请安装 Python 3.12 或指定 INVARIA_PYTHON。'
        : previous
          ? '无法验证 PR。请确认 base、当前 head 和 refs/pull/<编号>/head 均可读取。'
          : '无法生成全景。请检查仓库路径、版本和已安装的解析器。';
    console.warn(error.stderr?.split('\n').slice(-3).join('\n') || message);
    return send(422, { error: message });
  }
}
