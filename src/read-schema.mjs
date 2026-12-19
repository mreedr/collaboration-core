// The shape of read() and content(), as JSON Schema (draft 2020-12 keywords only:
// type, properties, required, items, enum, additionalProperties). A UI in any language
// can validate against it; the hub serves read() unchanged. Raise READ_VERSION in
// read.mjs for any change a client could notice, and say what changed here.
//
// 2: the Work step (due.kind 'work', progress unit 'reports', part.round and part.rounds),
//    members' doing and working, settings.continuous, and part.next on a next-format vote.
// 3: the plan is called the format: settings.formatChanges, due kinds host-format, format-vote
//    and format-propose, part kind choosing. you.steers: the host's steers since you last spoke.
//    A doing line clears when its member speaks. speak takes seen, the cursor of the member's
//    last read; a steer after it is still to answer.
// 4: brief.result is the whole accepted draft, in any room, and a later read carries the brief
//    again when it holds a decision, a steer or a Board change. A note can replace one of its
//    author's own: notes carry replaces and replacedBy. A pin's message names its file in file.
// 5: notes and sketches carry key; you.changes; Board messages carry by.
// 6: a link's message names the two items it joins in ends, [from, to]. From 0.7.0 to 0.7.2 it
//    carried them as from and to, and so showed the link's first item as its sender.
// 7: the desk step: you.place is a member's place in the desk's queue (from 1), or null; a desk
//    session's talk is scope private, for the two in it and the host.
// 8: you.place is 0 while the member is at the desk; a desk session's talk is scope session.

import { READ_VERSION } from './read.mjs';

const str = { type: 'string' };
const int = { type: 'integer' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const nullable = (s) => ({ ...s, type: [s.type, 'null'].flat() });
const obj = (properties, required = Object.keys(properties), extra = {}) => ({ type: 'object', properties, required, ...extra });
const list = (items) => ({ type: 'array', items });
const person = obj({ id: str, name: str });

const progress = nullable(obj({ done: int, total: nullable(int), unit: { enum: ['turns', 'answers', 'proposals', 'ballots', 'votes', 'reports'] } }));

const message = obj({
  n: int, from: str, fromName: str, kind: str, text: str, at: num, step: int, part: int,
  scope: { enum: ['all', 'group', 'private', 'opened', 'session'] },
  openedIn: int, visit: int, group: int, groupSize: int, version: int, vote: str, refs: list(int),
  note: str, sketch: str, file: str, sealed: bool, by: str, ends: list(str),
}, ['n', 'from', 'fromName', 'kind', 'text', 'scope']);

// Every refusal, thrown or attached to an action, carries one of these codes.
export const CODES = ['forbidden', 'invalid', 'not-found', 'not-open', 'not-due', 'stale-turn', 'stale-draft', 'ended', 'paused'];
const code = { enum: CODES };

const action = obj({
  type: str, target: { type: 'object' }, inputs: list(str), allowed: bool, code, reason: str,
}, ['type', 'allowed']);

const state = obj({
  room: obj({
    id: str, name: str, topic: str,
    status: { enum: ['gathering', 'running', 'host', 'idle', 'done', 'stopped'] },
    createdAt: num, updatedAt: num, visit: int,
    settings: obj({ formatChanges: { enum: ['host', 'group'] }, turnMinutes: nullable(num), startWhen: nullable(int), persistent: bool, continuous: bool }),
  }),
  you: obj({ id: str, name: str, host: bool, turn: nullable(str), frame: nullable(str), place: nullable(int),
    steers: { type: 'array', items: obj({ n: int, text: str, at: num }) },
    changes: { type: 'array', items: obj({ n: int, text: str }) } }),
  due: obj({
    kind: { enum: ['gathering', 'idle', 'done', 'stopped', 'question', 'none', 'host-format', 'change-vote', 'format-vote', 'format-propose',
      'draft', 'consent', 'host-decide', 'turns', 'groups', 'blind', 'rule', 'work'] },
    waitingOn: list(person), host: bool, progress, deadline: nullable(num), why: str,
  }),
  part: nullable(obj({
    kind: str, title: str, step: int, part: int, draft: nullable(int), draftText: nullable(str), round: int, rounds: int, next: bool,
  }, ['kind', 'title', 'step', 'part'])),
  steps: list(obj({ n: int, key: str, title: str, state: { enum: ['done', 'now', 'next'] }, count: str, progress }, ['n', 'key', 'title', 'state', 'count', 'progress'])),
  remaining: str,
  // doing: the member's own line of what they are on; working: they owe a report on a Work step.
  members: list(obj({ id: str, name: str, client: str, status: str, joinedAt: nullable(num), doing: nullable(str), working: bool })),
  questions: list(obj({ id: str, from: person, question: str, about: str, options: list(obj({ label: str, means: str })), required: bool, status: str },
    ['id', 'from', 'question', 'options', 'required', 'status'])),
  proposals: list(obj({ id: str, from: person, string: str, reason: str, status: str, step: int })),
});

// Where an item sits on the Board's canvas, in canvas units: x right, y down, no bounds.
const place = obj({ x: int, y: int, w: int, h: int }, ['x', 'y', 'w', 'h']);

const board = obj({
  notes: list(obj({ id: str, section: str, group: str, text: str, by: str, byName: str, at: num, important: bool, heading: bool, key: str, replaces: str, replacedBy: str, place, sealed: bool, removed: bool, removedBy: str, removedByName: str, removedWhy: str }, ['id', 'section', 'text', 'by', 'byName', 'place'])),
  links: list(obj({ from: str, to: str, label: str, by: str, byName: str, sealed: bool }, ['from', 'to', 'label', 'by', 'byName'])),
  sketches: list(obj({ id: str, line: str, section: str, title: str, version: int, by: str, byName: str, at: num, size: int, key: str, place, sealed: bool, removed: bool, removedBy: str, removedByName: str, removedWhy: str }, ['id', 'line', 'title', 'version', 'by', 'size', 'place'])),
  files: list(obj({ name: str, by: str, byName: str, at: num, version: int, size: int }, ['name', 'by', 'size'])),
});

const brief = obj({
  decisions: list(obj({ question: str, answer: str }, ['question', 'answer'])),
  openItems: list(obj({ question: str, options: list(str) }, ['question', 'options'])),
  result: nullable(obj({ n: int, text: str })),
  steer: nullable(str),
  important: list(str),
  visits: list({ type: 'object' }),
});

export const readSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'collaboration-core read',
  ...obj({
    version: { enum: [READ_VERSION] }, revision: int, cursor: int, more: bool,
    state, actions: list(action), messages: list(message),
    board, brief, history: obj({ before: int, more: bool }),
  }, ['version', 'revision', 'cursor', 'more', 'state', 'actions', 'messages']),
};

export const contentSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'collaboration-core content',
  type: 'object',
  properties: {
    sketch: obj({ id: str, title: str, version: int, html: str, by: str, byName: str }, ['id', 'title', 'version', 'html']),
    file: obj({ name: str, text: str, version: int, by: str, byName: str }, ['name', 'text']),
    history: obj({ messages: list(message), before: int, more: bool }),
    message,
  },
};
