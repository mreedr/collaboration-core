import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../src/index.mjs';
import { check } from './schema.mjs';

// A room driven only through the public API, saved through JSON after every command
// as an adapter would.
function room(string, ids, input = {}) {
  let now = 1000;
  let r = core.openRoom({ id: 'r', topic: 'Topic', string, ...input }, now).room;
  const blobs = {};
  const send = (actor, type, body = {}) => {
    const out = core.transition(r, actor, type, body, ++now);
    Object.assign(blobs, out.blobs);
    r = JSON.parse(JSON.stringify(out.room));
  };
  for (const id of ids) send('host', 'join', { id, name: id.toUpperCase() });
  if (string) send('host', 'control', { action: 'start' });
  const api = {
    get room() { return r; },
    send,
    say: (id, text) => send(id, 'speak', { turn: core.read(r, id).state.you.turn, text }),
    // The first member due speaks; returns who spoke.
    next(text = (id) => `${id} says ${r.messages.length}`) {
      const id = core.read(r, 'host').state.due.waitingOn[0].id;
      api.say(id, typeof text === 'function' ? text(id) : text);
      return id;
    },
    read: (viewer, cursor, opts) => core.read(r, viewer, cursor, opts),
    blob: (key) => blobs[key],
  };
  return api;
}

const valid = (out) => assert.deepEqual(check(core.readSchema, JSON.parse(JSON.stringify(out))), []);
const ns = (out) => out.messages.map((m) => m.n);

// Read from cursor to the end, page by page, as a reconnecting client would.
function drain(api, viewer, cursor, limit) {
  const got = [];
  for (;;) {
    const out = api.read(viewer, cursor, { limit });
    valid(out);
    got.push(...out.messages);
    cursor = out.cursor;
    if (!out.more) return { got, cursor };
  }
}

function oneTwoFourAll() {
  const s = room('1-2-4-All', ['a', 'b', 'c', 'd']);
  for (const id of ['a', 'b', 'c', 'd']) s.say(id, `private idea of ${id}`);
  while (s.room.part.kind === 'groups' && s.room.part.size === 2) s.next((id) => `pair talk by ${id} at ${s.room.messages.length}`);
  while (s.room.part.kind === 'groups') s.next((id) => `four talk by ${id}`);
  return s;
}

test('a member who read up to just before All gets the other pair once, when All opens it', () => {
  const s = room('1-2-4-All', ['a', 'b', 'c', 'd']);
  for (const id of ['a', 'b', 'c', 'd']) s.say(id, `private idea of ${id}`);
  while (s.room.part.size === 2) s.next((id) => `pair talk by ${id} at ${s.room.messages.length}`);
  while (s.room.part.kind === 'groups') s.next((id) => `four talk by ${id}`);
  // All has opened: find where. a's cursor is the message before the opening.
  const reveal = s.room.messages.find((m) => m.kind === 'reveal' && m.refs?.length);
  const before = reveal.n - 1;
  const otherPair = s.room.messages.filter((m) => m.groupSize === 2 && !m.audience.includes('a'));
  const ownPair = s.room.messages.filter((m) => m.groupSize === 2 && m.audience.includes('a'));
  assert.ok(otherPair.length && ownPair.length);

  const out = s.read('a', before);
  valid(out);
  for (const m of otherPair) {
    const got = out.messages.filter((x) => x.n === m.n);
    assert.equal(got.length, 1, `${m.text} once`);
    assert.equal(got[0].openedIn, reveal.n);
    assert.equal(got[0].scope, 'opened');
  }
  for (const m of ownPair) assert.equal(ns(out).includes(m.n), false, 'its own pair talk is not sent again');
  assert.ok(ns(out).includes(reveal.n));

  // A member already past the opening has nothing old to receive.
  const after = s.read('a', reveal.n);
  for (const m of otherPair) assert.equal(ns(after).includes(m.n), false);

  // Same cursor, same answer.
  assert.deepEqual(s.read('a', before), out);
});

