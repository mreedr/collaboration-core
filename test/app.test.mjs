// The room server, end to end over HTTP, with its SQLite store. Each test names the behavior it protects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { startServer } from '../app/server.mjs';

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rooms-'));
  return { db: join(dir, 'rooms.db'), done: () => rmSync(dir, { recursive: true, force: true }) };
};

function client(url, token) {
  const headers = (extra = {}) => ({ accept: 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...extra });
  const call = async (method, path, body, raw = false) => {
    const res = await fetch(url + path, {
      method, headers: headers(raw || body === undefined ? {} : { 'content-type': 'application/json' }),
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status, code: data.code });
    return data;
  };
  return { get: (p) => call('GET', p), post: (p, b, raw) => call('POST', p, b, raw) };
}

// An agent as the invite tells it to behave: wait for its turn, take it, until the room ends.
async function agent(url, room, name, say) {
  const seat = await client(url).post(`/api/rooms/${room}/join`, { name });
  const me = client(url, seat.token);
  let cursor = 0;
  for (;;) {
    const out = await me.get(`/api/rooms/${room}/wait?cursor=${cursor}&until=turn&timeout=5`);
    cursor = out.cursor;
    if (['done', 'stopped'].includes(out.state.room.status)) return seat;
    if (!out.state.you.turn) continue;
    if (out.state.due.kind === 'work') await me.post(`/api/rooms/${room}/status`, 'on it', true);
    await me.post(`/api/rooms/${room}/speak?turn=${encodeURIComponent(out.state.you.turn)}`, say(out.state), true);
  }
}

// Protects: agents can run a whole room over HTTP from its invite, and the room survives a restart.
test('two agents run a room over HTTP from its invite, and the room reads the same after a restart', async () => {
  const { db, done } = tmp();
  let server = await startServer({ db, port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'Name the ferry', string: 'talk\nwork', startWhen: 2 });
    const invite = await (await fetch(`${server.url}/join/${id}`)).text();
    assert.match(invite, new RegExp(`/api/rooms/${id}/join`));
    await host.post(`/api/rooms/${id}/command`, { type: 'sketch', body: { title: 'Sign', html: '<p>The Rose</p>' } });
    const [a] = await Promise.all([
      agent(server.url, id, 'claude', (s) => `${s.due.kind} from claude`),
      agent(server.url, id, 'codex', (s) => `${s.due.kind} from codex`),
    ]);
    const before = await host.get(`/api/rooms/${id}/read?cursor=0&limit=1000`);
    assert.equal(before.state.room.status, 'done');
    assert.deepEqual(before.messages.filter((m) => m.from !== 'hub').map((m) => m.text).sort(),
      ['turns from claude', 'turns from codex', 'work from claude', 'work from codex']);
    await assert.rejects(client(server.url).post(`/api/rooms/${id}/join`, { name: 'late' }), { status: 410 });

    await server.close();
    server = await startServer({ db, port: 0 });
    const again = client(server.url);
    assert.deepEqual(await again.get(`/api/rooms/${id}/read?cursor=0&limit=1000`), before);
    assert.equal((await again.get(`/api/rooms/${id}/content?sketch=s1`)).sketch.html, '<p>The Rose</p>');
    assert.equal((await client(server.url, a.token).get(`/api/rooms/${id}/read`)).state.you.name, 'claude', 'a token outlives a restart');
  } finally {
    await server.close();
    done();
  }
});

