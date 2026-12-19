// read(room, viewer, cursor): everything one viewer may know about a room, as data.
// It is the contract every UI and adapter codes against. The hub serves it unchanged,
// so its shape is versioned (READ_VERSION) and described in read-schema.mjs.
//
// Delivery, exactly once. Each readable message has one delivery point: its own
// number, or, for group talk the viewer could not read when it was said, the number
// of the message that opened it. A read from cursor c returns the messages whose
// delivery point is in (c, end], so the same cursor always gives the same answer,
// pages never repeat, and a member at 24 still gets message 12 when 25 opens it.
// A private note (1-2-4-All part 1) is never opened, so only its author ever gets it.

import { Refusal } from './refusal.mjs';
import { canRead, nameOf, openers } from './messages.mjs';
import { canSee } from './canvas.mjs';
import { due, frameFor, turnOf, deadline } from './turns.mjs';
import { strip, remainingString } from './engine.mjs';
import { recap, visitHistory } from './visits.mjs';
import { actionsFor as allActions } from './actions.mjs';
import { sketchKey, fileKey } from './snapshot.mjs';

export const READ_VERSION = 8;
const PAGE = 50;

const refuse = (message, status, code) => new Refusal(message, status, code);

// Who may read. The host reads everything readable to the host; a member reads while
// active. A departed seat gets nothing new: the adapter decides whether it may rejoin.
function viewerOf(room, viewer) {
  if (viewer === 'host') return { id: 'host', name: 'host', host: true };
  const m = room.members.find((x) => x.id === viewer);
  if (!m || m.status !== 'active') throw refuse('That member is not in the room.', 403, 'forbidden');
  return { id: m.id, name: m.name, host: false };
}

const NONE = new Map();

// A message the viewer could read when it was said is delivered at its own number. Group
// talk the viewer was outside of is delivered at the message that opened it.
function deliveryPoints(room, viewer) {
  const opened = openers(room);
  const points = [];
  for (const m of room.messages) {
    if (!canRead(m, viewer, opened)) continue;
    const at = canRead(m, viewer, NONE) ? m.n : opened.get(m.n);
    points.push({ at, m, opened: opened.has(m.n) });
  }
  return points.sort((a, b) => a.at - b.at || a.m.n - b.m.n);
}

const scopeOf = (m, opened) => (!m.audience ? 'all' : opened ? 'opened' : m.group ? 'group' : m.desk ? 'session' : 'private');

function message(room, m, at, opened = false) {
  const { audience, desk, ...rest } = m;
  const out = { ...rest, fromName: nameOf(room, m.from), scope: scopeOf(m, opened) };
  if (at !== m.n) out.openedIn = at;
  return out;
}

// ---- state --------------------------------------------------------------------

const person = (room, id) => ({ id, name: nameOf(room, id) });

function progressOf(room) {
  const p = room.part;
  if (!p || !['running', 'host'].includes(room.status)) return null;
  const active = room.members.filter((m) => m.status === 'active').length;
  if (p.kind === 'turns') return { done: p.i, total: p.schedule.length, unit: 'turns' };
  if (p.kind === 'groups') return { done: p.groups.reduce((a, g) => a + g.i, 0), total: p.groups.reduce((a, g) => a + g.schedule.length, 0), unit: 'turns' };
  if (p.kind === 'blind') return { done: active - p.waiting.length, total: active, unit: 'answers' };
  if (p.kind === 'choosing' && p.stage !== 'host') return { done: Object.keys(p.sealed ?? {}).length, total: active, unit: p.stage === 'vote' ? 'ballots' : 'proposals' };
  if (p.kind === 'consent' && p.stage === 'vote') return { done: Object.keys(p.votes).length, total: p.order.length, unit: 'votes' };
  if (p.kind === 'work') return { done: active - p.waiting.length, total: active, unit: 'reports' };
  if (p.kind === 'rule') return { done: p.i, total: null, unit: 'turns' };
  return null;
}

