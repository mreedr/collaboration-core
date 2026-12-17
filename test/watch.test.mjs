import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as core from '../src/index.mjs';

const run = promisify(execFile);
const watcher = new URL('../examples/watch.mjs', import.meta.url).pathname;

// The smallest adapter the contract allows: identity from a bearer token, the room in
// memory, read() served unchanged and client commands through the strict command().
function serve() {
  let now = 1000;
  let room = core.openRoom({ id: 'demo', name: 'Demo', topic: 'Agree a sign', string: 'final by consent: a' }, now).room;
  for (const id of ['a', 'b']) room = core.transition(room, 'host', 'join', { id, name: id.toUpperCase() }, ++now).room;
  room = core.transition(room, 'host', 'control', { action: 'start' }, ++now).room;
  const tokens = { 'tok-a-secret': 'a', 'tok-b-secret': 'b' };
  const server = createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const auth = req.headers.authorization?.replace(/^Bearer /, '');
    const viewer = auth ? tokens[auth] : 'host';
    const url = new URL(req.url, 'http://x');
    try {
      if (!viewer) return reply(401, { error: 'Unknown token.', code: 'forbidden' });
      if (req.method === 'GET' && url.pathname === '/api/rooms/demo/read') {
        return reply(200, core.read(room, viewer, Number(url.searchParams.get('cursor') ?? 0)));
      }
      if (req.method === 'POST' && url.pathname === '/api/rooms/demo/command') {
        let raw = '';
        for await (const c of req) raw += c;
        const { type, body } = JSON.parse(raw);
        room = core.command(room, viewer, type, body, ++now).room;
        return reply(200, { ok: true });
      }
      reply(404, { error: 'Not found.', code: 'not-found' });
    } catch (e) {
      reply(e.status ?? 500, { error: e.message, code: e.code ?? null });
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, get room() { return room; } })));
}

const watch = (url, args, token) => run(process.execPath, [watcher, url, 'demo', ...args], { env: { ...process.env, ...(token ? { HUB_TOKEN: token } : { HUB_TOKEN: '' }) } })
  .then((r) => r.stdout, (e) => e.stdout + e.stderr);

// The target a one-shot command must carry, read from what the watcher printed.
const targetOf = (out, type) => JSON.parse(out.match(new RegExp(`\\d+\\. ${type} (\\{[^\\n]*?\\})(?: needs|$)`, 'm'))[1]);

test('the terminal watcher follows a room and acts only through read and command', async (t) => {
  const hub = await serve();
  t.after(() => hub.server.close());

  let out = await watch(hub.url, ['--once'], 'tok-a-secret');
  assert.match(out, /Demo · A/);
  assert.match(out, /Your turn \(s1\.p1\.d1\)/);
  out = await watch(hub.url, ['--do', 'speak', JSON.stringify({ ...targetOf(out, 'speak'), text: 'Welcome aboard.' })], 'tok-a-secret');
  assert.match(out, /SENT speak/);

  out = await watch(hub.url, ['--once'], 'tok-b-secret');
  assert.match(out, /Welcome aboard\./);
  out = await watch(hub.url, ['--do', 'speak', JSON.stringify({ ...targetOf(out, 'speak'), text: 'consent' })], 'tok-b-secret');
  assert.match(out, /SENT speak/);

  // The host sees the draft from the read and accepts exactly that draft.
  out = await watch(hub.url, ['--once']);
  assert.match(out, /host-decide/);
  assert.match(out, /Draft 1 \(message \d+\):\nWelcome aboard\./);
  const observed = targetOf(out, 'decide');
  // A one-shot decision carries the draft it saw: an older draft number is refused, never switched.
  out = await watch(hub.url, ['--do', 'decide', JSON.stringify({ draft: observed.draft - 1, accept: true })]);
  assert.match(out, /REFUSED \(stale-draft\)/);
  out = await watch(hub.url, ['--do', 'decide', JSON.stringify({ ...observed, accept: true })]);
  assert.match(out, /SENT decide/);
  assert.equal(hub.room.status, 'done');

  // A refusal comes back with its code, and no output ever shows a token.
  out = await watch(hub.url, ['--do', 'note', JSON.stringify({ text: 'late', unexpected: 1 })], 'tok-a-secret');
  assert.match(out, /REFUSED \((invalid|ended|not-open)\)/);
  assert.doesNotMatch(out, /tok-.-secret/);
});
