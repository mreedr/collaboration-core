// The room engine: pure state changes, no I/O. Every command takes a room,
// changes it, and returns the events it caused. The hub runs each command
// inside one store transaction.
//
// A part of a step is one of these kinds:
//   rule    - a scheduling function chooses who gets the floor
//   turns   - members speak one at a time, in an order the part sets
//   blind   - everyone writes at once; each answer stays sealed until all are in
//   groups  - small groups (pairs, fours) talk in turns at the same time; what
//             a group says is for its members until the step opens it to all
//   consent - a drafter writes, everyone else consents or objects, the host decides
//   work    - everyone works away from the room at once and reports when done; reports are open
//   choosing - members propose formats privately, then vote (the room's own first step, or its next)

import { pauseEmpty, completeVisit, betweenVisits, threshold } from './visits.mjs';
import { advanceRule } from './rules.mjs';
import { definitionOf, describeStep, parseFormat, stringOf } from './steps.mjs';
import { Refusal } from './refusal.mjs';
import { choicePart, readProposal, readBallot, collectFormats, commonFormat } from './choosing.mjs';
import { active, member, nameOf, names, say, toOpen, DECIDE, ABOUT } from './messages.mjs';
import { due } from './turns.mjs';

export { pinFile, unpinFile, addNote, addLink, addSketch, markNote } from './board.mjs';
export { placeItem, removeItem, restoreItem } from './canvas.mjs';
export { SCHEMA, createRoom, upgrade } from './snapshot.mjs';
export { due, dueKey, turnOf, frameFor } from './turns.mjs';
export { Refusal, stringOf };

// ---- options that say what they mean ---------------------------------------
// "loopback only — nobody else can reach it" is the label "loopback only" with its meaning.
export function parseOptions(list) {
  return list.map((o) => {
    const [label, ...rest] = String(o).split(/\s+(?:—|–|--|-)\s+/);
    return { label: label.trim(), means: rest.join(' - ').trim() };
  }).filter((o) => o.label);
}

// Lines like "DECIDE: Default network | loopback only — nobody else can reach it | tailnet — your devices can",
// each optionally followed by "ABOUT: what to look at before choosing, links included".
export function parseDecisions(text, prefix) {
  const lines = text.split('\n');
  return lines.map((l, i) => {
    const rest = l.match(DECIDE)?.[1];
    if (!rest) return null;
    const [question, ...options] = rest.split('|').map((s) => s.trim()).filter(Boolean);
    const about = lines[i + 1]?.match(ABOUT)?.[1].trim().slice(0, 600);
    return { question, options: parseOptions(options), ...(about && { about }) };
  }).filter(Boolean).map((q, k) => ({ id: `${prefix}q${k + 1}`, ...q })).filter((q) => q.options.length >= 2);
}

// ---- moving through the string ------------------------------------------

function partSpec(room) {
  const step = room.steps[room.at.step];
  const def = definitionOf(step);
  return { step, def, spec: def.parts(step)[room.at.part], total: def.parts(step).length };
}

// Pairs, then fours: join order, an odd one out joins the last group.
function makeGroups(ids, size) {
  const groups = [];
  for (let i = 0; i < ids.length; i += size) groups.push(ids.slice(i, i + size));
  if (groups.length > 1 && groups.at(-1).length <= size / 2) groups.at(-2).push(...groups.pop());
  return groups;
}

// An empty sequence means the first step is still up to the group.
// Keep sealed content exclusively inside room.part, just like blind work.
function startChoosing(room, events, round = 1, { next = false } = {}) {
  room.part = { ...choicePart(active(room).map((m) => m.id), round), ...(next && { next: true }) };
  say(room, 'hub', 'step', round > 1
    ? 'No format worked for everyone. Members have one chance to revise before the host decides.'
    : next ? 'Members independently propose what to do next. Then they vote on the formats they can accept.'
    : 'Members independently propose how to work. Then they vote on the formats they can accept.');
  events.push({ type: 'choosing.started', data: { round } });
}

function selectFormat(room, events, string, by, number = null) {
  const steps = parseFormat(string, room.structures);
  const round = room.part.round;
  const selected = stringOf(steps);
  number ??= room.part.options.find((o) => o.string === selected)?.number ?? null;
  const title = by === 'host'
    ? (number ? `The host chose format ${number}` : 'The host set the opening steps')
    : `Everyone accepted format ${number}`;
  say(room, by, 'selection', title + '\n' + selected, { round, number });
  events.push({ type: 'choosing.selected', data: { from: room.at.step, visit: room.visit, round, number, by: by === 'host' ? 'host' : 'group', string: selected } });
  room.steps = [...room.steps.slice(0, room.at.step), ...steps];
  room.string = stringOf(room.steps);
  room.status = 'running';
  room.part = null;
  if (active(room).length) enterPart(room, events);
  else room.status = 'gathering';
}

// A change never interrupts an unfinished part. At the boundary members
// vote on replacements. Without common approval the old format stands.
function startChangeVote(room, events) {
  const proposals = room.proposals.filter((p) => p.status === 'open' && p.step === room.at.step);
  const ids = active(room).map((m) => m.id);
  if (!proposals.length || !ids.length) return false;
  const options = [];
  for (const p of proposals) {
    const string = stringOf(parseFormat(p.string, room.structures));
    let option = options.find((o) => o.string === string);
    if (!option) {
      option = { number: options.length + 1, string, reasons: [], proposals: [] };
      options.push(option);
    }
    option.proposals.push(p.id);
    option.reasons.push(nameOf(room, p.from) + ': ' + p.reason);
    p.status = 'voting';
  }
  const current = remainingString(room) || '(finish the room)';
  const marker = say(room, 'hub', 'step', 'Vote on changing the next steps. Without unanimous approval, keep the current format:\n' + current +
    options.map((o) => '\nPlan ' + o.number + ': ' + o.string.replaceAll('\n', ' → ')).join(''));
  room.part = { ...choicePart(ids, 1, options), change: true, current, title: 'Vote on next steps', message: marker.n };
  events.push({ type: 'change.started', data: { step: room.at.step, message: marker.n } });
  return true;
}