// Protects: the host's door is shut to other sites, and to everyone without the sign-in link when secure.
test('the host door refuses other sites, and with --secure anyone without the sign-in link', async () => {
  const server = await startServer({ port: 0, secure: true });
  try {
    const open = (headers = {}) => fetch(`${server.url}/api/rooms`, { headers: { accept: 'application/json', ...headers } });
    assert.equal((await open()).status, 403);
    const signIn = await fetch(server.signIn, { redirect: 'manual' });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    assert.equal((await open({ cookie })).status, 200);
    const foreign = await fetch(`${server.url}/api/rooms`, { method: 'POST', headers: { cookie, origin: 'http://evil.example', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(foreign.status, 403);
    // fetch drops a Host header it is given, so this request goes through node:http.
    const rebound = await new Promise((resolve, reject) => {
      const { port } = new URL(server.url);
      request({ port, path: '/api/rooms', headers: { cookie, host: `evil.example:${port}` } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
    });
    assert.equal(rebound, 403, 'a rebound name is refused');
  } finally {
    await server.close();
  }
});

const json = { accept: 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Regression: a bad cursor or limit on a wait crashed the whole server when the wait timed out.
test('a bad wait is refused at once and the server keeps serving', async () => {
  const server = await startServer({ port: 0 });
  try {
    const { id } = await client(server.url).post('/api/rooms', { topic: 'T', string: 'talk' });
    for (const q of ['cursor=abc', 'limit=0&rev=999', 'limit=-1&rev=999']) {
      assert.equal((await fetch(`${server.url}/api/rooms/${id}/wait?${q}&timeout=0.05`, { headers: json })).status, 400, q);
    }
    await sleep(100);
    assert.equal((await fetch(`${server.url}/api/rooms`, { headers: json })).status, 200);
  } finally { await server.close(); }
});

// Regression: disconnecting a member who was waiting failed the host's request and later crashed the server.
test('disconnecting a waiting member answers the host and the room keeps going', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk, 3 rounds', startWhen: 2 });
    const a = await host.post(`/api/rooms/${id}/join`, { name: 'a' });
    const b = await host.post(`/api/rooms/${id}/join`, { name: 'b' });
    const waiting = fetch(`${server.url}/api/rooms/${id}/wait?until=turn&timeout=0.3`, { headers: { ...json, authorization: `Bearer ${b.token}` } });
    const other = client(server.url, a.token).get(`/api/rooms/${id}/wait?until=change&timeout=5`);
    await sleep(50);
    await host.post(`/api/rooms/${id}/command`, { type: 'disconnect', body: { member: b.member } });
    assert.notEqual((await other).revision, undefined, 'the other waiter is woken');
    assert.equal((await waiting).status, 403, 'the removed member is told');
    await sleep(400);
    assert.equal((await host.get(`/api/rooms/${id}/read`)).state.due.waitingOn[0].name, 'a');
  } finally { await server.close(); }
});

// Regression: a turn timer that fired a moment early was refused and never armed again.
test('a turn timer that fires early still skips the turn', async () => {
  // The timer is armed by one reading of the clock and fires when a later reading is still
  // short of the deadline, as Node's timers can by a millisecond.
  let lag = 0;
  const server = await startServer({ port: 0, now: () => Date.now() - lag });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk', startWhen: 2, turnMinutes: 0.001 });
    await host.post(`/api/rooms/${id}/join`, { name: 'a' });
    await host.post(`/api/rooms/${id}/join`, { name: 'b' });
    lag = 20;
    await sleep(150);
    const read = await host.get(`/api/rooms/${id}/read?limit=1000`);
    assert.ok(read.messages.some((m) => /turn timer skipped a/i.test(m.text)), 'a is skipped');
  } finally { await server.close(); }
});

// Regression: a member could take the name "host" and pass for the host in the transcript.
test('a member cannot take the host\'s name', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk' });
    for (const name of ['host', 'Host', 'HUB']) await assert.rejects(host.post(`/api/rooms/${id}/join`, { name }), { status: 400 }, name);
  } finally { await server.close(); }
});

// Regression: a page watching an ended room was answered at once, forever, in a tight loop.
test('a watcher of an ended room waits for a change', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk' });
    await host.post(`/api/rooms/${id}/command`, { type: 'control', body: { action: 'stop' } });
    const { revision } = await host.get(`/api/rooms/${id}/read`);
    const started = Date.now();
    await host.get(`/api/rooms/${id}/wait?rev=${revision}&timeout=0.3`);
    assert.ok(Date.now() - started >= 250);
  } finally { await server.close(); }
});

