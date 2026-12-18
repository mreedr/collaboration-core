import { Refusal } from './refusal.mjs';
import { nameOf, say } from './messages.mjs';
import { sketchKey, fileKey } from './snapshot.mjs';
import { placeNew, tell, canSee, visibleItem } from './canvas.mjs';
import { openers } from './messages.mjs';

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

// ---- the board: a shared canvas of notes, sketches and the links between them ------
// Each item has a place on the canvas (canvas.mjs); its author gives what it means.

// A member whose reply was lost cannot tell a write that never arrived from one that arrived and was
// later removed or revised. A key it chooses settles it: the same key again from the same author adds
// nothing and answers with the item the first write made, as it now stands.
function keyOf(key) {
  if (key === undefined) return null;
  const k = String(key).trim();
  if (!k || k.length > 80) throw new Refusal('A key is 1 to 80 characters of your choosing, the same each time you send one write.', 400);
  return k;
}
const repeatOf = (items, by, key) => key && items.find((x) => x.by === by && x.key === key);

// A note never changes. To revise one, its author adds a note that replaces it: the new note takes
// the old one's section, group and place in the brief, and the Board shows the newest of the line.
export function addNote(room, by, { section, group, text, important, heading, replaces, at, near, side, size, key }) {
  const k = keyOf(key);
  const first = repeatOf(room.board.notes, by, k);
  if (first) return { events: [], note: first, repeated: true };
  if (!text?.trim()) throw new Refusal('A note needs text.', 400);
  if (text.length > 400) throw new Refusal('Keep a note under 400 characters; say the rest in the room.', 400);
  const old = replaces === undefined ? null : room.board.notes.find((n) => n.id === replaces);
  if (replaces !== undefined) {
    if (!old) throw new Refusal(`There is no note ${replaces} to replace.`, 404);
    if (by !== 'host' && old.by !== by) throw new Refusal(`${replaces} is ${nameOf(room, old.by)}'s note; you can replace only your own.`, 403, 'forbidden');
    if (old.replacedBy) throw new Refusal(`${replaces} was already replaced by ${old.replacedBy}; replace that one.`, 400);
    if (old.removed) throw new Refusal(`${replaces} was removed; restore it before replacing it.`, 400);
  }
  const note = { id: `n${room.board.notes.length + 1}`, section: (section || old?.section || 'Notes').trim().slice(0, 60), group: (group ?? old?.group ?? '').trim().slice(0, 60), text: text.trim(), by, at: room.updatedAt };
  if (important === true || (important === undefined && old?.important)) note.important = true;
  if (k) note.key = k;
  // A heading names a column, a stage or a region of the board: short, drawn large, with no card.
  if (heading === true || (heading === undefined && old?.heading)) {
    if (note.text.length > 120) throw new Refusal('Keep a heading under 120 characters; it names a part of the board.', 400);
    note.heading = true;
  }
  const opened = openers(room);
  placeNew(room.board, note, { at, near, side, size }, old, (x) => canSee(x, by, opened));
  if (old) { note.replaces = old.id; old.replacedBy = note.id; }
  room.board.notes.push(note);
  tell(room, by, `Board · ${note.section} · ${nameOf(room, by)} added ${note.id}${old ? ` (replaces ${old.id})` : ''}: ${note.text}`, { note: note.id }, note);
  return { events: [{ type: 'note.added', data: { id: note.id } }], note };
}

export function markNote(room, { id, important }) {
  const note = room.board.notes.find((n) => n.id === id);
  if (!note || typeof important !== 'boolean') throw new Refusal('Choose a Board note to include in the brief.', 400);
  note.important = important;
  say(room, 'hub', 'board', important ? 'The host added ' + id + ' to the brief: ' + note.text : 'The host removed ' + id + ' from the brief.');
  return [{ type: 'note.marked', data: { id, important } }];
}

// A link is an arrow between two items on the board: notes, sketches or one of each.
export function addLink(room, by, { from, to, label }) {
  if (!from || !to) throw new Refusal('Link two items by their ids, such as n1 and s2.', 400);
  for (const id of [from, to]) if (visibleItem(room, id, by).removed) throw new Refusal(`${id} was removed; restore it to link it.`, 400);
  // Anyone may link any two items it can see, as anyone may move them: sorting others' work is part
  // of using the board. The arrow keeps who drew it, and the conversation is told.
  if (from === to) throw new Refusal(`A link joins two different items; ${from} was given twice.`, 400);
  if (room.board.links.some((l) => l.from === from && l.to === to)) throw new Refusal(`${from} → ${to} is already linked.`, 400);
  const link = { from, to, label: (label || '').trim().slice(0, 60), by };
  room.board.links.push(link);
  tell(room, by, `Board · ${nameOf(room, by)} linked ${from} → ${to} ${link.label}`.trim(), { ends: [from, to] }, link);
  return [{ type: 'link.added', data: { from, to } }];
}

// A drawing or a screen, as HTML the page shows in a sandbox with no scripts, at its place on the canvas.
// A sketch with the title of one its author can see is that one's next version, in its place; the old
// ones stay, to show change over time. Versions follow a line, named by its first sketch's id, so two
// members who drew blind under the same title keep two drawings.
export function addSketch(room, by, { section, title, html, at, near, side, size, key }) {
  const k = keyOf(key);
  const first = repeatOf(room.board.sketches, by, k);
  if (first) return { events: [], sketch: first, repeated: true };
  if (!title?.trim()) throw new Refusal('A sketch needs a title.', 400);
  if (!html?.trim()) throw new Refusal('A sketch needs HTML.', 400);
  if (html.length > 60 * 1024) throw new Refusal('Keep a sketch under 60 KB of HTML.', 413);
  const t = title.trim().slice(0, 80);
  const opened = openers(room);
  const before = room.board.sketches.filter((s) => s.title === t && canSee(s, by, opened)).at(-1);
  const id = `s${room.board.sketches.length + 1}`;
  const line = before?.line ?? id;
  const version = room.board.sketches.filter((s) => s.line === line).length + 1;
  const sketch = { id, line, section: (section || before?.section || 'Sketches').trim().slice(0, 60), title: t, version, size: html.length, by, at: room.updatedAt };
  if (k) sketch.key = k;
  placeNew(room.board, sketch, { at, near, side, size }, before, (x) => canSee(x, by, opened));
  store(room, sketchKey(sketch.id), html);
  room.board.sketches.push(sketch);
  tell(room, by, `Board · ${nameOf(room, by)} added ${sketch.id}: ${t} v${version}`, { sketch: sketch.id }, sketch);
  return { events: [{ type: 'sketch.added', data: { id: sketch.id, version } }], sketch };
}
