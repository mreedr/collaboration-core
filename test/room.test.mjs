// How a room runs, as its members and host see it through read(). Each test names the
// behavior it protects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { SCHEMA, upgrade, pack, unpack, read, content, readSchema } from '../src/index.mjs';
import { check } from './schema.mjs';
import { drive, refused } from './drive.mjs';

const titles = (s) => {
  const seen = [];
  while (s.state().room.status === 'running') {
    const t = s.state().part.title;
    if (seen.at(-1) !== t) seen.push(t);
    s.next();
  }
  return seen;
};

// Protects: each built-in structure gives the floor in the order its description promises.
test('the built-in structures give the floor in their documented order', () => {
  assert.deepEqual(drive('Troika Consulting').finishAll(), ['a', 'b', 'c', 'a', 'b', 'a', 'c', 'b', 'c', 'a', 'b', 'c']);
  assert.deepEqual(titles(drive('TRIZ', ['a', 'b'])), ['1. The worst result', '2. What we do now', '3. What we stop']);
  assert.deepEqual(titles(drive('1-2-4-All', ['a', 'b'])), ['1: on your own', '2: in pairs', 'All'], 'two members skip the fours');
});

// Protects: the room never waits on someone who left, and a newcomer takes part in what is left.
test('a leaver no longer holds up a step, and a newcomer gets a turn in each round still to come', () => {
  const s = drive('write blind\ntalk');
  s.say('a', 'sealed a');
  s.say('b', 'sealed b');
  s.send('host', 'disconnect', { member: 'c' });
  assert.equal(s.state().part.kind, 'turns');
  assert.deepEqual(s.read('a').messages.filter((m) => m.revealed).map((m) => m.text), ['sealed a', 'sealed b']);

  const late = drive('talk, 2 rounds', ['a']);
  late.say('a', 'round 1');
  late.join('b');
  assert.deepEqual(late.finishAll(), ['a', 'b']);
});

// Protects: consent is given, never assumed; a skipped voter counts as no vote and the host decides.
test('skipping a vote does not count as consent', () => {
  const s = drive('final by consent: a', ['a', 'b']);
  s.say('a', 'The draft.');
  s.control('skip');
  const host = s.state();
  assert.equal(host.room.status, 'host');
  assert.deepEqual(host.part.votes.map((v) => [v.id, v.vote]), [['b', 'none']]);
  assert.ok(s.offered('host', 'decide'));
});

// Protects: a required question stops the room until the host answers it.
test('a required question holds the room until the host answers; options carry their meaning', () => {
  const s = drive('talk, 2 rounds', ['a', 'b']);
  s.send('a', 'ask', { question: 'Network?', options: ['loopback — only this machine', 'tailnet — your devices too'], required: true });
  assert.deepEqual(s.due(), []);
  const [q] = s.state().questions;
  assert.equal(q.options[0].means, 'only this machine');
  assert.equal(s.offered('a', 'speak'), undefined);
  s.send('host', 'answer', { question: q.id, choice: 'loopback' });
  assert.deepEqual(s.due(), ['a']);
});

// Regression: a question the host had settled another way, as by a steer, could not be closed:
// every answer outside its options was refused, and "later" left it open for good.
test('the host can answer a question in its own words, including one put off till later', () => {
  const s = drive('talk, 2 rounds', ['a']);
  s.send('a', 'ask', { question: 'Which next?', options: ['roll — test the roll', 'rock — test the rock'] });
  const [q] = s.state().questions;
  s.send('host', 'answer', { question: q.id, choice: 'later' });
  s.send('host', 'answer', { question: q.id, choice: 'Neither: the leg raise, as I said in the steer' });
  assert.deepEqual(s.state().questions.map((x) => x.status), []);
  const { brief } = s.read();
  assert.deepEqual(brief.openItems ?? [], []);
  assert.equal(brief.decisions.at(-1).answer, 'Neither: the leg raise, as I said in the steer');
});

