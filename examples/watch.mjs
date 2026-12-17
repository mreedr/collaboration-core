#!/usr/bin/env node
// A terminal UI for one room, built only on the read and command contract:
//   GET  <base>/api/rooms/<room>/read?cursor=N      → read() unchanged (readSchema)
//   POST <base>/api/rooms/<room>/command            ← { type, body, requestId }
// It never imports the engine: what to show and which actions are legal come from the read.
// No dependencies, Node 18 or later. It talks only to the base URL it is given.
//
//   node examples/watch.mjs <base-url> <room-id>            watch and act (type "help")
//   node examples/watch.mjs <base-url> <room-id> --once     print one first read and exit
//   node examples/watch.mjs <base-url> <room-id> --do TYPE json  send one command exactly as given and exit
//
// --do sends what you observed, target included, such as  --do decide '{"draft":12,"accept":true}'.
// It never fills a target from a newer read, so a stale draft or turn is refused, not switched.
//
// It reads as the host, or as a member when HUB_TOKEN holds that member's token.
// The token goes only in the Authorization header and is never printed.

import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const [base, roomId, ...flags] = process.argv.slice(2);
if (!base || !roomId) {
  console.error('Usage: node examples/watch.mjs <base-url> <room-id> [--once | --do TYPE json]');
  process.exit(2);
}
const origin = new URL(base).origin;
const token = process.env.HUB_TOKEN;
const headers = { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) };
const POLL = Number(process.env.WATCH_POLL_MS ?? 1500);

