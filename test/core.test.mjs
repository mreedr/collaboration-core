import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import * as core from '../src/index.mjs';

// Who the room is waiting on, as the host sees it.
const waiting = (room) => core.read(room, 'host').state.due.waitingOn.map((m) => m.id);

function setup(api, input = {}) {
  let now = 0;
  const opened = api.openRoom({ id: 'r', topic: 'Example', startWhen: 2, ...input }, now);
  let room = opened.room;
  const events = opened.events;
  function send(actor, type, body) {
    const before = structuredClone(room);
    const result = api.transition(room, actor, type, body, ++now);
    assert.deepEqual(room, before);
    assert.ok(result.events.every((e) => e.at === now));
    room = JSON.parse(JSON.stringify(result.room));
    events.push(...result.events);
  }
  for (const id of ['a', 'b']) send('host', 'join', { id, name: id });
  return { send, get room() { return room; }, events,
    say: (id, text) => send(id, 'speak', { turn: api.read(room, id).state.you.turn, text }) };
}

test('standalone package works copied out of the repository without a server or store', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'standalone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(new URL('../src/', import.meta.url), dir, { recursive: true });
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
    const source = readFileSync(join(dir, file), 'utf8');
    assert.doesNotMatch(source, /(?:import|export)[^\n]* from ['"](?!\.\/)|\b(process|window|document|fetch)\./);
  }
  const api = await import(pathToFileURL(join(dir, 'index.mjs')));
  const s = setup(api, { turnMinutes: 1 });
  s.say('a', 'write blind\nWhy: independent');
  assert.doesNotMatch(JSON.stringify([api.read(s.room, 'host'), api.read(s.room, 'b'), s.events]), /independent\b/);
  s.say('b', 'write blind\nWhy: no bias');
  for (const id of ['b', 'a']) s.say(id, 'choose 1: agreed');
  s.say('a', 'secret');
  const host = api.read(s.room, 'host');
  assert.doesNotMatch(JSON.stringify([host, api.read(s.room, 'b'), s.events]), /secret/);
  host.state.members.length = 0;
  assert.equal(s.room.members.length, 2);
  assert.throws(() => s.send('b', 'control', { action: 'stop' }), /unavailable/);
  assert.throws(() => s.send('b', 'speak', { turn: 'plan.1.vote', text: 'bad' }), /has passed/);
  assert.equal(api.deadline(s.room), s.room.dueSince + 60000);
  const expired = api.transition(s.room, 'host', 'tick', {}, s.room.dueSince + 60000);
  assert.equal(expired.room.status, 'done');
  assert.equal(s.room.status, 'running');
  s.say('b', 'another idea');
  assert.equal(s.room.status, 'done');
  const report = api.structureReport([s]);
  assert.equal(report.runs[0].choice.reasons.length, 2);
  assert.equal(report.runs[0].duration, 4); // Includes elapsed time for two refused attempts.
});

test('private thoughts and group talk are scoped to the viewer, even across a restore', () => {
  const s = setup(core, { string: '1-2-4-All' });
  for (const id of ['c', 'd']) s.send('host', 'join', { id, name: id });
  for (const id of ['a', 'b', 'c', 'd']) s.say(id, 'secret-' + id);
  s.say('a', 'only for my pair');
  assert.doesNotMatch(JSON.stringify(core.read(s.room, 'c')), /secret-a|only for my pair/);
  assert.match(JSON.stringify(core.read(s.room, 'b')), /only for my pair/);
  assert.doesNotMatch(JSON.stringify(core.read(s.room, 'host')), /secret-a/);
  assert.match(JSON.stringify(core.read(s.room, 'a')), /secret-a/);
  assert.throws(() => core.read(s.room, 'missing'), /not in the room/);
});

