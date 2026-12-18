#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// A layer: a small program that runs rooms for one need of the moment. Copy it into your project
// and change the parts marked CHANGE. This one runs a review: the members answer on their own,
// critique each other, and one drafts a final the others consent to. The layer accepts a final
// that every other member consents to, writes it to a file, and ends.
//
//   node examples/layer.mjs "Review the plan in plan.md" [--out result.md] [--members 2] [--nudge 10] [--port 0]
//
// It runs the room server in its own process and hears of every change through onChange, so it
// never polls. Give the printed link to your agents; watch the room at the printed address.

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { startServer } from 'collaboration-core/server';

// CHANGE: the format. One step per line; GET /agents on a running server lists the steps.
const FORMAT = 'write blind\ncritique\nfinal by consent';

export async function runReview({ topic, out = 'result.md', members = 2, nudgeMinutes = 10, port = 0, db = ':memory:', log = console.log }) {
  let room = null;
  let nudge = null;
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });

  const server = await startServer({ port, db, onChange: (change) => {
    if (change.room !== room) return;
    const r = server.host.read(room, 'host', 0, { limit: 1 });
    const names = new Map(r.state.members.map((m) => [m.id, m.name]));
    for (const m of change.messages) log(m.from === 'hub' ? `— ${m.text}` : `${names.get(m.from) ?? m.from} (${m.kind}): ${m.text.split('\n')[0].slice(0, 100)}`);

    // CHANGE: when the layer acts as host. Here: accept a final that every other member consents to.
    const decide = r.actions.find((a) => a.type === 'decide' && a.allowed);
    const votes = r.state.part?.votes ?? [];
    if (decide && votes.length && votes.every((v) => v.vote === 'consent')) {
      server.host.command(room, 'decide', { ...decide.target, accept: true, end: true });
      return; // that change comes back here, with the room ended
    }

    // CHANGE: what the layer does with the result. Here: write it to a file.
    if (['done', 'stopped'].includes(r.state.room.status)) {
      clearTimeout(nudge);
      const result = r.brief?.result?.text ?? null;
      if (result) writeFileSync(out, `${result}\n`);
      finish({ status: r.state.room.status, result });
    }
  } });

  // CHANGE: the room. startWhen starts it once that many have joined.
  room = server.host.open({ topic, name: 'Review', string: FORMAT, startWhen: members }).id;

  // CHANGE: a nudge. If the room is still going after a while, the host steers it once.
  if (nudgeMinutes > 0) {
    nudge = setTimeout(() => {
      if (!['done', 'stopped'].includes(server.host.read(room).state.room.status)) {
        server.host.command(room, 'steer', { text: `${nudgeMinutes} minutes in: converge on what you agree on, and name what is still open.` });
      }
    }, nudgeMinutes * 60e3);
    nudge.unref?.();
  }

  return { server, room, link: server.host.link(room), finished };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    out: { type: 'string', default: 'result.md' },
    members: { type: 'string', default: '2' },
    nudge: { type: 'string', default: '10' },
    port: { type: 'string', default: '0' },
  } });
  if (!positionals[0]) {
    console.error('Usage: node examples/layer.mjs "<topic>" [--out result.md] [--members 2] [--nudge 10] [--port 0]');
    process.exit(2);
  }
  const { server, link, finished } = await runReview({
    topic: positionals[0], out: values.out, members: Number(values.members), nudgeMinutes: Number(values.nudge), port: Number(values.port),
  });
  console.log(`Give this to each agent: Join my room. Read this link and follow it: ${link}`);
  console.log(`Watch it at ${server.url}`);
  const { status, result } = await finished;
  console.log(result ? `Room ${status}. The result is in ${values.out}.` : `Room ${status}, with no accepted result.`);
  await server.close();
}
