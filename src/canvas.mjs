// The Board is a shared canvas with no edges. Every note and sketch has a place,
// { x, y, w, h }, in canvas units: x grows to the right, y grows down, and nothing is out of
// bounds. What an item means comes from its author (section, text, links); where it sits is
// anyone's to change. An item added with no place goes at the end of its section's row, and a
// new section starts a row below everything else, so a room that never places anything still
// reads left to right, section by section.
import { Refusal } from './refusal.mjs';
import { nameOf, say, openers } from './messages.mjs';

const GAP = 40; // between items in a row, and beside an item placed near another
const ROW_GAP = 120; // between rows, leaving room for a section's label and a sketch's caption
const NOTE_W = 280;
const SKETCH = { w: 400, h: 250 };
const SIDES = ['right', 'below', 'left', 'above', 'over'];

// A note is drawn as a card whose height follows its text. This is the hub's estimate, generous
// because words wrap early, and a note is never shorter: a size given for one can only make it taller,
// so an item placed below it never covers its text.
const noteHeight = (text, w) => 52 + 20 * Math.ceil((1.2 * text.length) / Math.max(8, Math.floor((w - 24) / 7.5)));
// A heading is a note drawn as large text with no card, to name a column, a stage or a region.
const headingHeight = (text, w) => 12 + 36 * Math.ceil((13 * text.length) / Math.max(40, w - 24));
const headingWidth = (text) => Math.min(900, Math.max(160, 13 * text.length + 24));
const heightOf = (item, w) => (item.heading ? headingHeight(item.text, w) : noteHeight(item.text, w));
const fitText = (item, s) => (item.text === undefined ? s : { ...s, h: Math.max(s.h, heightOf(item, s.w)) });

// Notes that were not replaced, and the newest sketch of each line of versions, less what was removed.
export function liveItems(board) {
  const newest = new Map(board.sketches.map((s) => [s.line, s.id]));
  return [...board.notes.filter((n) => !n.replacedBy), ...board.sketches.filter((s) => newest.get(s.line) === s.id)].filter((x) => !x.removed);
}

export function findItem(board, id) {
  return board.notes.find((n) => n.id === id) ?? board.sketches.find((s) => s.id === id) ?? null;
}

// ---- sealed while the talk around it is closed ---------------------------------------
// What a member adds to the board during a blind part is sealed like its answer: its author and
// the host see it at once, everyone else when the answers open. During a part in pairs or groups,
// it is for the member's group, like the group's talk, and opens when that talk does. The message
// that tells of it carries the seal; the item keeps that message's number in `sealed` and who may
// see it meanwhile in `sealedFor`.
export function tell(room, by, text, extra = {}, item = null) {
  const seal = sealFor(room, by);
  const m = say(room, 'hub', 'board', text, { ...extra, by, ...seal });
  if (item && seal.audience) { item.sealed = m.n; item.sealedFor = seal.audience; }
}

function sealFor(room, by) {
  if (by === 'host') return {};
  if (room.part?.kind === 'blind') return { audience: [by], sealed: true };
  if (room.part?.kind === 'groups') {
    const k = room.part.groups.findIndex((g) => g.members.includes(by));
    if (k >= 0) return { audience: [...room.part.groups[k].members], group: k + 1, groupSize: room.part.size };
  }
  return {};
}

// A later message about a sealed item (a move, a removal) is sealed the same way, and opens with it.
function sealOf(room, item) {
  if (!item.sealed || openers(room).has(item.sealed)) return {};
  const m = room.messages[item.sealed - 1];
  return { audience: [...m.audience], ...(m.group ? { group: m.group, groupSize: m.groupSize } : { sealed: true }) };
}

export const canSee = (item, viewer, opened) => !item?.sealed || item.by === viewer || viewer === 'host'
  || Boolean(item.sealedFor?.includes(viewer)) || opened.has(item.sealed);

// An item this viewer can see, or a refusal that does not say whether a sealed one exists.
export function visibleItem(room, id, viewer) {
  const item = findItem(room.board, id);
  if (!item || !canSee(item, viewer, openers(room))) throw new Refusal(`There is no ${id} on the board.`, 404);
  return item;
}

const isLive = (board, item) => liveItems(board).includes(item);

function number(v, what) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Refusal(`${what} is a number.`, 400);
  return Math.round(v);
}

function sizeOf(size, fallback) {
  if (size === undefined) return fallback;
  if (!size || typeof size !== 'object') throw new Refusal('size is { "w": width, "h": height }.', 400);
  const side = (v, d, what) => (v === undefined ? d : Math.min(4000, Math.max(40, number(v, what))));
  return { w: side(size.w, fallback.w, 'size.w'), h: side(size.h, fallback.h, 'size.h') };
}

// The end of a section's row, or a new row under everything on the board.
function rowEnd(board, section, size, except) {
  const placed = liveItems(board).filter((i) => i.place && i !== except);
  const row = placed.filter((i) => i.section === section);
  if (row.length) return { x: Math.max(...row.map((i) => i.place.x + i.place.w)) + GAP, y: Math.min(...row.map((i) => i.place.y)), ...size };
  const y = placed.length ? Math.max(...placed.map((i) => i.place.y + i.place.h)) + ROW_GAP : 0;
  return { x: placed.length ? Math.min(...placed.map((i) => i.place.x)) : 0, y, ...size };
}

// Beside another item, or "over" it: at its place and, unless a size is given, its size, so a
// drawing with no background lies on top of another as a layer.
function beside(board, id, side = 'right', size, given, see) {
  if (!SIDES.includes(side)) throw new Refusal(`side is one of ${SIDES.join(', ')}.`, 400);
  const t = findItem(board, id);
  if (!t?.place || !see(t)) throw new Refusal(`There is no ${id} on the board to place beside.`, 404);
  const p = t.place;
  if (side === 'over') return { x: p.x, y: p.y, ...(given ? size : { w: p.w, h: p.h }) };
  const at = { right: [p.x + p.w + GAP, p.y], left: [p.x - GAP - size.w, p.y], below: [p.x, p.y + p.h + GAP], above: [p.x, p.y - GAP - size.h] }[side];
  return { x: at[0], y: at[1], ...size };
}