// A member's place in a desk's queue, from 1, or null when it is not waiting at a desk.
function placeOf(room, id) {
  const q = room.part?.rule === 'desk' ? room.part.state?.queue ?? [] : [];
  if (room.part?.rule === 'desk' && room.part.state?.consumer === id) return 0;
  const k = q.indexOf(id);
  return k < 0 ? null : k + 1;
}

function dueKind(room) {
  const p = room.part;
  if (['gathering', 'idle', 'done', 'stopped'].includes(room.status)) return room.status;
  if (room.questions.some((q) => q.required && q.status === 'open')) return 'question';
  if (!p) return 'none';
  if (p.kind === 'choosing') return p.stage === 'host' ? 'host-format' : p.change ? 'change-vote' : p.stage === 'vote' ? 'format-vote' : 'format-propose';
  if (p.kind === 'work') return 'work';
  if (p.kind === 'consent') return p.stage === 'draft' ? 'draft' : p.stage === 'vote' ? 'consent' : 'host-decide';
  return p.kind;
}

function partOf(room) {
  const p = room.part;
  if (!p) return null;
  const out = { kind: p.kind, title: p.title, step: room.at.step, part: room.at.part };
  if (p.kind === 'choosing') Object.assign(out, { stage: p.stage, round: p.round, change: Boolean(p.change), next: Boolean(p.next), options: p.options ?? [] });
  if (p.kind === 'work') Object.assign(out, { round: p.round, rounds: p.rounds });
  if (p.kind === 'groups') Object.assign(out, { size: p.size, groups: p.groups.map((g) => g.members.map((id) => person(room, id))) });
  if (p.kind === 'blind') Object.assign(out, { private: Boolean(p.private), sealed: Object.keys(p.sealed).length });
  if (p.kind === 'consent') {
    Object.assign(out, {
      stage: p.stage, version: p.version, drafter: p.drafter ? person(room, p.drafter) : null,
      draft: null, draftText: null,
      votes: Object.entries(p.votes).map(([id, v]) => ({ ...person(room, id), vote: v.vote })),
      questions: p.questions,
    });
  }
  if (p.kind === 'consent') {
    // The draft being voted on or decided travels with the part, so a client that joins
    // after many messages can still show what Accept would accept.
    const d = room.messages.findLast((m) => m.kind === 'draft' && m.version === p.version && m.step === room.at.step);
    if (d) Object.assign(out, { draft: d.n, draftText: d.text });
  }
  if (p.lastSkip?.length) out.lastSkip = p.lastSkip.map((u) => person(room, u.member));
  return out;
}

// The host's steers a member has not answered: those since it last spoke, the latest three.
// A room stored before members kept when they spoke goes by their last message.
function steersFor(room, id) {
  const m = room.members.find((x) => x.id === id);
  const last = m?.spoke ?? room.messages.findLast((x) => x.from === id)?.n ?? 0;
  return room.messages.filter((x) => x.kind === 'steer' && x.n > last).slice(-3).map((x) => ({ n: x.n, text: x.text, at: x.at }));
}

// What others did to a member's own board work since it last spoke: moves, removals, restores, and
// links to or from it. A turn opens with it, so a member need not re-read the room to find it.
function changesFor(room, id, opened) {
  const m = room.members.find((x) => x.id === id);
  const last = m?.spoke ?? room.messages.findLast((x) => x.from === id)?.n ?? 0;
  const mine = new Set([...room.board.notes, ...room.board.sketches].filter((x) => x.by === id).map((x) => x.id));
  const touches = (x) => [x.note, x.sketch, ...(x.ends ?? [])].some((i) => i && mine.has(i));
  const all = room.messages.filter((x) => x.n > last && x.kind === 'board' && x.by && x.by !== id && touches(x) && canRead(x, id, opened));
  return all.slice(-8).map((x) => ({ n: x.n, text: x.text.replace(/^Board · /, '') }));
}

