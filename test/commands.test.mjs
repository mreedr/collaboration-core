import test from 'node:test';
import assert from 'node:assert/strict';
import { actionsFor, command, openRoom, read, transition, Refusal } from '../src/index.mjs';

function fixture(string, settings = {}) {
  let room = openRoom({ id: 'r', topic: 'Design', string, startWhen: 2, ...settings }, 10).room;
  assert.equal(room.revision, 0);
  function send(actor, type, body, dispatch = command) {
    const rev = room.revision;
    const out = dispatch(room, actor, type, body, 42);
    assert.equal(out.room.revision, rev + 1);
    room = JSON.parse(JSON.stringify(out.room));
  }
  const join = (id) => send('host', 'join', { id, name: id }, transition);
  const available = (actor, type, action) => actionsFor(room, actor).find((a) =>
    a.type === type && a.allowed && (!action || a.target.action === action));
  const target = (...args) => {
    const offered = available(...args);
    assert.ok(offered, 'Expected ' + args.join(' '));
    return offered.target;
  };
  const speak = (actor, text) => send(actor, 'speak', { ...target(actor, 'speak'), text });
  join('a');
  join('b');
  return { get room() { return room; }, send, join, speak, target, available };
}

function refused(s, code, ...args) {
  const original = structuredClone(s.room);
  assert.throws(() => s.send(...args), (e) => e instanceof Refusal && e.code === code, code);
  assert.deepEqual(s.room, original);
}

test('two host windows cannot accept a newer draft or reuse v1 across visits', () => {
  const s = fixture('final', { persistent: true });
  assert.equal(s.available('host', 'control', 'skip'), undefined);
  s.speak('a', 'Draft one');
  s.speak('b', 'consent');
  const first = s.target('host', 'decide');
  refused(s, 'invalid', 'host', 'decide', { accept: true });
  s.send('host', 'decide', { ...first, accept: false, note: 'Change the name' });
  s.speak('a', 'Draft two');
  s.speak('b', 'consent');
  const old = { ...first, accept: true };
  refused(s, 'stale-draft', 'host', 'decide', old);
  refused(s, 'stale-draft', 'host', 'decide', old, transition);
  s.send('host', 'decide', { ...s.target('host', 'decide'), accept: true });
  s.send('host', 'editFormat', { string: 'final' });
  s.join('c');
  s.join('d');
  s.speak('c', 'First draft of another visit');
  s.speak('d', 'consent');
  assert.equal(s.room.part.version, 1);
  refused(s, 'stale-draft', 'host', 'decide', old);
  const current = s.target('host', 'decide');
  s.send('host', 'note', { text: 'Keep this wording' });
  s.send('host', 'decide', { ...current, accept: true });
  assert.equal(s.room.idle.reason, 'completed');
});

test('parallel turns survive unrelated writes and reject retries against a different turn', () => {
  const s = fixture('write blind\ntalk');
  const turn = s.target('a', 'speak');
  s.send('host', 'note', { text: 'One idea each' });
  s.speak('b', 'sealed answer');
  assert.doesNotMatch(JSON.stringify(actionsFor(s.room, 'host')), /sealed answer/);
  refused(s, 'invalid', 'a', 'speak', { text: 'missing target' });
  s.send('a', 'speak', { ...turn, text: 'Ready' });
  refused(s, 'stale-turn', 'a', 'speak', { ...turn, text: 'Old' });
  assert.equal(actionsFor(s.room, 'b').find((a) => a.type === 'speak').code, 'not-due');
  assert.equal(s.available('b', 'control'), undefined);
  refused(s, 'forbidden', 'b', 'control', { action: 'stop' });
  refused(s, 'forbidden', 'host', 'join', { id: 'new', name: 'new' });
  refused(s, 'forbidden', 'host', 'tick', {});
  assert.throws(() => actionsFor(s.room, 'unknown'), { code: 'forbidden' });
});

test('named skips and their undo target the actual turn and skip', () => {
  const s = fixture('talk, 3 rounds');
  const skip = s.target('host', 'control', 'skip');
  s.send('host', 'control', skip);
  const undo = s.target('host', 'control', 'unskip');
  refused(s, 'stale-turn', 'host', 'control', skip);
  s.send('host', 'control', s.target('host', 'control', 'skip'));
  refused(s, 'not-open', 'host', 'control', undo);
  s.send('host', 'control', s.target('host', 'control', 'unskip'));
  assert.ok(s.available('b', 'speak'));
  assert.equal(s.available('host', 'control', 'unskip'), undefined);
});