function endChangeVote(room, events, winner, override) {
  const p = room.part;
  for (const proposal of room.proposals) {
    if (proposal.status === 'voting') proposal.status = winner?.proposals.includes(proposal.id) ? 'accepted' : 'declined';
  }
  if (override !== undefined) {
    events.push(...replaceSteps(room, override, 'host'));
  } else if (winner) {
    const from = room.at.step + 1;
    room.steps = [...room.steps.slice(0, from), ...parseFormat(winner.string, room.structures)];
    room.string = stringOf(room.steps);
    say(room, 'hub', 'selection', 'Everyone accepted change ' + winner.number + '\n' + winner.string);
    events.push({ type: 'format.changed', data: { by: 'group', from, proposals: winner.proposals, string: winner.string, message: p.message, number: winner.number } });
  } else {
    say(room, 'hub', 'format', 'No change had everyone’s approval. The original format stands.');
    events.push({ type: 'change.declined', data: { step: room.at.step } });
  }
  advanceFrom(room, events, { wholeStep: true });
}

function settleChoosing(room, events) {
  const p = room.part;
  const people = active(room);
  const ids = people.map((m) => m.id);
  const here = new Set(ids);
  p.waiting = p.waiting.filter((id) => here.has(id));
  if (!ids.length || p.waiting.length) return;
  const count = ids.filter((id) => p.sealed[id]).length;
  const { round, stage } = p;
  events.push({ type: 'step.revealed', data: { count, round, stage } });
  if (stage === 'propose') {
    const options = collectFormats(people, p.sealed);
    for (const id of ids) {
      const reply = p.sealed[id];
      if (!reply) continue;
      const number = options.find((o) => o.authors.includes(id)).number;
      say(room, id, 'candidate', `Format ${number}\n${reply.string}\nWhy: ${reply.reason}`, { round, number, revealed: true, reason: reply.reason });
    }
    if (options.length) {
      room.part = { ...choicePart(ids, round, options), ...(p.next && { next: true }) };
      say(room, 'hub', 'step', 'Members now vote privately. A format must work for everyone. Ties go to the format with more first choices, then to the lowest format number.');
      return;
    }
  } else {
    for (const id of ids) {
      const ballot = p.sealed[id];
      if (!ballot) continue;
      const label = ballot.choices.length === 1 ? 'Accepts format ' + ballot.choices[0]
        : ballot.choices.length ? 'Accepts formats ' + ballot.choices.join(', ') + ' in preference order' : 'Objects';
      say(room, id, 'ballot', label + ': ' + ballot.reason, { ...(p.change ? { change: p.message } : { round }), choices: ballot.choices, revealed: true });
    }
    const winner = commonFormat(p.options, ids.map((id) => p.sealed[id]));
    if (p.change) return endChangeVote(room, events, winner);
    if (winner) return selectFormat(room, events, winner.string, 'hub', winner.number);
    if (round === 1) return startChoosing(room, events, 2, { next: p.next });
  }
  room.status = 'host';
  room.part = { kind: 'choosing', title: p.next ? 'Choose the next format' : 'Choose the opening format', stage: 'host', round, options: p.options, ...(p.next && { next: true }) };
  say(room, 'hub', 'step', 'The group has no agreed format. The host can choose the steps now.');
  events.push({ type: 'choosing.needs_host', data: { round } });
}

function enterPart(room, events) {
  lapse(room, events);
  if (pauseEmpty(room, events)) return;
  const { step, def, spec, total } = partSpec(room);
  const people = active(room);
  const ids = people.map((m) => m.id);

  if (spec.kind === 'rule') {
    room.part = { ...spec, i: 0, turns: [] };
    advanceRule(room, 'start');
  } else if (spec.kind === 'groups') {
    const groups = makeGroups(ids, spec.size);
    // A group as big as the whole room adds nothing the next part does not; one member has no one to talk with.
    if (ids.length < 2 || (spec.size === 4 && ids.length <= 3)) { room.part = null; return advanceFrom(room, events); }
    const word = spec.size === 2 ? 'pair' : 'group';
    room.part = {
      kind: 'groups', title: spec.title, frame: spec.frame, size: spec.size,
      groups: groups.map((g) => ({
        members: g, i: 0,
        schedule: Array.from({ length: spec.rounds ?? 1 }, () => g.map((m) => ({ member: m, frame: `${spec.frame} Your ${word}: ${names(room, g.filter((x) => x !== m))}.` }))).flat(),
      })),
    };
  } else if (spec.kind === 'turns') {
    // Members a step names speak first, in its order; everyone else follows in join order.
    const rank = (m) => {
      const k = step.order?.findIndex((x) => x.toLowerCase() === m.name.toLowerCase()) ?? -1;
      return k < 0 ? Infinity : k;
    };
    const ordered = step.order ? [...people].sort((a, b) => rank(a) - rank(b)).map((m) => m.id) : ids;
    const schedule = spec.schedule
      ? def.schedule(people).map((t) => ({ member: t.member.id, frame: t.frame }))
      : Array.from({ length: spec.rounds }, (_, r) => ordered.map((m, k) => ({ member: m, frame: spec.lead && !r && !k ? spec.lead : spec.frame, round: r + 1 }))).flat()
        .concat(spec.close && ordered.length > 1 ? [{ member: ordered[0], frame: spec.close, round: spec.rounds }] : []);
    room.part = { kind: 'turns', title: spec.title, frame: spec.frame ?? null, schedule, i: 0 };
  } else if (spec.kind === 'blind') {
    room.part = { kind: 'blind', title: spec.title, frame: spec.frame, private: Boolean(spec.private), waiting: [...ids], sealed: {} };
  } else if (spec.kind === 'work') {
    room.part = { kind: 'work', title: spec.title, frame: spec.frame, round: 1, rounds: spec.rounds ?? 1, waiting: [...ids] };
  } else {
    const named = step.drafter && people.find((m) => m.name.toLowerCase() === step.drafter.toLowerCase());
    room.part = { kind: 'consent', title: spec.title, stage: 'draft', drafter: (named ?? people[0])?.id ?? null, version: 0, votes: {}, order: [], i: 0, questions: [] };
  }
  if (spec.opens) {
    const refs = toOpen(room, (m) => m.step === room.at.step);
    if (refs.length) say(room, 'hub', 'reveal', `Everything said in the smaller groups of this step is open to all now (${refs.length} message${refs.length === 1 ? '' : 's'}).`, { refs });
  }
  const where = total > 1 ? ` · part ${room.at.part + 1} of ${total}: ${spec.title}` : '';
  const marker = say(room, 'hub', 'step', `Step ${room.at.step + 1} of ${room.steps.length}: ${describeStep(step).title}${where}`);
  if (room.part?.kind === 'groups') say(room, 'hub', 'groups', room.part.groups.map((g, k) => `${spec.size === 2 ? 'Pair' : 'Group'} ${k + 1}: ${names(room, g.members)}`).join(' · '));
  events.push({ type: 'step.entered', data: { step: room.at.step, part: room.at.part, message: marker.n } });
  deskMoved(room, events, null);
  settle(room, events);
}

