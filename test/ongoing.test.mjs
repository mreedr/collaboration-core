// Rooms for ongoing work, and how an adapter stores them. Each test names the behavior it protects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pack, unpack, read, structureReport } from '../src/index.mjs';
import { drive, refused } from './drive.mjs';

// Protects: members can work away from the room at once, say what they are on, and see each
// report as it lands; the round waits only for those still working, and no timer hurries them.
test('a Work step: everyone works at once, reports are open as they arrive, and rounds wait for all', () => {
  const s = drive('work, 2 rounds\ntalk', ['a', 'b'], { turnMinutes: 1 });
  let state = s.state('a');
  assert.equal(state.due.kind, 'work');
  assert.deepEqual(s.due(), ['a', 'b']);
  assert.equal(state.due.deadline, null, 'nobody is timed out of work');

  s.send('a', 'status', { text: 'writing read.mjs' });
  const a = () => s.state('b').members.find((m) => m.id === 'a');
  assert.equal(a().doing, 'writing read.mjs');
  assert.equal(a().working, true);

  const cursor = s.room.messages.length;
  s.say('a', 'read.mjs is done; it needs the opened set');
  assert.deepEqual(s.read('b', cursor).messages.map((m) => [m.text, m.scope]), [['read.mjs is done; it needs the opened set', 'all']]);
  assert.equal(a().working, false);
  assert.deepEqual(s.state('a').due.progress, { done: 1, total: 2, unit: 'reports' });
  assert.equal(s.offered('a', 'speak'), undefined, 'one report a round');

  s.join('c');
  assert.deepEqual(s.due(), ['b', 'c'], 'a newcomer joins the work');
  s.say('b', 'b done');
  s.say('c', 'c done');
  state = s.state();
  assert.equal(state.part.round, 2);
  assert.deepEqual(s.due(), ['a', 'b', 'c']);

  s.control('skip');
  assert.deepEqual(s.due(), ['b', 'c']);
  s.control('unskip');
  assert.deepEqual(s.due().sort(), ['a', 'b', 'c'], 'unskip gives the report back');
  for (const id of ['a', 'b', 'c']) s.say(id, 'round 2 report');
  assert.equal(s.state().part.kind, 'turns');

  s.send('a', 'status', { text: '' });
  assert.equal(a().doing, null);
});

// Protects: a continuous room does not end with its format; it chooses what comes next, until the host ends it.
test('a continuous room chooses again when its format is done, and ends only when the host finishes it', () => {
  const s = drive('talk', ['a', 'b'], { continuous: true });
  s.say('a', 'first');
  s.say('b', 'second');
  let state = s.state('a');
  assert.equal(state.room.status, 'running');
  assert.equal(state.part.kind, 'choosing');
  assert.equal(state.part.next, true);
  assert.match(state.you.frame, /next/);
  assert.notEqual(state.you.turn, null);

  s.say('a', 'work\nWhy: build what we agreed');
  s.say('b', 'work\nWhy: same');
  s.say('a', 'choose 1: yes');
  s.say('b', 'choose 1: yes');
  state = s.state();
  assert.deepEqual(state.steps.map((x) => [x.key, x.state]), [['talk', 'done'], ['work', 'now']]);
  assert.equal(state.due.kind, 'work');

  s.control('finish');
  assert.equal(s.state().room.status, 'done');
  assert.equal(s.offered('host', 'control', 'finish'), undefined);

  assert.equal(s.offered('a', 'speak'), undefined);
  const plain = drive('talk', ['a']);
  refused(() => plain.send('host', 'control', { action: 'finish' }), 'not-open');
});

// Regression: a host who accepted a final meaning "stop here" still sat through the steps left,
// then a continuous room's vote on what comes next. Accepting with end closes the room there.
test('accepting a final can end the room, without the steps left or a next format', () => {
  const s = drive('final by consent\ntalk', ['a', 'b'], { continuous: true });
  s.say('a', 'The summary');
  s.say('b', 'consent');
  const decide = s.offered('host', 'decide');
  s.send('host', 'decide', { ...decide.target, accept: true, end: true });
  const state = s.state();
  assert.equal(state.room.status, 'done');
  assert.deepEqual(state.steps.map((x) => [x.key, x.state]), [['final', 'done']]);
  assert.equal(s.offered('a', 'speak'), undefined);
});

