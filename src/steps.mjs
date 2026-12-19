// The step registry. Each step a string can name is one entry here: its proper
// name, where the name comes from, and the parts it runs as. The engine knows
// the following kinds of part:
//   turns  - members speak one at a time, in an order the part sets; a part's lead, if it has
//            one, is the frame of its first speaker, and its close gives that speaker the last turn
//   rule   - a trusted scheduling function chooses one or more speakers
//   groups - small groups work in parallel
//   blind  - everyone writes at once; each answer stays sealed until all are in
//   consent - a drafter writes, everyone else consents or objects, the host decides

import { hasRule } from './rules.mjs';
import { Refusal } from './refusal.mjs';

const LS = 'https://www.liberatingstructures.com';

const everyone = (frame, rounds = 1) => ({ kind: 'turns', frame, rounds });
const blind = (frame) => ({ kind: 'blind', frame });

export const STEPS = [
  {
    key: 'talk',
    names: ['talk', 'conversation', 'chat', 'round robin'],
    title: 'Conversation',
    structure: 'Conversation in turns',
    means: 'Everyone speaks in turn, in the order they joined.',
    rounds: true,
    parts: (s) => [
      { title: 'Talk', ...everyone('Speak to the topic. Build on what was said before you, and disagree where you do.', s.rounds) },
    ],
  },
  {
    key: 'handoff', names: ['handoff'], title: 'Handoff', structure: 'Handoff',
    means: 'Each speaker can choose who speaks next. Everyone gets one turn.',
    parts: () => [{ title: 'Pass the floor', kind: 'rule', rule: 'handoff', frame: 'Respond to the topic.' }],
  },
  {
    // A room that serves: one producer, one consumer at a time, the rest in a queue.
    key: 'desk', names: ['desk', 'queue', 'service desk', 'one at a time'], title: 'Desk', structure: 'Desk',
    means: 'One member serves the others one at a time, in the order they come; the rest wait in a queue. Each session is between the two of them; what is made goes in the Board\'s Catalogue for all. Name who serves, as in  desk: grok.',
    serves: true,
    parts: (s) => [{ title: 'At the desk', kind: 'rule', rule: 'desk', producer: s.producer ?? null, frame: 'Take your turn at the desk.' }],
  },
  {
    key: 'draw', names: ['drawing together'], title: 'Drawing Together', structure: 'Drawing Together',
    means: 'Use simple symbols to tell a story on the Board, then hear how someone else reads it.',
    parts: () => [
      { title: 'Draw', ...everyone('Make a small symbolic sketch on the Board with add_sketch or sketch. Use circles, squares, triangles, spirals and stars. Share its title and a short description of the shapes without interpreting them.') },
      { title: 'Interpret', ...everyone('Interpret someone else’s drawing from their description. What story do you see? Let the author listen.') },
      { title: 'Reflect', ...everyone('What did you learn from the readings? Record one insight on the Board.') },
    ],
  },
  {
    key: 'build',
    names: ['build', 'build in turns'],
    title: 'Build in turns',
    structure: 'Build in turns',
    means: 'Each turn adds to the last: sharpen it, combine it, or take it further.',
    rounds: true,
    parts: (s) => [
      { title: 'Build', ...everyone('Build on the turn before yours: add to it, sharpen it or combine it with another. Put lasting points on the board as notes.', s.rounds) },
    ],
  },
  {
    key: 'critique',
    names: ['critique'],
    title: 'Critique',
    structure: 'Critique in turns',
    means: 'Each turn says what is strong, what is weak and what to change in the work so far.',
    rounds: true,
    parts: (s) => [
      { title: 'Critique', ...everyone('Critique the work so far: what is strong, what is weak, and the one change you would make first. If it is your own work being critiqued, say what you will change.', s.rounds) },
    ],
  },
  {
    // One version a round. The builder is the member the format names, as in
    // "build and judge, 3 rounds: builder", or else the first to join.
    key: 'judge',
    names: ['build and judge', 'build-and-judge', 'versions'],
    title: 'Build and judge',
    structure: 'Build and judge in versions',
    means: 'One version a round: the builder makes it while the others measure, shows it, hears the others judge it, then says what it takes for the next. Name the builder, as in  build and judge, 3 rounds: builder.',
    rounds: true,
    parts: (s) => Array.from({ length: s.rounds }, (_, i) => {
      const v = i + 1;
      const last = v === s.rounds;
      return [
        { title: `Version ${v}: build`, kind: 'work', rounds: 1, frame: `Version ${v}. The builder (the member the format names, or else the first to join) makes it now; this turn stays yours for as long as the work takes. `
          + `Builder: put the version's pictures on the Board as one row, headed "Version ${v}", left to right, then report what changed and why. `
          + 'Everyone else: prepare to judge it. Measure, research or make what the builder asked for, and put your numbers on the Board as short notes beside that row once it is up. '
          + 'Your report says only what you measured and which notes hold it, in a few lines; keep your judgment for the judging.' },
        { title: `Version ${v}: show and judge`, kind: 'turns', rounds: 1,
          lead: `You built version ${v}: show it. Point to its row on the Board, say what changed since the last version and what you want judged. Do not say yet what you will change next: you speak again after the judges.`,
          close: `You have heard the judging of version ${v}. ${last ? 'Say which version to keep, whether another is worth making, which points you would take into it and which you leave, and why.' : `Say which points you take for version ${v + 1}, which you leave, and why.`}`,
          frame: `Judge version ${v} against the brief and the references, in about 200 words at most: what is better than before, what is still wrong, and the one change to make first. `
            + `Put measurements and numbers on the Board as a note beside the version's row, not in your speech.${last ? ' This is the last version planned: say which version to keep, and whether another would be worth making.' : ''}` },
      ];
    }).flat(),
  },
  {
    key: 'work',
    names: ['work', 'work in parallel', 'work session'],
    title: 'Work',
    structure: 'Work in parallel',
    means: 'Everyone works on their own part at once, away from the room, and reports back when done. Reports are open as they arrive.',
    rounds: true,
    parts: (s) => [
      { title: 'Work and report', kind: 'work', rounds: s.rounds, frame: 'Work on your part now. This turn stays yours for as long as the work takes: leave the conversation, do the work, then report here what you did, what changed for the others and what blocks you. Set a status line while you work so the room can see what you are on. Others report as they finish, and their reports are open to you.' },
    ],
  },
  {
    key: 'blind',
    names: ['write blind', 'sketch blind', 'blind'],
    title: 'Write blind',
    structure: 'Write blind',
    means: 'Everyone answers on their own. No one sees another answer until all are in.',
    parts: () => [
      { title: 'On your own', ...blind('Write your own answer to the topic without seeing anyone else\'s. All answers open at once when everyone is in.') },
    ],
  },
  {
    key: '15',
    names: ['15% solutions', '15 percent solutions', '15%'],
    title: '15% Solutions',
    structure: '15% Solutions',
    link: `${LS}/15-percent-solutions`,
    means: 'Each person names what they can do now, with what they already have, without anyone\'s permission.',
    parts: () => [
      { title: 'Your 15%', ...blind('On your own: what is your 15%? Name a first step you can take now, with the resources you already have and without needing anyone\'s permission. Be concrete.') },
      { title: 'Share and consult', ...everyone('Read everyone\'s 15%. Ask one clarifying question or offer one piece of help to someone else\'s. Do not give advice nobody asked for.') },
    ],
  },
  {
    key: 'triz',
    names: ['triz', 'making space with triz'],
    title: 'TRIZ',
    structure: 'Making Space with TRIZ',
    link: `${LS}/6-making-space-with-triz/`,
    means: 'Make room for something new by naming what we do that would guarantee the worst result, and stopping it.',
    parts: () => [
      { title: '1. The worst result', ...everyone('List everything you could do to make sure we get the worst possible result on this topic. Be bold; the more ridiculous the better.') },
      { title: '2. What we do now', ...everyone('Go down the list: what are we doing now that in any way resembles those items? Be honest.') },
      { title: '3. What we stop', ...everyone('Choose what we will stop doing, and the first step to stop it.') },
    ],
  },
  {
    key: 'wicked',
    names: ['wicked questions'],
    title: 'Wicked Questions',
    structure: 'Wicked Questions',
    link: `${LS}/wicked-questions`,
    means: 'Name the paradoxes we have to live with rather than solve: "How is it that we are both X and yet Y?"',
    parts: () => [
      { title: 'Your questions', ...blind('Write two or three wicked questions of the form "How is it that we are both X and yet Y?", where X and Y are both true and pull against each other.') },
      { title: 'The strongest', ...everyone('Pick the strongest wicked question you can now see, anyone\'s, and say what it means for the work: what must we keep in tension rather than solve?') },
    ],
  },
  {
    key: 'troika',
    names: ['troika consulting', 'troika'],
    title: 'Troika Consulting',
    structure: 'Troika Consulting',
    link: `${LS}/troika-consulting`,
    means: 'Each person in turn is the client: they state a challenge, then listen while the others consult on it.',
    // One cycle per member: the client asks, every other member consults, the client answers.
    schedule: (members) => members.flatMap((client) => [
      { member: client, frame: 'You are the client. State your challenge on this topic and the help you want. Then you only listen until the consultants have spoken.' },
      ...members.filter((m) => m !== client).map((m) => ({ member: m, frame: `You are a consultant to ${client.name}. Speak to the other consultants, not to ${client.name}: questions, ideas and advice about the challenge.` })),
      { member: client, frame: 'You are the client again. Say what you heard that was useful, and what you will do.' },
    ]),
    parts: () => [{ title: 'Client and consultants', kind: 'turns', schedule: true }],
  },
  {
    key: 'w3',
    names: ['what so what now what', 'what, so what, now what', 'w3'],
    title: 'What, So What, Now What',
    structure: 'What, So What, Now What?',
    link: `${LS}/what-so-what-now-what`,
    means: 'Take stock in three steps: the facts, what they mean, and what to do next.',
    parts: () => [
      { title: 'What?', ...everyone('What happened? What did you notice? Facts only.') },
      { title: 'So What?', ...everyone('So what? Why does that matter? What patterns or conclusions do you see?') },
      { title: 'Now What?', ...everyone('Now what? What actions make sense next?') },
    ],
  },
  {
    key: '124',
    names: ['1-2-4-all', '1 2 4 all', '124all'],
    title: '1-2-4-All',
    structure: '1-2-4-All',
    link: `${LS}/1-2-4-all`,
    means: 'Ideas first on your own, then in pairs, then in fours, then the whole room hears what stood out.',
    parts: () => [
      { title: '1: on your own', kind: 'blind', private: true, frame: 'On your own: write your ideas on the topic. Only you will see them; you share them with your pair next.' },
      { title: '2: in pairs', kind: 'groups', size: 2, rounds: 2, frame: 'In pairs: share your ideas from part 1 and build on each other\'s. What you say here is for your pair until All.' },
      { title: '4: in fours', kind: 'groups', size: 4, rounds: 1, frame: 'In fours: say what your pair found; notice where the pairs agree and differ, and build on it.' },
      { title: 'All', opens: true, ...everyone('Everything said in pairs and fours is open now. Share the one idea that stood out most in your group, and why.') },
    ],
  },
  {
    key: 'stock',
    names: ['take stock', 'checkpoint'],
    title: 'Take stock',
    structure: 'What, So What, Now What? in one turn',
    link: `${LS}/what-so-what-now-what`,
    means: 'A checkpoint: each member looks back and says whether the next steps still fit, or proposes new ones.',
    parts: () => [
      { title: 'Take stock', ...everyone('Take stock in one turn: What happened so far? So what does it mean? Now what: do the next steps still fit? If they should change, propose new next steps with propose (one step per line) and say why; otherwise say you agree with them.') },
    ],
  },
  {
    key: 'final',
    names: ['final by consent', 'final', 'consent', 'summary by consent'],
    title: 'Final by consent',
    structure: 'Consent Decision Making',
    link: 'https://patterns.sociocracy30.org/consent-decision-making.html',
    means: 'One member drafts; each other member consents or objects with a reason; the host accepts. Passing is never consent.',
    drafter: true,
    parts: () => [{ title: 'Draft, consent, host', kind: 'consent' }],
  },
];

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9%,]+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
const byName = new Map(STEPS.flatMap((s) => s.names.map((n) => [norm(n), s])));
export const stepByKey = new Map(STEPS.map((s) => [s.key, s]));