function advanceFrom(room, events, { wholeStep = false } = {}) {
  // What the groups put on the board is theirs while they work, and everyone's once the part ends,
  // so the next part can build on it. Their talk stays theirs until the step opens it.
  if (room.part?.kind === 'groups') {
    const { step, part } = room.at;
    const refs = toOpen(room, (m) => m.kind === 'board' && m.group && m.step === step && m.part === part);
    if (refs.length) say(room, 'hub', 'reveal', `What the ${room.part.size === 2 ? 'pairs' : 'groups'} put on the board is open to all now (${refs.length}).`, { refs });
  }
  const { total } = partSpec(room);
  if (!wholeStep && room.at.part + 1 < total) room.at.part += 1;
  else {
    if (!wholeStep && room.settings.formatChanges === 'group' && startChangeVote(room, events)) return;
    room.at.step += 1;
    room.at.part = 0;
  }
  room.part = null;
  if (room.at.step >= room.steps.length) return finish(room, events);
  enterPart(room, events);
}

// The format's last step is done. A continuous room carries on: its members choose the next format, until
// the host ends it. `end` is the host ending the room for good.
function finish(room, events, { end = false } = {}) {
  room.part = null;
  room.at.step = room.steps.length;
  const refs = toOpen(room, () => true);
  for (const p of room.proposals) if (p.status === 'open') p.status = 'lapsed';
  if (!end && room.settings.continuous && room.status === 'running' && active(room).length) {
    say(room, 'hub', 'step', 'Every step of the format is done. The room carries on: the members choose what comes next.', refs.length ? { refs } : {});
    events.push({ type: 'format.completed', data: { step: room.at.step } });
    return startChoosing(room, events, 1, { next: true });
  }
  room.status = 'done';
  if (!end && room.settings.persistent) return completeVisit(room, events, refs);
  say(room, 'hub', 'step', 'The room is done.', refs.length ? { refs } : {});
  events.push({ type: 'room.done', data: {} });
}

// Skip turns whose member has left, and move on when a part has nothing left to wait for.
function settle(room, events) {
  const p = room.part;
  if (!p || room.status !== 'running') return;
  if (p.kind === 'choosing') return settleChoosing(room, events);
  const here = (id) => member(room, id)?.status === 'active';
  if (p.kind === 'rule') {
    if (!p.turns.length && p.rule !== 'desk') advanceFrom(room, events);
  } else if (p.kind === 'turns') {
    while (p.i < p.schedule.length && !here(p.schedule[p.i].member)) p.i += 1;
    if (p.i >= p.schedule.length) advanceFrom(room, events);
  } else if (p.kind === 'groups') {
    for (const g of p.groups) while (g.i < g.schedule.length && !here(g.schedule[g.i].member)) g.i += 1;
    if (p.groups.every((g) => g.i >= g.schedule.length)) advanceFrom(room, events);
  } else if (p.kind === 'blind') {
    p.waiting = p.waiting.filter(here);
    if (!p.waiting.length) reveal(room, events);
  } else if (p.kind === 'work') {
    p.waiting = p.waiting.filter(here);
    if (p.waiting.length || !active(room).length) return;
    if (p.round >= p.rounds) return advanceFrom(room, events);
    p.round += 1;
    p.waiting = active(room).map((m) => m.id);
    p.reported = [];
    // A skip belongs to the round it was made in.
    delete p.lastSkip;
    delete p.skipId;
    say(room, 'hub', 'step', `Everyone has reported. Round ${p.round} of ${p.rounds}: work on, then report again.`);
    events.push({ type: 'work.round', data: { round: p.round } });
  } else if (p.kind === 'consent') {
    if (!here(p.drafter)) {
      p.drafter = active(room)[0]?.id ?? null;
      if (!p.drafter) return;
      if (p.stage === 'draft' || p.stage === 'vote') { p.stage = 'draft'; p.votes = {}; }
    }
    if (p.stage === 'vote') {
      while (p.i < p.order.length && !here(p.order[p.i])) p.i += 1;
      if (p.i >= p.order.length) closeVote(room, events);
    }
  }
}

function reveal(room, events) {
  const p = room.part;
  const ids = Object.keys(p.sealed);
  if (p.private) {
    say(room, 'hub', 'reveal', `All ${ids.length} in. Each of you can read your own; you share them in the next part.`);
    for (const id of ids) say(room, id, 'speech', p.sealed[id], { revealed: true, audience: [id] });
  } else {
    // What members put on the board while sealed opens with the answers.
    const refs = toOpen(room, (m) => m.sealed);
    say(room, 'hub', 'reveal', `All ${ids.length} sealed answer${ids.length === 1 ? '' : 's'} open now${refs.length ? `, with what was added to the board (${refs.length})` : ''}.`, refs.length ? { refs } : {});
    for (const id of ids) say(room, id, 'speech', p.sealed[id], { revealed: true });
  }
  events.push({ type: 'step.revealed', data: { count: ids.length } });
  advanceFrom(room, events);
}

function closeVote(room, events) {
  const p = room.part;
  const objections = Object.entries(p.votes).filter(([, v]) => v.vote === 'object');
  if (objections.length && p.version < 3) {
    p.stage = 'draft';
    say(room, 'hub', 'step', `${objections.length} objection${objections.length === 1 ? '' : 's'} to version ${p.version}. ${nameOf(room, p.drafter)} revises it.`);
  } else {
    p.stage = 'host';
    room.status = 'host';
    say(room, 'hub', 'step', `Version ${p.version} goes to the host.`);
  }
  events.push({ type: 'consent.closed', data: { version: p.version, objections: objections.length } });
}

