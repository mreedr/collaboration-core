// Drives a room as an adapter and its clients would, through the public API only.
// The adapter seats members (a trusted transition) and stores each result: the room through
// JSON, the content a command wrote by its key. Clients send strict commands carrying the
// targets their own actions offer.
import assert from 'node:assert/strict';
import { actionsFor, command, content, openRoom, read, transition } from '../src/index.mjs';

export function drive(string, ids = ['a', 'b', 'c'], input = {}) {
  let now = 1000;
  const opened = openRoom({ id: 'r', topic: 'Topic', string, ...input }, now);
  let room = opened.room;
  const blobs = { ...opened.blobs };
  const events = [...opened.events];
  const store = (out) => {
    Object.assign(blobs, out.blobs);
    events.push(...out.events);
    room = JSON.parse(JSON.stringify(out.room));
    return out;
  };
  const offered = (actor, type, action) => actionsFor(room, actor).find((a) =>
    a.type === type && a.allowed && (!action || a.target.action === action));
  const target = (actor, type, action) => {
    const a = offered(actor, type, action);
    assert.ok(a, `${actor} is offered no ${type} ${action ?? ''}: ${read(room, 'host').state.due.why}`);
    return a.target;
  };
  const api = {
    get room() { return room; },
    blobs,
    events,
    send: (actor, type, body = {}) => store(command(room, actor, type, body, ++now)),
    trusted: (type, body = {}) => store(transition(room, 'host', type, body, ++now)),
    join: (id) => api.trusted('join', { id, name: id.toUpperCase() }),
    offered,
    say: (id, text) => api.send(id, 'speak', { ...target(id, 'speak'), text }),
    control: (action, extra = {}) => api.send('host', 'control', { ...target('host', 'control', action), ...extra }),
    read: (viewer = 'host', cursor = 0, opts) => read(room, viewer, cursor, opts),
    state: (viewer = 'host') => read(room, viewer, room.messages.length).state,
    content: (viewer, ref) => content(room, viewer, ref, { blob: (key) => blobs[key] }),
    due: () => api.state().due.waitingOn.map((m) => m.id),
    // The first member due speaks; returns who spoke.
    next(text = 'x') {
      const id = api.due()[0];
      api.say(id, text);
      return id;
    },
    // Everyone due speaks, in order, until the room stops running.
    finishAll(text = 'x') {
      const order = [];
      while (api.state().room.status === 'running') order.push(api.next(text));
      return order;
    },
  };
  for (const id of ids) api.join(id);
  if (ids.length && api.state().room.status === 'gathering') api.control('start');
  return api;
}

// The call is refused with this published code. A refused command stores nothing.
export function refused(fn, code) {
  assert.throws(fn, (e) => e.code === code, `expected a refusal coded ${code}`);
}
