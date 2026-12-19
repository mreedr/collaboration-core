export const active = (room) => room.members.filter((m) => m.status === 'active');
export const member = (room, id) => room.members.find((m) => m.id === id);
export const nameOf = (room, id) => (id === 'host' ? 'host' : id === 'hub' ? 'hub' : member(room, id)?.name ?? id);
export const names = (room, ids) => ids.map((id) => nameOf(room, id)).join(', ');

// Messages are written once and never changed, so an adapter can store them as rows.
export function say(room, from, kind, text, extra = {}) {
  const msg = { n: room.messages.length + 1, ...(room.visit && { visit: room.visit }), from, kind, text, at: room.updatedAt, step: room.at.step, part: room.at.part, ...extra };
  room.messages.push(msg);
  return msg;
}

// The group talk that later messages opened to everyone: each opening message lists it in refs.
// Message number → the number of the message that opened it.
export function openers(room) {
  const by = new Map();
  for (const m of room.messages) for (const n of m.refs ?? []) if (!by.has(n)) by.set(n, m.n);
  return by;
}

// Who may read a message. A message without an audience is for everyone. Group talk is for
// its group, and the host who listens in, until a later message opens it. A private note
// (1-2-4-All's part 1) has no group, so nothing ever opens it: its author shares it by speaking.
// Board work sealed during a blind part is like group talk: its author and the host read it, and
// everyone once the answers open.
export const canRead = (msg, id, opened) => !msg.audience || msg.audience.includes(id) || (msg.desk && id === 'host') ||
  (Boolean(msg.group || msg.sealed) && (id === 'host' || opened.has(msg.n)));

// The numbers of the not-yet-opened group talk that `which` selects, for an opening message's refs.
export function toOpen(room, which) {
  const opened = openers(room);
  return room.messages.filter((m) => m.audience && (m.group || m.sealed) && !opened.has(m.n) && which(m)).map((m) => m.n);
}

// A host choice in a message: "DECIDE: question | option - what it means | …", optionally followed
// by "ABOUT: what to look at before choosing, links included".
export const DECIDE = /^\s*[-*]?\s*\**DECIDE\**\s*:\s*(.+)$/i;
export const ABOUT = /^\s*[-*]?\s*\**ABOUT\**\s*:\s*(.+)$/i;

// A draft's text without its host choices: what an accepted result reads as.
export const withoutDecisions = (text) => text.split('\n').filter((line) => !DECIDE.test(line) && !ABOUT.test(line)).join('\n').trim();