// Regression: the brief carried an accepted result only for a persistent room, and only its first
// 800 characters, and only on a first read, so a room's Board showed nothing of a
// 13,000-character final, before a reload or after one.
test('the brief carries the whole accepted result, in a room that is not persistent too, to a page already open', () => {
  const s = drive('final by consent', ['a', 'b']);
  const story = Array.from({ length: 40 }, (_, i) => `Beat ${i + 1}: the ferry leaves the harbour.`).join('\n');
  s.say('a', `${story}\nDECIDE: Keep the band? | keep | strike`);
  s.say('b', 'consent');
  const open = s.read('host').cursor;
  s.send('host', 'decide', { ...s.offered('host', 'decide').target, accept: true });
  assert.equal(s.state().room.status, 'done');
  assert.equal(s.read('host', open).brief?.result.text, story, 'a page already open is sent the result');
  assert.equal(s.read('a').brief.result.text, story);
});

// Protects: an agent that comes back gets its own seat, name and history, not a new numbered one.
test('a seat that left comes back with its name and takes part in what is left', () => {
  const s = drive('talk, 2 rounds', ['a', 'b']);
  s.say('a', 'before I go');
  s.send('b', 'leave');
  s.trusted('rejoin', { member: 'b' });
  const back = s.state('b');
  assert.equal(back.members.find((m) => m.id === 'b').name, 'B');
  assert.ok(s.read('b').messages.some((m) => m.text === 'before I go'));
  assert.deepEqual(s.finishAll(), ['a', 'b'], 'b has a turn in the round still to come');

  const taken = drive('talk', ['a', 'b']);
  taken.send('b', 'leave');
  taken.trusted('join', { id: 'b2', name: 'B' });
  refused(() => taken.trusted('rejoin', { member: 'b' }), 'not-open');
  refused(() => taken.trusted('rejoin', { member: 'a' }), 'not-open');
  refused(() => taken.send('host', 'rejoin', { member: 'b' }), 'forbidden');
});

// Protects: an adapter can store a room as state, append-only message rows and content by key,
// and a room loaded back reads the same for every viewer, opened group talk included.
test('a room stored as state, message rows and content reads the same when loaded back', () => {
  const s = drive('1-2-4-All', ['a', 'b', 'c', 'd']);
  const rows = [];
  let stored = 0;
  const save = () => {
    const { state, messages, blobs } = pack(s.room);
    for (const m of messages.slice(0, stored)) assert.deepEqual(m, rows[m.n - 1], `message ${m.n} never changes`);
    rows.push(...messages.slice(stored));
    stored = messages.length;
    assert.deepEqual(blobs, {});
    return state;
  };
  s.send('a', 'sketch', { title: 'Home', html: '<p>' + 'x'.repeat(2000) + '</p>' });
  s.send('host', 'pin', { name: 'brief.md', text: 'the brief' });
  s.send('host', 'pin', { name: 'brief.md', text: 'the brief, revised' });
  let state = save();
  while (s.state().room.status === 'running') { s.next('talk'); state = save(); }

  assert.doesNotMatch(JSON.stringify(state), /xxxxxxxxxx|the brief/, 'content is stored by key, not in the room');
  const loaded = unpack(state, rows);
  for (const viewer of ['host', 'a', 'b', 'c', 'd']) {
    assert.deepEqual(read(loaded, viewer, 0, { limit: 1000 }), s.read(viewer, 0, { limit: 1000 }), viewer);
  }
  assert.ok(s.read('a').messages.some((m) => m.scope === 'opened'));
  assert.equal(s.content('b', { file: 'brief.md' }).file.text, 'the brief, revised');
  assert.equal(s.content('b', { sketch: 's1' }).sketch.html.length, 2007);
});

