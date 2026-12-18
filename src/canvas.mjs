// The Board is a shared canvas with no edges. Every note and sketch has a place,
// { x, y, w, h }, in canvas units: x grows to the right, y grows down, and nothing is out of
// bounds. What an item means comes from its author (section, text, links); where it sits is
// anyone's to change. An item added with no place goes at the end of its section's row, and a
// new section starts a row below everything else, so a room that never places anything still
// reads left to right, section by section.
import { Refusal } from './refusal.mjs';
import { nameOf, say } from './messages.mjs';

const GAP = 40; // between items in a row, and beside an item placed near another
const ROW_GAP = 120; // between rows, leaving room for a section's label and a sketch's caption
const NOTE_W = 280;
const SKETCH = { w: 400, h: 250 };
const SIDES = ['right', 'below', 'left', 'above'];

// A note is drawn as a card whose height follows its text. This is the hub's estimate, generous
// because words wrap early, and a note is never shorter: a size given for one can only make it taller,
// so an item placed below it never covers its text.
const noteHeight = (text, w) => 52 + 20 * Math.ceil((1.2 * text.length) / Math.max(8, Math.floor((w - 24) / 7.5)));
const fitText = (item, s) => (item.text === undefined ? s : { ...s, h: Math.max(s.h, noteHeight(item.text, s.w)) });

// Notes that were not replaced, and the newest sketch of each title.
export function liveItems(board) {
  const newest = new Map(board.sketches.map((s) => [s.title, s.id]));
  return [...board.notes.filter((n) => !n.replacedBy), ...board.sketches.filter((s) => newest.get(s.title) === s.id)];
}

export function findItem(board, id) {
  return board.notes.find((n) => n.id === id) ?? board.sketches.find((s) => s.id === id) ?? null;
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

function beside(board, id, side = 'right', size) {
  if (!SIDES.includes(side)) throw new Refusal(`side is one of ${SIDES.join(', ')}.`, 400);
  const t = findItem(board, id);
  if (!t?.place) throw new Refusal(`There is no ${id} on the board to place beside.`, 404);
  const p = t.place;
  const at = { right: [p.x + p.w + GAP, p.y], left: [p.x - GAP - size.w, p.y], below: [p.x, p.y + p.h + GAP], above: [p.x, p.y - GAP - size.h] }[side];
  return { x: at[0], y: at[1], ...size };
}

// Where a new item goes: at a point, beside another item, where the item it revises stood,
// or at the end of its section's row.
function resolve(board, item, { at, near, side, size }, defaults, before) {
  const s = fitText(item, sizeOf(size, defaults));
  if (at !== undefined) {
    if (!at || typeof at !== 'object') throw new Refusal('at is { "x": number, "y": number }.', 400);
    return { x: number(at.x, 'at.x'), y: number(at.y, 'at.y'), ...s };
  }
  if (near !== undefined) return beside(board, near, side, s);
  if (before?.place) return { x: before.place.x, y: before.place.y, ...s };
  return rowEnd(board, item.section, s, item);
}

// Gives a new note or sketch its place. `before` is the note it replaces or the sketch version
// it follows, whose place it takes unless told otherwise.
export function placeNew(board, item, body, before = null) {
  const defaults = item.text !== undefined
    ? (() => { const w = before?.place?.w ?? NOTE_W; return { w, h: noteHeight(item.text, w) }; })()
    : { w: before?.place?.w ?? SKETCH.w, h: before?.place?.h ?? SKETCH.h };
  item.place = resolve(board, item, body, defaults, before);
}

// Moves or resizes an item already on the board. Anyone in the room may: the canvas is shared.
// A move says so in the conversation; a resize is quiet, so a read also says the board changed
// by `room.board.moved`.
export function placeItem(room, by, { id, at, near, side, size }) {
  const item = findItem(room.board, id);
  if (!item) throw new Refusal(`There is no ${id} on the board.`, 404);
  if (!isLive(room.board, item)) throw new Refusal(`${id} was revised; place the newest of its line.`, 400);
  if (at === undefined && near === undefined && size === undefined) throw new Refusal('Say where: at, near (with side) or size.', 400);
  const s = sizeOf(size, { w: item.place.w, h: item.place.h });
  const moving = at !== undefined || near !== undefined;
  item.place = moving ? resolve(room.board, item, { at, near, side, size: s }, s) : { ...item.place, ...fitText(item, s) };
  room.board.moved = (room.revision ?? 0) + 1; // the revision this command will have
  if (moving) {
    const where = near !== undefined ? `${{ right: 'right of', left: 'left of', below: 'below', above: 'above' }[side ?? 'right']} ${near}` : `to ${item.place.x}, ${item.place.y}`;
    say(room, 'hub', 'board', `Board · ${nameOf(room, by)} moved ${id} ${where}`, { [item.text === undefined ? 'sketch' : 'note']: id });
  }
  return [{ type: 'item.placed', data: { id, ...item.place } }];
}

// Rooms from before the canvas: each item gets a place in the order it was added.
export function placeAll(board) {
  const order = [...board.notes, ...board.sketches].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  for (const item of order) {
    if (item.place) continue;
    const before = item.replaces ? findItem(board, item.replaces)
      : item.title !== undefined ? board.sketches.filter((s) => s.title === item.title && s !== item && s.place).at(-1) : null;
    placeNew(board, item, {}, before);
  }
}