// Protects: the rest of the format can change mid-room, and a proposal cannot outlive its step.
test('the next steps change by the host or an accepted proposal; a stale proposal lapses', () => {
  const s = drive('talk\ncritique\nfinal by consent', ['a']);
  s.send('a', 'propose', { string: 'TRIZ\nfinal by consent: a', reason: 'we keep repeating ourselves' });
  s.send('host', 'resolveProposal', { proposal: s.state().proposals[0].id, accept: true });
  assert.deepEqual(s.state().steps.map((x) => x.key), ['talk', 'triz', 'final']);
  refused(() => s.send('host', 'editFormat', { string: 'brainstorm' }), 'invalid');

  const late = drive('talk\ncritique\nfinal by consent', ['a']);
  late.send('a', 'propose', { string: 'TRIZ', reason: 'more ideas first' });
  const id = late.state().proposals[0].id;
  late.say('a', 'My turn.');
  assert.deepEqual(late.state().proposals, []);
  refused(() => late.send('host', 'resolveProposal', { proposal: id, accept: true }), 'not-open');
  assert.deepEqual(late.state().steps.map((x) => x.key), ['talk', 'critique', 'final']);
});

// Protects: a room with no format chooses one without anyone seeing another's proposal or ballot early.
test('group choosing stays sealed until all are in, merges equal formats and starts the common one', () => {
  const s = drive('');
  const everyone = () => JSON.stringify(['host', 'a', 'b', 'c'].map((v) => s.read(v)));
  refused(() => s.say('a', 'talk'), 'invalid');
  refused(() => s.send('a', 'propose', { string: 'talk', reason: 'leak' }), 'not-open');
  s.say('c', 'build\nWhy: private idea');
  assert.doesNotMatch(everyone(), /private idea/);
  s.say('a', 'chat\nWhy: keep it short');
  s.say('b', 'talk, 1 round\nWhy: compare views');
  const options = s.state().part.options;
  assert.equal(options.length, 2, 'chat and talk, 1 round are the same format');
  s.say('a', 'choose 1, 2: secret reason');
  assert.doesNotMatch(everyone(), /secret reason/);
  s.say('b', 'choose 1, 2: either');
  s.say('c', 'choose 2: build only');
  assert.deepEqual(s.state().steps.map((x) => x.key), ['build']);
  assert.deepEqual(s.due(), ['a']);
});

// Protects: a split group gets one revision, then the host decides; a tie goes to first choices.
test('a split vote gets one revision, then falls to the host; ties go by first choices', () => {
  for (const agree of [true, false]) {
    const s = drive('', ['a', 'b']);
    for (let round = 1; round <= 2; round++) {
      s.say('a', 'talk\nWhy: dialogue');
      s.say('b', 'critique\nWhy: check');
      s.say('a', 'choose 1: prefer talk');
      s.say('b', round === 1 ? 'object: need another pass' : agree ? 'choose 1: okay' : 'choose 2: check');
    }
    if (!agree) {
      assert.equal(s.state().due.host, true);
      s.send('host', 'editFormat', { string: 'build' });
    }
    assert.deepEqual(s.state().steps.map((x) => x.key), [agree ? 'talk' : 'build']);
  }
  for (const [second, expected] of [['2, 1', 'build'], ['1, 2', 'talk']]) {
    const s = drive('', ['a', 'b']);
    s.say('b', 'build\nWhy: share one draft');
    s.say('a', 'talk\nWhy: hear both sides');
    s.say('a', 'choose 2, 1: either');
    s.say('b', `choose ${second}: either`);
    assert.deepEqual(s.state().steps.map((x) => x.key), [expected]);
  }
});

// Protects: a member sorting the board can link others' items, and the arrow says who drew it.
test('a member links any two items it can see, its own or not', () => {
  const s = drive('talk', ['a', 'b']);
  s.send('host', 'note', { section: 'S', text: 'host one' });
  s.send('a', 'note', { section: 'S', text: 'a one' });
  s.send('b', 'link', { from: 'n1', to: 'n2', label: 'answers' });
  refused(() => s.send('b', 'link', { from: 'n1', to: 'n1' }), 'invalid');
  assert.deepEqual(s.read('a').board.links.map((l) => [l.from, l.to, l.by]), [['n1', 'n2', 'b']]);
});

// Protects: a member can revise its own note without the board keeping both as live, and can
// neither revise another's note nor make the same link twice (a real room had 12 notes
// starting "REPLACES nX" and three doubled links).
test('a member replaces its own note, the old one marked, and a link is made once', () => {
  const s = drive('talk', ['a', 'b']);
  s.send('a', 'note', { section: 'Launch day', text: 'Noon: the band.', important: true });
  s.send('b', 'note', { section: 'Risks', text: 'Rain.' });
  refused(() => s.send('b', 'note', { text: 'Mine now.', replaces: 'n1' }), 'forbidden');
  s.send('a', 'note', { text: 'Noon: the band arrives.', replaces: 'n1' });
  refused(() => s.send('a', 'note', { text: 'Again.', replaces: 'n1' }), 'invalid');
  const notes = s.read('b').board.notes;
  assert.equal(notes.find((n) => n.id === 'n1').replacedBy, 'n3');
  assert.deepEqual(notes.filter((n) => !n.replacedBy).map((n) => [n.id, n.section, n.important ?? false]), [['n2', 'Risks', false], ['n3', 'Launch day', true]]);
  s.send('a', 'link', { from: 'n3', to: 'n2', label: 'leads to' });
  refused(() => s.send('a', 'link', { from: 'n3', to: 'n2', label: 'again' }), 'invalid');
});

