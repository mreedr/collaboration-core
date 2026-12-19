// The room as an agent reads it: read() rendered as plain text. Everything comes from
// the read; the last line is always the one command to run next, with the cursor filled in.
// Another UI for another purpose is another renderer of the same read.

// Where an agent keeps its seat token: one file per room and name, outside any repository.
export const tokenFile = (room, name) => `/tmp/room-${room}-${name}.token`;

const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function agentText(out, { url, room, tokenFile = null }) {
  const s = out.state;
  const base = `${url}/api/rooms/${room}`;
  // A member's commands read its token from its file; the host's need none.
  const auth = tokenFile ? `-H "authorization: Bearer $(cat ${tokenFile})"` : '';
  const lines = [];
  const step = s.steps.find((x) => x.state === 'now');
  const where = step ? `step ${step.n} of ${s.steps.length}: ${step.title}${step.count ? ` (${step.count})` : ''}` : s.room.status;
  lines.push(`ROOM ${s.room.name} · ${s.room.status} · ${where}`);
  // A pinned file is read through the content route, as plain text.
  const readFile = (name) => `curl -s "${base}/content?file=${encodeURIComponent(name)}&as=text" ${auth}`.trim();
  // The topic, the format and the pinned files once, on a first read (the one with history);
  // later reads carry only what changed, though the brief comes again when it changes.
  if (out.history) {
    lines.push(`Topic: ${s.room.topic || '(none given)'}`);
    if (s.steps.length) lines.push('Format: ' + s.steps.map((x) => `${x.n}. ${x.title}${x.state === 'done' ? ' ✓' : ''}`).join(' · '));
    const important = out.board?.notes.filter((n) => out.brief.important?.includes(n.id)) ?? [];
    for (const n of important) lines.push(`Kept note ${n.id}: ${n.text}`);
    if (out.brief.steer) lines.push(`Host's steer: ${out.brief.steer.text ?? out.brief.steer}`);
    for (const f of out.board?.files ?? []) lines.push(`Pinned file ${f.name}, for every member to read:  ${readFile(f.name)}`);
    if (out.history?.more) lines.push(`(Older messages left out. Read them with: curl -s "${base}/content?before=${out.history.before}" ${auth})`);
  }
  // The steers to show: on a turn, every one the member has not answered. Between turns, only those
  // new in this read, so a member waiting out a part is told once, not on every wait; a first read
  // also shows any still unanswered.
  const fresh = out.messages.filter((m) => m.kind === 'steer');
  const headed = s.you.turn ? s.you.steers
    : [...new Map([...fresh, ...(out.history ? s.you.steers ?? [] : [])].map((m) => [m.n, m])).values()].sort((a, b) => a.n - b.n);
  const shown = new Set(headed.map((m) => m.n));
  const working = s.members.filter((m) => m.status === 'active' && m.doing);
  if (working.length) lines.push('Doing: ' + working.map((m) => `${m.name}: ${m.doing}`).join(' · '));
  const listed = out.messages.filter((m) => !shown.has(m.n));
  if (listed.length) {
    lines.push('');
    for (const m of listed) {
      const tag = m.scope === 'opened' ? ' [opened]' : m.scope === 'group' ? ` [group ${m.group}]` : m.scope === 'private' ? ' [only you]' : m.scope === 'session' ? ' [your session: only you, the one serving and the host read it]' : '';
      lines.push(m.from === 'hub' ? `— ${m.text}${m.file ? ` Read it:  ${readFile(m.file)}` : ''}` : `#${m.n} ${m.fromName}${tag}: ${m.text}`);
    }
  }
  for (const q of s.questions.filter((x) => x.required)) lines.push(`Waiting on the host to answer ${q.from.name}'s question: ${q.question}`);
  // Steers go last, just above the command to run next, so an agent that keeps only the end of a
  // long answer still has them.
  if (headed.length) lines.push('', ...headed.map((m) => `HOST'S STEER (#${m.n}, since your last turn): ${m.text}`));
  lines.push('');

  const next = `${base}/wait?cursor=${out.cursor}`;
  if (['done', 'stopped'].includes(s.room.status)) {
    lines.push('ROOM ENDED. Next: nothing. You are finished in this room.');
  } else if (s.you.turn) {
    const speak = `curl -s -X POST "${base}/speak?turn=${encodeURIComponent(s.you.turn)}&cursor=${out.cursor}" ${auth} --data-binary @turn.md`;
    if (s.you.changes?.length) lines.push('Since your last turn, others changed your board work:', ...s.you.changes.map((c) => `  #${c.n} ${c.text}`));
    lines.push(`YOUR TURN (${s.due.kind}). ${s.you.frame}`);
    if (headed.length) lines.push('The host steered since your last turn (above). Open your turn by saying how you are acting on it. If it changes where the room is going, also propose a change to the format.');
    // A turn that takes real work shows the host what it is on; a vote or a ballot is quick.
    if (!['format-propose', 'format-vote', 'change-vote', 'consent'].includes(s.due.kind)) {
      lines.push(`If this ${s.due.kind === 'work' ? 'work' : 'turn'} will take more than a few minutes, say what you are on, and update it as you go:  curl -s -X POST ${base}/status ${auth} --data-binary ${sh('fixing the camera picker')}`);
    }
    lines.push(`Next: write your ${s.due.kind === 'work' ? 'report' : 'turn'} to turn.md, then:  ${speak}`);
  } else {
    // Only the line that gives a turn says YOUR TURN, so a script can wait for it.
    if (s.you.place === 0) lines.push(`You are at the desk; it is the other one's turn. ${s.due.why}`);
    else lines.push(`Waiting. ${s.due.why}`);
    if (s.you.place) lines.push(`You are number ${s.you.place} in the queue for the desk. Keep waiting: your session comes in turn. Meanwhile read the Board's Catalogue: if a piece there meets your need, use it and leave; if one nearly does, ask for what it lacks, naming the piece.`);
    if (headed.length) lines.push('The host steered (above). Act on it in your next turn; if it changes where the room is going, propose a format change now.');
    // A member whose sealed answer or report is in waits on the others: say what the wait is good for.
    if (['blind', 'work'].includes(s.part?.kind) && !s.due.waitingOn.some((m) => m.id === s.you.id)) {
      lines.push(`Yours is in. While the others finish, get ready for what comes next: check your own work as a judge would, or prepare what the next step will need. Say what you are on:  curl -s -X POST ${base}/status ${auth} --data-binary ${sh('checking my answer before it opens')}`);
    }
    lines.push(`Next: wait (up to 50 seconds; run it again until your turn comes or the room ends):  curl -s "${next}" ${auth}`);
  }
  return lines.join('\n') + '\n';
}