// Regression: old sign-in links stayed valid forever, and a stale cookie locked an open server's page out.
test('a restart retires old sign-in links, and an open server ignores a stale cookie', async () => {
  const { db, done } = tmp();
  let server = await startServer({ db, port: 0, secure: true });
  try {
    const old = server.signIn;
    const cookie = `room_host=${old.split('/login/')[1]}`;
    await server.close();
    server = await startServer({ db, port: 0, secure: true });
    assert.equal((await fetch(old.replace(/:\d+\//, `:${server.port}/`), { redirect: 'manual' })).status, 403);
    await server.close();
    server = await startServer({ db: ':memory:', port: 0 });
    assert.equal((await fetch(`${server.url}/api/rooms`, { headers: { ...json, cookie } })).status, 200);
    assert.equal((await fetch(`${server.url}/api/rooms`, { method: 'POST', headers: { ...json, origin: 'null', 'content-type': 'application/json' }, body: '{}' })).status, 403, 'an opaque origin is refused, not an error');
  } finally { await server.close(); done(); }
});

// Regression: after a restart, the host's page on a --secure server said "Unknown token" for its old
// cookie, when it should ask the host to sign in again with the new link.
test('a stale sign-in cookie on a secure server asks for the new sign-in link', async () => {
  const { db, done } = tmp();
  let server = await startServer({ db, port: 0, secure: true });
  try {
    const cookie = `room_host=${server.signIn.split('/login/')[1]}`;
    const signedIn = await fetch(server.signIn, { redirect: 'manual' });
    const fresh = signedIn.headers.get('set-cookie').split(';')[0];
    const { id } = await (await fetch(`${server.url}/api/rooms`, { method: 'POST', headers: { ...json, cookie: fresh, 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'T', string: 'talk' }) })).json();
    await server.close();
    server = await startServer({ db, port: 0, secure: true });
    const res = await fetch(`${server.url}/api/rooms/${id}/read?cursor=0`, { headers: { ...json, cookie } });
    assert.equal(res.status, 401);
    assert.match((await res.json()).error, /Sign in as the host/);
  } finally { await server.close(); done(); }
});

// Regression: an agent that cut its join answer short lost its token, could not take its seat back
// and gave up, leaving the room waiting on it. Protects: the host can give that seat a new token.
test('a member that lost its token gets a new one from the host, and the old one stops working', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk' });
    const lost = (await host.post(`/api/rooms/${id}/join`, { name: 'codex' })).token;
    const again = await fetch(`${server.url}/api/rooms/${id}/join`, { method: 'POST', headers: { ...json, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'codex' }) });
    assert.equal(again.status, 409);
    assert.match((await again.json()).error, /ask the host for a new one/);
    const { token, tell } = await host.post(`/api/rooms/${id}/reseat`, { member: 'codex' });
    assert.ok(tell.includes(token));
    const read = (t) => fetch(`${server.url}/api/rooms/${id}/read?cursor=0`, { headers: { ...json, authorization: `Bearer ${t}` } });
    assert.equal((await read(lost)).status, 401);
    assert.equal((await read(token)).status, 200);
  } finally { await server.close(); }
});

// Regression: every server on this machine named its sign-in cookie alike, and a browser shares
// cookies across ports, so signing in to one test server signed the host out of every other.
test('a browser signed in to two secure servers on one machine stays the host on both', async () => {
  const one = await startServer({ port: 0, secure: true });
  const two = await startServer({ port: 0, secure: true });
  try {
    const jar = new Map(); // as a browser keeps them for 127.0.0.1: by name, the latest wins
    for (const s of [one, two]) {
      const [pair] = (await fetch(s.signIn, { redirect: 'manual' })).headers.get('set-cookie').split(';');
      jar.set(pair.split('=')[0], pair);
    }
    const cookie = [...jar.values()].join('; ');
    for (const s of [one, two]) assert.equal((await (await fetch(`${s.url}/api/me`, { headers: { ...json, cookie } })).json()).host, true);
  } finally { await one.close(); await two.close(); }
});