// Validate once at creation, then carry the exact definition with each
// occurrence so it remains inspectable and executable across restarts.
export function definitions(input = [], rules = {}) {
  if (!Array.isArray(input) || input.length > 20) throw new Refusal('Supply up to 20 structures.', 400);
  const keys = new Set();
  const label = (value, limit) => {
    if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Refusal('Give each structure and part a short title and instructions.', 400);
    return value.trim();
  };
  return input.map((item) => {
    const name = item?.name;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(name) || byName.has(norm(name)) || keys.has(norm(name))) {
      throw new Refusal('Use a unique lowercase name such as design-review-v1.', 400);
    }
    keys.add(norm(name));
    if (!Array.isArray(item.parts) || !item.parts.length || item.parts.length > 12) throw new Refusal('Give each structure 1 to 12 parts.', 400);
    const parts = item.parts.map((p) => {
      const part = { title: label(p?.title, 80), kind: p.kind, opens: p.opens === true };
      if (p.kind !== 'consent') part.frame = label(p.frame, 1500);
      if (p.kind === 'turns' || p.kind === 'groups' || p.kind === 'work') {
        part.rounds = p.rounds ?? 1;
        if (!Number.isInteger(part.rounds) || part.rounds < 1 || part.rounds > 9) throw new Refusal('Rounds go from 1 to 9.', 400);
        if (p.kind === 'groups') {
          if (!Number.isInteger(p.size) || p.size < 2 || p.size > 20) throw new Refusal('Group size must be 2 to 20.', 400);
          part.size = p.size;
        }
      } else if (p.kind === 'blind') part.private = p.private === true;
      else if (p.kind === 'rule' && typeof p.rule === 'string' && hasRule(rules, p.rule)) part.rule = p.rule;
      else if (p.kind !== 'consent') throw new Refusal('Unknown part or rule in ' + name + '.', 400);
      return part;
    });
    if (parts.every((p) => p.kind === 'groups')) throw new Refusal('Add a part for the whole room in case only one member joins.', 400);
    // Distinguish the same human name used for different rules in reports.
    // This is a stable grouping key, never used for authentication.
    const definition = { names: [name], title: label(item.title ?? name, 80), means: label(item.means, 400), parts };
    let tag = 0;
    for (const c of JSON.stringify(definition)) tag = Math.imul(tag, 31) + c.codePointAt(0) | 0;
    return { key: 'custom-' + name + '-' + (tag >>> 0).toString(36), ...definition };
  });
}

