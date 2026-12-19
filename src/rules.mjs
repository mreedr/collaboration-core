import { Refusal } from './refusal.mjs';

// Only a trusted embedder supplies executable rules. A snapshot holds a rule name
// and JSON state. Each command gets its own registry, never shared across rooms.
export const drivers = Symbol('drivers');

function handoff({ members, state = [], action, member, text }) {
  if (action === 'speak' || action === 'skip') state = [...state, member];
  const remaining = members.filter((m) => !state.includes(m.id));
  if (!remaining.length) return null;
  const named = action === 'speak' && text.match(/(?:^|\n)next:\s*(.+)$/i)?.[1]?.trim();
  const next = named && remaining.find((m) => m.name.toLowerCase() === named.toLowerCase());
  if (named && !next) throw new Refusal('Choose someone still waiting: ' + remaining.map((m) => m.name).join(', '), 400);
  const first = next || remaining[0];
  const others = remaining.filter((m) => m !== first).map((m) => m.name);
  const frame = others.length ? 'End with "Next: name" on its own line to give the floor to ' + others.join(' or ') + '. Otherwise join order applies.' : 'You are last. Close this round.';
  return { state, turns: [{ member: first.id, frame }] };
}

// The desk: one producer serves one consumer at a time, and everyone else waits in a queue in the
// order they came. The consumer and the producer take turns. A consumer's last line "Done", or the
// producer's last line "Close", ends the session, as does a skip of the consumer (the turn timer
// releasing a silent one); the engine then lets that consumer go. The producer is the member the
// step names, or else the first to come. With nobody to serve, nobody has the floor.
const ends = (text, word) => new RegExp(`(?:^|\\n)\\W*${word}\\W*$`, 'i').test(text ?? '');

export function desk({ members, state, action, member, text, producer }) {
  const s = { queue: [], consumer: null, release: null, ...state, release: null };
  const here = (id) => members.some((m) => m.id === id);
  s.producer = members.find((m) => producer && m.name.toLowerCase() === producer.toLowerCase())?.id
    ?? (!producer && here(s.producer) ? s.producer : !producer ? members[0]?.id : null) ?? null;
  const pid = s.producer;
  let floor = s.floor ?? null;
  if (s.consumer && action === 'speak' && member === s.consumer) {
    if (ends(text, 'done')) s.release = { member, why: 'done' };
    else floor = pid;
  } else if (s.consumer && action === 'speak' && member === pid) {
    if (ends(text, 'close')) s.release = { member: s.consumer, why: 'closed' };
    else floor = s.consumer;
  } else if (s.consumer && action === 'skip' && member === s.consumer) s.release = { member, why: 'idle' };
  else if (s.consumer && action === 'skip' && member === pid) floor = s.consumer;
  if (s.release || !here(s.consumer)) { s.consumer = null; floor = null; }
  // Everyone who is here and is not the producer, the consumer or the one just released waits, in order.
  s.queue = [...s.queue, ...members.map((m) => m.id)].filter((id, k, all) => all.indexOf(id) === k)
    .filter((id) => here(id) && id !== pid && id !== s.consumer && id !== s.release?.member);
  if (!s.consumer && pid && s.queue.length) {
    s.consumer = s.queue.shift();
    floor = s.consumer;
  }
  s.floor = s.consumer ? floor ?? s.consumer : null;
  const name = (id) => members.find((m) => m.id === id)?.name;
  const turns = !s.floor || !here(s.floor) ? []
    : s.floor === pid ? [{ member: pid, frame: `${name(s.consumer)} is at the desk. Make what it asks for, as the topic says; write files where the topic says and give their paths in your reply, and add each to the Board's Catalogue section with what it is, its path and who asked. If you cannot fill the request, say why and end with a line "Close".` }]
    : [{ member: s.consumer, frame: `You are at the desk with ${name(pid)}. Before you ask, read the Board's Catalogue: what you need may exist already, and if a piece nearly fits, ask for what it lacks, naming the piece. Ask for what you need, answer its questions and check what it delivers. When you are satisfied, end your turn with a line "Done" to free the desk for the next one.` }];
  return { state: s, turns };
}

export function hasRule(rules, name) {
  return name === 'handoff' || name === 'desk' || (Object.hasOwn(rules, name) && typeof rules[name] === 'function');
}

export function advanceRule(room, action, member, text) {
  const p = room.part;
  const rules = room[drivers] ?? {};
  const rule = p.rule === 'handoff' ? handoff : p.rule === 'desk' ? desk : Object.hasOwn(rules, p.rule) && rules[p.rule];
  if (!rule) throw new Refusal('Install the rule before continuing: ' + p.rule);
  const members = room.members.filter((m) => m.status === 'active').map(({ id, name }) => ({ id, name }));
  const output = rule({ action, member, text, members, state: p.state, turns: p.turns, topic: room.topic, ...(p.rule === 'desk' && { producer: p.producer ?? null }) });
  p.i++;
  if (output === null || !members.length) { p.turns = []; return; }
  const turns = output?.turns;
  // An empty desk waits with nobody on the floor; any other rule that gives no turn is done.
  if (p.rule === 'desk' && Array.isArray(turns) && !turns.length) { p.turns = []; p.state = JSON.parse(JSON.stringify(output.state)); return; }
  if (!Array.isArray(turns) || !turns.length || new Set(turns.map((t) => t.member)).size !== turns.length ||
      turns.some((t) => !members.some((m) => m.id === t.member) || typeof t.frame !== 'string')) {
    throw new Refusal('A rule must return turns for distinct active members or null to finish.');
  }
  p.turns = turns.map((turn) => {
    const old = p.turns.find((t) => t.member === turn.member && t.frame === turn.frame);
    const consumed = turn.member === member && (action === 'speak' || action === 'skip');
    return { member: turn.member, frame: turn.frame, serial: old && !consumed ? old.serial : p.i };
  });
  p.state = output.state === undefined ? undefined : JSON.parse(JSON.stringify(output.state));
}