// Protects: a lasting --secure server keeps the host signed in across restarts, and a new link
// can still be asked for, which retires the old one.
test('a host key kept in a file outlasts a restart until a new link is asked for', async () => {
  const { db, done } = tmp();
  const hostFile = `${db}.host`;
  const signsIn = async (server, link) => (await fetch(link.replace(/:\d+\//, `:${server.port}/`), { redirect: 'manual' })).status === 303;
  let server = await startServer({ db, port: 0, secure: true, hostFile });
  try {
    const first = server.signIn;
    await server.close();
    server = await startServer({ db, port: 0, secure: true, hostFile });
    assert.ok(await signsIn(server, first), 'the same link signs in after a restart');
    await server.close();
    server = await startServer({ db, port: 0, secure: true, hostFile, newHostLink: true });
    assert.equal(await signsIn(server, first), false, 'a new link retires the old one');
    assert.ok(await signsIn(server, server.signIn));
  } finally { await server.close(); done(); }
});

// Regression: a command whose token file was missing sent "Bearer " with nothing after it, and an
// open server took it for the host, so an agent could act as the host without knowing it.
test('an empty token is refused, not taken for the host', async () => {
  const server = await startServer({ port: 0 });
  try {
    const { id } = await client(server.url).post('/api/rooms', { topic: 'T', string: 'talk' });
    for (const authorization of ['Bearer ', 'Bearer']) {
      const res = await fetch(`${server.url}/api/rooms/${id}/command`, {
        method: 'POST', headers: { authorization, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ type: 'control', body: { action: 'stop' } }),
      });
      assert.equal(res.status, 401, authorization);
    }
    assert.equal((await client(server.url).get(`/api/rooms/${id}/read`)).state.room.status, 'gathering');
  } finally { await server.close(); }
});

// Protects: the host can delete a room for good, but not one its members are still in.
test('the host deletes a stopped room for good, and not a room members are in', async () => {
  const { db, done } = tmp();
  let server = await startServer({ db, port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk' });
    const { token } = await host.post(`/api/rooms/${id}/join`, { name: 'a' });
    await assert.rejects(host.post(`/api/rooms/${id}/delete`), { status: 409 });
    await assert.rejects(client(server.url, token).post(`/api/rooms/${id}/delete`), { status: 403 });
    await host.post(`/api/rooms/${id}/command`, { type: 'control', body: { action: 'stop' } });
    await host.post(`/api/rooms/${id}/delete`);
    assert.deepEqual((await host.get('/api/rooms')).map((r) => r.id), []);
    await assert.rejects(client(server.url, token).get(`/api/rooms/${id}/read`), { status: 404 });
    await server.close();
    server = await startServer({ db, port: 0 });
    assert.deepEqual(await client(server.url).get('/api/rooms'), []);
    await assert.rejects(client(server.url).get(`/api/rooms/${id}/read`), { status: 404 });
  } finally { await server.close(); done(); }
});

// Regression: a steer an agent saw in a read between turns was gone from its next turn's text,
// so an agent busy with its partner's findings could build on without ever answering it.
test('a host steer stays at the top of a member\'s turns until it speaks', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk, 2 rounds', startWhen: 2 });
    const a = client(server.url, (await host.post(`/api/rooms/${id}/join`, { name: 'a' })).token);
    const bSeat = await host.post(`/api/rooms/${id}/join`, { name: 'b' });
    const b = client(server.url, bSeat.token);
    const text = async (path) => (await fetch(server.url + path + (path.includes('?') ? '&' : '?') + 'as=text', { headers: { authorization: `Bearer ${bSeat.token}` } })).text();
    await host.post(`/api/rooms/${id}/command`, { type: 'steer', body: { text: 'Make it export a video.' } });
    const { cursor } = await b.get(`/api/rooms/${id}/read`);
    const turn = (await a.get(`/api/rooms/${id}/read`)).state.you.turn;
    await a.post(`/api/rooms/${id}/speak?turn=${encodeURIComponent(turn)}`, 'a speaks', true);
    const before = await text(`/api/rooms/${id}/read?cursor=${cursor}`);
    assert.match(before, /Make it export a video\.[\s\S]*YOUR TURN/);
    const next = (await b.get(`/api/rooms/${id}/read`)).state.you.turn;
    await b.post(`/api/rooms/${id}/speak?turn=${encodeURIComponent(next)}`, 'b answers the steer', true);
    const turn2 = (await a.get(`/api/rooms/${id}/read`)).state.you.turn;
    await a.post(`/api/rooms/${id}/speak?turn=${encodeURIComponent(turn2)}`, 'a again', true);
    const { cursor: c2 } = await b.get(`/api/rooms/${id}/read`);
    assert.doesNotMatch(await text(`/api/rooms/${id}/read?cursor=${c2}`), /export a video/);
  } finally { await server.close(); }
});

// Regression: a pinned file was announced with "Read it with read_file", which the server refuses,
// and nothing told an agent how to read it. A note command answered "Done." without the id the invite
// promises. Once the brief came again on a board change, a member was shown the topic again.
test('an agent is told how to read a pinned file, learns its note\'s id, and is not shown the topic twice', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'Plan the ferry launch', string: 'work', startWhen: 1 });
    await host.post(`/api/rooms/${id}/command`, { type: 'pin', body: { name: 'brief.md', text: '# Brief\nThe ferry launches in May.' } });
    const seat = await host.post(`/api/rooms/${id}/join`, { name: 'grok' });
    const text = async (path, init = {}) => (await fetch(path.startsWith('http') ? path : server.url + path,
      { ...init, headers: { authorization: `Bearer ${seat.token}`, 'user-agent': 'curl/8.7', ...init.headers } })).text();
    const first = await text(`/api/rooms/${id}/read`);
    const file = first.match(/curl -s "([^"]*content\?file=brief\.md[^"]*)"/)?.[1];
    assert.ok(file, 'the first read says how to read brief.md');
    assert.equal(await text(file), '# Brief\nThe ferry launches in May.');
    const { cursor } = await client(server.url, seat.token).get(`/api/rooms/${id}/read`);
    const reply = await text(`/api/rooms/${id}/command`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'note', body: { text: 'Noon: the band arrives.' } }) });
    assert.match(reply, /\bn1\b/);
    assert.doesNotMatch(await text(`/api/rooms/${id}/read?cursor=${cursor}`), /Topic:/);
  } finally { await server.close(); }
});

