import { Refusal } from './refusal.mjs';
import { nameOf, say } from './messages.mjs';
import { sketchKey, fileKey } from './snapshot.mjs';

// Content written during one command, by key: the command's result hands it to the adapter
// to store. The room itself keeps only each item's size.
export const newBlobs = Symbol('blobs');
const store = (room, key, text) => { (room[newBlobs] ??= {})[key] = text; };

// ---- files the room can read ---------------------------------------------------

export function pinFile(room, by, { name, text }) {
  name = String(name ?? '').trim().slice(0, 120);
  if (!name) throw new Refusal('A pinned file needs a name.', 400);
  if (typeof text !== 'string' || !text.length) throw new Refusal('A pinned file needs text.', 400);
  if (text.length > 256 * 1024) throw new Refusal('Pin files under 256 KB.', 413);
  const old = room.files.find((f) => f.name === name);
  // Versions of a name never repeat, even after an unpin, so each has its own storage key.
  room.pinned ??= {};
  const version = Math.max(room.pinned[name] ?? 0, old?.version ?? 0) + 1;
  room.pinned[name] = version;
  store(room, fileKey(name, version), text);
  if (old) Object.assign(old, { by, at: room.updatedAt, version, size: text.length });
  else room.files.push({ name, by, at: room.updatedAt, version, size: text.length });
  // How to read it is the adapter's to say: the message names the file in `file`.
  say(room, 'hub', 'file', `${nameOf(room, by)} ${old ? 'updated' : 'pinned'} ${name}.`, { file: name });
  return [{ type: 'file.pinned', data: { name } }];
}

export function unpinFile(room, name) {
  const i = room.files.findIndex((f) => f.name === name);
  if (i < 0) throw new Refusal('No such pinned file.', 404);
  room.files.splice(i, 1);
  say(room, 'hub', 'file', 'The host unpinned ' + name + '.');
  return [{ type: 'file.unpinned', data: { name } }];
}

// ---- the board: meaning from members, layout from the hub -------------------------

// A note never changes. To revise one, its author adds a note that replaces it: the new note takes
// the old one's section, group and place in the brief, and the Board shows the newest of the line.
export function addNote(room, by, { section, group, text, important, replaces }) {
  if (!text?.trim()) throw new Refusal('A note needs text.', 400);
  if (text.length > 400) throw new Refusal('Keep a note under 400 characters; say the rest in the room.', 400);
  const old = replaces === undefined ? null : room.board.notes.find((n) => n.id === replaces);
  if (replaces !== undefined) {
    if (!old) throw new Refusal(`There is no note ${replaces} to replace.`, 404);
    if (by !== 'host' && old.by !== by) throw new Refusal(`${replaces} is ${nameOf(room, old.by)}'s note; you can replace only your own.`, 403, 'forbidden');
    if (old.replacedBy) throw new Refusal(`${replaces} was already replaced by ${old.replacedBy}; replace that one.`, 400);
  }
  const note = { id: `n${room.board.notes.length + 1}`, section: (section || old?.section || 'Notes').trim().slice(0, 60), group: (group ?? old?.group ?? '').trim().slice(0, 60), text: text.trim(), by, at: room.updatedAt };
  if (important === true || (important === undefined && old?.important)) note.important = true;
  if (old) { note.replaces = old.id; old.replacedBy = note.id; }
  room.board.notes.push(note);
  say(room, 'hub', 'board', `Board · ${note.section} · ${nameOf(room, by)} added ${note.id}${old ? ` (replaces ${old.id})` : ''}: ${note.text}`, { note: note.id });
  return { events: [{ type: 'note.added', data: { id: note.id } }], note };
}

export function markNote(room, { id, important }) {
  const note = room.board.notes.find((n) => n.id === id);
  if (!note || typeof important !== 'boolean') throw new Refusal('Choose a Board note to include in the brief.', 400);
  note.important = important;
  say(room, 'hub', 'board', important ? 'The host added ' + id + ' to the brief: ' + note.text : 'The host removed ' + id + ' from the brief.');
  return [{ type: 'note.marked', data: { id, important } }];
}

export function addLink(room, by, { from, to, label }) {
  const ids = new Set(room.board.notes.map((n) => n.id));
  if (!ids.has(from) || !ids.has(to)) throw new Refusal('Link two notes by their ids, such as n1 and n4.', 400);
  // Notes by everyone share one numbering, so a link needs at least one note of the linker's own.
  const mine = room.board.notes.filter((n) => n.by === by).map((n) => n.id);
  if (by !== 'host' && !mine.includes(from) && !mine.includes(to)) {
    throw new Refusal(`Neither ${from} nor ${to} is your note, so nothing was linked. Your notes: ${mine.join(', ') || 'none yet'}; add_note answers with each new note's id.`, 400);
  }
  if (room.board.links.some((l) => l.from === from && l.to === to)) throw new Refusal(`${from} → ${to} is already linked.`, 400);
  room.board.links.push({ from, to, label: (label || '').trim().slice(0, 60), by });
  say(room, 'hub', 'board', `Board · ${nameOf(room, by)} linked ${from} → ${to} ${room.board.links.at(-1).label}`.trim());
  return [{ type: 'link.added', data: { from, to } }];
}

// A sketch of a screen, as HTML the page shows in a sandbox with no scripts.
// A sketch with a title already on the board is its next version; the old ones stay, to show change over time.
export function addSketch(room, by, { section, title, html }) {
  if (!title?.trim()) throw new Refusal('A sketch needs a title.', 400);
  if (!html?.trim()) throw new Refusal('A sketch needs HTML.', 400);
  if (html.length > 60 * 1024) throw new Refusal('Keep a sketch under 60 KB of HTML.', 413);
  const t = title.trim().slice(0, 80);
  const version = room.board.sketches.filter((s) => s.title === t).length + 1;
  const sketch = { id: `s${room.board.sketches.length + 1}`, section: (section || 'Sketches').trim().slice(0, 60), title: t, version, size: html.length, by, at: room.updatedAt };
  store(room, sketchKey(sketch.id), html);
  room.board.sketches.push(sketch);
  say(room, 'hub', 'board', `Board · ${nameOf(room, by)} added ${sketch.id}: ${t} v${version}`, { sketch: sketch.id });
  return { events: [{ type: 'sketch.added', data: { id: sketch.id, version } }], sketch };
}