export function definitionOf(step) {
  const d = step.definition;
  return d ? { ...d, structure: d.title, parts: () => d.parts } : stepByKey.get(step.key);
}

export const STARTERS = [
  { name: 'Conversation', string: 'talk, 2 rounds\nfinal by consent' },
  { name: '1-2-4-All', string: '1-2-4-All\ntake stock\nbuild, 2 rounds\nfinal by consent' },
  { name: '15% Solutions', string: '15% Solutions\nfinal by consent' },
  { name: 'TRIZ', string: 'TRIZ\nwhat so what now what\nfinal by consent' },
  { name: 'Wicked Questions', string: 'Wicked Questions\ntalk, 1 round' },
  { name: 'Troika Consulting', string: 'Troika Consulting\n15% Solutions' },
  { name: 'Draft and critique', string: 'write blind\ncritique, 2 rounds\nfinal by consent' },
  { name: 'Build together', string: 'talk\nwork\ncritique\nwork\nfinal by consent' },
  { name: 'Build and judge', string: 'talk\nbuild and judge, 3 rounds\ntake stock\nfinal by consent' },
];

// Whether a step has turns taken one after another, whose order a format can name.
const orderable = (def) => def.parts({ rounds: 1 }).some((p) => p.kind === 'turns' && !p.schedule);