test('question and proposal targets cannot be redirected or resolved twice', () => {
  const s = fixture('talk\ncritique');
  s.send('a', 'ask', { question: 'Which?', options: ['one', 'two'], required: true });
  const answer = { ...s.target('host', 'answer'), choice: 'one' };
  refused(s, 'invalid', 'host', 'answer', { ...answer, id: 'q2' });
  s.send('host', 'answer', answer);
  refused(s, 'not-open', 'host', 'answer', answer);
  s.send('b', 'propose', { string: 'build', reason: 'Develop the idea' });
  const choice = { ...s.target('host', 'resolveProposal'), accept: true };
  s.send('host', 'resolveProposal', choice);
  refused(s, 'not-open', 'host', 'resolveProposal', choice);
  assert.equal(s.room.steps[1].key, 'build');
});

test('legacy rooms gain a revision on their next successful command', () => {
  const s = fixture('talk');
  const legacy = structuredClone(s.room);
  delete legacy.revision;
  const out = command(legacy, 'host', 'control', { action: 'stop' }, 10);
  assert.equal(out.room.revision, 1);
  assert.throws(() => command(out.room, 'host', 'control', { action: 'start' }), { code: 'ended' });
  assert.ok(actionsFor(out.room, 'host').some((a) => a.target.action === 'reopen' && a.allowed));
});

test('restoring a skipped blind or choosing turn invalidates only that old response', () => {
  for (const string of ['write blind', '']) {
    const s = fixture(string);
    const stale = s.target('a', 'speak');
    const parallel = s.target('b', 'speak');
    for (const key of ['skip', 'unskip']) s.send('host', 'control', s.target('host', 'control', key));
    const text = string ? 'idea' : 'talk\nWhy: discuss';
    refused(s, 'stale-turn', 'a', 'speak', { ...stale, text });
    assert.deepEqual(s.target('b', 'speak'), parallel);
    s.send('b', 'speak', { ...parallel, text });
    s.speak('a', text);
  }
});

test('removing a pinned file refreshes the Board for a returning client', () => {
  const s = fixture('talk');
  s.send('host', 'pin', { name: 'brief', text: 'First draft' });
  const before = read(s.room, 'a');
  assert.equal(before.board.files.length, 1);
  s.send('host', 'unpin', { name: 'brief' });
  const after = read(s.room, 'a', before.cursor);
  assert.deepEqual(after.board.files, []);
  assert.equal(after.messages[0].kind, 'file');
});

test('large collections share one action and reject missing or departed items', () => {
  const s = fixture('talk');
  for (let i = 0; i < 10; i++) {
    s.send('host', 'note', { text: 'note ' + i });
    s.send('host', 'pin', { name: String(i), text: 'file' });
  }
  for (const [type, input] of [['markNote', 'id'], ['unpin', 'name'], ['disconnect', 'member']]) {
    const matches = actionsFor(s.room, 'host').filter((a) => a.type === type);
    assert.equal(matches.length, 1);
    assert.ok(matches[0].inputs.includes(input));
    refused(s, 'not-open', 'host', type, { [input]: 'unknown' });
  }
  s.send('host', 'markNote', { id: 'n2', important: true });
  s.send('host', 'disconnect', { member: 'a' });
  refused(s, 'not-open', 'host', 'disconnect', { member: 'a' });
  assert.equal(new Refusal('Missing', 404).code, 'not-found');
});

test('a Board edit preserves an undo and legacy skips without identity offer no unsafe undo', () => {
  const s = fixture('talk, 2 rounds');
  s.send('host', 'control', s.target('host', 'control', 'skip'));
  const undo = s.target('host', 'control', 'unskip');
  const legacy = structuredClone(s.room);
  delete legacy.part.skipId;
  assert.ok(!actionsFor(legacy, 'host').find((a) => a.target.action === 'unskip').allowed);
  s.send('host', 'note', { text: 'Aside' });
  s.send('host', 'control', undo);
});