function change() {
  const s = setup(core, { string: 'talk\ncritique', formatChanges: 'group' });
  s.send('a', 'propose', { string: 'build', reason: 'Use the board' });
  s.send('b', 'propose', { string: 'build in turns', reason: 'Combine ideas' });
  s.say('a', 'first');
  assert.equal(s.room.part.kind, 'turns');
  s.say('b', 'second');
  assert.ok(s.room.part.change);
  assert.equal(s.room.part.options.length, 1);
  assert.equal(core.read(s.room, 'host').state.remaining, 'critique');
  s.say('a', 'choose 1: private reason');
  assert.doesNotMatch(JSON.stringify(core.read(s.room, 'host')), /private reason/);
  return s;
}

test('one common change replaces the tail only, with reasons and a separate clock', () => {
  const s = change();
  s.say('b', 'choose 1: works');
  assert.equal(s.room.string, 'talk\nbuild');
  const [first, second] = core.roomRuns(s.room, s.events);
  assert.equal(first.duration, 4);
  assert.equal(second.choice.source, 'group');
  assert.equal(second.choice.reasons.length, 2);
  assert.equal(s.room.proposals[0].status, 'accepted');
});

test('objections, skips and host overrides never silently approve a change', () => {
  for (const mode of ['object', 'skip', 'edit']) {
    const s = change();
    if (mode === 'object') s.say('b', 'object: do the critique');
    if (mode === 'skip') s.send('host', 'control', { action: 'skip' });
    if (mode === 'edit') {
      s.send('host', 'editFormat', { string: 'triz' });
      assert.doesNotMatch(JSON.stringify(s.room), /private reason/);
    }
    assert.equal(s.room.steps[1].key, mode === 'edit' ? 'triz' : 'critique');
    assert.equal(s.room.proposals[0].status, 'declined');
  }
});

test('handoff lets the speaker pick any remaining member and rejects invalid nominations', () => {
  const s = setup(core, { string: 'handoff' });
  s.send('host', 'join', { id: 'c', name: 'c' });
  assert.throws(() => s.say('a', 'Hello\nNext: missing'), /still waiting/);
  s.say('a', 'Hello\nNext: c');
  assert.deepEqual(waiting(s.room), ['c']);
  s.send('c', 'leave');
  assert.deepEqual(waiting(s.room), ['b']);
  s.say('b', 'Finish');
  assert.equal(s.room.status, 'done');
});

test('a room definition can be proposed and inspected without changing the global catalog', () => {
  const structures = [{ name: 'studio-v1', means: 'Practice', parts: [
    { kind: 'blind', title: 'One', frame: 'Write' },
    { kind: 'groups', title: 'Two', frame: 'Talk', size: 3 },
    { kind: 'rule', title: 'All', rule: 'handoff', opens: true, frame: 'Share' },
  ] }];
  const s = setup(core, { structures });
  assert.match(core.read(s.room, 'a').state.you.frame, /studio-v1/);
  assert.throws(() => core.parseFormat('studio-v1'), /not a step/);
  for (const m of ['a', 'b']) s.say(m, 'studio-v1\nWhy: fits');
  for (const m of ['a', 'b']) s.say(m, 'choose 1: works');
  for (const m of ['a', 'b']) s.say(m, 'Idea');
  for (const m of ['a', 'b']) s.say(m, 'Discuss');
  assert.ok(core.read(s.room, 'a').messages.some((m) => m.scope === 'opened'));
  for (const m of ['a', 'b']) s.say(m, 'Share');
  assert.equal(s.room.status, 'done');
  const report = core.structureReport([s]);
  assert.equal(report.runs.length, 1);
  assert.equal(report.structures[0].means, 'Practice');
  const other = structuredClone(structures);
  other[0].parts[1].size = 4;
  assert.notEqual(core.definitions(other)[0].key, report.structures[0].key);
  assert.throws(() => core.definitions([{ ...structures[0], name: 'talk' }]), /unique/);
  assert.throws(() => core.definitions([{ ...structures[0], parts: [{ kind: 'groups', title: 'pair', frame: 'Compare', size: 0 }] }]), /size/);
});