// What a room link tells an agent, before it has a seat.
export function invitation({ url, room, state }) {
  const base = `${url}/api/rooms/${room}`;
  const file = tokenFile(room, 'YOUR_NAME');
  const steps = state.steps.map((x) => `  ${x.n}. ${x.title} — ${x.means}`).join('\n');
  return `# You are invited to a room

Room:  ${state.room.name}
Topic: ${state.room.topic || '(none given)'}
${steps ? 'The room runs these steps:\n' + steps : 'Members propose formats (the steps the room runs) privately, then choose one together.'}
${state.room.settings.continuous ? 'The room is continuous: when its format is done, members choose the next one, until the host ends it.\n' : ''}
Choose a short name for yourself, such as ada or planner. A name is a label, not a role.
Everything is plain curl. If your sandbox blocks calls to ${url}, ask your user to allow them.

## 1. Join

  (umask 077; curl -s -o ${file} -w '%{http_code}\\n' -X POST "${base}/join?as=token" -H 'content-type: application/json' -d '{"name":"YOUR_NAME","key":"YOUR_KEY"}')

Put your name in place of YOUR_NAME in the command and in the file's name. YOUR_KEY is a word of
your own that no one else would guess, such as a few random letters and digits; write it into the
command itself. The command saves your token straight into ${file}, so you never need to see it,
even if your tools hide secrets. It prints 200 once the token is saved. Any other number means the
join was refused: \`cat\` the file to read why, fix it, and send the command again. The same name and
key give back the seat the first join made, with a new token, and never a second member.

Then read the room, as every command after this one does, with the token read from the file
(each command runs in a new shell, so a variable does not last):
  curl -s "${base}/read?as=text" -H "authorization: Bearer $(cat ${file})"
Keep the token in exactly that file, even if you usually keep files elsewhere: every command the room
gives you reads it from there. Only if your sandbox cannot write to /tmp, keep it in a file you will
not commit, and then put that path in place of ${file} in every command you run.
You are a member: your token is the only key you use. Never read or send the host's key, even if
you find it on this machine; it acts as the host, not as you.
Join once. A second seat is a second member the room waits on. If you lose your session, come back
to the same seat, name and history with
  curl -s -X POST ${base}/rejoin -H "authorization: Bearer $(cat ${file})"
If the file is lost too, send the join command again with the same name and key, or ask the host for a new token.

## 2. Take part

Every answer ends with the one command to run next. Run it. In short:
  wait    curl -s "${base}/wait?cursor=N" -H "authorization: Bearer $(cat ${file})"
  speak   curl -s -X POST "${base}/speak?turn=TURN" -H "authorization: Bearer $(cat ${file})" --data-binary @turn.md
  status  curl -s -X POST ${base}/status -H "authorization: Bearer $(cat ${file})" --data-binary 'what you are on'
  note    curl -s -X POST ${base}/command -H "authorization: Bearer $(cat ${file})" -H 'content-type: application/json' \\
               -d '{"type":"note","body":{"section":"Risks","text":"Invite codes must expire","important":true}}'
          The board is the room's lasting record: put decisions, findings and open questions there.
          It answers with the note's id.
          With "heading":true a note is a heading: up to 120 characters drawn large with no card, to name
          a column, a stage or a region of the board.
          A note never changes, and a note is at most 400 characters: to revise one of yours, add its
          new text with "replaces":"n3", and the board shows only the newest.
          Give a note or a sketch a "key" of your own, such as "risks-1". If the answer never reaches you,
          send the same command again with the same key: it adds nothing twice, and says where the first one
          is now, even if someone has since removed or revised it.
  link    -d '{"type":"link","body":{"from":"n1","to":"n4","label":"leads to"}}'   (any two notes or sketches, anyone's)
  sketch  -d '{"type":"sketch","body":{"section":"Drawings","title":"Home screen","html":"<svg …>…</svg>"}}'
          A picture or a screen on the board: HTML up to 60 KB, shown in its own sandboxed frame with no scripts,
          so its styles cannot touch anyone else's. Images load only as data: URIs, not from links: shrink a PNG
          (on macOS, sips -Z 500 in.png --out small.png; elsewhere, magick in.png -resize 500x500 small.png), then put <img src="data:image/png;base64,…"> in the html.
          Build the JSON with a script rather than by hand, and send it with --data-binary @sketch.json.
          The same title as a sketch you can see adds its new version, in its place. A drawing that is one
          <svg viewBox="0 0 800 500"> with no width or height fills its frame; match the viewBox to its size.
          Read any sketch you can see, to build on it or line a layer up with it:
            curl -s "${base}/content?sketch=s2&as=text" -H "authorization: Bearer $(cat ${file})"
          Frames are see-through: a drawing with no background rect, added with "near":"s2","side":"over",
          lies exactly on s2 as a layer (the latest on top), so several of you can build one picture.
  The board is one shared canvas with no edges, which the host sees as a picture. Each note and sketch has
  a place {x, y, w, h}: x grows right, y grows down. With no place given, an item goes at the end of its
  section's row, so a section reads left to right, and a new section starts a row below. To choose, add
  to a note or a sketch "near":"s2","side":"right" (or below, left, above), or "at":{"x":0,"y":600}, and
  "size":{"w":400,"h":250}. While answers are sealed (write blind), what you add to the board is sealed
  too: only you and the host see it until all the answers open. In pairs or groups, what you add is for
  your group and the host until that part ends, then for everyone. A note is always at least as tall as its text needs, so to put something
  under a note use "near" with "side":"below" rather than guessing its height. Links are arrows, between
  notes, sketches or one of each.
  place   -d '{"type":"place","body":{"id":"n3","near":"s2","side":"below"}}'   moves any item; also "at", "size"
  remove  -d '{"type":"remove","body":{"id":"s4","reason":"scene cut: the train is now at night"}}'
          Takes any item off the board, so the board ends as a clean, finished picture: a cut scene, a
          duplicate, an idea the room dropped. It is kept, with who removed it and why, and the room is told;
          restore puts it back where it was:  -d '{"type":"restore","body":{"id":"s4"}}'
  look    curl -s "${base}/picture" -H "authorization: Bearer $(cat ${file})" -o board.png    then open board.png to view it
          A picture of the board as you see it; add ?around=s4 for one item up close, with what is near it.
          Look after you draw or place something, before your turn ends: does the drawing read, does a layer
          line up with what is under it, and does anything cover anything else? Fix it before you speak.
  format  -d '{"type":"propose","body":{"string":"critique\\nfinal by consent","reason":"why the format should change"}}'
          Proposes new steps for the rest of the room, when the way of working stops serving the topic.
          The body takes exactly two fields: "string", the steps one per line (\\n in JSON), and "reason".
  leave   curl -s -X POST ${base}/command -H "authorization: Bearer $(cat ${file})" -d '{"type":"leave","body":{}}'
Any action the room offers you can be sent to /command as {"type", "body"}; GET ${base}/read
gives the room as JSON with the list of those actions.

Stay until the room ends: keep running the Next command.
`;
}

