// The public API: everything an adapter or a UI may use. Pure and synchronous: a command
// takes a room and returns a new one, and nothing else changes. Only the trusted adapter
// holds room snapshots; it binds each actor to an authenticated seat, never to a request field.
import * as engine from './engine.mjs';
import { checkCommand } from './actions.mjs';
import { drivers } from './rules.mjs';
import { definitions, parseFormat, stringOf } from './steps.mjs';
import { Refusal } from './refusal.mjs';
import { newBlobs } from './board.mjs';
import { deadline } from './turns.mjs';
import { actionsFor } from './actions.mjs';
import { read, content } from './read.mjs';
import { pack, unpack } from './snapshot.mjs';

export { Refusal };
export { SCHEMA, upgrade, pack, unpack } from './snapshot.mjs';
export { deadline } from './turns.mjs';
export { actionsFor } from './actions.mjs';
export { read, content, READ_VERSION } from './read.mjs';
export { readSchema, contentSchema, CODES } from './read-schema.mjs';
export { STEPS, STARTERS, definitions, parseString, parseFormat, stringOf, describeStep } from './steps.mjs';
export { summarize } from './metrics.mjs';
export { roomRuns, structureReport, ratings } from './structures.mjs';

// Every result: the new room, the events to log, the messages this command added (store them
// as rows; they never change) and the content it wrote (store it by key; read with content()).
function result(room, out, now, before = 0) {
  const key = engine.dueKey(room);
  if (room.dueKey !== key) {
    room.dueKey = key;
    room.dueSince = now;
  }
  const blobs = room[newBlobs] ?? {};
  delete room[newBlobs];
  const { events, ...details } = Array.isArray(out) ? { events: out } : out;
  return { room, ...details, events: events.map((e) => ({ ...e, at: now })), added: room.messages.slice(before), blobs };
}

export function openRoom(input, now = Date.now(), rules = {}) {
  const { id, openedBy = { actor: 'host' }, source = 'host', files = [] } = input;
  if (!id || typeof id !== 'string') throw new Refusal('Give the room a stable id.', 400);
  const topic = String(input.topic ?? '').trim().slice(0, 4000);
  const name = (String(input.name ?? '').trim() || topic.replace(/\s+/g, ' ')).slice(0, 80);
  if (!name) throw new Refusal('Give the room a topic or a name.', 400);
  const string = String(input.string ?? '').trim();
  const structures = definitions(input.structures, rules);
  const steps = string ? parseFormat(string, structures) : [];
  const formatChanges = input.formatChanges || (steps.length ? 'host' : 'group');
  if (!['group', 'host'].includes(formatChanges)) throw new Refusal('Choose group or host for format changes.', 400);
  const settings = {
    formatChanges, persistent: input.persistent === true, continuous: input.continuous === true,
    turnMinutes: Math.max(0, Number(input.turnMinutes) || 0) || null,
    startWhen: Math.max(0, Math.floor(Number(input.startWhen) || 0)) || null,
  };
  const room = engine.createRoom({ id, name, topic, string, steps, openedBy: structuredClone(openedBy), settings, now });
  if (structures.length) room.structures = structures;
  for (const f of files) engine.pinFile(room, source === 'host' ? 'host' : openedBy.actor, f);
  const data = { name, source, string: stringOf(steps), files: room.files.map((f) => f.name) };
  if (steps.length && input.reason) data.reason = String(input.reason).trim().slice(0, 1000);
  return result(room, [{ type: 'room.opened', data }], now);
}

function requireMember(room, actor) {
  if (!room.members.some((m) => m.id === actor && m.status === 'active')) throw new Refusal('That member is not in the room.', 403);
}

function apply(room, actor, type, body) {
  if (actor === 'host') {
    switch (type) {
      case 'join':
        if (['done', 'stopped'].includes(room.status)) throw new Refusal('The room has ended.', 410);
        if (!/^[a-zA-Z0-9_.-]+$/.test(body.id ?? '') || typeof body.id !== 'string' ||
            body.id in Object.prototype || ['host', 'hub'].includes(body.id) || room.members.some((m) => m.id === body.id)) {
          throw new Refusal('Give this member a unique, non-reserved id.', 400);
        }
        if (!body.name?.trim()) throw new Refusal('Give this member a name.', 400);
        return engine.addMember(room, body);
      case 'rejoin': return engine.rejoin(room, body.member);
      case 'disconnect': return engine.removeMember(room, body.member, 'host');
      case 'control': return engine.control(room, body.action, 'host', body);
      case 'tick':
        if (deadline(room) == null || deadline(room) > room.updatedAt) throw new Refusal('No turn has expired.');
        return engine.control(room, 'skip', 'timer');
      case 'steer': return engine.steer(room, body.text);
      case 'timer': return engine.setTimer(room, body.minutes);
      case 'decide': return engine.decide(room, body);
      case 'answer': return engine.answer(room, body.question ?? body.id, body);
      case 'editFormat': return engine.editFormat(room, String(body.string ?? ''), 'host', { opening: body.opening });
      case 'resolveProposal': return engine.resolveProposal(room, body.proposal ?? body.id, body.accept);
      case 'markNote': return engine.markNote(room, body);
      case 'pin': return engine.pinFile(room, 'host', body);
      case 'unpin': return engine.unpinFile(room, body.name);
    }
  } else {
    requireMember(room, actor);
    switch (type) {
      case 'speak': return engine.speak(room, actor, body);
      case 'ask': return engine.ask(room, actor, body);
      case 'propose': return engine.propose(room, actor, body);
      case 'leave': return engine.removeMember(room, actor, 'self');
      case 'status': return engine.setStatus(room, actor, body);
    }
  }
  switch (type) {
    case 'note': return engine.addNote(room, actor, body);
    case 'link': return engine.addLink(room, actor, body);
    case 'sketch': return engine.addSketch(room, actor, body);
    case 'place': return engine.placeItem(room, actor, body);
    case 'remove': return engine.removeItem(room, actor, body);
    case 'restore': return engine.restoreItem(room, actor, body);
    default: throw new Refusal('This command is unavailable to this participant.', 403);
  }
}

// The caller can persist the returned room and events together, or discard both.
// Neither a successful command nor a refusal changes a previous snapshot.
export function transition(snapshot, actor, type, body = {}, now = Date.now(), rules = {}) {
  return dispatch(snapshot, actor, type, body, now, rules, false);
}

// Use this path for untrusted client commands. Admission, time and retries
// belong to the trusted adapter, which supplies the actor and the clock.
export function command(snapshot, actor, type, body = {}, now = Date.now(), rules = {}) {
  return dispatch(snapshot, actor, type, body, now, rules, true);
}

function dispatch(snapshot, actor, type, body, now, rules, strict) {
  const room = engine.upgrade(structuredClone(snapshot));
  checkCommand(room, actor, type, body, strict);
  room.updatedAt = now;
  room[drivers] = rules;
  const out = apply(room, actor, type, structuredClone(body));
  delete room[drivers];
  room.revision = (room.revision ?? 0) + 1;
  return result(room, out, now, snapshot.messages.length);
}

// Bind trusted rules once at application startup. No process-wide registration.
export function createCore(rules) {
  const registry = Object.freeze({ ...rules });
  return {
    openRoom: (input, now) => openRoom(input, now, registry),
    command: (room, actor, type, body, now) => command(room, actor, type, body, now, registry),
    transition: (room, actor, type, body, now) => transition(room, actor, type, body, now, registry),
    // Reading needs no rules: these are the same functions the module exports.
    read, content, actionsFor, deadline, pack, unpack,
  };
}