// Regression: tick skipped people when no turn was timed (deadline() null), even on a Work step.
test('a tick is refused unless a timed turn has expired', () => {
  const work = drive('work', ['a', 'b'], { turnMinutes: 5 });
  refused(() => work.trusted('tick'), 'not-open');
  const untimed = drive('talk', ['a', 'b']);
  refused(() => untimed.trusted('tick'), 'not-open');
  assert.deepEqual(untimed.due(), ['a']);
});

// Regression: a file pinned again after an unpin reused its storage key and served the old text.
test('a file pinned again after an unpin reads its new text', () => {
  const s = drive('talk', ['a']);
  s.send('host', 'pin', { name: 'f.md', text: 'first' });
  s.send('host', 'unpin', { name: 'f.md' });
  const keys = Object.keys(s.blobs);
  s.send('host', 'pin', { name: 'f.md', text: 'second' });
  assert.equal(Object.keys(s.blobs).length, keys.length + 1, 'a new key, never a reused one');
  assert.equal(s.content('a', { file: 'f.md' }).file.text, 'second');
});

// Regression: resuming a Work step asked members who had already reported to report again.
test('a Work step resumed after everyone left does not ask for a report twice', () => {
  const s = drive('work\ntalk', ['a', 'b']);
  s.say('a', 'a reports');
  s.send('a', 'leave');
  s.send('b', 'leave');
  s.trusted('rejoin', { member: 'a' });
  assert.equal(s.state().part.kind, 'turns', 'a has reported, so the work is done for those present');
  assert.equal(s.read('host').messages.filter((m) => m.text === 'a reports').length, 1);
});

// Regression: an unskip left over from an ended Work round broke the member's next report.
test('a skip in a Work round cannot be undone once the round is over', () => {
  const s = drive('work, 2 rounds', ['a', 'b']);
  s.say('a', 'a reports');
  s.control('skip');
  assert.equal(s.state().part.round, 2);
  assert.equal(s.offered('host', 'control', 'unskip'), undefined);
  s.say('b', 'b reports in round 2');
});

// Regression: a member who left on their vote and came back lost the vote.
test('a voter who leaves and comes back still votes', () => {
  const s = drive('final by consent: a', ['a', 'b', 'c']);
  s.say('a', 'The draft.');
  s.send('b', 'leave');
  s.trusted('rejoin', { member: 'b' });
  s.say('c', 'consent');
  assert.deepEqual(s.due(), ['b']);
});

// Regression: a continuous room's later format was reported with the reasons of its first format.
test('each format of a continuous room is reported with its own reasons', () => {
  const s = drive('', ['a', 'b'], { continuous: true });
  for (const id of ['a', 'b']) s.say(id, 'talk\nWhy: first reason');
  for (const id of ['a', 'b']) s.say(id, 'choose 1: yes');
  s.say('a', 'one');
  s.say('b', 'two');
  for (const id of ['a', 'b']) s.say(id, 'critique\nWhy: second reason');
  for (const id of ['a', 'b']) s.say(id, 'choose 1: yes');
  const { runs } = structureReport([{ room: s.room, events: s.events }]);
  const critique = runs.find((r) => r.key === 'critique');
  assert.deepEqual(critique.choice.reasons.map((r) => r.text), ['second reason', 'second reason']);
});

// Regression: a choosing reply sent before a stop and reopen landed in the new vote.
test('a choosing turn from before a reopen is refused in the new vote', () => {
  const s = drive('', ['a', 'b']);
  const old = s.state('a').you.turn;
  s.control('stop');
  s.control('reopen');
  s.trusted('rejoin', { member: 'a' });
  s.trusted('rejoin', { member: 'b' });
  s.control('start');
  assert.equal(s.state().part.kind, 'choosing');
  refused(() => s.send('a', 'speak', { turn: old, text: 'talk\nWhy: late' }), 'stale-turn');
});

// Regression: a member's status line stayed up after it spoke, so the page showed it still at work.
test('speaking clears what a member said it was doing', () => {
  const s = drive('talk', ['a', 'b']);
  s.send('a', 'status', { text: 'building the export' });
  assert.equal(s.state().members.find((m) => m.id === 'a').doing, 'building the export');
  s.say('a', 'Done: export works.');
  assert.equal(s.state().members.find((m) => m.id === 'a').doing, null);
});