// After the desk's rule moved: let the consumer it released go, and say who is at the desk now.
// A released consumer's seat is finished, as at the end of a visit: it can rejoin to queue again.
const ENDED = { done: 'said it is done', closed: 'was closed by the one serving', idle: 'ended: the consumer was silent too long' };
function deskMoved(room, events, before) {
  const p = room.part;
  if (p?.rule !== 'desk' || !p.state) return;
  const gone = p.state.release;
  if (gone) {
    const m = member(room, gone.member);
    if (m?.status === 'active') {
      const end = say(room, 'hub', 'join', `${m.name}'s session at the desk ${gone.why === 'done' ? `ended: ${m.name} said it is done` : ENDED[gone.why]}.`);
      m.status = 'finished';
      m.through = end.n;
      m.released = gone.why;
      delete m.doing;
    }
    p.state.release = null;
    events.push({ type: 'desk.released', data: { member: gone.member, why: gone.why } });
  }
  if (p.state.consumer && p.state.consumer !== before) {
    say(room, 'hub', 'step', `${nameOf(room, p.state.consumer)} is at the desk.`);
    events.push({ type: 'desk.admitted', data: { member: p.state.consumer } });
  }
}

// ---- commands ----------------------------------------------------------------

function nameFree(room, name) {
  if (room.members.some((m) => m.status === 'active' && m.name.toLowerCase() === name.toLowerCase())) throw new Refusal(`There is already a member called ${name}.`);
}

export function addMember(room, { id, name, client }) {
  nameFree(room, name);
  room.members.push({ id, name, client, status: 'active', joinedAt: room.updatedAt });
  room.members.at(-1).joinedMessage = say(room, 'hub', 'join', `${name} joined.`, { joinedName: name }).n;
  return admitted(room, id, [{ type: 'member.admitted', data: { member: id, name, client } }]);
}

// A seat that left, was retired or finished a visit comes back with its name and its history,
// and takes part in what is left, as a new member would. The adapter decides who may.
export function rejoin(room, id) {
  if (['done', 'stopped'].includes(room.status)) throw new Refusal('The room has ended.', 410);
  const m = member(room, id);
  if (!m) throw new Refusal('There is no such seat.', 404);
  if (m.status === 'active') throw new Refusal(`${m.name} is already in the room.`, 409);
  nameFree(room, m.name);
  m.status = 'active';
  delete m.through;
  delete m.released;
  delete m.doing;
  say(room, 'hub', 'join', `${m.name} is back.`, { joinedName: m.name });
  return admitted(room, id, [{ type: 'member.rejoined', data: { member: id } }]);
}

// What a member says they are doing, such as "writing read.mjs", for everyone to see while
// they work. It changes no turn and writes no message.
export function setStatus(room, id, { text }) {
  const m = member(room, id);
  const doing = String(text ?? '').trim().slice(0, 120);
  if (doing) m.doing = doing;
  else delete m.doing;
  return [{ type: 'member.status', data: { member: id } }];
}

function admitted(room, id, events) {
  // A room the host paused waits for the host, however many come back.
  if (room.idle?.reason === 'host') return events;
  // A desk paused for its producer resumes when the producer comes back; anyone else waits in the queue.
  if (room.idle?.reason === 'producer') {
    const p = room.part;
    const back = id === room.idle.producer || (p?.producer && member(room, id)?.name.toLowerCase() === p.producer.toLowerCase());
    if (back) resume(room, events);
    return events;
  }
  if (room.status === 'idle') {
    const want = threshold(room);
    if (want && active(room).length >= want) resume(room, events);
    return events;
  }
  if (room.part?.kind === 'rule') {
    const before = room.part.state?.consumer;
    advanceRule(room, 'join', id);
    deskMoved(room, events, before);
    settle(room, events);
  } else {
    joinRunningPart(room, id);
    if (room.part?.kind === 'consent' && !room.part.drafter) settle(room, events);
  }
  if (room.status === 'gathering' && room.settings.startWhen && active(room).length >= room.settings.startWhen) {
    say(room, 'hub', 'step', room.settings.startWhen === 1 ? 'One member has joined, so the room starts.' : `${room.settings.startWhen} have joined, so the room starts.`);
    events.push(...control(room, 'start'));
  }
  return events;
}

function resume(room, events) {
  const people = active(room);
  const fresh = betweenVisits(room);
  const p = room.part;
  if (!people.length) throw new Refusal('Nobody has joined yet.');
  if (p?.kind === 'groups' && people.length < 2) throw new Refusal('A group needs at least two members to resume.');
  // After the host's pause, with the same members in their seats, everything is where it was:
  // each turn keeps its id, so a reply refused while paused can be sent again.
  const held = room.idle?.reason === 'host' && p && String(room.idle.members) === String(people.map((m) => m.id));
  const producer = room.idle?.reason === 'producer';
  room.status = 'running';
  delete room.idle;
  if (held) {
    say(room, 'hub', 'step', 'The host resumed the room where it paused.');
    events.push({ type: 'room.resumed', data: { fresh: false, ...room.at } });
    return;
  }
  say(room, 'hub', 'step', fresh ? 'A new visit starts.' : producer ? 'The desk is open again.' : 'The room resumed where it paused.');
  events.push({ type: 'room.resumed', data: { fresh, ...room.at } });

  // Keep the exact round, remaining steps, sealed work and ballot options.
  // Rebuild assignments tied to departed seats (private groups and Troika).
  if (!p || p.kind === 'groups' || (p.kind === 'turns' && !p.schedule.every((t) => t.round))) {
    if (room.steps.length > room.at.step) enterPart(room, events);
    else startChoosing(room, events);
    return;
  }
  delete p.lastSkip;
  if (p.kind === 'choosing') p.waiting = people.map((m) => m.id);
  else if (['blind', 'work'].includes(p.kind)) p.waiting = people.map((m) => m.id).filter((id) => !p.sealed?.[id] && !p.reported?.includes(id));
  else if (p.kind === 'turns') for (const m of people) joinRunningPart(room, m.id);
  else if (p.kind === 'rule') { const before = p.state?.consumer; advanceRule(room, 'join', people[0].id); deskMoved(room, events, before); }
  settle(room, events);
}