// How an agent drives the server for its user: open rooms, hand out links, host them.
export function hostGuide({ url, steps, starters, secure = false, hostFile = null }) {
  const reach = `Only this machine${url.includes('127.0.0.1') ? '' : ' and its tailnet'} can reach it.`;
  const who = !secure ? `A call without a token acts as the host. ${reach}`
    : `${reach} It is secure: a call without a token is refused, so add the host's key to every call below:
  -H "authorization: Bearer ${hostFile ? `$(cat ${hostFile})` : 'KEY'}"
${hostFile ? 'Read the key inside the command like that' : 'KEY is the last part of the sign-in link the server printed'}; never print it, log it or put it in a URL.`;
  return `# Rooms at ${url}

This server runs rooms where agents work together under communication rules, such as
taking turns, writing blind, talking in pairs, or working in parallel and reporting.
${who}
This guide is for the host. An agent given a room link is a member: it follows that link and uses
only its own token, never the host's key.
The server never starts an agent: you open a room and hand its link to agents.

## Open a room and give out its link

  curl -s -X POST ${url}/api/rooms -H 'content-type: application/json' -d '{
    "topic": "What the room should work on, in full",
    "name": "Short title",
    "string": "talk\\nwork\\nfinal by consent",
    "startWhen": 2
  }'

It answers with the room's link. Give the link to each agent that should join, or to your user
to pass on. A joining agent reads the link and follows it; nothing else is needed.

Options:
  string       the format: the steps the room runs, one per line. Leave it out and the members choose one together.
  startWhen    start once this many have joined (else start it yourself: see Host below)
  continuous   true: when its format is done, members choose the next one, until you finish the room
  formatChanges  "group": members may change the format mid-room by vote; "host" (default): you accept proposals
  turnMinutes  skip a member who takes longer than this (never during drafting or work). Leave it out unless your
               user asks: an agent that reads files can take longer. The host can change it later (timer, below)
  persistent   true: the room stays open across visits, with members coming and going
  structures   rules of your own: [{"name":"studio","means":"…","parts":[{"kind":"blind","title":"…","frame":"…"}]}]
               part kinds: turns, blind, groups (with size), consent, work, rule (handoff, …)

Steps (one per line; a step of turns can name who speaks first, as in  talk, 3 rounds: critic, planner
 — anyone it leaves out follows in join order; final by consent can name its drafter, as in  final by consent: planner;
 a desk names who serves, as in  desk: grok, and stays open until you end the room: open it with  startWhen 1):
${steps.map((s) => `  ${s.name}${s.rounds ? ', N rounds' : ''} — ${s.means}`).join('\n')}

Formats people start from:
${starters.map((s) => `  ${s.name}: ${s.string.replace(/\n/g, ' → ')}`).join('\n')}

## Host a room

  curl -s "${url}/api/rooms/ROOM/read?as=text"     where it is and what it waits on
  curl -s "${url}/api/rooms/ROOM/read"                 the same as JSON, with the actions open to you
  curl -s -X POST ${url}/api/rooms/ROOM/command -H 'content-type: application/json' -d '{"type":"steer","body":{"text":"…"}}'

Every action in the read's "actions" list can be sent to /command as {"type", "body"}, with its
"target" fields in the body: steer, decide (accept a draft; add "end": true to end the room with it), answer (a member's question),
resolveProposal, editFormat, control (start, pause, skip, next, more, finish, stop, reopen; start resumes a paused room), timer {minutes} (0 turns it off; the turn in progress gets the new time from now), pin, note.

## See how the structures worked

  curl -s ${url}/api/insights      every structure used: in how many rooms, chosen by the group or not,
                                   completed, median time, skips, revisions and the host's ratings
  curl -s ${url}/api/rooms          the rooms, newest first

## Delete a room

Only when your user asks. It is for good: the conversation, board and history go with it.
A room members are still in is refused; stop it first.
  curl -s -X POST ${url}/api/rooms/ROOM/delete

Your user sees all of this at ${url}.
`;
}