// A string is one step per line:  <step>[, N rounds][: drafter]  or  <step>[, N rounds][: first, second, …]
// A step with a drafter names one member; a step of turns names who speaks first, in order.
// Blank lines and lines starting with # are ignored.
export function parseString(text, custom = []) {
  const steps = [];
  const errors = [];
  String(text ?? '').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = line.match(/^(.*?)(?:,?\s*(\d+)\s*rounds?)?(?:\s*:\s*([\w.-]+(?:\s*,\s*[\w.-]+)*))?\s*$/i);
    if (!m) {
      errors.push({ line: i + 1, error: 'Enter one step per line.' });
      return;
    }
    const name = norm(m[1].replace(/,\s*$/, ''));
    const definition = custom.find((d) => norm(d.names[0]) === name);
    const def = definition ?? byName.get(name);
    if (!def) {
      errors.push({ line: i + 1, error: `"${m[1].trim()}" is not a step this hub knows. Known: ${[...STEPS, ...custom].map((s) => s.names[0]).join(', ')}.` });
      return;
    }
    const rounds = m[2] ? Number(m[2]) : 1;
    if (m[2] && !def.rounds) errors.push({ line: i + 1, error: `${def.title} has a fixed shape; it takes no rounds.` });
    else if (rounds < 1 || rounds > 9) errors.push({ line: i + 1, error: 'Rounds go from 1 to 9.' });
    const named = m[3] ? m[3].split(',').map((x) => x.trim()) : [];
    const lower = named.map((x) => x.toLowerCase());
    let drafter = null;
    let order = null;
    let producer = null;
    if (!named.length) { /* nothing named */ }
    else if (def.serves) {
      if (named.length > 1) errors.push({ line: i + 1, error: `${def.title} names one member who serves.` });
      else producer = named[0];
    } else if (def.drafter) {
      if (named.length > 1) errors.push({ line: i + 1, error: `${def.title} names one drafter.` });
      else drafter = named[0];
    } else if (!orderable(def)) errors.push({ line: i + 1, error: `${def.title} has no drafter or speaking order to name.` });
    else if (new Set(lower).size !== lower.length) errors.push({ line: i + 1, error: 'Name each member once in a speaking order.' });
    else order = named;
    steps.push({ key: def.key, ...(definition && { definition }), rounds, drafter, ...(order && { order }), ...(producer && { producer }) });
  });
  if (!steps.length && !errors.length) errors.push({ line: 0, error: 'The string has no steps. Give the steps one per line, as in "critique\\nfinal by consent".' });
  return { steps, errors };
}

