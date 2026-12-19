import { active, nameOf, names } from './messages.mjs';
import { idleDue } from './visits.mjs';
import { choiceFrame } from './choosing.mjs';

// ---- who is due ------------------------------------------------------------

const DRAFT_FRAME = 'Write the draft for everyone to consent to: a summary of what this room agrees. Put each choice the host must make on its own line, each option with what choosing it means:\n  DECIDE: question | option - what it means | option - what it means\nWhen the host must look at something to choose, add a line straight after it saying what and where, links included:\n  ABOUT: what to look at, such as a film or a page, and its link';

export function due(room) {
  const p = room.part;
  if (room.status === 'idle') return idleDue(room);
  if (room.status === 'gathering') {
    const n = active(room).length;
    const auto = room.settings.startWhen ? ` It starts by itself when ${room.settings.startWhen === 1 ? 'one member has' : room.settings.startWhen + ' have'} joined (${n} so far).` : '';
    const want = room.settings.startWhen;
    if (want && n < want) return { members: [], host: true, why: `Waiting for ${want - n} more to join; the room starts by itself at ${want}.${n ? ' You can also start it now.' : ''}` };
    return { members: [], host: true, why: (n ? 'Waiting on the host to start the room.' : 'Waiting for members to join.') + auto };
  }
  if (room.status === 'done') return { members: [], host: false, why: 'The room is done.' };
  if (room.status === 'stopped') return { members: [], host: false, why: 'The host stopped the room.' };
  const asked = room.questions.find((q) => q.required && q.status === 'open');
  if (asked) return { members: [], host: true, why: `Waiting on the host to answer ${nameOf(room, asked.from)}'s question: ${asked.question}` };
  if (!p) return { members: [], host: false, why: '' };
  if (p.kind === 'choosing') {
    if (p.stage === 'host') return { members: [], host: true, why: 'Choose the opening format to continue.' };
    if (!active(room).length) return { members: [], host: true, why: 'Waiting for members to join.' };
    const label = p.stage === 'vote' ? 'Ballots' : 'Proposals';
    const progress = `${label} received · ${Object.keys(p.sealed).length} of ${active(room).length}`;
    return { members: [...p.waiting], frame: choiceFrame(p, room.structures), why: `${p.change ? 'Change vote · ' : ''}${p.round === 2 ? 'Revision · ' : ''}${progress}. Waiting on ${names(room, p.waiting)}.` };
  }
  if (p.kind === 'rule' && p.rule === 'desk') {
    const st = p.state ?? {};
    const producer = st.producer ? nameOf(room, st.producer) : p.producer;
    const members = p.turns.map((t) => t.member);
    const frames = Object.fromEntries(p.turns.map((t) => [t.member, t.frame]));
    const queue = st.queue?.length ? ` ${st.queue.length} waiting: ${names(room, st.queue)}.` : ' Nobody is waiting.';
    const why = !st.producer ? `Waiting for ${producer ?? 'someone to serve'} to come to the desk.${queue}`
      : !st.consumer ? 'The desk is free; nobody is waiting.'
      : `${nameOf(room, st.consumer)} is at the desk with ${producer}; waiting on ${nameOf(room, members[0])}.${queue}`;
    // The one serving is making something: the turn timer does not hurry it.
    return { members, frames, why, producing: members[0] === st.producer };
  }
  if (p.kind === 'rule') {
    const members = p.turns.map((t) => t.member);
    const frames = Object.fromEntries(p.turns.map((t) => [t.member, p.frame + '\n' + t.frame]));
    return { members, frames, why: p.title + ' · Waiting on ' + names(room, members) + '.' };
  }
  if (p.kind === 'turns') {
    const t = p.schedule[p.i];
    return { members: [t.member], frame: t.frame, why: `Waiting on ${nameOf(room, t.member)} to speak (turn ${p.i + 1} of ${p.schedule.length}).` };
  }
  if (p.kind === 'groups') {
    const now = p.groups.filter((g) => g.i < g.schedule.length).map((g) => g.schedule[g.i]);
    return { members: now.map((t) => t.member), frames: Object.fromEntries(now.map((t) => [t.member, t.frame])), why: `Groups talking at once; waiting on ${names(room, now.map((t) => t.member))}.` };
  }
  if (p.kind === 'blind') {
    const n = active(room).length;
    return { members: [...p.waiting], frame: p.frame, why: `${n - p.waiting.length} of ${n} in. Answers stay sealed until all are in; waiting on ${names(room, p.waiting)}.` };
  }
  if (p.kind === 'work') {
    const n = active(room).length;
    const round = p.rounds > 1 ? ` (round ${p.round} of ${p.rounds})` : '';
    return { members: [...p.waiting], frame: p.frame + round, working: true, why: `Working${round} · ${n - p.waiting.length} of ${n} reported. Waiting on ${names(room, p.waiting)}.` };
  }
  if (p.stage === 'draft') {
    if (!p.drafter) return { members: [], host: true, why: 'Waiting for a member to join and draft.' };
    const frame = p.version === 0 ? DRAFT_FRAME : `Revise your draft (version ${p.version}) to resolve the objections and any host note above. Keep each host choice as a DECIDE: line, each option with what it means, and its ABOUT: line if it has one.`;
    return { members: [p.drafter], frame, drafting: true, why: `Waiting on ${nameOf(room, p.drafter)} to write ${p.version ? `version ${p.version + 1}` : 'the draft'}.` };
  }
  if (p.stage === 'vote') {
    const id = p.order[p.i];
    return { members: [id], vote: true, frame: `Read draft version ${p.version} above. Reply "consent" if you can live with it and it is safe enough to try, or "object" with your reason and what would resolve it. Passing is not consent.`, why: `Waiting on ${nameOf(room, id)} to consent or object to version ${p.version}.` };
  }
  return { members: [], host: true, why: `Waiting on the host to decide on version ${p.version}.` };
}