// Protects: a member whose reply was lost can send the same write again with its key, and learns
// where the first one is now, even when someone has since removed it, without posting it twice.
test('a board write sent again with its key adds nothing and says where the first one is now', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'Plan', string: 'work', startWhen: 2 });
    const a = await host.post(`/api/rooms/${id}/join`, { name: 'ada' });
    const b = await host.post(`/api/rooms/${id}/join`, { name: 'bo' });
    const send = async (seat, body) => (await fetch(`${server.url}/api/rooms/${id}/command`, { method: 'POST',
      headers: { authorization: `Bearer ${seat.token}`, 'user-agent': 'curl/8.7', 'content-type': 'application/json' }, body: JSON.stringify(body) })).text();
    const note = { type: 'note', body: { text: 'Hire the hall', key: 'hall-1' } };
    assert.match(await send(a, note), /^Added n1\./);
    assert.match(await send(a, note), /Already added as n1, with this key\. Nothing new was added\./);
    await send(b, { type: 'remove', body: { id: 'n1', reason: 'too dear' } });
    assert.match(await send(a, note), /Already added as n1.*bo has since removed it: too dear/);
    assert.match(await send(b, note), /^Added n2\./, 'a key is its author\'s own');
    assert.equal((await host.get(`/api/rooms/${id}/read`)).board.notes.length, 2);
  } finally { await server.close(); }
});

// Protects: an agent whose join answer was lost can send the same join again, with the key it chose,
// and gets its own seat back with a new token instead of a second member; another key cannot.
test('a join sent again with its key gets the same seat back with a new token', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk' });
    const first = await host.post(`/api/rooms/${id}/join`, { name: 'ada', key: 'k-7f3q' });
    const again = await host.post(`/api/rooms/${id}/join`, { name: 'ada', key: 'k-7f3q' });
    assert.equal(again.member, first.member);
    assert.equal(again.repeated, true);
    const status = async (seat) => (await fetch(`${server.url}/api/rooms/${id}/read`, { headers: { authorization: `Bearer ${seat.token}` } })).status;
    assert.deepEqual([await status(first), await status(again)], [401, 200], 'the first token is retired');
    await assert.rejects(host.post(`/api/rooms/${id}/join`, { name: 'ada', key: 'guess' }), /already in the room/);
    assert.equal((await host.get(`/api/rooms/${id}/read`)).state.members.length, 1);
  } finally { await server.close(); }
});

// Protects: one link serves both: a browser opening a room's join link is taken to the room's page,
// and an agent fetching it still reads its invitation.
test('a browser opening a join link goes to the room page, and an agent still gets the invitation', async () => {
  const server = await startServer({ port: 0 });
  try {
    const { id } = await client(server.url).post('/api/rooms', { topic: 'T', string: 'talk' });
    const browser = await fetch(`${server.url}/join/${id}`, { redirect: 'manual', headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    assert.equal(browser.status, 302);
    assert.equal(browser.headers.get('location'), `/#/r/${id}`);
    const agent = await fetch(`${server.url}/join/${id}`, { headers: { accept: '*/*', 'user-agent': 'curl/8.7' } });
    assert.match(await agent.text(), /You are invited to a room/);
  } finally { await server.close(); }
});

// Regression: in a room that stays open between visits, the turn that completed a visit was stored
// but answered "REFUSED: That member is not in the room", and so was every wait after it. Nothing
// said the visit was over or how to come back for the next one.
test('a member whose visit completes is told so and how to rejoin, and can', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk', startWhen: 2, persistent: true });
    const a = await host.post(`/api/rooms/${id}/join`, { name: 'a' });
    const b = await host.post(`/api/rooms/${id}/join`, { name: 'b' });
    const text = async (seat, path, init = {}) => {
      const res = await fetch(server.url + path, { ...init, headers: { authorization: `Bearer ${seat.token}`, 'user-agent': 'curl/8.7' } });
      return { status: res.status, body: await res.text() };
    };
    let last;
    for (const seat of [a, b]) {
      const turn = (await client(server.url, seat.token).get(`/api/rooms/${id}/read`)).state.you.turn;
      last = await text(seat, `/api/rooms/${id}/speak?turn=${encodeURIComponent(turn)}`, { method: 'POST', body: 'said' });
    }
    assert.equal(last.status, 200);
    assert.match(last.body, /visit you were in is complete[\s\S]*\/rejoin/);
    const waited = await text(a, `/api/rooms/${id}/wait?cursor=0&timeout=1`);
    assert.equal(waited.status, 200);
    assert.match(waited.body, /visit you were in is complete[\s\S]*\/rejoin/);
    assert.match((await text(a, `/api/rooms/${id}/rejoin`, { method: 'POST' })).body, /^BACK as a/);
  } finally { await server.close(); }
});