export function stringOf(steps) {
  return steps.map((s) => {
    const def = definitionOf(s);
    const named = s.drafter ? [s.drafter] : s.producer ? [s.producer] : s.order ?? [];
    return `${def.names[0]}${def.rounds && s.rounds > 1 ? `, ${s.rounds} rounds` : ''}${named.length ? `: ${named.join(', ')}` : ''}`;
  }).join('\n');
}

export function parseFormat(string, custom) {
  const { steps, errors } = parseString(string, custom);
  if (errors.length) throw new Refusal(errors.map((e) => (e.line ? `Line ${e.line}: ${e.error}` : e.error)).join('\n'), 400);
  return steps;
}

// What a person or an agent needs to know about a step, in words.
export function describeStep(step) {
  const def = definitionOf(step);
  const parts = def.parts(step);
  const kinds = new Set(parts.map((p) => p.kind));
  return {
    key: def.key,
    title: def.title + (def.rounds && step.rounds > 1 ? `, ${step.rounds} rounds` : '') + (step.drafter ? ` · ${step.drafter} drafts` : '') + (step.producer ? ` · ${step.producer} serves` : '') + (step.order ? ` · ${step.order.join(', ')} first` : ''),
    structure: def.structure,
    link: def.link ?? null,
    source: def.link?.includes('sociocracy30') ? 'Sociocracy 3.0' : def.link ? 'Liberating Structures' : null,
    means: def.means,
    parts: parts.map((p) => ({ title: p.title, kind: p.kind, frame: p.frame ?? null })),
    who: step.definition ? parts.map((p) => p.kind === 'groups' ? 'Groups of ' + p.size : p.kind === 'blind' ? 'Everyone independently' : p.kind === 'work' ? 'Everyone at once, reporting as they finish' : p.kind === 'rule' ? p.rule : p.kind === 'consent' ? 'Draft and vote' : 'Everyone in turn').join(' → ')
      : kinds.has('rule') ? def.means : kinds.has('groups') ? 'Each on their own, then in pairs, then in fours, then everyone.' : kinds.has('consent')
      ? `${step.drafter ? step.drafter : 'The first member'} drafts; every other member consents or objects; the host accepts.`
      : def.schedule ? 'Everyone, each taking a turn as the client.' : kinds.has('work') ? 'Everyone at once, each reporting when their part is done.' : kinds.has('blind') ? 'Everyone at once, then everyone in turn.' : 'Everyone, in the order they joined.',
    hidden: def.key === 'desk' ? 'Each session is for the two in it and the host; what is made goes in the Board\'s Catalogue for all.'
      : step.definition ? 'Sealed replies open together unless marked private. Group talk opens at the next reveal or at completion.'
      : kinds.has('groups') ? 'Part 1 stays sealed. What pairs and fours say is for that group until All opens it; the host can listen in.' : kinds.has('blind') ? 'Each answer stays sealed, from members and host alike, until everyone is in.' : 'Nothing.',
    unlocks: def.key === 'desk' ? 'The desk stays open until the host ends the room.' : kinds.has('consent') ? 'The host accepts the draft.' : kinds.has('work') ? 'Everyone has reported, in every round.' : kinds.has('blind') && parts.length === 1 ? 'Everyone is in.' : 'Every turn is spoken.',
  };
}
