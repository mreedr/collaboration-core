// The shape of a saved room. Raise it whenever a change needs upgrade() to fill something in,
// and add a saved room of the new version to test/fixtures/rooms/.
export const SCHEMA = 5;

export function createRoom({ id, name, topic, string, steps, openedBy, now, settings = {} }) {
  return {
    schema: SCHEMA,
    id, name, topic, string, steps, openedBy,
    createdAt: now, updatedAt: now, revision: 0,
    status: 'gathering', // gathering, running, host, idle, done, stopped
    at: { step: 0, part: 0 },
    part: null,
    members: [],
    messages: [],
    board: { notes: [], links: [], sketches: [] },
    files: [],
    questions: [],
    proposals: [],
    decisions: [],
    openItems: [],
    settings: {
      formatChanges: settings.formatChanges ?? 'host', turnMinutes: settings.turnMinutes || null, startWhen: settings.startWhen || null,
      persistent: Boolean(settings.persistent), continuous: Boolean(settings.continuous),
    },
    dueKey: null,
    dueSince: null,
  };
}

import { placeAll } from './canvas.mjs';

// Where a sketch's HTML or a pinned file's text is stored, outside the room.
export const sketchKey = (id) => `sketch/${id}`;
export const fileKey = (name, version) => `file/${name}/v${version}`;

// A room saved by an older hub gets the fields this one expects, with empty defaults.
export function upgrade(room) {
  if (!room) return room;
  if ((room.schema ?? 1) > SCHEMA) throw new Error(`Room ${room.id} was saved by a newer hub (schema ${room.schema}).`);
  // 3 → 4, first, because the defaults below use the new name: what was called the plan is the
  // format. Settings, the part that chooses one and the turn queues of parts take the new names.
  // Messages keep their kinds: a message is never changed once written.
  if ((room.schema ?? 1) < 4) {
    if (room.settings && Object.hasOwn(room.settings, 'planChanges')) {
      room.settings.formatChanges ??= room.settings.planChanges;
      delete room.settings.planChanges;
    }
    const p = room.part;
    if (p?.kind === 'planning') p.kind = 'choosing';
    if (p?.plan) { p.schedule = p.plan; delete p.plan; }
    for (const g of p?.groups ?? []) if (g.plan) { g.schedule = g.plan; delete g.plan; }
  }
  // 1 → 2: files, questions, proposals, sketches, settings; options carry meanings.
  room.files ??= [];
  room.questions ??= [];
  room.proposals ??= [];
  room.decisions ??= [];
  room.openItems ??= [];
  room.board ??= { notes: [], links: [] };
  room.board.sketches ??= [];
  room.settings ??= { turnMinutes: null, startWhen: null };
  // The first rooms changed formats only by the host and kept no update time.
  room.settings.formatChanges ??= 'host';
  room.updatedAt ??= room.createdAt ?? 0;
  if (['done', 'stopped'].includes(room.status)) for (const p of room.proposals) if (p.status === 'open') p.status = 'lapsed';
  for (const q of room.part?.questions ?? []) q.options = q.options.map((o) => (typeof o === 'string' ? { label: o, means: '' } : o));
  // 2 → 3: messages are never changed after they are written. Opened group talk got its
  // audience back, now that the opening message's refs say it is open. Sketch HTML and file
  // text move out of the room, into room.blobs until pack() hands them to storage.
  if ((room.schema ?? 1) < 3) {
    const refd = new Set(room.messages.flatMap((m) => m.refs ?? []));
    for (const m of room.messages) {
      if (!m.wasFor) continue;
      if (refd.has(m.n)) m.audience = m.wasFor;
      delete m.wasFor;
    }
    room.blobs ??= {};
    for (const s of room.board.sketches) {
      if (typeof s.html !== 'string') continue;
      room.blobs[sketchKey(s.id)] = s.html;
      s.size = s.html.length;
      delete s.html;
    }
    for (const f of room.files) {
      if (typeof f.text !== 'string') continue;
      f.version ??= 1;
      room.blobs[fileKey(f.name, f.version)] = f.text;
      f.size = f.text.length;
      delete f.text;
    }
    room.settings.persistent = Boolean(room.settings.persistent);
    room.settings.continuous = false;
    room.revision ??= 0;
  }
  // A link's message, from 0.7.0 to 0.7.2, wrote its ends over its sender: every Board message is
  // the hub's, so it gets its sender back and its ends their own field. It is read as it was meant
  // to be written; the stored row is left as it is.
  for (const m of room.messages) {
    if (m.kind !== 'board' || m.from === 'hub' || m.ends) continue;
    m.ends = [m.from, m.to];
    m.from = 'hub';
    delete m.to;
  }
  // 4 → 5: the Board is a canvas. Every note and sketch has a place, given in the order they were added.
  placeAll(room.board);
  room.schema = SCHEMA;
  return room;
}

// Storage in three parts, so a save never rewrites what has not changed:
//   state     one small record, rewritten after each command;
//   messages  rows, appended (a command's result lists them as `added`);
//   blobs     sketch HTML and file text by key, written once (a result lists new ones as `blobs`).
export function pack(room) {
  const { messages, blobs = {}, ...state } = room;
  return structuredClone({ state, messages, blobs });
}

export function unpack(state, messages) {
  return upgrade({ ...structuredClone(state), messages: structuredClone(messages) });
}