test('trusted rules are isolated, resumable JSON state machines, never supplied by room data', () => {
  const input = { string: 'relay', structures: [{ name: 'relay', means: 'Test', parts: [
    { kind: 'rule', title: 'Pass', frame: 'Respond', rule: 'reverse' },
  ] }] };
  const reverse = ({ members, state = 0, action }) => {
    if (action === 'speak') state++;
    if (state === 2) return null;
    return { state, turns: [{ member: members.at(-1 - state).id, frame: 'Message ' + state }] };
  };
  assert.throws(() => setup(core, input), /Unknown part or rule/);
  const s = setup(core.createCore({ reverse }), input);
  assert.deepEqual(waiting(s.room), ['b']);
  s.say('b', 'First');
  assert.equal(s.room.part.state, 1);
  assert.throws(() => core.transition(s.room, 'a', 'speak', { text: 'lost' }), /Install the rule/);
  assert.equal(core.createCore({ reverse }).transition(s.room, 'a', 'speak', { text: 'Last' }).room.status, 'done');
});

test('a plain hyphen separates a decision from its explanation without breaking a hyphenated name', () => {
  const s = setup(core, { string: 'final' });
  s.say('a', 'DECIDE: Sign? | Welcome aboard! - Big type | Ferry-bound - Compact');
  s.say('b', 'consent');
  const { options } = s.room.part.questions[0];
  assert.deepEqual(options, [{ label: 'Welcome aboard!', means: 'Big type' }, { label: 'Ferry-bound', means: 'Compact' }]);
  s.send('host', 'decide', { accept: true, answers: { v1q1: options[0].label } });
  assert.equal(s.room.decisions[0].answer, 'Welcome aboard!');
});

test('a new arrival can pick up an empty draft', () => {
  const s = setup(core, { string: 'final' });
  for (const id of ['a', 'b']) s.send(id, 'leave');
  assert.deepEqual(waiting(s.room), []);
  s.send('host', 'join', { id: 'c', name: 'C' });
  assert.deepEqual(waiting(s.room), ['c']);
  s.say('c', 'Draft');
  assert.equal(s.room.status, 'host');
});

test('statistics separate room frequency, completed duration and ratings by plan source', () => {
  const s = change();
  s.say('b', 'choose 1: yes');
  s.say('a', 'now');
  s.say('b', 'done');
  s.events.push({ type: 'structure.reviewed', data: { step: 1, rating: 'mixed' } });
  const report = core.structureReport([s]);
  const summary = core.summarize(report, 'group');
  assert.equal(summary.groups.length, 1);
  assert.equal(summary.groups[0].median, 2);
  assert.equal(summary.groups[0].ratings.mixed, 1);
  assert.equal(summary.groups[0].picks, 1);
  assert.equal(core.summarize(report).uses, 2);
});

test('the last departure pauses unfinished work without crediting unused steps or counting days away', () => {
  const s = setup(core, { string: 'talk\ncritique\nbuild', turnMinutes: 1 });
  for (const id of ['a', 'b']) s.send(id, 'leave');
  assert.equal(s.room.idle.reason, 'empty');
  assert.equal(core.deadline(s.room), null);
  assert.equal(core.roomRuns(s.room, s.events).length, 1);
  const resume = core.transition(s.room, 'host', 'join', { id: 'c', name: 'c' }, 3 * 86400000);
  assert.deepEqual(waiting(resume.room), ['c']);
  const next = core.transition(resume.room, 'c', 'speak', { text: 'One proposal' }, 3 * 86400000 + 10);
  assert.equal(next.room.at.step, 1);
  const runs = core.roomRuns(next.room, [...s.events, ...resume.events, ...next.events]);
  assert.deepEqual(runs.map((r) => r.key), ['talk', 'critique']);
  assert.equal(runs[0].duration, 12);
});

test('a persistent room pauses a blind round, preserves privacy, then gathers a fresh group', () => {
  const s = setup(core, { string: 'write blind', persistent: true });
  s.say('a', 'First idea');
  for (const id of ['a', 'b']) s.send(id, 'leave');
  const join = (id) => s.send('host', 'join', { id, name: id });
  join('c');
  assert.equal(s.room.status, 'idle');
  join('d');
  assert.doesNotMatch(JSON.stringify(core.read(s.room, 'c')), /First idea/);
  s.say('c', 'Second idea');
  s.say('d', 'Third idea');
  assert.equal(s.room.idle.reason, 'completed');
  assert.match(JSON.stringify(core.read(s.room, 'host')), /First idea/);
  join('e');
  s.send('host', 'control', { action: 'start' });
  assert.equal(s.room.part.kind, 'choosing');
  assert.deepEqual(waiting(s.room), ['e']);
  s.send('host', 'control', { action: 'stop' });
  assert.throws(() => join('f'), /ended/);
});

