// The room service: the adapter between the core and the outside. It owns identity
// (member seats and their tokens), storage, waiting and turn timers. It never decides
// anything the core decides: every change is a core command, every view a core read.

import { openRoom, command, transition, read, content, deadline, structureReport, summarize, ratings, Refusal } from '../src/index.mjs';
import { secret, shortId } from './store.mjs';

const NAME = /^[A-Za-z][\w.-]{0,23}$/;
const RESERVED = ['host', 'hub'];
const ended = (room) => ['done', 'stopped'].includes(room.status);

// onChange, if given, hears of every change after it is stored: { room, actor, type, events, messages }.
// It is called on its own tick, so it may read the room and run commands of its own; a throw is logged.
export function roomService({ store, now = () => Date.now(), onChange = null, log = () => {} }) {
  const tell = (change) => onChange && setImmediate(() => {
    Promise.resolve().then(() => onChange(change)).catch((e) => log(`onChange: ${e?.stack ?? e}`));
  });
  const waiters = new Map(); // room id -> Set of callbacks, called after every change
  // When each seat last called, and how many waits it has open: kept in memory, from the server's start.
  const seen = new Map(); // `${room}/${member}` -> { at, waiting }
  const started = now();
  const saw = (id, member) => {
    const k = `${id}/${member}`;
    const p = seen.get(k) ?? { at: 0, waiting: 0 };
    p.at = now();
    seen.set(k, p);
    return p;
  };
  const timers = new Map();

  function get(id) {
    const room = typeof id === 'string' && store.load(id);
    if (!room) throw new Refusal('There is no such room.', 404);
    return room;
  }

  // Wake every waiter on a room. One waiter's trouble never stops the others or the timer.
  function changed(id) {
    try {
      for (const f of [...(waiters.get(id) ?? [])]) {
        try { f(); } catch { /* the waiter answers for itself */ }
      }
    } finally { schedule(id); }
  }

  // The turn timer: one timeout per room, at the core's deadline.
  function schedule(id) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    const at = deadline(get(id));
    if (at == null) return;
    const t = setTimeout(() => {
      timers.delete(id);
      try { run(id, 'host', 'tick', {}, true); } catch {
        // A timer can fire a moment before the clock reaches the deadline: arm it again.
        // If the turn moved on instead, there is no deadline and nothing is armed.
        const again = deadline(get(id));
        if (again != null && again > now()) schedule(id);
      }
    }, Math.max(0, at - now()));
    t.unref?.();
    timers.set(id, t);
  }

  // Every change goes through here: strict for clients, trusted for the server's own acts.
  function run(id, actor, type, body = {}, trusted = false) {
    const room = get(id);
    const out = (trusted ? transition : command)(room, actor, type, body, now());
    store.save(out);
    changed(id);
    tell({ room: id, actor, type, events: out.events, messages: out.added });
    return out;
  }

  function open(input = {}) {
    const words = String(input.name || input.topic || 'room').toLowerCase().match(/[a-z0-9]+/g) ?? ['room'];
    const id = `${words.slice(0, 5).join('-').slice(0, 40)}-${shortId()}`;
    const out = openRoom({ ...input, id }, now());
    store.save(out);
    tell({ room: id, actor: 'host', type: 'open', events: out.events, messages: out.added });
    return out.room;
  }

  // A new seat. Names are labels: a name in use by someone present is refused, not numbered.
  // A join can carry a key its member chooses: the same name and key again give back the seat the
  // first made, with a new token (the old one stops working), so a member whose answer was lost
  // can send the same join again without becoming a second member.
  function join(id, { name, client = '', key } = {}) {
    const label = String(name ?? '').trim();
    if (!NAME.test(label)) throw new Refusal('Give a short name: a letter, then up to 23 letters, digits, dots, dashes or underscores.', 400, 'invalid');
    if (RESERVED.includes(label.toLowerCase())) throw new Refusal(`"${label}" is the room's own name for the ${label.toLowerCase()}. Choose another.`, 400, 'invalid');
    const room = get(id);
    if (ended(room)) throw new Refusal('The room has ended.', 410);
    if (key !== undefined && (typeof key !== 'string' || !key.length || key.length > 80)) throw new Refusal('A key is a string of 1 to 80 characters.', 400, 'invalid');
    const same = key && room.members.findLast((m) => m.name.toLowerCase() === label.toLowerCase());
    if (same && store.joinKeyIs(id, same.id, key)) {
      if (same.status !== 'active') run(id, 'host', 'rejoin', { member: same.id }, true);
      saw(id, same.id);
      return { ...reseat(id, same.id), repeated: true };
    }
    if (room.members.some((m) => m.status === 'active' && m.name.toLowerCase() === label.toLowerCase())) {
      throw new Refusal(`${label} is already in the room. If you are someone else, choose another name. If that seat is yours, come back with its token through rejoin, or send your join again with the key it used; `
        + 'if you lost the token, ask the host for a new one for this seat, and do not join under another name.', 409, 'not-open');
    }
    const member = `m${shortId()}`;
    const token = secret('seat');
    run(id, 'host', 'join', { id: member, name: label, client: String(client).slice(0, 40) }, true);
    store.addSeat(token, id, member);
    if (key) store.addJoinKey(id, member, key);
    saw(id, member);
    return { room: id, member, name: label, token };
  }

  // The seat a token holds comes back, with its name and history.
  function rejoin(id, token) {
    const seat = store.seat(token);
    if (!seat || seat.room !== id) throw new Refusal('That token holds no seat in this room.', 403);
    const m = get(id).members.find((x) => x.id === seat.member);
    if (m.status !== 'active') run(id, 'host', 'rejoin', { member: seat.member }, true);
    return { room: id, member: seat.member, name: m.name };
  }

  // A member that lost its token gets a new one from the host; the old one stops working.
  function reseat(id, member) {
    const m = get(id).members.find((x) => x.id === member || x.name.toLowerCase() === String(member ?? '').toLowerCase());
    if (!m) throw new Refusal('No such member in this room.', 404, 'not-found');
    const token = secret('seat');
    store.retireSeats(id, m.id);
    store.addSeat(token, id, m.id);
    return { room: id, member: m.id, name: m.name, token };
  }

  // Who a request is: the host, a member of this room, or nobody.
  function viewer(id, token, { host }) {
    if (token) {
      const seat = store.seat(token);
      if (seat) {
        if (seat.room !== id) throw new Refusal('That token is for another room.', 403);
        saw(id, seat.member);
        return seat.member;
      }
      if (store.isHost(token)) return 'host';
      throw new Refusal('Unknown token.', 401);
    }
    if (host) return 'host';
    throw new Refusal('Send your token as  authorization: Bearer <token>.', 401);
  }

  // Wait until the room changes past `rev`, or, with until 'turn', until this viewer
  // has a turn or the room ends. Resolves with the read from `cursor`.
  function wait(id, who, { cursor = 0, rev = -1, until = 'change', timeout = 50e3, limit } = {}) {
    const ready = () => {
      const room = get(id);
      // An agent waiting for its turn hears at once that there will be none; a watcher waits for a change.
      if (until === 'turn' && ended(room)) return true;
      if (until === 'turn') {
        const r = read(room, who, room.messages.length);
        return Boolean(r.state.you.turn);
      }
      return (room.revision ?? 0) > rev;
    };
    const answer = () => read(get(id), who, cursor, { limit, since: rev >= 0 ? rev : null });
    // A bad cursor or limit, or a viewer no longer in the room, is refused now, not later.
    const first = answer();
    if (ready()) return Promise.resolve(first);
    const mine = who === 'host' ? null : saw(id, who);
    if (mine) mine.waiting += 1;
    return new Promise((resolve, reject) => {
      const set = waiters.get(id) ?? new Set();
      waiters.set(id, set);
      const done = () => {
        clearTimeout(t);
        set.delete(check);
        if (mine) { mine.waiting -= 1; mine.at = now(); }
        try { resolve(answer()); } catch (e) { reject(e); }
      };
      // A viewer the change removed is answered at once, with the refusal that says so.
      const check = () => { let go = true; try { go = ready(); } catch { /* answered below */ } if (go) done(); };
      const t = setTimeout(done, timeout);
      set.add(check);
    });
  }

  function list() {
    return store.ids().map((id) => {
      const room = get(id);
      return {
        id, name: room.name, topic: room.topic, status: room.status, updatedAt: room.updatedAt,
        members: room.members.filter((m) => m.status === 'active').map((m) => m.name),
        step: room.steps[room.at.step] ? room.at.step + 1 : null, steps: room.steps.length,
      };
    });
  }

  // How the structures worked: every room's runs of each step, from its stored events.
  const history = (id) => ({ room: get(id), events: store.events(id) });
  function insights() {
    const report = structureReport(store.ids().map(history));
    return { ...summarize(report), missing: report.missing };
  }
  const runs = (id) => structureReport([history(id)]).runs;
  function rate(id, { step, rating }) {
    const room = get(id);
    if (!Number.isInteger(step) || !room.steps[step] || step > room.at.step) throw new Refusal('Rate a step the room has started.', 400, 'invalid');
    if (rating !== null && !ratings.includes(rating)) throw new Refusal(`Rate it ${ratings.join(', ')}, or null to clear.`, 400, 'invalid');
    store.addEvent(id, 'structure.reviewed', { step, rating }, now());
    return runs(id);
  }

  // Each present member: when it last called and whether a wait is open now, to tell a seat in
  // use from one an agent left behind. seenAt is null for a seat not heard from since the start.
  function presence(id) {
    return {
      since: started,
      members: get(id).members.filter((m) => m.status === 'active').map((m) => {
        const p = seen.get(`${id}/${m.id}`);
        return { member: m.id, name: m.name, seenAt: p?.at || null, waiting: (p?.waiting ?? 0) > 0 };
      }),
    };
  }

  // Deleting is for good. A room its members are still in is stopped first, so nobody loses it mid-turn.
  function remove(id) {
    const room = get(id);
    if (!ended(room) && room.members.some((m) => m.status === 'active')) {
      throw new Refusal('Members are still in this room. Stop it first, then delete it.', 409, 'not-open');
    }
    clearTimeout(timers.get(id));
    timers.delete(id);
    store.remove(id);
    for (const k of seen.keys()) if (k.startsWith(`${id}/`)) seen.delete(k);
    // Anyone still waiting on it is answered now, with the refusal that it is gone.
    for (const f of [...(waiters.get(id) ?? [])]) { try { f(); } catch { /* answered */ } }
    waiters.delete(id);
    tell({ room: id, actor: 'host', type: 'delete', events: [{ type: 'room.deleted', data: {}, at: now() }], messages: [] });
  }

  for (const id of store.ids()) schedule(id);

  return {
    open, join, rejoin, reseat, viewer, wait, list, run, insights, runs, rate, presence, remove,
    read: (id, who, cursor, opts) => read(get(id), who, cursor, opts),
    content: (id, who, ref) => content(get(id), who, ref, { blob: (key) => store.blob(id, key) }),
    room: get,
    stop: () => { for (const t of timers.values()) clearTimeout(t); timers.clear(); },
  };
}
