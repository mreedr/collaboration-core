// Host-only projection of the event log. A step is counted at first entry,
// never at proposal or scheduling time. The engine only edits future steps.
import { rankedFormats } from './choosing.mjs';
import { describeStep, stepByKey } from './steps.mjs';

export const ratings = ['useful', 'mixed', 'unhelpful'];

// Event names from before the plan was called the format, still in stored logs.
const LEGACY = { 'planning.selected': 'choosing.selected', 'plan.changed': 'format.changed', 'plan.completed': 'format.completed' };

function opening(room, data) {
  const actor = room.openedBy?.actor ?? 'Unknown';
  const source = data.source ?? 'legacy';
  return {
    source, label: source === 'legacy' ? 'Earlier room opened by ' + actor
      : source === 'opener' ? 'Opening format from ' + actor : 'Host set the format',
    format: data.string ?? null, reasons: data.reason ? [{ name: actor, text: data.reason }] : [], message: null,
  };
}

// Replay the published ballots with the same rule the room used. Only
// explain a result if it agrees with the recorded selection.
function explainVote(room, round, number) {
  const messages = room.messages.filter((m) => m.round === round);
  const numbers = new Set(messages.filter((m) => m.kind === 'candidate').map((m) => m.number));
  const ballots = messages.filter((m) => m.kind === 'ballot');
  if (!ballots.length || !ballots.every((m) => Array.isArray(m.choices))) return null;
  const [winner, second] = rankedFormats([...numbers].map((n) => ({ number: n })), ballots);
  if (winner?.format.number !== number) return null;
  const votes = `${winner.firsts} of ${ballots.length} ranked format ${number} first.`;
  if (!second) return votes + (numbers.size > 1 ? ' Only this format had everyone’s approval.' : ' It was the only proposal.');
  return votes + (winner.firsts === second.firsts
    ? ' First choices tied, so the lower format number won.'
    : ' It had the most first choices among formats everyone accepted.');
}

function selection(room, data) {
  const { round, number } = data;
  // A continuous room formats many times in one visit; each choosing sits at its own step.
  room = { ...room, messages: room.messages.filter((m) => m.visit === data.visit && (data.from === undefined || m.step === data.from)) };
  const selected = room.messages.find((m) => m.kind === 'selection' && m.round === round);
  const group = data.by === 'group' || data.by === 'hub';
  const candidates = room.messages.filter((m) => m.kind === 'candidate' && m.round === round && m.number === number);
  const reasons = candidates.map((m) => ({
    name: room.members.find((member) => member.id === m.from)?.name ?? m.from,
    text: m.reason ?? m.text.split('\nWhy: ').at(-1),
  }));
  const first = room.messages.find((m) => m.kind === 'candidate');
  return {
    source: group ? 'group' : 'host', label: group ? 'Group vote' : 'Host decision',
    vote: group ? explainVote(room, round, number) : null,
    format: data.string, round, number, reasons, message: first?.n ?? selected?.n ?? null,
  };
}

function change(room, data) {
  if (data.by === 'group') {
    const chosen = room.proposals.filter((p) => data.proposals.includes(p.id));
    const ballots = room.messages.filter((m) => m.change === data.message);
    const firsts = ballots.filter((b) => b.choices[0] === data.number).length;
    return { source: 'group', label: 'Group changed the next steps', format: data.string, message: data.message,
      vote: `Everyone accepted change ${data.number}. ${firsts} of ${ballots.length} ranked it first.`,
      reasons: chosen.map((p) => ({ name: room.members.find((m) => m.id === p.from)?.name ?? p.from, text: p.reason })) };
  }
  const proposal = room.proposals.find((p) => p.id === data.proposal);
  const author = room.members.find((m) => m.id === data.by)?.name;
  const host = data.by === 'host';
  return {
    source: host ? 'host' : 'proposal',
    label: host ? 'Host edit' : 'Host accepted ' + (author ?? 'a member') + '’s proposal',
    format: data.string ?? null, message: data.message ?? null,
    reasons: proposal ? [{ name: author ?? 'Member', text: proposal.reason }]
      : data.reason ? [{ name: 'Host', text: data.reason }] : [],
  };
}

export function roomRuns(room, events) {
  const runs = [];
  const changes = [];
  let current = null;
  let pausedAt = null;
  let idleMs = 0;
  const finish = (at, outcome) => {
    if (!current) return;
    current.outcome = outcome;
    current.duration = Math.max(0, (pausedAt ?? at) - current.started - idleMs);
    pausedAt = null;
    idleMs = 0;
    current = null;
  };
  for (const event of events) {
    const { data, at } = event;
    const type = LEGACY[event.type] ?? event.type;
    if (type === 'room.opened') {
      if (data.string !== '') changes.push({ from: 0, ...opening(room, data) });
    } else if (type === 'choosing.selected') {
      changes.push({ from: data.from ?? 0, ...selection(room, data) });
    } else if (type === 'format.changed') {
      changes.push({ from: data.from, ...change(room, data) });
    } else if (type === 'step.entered') {
      const index = data.step;
      if (current?.index === index) continue;
      finish(at, 'completed');
      const step = room.steps[index];
      if (!step || (!step.definition && !stepByKey.has(step.key))) continue;
      const marker = room.messages.find((m) => m.step === index && m.kind === 'step' && /^Step \d+ of \d+/.test(m.text));
      const choice = changes.findLast((p) => p.from <= index) ?? opening(room, {});
      current = {
        room: room.id, name: room.name, index, key: step.key, title: describeStep(step).title,
        message: data.message ?? marker?.n ?? null, choice, started: at,
        duration: null, skips: 0, revisions: 0, rating: null,
        outcome: room.status === 'host' ? 'awaiting host' : 'running',
      };
      runs.push(current);
    } else if (type === 'change.started') finish(at, 'completed');
    else if (type === 'room.done' || type === 'visit.completed' || type === 'format.completed') finish(at, 'completed');
    else if (current && type === 'room.idle') {
      pausedAt = at;
      current.outcome = 'idle';
    } else if (current && type === 'room.resumed' && pausedAt != null) {
      idleMs += Math.max(0, at - pausedAt);
      pausedAt = null;
      current.outcome = room.status === 'host' ? 'awaiting host' : 'running';
    }
    else if (type === 'host.control' && data.action === 'stop') finish(at, 'stopped');
    else if (type === 'host.control' && data.action === 'next') finish(at, 'advanced');
    else if (current && type === 'host.control' && data.action === 'skip') current.skips++;
    else if (current && type === 'draft.written' && data.version > 1) current.revisions++;
    else if (type === 'structure.reviewed') {
      const run = runs.find((r) => r.index === data.step);
      if (run) run.rating = data.rating;
    }
  }
  if (current && ['done', 'stopped'].includes(room.status)) current.outcome = 'unknown';
  return runs;
}

export function structureReport(histories) {
  const runs = [];
  const missing = [];
  const catalog = new Map(stepByKey);
  for (const { room, events } of histories) {
    for (const d of room.structures ?? []) catalog.set(d.key, d);
    const history = roomRuns(room, events);
    runs.push(...history);
    if (!history.length && room.at.step > 0) missing.push({ id: room.id, name: room.name });
  }
  const structures = [...new Set(runs.map((r) => r.key))].map((key) => {
    const { title, means } = catalog.get(key);
    return { key, title, means };
  });
  return { structures, runs: runs.sort((a, b) => b.started - a.started), missing };
}