test('private notes never reach anyone else, in any read, page or history, even after the room ends', () => {
  const s = oneTwoFourAll();
  while (s.room.status === 'running') s.next('what stood out');
  assert.equal(s.room.status, 'done');
  for (const viewer of ['host', 'a', 'b', 'c', 'd']) {
    const seen = [];
    if (viewer === 'host' || s.room.members.find((m) => m.id === viewer).status === 'active') {
      const first = s.read(viewer, 0, { limit: 5 });
      seen.push(...first.messages);
      let before = first.history.before;
      for (let more = first.history.more; more;) {
        const h = core.content(s.room, viewer, { history: { before, limit: 3 } }).history;
        assert.deepEqual(check(core.contentSchema, h && { history: h }), []);
        seen.push(...h.messages);
        ({ before, more } = h);
      }
      seen.push(...drain(s, viewer, 1, 2).got);
    }
    const text = JSON.stringify(seen);
    for (const id of ['a', 'b', 'c', 'd']) {
      if (id !== viewer) assert.doesNotMatch(text, new RegExp(`private idea of ${id}`), `${viewer} never sees ${id}'s note`);
    }
    if (viewer !== 'host') assert.match(text, new RegExp(`private idea of ${viewer}`), 'its author does');
  }
});

test('paging forward from any cursor delivers each readable message exactly once', () => {
  const s = oneTwoFourAll();
  s.next('the first All turn');
  const total = s.room.messages.length;
  for (const viewer of ['host', 'a', 'c']) {
    const whole = drain(s, viewer, 1, 1000).got;
    assert.equal(new Set(whole.map((m) => m.n)).size, whole.length, 'no repeats in one read');
    for (const limit of [1, 2, 3, 7]) {
      for (const from of [1, 5, 9, total - 6]) {
        const paged = drain(s, viewer, from, limit).got.map((m) => m.n);
        const single = drain(s, viewer, from, 1000).got.map((m) => m.n);
        assert.deepEqual(paged, single, `${viewer} from ${from} by ${limit}`);
        assert.equal(new Set(paged).size, paged.length);
      }
    }
  }
});

test('the host listens in on groups, so opening them sends nothing twice', () => {
  const s = oneTwoFourAll();
  const pairs = s.room.messages.filter((m) => m.groupSize === 2);
  const { got } = drain(s, 'host', 1, 4);
  for (const m of pairs) assert.equal(got.filter((x) => x.n === m.n).length, 1);
  assert.ok(got.filter((x) => pairs.some((p) => p.n === x.n)).every((x) => x.openedIn === undefined));
  // While a pair is talking, the host already reads it; the other members do not.
  const live = room('1-2-4-All', ['a', 'b', 'c', 'd']);
  for (const id of ['a', 'b', 'c', 'd']) live.say(id, `idea ${id}`);
  live.next('pair secret');
  const said = live.room.messages.at(-1);
  assert.equal(said.text, 'pair secret');
  assert.ok(ns(live.read('host', said.n - 1)).includes(said.n));
  const outsider = ['a', 'b', 'c', 'd'].find((id) => !said.audience.includes(id));
  assert.equal(ns(live.read(outsider, said.n - 1)).includes(said.n), false);
});

test('a first read carries the brief, the Board index and the latest page; history goes further back', () => {
  const s = room('talk, 3 rounds\nfinal by consent', ['a', 'b'], { turnMinutes: 2 });
  s.send('a', 'note', { section: 'Ideas', text: 'Keep it local' });
  s.send('a', 'sketch', { title: 'Home', html: '<p>' + 'x'.repeat(5000) + '</p>' });
  s.send('host', 'pin', { name: 'brief.md', text: 'y'.repeat(3000) });
  for (let i = 0; i < 6; i++) s.next();
  const first = s.read('b', 0, { limit: 4 });
  valid(first);
  assert.equal(first.messages.length, 4);
  assert.equal(first.cursor, s.room.messages.length);
  assert.ok(first.brief && first.board && first.history.more);
  assert.equal(first.board.sketches[0].size, 5000 + 7);
  assert.equal(first.board.files[0].size, 3000);
  assert.doesNotMatch(JSON.stringify(first), /xxxxxxxxxx|yyyyyyyyyy/, 'no sketch HTML or file text in a read');
  assert.equal(core.content(s.room, 'b', { sketch: 's1' }, { blob: s.blob }).sketch.html.length, 5007);
  assert.equal(core.content(s.room, 'b', { file: 'brief.md' }, { blob: s.blob }).file.text.length, 3000);
  // A later read with no Board change leaves the Board out.
  const later = s.read('b', first.cursor);
  assert.equal(later.board, undefined);
  s.send('b', 'note', { text: 'A second note' });
  assert.equal(s.read('b', first.cursor).board.notes.length, 2);
  // History plus the first page is every readable message, once.
  const all = [...first.messages];
  let { before, more } = first.history;
  while (more) {
    const h = core.content(s.room, 'b', { history: { before, limit: 2 } }).history;
    all.unshift(...h.messages);
    ({ before, more } = h);
  }
  assert.deepEqual(all.map((m) => m.n), s.room.messages.map((m) => m.n).slice(0, first.cursor));
});