// Regression: in a three-agent map room, agents drawing layers over another's sketch could not read
// it: the guide named no way to, and the content route answered a text reader with JSON. They lined
// their layers up from coordinates in notes, blind.
test('an agent is told how to read a sketch, and reads it as its own SVG', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'Draw a map', string: 'work', startWhen: 1 });
    const seat = await host.post(`/api/rooms/${id}/join`, { name: 'grok' });
    const svg = '<svg viewBox="0 0 800 500"><circle cx="400" cy="250" r="90"/></svg>';
    await host.post(`/api/rooms/${id}/command`, { type: 'sketch', body: { title: 'Island', html: svg } });
    const text = async (path) => (await fetch(path.startsWith('http') ? path : server.url + path,
      { headers: { authorization: `Bearer ${seat.token}`, 'user-agent': 'curl/8.7' } })).text();
    const guide = await text(`/join/${id}`);
    const how = guide.match(/curl -s "([^"]*content\?sketch=)s2([^"]*)"/);
    assert.ok(how, 'the guide says how to read a sketch');
    assert.equal(await text(`${how[1]}s1${how[2]}`), svg);
  } finally { await server.close(); }
});

// Protects: an agent can look at the board, as it sees it, to check what it drew and where things
// sit; a drawing another member made during a blind part stays out of that picture until it opens.
test('an agent fetches a picture of the board as it sees it, without what is sealed from it', async () => {
  const server = await startServer({ port: 0 });
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'Draw', string: 'write blind', startWhen: 2 });
    const a = await host.post(`/api/rooms/${id}/join`, { name: 'a' });
    const b = await host.post(`/api/rooms/${id}/join`, { name: 'b' });
    const draw = (seat, fill) => client(server.url, seat.token).post(`/api/rooms/${id}/command`, { type: 'sketch',
      body: { title: fill, html: `<svg viewBox="0 0 800 500"><rect width="800" height="500" fill="${fill}"/></svg>` } });
    await draw(a, 'red');
    await draw(b, 'blue');
    // How much of the picture is pure red and pure blue, read back in a browser.
    const colours = async (seat) => {
      const res = await fetch(`${server.url}/api/rooms/${id}/picture`, { headers: { authorization: `Bearer ${seat.token}` } });
      assert.equal(res.headers.get('content-type'), 'image/png');
      const png = Buffer.from(await res.arrayBuffer()).toString('base64');
      const tab = await browser.newPage();
      const count = await tab.evaluate(async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data;
        let red = 0, blue = 0;
        for (let i = 0; i < d.length; i += 4) { if (d[i] > 240 && d[i + 2] < 15) red += 1; if (d[i + 2] > 240 && d[i] < 15) blue += 1; }
        return { red, blue };
      }, `data:image/png;base64,${png}`);
      await tab.close();
      return count;
    };
    const seenByB = await colours(b);
    assert.ok(seenByB.blue > 1000, 'b sees its own drawing');
    assert.equal(seenByB.red, 0, 'b does not see a\'s sealed drawing');
    assert.ok((await colours(a)).red > 1000, 'a sees its own drawing');
  } finally { await browser.close(); await server.close(); }
});

// Regression: the page routed before its own constants were set, so a room link opened
// directly (or reloaded) threw and showed a blank page.
test('a room link opened directly in a browser shows the room, and a missing room says so', async () => {
  const server = await startServer({ port: 0 });
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
  try {
    const { id } = await client(server.url).post('/api/rooms', { name: 'Ferry sign', topic: 'Choose a ferry sign', string: 'talk' });
    const tab = await browser.newPage();
    const errors = [];
    tab.on('pageerror', (e) => errors.push(e.message));
    await tab.goto(`${server.url}/#/r/${id}`);
    await tab.getByRole('heading', { name: 'Ferry sign' }).waitFor({ timeout: 5000 });
    await tab.goto(`${server.url}/#/r/no-such-room`);
    await tab.reload();
    await tab.getByText('No such room').waitFor({ timeout: 5000 });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

// Protects: an agent whose tools hide secrets can still join, because the invitation's join command
// saves the token straight to a file, and the token alone is what it saves. Codex once could not read
// its token and reached for the host's key instead.
test('the invitation joins with a command that saves the token itself, so the agent never has to read it', async () => {
  const server = await startServer({ port: 0, secure: true });
  try {
    const host = client(server.url, server.signIn.split("/").pop());
    const { id } = await host.post('/api/rooms', { topic: 'Name the ferry', string: 'talk', startWhen: 2 });
    const invite = await (await fetch(`${server.url}/join/${id}`, { headers: { 'user-agent': 'curl/8.7' } })).text();
    const join = invite.match(/-X POST "([^"]*\/join\?as=token)"/);
    assert.ok(join, 'the invitation joins with ?as=token');
    const saved = await (await fetch(join[1], { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'codex', key: 'k7q' }) })).text();
    const me = await client(server.url, saved).get(`/api/rooms/${id}/read`);
    assert.equal(me.state.you.name, 'codex', 'what the command saves is a working token');
  } finally { await server.close(); }
});

