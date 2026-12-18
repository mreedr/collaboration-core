// The template layer in examples/, run whole: the server in its process, agents over HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReview } from '../examples/layer.mjs';

// An agent over HTTP, as the invite tells it: wait for its turn, take it, until the room ends.
async function agent(url, room, name) {
  const call = async (path, init = {}) => {
    const res = await fetch(url + path, { ...init, headers: { accept: 'application/json', ...init.headers } });
    return res.json();
  };
  const seat = await call(`/api/rooms/${room}/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
  const auth = { authorization: `Bearer ${seat.token}` };
  for (let cursor = 0; ;) {
    const out = await call(`/api/rooms/${room}/wait?cursor=${cursor}&until=turn&timeout=5`, { headers: auth });
    cursor = out.cursor;
    if (['done', 'stopped'].includes(out.state.room.status)) return;
    if (!out.state.you.turn) continue;
    const text = out.state.due.kind === 'consent' ? 'consent' : `${out.state.due.kind} from ${name}`;
    await call(`/api/rooms/${room}/speak?turn=${encodeURIComponent(out.state.you.turn)}`, { method: 'POST', headers: auth, body: text });
  }
}

// Protects: a layer built on collaboration-core/server hears every change without polling, acts as
// host in its own process, and ends with the accepted result in a file.
test('the template layer runs a review room to an accepted result written to a file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layer-'));
  const out = join(dir, 'result.md');
  const { server, room, link, finished } = await runReview({ topic: 'Review the plan', out, nudgeMinutes: 0, log: () => {} });
  try {
    assert.equal(link, `${server.url}/join/${room}`);
    await Promise.all([agent(server.url, room, 'claude'), agent(server.url, room, 'codex')]);
    const { status, result } = await finished;
    assert.equal(status, 'done');
    const draft = server.host.read(room, 'host', 0, { limit: 1000 }).messages.find((m) => m.kind === 'draft');
    assert.equal(result, draft.text);
    assert.equal(readFileSync(out, 'utf8'), `${draft.text}\n`);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
