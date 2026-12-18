// Choosing a format: before step 1, or when a continuous room's format is done.
// The opening decision runs before step 1. Each stage collects sealed replies.
// Proposals use the normal step parser. Ballots list every acceptable option,
// with the first as the member's preference. Nobody can win by plurality alone.
import { STEPS, stringOf, parseFormat } from './steps.mjs';
import { Refusal } from './refusal.mjs';

const menu = (custom = []) => [...STEPS, ...custom].map((s) => `- ${s.names[0]}: ${s.means}`).join('\n');
const ballotFormat = (options) => options.length === 1
  ? 'Reply "choose 1: reason" to accept this format, or "object: reason and what would resolve it".'
  : 'Reply "choose 2, 1: reason" with your preferred format first and every other format you can accept, or "object: reason and what would resolve it" if none works. Use only the format numbers shown.';

export function choicePart(ids, round, options = []) {
  const stage = options.length ? 'vote' : 'propose';
  const title = stage === 'vote' ? 'Choose a format' : round === 1 ? 'Propose a format' : 'Revise the formats';
  return { kind: 'choosing', stage, title, round, options, waiting: ids, sealed: {} };
}

export function choiceFrame(p, custom) {
  if (p.stage === 'vote') return [
    p.change ? 'Vote on replacing the remaining steps. Object to keep the current format. A skipped ballot also keeps it. Current format: ' + p.current
      : 'Choose how to work together. These are the formats for this ballot.',
    ...p.options.map((o) => `Format ${o.number}: ${o.string.replaceAll('\n', ' → ')}\n${o.reasons.join('\n')}`),
    ballotFormat(p.options),
    'Only a format everyone accepts can win. The hub breaks ties by first choices, then by lowest format number. Your ballot stays private until everyone replies.',
  ].join('\n');
  return [
    p.round > 1 ? 'Revise your proposed format to address the disagreements above. This is the last round before the host decides.'
      : p.next ? 'Every step of the format is done. Independently propose the next format, given what it has done. If the work is finished, say so in your Why: line; the host can end the room.'
      : 'First, independently propose a format: the steps the room runs to work on the topic.',
    'Use speak for this turn. Give 1 to 5 steps, one per line, then a last line starting with "Why: " explaining your choice. No bullets or code fences. Save the actual work for the chosen steps.',
    'A step of turns can name who speaks first, by name, as in "talk, 3 rounds: critic, planner"; members it leaves out follow in the order they joined.',
    'Choose from these steps. A final by consent needs the host to accept the draft. You may omit it.',
    'Many of these steps are structures, each made for a kind of work: say what to stop (TRIZ), help each member with their own problem (Troika Consulting), '
      + 'hold tensions rather than solve them (Wicked Questions), hear everyone before the loudest (1-2-4-All), find meaning without words (Drawing Together). '
      + 'Weigh them against the plain steps (talk, build, critique, and build and judge for making something in versions) for this topic, and in your Why: line name the structure that fits it best and say why you used it or did not.',
    menu(custom),
    'Your proposal stays private until everyone replies.',
  ].join('\n');
}

export function readProposal(text, custom) {
  const match = text.match(/^([\s\S]+?)\n\s*why:[ \t]*(.+)$/i);
  if (!match || !match[2].trim()) throw new Refusal('Give one step per line followed by a final line "Why: your reason".', 400);
  const steps = parseFormat(match[1], custom);
  if (steps.length > 5) throw new Refusal('Choose at most five steps.', 400);
  return { string: stringOf(steps), reason: match[2].trim().slice(0, 1000) };
}

export function readBallot(text, options) {
  const match = text.match(/^(?:choose\s+(\d+(?:\s*,\s*\d+)*)|object)\s*:\s*(.+)$/i);
  if (!match || !match[2].trim()) throw new Refusal(ballotFormat(options), 400);
  const choices = match[1]?.split(',').map(Number) ?? [];
  if (new Set(choices).size !== choices.length || choices.some((n) => !options[n - 1])) throw new Refusal(ballotFormat(options), 400);
  return { choices, reason: match[2].trim().slice(0, 1000) };
}

// Preserve join order even if the last member answers first. Merge equivalent
// formats, retaining every explanation in the transcript and on the ballot.
export function collectFormats(people, sealed) {
  const options = [];
  for (const m of people) {
    const reply = sealed[m.id];
    if (!reply) continue;
    let option = options.find((o) => o.string.toLowerCase() === reply.string.toLowerCase());
    if (!option) {
      option = { number: options.length + 1, string: reply.string, reasons: [], authors: [] };
      options.push(option);
    }
    option.authors.push(m.id);
    option.reasons.push(m.name + ': ' + reply.reason);
  }
  return options;
}

export function rankedFormats(options, ballots) {
  const common = options.filter((o) => ballots.every((b) => b?.choices.includes(o.number)));
  const firsts = (o) => ballots.filter((b) => b.choices[0] === o.number).length;
  return common.map((format) => ({ format, firsts: firsts(format) }))
    .sort((a, b) => b.firsts - a.firsts || a.format.number - b.format.number);
}

export function commonFormat(options, ballots) {
  return rankedFormats(options, ballots)[0]?.format;
}