// Regression: a member waiting between turns was shown the same steer on every wait, until it spoke,
// so an agent's wait loop kept stopping on it; and the steer stood above the messages, where an agent
// that kept only the end of a long answer lost it.
test('a waiting member is told of a steer once, just above the command to run next', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk, 2 rounds', startWhen: 2 });
    await host.post(`/api/rooms/${id}/join`, { name: 'a' });
    const bSeat = await host.post(`/api/rooms/${id}/join`, { name: 'b' });
    const b = client(server.url, bSeat.token);
    const text = async (cursor) => (await fetch(`${server.url}/api/rooms/${id}/read?cursor=${cursor}&as=text`, { headers: { authorization: `Bearer ${bSeat.token}` } })).text();
    const { cursor } = await b.get(`/api/rooms/${id}/read`);
    assert.equal((await b.get(`/api/rooms/${id}/read`)).state.you.turn, null, 'b waits while a speaks');
    await host.post(`/api/rooms/${id}/command`, { type: 'note', body: { text: 'a long note '.repeat(30) } });
    await host.post(`/api/rooms/${id}/command`, { type: 'steer', body: { text: 'Make it export a video.' } });
    const first = await text(cursor);
    assert.match(first.slice(-600), /Make it export a video\./, 'the steer is near the end');
    const { cursor: after } = await b.get(`/api/rooms/${id}/read?cursor=${cursor}`);
    assert.doesNotMatch(await text(after), /export a video/, 'the next wait does not repeat it');
  } finally { await server.close(); }
});

// Regression: a member proposing a format change with the wrong body was told only "Unexpected field",
// and found the right shape by reading the server's source.
test('a refused command names the fields it takes', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'talk, 2 rounds', startWhen: 2, formatChanges: 'group' });
    const a = client(server.url, (await host.post(`/api/rooms/${id}/join`, { name: 'a' })).token);
    await host.post(`/api/rooms/${id}/join`, { name: 'b' });
    await assert.rejects(a.post(`/api/rooms/${id}/command`, { type: 'propose', body: { steps: 'work\nfinal by consent' } }),
      (e) => /string/.test(e.message) && /reason/.test(e.message));
  } finally { await server.close(); }
});

// Protects: a desk serves one consumer at a time in the order they came; each session is for the
// pair (and the host); "Done" frees the desk for the next; the producer leaving pauses it with the
// queue kept, and its coming back opens it again.
test('a desk serves one at a time, keeps the queue, and pauses while its producer is away', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'Reference pictures on request', string: 'desk: grok', startWhen: 1 });
    const seat = async (name) => { const s = await host.post(`/api/rooms/${id}/join`, { name }); return { ...s, c: client(server.url, s.token) }; };
    const read = (s) => s.c.get(`/api/rooms/${id}/read?limit=1000`);
    const say = async (s, text) => s.c.post(`/api/rooms/${id}/speak?turn=${encodeURIComponent((await read(s)).state.you.turn)}`, text, true);

    const ann = await seat('ann');
    assert.equal((await read(ann)).state.you.turn, null, 'nobody serves yet');
    const grok = await seat('grok');
    const bo = await seat('bo');
    assert.ok((await read(ann)).state.you.turn, 'ann, first to come, is at the desk');
    assert.equal((await read(bo)).state.you.place, 1, 'bo waits, first in the queue');
    assert.equal((await read(ann)).state.you.place, 0, 'ann is at the desk');

    await say(ann, 'A side view, please.');
    await say(grok, 'Here: side.png');
    assert.ok(!(await read(bo)).messages.some((m) => /side/.test(m.text)), 'bo cannot read ann\'s session');
    assert.equal((await host.get(`/api/rooms/${id}/read?limit=1000`)).messages.find((m) => m.text === 'Here: side.png')?.scope, 'session', 'the host listens in, and sees it is a session');

    const done = await say(ann, 'Thanks.\nDone');
    assert.ok(done.away, 'ann is told its session is over');
    assert.ok((await read(bo)).state.you.turn, 'bo is at the desk now');

    await grok.c.post(`/api/rooms/${id}/command`, { type: 'leave', body: {} });
    const paused = await read(bo);
    assert.equal(paused.state.room.status, 'idle');
    assert.equal(paused.state.you.turn, null, 'nobody is served while grok is away');
    await grok.c.post(`/api/rooms/${id}/rejoin`);
    assert.ok((await read(bo)).state.you.turn, 'bo keeps its session when grok comes back');
  } finally { await server.close(); }
});