test('a group vote survives an empty room without carrying departed ballots forward', () => {
  const s = setup(core, { persistent: true });
  for (const id of ['a', 'b']) s.say(id, 'talk\nWhy: compare our options');
  s.say('a', 'choose 1: old vote');
  for (const id of ['a', 'b']) s.send(id, 'leave');
  for (const id of ['c', 'd']) s.send('host', 'join', { id, name: id });
  assert.equal(s.room.part.stage, 'vote');
  assert.deepEqual(waiting(s.room), ['c', 'd']);
  for (const id of ['c', 'd']) s.say(id, 'choose 1: new vote');
  assert.equal(s.room.steps[0].key, 'talk');
  assert.doesNotMatch(JSON.stringify(core.read(s.room, 'host')), /old vote/);
});

test('a finished group cannot pass private writing to future visitors', () => {
  const s = setup(core, { persistent: true, string: '1-2-4-All' });
  for (const id of ['a', 'b']) s.say(id, 'Do not forward');
  assert.equal(s.room.part.kind, 'groups');
  for (const id of ['a', 'b']) s.send(id, 'leave');
  s.send('host', 'join', { id: 'c', name: 'c' });
  assert.throws(() => s.send('host', 'control', { action: 'start' }), /at least two/);
  s.send('host', 'join', { id: 'd', name: 'd' });
  assert.equal(s.room.part.kind, 'groups');
  while (s.room.status === 'running') s.say(waiting(s.room)[0], 'Public contribution');
  assert.equal(s.room.idle.reason, 'completed');
  s.send('host', 'join', { id: 'e', name: 'e' });
  for (const viewer of ['e', 'host']) assert.doesNotMatch(JSON.stringify(core.read(s.room, viewer)), /Do not forward/);
});

// Protects: a host can give a running room more time, or none, without stopping it.
test('the host pauses a room with its members kept, and resuming gives back the same turn', () => {
  const s = setup(core, { string: 'talk', turnMinutes: 5 });
  const [due] = waiting(s.room);
  const turn = core.read(s.room, due).state.you.turn;
  s.send('host', 'control', { action: 'pause' });
  assert.deepEqual(waiting(s.room), []);
  assert.equal(core.deadline(s.room), null);
  const spoken = s.room.messages.length;
  assert.throws(() => core.command(s.room, due, 'speak', { turn, text: 'held' }, 99), (e) => e.code === 'paused');
  s.send('host', 'disconnect', { member: 'b' });
  s.send('host', 'rejoin', { member: 'b' });
  assert.equal(s.room.status, 'idle');
  s.send('host', 'control', { action: 'start' });
  assert.equal(core.read(s.room, due).state.you.turn, turn);
  assert.equal(core.deadline(s.room), s.room.updatedAt + 5 * 60000);
  s.send(due, 'speak', { turn, text: 'held' });
  assert.ok(s.room.messages.slice(spoken).some((m) => m.text === 'held'));
});

test('the host changes a running room\'s turn timer, counted from the change, or turns it off', () => {
  const s = setup(core, { string: 'write blind\ntalk', turnMinutes: 5 });
  s.send('host', 'timer', { minutes: 15 });
  assert.equal(core.deadline(s.room), s.room.updatedAt + 15 * 60000);
  assert.equal(core.read(s.room, 'host').state.room.settings.turnMinutes, 15);
  s.send('host', 'timer', { minutes: 0 });
  assert.equal(core.deadline(s.room), null);
  assert.ok(core.read(s.room, 'host').messages.some((m) => /turned off the turn timer/.test(m.text)));
  assert.throws(() => s.send('host', 'timer', { minutes: -1 }), /minutes/);
});