function stateOf(room, who) {
  const d = due(room);
  const turn = who.host ? null : turnOf(room, who.id);
  const limit = room.settings.turnMinutes;
  const progress = progressOf(room);
  const working = room.part?.kind === 'work' ? new Set(room.part.waiting) : new Set();
  return {
    room: {
      id: room.id, name: room.name, topic: room.topic, status: room.status, createdAt: room.createdAt, updatedAt: room.updatedAt,
      visit: room.visit ?? 1,
      settings: {
        formatChanges: room.settings.formatChanges, turnMinutes: limit ?? null, startWhen: room.settings.startWhen ?? null,
        persistent: Boolean(room.settings.persistent), continuous: Boolean(room.settings.continuous),
      },
    },
    you: { ...who, turn, frame: turn ? frameFor(d, who.id) : null, place: placeOf(room, who.id), steers: who.host ? [] : steersFor(room, who.id), changes: who.host ? [] : changesFor(room, who.id, openers(room)) },
    due: {
      kind: dueKind(room),
      waitingOn: d.members.map((id) => person(room, id)),
      host: Boolean(d.host),
      progress,
      deadline: deadline(room),
      why: d.why,
    },
    part: partOf(room),
    steps: strip(room).map((s) => ({
      n: s.n, key: s.key, title: s.title, structure: s.structure, means: s.means, link: s.link, source: s.source,
      state: s.state, count: s.count, progress: s.state === 'now' ? progress : null,
    })),
    remaining: remainingString(room),
    // A member's own line of what they are doing, and whether they are away working on a Work step.
    members: room.members.map((m) => ({
      id: m.id, name: m.name, client: m.client ?? '', status: m.status, joinedAt: m.joinedAt ?? null,
      doing: m.doing ?? null, working: working.has(m.id),
    })),
    questions: room.questions.filter((q) => ['open', 'later'].includes(q.status)).map((q) => ({
      id: q.id, from: person(room, q.from), question: q.question, options: q.options, required: Boolean(q.required), status: q.status,
      ...(q.about && { about: q.about }),
    })),
    proposals: room.proposals.filter((p) => ['open', 'voting'].includes(p.status)).map((p) => ({
      id: p.id, from: person(room, p.from), string: p.string, reason: p.reason, status: p.status, step: p.step,
    })),
  };
}

// The Board as an index: notes and links whole (they are short), sketches and pinned
// files as metadata. Their content comes from content(). Work still sealed by a blind part is
// left out for everyone but its author and the host, who see it marked `sealed: true`.
function boardOf(room, viewer) {
  const opened = openers(room);
  const see = (x) => canSee(x, viewer, opened);
  const shown = (x) => {
    const { sealed, sealedFor, ...rest } = x;
    return { ...rest, byName: nameOf(room, x.by), ...(x.removedBy && { removedByName: nameOf(room, x.removedBy) }), ...(sealed && !opened.has(sealed) && { sealed: true }) };
  };
  const notes = room.board.notes.filter(see);
  const ids = new Set([...notes, ...room.board.sketches.filter(see)].map((x) => x.id));
  return {
    // A note replaced by one still sealed stands for this viewer as if it were not replaced yet.
    notes: notes.map((n) => { const out = shown(n); if (n.replacedBy && !ids.has(n.replacedBy)) delete out.replacedBy; return out; }),
    links: room.board.links.filter((l) => see(l) && ids.has(l.from) && ids.has(l.to)).map(shown),
    sketches: room.board.sketches.filter(see).map(shown),
    files: room.files.map((f) => ({ ...f, byName: nameOf(room, f.by) })),
  };
}

function briefOf(room) {
  const r = recap(room);
  return {
    decisions: room.decisions,
    openItems: room.openItems,
    result: r.result,
    steer: r.steer ?? null,
    important: r.important.map((n) => n.id),
    visits: visitHistory(room),
  };
}

// ---- the read -------------------------------------------------------------------