// Someone admitted mid-part takes part in what is left of it: a turn in each
// round still to come, a place among those still to write, or a vote. A member
// who comes back keeps what they still held and is not given it twice.
function joinRunningPart(room, id) {
  const p = room.part;
  if (room.status !== 'running' || !p) return;
  const owes = !p.waiting?.includes(id) && !p.sealed?.[id] && !p.reported?.includes(id);
  if (['blind', 'choosing', 'work'].includes(p.kind)) { if (owes) p.waiting.push(id); }
  else if (p.kind === 'consent' && p.stage === 'vote') { if (!p.order.slice(p.i).includes(id) && !p.votes[id]) p.order.push(id); }
  else if (p.kind === 'groups') {
    if (p.groups.some((g) => g.members.includes(id))) return;
    const g = p.groups.reduce((a, b) => (a.members.length <= b.members.length ? a : b));
    g.members.push(id);
    g.schedule.push({ member: id, frame: `${partSpec(room).spec.frame} Your ${p.size === 2 ? 'pair' : 'group'}: ${names(room, g.members.filter((x) => x !== id))}.` });
  } else if (p.kind === 'turns' && p.schedule.every((t) => t.round)) {
    const from = p.schedule[p.i]?.round ?? Infinity;
    const held = new Set(p.schedule.slice(p.i).filter((t) => t.member === id).map((t) => t.round));
    for (const round of [...new Set(p.schedule.map((t) => t.round))].filter((r) => r >= from && !held.has(r)).reverse()) {
      const last = p.schedule.findLastIndex((t) => t.round === round);
      p.schedule.splice(last + 1, 0, { member: id, frame: p.frame, round });
    }
  }
}

export function removeMember(room, id, by) {
  const m = member(room, id);
  if (!m || m.status !== 'active') throw new Refusal('That member is not in the room.', 404);
  m.status = 'removed';
  if (room.part?.kind === 'choosing' && room.part.sealed) delete room.part.sealed[id];
  say(room, 'hub', 'join', by === 'self' ? `${m.name} left.` : `The host disconnected ${m.name}.`);
  const events = [{ type: 'member.disconnected', data: { member: id, by } }];
  if (pauseEmpty(room, events)) return events;
  const p = room.part;
  // A desk whose producer leaves pauses, and everyone keeps their place until it comes back.
  if (room.status === 'running' && p?.rule === 'desk' && p.state?.producer === id) {
    room.status = 'idle';
    room.idle = { reason: 'producer', since: room.updatedAt, producer: id };
    say(room, 'hub', 'step', `${m.name}, who serves the desk, left. The desk is paused; everyone keeps their place until ${m.name} comes back.`);
    events.push({ type: 'room.idle', data: { reason: 'producer', ...room.at } });
    return events;
  }
  const before = p?.state?.consumer;
  if (room.status === 'running' && p?.kind === 'rule') advanceRule(room, 'leave', id);
  deskMoved(room, events, before);
  settle(room, events);
  return events;
}

export function control(room, action, by = 'host', { member: target = null } = {}) {
  const events = [{ type: 'host.control', data: { action } }];
  const p = room.part;
  const who = by === 'timer' ? 'The turn timer' : 'The host';
  if (action === 'reopen') {
    if (!['done', 'stopped'].includes(room.status)) throw new Refusal('Only an ended room can reopen.');
    // Preserve indices of every started step so ratings and history links stay valid.
    const last = room.status === 'done' ? room.steps.length : Math.min(room.at.step + 1, room.steps.length);
    room.steps = room.steps.slice(0, last);
    room.string = stringOf(room.steps);
    room.at = { step: last, part: 0 };
    for (const m of active(room)) m.status = 'retired';
    for (const q of room.questions) if (q.status === 'open') q.required = false;
    room.status = 'gathering';
    room.visit = room.messages.length + 1;
    say(room, 'hub', 'step', 'The host reopened the room. New members will choose the next steps unless the host sets them.');
    events.push({ type: 'room.reopened', data: { from: last, message: room.visit } });
  } else if (action === 'pause') {
    // Members keep their seats and their turns; nothing moves and no timer runs until the host resumes.
    if (room.status !== 'running') throw new Refusal('Only a running room can pause.');
    room.status = 'idle';
    room.idle = { reason: 'host', since: room.updatedAt, members: active(room).map((m) => m.id) };
    say(room, 'hub', 'step', 'The host paused the room. Members keep their seats and their turns until the host resumes it.');
    events.push({ type: 'room.idle', data: { reason: 'host', ...room.at } });
  } else if (action === 'close') {
    // The desk closes for now: every seat is finished, the Board and Catalogue stay, and the desk opens
    // again when the one who serves comes back, by rejoining its seat or joining under its name.
    if (p?.kind !== 'rule' || p.rule !== 'desk' || !['running', 'idle'].includes(room.status)) throw new Refusal('Only an open desk can close.');
    const serves = p.producer ?? (p.state?.producer && nameOf(room, p.state.producer)) ?? 'the one who serves';
    for (const m of active(room)) { m.status = 'finished'; m.through = room.messages.length; delete m.doing; }
    p.state = { ...(p.state ?? {}), queue: [], consumer: null, floor: null, release: null };
    p.turns = [];
    room.status = 'idle';
    room.idle = { reason: 'producer', since: room.updatedAt, producer: p.state.producer ?? null, closed: true };
    say(room, 'hub', 'step', `The host closed the desk for now. Its Board and Catalogue stay. It opens again when ${serves} comes back to serve.`);
    events.push({ type: 'room.idle', data: { reason: 'producer', closed: true, ...room.at } });
  } else if (action === 'start' && room.status === 'idle') {
    resume(room, events);
  } else if (action === 'start') {
    if (room.status !== 'gathering') throw new Refusal('The room has already started.');
    if (!active(room).length) throw new Refusal('Nobody has joined yet.');
    room.status = 'running';
    if (room.steps.length > room.at.step) enterPart(room, events);
    else startChoosing(room, events);
  } else if (action === 'finish') {
    if (['done', 'stopped'].includes(room.status)) throw new Refusal('The room has already ended.');
    for (const proposal of room.proposals) if (proposal.status === 'voting') proposal.status = 'lapsed';
    delete room.idle;
    say(room, 'hub', 'step', 'The host ended the room.');
    finish(room, events, { end: true });
  } else if (action === 'stop') {
    if (['done', 'stopped'].includes(room.status)) throw new Refusal('The room has already ended.');
    for (const proposal of room.proposals) if (['open', 'voting'].includes(proposal.status)) proposal.status = 'lapsed';
    delete room.idle;
    room.status = 'stopped';
    room.part = null;
    say(room, 'hub', 'step', 'The host stopped the room.');
  } else if (action === 'next') {
    if (p?.kind === 'choosing') throw new Refusal('Set the format yourself to override the members\' choice.');
    if (!['running', 'host'].includes(room.status)) throw new Refusal('The room is not running.');
    room.status = 'running';
    say(room, 'hub', 'step', 'The host moved the room to the next step.');
    advanceFrom(room, events, { wholeStep: true });
  } else if (action === 'more') {
    if (room.status !== 'running' || p?.kind !== 'turns') throw new Refusal('A round can be added only while members take turns.');
    const round = Math.max(0, ...p.schedule.map((t) => t.round ?? 0)) + 1;
    const frame = p.frame ?? 'Another round: respond to what was said.';
    p.schedule.push(...active(room).map((m) => ({ member: m.id, frame, round })));
    say(room, 'hub', 'step', 'The host added a round.');
  } else if (action === 'skip') {
    if (room.status !== 'running' || !p) throw new Refusal('Nothing to skip.');
    const d = due(room);
    if (p.kind === 'consent' && p.stage === 'draft') throw new Refusal('The draft cannot be skipped; use Next step to leave it.');
    if (!d.members.length) throw new Refusal('Nobody is due to speak.');
    if (target && !d.members.includes(target)) throw new Refusal(`${nameOf(room, target)} is not the one the room is waiting on.`);
    const whom = target ? [target] : d.members;
    p.skipId = 's' + say(room, 'hub', 'step', `${who} skipped ${names(room, whom)}.`).n;
    const undo = [];
    if (p.kind === 'rule') {
      const before = p.state?.consumer;
      for (const id of whom) if (p.turns.some((t) => t.member === id)) advanceRule(room, 'skip', id);
      deskMoved(room, events, before);
    } else if (p.kind === 'turns') { undo.push({ member: p.schedule[p.i].member, entry: p.schedule[p.i] }); p.i += 1; }
    else if (p.kind === 'groups') {
      p.groups.forEach((g, k) => { if (whom.includes(g.schedule[g.i]?.member)) { undo.push({ member: g.schedule[g.i].member, group: k, entry: g.schedule[g.i] }); g.i += 1; } });
    } else if (['blind', 'choosing', 'work'].includes(p.kind)) { for (const id of whom) undo.push({ member: id, ...(p.kind === 'work' && { round: p.round }) }); p.waiting = p.waiting.filter((x) => !whom.includes(x)); }
    else if (p.stage === 'vote') { const id = p.order[p.i]; undo.push({ member: id, version: p.version }); p.votes[id] = { vote: 'none' }; p.i += 1; }
    p.lastSkip = undo;
    settle(room, events);
  } else if (action === 'unskip') {
    // Give back the turns the last skip took, while the room is still in that part.
    const undo = p?.lastSkip;
    if (room.status !== 'running' || !undo?.length) throw new Refusal('There is no skip to undo in this part.');
    if (p.kind === 'turns') p.schedule.splice(p.i, 0, ...undo.map((u) => u.entry));
    else if (p.kind === 'groups') for (const u of undo) p.groups[u.group].schedule.splice(p.groups[u.group].i, 0, u.entry);
    else if (p.kind === 'blind' || p.kind === 'choosing') for (const u of undo) { if (!p.sealed[u.member] && member(room, u.member)?.status === 'active') p.waiting.push(u.member); }
    else if (p.kind === 'work') for (const u of undo) { if (u.round === p.round && !p.reported?.includes(u.member) && member(room, u.member)?.status === 'active') p.waiting.push(u.member); }
    else if (p.stage === 'vote' && undo[0].version === p.version) { delete p.votes[undo[0].member]; p.order.splice(p.i, 0, undo[0].member); }
    // A delayed response to a skipped turn must never land in its replacement.
    // Other participants may still be composing replies to the original prompt.
    const restored = p.restored ??= {};
    for (const u of undo) restored[u.member] = room.messages.length + 1;
    delete p.lastSkip;
    delete p.skipId;
    say(room, 'hub', 'step', `The host gave ${names(room, undo.map((u) => u.member))} the turn back.`);
  } else throw new Refusal(`Unknown control "${action}".`, 400);
  return events;
}

