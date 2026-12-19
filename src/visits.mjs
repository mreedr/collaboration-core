import { active, say, withoutDecisions } from './messages.mjs';

// An empty room with unfinished work and a completed visit have different
// continuations. Only the latter starts a new format and retires the cohort.
export const betweenVisits = (room) => room.idle?.reason === 'completed';

export function pauseEmpty(room, events) {
  if (room.status !== 'running' || active(room).length) return false;
  room.status = 'idle';
  room.idle = { reason: 'empty', since: room.updatedAt };
  say(room, 'hub', 'step', 'Everyone left. The room paused here until members return.');
  events.push({ type: 'room.idle', data: { reason: 'empty', ...room.at } });
  return true;
}

export function completeVisit(room, events, refs) {
  const end = say(room, 'hub', 'step', 'Visit complete. The room stays open for the next group.', { completedVisit: true, ...(refs.length && { refs }) });
  for (const m of active(room)) {
    m.status = 'finished';
    m.through = end.n;
  }
  room.status = 'idle';
  room.idle = { reason: 'completed', since: room.updatedAt };
  room.visit = end.n + 1;
  room.at.part = 0;
  events.push({ type: 'visit.completed', data: { through: end.n } });
}

// An interrupted ordinary room resumes on arrival. Persistent rooms respect
// their configured gathering size on return. The host may always start sooner.
export function threshold(room) {
  if (betweenVisits(room)) return room.settings.startWhen;
  const minimum = room.part?.kind === 'groups' ? 2 : 1;
  return Math.max(minimum, room.settings.persistent ? room.settings.startWhen || 1 : 1);
}

export function idleDue(room) {
  const count = active(room).length;
  if (room.idle?.reason === 'producer') {
    const who = room.members.find((m) => m.id === room.idle.producer)?.name ?? 'the one who serves';
    return { members: [], host: false, why: `${who}, who serves the desk, stepped away. The desk is paused; keep waiting: everyone keeps their place until ${who} comes back.` };
  }
  if (room.idle?.reason === 'host') {
    return { members: [], host: count > 0, why: 'The host paused the room at ' + (room.part?.title || 'the next step') + '. Members keep their seats and their turns; keep waiting until the host resumes it.' };
  }
  const want = threshold(room);
  const state = betweenVisits(room) ? 'Visit complete.' : 'Paused at ' + (room.part?.title || 'the next step') + '.';
  const next = !count ? 'No members here. Invite members to continue.'
    : room.part?.kind === 'groups' && count < 2 ? 'A group needs at least two members to resume.'
    : want && want > count ? 'Waiting for ' + (want - count) + ' more. You can start now.'
    : 'Ready for the host to start.';
  return { members: [], host: count > 0, why: state + ' ' + next };
}

// Stable message numbers connect each visit to the original evidence.
// Only public summaries and Board entries belong in cross-visit context.
export function visitHistory(room) {
  const visits = [];
  let current;
  for (const m of room.messages) {
    // Attribute host follow-ups to the just-finished visit, not to a
    // future group that hasn't joined yet. Keep the actual message numbers.
    if (current?.completed && m.kind !== 'join' && m.kind !== 'step') {
      if (m.kind === 'decision') current.decisions.push({ n: m.n, text: m.text, at: m.at, followUp: true });
      if (m.note) current.notes.push(m.note);
      continue;
    }
    if (!current || current.start !== (m.visit ?? 1)) {
      current = { start: m.visit ?? 1, at: m.at, people: [], notes: [], decisions: [], steps: [], completed: false };
      visits.push(current);
    }
    if (m.completedVisit) current.completed = true;
    const arrived = m.kind === 'join' && (m.joinedName ?? (m.text.endsWith(' joined.') ? m.text.slice(0, -8) : null));
    if (arrived && !current.people.includes(arrived)) {
      if (!current.people.length) current.at = m.at;
      current.people.push(arrived);
    }
    if (m.kind === 'speech' && !m.audience && !m.group) current.lastPublic = { n: m.n, text: m.text.slice(0, 360) };
    if (m.note) current.notes.push(m.note);
    if (m.kind === 'decision') current.decisions.push({ n: m.n, text: m.text, draft: m.draft });
    if (m.kind === 'step' && /^Step \d+ of \d+/.test(m.text) && !current.steps.includes(m.step)) current.steps.push(m.step);
  }
  return visits;
}

export function recap(room) {
  const decisions = room.decisions.slice(-5);
  const open = [...room.openItems, ...room.questions.filter((q) => q.status === 'open')].map((q) => ({
    question: q.question, options: (q.options ?? []).map((o) => o.label ?? o),
  }));
  const questions = open.map((q) => q.question);
  // What was removed from the board leaves the brief too.
  const gone = new Set(room.board.sketches.filter((s) => s.removed).map((s) => s.line));
  for (const s of room.board.sketches) if (s.line && !s.removed && room.board.sketches.findLast((x) => x.line === s.line) === s) gone.delete(s.line);
  const important = room.board.notes.filter((n) => n.important && !n.removed);
  const notes = room.board.notes.filter((n) => !n.important && !n.removed && !n.heading).slice(-5);
  const sketches = room.board.sketches.filter((s) => !gone.has(s.line)).slice(-3).map(({ id, title, version }) => ({ id, title, version }));
  const latest = room.messages.findLast((m) => m.kind === 'decision');
  const lastVisit = room.messages.findLast((m) => m.completedVisit);
  const accepted = room.messages.findLast((m) => m.kind === 'decision' && m.draft && m.n >= (lastVisit?.visit ?? 1));
  const contribution = !accepted && lastVisit && room.messages.findLast((m) =>
    m.n < lastVisit.n && m.n >= (lastVisit.visit ?? 1) && m.kind === 'speech' && !m.audience && !m.group);
  const draft = accepted && room.messages[accepted.draft - 1];
  // The accepted result whole, in any room: it heads the Board, and a cut-off result reads as the result.
  const result = draft?.kind === 'draft' && !draft.audience ? { n: draft.n, text: withoutDecisions(draft.text) } : null;
  const steer = room.messages.findLast((m) => m.kind === 'steer')?.text.slice(0, 600);
  const lastContribution = contribution ? { n: contribution.n, by: room.members.find((m) => m.id === contribution.from)?.name, text: contribution.text.slice(0, 360) } : null;
  return structuredClone({ decisions, open, questions, important, notes, sketches, result, lastContribution, steer, decisionMessage: latest?.n ?? null });
}