// cursor 0 is a first read: the brief, the Board and the latest page of messages, with
// history.before telling where older ones start. A later cursor pages forward.
// `since`, the revision of the reader's last read, also brings the Board when an item was
// moved after it: moving posts no message.
export function read(room, viewer, cursor = 0, { limit = PAGE, actionsFor = allActions, since = null } = {}) {
  const who = viewerOf(room, viewer);
  const total = room.messages.length;
  if (!Number.isInteger(cursor) || cursor < 0) throw refuse('A cursor is a message number from an earlier read.', 400, 'invalid');
  if (!Number.isInteger(limit) || limit < 1) throw refuse('A limit is a positive whole number.', 400, 'invalid');
  const first = cursor === 0;
  const from = first ? Math.max(0, total - limit) : Math.min(cursor, total);
  const end = first ? total : Math.min(total, from + limit);

  const points = deliveryPoints(room, viewer);
  const messages = points.filter((p) => p.at > from && p.at <= end).map((p) => message(room, p.m, p.at, p.opened));
  const boardChanged = first || room.messages.slice(from, end).some((m) => ['board', 'file'].includes(m.kind) || m.refs?.length)
    || (Number.isInteger(since) && (room.board.moved ?? 0) > since);

  const out = {
    version: READ_VERSION,
    revision: room.revision ?? 0,
    cursor: end,
    more: end < total,
    state: stateOf(room, who),
    actions: actionsFor(room, viewer),
    messages,
  };
  if (boardChanged) out.board = boardOf(room, viewer);
  // The brief comes again whenever what it says may have changed, so an open page sees an accepted result.
  const briefChanged = boardChanged || room.messages.slice(from, end).some((m) => ['decision', 'steer'].includes(m.kind));
  if (briefChanged) out.brief = briefOf(room);
  if (first) {
    out.history = { before: from + 1, more: points.some((p) => p.at <= from) };
  }
  return structuredClone(out);
}

// One piece of content the read leaves out. Sketch HTML and file text live outside the room,
// so the adapter passes `blob(key)`, its lookup for what command results handed it as `blobs`
// (a room saved before schema 3 still holds its own in room.blobs until pack() moves them).
//   { sketch: id }        one sketch, with its HTML
//   { file: name }        one pinned file, with its text
//   { message: n }        one message, if this viewer may read it
//   { history: { before, limit } }  older messages by the same delivery points as read(),
//                         newest last; pass history.before again to go further back
export function content(room, viewer, ref = {}, { blob = () => undefined } = {}) {
  viewerOf(room, viewer);
  const text = (key) => {
    const value = blob(key) ?? room.blobs?.[key];
    if (typeof value !== 'string') throw refuse('That content is not in storage.', 404, 'not-found');
    return value;
  };
  if (ref.sketch) {
    const s = room.board.sketches.find((x) => x.id === ref.sketch);
    if (!s || !canSee(s, viewer, openers(room))) throw refuse('There is no such sketch.', 404, 'not-found');
    const { sealed, sealedFor, ...rest } = s;
    return structuredClone({ sketch: { ...rest, byName: nameOf(room, s.by), html: text(sketchKey(s.id)) } });
  }
  if (ref.file) {
    const f = room.files.find((x) => x.name === ref.file);
    if (!f) throw refuse('There is no such pinned file.', 404, 'not-found');
    return structuredClone({ file: { ...f, byName: nameOf(room, f.by), text: text(fileKey(f.name, f.version)) } });
  }
  if (ref.message !== undefined) {
    const opened = openers(room);
    const m = Number.isInteger(ref.message) && room.messages[ref.message - 1];
    if (!m || !canRead(m, viewer, opened)) throw refuse('There is no such message for you to read.', 404, 'not-found');
    return structuredClone({ message: message(room, m, m.n, opened.has(m.n)) });
  }
  if (ref.history) {
    const { before, limit = PAGE } = ref.history;
    if (!Number.isInteger(before) || before < 1 || !Number.isInteger(limit) || limit < 1) throw refuse('Give history a message number to read before and a positive limit.', 400, 'invalid');
    const older = deliveryPoints(room, viewer).filter((p) => p.at < before);
    // Never split the messages one opening delivers: the next page reads strictly before.
    let start = Math.max(0, older.length - limit);
    while (start > 0 && older[start - 1].at === older[start].at) start -= 1;
    const page = older.slice(start);
    return structuredClone({ history: { messages: page.map((p) => message(room, p.m, p.at, p.opened)), before: page[0]?.at ?? before, more: older.length > page.length } });
  }
  throw refuse('Ask for a sketch, a file, a message or history.', 400, 'invalid');
}
