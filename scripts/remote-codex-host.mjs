#!/usr/bin/env node
// Fixed-command SSH endpoint. No credentials or arbitrary shell command enter this protocol.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const MAX = 100 * 1024 * 1024, CHUNK = 512 * 1024;
const inside = (root, target) => { const r = path.relative(root, target); return r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r)); };
const denyPrivate = p => /(^|[\\/])(\.ssh|\.aws|\.azure|\.codex|\.git|\.env(?:\.[^\\/]*)?|credentials?[^\\/]*|tokens?[^\\/]*)([\\/]|$)/i.test(p);
export class RemoteFiles {
  constructor(root) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 }); this.root = fs.realpathSync(root); this.reads = new Map();
  }
  workspace(session) {
    if (!/^[a-f0-9]{64}$/.test(session)) throw new Error('Invalid session');
    const p = path.join(this.root, session); fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(p) !== p) throw new Error('Workspace symlink refused');
    return p;
  }
  check(session, file) {
    const root = this.workspace(session), real = fs.realpathSync(file);
    if (!inside(root, real) || denyPrivate(path.relative(root, real))) throw new Error('File is outside the authorized task');
    const s = fs.statSync(real); if (!s.isFile() || s.size > MAX) throw new Error('Unsupported file');
    return { real, s };
  }
  upload(p) {
    if (!/^[a-f0-9]{64}$/.test(p.sha256) || !/^[a-zA-Z0-9._-]{1,100}$/.test(p.name) || p.name === '.' || p.name === '..'
      || !Number.isSafeInteger(p.size) || p.size < 0 || p.size > MAX || !Number.isSafeInteger(p.offset) || p.offset < 0) throw new Error('Invalid upload');
    const root = this.workspace(p.session), dir = path.join(root, 'incoming'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(dir) !== dir) throw new Error('Upload symlink refused');
    const dest = path.join(dir, p.sha256 + '-' + p.name), tmp = dest + '.partial';
    for (const f of [dest, tmp]) {
      try { const s = fs.lstatSync(f); if (s.isSymbolicLink() || !s.isFile()) throw new Error('Upload target refused'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (fs.existsSync(dest)) { if (hash(fs.readFileSync(dest)) !== p.sha256) throw new Error('Existing upload changed'); return { path: dest, complete: true }; }
    const data = Buffer.from(p.data, 'base64');
    if (data.length > CHUNK || p.offset + data.length > p.size) throw new Error('Invalid upload chunk');
    const current = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
    if (p.offset > current) throw new Error('Upload gap');
    if (p.offset < current) {
      const old = Buffer.alloc(data.length), fd = fs.openSync(tmp, 'r');
      try { fs.readSync(fd, old, 0, old.length, p.offset); } finally { fs.closeSync(fd); }
      if (!old.equals(data)) throw new Error('Upload retry conflict');
    } else fs.appendFileSync(tmp, data, { mode: 0o600 });
    if (fs.statSync(tmp).size === p.size) {
      if (hash(fs.readFileSync(tmp)) !== p.sha256) throw new Error('Upload checksum mismatch');
      fs.renameSync(tmp, dest); return { path: dest, complete: true };
    }
    return { path: dest, complete: false };
  }
  metadata(p) {
    const { real, s } = this.check(p.session, p.path), sha256 = hash(fs.readFileSync(real));
    const after = fs.statSync(real); if (s.size !== after.size || s.mtimeMs !== after.mtimeMs) throw new Error('File changed');
    this.reads.set(real, { sha256, size: s.size, mtime: s.mtimeMs });
    return { sha256, size: s.size, name: path.basename(real) };
  }
  read(p) {
    const { real, s } = this.check(p.session, p.path), saved = this.reads.get(real);
    if (!saved || saved.sha256 !== p.sha256 || saved.size !== s.size || saved.mtime !== s.mtimeMs) throw new Error('File changed; restart verified transfer');
    if (!Number.isSafeInteger(p.offset) || p.offset < 0 || p.offset >= s.size) throw new Error('Invalid read offset');
    const data = Buffer.alloc(Math.min(CHUNK, s.size - p.offset)), fd = fs.openSync(real, 'r');
    try { if (fs.readSync(fd, data, 0, data.length, p.offset) !== data.length) throw new Error('Incomplete read'); } finally { fs.closeSync(fd); }
    return { data: data.toString('base64') };
  }
}
export function run(config) {
  if (process.env.SSH_ORIGINAL_COMMAND && process.env.SSH_ORIGINAL_COMMAND !== 'superagent-codex') throw new Error('Only the configured Codex endpoint is allowed');
  if (!path.isAbsolute(config.executable) || !path.isAbsolute(config.root) || !config.endpointId) throw new Error('Invalid endpoint config');
  fs.mkdirSync(config.root, { recursive: true, mode: 0o700 });
  const lock = path.join(config.root, 'connection.lock');
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Endpoint lock requires inspection');
    try { process.kill(pid, 0); throw new Error('Endpoint already connected'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; fs.unlinkSync(lock); }
  }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  process.once('exit', () => { if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock); });
  const files = new RemoteFiles(path.join(config.root, 'work')), registry = path.join(config.root, 'threads.json');
  const threads = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8')) : {};
  const save = () => { fs.writeFileSync(registry + '.tmp', JSON.stringify(threads), { mode: 0o600 }); fs.renameSync(registry + '.tmp', registry); };
  const env = { ...process.env, ...config.env };
  for (const k of ['CODEX_THREAD_ID','CODEX_SESSION_ID','CODEX_TOOL_CALL_ID','CODEX_APP_TOOLS_PIPE_PATH','CODEX_INTERNAL_ORIGINATOR_OVERRIDE']) delete env[k];
  const version = execFileSync(config.executable, ['--version'], { env, encoding: 'utf8', timeout: 10000 }).trim();
  if (version !== config.version) throw new Error('Pinned Codex version mismatch');
  const child = spawn(config.executable, ['app-server','--listen','stdio://'], { cwd: files.root, env, stdio: ['pipe','pipe','pipe'] });
  const pending = new Map(), serverRequests = new Set(); let closing = false;
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  const fail = (id, error) => send({ id, error: { code: -32602, message: error instanceof Error ? error.message : 'Invalid endpoint request' } });
  const stop = () => { if (closing) return; closing = true; child.stdin.end(); const timer = setTimeout(() => child.kill(), 5000); timer.unref(); };
  function lines(stream, fn) {
    let buffer = ''; stream.setEncoding('utf8'); stream.on('data', chunk => {
      buffer += chunk; if (Buffer.byteLength(buffer) > 64 * 1024 * 1024) { stop(); stream.destroy(); return; }
      for (let n; (n = buffer.indexOf('\n')) >= 0;) { const line = buffer.slice(0,n); buffer = buffer.slice(n+1); if (line.trim()) { try { fn(JSON.parse(line)); } catch { stop(); } } }
    });
  }
  lines(process.stdin, message => {
    try {
      const p = message.params ?? {}, method = message.method;
      if (method?.startsWith('superagent/')) {
        let result;
        if (method === 'superagent/info') result = { protocol: 1, endpointId: config.endpointId, version };
        else if (method === 'superagent/workspace') result = { path: files.workspace(p.session) };
        else if (method === 'superagent/upload') result = files.upload(p);
        else if (method === 'superagent/file') result = files.metadata(p);
        else if (method === 'superagent/read') result = files.read(p);
        else throw new Error('Unknown endpoint method');
        send({ id: message.id, result }); return;
      }
      if (!method) { if (!serverRequests.delete(message.id)) throw new Error('Unknown server request'); }
      else if (!['initialize','initialized','model/list','thread/start','thread/resume','thread/turns/list','turn/start','turn/interrupt'].includes(method)) throw new Error('Method not enabled on this endpoint');
      if (method === 'thread/start' || method === 'thread/resume') {
        if (p.sandbox !== 'read-only' && p.sandbox !== 'workspace-write') throw new Error('Remote sandbox must remain bounded');
        if (p.approvalPolicy !== 'never' || p.permissions || p.permissionProfile || p.sandboxPolicy) throw new Error('Permission override refused');
        if (typeof p.cwd !== 'string' || path.dirname(p.cwd) !== files.root || files.workspace(path.basename(p.cwd)) !== p.cwd) throw new Error('Invalid task workspace');
        if (method === 'thread/resume' && threads[p.threadId] !== p.cwd) throw new Error('Thread is not owned by this endpoint');
        // Never inherit the operator's broad MCP servers or desktop apps.
        p.config = { ...(p.config ?? {}), mcp_servers: {}, 'features.apps': false, 'features.multi_agent': false };
        if (message.id !== undefined) pending.set(message.id, { method, cwd: p.cwd });
      }
      if (['thread/turns/list','turn/start','turn/interrupt'].includes(method) && !threads[p.threadId]) throw new Error('Thread is not owned by this endpoint');
      if (method === 'turn/start' && ['cwd','sandboxPolicy','approvalPolicy','permissions','permissionProfile'].some(k => k in p)) throw new Error('Turn permission override refused');
      child.stdin.write(JSON.stringify(message) + '\n');
    } catch (error) { fail(message.id, error); }
  });
  lines(child.stdout, message => {
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (request.method === 'thread/start' && message.result?.thread?.id) { threads[message.result.thread.id] = request.cwd; save(); }
    }
    if (message.method && message.id !== undefined) serverRequests.add(message.id);
    send(message);
  });
  child.stderr.resume(); child.on('error', stop);
  child.on('close', code => { process.exitCode = code || 0; process.stdin.destroy(); });
  process.stdin.on('end', stop); process.stdin.on('error', stop); process.stdout.on('error', stop);
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { run(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))); }
  catch { process.stderr.write('Remote Codex endpoint failed to start; inspect its private configuration.\n'); process.exitCode = 1; }
}