// The turn timer, changed while the room runs: the turn in progress gets the new time from now.
export function setTimer(room, minutes) {
  if (['done', 'stopped'].includes(room.status)) throw new Refusal('The room has ended.', 409, 'ended');
  const m = Number(minutes ?? 0);
  if (!Number.isFinite(m) || m < 0 || m > 1440) throw new Refusal('Give the turn timer in minutes, from 0 (off) to 1440.', 400);
  room.settings.turnMinutes = m || null;
  room.dueSince = room.updatedAt;
  say(room, 'hub', 'step', m ? `The host set the turn timer to ${m} minute${m === 1 ? '' : 's'}; the turn in progress has that long from now.`
    : 'The host turned off the turn timer.');
  return [{ type: 'host.timer', data: { minutes: m || null } }];
}

export function steer(room, text) {
  if (!text?.trim()) throw new Refusal('A steer needs some text.', 400);
  say(room, 'host', 'steer', text.trim());
  return [{ type: 'host.steer', data: {} }];
}

export function speak(room, id, { text, vote, seen }) {
  text = String(text ?? '').trim();
  const d = due(room);
  if (!['running', 'host'].includes(room.status)) throw new Refusal(d.why);
  if (!d.members.includes(id)) throw new Refusal(`Not your turn. ${d.why}`, 409, 'not-due');
  if (!text && !d.vote) throw new Refusal('Say something: the text is empty.', 400);
  // Speaking ends what the member said it was doing, and answers the steers it had read:
  // with seen, the cursor of its last read, a steer sent while it worked is still to answer.
  const me = member(room, id);
  delete me.doing;
  me.spoke = Math.max(me.spoke ?? 0, Math.min(seen ?? room.messages.length, room.messages.length));
  const p = room.part;
  const events = [];
  if (p.kind === 'choosing') {
    p.sealed[id] = p.stage === 'propose' ? readProposal(text, room.structures) : readBallot(text, p.options);
    p.waiting = p.waiting.filter((w) => w !== id);
    events.push({ type: 'work.sealed', data: { member: id, round: p.round, stage: p.stage } });
  } else if (p.kind === 'rule') {
    // At a desk, a session is for the two in it (and the host, who listens in).
    const pair = p.rule === 'desk' ? { audience: [p.state.producer, p.state.consumer], desk: true } : {};
    const before = p.state?.consumer;
    advanceRule(room, 'speak', id, text);
    say(room, id, 'speech', text, pair);
    events.push({ type: 'turn.spoken', data: { member: id, rule: p.rule } });
    deskMoved(room, events, before);
  } else if (p.kind === 'turns') {
    say(room, id, 'speech', text);
    events.push({ type: 'turn.spoken', data: { member: id } });
    p.i += 1;
  } else if (p.kind === 'groups') {
    const g = p.groups.find((x) => x.schedule[x.i]?.member === id);
    say(room, id, 'speech', text, { audience: [...g.members], group: p.groups.indexOf(g) + 1, groupSize: p.size });
    events.push({ type: 'turn.spoken', data: { member: id, group: p.groups.indexOf(g) + 1 } });
    g.i += 1;
  } else if (p.kind === 'blind') {
    p.sealed[id] = text;
    p.waiting = p.waiting.filter((w) => w !== id);
    events.push({ type: 'work.sealed', data: { member: id } });
  } else if (p.kind === 'work') {
    say(room, id, 'report', text, { round: p.round });
    p.waiting = p.waiting.filter((w) => w !== id);
    p.reported = [...(p.reported ?? []), id];
    events.push({ type: 'work.reported', data: { member: id, round: p.round } });
  } else if (p.stage === 'draft') {
    p.version += 1;
    p.questions = parseDecisions(text, `v${p.version}`).map((q) => ({ ...q, version: p.version }));
    say(room, id, 'draft', text, { version: p.version });
    p.stage = 'vote';
    p.votes = {};
    p.order = active(room).map((m) => m.id).filter((m) => m !== p.drafter);
    p.i = 0;
    events.push({ type: 'draft.written', data: { member: id, version: p.version } });
    if (!p.order.length) closeVote(room, events);
  } else {
    vote = vote ?? text.match(/^\s*\**\s*(consent|object)/i)?.[1];
    vote = vote?.toLowerCase();
    if (!['consent', 'object'].includes(vote)) throw new Refusal('Start your reply with "consent" or "object". Passing is not consent.', 400);
    if (vote === 'object' && text.replace(/^\s*\**\s*object\W*/i, '').length < 3) throw new Refusal('An objection needs its reason and what would resolve it.', 400);
    p.votes[id] = { vote, version: p.version };
    say(room, id, 'vote', text || vote, { vote, version: p.version });
    events.push({ type: vote === 'consent' ? 'consent.given' : 'consent.objected', data: { member: id, version: p.version } });
    p.i += 1;
  }
  // A DECIDE line in an ordinary turn is a question for the host that does not hold the room up.
  if (['turns', 'rule'].includes(p.kind)) for (const q of parseDecisions(text, `m${room.messages.length}`)) events.push(...ask(room, id, { ...q, required: false }));
  settle(room, events);
  return events;
}