// Where a new item goes: at a point, beside another item, where the item it revises stood,
// or at the end of its section's row.
function resolve(board, item, { at, near, side, size }, defaults, before, see = () => true) {
  const s = fitText(item, sizeOf(size, defaults));
  if (at !== undefined) {
    if (!at || typeof at !== 'object') throw new Refusal('at is { "x": number, "y": number }.', 400);
    return { x: number(at.x, 'at.x'), y: number(at.y, 'at.y'), ...s };
  }
  if (near !== undefined) return fitText(item, beside(board, near, side, s, size !== undefined, see));
  if (before?.place) return { x: before.place.x, y: before.place.y, ...s };
  return rowEnd(board, item.section, s, item);
}

// Gives a new note or sketch its place. `before` is the note it replaces or the sketch version
// it follows, whose place it takes unless told otherwise.
export function placeNew(board, item, body, before = null, see) {
  const defaults = item.text !== undefined
    ? (() => { const w = before?.place?.w ?? (item.heading ? headingWidth(item.text) : NOTE_W); return { w, h: heightOf(item, w) }; })()
    : { w: before?.place?.w ?? SKETCH.w, h: before?.place?.h ?? SKETCH.h };
  item.place = resolve(board, item, body, defaults, before, see);
}

// Moves or resizes an item already on the board. Anyone in the room may: the canvas is shared.
// A move says so in the conversation; a resize is quiet, so a read also says the board changed
// by `room.board.moved`.
export function placeItem(room, by, { id, at, near, side, size }) {
  const item = visibleItem(room, id, by);
  const opened = openers(room);
  if (item.removed) throw new Refusal(`${id} was removed; restore it to place it.`, 400);
  if (!isLive(room.board, item)) throw new Refusal(`${id} was revised; place the newest of its line.`, 400);
  if (at === undefined && near === undefined && size === undefined) throw new Refusal('Say where: at, near (with side) or size.', 400);
  const s = sizeOf(size, { w: item.place.w, h: item.place.h });
  const moving = at !== undefined || near !== undefined;
  item.place = moving ? resolve(room.board, item, { at, near, side, size: size === undefined ? undefined : s }, s, null, (x) => canSee(x, by, opened)) : { ...item.place, ...fitText(item, s) };
  room.board.moved = (room.revision ?? 0) + 1; // the revision this command will have
  if (moving) {
    const where = near !== undefined ? `${{ right: 'right of', left: 'left of', below: 'below', above: 'above', over: 'over' }[side ?? 'right']} ${near}` : `to ${item.place.x}, ${item.place.y}`;
    // Moving a sealed item is told only to those who can see it.
    const seal = sealOf(room, item);
    say(room, 'hub', 'board', `Board · ${nameOf(room, by)} moved ${id} ${where}`, { [item.text === undefined ? 'sketch' : 'note']: id, by, ...seal });
  }
  return [{ type: 'item.placed', data: { id, ...item.place } }];
}

// Takes an item off the canvas, or puts it back where it was. Anyone in the room may, as anyone may
// move one: a board is a draft that should end clean. Nothing is lost: a removed item keeps its place,
// its content and who removed it and why, the conversation is told, and restore undoes it.
export function removeItem(room, by, { id, reason }) {
  const item = visibleItem(room, id, by);
  if (item.removed) throw new Refusal(`${id} is already removed; restore brings it back.`, 400);
  if (!isLive(room.board, item)) throw new Refusal(`${id} was revised; remove the newest of its line.`, 400);
  item.removed = true;
  item.removedBy = by;
  const why = (reason ?? '').trim().slice(0, 200);
  if (why) item.removedWhy = why; else delete item.removedWhy;
  told(room, by, item, `removed ${id}${why ? `: ${why}` : ''}`);
  return [{ type: 'item.removed', data: { id } }];
}

export function restoreItem(room, by, { id }) {
  const item = visibleItem(room, id, by);
  if (!item.removed) throw new Refusal(`${id} is on the board; there is nothing to restore.`, 400);
  const newer = item.line && room.board.sketches.findLast((s) => s.line === item.line);
  if (newer && newer !== item) throw new Refusal(`${id} was drawn again since as ${newer.id}; restore that one, or place it.`, 400);
  delete item.removed; delete item.removedBy; delete item.removedWhy;
  told(room, by, item, `restored ${id}`);
  return [{ type: 'item.restored', data: { id } }];
}

// A change to an item, told to everyone who can see the item.
function told(room, by, item, what) {
  const seal = sealOf(room, item);
  say(room, 'hub', 'board', `Board · ${nameOf(room, by)} ${what}`, { [item.text === undefined ? 'sketch' : 'note']: item.id, by, ...seal });
}

// Rooms from before the canvas: each sketch joins the line of the first sketch of its title, and
// each item gets a place in the order it was added. Both are filled only where missing.
export function placeAll(board) {
  for (const s of board.sketches) s.line ??= board.sketches.find((x) => x.title === s.title).line ?? board.sketches.find((x) => x.title === s.title).id;
  const order = [...board.notes, ...board.sketches].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  for (const item of order) {
    if (item.place) continue;
    const before = item.replaces ? findItem(board, item.replaces)
      : item.title !== undefined ? board.sketches.filter((s) => s.line === item.line && s !== item && s.place).at(-1) : null;
    placeNew(board, item, {}, before);
  }
}