// Protects: every room ever saved still opens and reads. When SCHEMA goes up, save a room of the
// new version in test/fixtures/rooms/schema-N.json (text blanked) and this test checks it.
// From schema 3 a room is saved as an adapter stores it: { state, messages, blobs } from pack().
test('a saved room of every schema version still opens and reads', () => {
  const dir = new URL('./fixtures/rooms/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  for (let v = 1; v <= SCHEMA; v += 1) assert.ok(files.includes(`schema-${v}.json`), `no saved room of schema ${v}`);
  for (const f of files) {
    const saved = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    const room = saved.state ? unpack(saved.state, saved.messages) : upgrade(saved);
    const blob = (key) => saved.blobs?.[key];
    assert.equal(room.schema, SCHEMA, f);
    for (const viewer of ['host', ...room.members.filter((m) => m.status === 'active').map((m) => m.id)]) {
      assert.deepEqual(check(readSchema, JSON.parse(JSON.stringify(read(room, viewer, 0)))), [], `${f} as ${viewer}`);
    }
    for (const s of room.board.sketches) assert.equal(typeof content(room, 'host', { sketch: s.id }, { blob }).sketch.html, 'string', f);
    for (const x of room.files) assert.equal(typeof content(room, 'host', { file: x.name }, { blob }).file.text, 'string', f);
  }
  assert.throws(() => upgrade({ id: 'x', schema: SCHEMA + 1 }), /newer hub/);
});

// Protects: a step can say who speaks first, so a builder-and-tester pair does not depend on who joined first.
test('a turn step can name its speaking order; the others follow in join order', () => {
  const s = drive('talk, 2 rounds: C, A', ['a', 'b', 'c']);
  refused(() => s.send('host', 'editFormat', { string: 'work: A' }), 'invalid');
  refused(() => s.send('host', 'editFormat', { string: 'talk: A, A' }), 'invalid');
  assert.deepEqual(s.finishAll(), ['c', 'a', 'b', 'c', 'a', 'b']);
});

// Protects: a member's read carries the host's steers it has not answered yet, until it next speaks.
test('a steer stays with each member until that member speaks', () => {
  const s = drive('talk, 2 rounds', ['a', 'b']);
  s.say('a', 'first');
  s.send('host', 'steer', { text: 'Make it a video' });
  assert.deepEqual(s.state('b').you.steers.map((x) => x.text), ['Make it a video']);
  assert.deepEqual(s.state('a').you.steers.map((x) => x.text), ['Make it a video']);
  s.say('b', 'On it');
  assert.deepEqual(s.state('b').you.steers, []);
  assert.deepEqual(s.state('a').you.steers.map((x) => x.text), ['Make it a video']);
});

// Regression: a steer sent while a member was already on its turn counted as answered when it spoke,
// though it had never read it. A member that speaks says how far it had read; a later steer stays.
test('a steer the member had not read when it spoke stays for its next turn', () => {
  const s = drive('talk, 2 rounds', ['a', 'b']);
  const read = s.read('a').cursor;
  s.send('host', 'steer', { text: 'Make it a video' });
  s.send('a', 'speak', { ...s.offered('a', 'speak').target, text: 'Built the picker.', seen: read });
  assert.deepEqual(s.state('a').you.steers.map((x) => x.text), ['Make it a video']);
  s.say('b', 'Tested it.');
  s.send('a', 'speak', { ...s.offered('a', 'speak').target, text: 'On the video now.', seen: s.read('a').cursor });
  assert.deepEqual(s.state('a').you.steers, []);
});

// Protects: the Board is a shared canvas. An item with no place goes at the end of its section's
// row and a new section starts a row below; a revision keeps its place; anyone in the room may
// move any item, and a reader that says which revision it last read gets the Board again after a
// move, though a move posts no message.
test('board items flow along their section\'s row until someone moves them, and a move reaches an open reader', () => {
  const s = drive('talk', ['a', 'b']);
  const place = (id) => { const b = s.read().board; return [...b.notes, ...b.sketches].find((x) => x.id === id).place; };
  s.send('a', 'note', { section: 'Plan', text: 'First' });
  s.send('b', 'note', { section: 'Plan', text: 'Second' });
  s.send('b', 'sketch', { section: 'Drawings', title: 'Map', html: '<svg viewBox="0 0 800 500"></svg>' });
  const [n1, n2, s1] = ['n1', 'n2', 's1'].map(place);
  assert.equal(n2.y, n1.y);
  assert.ok(n2.x >= n1.x + n1.w, 'the second note follows the first in its row');
  assert.ok(s1.y >= Math.max(n1.y + n1.h, n2.y + n2.h), 'a new section starts below');
  s.send('a', 'note', { text: 'First, revised', replaces: 'n1' });
  assert.deepEqual([place('n3').x, place('n3').y], [n1.x, n1.y]);
  s.send('b', 'note', { section: 'Plan', text: 'Beside the map', near: 's1', side: 'right' });
  assert.equal(place('n4').y, s1.y);
  assert.ok(place('n4').x >= s1.x + s1.w);

  const seen = s.room.revision;
  const quiet = s.read('host', s.room.messages.length, { since: seen });
  assert.equal(quiet.board, undefined, 'nothing moved since this read');
  s.send('b', 'place', { id: 'n3', at: { x: -500, y: 900 }, size: { w: 320 } });
  assert.deepEqual(place('n3'), { x: -500, y: 900, w: 320, h: n1.h });
  const after = s.read('host', s.room.messages.length, { since: seen });
  assert.deepEqual(after.board.notes.find((n) => n.id === 'n3').place, { x: -500, y: 900, w: 320, h: n1.h });
  refused(() => s.send('a', 'place', { id: 'n1', at: { x: 0, y: 0 } }), 'invalid');
  s.send('a', 'link', { from: 'n3', to: 's1', label: 'shown in' });
});

// Regression: in a four-member 1-2-4-All, each pair's talk was private but its Board work was not,
// so one pair saw the other's merged ideas as they appeared. Protects: a group's Board work is for
// the group while the groups work, and open to all once their part ends, for the next part to use.
test('board work in pairs is for the pair until the pairs are done', () => {
  const s = drive('1-2-4-All', ['a', 'b', 'c', 'd']);
  while (s.state().part.title !== '2: in pairs') s.next();
  s.send('a', 'note', { section: '2 · a, b', text: 'Our merged idea' });
  const notes = (viewer) => s.read(viewer).board.notes.map((n) => n.text);
  assert.deepEqual([notes('a'), notes('b'), notes('c'), notes('host')], [['Our merged idea'], ['Our merged idea'], [], ['Our merged idea']]);
  refused(() => s.send('c', 'place', { id: 'n1', at: { x: 0, y: 0 } }), 'not-found');
  s.send('b', 'place', { id: 'n1', at: { x: 0, y: 400 } });
  assert.ok(!s.read('d').messages.some((m) => /moved n1/.test(m.text ?? '')), 'a move of it is for the pair too');
  while (s.state().part.title === '2: in pairs') s.next();
  assert.deepEqual(notes('c'), ['Our merged idea']);
  s.send('d', 'place', { id: 'n1', at: { x: 400, y: 400 } });
});

// Protects: a board can end clean without losing anything. Anyone removes any item it can see,
// the room is told why, the item and its arrows leave the canvas and the brief, and restore puts
// it back where it was.
test('a removed item leaves the board but is kept, and restore puts it back where it was', () => {
  const s = drive('talk', ['a', 'b']);
  s.send('a', 'note', { section: 'Scenes', text: 'Scene 1: the platform', important: true });
  s.send('a', 'sketch', { section: 'Scenes', title: 'Scene 2', html: '<svg viewBox="0 0 800 500"></svg>' });
  s.send('b', 'link', { from: 'n1', to: 's1', label: 'then' });
  const where = s.read().board.notes[0].place;

  s.send('b', 'remove', { id: 'n1', reason: 'cut: the story starts on the train' });
  s.send('b', 'remove', { id: 's1' });
  const b = s.read('a').board;
  assert.deepEqual([b.notes[0].removed, b.notes[0].removedByName, b.notes[0].removedWhy], [true, 'B', 'cut: the story starts on the train']);
  assert.equal(b.sketches[0].removed, true);
  assert.match(s.room.messages.at(-2).text, /B removed n1: cut: the story starts on the train/);
  assert.deepEqual(s.read('a').brief.important, [], 'a removed note leaves the brief');
  refused(() => s.send('a', 'place', { id: 'n1', at: { x: 0, y: 0 } }), 'invalid');
  refused(() => s.send('a', 'link', { from: 's1', to: 'n1' }), 'invalid');
  s.send('a', 'note', { section: 'Scenes', text: 'Scene 1, on the train' });
  assert.deepEqual([s.read().board.notes[1].place.x, s.read().board.notes[1].place.y], [where.x, where.y], 'a removed item frees its place in the row');

  s.send('a', 'restore', { id: 'n1' });
  const back = s.read('b').board.notes[0];
  assert.equal(back.removed, undefined);
  assert.deepEqual(back.place, where);
  assert.deepEqual(s.read('a').brief.important, ['n1']);
  refused(() => s.send('a', 'restore', { id: 'n1' }), 'invalid');
});

// Protects: a turn opens with what others did to the member's own board work since it last spoke,
// and leaves out its own acts and what happened to others' work.
test('a member\'s turn tells it what others did to its board work since it last spoke', () => {
  const s = drive('talk, 2 rounds', ['a', 'b', 'c']);
  s.send('a', 'note', { text: 'Hire the hall' });
  s.send('a', 'note', { text: 'Book the band' });
  s.say('a', 'mine are up');
  s.send('b', 'note', { text: 'Ask the council' });
  s.send('b', 'remove', { id: 'n1', reason: 'too dear' });
  s.send('b', 'link', { from: 'n3', to: 'n2', label: 'needs' });
  s.send('c', 'place', { id: 'n3', at: { x: 0, y: 900 } });
  s.send('a', 'place', { id: 'n2', at: { x: 0, y: 600 } });
  s.say('b', 'x');
  s.say('c', 'x');
  const changes = s.state('a').you.changes.map((c) => c.text);
  assert.deepEqual(changes, ['B removed n1: too dear', 'B linked n3 → n2 needs']);
  s.say('a', 'seen');
  assert.deepEqual(s.state('a').you.changes, [], 'speaking clears them');
});

// Protects: build and judge makes one version a round: a build, then a judging that the builder the
// format names opens by showing the version and closes, after the judges, by saying what it takes
// for the next; the last judging asks which version to keep.
test('build and judge runs a build and a judging per version, the named builder opening and closing each judging', () => {
  const s = drive('build and judge, 2 rounds: b', ['a', 'b', 'c']);
  const turns = [];
  while (s.state().room.status === 'running') {
    const st = s.state();
    const id = st.due.waitingOn[0].id;
    turns.push({ title: st.part.title, id, frame: s.state(id).you.frame });
    s.next();
  }
  assert.deepEqual([...new Set(turns.map((t) => t.title))], ['Version 1: build', 'Version 1: show and judge', 'Version 2: build', 'Version 2: show and judge']);
  const judging = (v) => turns.filter((t) => t.title === `Version ${v}: show and judge`);
  assert.deepEqual(judging(1).map((t) => t.id), ['b', 'a', 'c', 'b'], 'the builder opens and closes each judging');
  assert.match(judging(1)[0].frame, /^You built version 1/);
  assert.match(judging(1)[3].frame, /^You have heard the judging of version 1/);
  assert.doesNotMatch(judging(1)[1].frame, /which version to keep/);
  assert.match(judging(2)[1].frame, /which version to keep/);
});

// Protects: the message that tells of a link comes from the hub, and a room stored while the link's
// ends overwrote that sender reads as from the hub again once loaded.
test('a link\'s message comes from the hub, in a new room and in one stored with the ends as its sender', () => {
  const s = drive('talk', ['a', 'b']);
  s.send('a', 'note', { text: 'Hire the hall' });
  s.send('a', 'note', { text: 'Book the band' });
  s.send('b', 'link', { from: 'n1', to: 'n2', label: 'needs' });
  const linked = (room) => read(room, 'host', 0).messages.find((m) => m.text.includes('linked'));
  assert.equal(linked(s.room).from, 'hub');
  const { state, messages } = pack(s.room);
  // As 0.7.0 stored it: the ends written over the sender, and no ends field.
  const broken = messages.map(({ ends, ...m }) => (ends ? { ...m, from: ends[0], to: ends[1] } : m));
  const m = linked(unpack(state, broken));
  assert.deepEqual([m.from, m.fromName], ['hub', 'hub']);
});

// Protects: a heading names a part of the board: it is short, takes a heading's shape and keeps it
// when revised.
test('a heading is a short note shaped as a heading, and stays one when revised', () => {
  const s = drive('talk', ['a']);
  s.send('a', 'note', { section: 'Stages', text: '2 · In pairs', heading: true });
  s.send('a', 'note', { section: 'Stages', text: 'An idea' });
  refused(() => s.send('a', 'note', { text: 'x'.repeat(121), heading: true }), 'invalid');
  s.send('a', 'note', { text: '2 · In pairs, merged', replaces: 'n1' });
  const [h1, , h3] = s.read('a').board.notes;
  assert.equal(h3.heading, true, 'a revised heading stays a heading');
  assert.ok(h1.place.h < 100 && h1.place.w < 400, 'sized as one line of large text, not a card');
});

// Protects: an item placed under a note never covers its text, however short a size the note was
// given, and a move shows in the conversation so the room's history says where a card went.
test('a note is never shorter than its text, and a move is told in the conversation', () => {
  const s = drive('talk', ['a', 'b']);
  const long = 'A long attempt at an answer. '.repeat(13).trim();
  s.send('a', 'note', { section: 'Doing', text: long, at: { x: 0, y: 0 }, size: { w: 200, h: 60 } });
  s.send('b', 'note', { section: 'Doing', text: 'Short' });
  s.send('b', 'place', { id: 'n2', near: 'n1', side: 'below' });
  const [n1, n2] = s.read().board.notes.map((n) => n.place);
  assert.ok(n1.h > 300, `a ${long.length}-character note 200 wide is drawn ${n1.h} high`);
  assert.ok(n2.y >= n1.y + n1.h, 'the note placed below starts under the long one');
  s.send('b', 'place', { id: 'n1', size: { h: 40 } });
  assert.equal(s.read().board.notes[0].place.h, n1.h, 'a resize cannot cut a note shorter than its text');
  const said = s.read().messages.filter((m) => m.kind === 'board').map((m) => m.text);
  assert.ok(said.includes('Board · B moved n2 below n1'), said.join(' | '));
  assert.ok(!said.some((t) => t.includes('moved n1')), 'a resize is not told');
});

// Protects: a blind part keeps what members draw on the Board sealed with their answers, so no one
// can copy another's drawing before writing their own. The author and the host see it at once; the
// others cannot see, read, link to or place beside it until the answers open, and then they can.
// Two members drawing blind under one title keep two drawings, and a drawing can lie over another.
test('board work during a blind part is sealed with the answers and opens with them', () => {
  const s = drive('write blind\ntalk', ['a', 'b']);
  const svg = '<svg viewBox="0 0 800 500"></svg>';
  s.send('a', 'sketch', { section: 'Maps', title: 'Map', html: svg });
  s.send('b', 'sketch', { section: 'Maps', title: 'Map', html: svg });
  const ids = (viewer) => s.read(viewer).board.sketches.map((x) => x.id);
  assert.deepEqual(ids('a'), ['s1']);
  assert.deepEqual(ids('b'), ['s2']);
  assert.deepEqual(ids('host'), ['s1', 's2']);
  assert.equal(s.read('host').board.sketches[0].sealed, true);
  assert.ok(!s.read('b').messages.some((m) => m.text.includes('s1')), 'b is not told of s1');
  refused(() => s.content('b', { sketch: 's1' }), 'not-found');
  refused(() => s.send('b', 'link', { from: 's2', to: 's1' }), 'not-found');
  refused(() => s.send('b', 'sketch', { title: 'Roads', html: svg, near: 's1', side: 'over' }), 'not-found');

  s.say('a', 'my map');
  s.say('b', 'my map');
  const open = s.read('b').board.sketches;
  assert.deepEqual(open.map((x) => [x.id, x.title, x.version, x.sealed ?? false]), [['s1', 'Map', 1, false], ['s2', 'Map', 1, false]]);
  assert.equal(s.content('b', { sketch: 's1' }).sketch.html, svg);
  s.send('b', 'sketch', { title: 'Roads', html: svg, near: 's1', side: 'over' });
  const [s1, s3] = ['s1', 's3'].map((id) => s.read('b').board.sketches.find((x) => x.id === id).place);
  assert.deepEqual(s3, s1, 'a layer lies exactly over the drawing');
  s.send('b', 'link', { from: 's2', to: 's1', label: 'redraws' });
});