async function call(method, path, body) {
  const res = await fetch(origin + path, { method, headers, body: body && JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(out.error ?? `HTTP ${res.status}`), { code: out.code ?? null, status: res.status });
  return out;
}
const readFrom = (cursor) => call('GET', `/api/rooms/${encodeURIComponent(roomId)}/read?cursor=${cursor}`);
const send = (type, body) => call('POST', `/api/rooms/${encodeURIComponent(roomId)}/command`, { type, body, requestId: randomUUID() });

// ---- showing a read ---------------------------------------------------------------

const line = (m) => {
  const who = m.from === 'hub' ? '—' : m.fromName;
  const tag = m.scope === 'opened' ? ` (opened at ${m.openedIn})` : m.scope === 'group' ? ` (group ${m.group})` : m.scope === 'private' ? ' (only you)' : '';
  return m.from === 'hub' ? `  — ${m.text} —` : `${String(m.n).padStart(4)} ${who}${tag}: ${m.text}`;
};

function status(s) {
  const d = s.due;
  const p = d.progress ? ` · ${d.progress.done}/${d.progress.total ?? '?'} ${d.progress.unit}` : '';
  const who = d.waitingOn.length ? ` · waiting on ${d.waitingOn.map((x) => x.name).join(', ')}` : d.host ? ' · waiting on the host' : '';
  const left = d.deadline ? ` · turn ends ${new Date(d.deadline).toLocaleTimeString()}` : '';
  // What members said they are on, as they work.
  const doing = s.members.filter((m) => m.status === 'active' && m.doing).map((m) => `\n  ${m.name}: ${m.doing}`).join('');
  return `[${s.room.status} · ${d.kind}${p}${who}${left}] ${d.why}${doing}`;
}

function actionsText(actions) {
  return actions.map((a, i) => {
    const target = Object.keys(a.target).length ? ' ' + JSON.stringify(a.target) : '';
    const inputs = a.inputs.length ? ` needs ${a.inputs.join(', ')}` : '';
    return `  ${String(i + 1).padStart(2)}. ${a.type}${target}${inputs}${a.over ? ` over ${a.over}` : ''}`;
  }).join('\n');
}

let last = { status: '', actions: '' };
function show(out, { first = false } = {}) {
  const s = out.state;
  if (first) {
    console.log(`${s.room.name} · ${s.you.host ? 'host' : s.you.name}${s.room.topic ? `\n${s.room.topic}` : ''}`);
    if (out.history?.more) console.log(`  (${out.history.before - 1} earlier messages not shown)`);
    const b = out.brief;
    if (b?.decisions.length) console.log('Decided:\n' + b.decisions.map((x) => `  ${x.question} → ${x.answer}`).join('\n'));
    if (b?.openItems.length) console.log('Open:\n' + b.openItems.map((x) => `  ${x.question}`).join('\n'));
  }
  for (const m of out.messages) console.log(line(m));
  const now = status(s);
  if (now !== last.status) console.log(now);
  if (s.you.turn) {
    if (now !== last.status) console.log(`Your turn (${s.you.turn}):\n${s.you.frame}`);
  }
  if (s.part?.draftText && s.due.kind === 'host-decide' && now !== last.status) console.log(`Draft ${s.part.version} (message ${s.part.draft}):\n${s.part.draftText}`);
  const allowed = out.actions.filter((a) => a.allowed);
  const text = actionsText(allowed);
  if (text !== last.actions) console.log(allowed.length ? 'You can:\n' + text : 'Nothing for you to do now.');
  last = { status: now, actions: text };
  return allowed;
}

// ---- acting ---------------------------------------------------------------------

// The body is the action's own target plus the inputs given; nothing else is added,
// so the hub's strict command path decides.
async function act(allowed, n, inputs) {
  const a = allowed[n - 1];
  if (!a) throw new Error(`There is no action ${n}.`);
  await send(a.type, { ...a.target, ...inputs });
  return a;
}

function parseDo(rest) {
  const m = rest.match(/^(\d+)\s*(.*)$/s);
  if (!m) throw new Error('Use: do N {"field": "value"}');
  return [Number(m[1]), m[2].trim() ? JSON.parse(m[2]) : {}];
}

// ---- main -----------------------------------------------------------------------

const first = await readFrom(0);
let cursor = first.cursor;
let allowed = show(first, { first: true });

if (flags[0] === '--once') process.exit(0);
if (flags[0] === '--do') {
  const [type, json = '{}'] = flags.slice(1);
  try {
    await send(type, JSON.parse(json));
    console.log(`SENT ${type}`);
    const after = await readFrom(cursor);
    show(after);
    process.exit(0);
  } catch (e) {
    console.log(`REFUSED${e.code ? ` (${e.code})` : ''}: ${e.message}`);
    process.exit(1);
  }
}

// Interactive: poll for news, and read commands from stdin.
let busy = false;
async function poll() {
  if (busy) return;
  busy = true;
  try {
    let out;
    do {
      out = await readFrom(cursor);
      cursor = out.cursor;
      allowed = show(out);
    } while (out.more);
  } catch (e) {
    console.log(`(read failed: ${e.message}; retrying)`);
  } finally { busy = false; }
}
const timer = setInterval(poll, POLL);

const rl = createInterface({ input: process.stdin });
console.log('Type "help" for commands.');
rl.on('line', async (input) => {
  const [word] = input.trim().split(/\s+/);
  const rest = input.trim().slice(word.length).trim();
  try {
    if (!word) return;
    if (word === 'help') {
      console.log('  actions            list what you can do now\n  do N {json}        send action N with its inputs, e.g. do 3 {"accept": true}\n  say <text>         speak on your turn\n  quit               stop watching');
    } else if (word === 'actions') console.log(actionsText(allowed) || 'Nothing for you to do now.');
    else if (word === 'say') {
      const n = allowed.findIndex((a) => a.type === 'speak') + 1;
      if (!n) throw new Error('It is not your turn.');
      await act(allowed, n, { text: rest });
    } else if (word === 'do') {
      const [n, inputs] = parseDo(rest);
      const a = await act(allowed, n, inputs);
      console.log(`SENT ${a.type}`);
    } else if (word === 'quit') { clearInterval(timer); rl.close(); return; }
    else console.log('Unknown command; type "help".');
    await poll();
  } catch (e) {
    console.log(`REFUSED${e.code ? ` (${e.code})` : ''}: ${e.message}`);
    await poll();
  }
});
rl.on('close', () => { clearInterval(timer); });