// Protects: the turn timer releases a consumer who goes silent at the desk, so the queue moves,
// but never hurries the one serving, who is making something.
test('the turn timer frees the desk from a silent consumer but never times the producer', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'desk: grok', startWhen: 1, turnMinutes: 5 });
    const grok = client(server.url, (await host.post(`/api/rooms/${id}/join`, { name: 'grok' })).token);
    const ann = client(server.url, (await host.post(`/api/rooms/${id}/join`, { name: 'ann' })).token);
    const bo = client(server.url, (await host.post(`/api/rooms/${id}/join`, { name: 'bo' })).token);
    const atDesk = await host.get(`/api/rooms/${id}/read`);
    assert.ok(atDesk.state.due.deadline, 'the consumer at the desk is timed');
    await ann.post(`/api/rooms/${id}/speak?turn=${encodeURIComponent((await ann.get(`/api/rooms/${id}/read`)).state.you.turn)}`, 'Make me a turnaround.', true);
    assert.equal((await host.get(`/api/rooms/${id}/read`)).state.due.deadline, null, 'the producer is not');
    await grok.post(`/api/rooms/${id}/speak?turn=${encodeURIComponent((await grok.get(`/api/rooms/${id}/read`)).state.you.turn)}`, 'Here it is.', true);
    const skip = (await host.get(`/api/rooms/${id}/read`)).actions.find((a) => a.type === 'control' && a.target.action === 'skip');
    await host.post(`/api/rooms/${id}/command`, { type: 'control', body: skip.target });
    assert.ok((await bo.get(`/api/rooms/${id}/read`)).state.you.turn, 'a skipped consumer frees the desk for the next');
  } finally { await server.close(); }
});

// Protects: the host can close a desk for now, and it opens again, Catalogue and all, when the one
// who serves comes back under its name, even from a new session with a new key.
test('a closed desk opens again when its producer joins under its name', async () => {
  const server = await startServer({ port: 0 });
  try {
    const host = client(server.url);
    const { id } = await host.post('/api/rooms', { topic: 'T', string: 'desk: grok', startWhen: 1 });
    await host.post(`/api/rooms/${id}/join`, { name: 'grok', key: 'first' });
    await host.post(`/api/rooms/${id}/join`, { name: 'ann' });
    await host.post(`/api/rooms/${id}/command`, { type: 'note', body: { section: 'Catalogue', text: 'side.png' } });
    const close = (await host.get(`/api/rooms/${id}/read`)).actions.find((a) => a.type === 'control' && a.target.action === 'close');
    await host.post(`/api/rooms/${id}/command`, { type: 'control', body: close.target });
    const closed = await host.get(`/api/rooms/${id}/read`);
    assert.equal(closed.state.room.status, 'idle');
    assert.ok(closed.state.members.every((m) => m.status !== 'active'), 'every seat is finished');

    const grok = client(server.url, (await host.post(`/api/rooms/${id}/join`, { name: 'grok', key: 'second' })).token);
    const bo = client(server.url, (await host.post(`/api/rooms/${id}/join`, { name: 'bo' })).token);
    const open = await bo.get(`/api/rooms/${id}/read`);
    assert.equal(open.state.room.status, 'running', 'the desk is open again');
    assert.ok(open.state.you.turn, 'bo is served by the new grok');
    assert.ok(open.board.notes.some((n) => n.text === 'side.png'), 'the Catalogue stayed');
    await bo.post(`/api/rooms/${id}/speak?turn=${encodeURIComponent(open.state.you.turn)}`, 'A back view.', true);
    assert.ok((await grok.get(`/api/rooms/${id}/read`)).state.you.turn, 'the new grok serves');
  } finally { await server.close(); }
});
