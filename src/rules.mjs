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

export function hasRule(rules, name) {
  return name === 'handoff' || (Object.hasOwn(rules, name) && typeof rules[name] === 'function');
}

export function advanceRule(room, action, member, text) {
  const p = room.part;
  const rules = room[drivers] ?? {};
  const rule = p.rule === 'handoff' ? handoff : Object.hasOwn(rules, p.rule) && rules[p.rule];
  if (!rule) throw new Refusal('Install the rule before continuing: ' + p.rule);
  const members = room.members.filter((m) => m.status === 'active').map(({ id, name }) => ({ id, name }));
  const output = rule({ action, member, text, members, state: p.state, turns: p.turns, topic: room.topic });
  p.i++;
  if (output === null || !members.length) { p.turns = []; return; }
  const turns = output?.turns;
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