export const frameFor = (d, id) => d.frames?.[id] ?? d.frame;

// The id of a member's present chance to speak, named by where it sits in the room: stable
// across waits and reconnects, its own for each member, and new for each turn, skip and
// draft. Agents treat it as opaque. null when the member is not due.
export function turnOf(room, id) {
  const p = room.part;
  if (!p || room.status !== 'running' || !due(room).members.includes(id)) return null;
  const token = turnToken(room, p, id);
  return p.restored?.[id] ? token + '.u' + p.restored[id] : token;
}

function turnToken(room, p, id) {
  if (p.change) return `change.${p.message}`;
  // Each choosing sits at its own step index in its own visit: a continuous room's next format,
  // and a choosing after a reopen, get new turn ids.
  if (p.kind === 'choosing') return `format${room.visit ? `.v${room.visit}` : ''}.s${room.at.step + 1}.${p.round}.${p.stage}`;
  const at = `s${room.at.step + 1}.p${room.at.part + 1}`;
  if (p.kind === 'rule') return `${at}.r${p.turns.find((t) => t.member === id).serial}`;
  if (p.kind === 'turns') return `${at}.t${p.i + 1}`;
  if (p.kind === 'groups') {
    const k = p.groups.findIndex((g) => g.schedule[g.i]?.member === id);
    return `${at}.g${k + 1}.t${p.groups[k].i + 1}`;
  }
  if (p.kind === 'blind') return `${at}.b`;
  if (p.kind === 'work') return `${at}.w${p.round}`;
  return p.stage === 'draft' ? `${at}.d${p.version + 1}` : `${at}.v${p.version}`;
}

// What the room is waiting on, as one key: when it changes, a turn timer starts over.
export function dueKey(room) {
  const d = due(room);
  const p = room.part;
  const turn = p?.kind === 'choosing' ? p.round + p.stage : ['turns', 'rule'].includes(p?.kind) ? p.i : p?.kind === 'groups' ? p.groups.map((g) => g.i).join('.') : p?.kind === 'consent' ? `${p.stage}${p.i}` : p?.kind === 'work' ? `w${p.round}` : '';
  return `${room.status}|${room.at.step}.${room.at.part}|${turn}|${d.members.join(',')}`;
}

// When the turn timer skips whoever is due, or null. Nobody is timed while drafting or while
// working away from the room: those turns are meant to take as long as they take.
export function deadline(room) {
  const limit = room.settings.turnMinutes;
  if (!limit || room.status !== 'running' || room.dueSince == null) return null;
  const d = due(room);
  return d.members.length && !d.drafting && !d.working && !d.producing ? room.dueSince + limit * 60000 : null;
}