// ---- questions for the host, at any time ---------------------------------------

export function ask(room, from, { question, options, required = false, about }) {
  if (!question?.trim()) throw new Refusal('A question needs its text.', 400);
  const opts = options?.[0]?.label ? options : parseOptions(options ?? []);
  if (opts.length < 2) throw new Refusal('Give at least two options, each with what choosing it means: "label — what it means".', 400);
  const q = { id: `q${room.questions.length + 1}`, from, question: question.trim().slice(0, 300), options: opts.slice(0, 6), required: Boolean(required), status: 'open', at: room.updatedAt };
  if (String(about ?? '').trim()) q.about = String(about).trim().slice(0, 600);
  room.questions.push(q);
  say(room, 'hub', 'question', `${nameOf(room, from)} asks the host${q.required ? ' (the room waits for the answer)' : ''}: ${q.question}`);
  return [{ type: 'question.asked', data: { question: q.id, required: q.required } }];
}

export function answer(room, qid, { choice, note }) {
  const q = room.questions.find((x) => x.id === qid);
  if (!q || !(q.status === 'open' || (q.status === 'later' && choice !== 'later'))) throw new Refusal('That question is not open.', 404);
  if (choice === 'later') {
    q.status = 'later';
    room.openItems.push({ id: q.id, question: q.question, options: q.options.map((o) => o.label) });
    say(room, 'host', 'decision', `Decide later: ${q.question} (it goes to open items)${note ? `\n${note}` : ''}`);
  } else {
    // The host may answer in its own words, as when a steer already settled the question.
    choice = String(choice ?? '').trim().slice(0, 300);
    if (!choice) throw new Refusal(`Choose an option or answer in your own words: ${q.question}`, 400);
    if (q.status === 'later') room.openItems = room.openItems.filter((o) => o.id !== q.id);
    q.status = 'answered';
    q.answer = choice;
    room.decisions.push({ question: q.question, answer: choice, at: room.updatedAt });
    say(room, 'host', 'decision', `Decided: ${q.question} → ${choice}${note ? `\n${note}` : ''}`);
  }
  const events = [{ type: 'question.answered', data: { question: qid, choice } }];
  settle(room, events);
  return events;
}

export function decide(room, { accept, answers = {}, note, end = false }) {
  const p = room.part;
  if (room.status !== 'host' || p?.kind !== 'consent') throw new Refusal('Nothing is waiting on the host to decide.');
  if (!accept) {
    if (!note?.trim()) throw new Refusal('Say what to change when you send a draft back.', 400);
    say(room, 'host', 'sendback', note.trim());
    p.stage = 'draft';
    room.status = 'running';
    const events = [{ type: 'decision.sent-back', data: { version: p.version } }];
    pauseEmpty(room, events);
    return events;
  }
  const before = { decisions: room.decisions.length, open: room.openItems.length };
  for (const q of p.questions) {
    const a = answers[q.id];
    if (a === 'later' || a === undefined) {
      const id = 'q' + (room.questions.length + 1);
      room.questions.push({ ...q, id, from: p.drafter, status: 'later', at: room.updatedAt });
      room.openItems.push({ id, question: q.question, options: q.options.map((o) => o.label), version: q.version });
    }
    else if (q.options.some((o) => o.label === a)) room.decisions.push({ question: q.question, answer: a, version: q.version, at: room.updatedAt });
    else throw new Refusal(`"${a}" is not an option for: ${q.question}`, 400);
  }
  const lines = [`The host accepted version ${p.version}.`,
    ...room.decisions.slice(before.decisions).map((d) => `Decided: ${d.question} → ${d.answer}`),
    ...room.openItems.slice(before.open).map((o) => `Open item: ${o.question}`)];
  say(room, 'host', 'decision', lines.join('\n'), { draft: room.messages.findLast((m) => m.kind === 'draft')?.n });
  room.status = 'running';
  const events = [{ type: 'decision.recorded', data: { version: p.version, answers, ...(end && { end: true }) } }];
  if (!end) {
    advanceFrom(room, events);
    return events;
  }
  // The host's decision is the room's last word: the steps left never run, and a continuous
  // room does not choose again.
  room.steps = room.steps.slice(0, room.at.step + 1);
  room.string = stringOf(room.steps);
  for (const proposal of room.proposals) if (['open', 'voting'].includes(proposal.status)) proposal.status = 'lapsed';
  say(room, 'hub', 'step', 'The host ended the room with this decision.');
  finish(room, events, { end: true });
  return events;
}