test('state is structured: who is due, progress, the viewer\'s turn and frame, and a deadline', () => {
  const s = room('talk, 2 rounds\nwrite blind\nfinal by consent: a', ['a', 'b'], { turnMinutes: 3 });
  let a = s.read('a', 0);
  valid(a);
  assert.equal(a.state.due.kind, 'turns');
  assert.deepEqual(a.state.due.waitingOn, [{ id: 'a', name: 'A' }]);
  assert.deepEqual(a.state.due.progress, { done: 0, total: 4, unit: 'turns' });
  assert.equal(a.state.you.turn, 's1.p1.t1');
  assert.match(a.state.you.frame, /Speak to the topic/);
  assert.equal(a.state.due.deadline, s.room.dueSince + 3 * 60000);
  assert.equal(s.read('b', 0).state.you.turn, null);
  assert.equal(s.read('host', 0).state.you.host, true);
  for (let i = 0; i < 4; i++) s.next();
  s.say('b', 'sealed b');
  a = s.read('a', 0);
  assert.equal(a.state.due.kind, 'blind');
  assert.deepEqual(a.state.due.progress, { done: 1, total: 2, unit: 'answers' });
  assert.equal(a.state.steps[1].state, 'now');
  assert.deepEqual(a.state.steps[1].progress, a.state.due.progress);
  assert.doesNotMatch(JSON.stringify([a, s.read('host', 0)]), /sealed b/, 'sealed work stays sealed');
  s.say('a', 'sealed a');
  assert.equal(s.read('host', 0).state.due.kind, 'draft');
  s.say('a', 'The draft.\nDECIDE: Pick | one - first | two - second');
  const host = s.read('host', 0);
  valid(host);
  assert.equal(host.state.part.version, 1);
  assert.equal(host.state.part.draft, s.room.messages.findLast((m) => m.kind === 'draft').n);
  assert.equal(host.state.due.kind, 'consent');
  assert.deepEqual(host.state.due.progress, { done: 0, total: 1, unit: 'votes' });
});

test('a read is a copy, refuses strangers and bad cursors with codes, and survives a JSON restore', () => {
  const s = room('talk', ['a', 'b']);
  const out = s.read('a', 0);
  out.state.members.length = 0;
  out.messages.length = 0;
  assert.equal(s.room.members.length, 2);
  assert.throws(() => s.read('zed', 0), (e) => e.code === 'forbidden' && e.status === 403);
  assert.throws(() => s.read('a', -1), (e) => e.code === 'invalid');
  assert.throws(() => s.read('a', 1.5), (e) => e.code === 'invalid');
  assert.throws(() => core.content(s.room, 'a', { sketch: 'nope' }), (e) => e.code === 'not-found');
  const restored = JSON.parse(JSON.stringify(s.room));
  assert.deepEqual(core.read(restored, 'b', 2), s.read('b', 2));
  s.send('a', 'leave');
  assert.throws(() => s.read('a', 0), (e) => e.code === 'forbidden');
  // A cursor past the end is a read with nothing new, not an error.
  const end = s.read('b', 10_000);
  assert.deepEqual(end.messages, []);
  assert.equal(end.cursor, s.room.messages.length);
});

test('every read and content result matches the published schema across a whole room', () => {
  const s = room('', ['a', 'b'], { startWhen: 2 });
  const viewers = () => ['host', ...s.room.members.filter((m) => m.status === 'active').map((m) => m.id)];
  const checkAll = () => { for (const v of viewers()) { valid(s.read(v, 0)); valid(s.read(v, 3)); } };
  checkAll();
  s.say('a', 'write blind\nfinal by consent\nWhy: try it');
  s.say('b', 'talk\nWhy: simple');
  checkAll();
  s.say('a', 'choose 1, 2: fine');
  s.say('b', 'choose 1: fine');
  checkAll();
  s.send('a', 'ask', { question: 'Which?', options: ['x - one', 'y - two'], required: false });
  s.send('a', 'propose', { string: 'talk', reason: 'more talk' });
  checkAll();
  // The proposal brings a change vote at the step boundary; keep the format there.
  while (s.room.status === 'running') { s.next(() => (s.room.part.kind === 'choosing' ? 'object: keep the format' : 'consent')); checkAll(); }
  assert.equal(s.room.status, 'host');
  valid(s.read('host', 0));
  checkAll();
});

