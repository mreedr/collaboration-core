// Storage for the room server: one SQLite file, shaped by what the core hands back.
// A room is its small state (rewritten each command), its messages (rows, appended,
// never changed), its content (sketch HTML and file text, stored once by key) and its
// events. Each command commits all four together, or none of them.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { pack, unpack } from '../src/index.mjs';

export const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
export const secret = (prefix) => `${prefix}_${randomBytes(18).toString('base64url')}`;
export const shortId = () => randomBytes(4).toString('hex');

export function openStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    pragma journal_mode = wal;
    pragma busy_timeout = 3000;
    create table if not exists rooms    (id text primary key, state text not null, updated integer not null);
    create table if not exists messages (room text not null, n integer not null, data text not null, primary key (room, n));
    create table if not exists blobs    (room text not null, key text not null, text text not null, primary key (room, key));
    create table if not exists events   (seq integer primary key autoincrement, room text not null, type text not null, data text, at integer not null);
    create table if not exists seats    (hash text primary key, room text not null, member text not null, created integer not null);
    create table if not exists host     (hash text primary key, created integer not null);
    create table if not exists joinkeys (room text not null, member text not null, hash text not null, primary key (room, member));
  `);
  const q = (sql) => db.prepare(sql);
  const s = {
    state: q('select state from rooms where id = ?'),
    putState: q('insert into rooms (id, state, updated) values (?, ?, ?) on conflict(id) do update set state = excluded.state, updated = excluded.updated'),
    list: q('select id, state, updated from rooms order by updated desc'),
    messages: q('select data from messages where room = ? order by n'),
    addMessage: q('insert into messages (room, n, data) values (?, ?, ?)'),
    blob: q('select text from blobs where room = ? and key = ?'),
    addBlob: q('insert or ignore into blobs (room, key, text) values (?, ?, ?)'),
    addEvent: q('insert into events (room, type, data, at) values (?, ?, ?, ?)'),
    events: q('select type, data, at from events where room = ? order by seq'),
    seat: q('select room, member from seats where hash = ?'),
    addSeat: q('insert into seats (hash, room, member, created) values (?, ?, ?, ?)'),
    retireSeats: q('delete from seats where room = ? and member = ?'),
    hostToken: q('select 1 from host where hash = ?'),
    addHost: q('insert into host (hash, created) values (?, ?)'),
    joinKey: q('select hash from joinkeys where room = ? and member = ?'),
    addJoinKey: q('insert or replace into joinkeys (room, member, hash) values (?, ?, ?)'),
    remove: ['rooms where id', 'messages where room', 'blobs where room', 'events where room', 'seats where room', 'joinkeys where room'].map((t) => q(`delete from ${t} = ?`)),
  };

  // Rooms are kept whole in memory once loaded; the file is the record.
  const cache = new Map();

  function load(id) {
    if (cache.has(id)) return cache.get(id);
    const row = s.state.get(id);
    if (!row) return null;
    const room = unpack(JSON.parse(row.state), s.messages.all(id).map((m) => JSON.parse(m.data)));
    // A room saved before content left the room still carries it: move it to storage once.
    const { blobs } = pack(room);
    if (Object.keys(blobs).length) {
      for (const [key, text] of Object.entries(blobs)) s.addBlob.run(id, key, text);
      delete room.blobs;
      s.putState.run(id, JSON.stringify(pack(room).state), room.updatedAt ?? Date.now());
    }
    cache.set(id, room);
    return room;
  }

  // Store one result of openRoom, command or transition.
  function save(result) {
    const { room, added, blobs, events } = result;
    db.exec('begin');
    try {
      s.putState.run(room.id, JSON.stringify(pack(room).state), room.updatedAt);
      for (const m of added) s.addMessage.run(room.id, m.n, JSON.stringify(m));
      for (const [key, text] of Object.entries(blobs)) s.addBlob.run(room.id, key, text);
      for (const e of events) s.addEvent.run(room.id, e.type, JSON.stringify(e.data ?? {}), e.at);
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
    cache.set(room.id, room);
  }

  // A room deleted goes whole: state, messages, content, events and seats, in one commit.
  function remove(id) {
    db.exec('begin');
    try {
      for (const st of s.remove) st.run(id);
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
    cache.delete(id);
  }

  return {
    load,
    save,
    remove,
    blob: (room, key) => s.blob.get(room, key)?.text,
    events: (room) => s.events.all(room).map((e) => ({ type: e.type, data: JSON.parse(e.data), at: e.at })),
    // An event of the server's own, such as the host rating a step; it changes no room.
    addEvent: (room, type, data, at) => s.addEvent.run(room, type, JSON.stringify(data), at),
    ids: () => s.list.all().map((r) => r.id),
    seat: (token) => s.seat.get(hash(token)) ?? null,
    addSeat: (token, room, member) => s.addSeat.run(hash(token), room, member, Date.now()),
    retireSeats: (room, member) => s.retireSeats.run(room, member),
    // The key a member chose when it joined, kept as a hash like a token.
    addJoinKey: (room, member, key) => s.addJoinKey.run(room, member, hash(key)),
    joinKeyIs: (room, member, key) => s.joinKey.get(room, member)?.hash === hash(key),
    isHost: (token) => Boolean(s.hostToken.get(hash(token))),
    addHost: (token) => s.addHost.run(hash(token), Date.now()),
    clearHosts: () => db.exec('delete from host'),
    close: () => db.close(),
  };
}