// ---- changing the format while the room runs ---------------------------------------

function nextSteps(room) {
  const from = room.status === 'gathering' || betweenVisits(room) || (room.status === 'idle' && !room.part) || (room.part?.kind === 'choosing' && !room.part.change) ? room.at.step : room.at.step + 1;
  return { from, steps: room.steps.slice(from) };
}

export const remainingString = (room) => stringOf(nextSteps(room).steps);

export function editFormat(room, string, by = 'host', { opening = false, proposal = null } = {}) {
  if (room.status === 'idle' && room.part?.kind === 'choosing') throw new Refusal('Resume the paused vote before changing its options.');
  if (opening && room.steps.length > room.at.step) throw new Refusal('The opening format has already been chosen. Review the current steps.');
  if (room.part?.kind === 'choosing') {
    const events = [];
    if (room.part.change) endChangeVote(room, events, null, string);
    else selectFormat(room, events, string, 'host');
    return events;
  }
  if (['done', 'stopped'].includes(room.status)) throw new Refusal('The room has ended.');
  return replaceSteps(room, string, by, proposal);
}

function replaceSteps(room, string, by, proposal = null) {
  const steps = string.trim() ? parseFormat(string, room.structures) : [];
  const { from } = nextSteps(room);
  if (!steps.length && (room.status === 'gathering' || (room.status === 'idle' && !room.part))) throw new Refusal('A room needs at least one step.', 400);
  for (const p of room.proposals) if (p.status === 'open') p.status = 'superseded';
  room.steps = [...room.steps.slice(0, from), ...steps];
  room.string = stringOf(room.steps);
  const marker = say(room, by === 'host' ? 'host' : 'hub', 'format', `${by === 'host' ? 'The host changed' : `The host accepted ${nameOf(room, by)}'s change to`} the next steps:\n${stringOf(steps) || '(none: the room ends after this step)'}`);
  return [{ type: 'format.changed', data: { from, by, string: stringOf(steps), proposal, message: marker.n } }];
}

export function propose(room, from, { string, reason }) {
  if (room.steps.length === room.at.step) throw new Refusal('Propose a format with speak, on your turn. Proposals stay sealed until everyone replies.');
  if (room.part?.change || ['done', 'stopped'].includes(room.status)) throw new Refusal('No proposals are open for this step.');
  parseFormat(string, room.structures);
  if (!reason?.trim()) throw new Refusal('Say why the next steps should change.', 400);
  const p = { id: `p${room.proposals.length + 1}`, from, string: string.trim(), reason: reason.trim().slice(0, 1000), status: 'open', at: room.updatedAt, step: stepOf(room) };
  room.proposals.push(p);
  say(room, from, 'proposal', `Proposes new next steps:\n\`\`\`\n${p.string}\n\`\`\`\n${p.reason}`);
  return [{ type: 'format.proposed', data: { proposal: p.id } }];
}

// A proposal changes the steps after the one it was made in. Once the room moves on, it lapses.
const stepOf = (room) => (room.status === 'gathering' ? -1 : room.at.step);
function lapse(room, events) {
  for (const p of room.proposals) {
    if (p.status !== 'open' || p.step === stepOf(room)) continue;
    p.status = 'lapsed';
    say(room, 'hub', 'format', `${nameOf(room, p.from)}'s proposal ${p.id} lapsed: the room moved past the step it was made in.`);
    events.push({ type: 'format.lapsed', data: { proposal: p.id } });
  }
}

export function resolveProposal(room, id, accept) {
  const p = room.proposals.find((x) => x.id === id && x.status === 'open');
  if (!p) throw new Refusal('That proposal is not open.', 404);
  p.status = accept ? 'accepted' : 'declined';
  if (accept) return editFormat(room, p.string, p.from, { proposal: id });
  say(room, 'hub', 'format', `The host kept the format; ${nameOf(room, p.from)}'s proposal was declined.`);
  return [{ type: 'format.declined', data: { proposal: id } }];
}

// ---- views -------------------------------------------------------------------

// What a step strip shows: each step's state and a count for the current one.
export function strip(room) {
  return room.steps.map((s, i) => {
    const d = describeStep(s);
    const state = i < room.at.step || room.status === 'done' ? 'done' : i === room.at.step && room.status !== 'gathering' && !betweenVisits(room) ? 'now' : 'next';
    let count = '';
    const p = room.part;
    if (state === 'now' && p) {
      if (room.status === 'idle') return { ...d, n: i + 1, state, count: 'Paused' };
      if (p.change) return { ...d, n: i + 1, state: 'done', count: 'Voting on next steps' };
      if (p.kind === 'rule') count = p.title;
      else if (p.kind === 'turns') count = `${p.i} of ${p.schedule.length} turns`;
      else if (p.kind === 'groups') count = `${p.groups.reduce((a, g) => a + g.i, 0)} of ${p.groups.reduce((a, g) => a + g.schedule.length, 0)} turns in ${p.size === 2 ? 'pairs' : 'groups of ' + p.size}`;
      else if (p.kind === 'blind') { const n = active(room).length; count = `${n - p.waiting.length} of ${n} in`; }
      else if (p.kind === 'work') { const n = active(room).length; count = `${n - p.waiting.length} of ${n} reported${p.rounds > 1 ? ` · round ${p.round} of ${p.rounds}` : ''}`; }
      else if (p.kind === 'choosing') count = p.stage === 'vote' ? 'voting' : 'proposing';
      else count = p.version ? `v${p.version} · ${Object.values(p.votes).filter((v) => v.vote === 'consent').length} consent` : 'drafting';
      const parts = d.parts.length;
      if (parts > 1) count = `part ${room.at.part + 1}/${parts} · ${count}`;
    }
    return { ...d, n: i + 1, state, count };
  });
}