test('a client opened after many notes still has the draft that Accept would accept', () => {
  const s = room('final by consent: a', ['a', 'b']);
  s.say('a', 'The plan we agree on.');
  s.say('b', 'consent');
  for (let i = 0; i < 51; i++) s.send('b', 'note', { text: `note ${i}` });
  const host = s.read('host', 0);
  valid(host);
  const draft = s.room.messages.find((m) => m.kind === 'draft');
  assert.equal(host.messages.some((m) => m.n === draft.n), false, 'the draft is older than the first page');
  assert.equal(host.state.part.draft, draft.n);
  assert.equal(host.state.part.draftText, 'The plan we agree on.');
  const decide = host.actions.find((a) => a.type === 'decide');
  assert.equal(decide.allowed, true);
  assert.equal(decide.target.draft, host.state.part.draft, 'Accept names the draft the client shows');
  assert.equal(core.content(s.room, 'host', { message: draft.n }).message.text, 'The plan we agree on.');
});

test('content gives one message only to a viewer who may read it, and every refusal has a published code', () => {
  const s = room('1-2-4-All', ['a', 'b', 'c', 'd']);
  for (const id of ['a', 'b', 'c', 'd']) s.say(id, `idea ${id}`);
  s.next('pair secret');
  const said = s.room.messages.at(-1);
  const outsider = ['a', 'b', 'c', 'd'].find((id) => !said.audience.includes(id));
  assert.equal(core.content(s.room, said.audience[0], { message: said.n }).message.text, 'pair secret');
  assert.equal(core.content(s.room, 'host', { message: said.n }).message.scope, 'group');
  const codes = [];
  const attempt = (f) => { try { f(); } catch (e) { codes.push(e.code); } };
  attempt(() => core.content(s.room, outsider, { message: said.n }));
  const note = s.room.messages.find((m) => m.text === `idea ${outsider === 'a' ? 'b' : 'a'}`);
  attempt(() => core.content(s.room, outsider, { message: note.n }));
  attempt(() => core.content(s.room, 'a', { message: 9999 }));
  attempt(() => core.content(s.room, 'a', { nothing: true }));
  attempt(() => s.read('nobody', 0));
  attempt(() => core.command(s.room, outsider, 'speak', { turn: 'old', text: 'late' }, 1e9));
  attempt(() => core.command(s.room, 'host', 'decide', { draft: 1, accept: true }, 1e9));
  attempt(() => core.command(s.room, 'host', 'control', { action: 'unskip' }, 1e9));
  assert.equal(codes.length, 8);
  for (const c of codes) assert.ok(core.CODES.includes(c), `${c} is published`);
  assert.equal(codes[0], 'not-found', 'another pair\'s talk is not found, not forbidden: its existence stays hidden');
  for (const a of [...s.read('host', 0).actions, ...s.read('a', 0).actions]) if (a.code) assert.ok(core.CODES.includes(a.code), a.code);
});

// Protects: a host choice can say what to look at and where, so the host can answer it.
test('a choice for the host carries what to look at, and the accepted result leaves it out', () => {
  const s = room('talk\nfinal by consent: a', ['a', 'b']);
  s.say('a', 'Thoughts.\nDECIDE: Which colour? | red - warm | blue - cool\nABOUT: Both at http://example.test/colours');
  s.say('b', 'Agreed.');
  assert.equal(s.read('host', 0).state.questions[0].about, 'Both at http://example.test/colours');
  s.say('a', 'The plan.\nDECIDE: Which sit? | D - shared | B - own\nABOUT: D left, B right: http://example.test/d-or-b.mp4\nDECIDE: Keep it? | yes - keep | no - drop');
  s.say('b', 'consent');
  const host = s.read('host', 0);
  valid(host);
  assert.equal(host.state.part.questions[0].about, 'D left, B right: http://example.test/d-or-b.mp4');
  assert.equal(host.state.part.questions[1].about, undefined);
  s.send('host', 'decide', { accept: true, answers: { [host.state.part.questions[0].id]: 'B', [host.state.part.questions[1].id]: 'yes' } });
  assert.equal(s.read('host', 0).brief.result.text, 'The plan.');
});
