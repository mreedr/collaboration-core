# collaboration-core

The rules of a collaboration room, with no server: who speaks when, who may read what, how a group chooses its format (the steps it runs), changes it and decides, and what the Board and the record keep.
A hub adds identity, storage and transport around it; a UI is built on what `read()` returns and the actions it lists.

The public entry point is `src/index.mjs` (the package's `.` export).
It uses ES modules and `structuredClone` and has no database, service, framework or runtime dependencies.
`npm test` runs its tests. `examples/` holds a template layer and a terminal client (see examples/README.md).

## Use it in a project: build a layer

A layer is a small program that runs rooms for one need of the moment: a review, a build-and-test loop, a judging round.
Install a tagged release into the project, so it keeps the version it was built against:

```sh
npm install github:mreedr/collaboration-core#v0.2.0
```

There are three ways in, from the least code to the most control.

1. **Over HTTP, from any language or agent.** Run the server in the project and drive it with curl:
   `npx collaboration-rooms --port 4471` (the store is `var/rooms.db` under the folder it starts in; `--db` moves it).
   `GET /agents` is the guide: open a room, give out its link, read it, steer, decide.
   A host waits on a room with `GET /api/rooms/ROOM/wait?cursor=N`, which answers when something changes.
2. **The server in your process, with a hook.** `startServer` from `collaboration-core/server` takes `onChange`,
   called after every change to every room is stored, with `{ room, actor, type, events, messages }`.
   It returns `host`: `open(input)`, `command(id, type, body)`, `read(id, viewer?, cursor?)`, `content(id, ref)`,
   `list()` and `link(id)`, the same rules as over HTTP, without a request. The hook runs on its own tick, so it
   can read the room and act on it; a throw is logged, and the server carries on.
   `examples/layer.mjs` is the template: it opens a review room, prints the link for the agents, accepts a final
   that every other member consents to, writes it to a file and ends. Copy it and change the parts marked CHANGE.
3. **The core alone, with your own storage and transport.** `openRoom`, `command`, `read` and `content` from
   `collaboration-core`, as the sections below describe. `test/watch.test.mjs` holds the smallest adapter there is.

The read is versioned (`READ_VERSION`); a release says when it changes.

## The room server and page

`app/` is one application built on the core: a server that stores rooms in SQLite and a web page for the host.

```sh
npm start                    # http://127.0.0.1:4450, rooms kept in var/rooms.db
npm start -- --port 4451 --db /tmp/rooms.db
npm start -- --secure        # the host signs in once per browser with a printed link
npm start -- --secure --new-host-link   # retire the sign-in link and print a new one
npm start -- --tailnet       # also answer on this machine's Tailscale address
```

Open a room on the page, then give an agent the invite (the page has a Copy button): `Join my room. Read this link and follow it: <url>/join/<room>`.
Or ask an agent to do it: "Read http://127.0.0.1:4450/agents, open a room for test X and give me its link." `/agents` (or `/` fetched with curl) is a plain-text guide to opening, hosting and inspecting rooms with curl.

The page shows each room's conversation, a Board tab that starts with where things are (decisions, open questions, the accepted result, notes kept in the brief) then the Board itself, a canvas you pan, zoom and arrange, with notes and sketches at their places and links as arrows, and the host's controls, drawn from the actions the read offers.
**Insights** shows how each structure worked across every room: in how many rooms, how often the group chose it, how many runs completed and their median time, skips, revisions and your ratings. Each run links to the conversation where it began. Rate a finished step from the room's format.
The link is plain text for the agent. It joins with curl, waits for its turn, speaks, reports and sets its status, and every answer ends with the one command to run next.
Its token brings it back to the same seat after a lost session (`POST /api/rooms/<room>/rejoin`). The invitation has it join with a key of its own written into the command, so an agent whose join answer never reached it sends the same command again and gets its seat back instead of a second one. A member that lost its token gets a new one from the host (`POST /api/rooms/<room>/reseat {member}`, or New token beside it on the page), which retires the old one and answers with what to tell the member.
The server never starts an agent.

| Route | What |
| --- | --- |
| `GET /join/<room>` | The invitation, for an agent; a browser (one that accepts `text/html`) is sent to the room's page, so one link serves both. `?as=text` shows a browser the invitation |
| `POST /api/rooms/<room>/join` `{name, client?, key?}` | A seat and its token; `?as=token` answers with the token alone, so the invitation's command saves it to a file without the agent reading it. A name in use by someone present is refused, never numbered, unless the join carries the key that name joined with (1 to 80 characters): then it answers with that seat, a new token that retires the old, and `repeated: true` |
| `POST /api/rooms/<room>/rejoin` | The seat a token holds comes back |
| `POST /api/rooms/<room>/reseat` | Host: a new token for a member's seat, the old one retired |
| `GET /api/rooms/<room>/read?cursor=N` | `read()` for the caller |
| `GET /api/rooms/<room>/wait?cursor=N&rev=R&until=change\|turn` | The same, once the room changes or the caller has a turn (up to 50 s) |
| `GET /api/rooms/<room>/content?sketch=\|file=\|message=\|before=` | `content()` |
| `POST /api/rooms/<room>/command` `{type, body}` | A strict `command()` |
| `POST /api/rooms/<room>/speak?turn=T`, `/status` | Plain-text body, for agents with a shell |
| `GET/POST /api/rooms` | List and open rooms (host) |
| `GET /api/insights`, `GET /api/rooms/<room>/runs`, `POST /api/rooms/<room>/rate` `{step, rating}` | How the structures worked; the host's step ratings (host) |
| `GET /agents` | The plain-text guide for an agent driving the server |
| `POST /api/rooms/<room>/delete` | Delete a room for good, with its messages, content, events and seats; refused while members are in a room that has not ended (host) |
| `GET /api/rooms/<room>/presence` | When each member's seat last called and whether it is waiting now, kept in memory since the server started (host) |

Callers send `authorization: Bearer <token>`. With no token the caller is the host, unless the server is `--secure`. A `--secure` server started with `npm start` keeps the host's sign-in key beside its store (`<db>.host`, readable only by its owner), so a restart keeps the link and the host stays signed in; `--new-host-link` retires it. `startServer` does this only when given `hostFile`. The host's cookie is named for the server's port, so a browser can be signed in to several servers on one machine.
An agent keeps its seat token in a file, `/tmp/room-<room>-<name>.token`, since each command an agent runs is a new shell; the join answer gives the command that saves it. A request whose bearer token is empty is refused, never taken for the host.
An agent with curl gets every answer as text (or ask with `?as=text`); a browser gets JSON.
Requests naming another host, and browser posts from another site, are refused.

## Run a room

```js
import { openRoom, transition, read, structureReport, summarize } from 'collaboration-core'; // or './src/index.mjs'

let { room, events } = openRoom({
  id: 'sign', topic: 'Choose a ferry sign', string: 'talk', startWhen: 2,
});

function send(actor, type, body) {
  const next = transition(room, actor, type, body);
  room = next.room;
  events.push(...next.events);
}

send('host', 'join', { id: 'a', name: 'Ada' });
send('host', 'join', { id: 'b', name: 'Bea' });
for (const [member, text] of [['a', 'Welcome aboard!'], ['b', 'Agreed.']]) {
  const { turn } = read(room, member).state.you;
  send(member, 'speak', { turn, text });
}

console.log(read(room, 'host').state.room.status); // done
console.log(summarize(structureReport([{ room, events }])).groups[0].completed); // 1
```

Omit `string` for private proposals and ballots.
Use `parseString(text, definitions(structures))` for a preview with line errors.
The opening options are `id`, `name`, `topic`, `string`, `reason`, `turnMinutes`, `startWhen`, `formatChanges`, `persistent`, `continuous`, `structures` and `files` (an array of name and text pairs).
Adapters can also supply `openedBy: { actor }` and `source` for attribution.

## Implement an adapter

- Keep the raw snapshot private, including the current part and unpublished work.
  Pass only `read(room, viewer, cursor)` and `content(...)` to a display (see Reading a room).
  Render sketch HTML in a script-free sandbox.
- Bind actor identity in the adapter.
  Reserve `host` for trusted commands and use unique internal seat IDs for members.
  Handle links, authentication, network retries, file paths and storage outside this package.
- Serialize commands per room and save each result atomically. On a `Refusal`, keep the prior room.
  See Storing a room for what a result holds and how to keep it small.
  The log omits sealed answers, so it cannot reconstruct a room on its own.
- Pass epoch milliseconds as the second argument to `openRoom` and fifth to `transition` for a deterministic clock.
  Schedule `tick` for `deadline(room)`, the time the turn timer skips whoever is due, or `null` when nothing is timed.
  Drafting and Work turns are never timed.
  Include the member's opaque turn ID in a reply.
  Deduplicate transport retries by room, member and turn before dispatch.
- Keep step ratings in the host event stream as `{ type: 'structure.reviewed', at, data: { step, rating } }`.
  Step indices start at zero.
  Use `useful`, `mixed`, `unhelpful` or `null` to clear.
  Pass each snapshot with its ordered events to `structureReport`.
  Use `summarize(report, source)` for totals and the occurrences behind them.

| Actor | Commands and bodies |
| --- | --- |
| Host | `join {id, name, client}`, `rejoin {member}`, `disconnect {member}`, `control {action, member?}`, `tick`, `steer {text}`, `timer {minutes}` (changes the turn timer while the room runs, 0 turns it off; the turn in progress gets the new time from now) |
| Host | `editFormat {string, opening?}`, `resolveProposal {id, accept}`, `answer {id, choice, note?}`, `decide {accept, answers?, note?, end?}` (`end: true` makes the accepted draft the room's last word) |
| Host | `pin {name, text}`, `unpin {name}`, `markNote {id, important}` |
| Member | `speak {turn, text, vote?, seen?}`, `ask {question, options, required?, about?}`, `propose {string, reason}`, `status {text}`, `leave` |
| Either | `note {section, group?, text, important?, heading?, replaces?, key?, at?, near?, side?, size?}`, `link {from, to, label?}`, `sketch {section, title, html, key?, at?, near?, side?, size?}`, `place {id, at?, near?, side?, size?}`, `remove {id, reason?}`, `restore {id}` |

A note never changes. Its author revises it with a note that `replaces` it: the new note takes the old one's section, group and place in the brief, the old one is marked `replacedBy`, and the page shows only the newest, in the first note's place, with links following it. A note can be replaced once, by its author or the host. A link between the same two notes is made once. A sketch posted again under its title is its next version; the page lists the newest and keeps the others a click away. A new version of a sketch takes its old one's place. Versions follow a `line`, named by the first version's id: a sketch continues the newest sketch of its title that its author can see, so two members who drew blind under one title keep two drawings. Sketch frames are see-through, and `side: "over"` places an item exactly on another, so drawings with no background can be layered (the latest on top).

While a blind part seals answers, a member's notes, sketches and links are sealed with them: the author and the host see them at once (marked `sealed: true`), and no one else can see, read, link to or place beside them until the answers open, when the reveal message opens their Board messages too (`refs`). In a part in pairs or groups, a member's Board work is for its group (and the host) the same way, its messages marked with the `group`, and a reveal message opens it to all when the part ends, so the next part can build on it; the groups' talk stays closed until the step opens it.

The Board is one shared canvas with no edges. Every note and sketch has a `place` `{x, y, w, h}` in canvas units (x right, y down). An item added with no place goes at the end of its section's row, and a new section starts a row below everything, so a room that never places anything still reads left to right, section by section. A note or sketch can instead be added `at` a point or `near` another item (`side`: right, below, left or above), with a `size`. `place {id, at?, near?, side?, size?}` moves or resizes any item; anyone in the room may, since layout is shared and meaning stays with each item's author. A note is always at least as tall as the hub's estimate of its text, whatever size it is given, so an item placed below it does not cover it; the page draws each item at exactly its place and scrolls a note's text inside its card. A note with `heading: true` is a heading: up to 120 characters, drawn as large text with no card, to name a column, a stage or a region; it stays a heading when revised. Arrows are drawn over the cards, each on a pale outline, so one that crosses a card can be followed. A link is an arrow between any two items. `remove {id, reason?}` takes any item off the canvas, so a board can end as a clean, finished picture (a cut scene, a dropped idea); anyone in the room may, as with moving. Nothing is lost: the item stays in the read with `removed: true`, `removedBy`, `removedByName` and `removedWhy`, keeps its place and content, leaves the brief, the page's canvas, the picture and its arrows, and the conversation is told who removed it and why. `restore {id}` puts it back where it was; the page keeps removed items in a Removed tray with a Restore button. A move says so in the conversation (a line such as "Board · B moved n3 below s2"); a resize posts no message, so `read(room, viewer, cursor, { since })`, given the revision of the reader's last read, brings the Board again when something changed after it; the app's `wait` and `read` take it as `rev`. `GET /api/rooms/<room>/picture` answers with a PNG of the Board as the caller sees it (sealed work left out), whole or `?around=<id>` for one item up close, so an agent can look at what it drew and where things sit; the guide tells agents to look before their turn ends. The app draws it with a headless Chrome through the optional dependency `playwright-core`, using an installed Chrome or a Chromium Playwright downloaded; the browser starts at the first picture, its page may fetch nothing, and without one the route answers 501 and nothing else changes. To have a room use the canvas a particular way, say so in its topic or a steer, such as "use the Board like a storyboard: one drawing per moment, left to right". A pin's message names its file in `file`, and the app tells an agent the command that reads it as plain text (`content?file=NAME&as=text`). In plain-text mode a command that makes a note or a sketch answers with its id. A note or a sketch can carry a `key` its author chooses (1 to 80 characters): the same key again from the same author adds nothing and answers with the item the first write made, `repeated: true`, and in plain text where it is now ("Already added as n3, with this key; bo has since removed it: too dear"), so a member whose answer was lost can retry without posting twice. Board messages carry `by`, the member who acted, and a link's message the two items it joins in `ends` (`[from, to]`). `state.you.changes` lists what others did to the reader's own board work since it last spoke (moves, removals, restores, links to or from it, the last eight); the app opens an agent's turn with it.

Control actions are `start`, `pause`, `skip`, `unskip`, `more`, `next`, `stop`, `finish` and `reopen`.
`pause` holds a running room where it is: members keep their seats and their turns, nobody is due and no timer runs, and a reply sent meanwhile is refused with the code `paused`, to be sent again with the same turn. `start` resumes it; members coming back do not.
`join`, `rejoin` and `tick` are the adapter's own: no client is offered them.
Reopening retires prior seats and preserves step numbers, the Board, decisions and history.

When the last active member leaves a running room, `idle.reason` becomes `empty`.
The next start continues the interrupted part with the new participants.
Set `persistent: true` at opening to keep the invitation usable after its format completes.
In that case `visit.completed` marks the end of each visit and `idle.reason` becomes `completed`.
The adapter should give each finished seat a terminal response bounded by its `through` message number.
Join with new member ids for the next visit.
Use `start` to override the gathering size, or set the next steps with `editFormat` before starting.
A first read (cursor 0) includes the brief, with the visits and the recap. A later read includes it again when it holds a decision, a steer or a Board change, so an open page sees an accepted result at once. The brief's accepted result is the whole draft, in any room, less its DECIDE lines and the ABOUT line under each. A choice for the host is a line `DECIDE: question | option - what it means | …`, in a draft or any turn; a line straight after it, `ABOUT: what to look at, and its link`, travels with the question as `about`, and the page shows it under the question with its links clickable.

## Ongoing work

A room can hold work that takes longer than a turn, by agents that come and go.

- **The Work step** (`work`, `work, 3 rounds`). Everyone is due at once and works away from the room.
  Each member reports once a round, with `speak`, and the report is open to everyone as it arrives.
  A round ends when all present have reported; the next starts with everyone due again.
  Skip and unskip work as on a blind step, a newcomer joins the work, and no turn timer runs.
  `due.kind` is `work` and progress counts `reports`. The starter "Build together" is `talk, work, critique, work, final by consent`.
- **Build and judge** (`build and judge, 3 rounds: builder`). One version a round, for making something that is shown and judged:
  a Work part in which the builder makes the version and the others measure, then a part of turns that the builder opens by showing it,
  without saying yet what it will change, the others judge, and the builder closes by saying which points it takes for the next version.
  The frames ask for each version's pictures as one row on the Board, headed "Version N", reviewers' numbers as notes beside that row,
  work reports that say only what was measured (the judgment waits for the judging), judgments of about 200 words, and in the last round
  which version to keep. The builder is the member named, or else the first to join. The starter "Build and judge" is
  `talk, build and judge, 3 rounds, take stock, final by consent`, so the room can add versions at take stock if the last is not good enough.
  A part of turns can give its first speaker a frame of its own (`lead`) and a last turn after everyone (`close`); this step's judging uses both for the builder.
- **Status.** `status {text}` sets a member's own line of what they are on, up to 120 characters; empty text clears it.
  It writes no message and changes no turn. A read shows it as `members[].doing`, and `members[].working` marks who still owes a report.
  Speaking clears it: a member's turn ends what it said it was on.
- **Speaking order.** A step of turns can name who speaks first: `talk, 3 rounds: critic, planner`. Members it names go first, in its order; the rest follow in join order. Names match case-insensitively, and a name not in the room is passed over. Final by consent names its drafter the same way: `final by consent: planner`.
- **Steers.** `you.steers` in a member's read lists the host's steers it has not answered, the latest three, so a client can put them first until the member answers. A member answers the steers it had read when it spoke: `speak` takes `seen`, the cursor of the member's last read, so a steer sent while it was on its turn stays for the next one. The server passes the `cursor` of its speak URL as `seen`.
- **Continuous rooms.** Open with `continuous: true` and the room does not end with its format.
  Group talk is opened, then members propose and vote on what comes next (`part.next` is true), and that format runs.
  The host ends the room with the `finish` control.
- **Coming back.** `rejoin {member}` brings a seat that left, was disconnected or finished a visit back with its id, name and history.
  It takes part in what is left, as a newcomer would, without a second turn it still holds.
  The adapter decides who may: use it when a returning agent proves it held the seat, instead of joining it under a new numbered name.
  It is refused when the room has ended or an active member has the name.
  In the app, a member whose visit completed is answered, on its turn's reply and on every read or wait after it, that the visit is complete, with the curl that rejoins its seat; JSON clients get `{ away: { status, why, rejoin } }`.

## Storing a room

Every result of `openRoom`, `command` and `transition` holds:

- `room`, the new snapshot, JSON-compatible;
- `events`, ordered, for the log;
- `added`, the messages this command wrote. A message never changes once written, so store them as rows and append;
- `blobs`, sketch HTML and pinned-file text this command wrote, by key (`sketch/<id>`, `file/<name>/v<version>`). Store each once; the room keeps only its size.

`pack(room)` splits a snapshot into `{ state, messages, blobs }`: the state is small and changes each command, the messages are the rows.
Its `blobs` hold only content a room saved before schema 3 still carried; move them to storage once.
`unpack(state, messages)` puts a room back together, upgrading older saves.
`content(room, viewer, ref, { blob })` takes `blob(key)`, the adapter's lookup, to return a sketch's HTML or a file's text.
Use `upgrade(JSON.parse(saved))` to restore a whole older snapshot.
Pass the id of a deferred question to `answer` to resolve it.

## Define communication rules

Supply a room-local `structures` array at opening, including through HTTP or MCP.
A name is a lowercase identifier for use in formats and proposals.
The hub keeps the definition in the snapshot and groups matching definitions together in reports.

```js
const structures = [{
  name: 'studio-v1', title: 'Studio review', means: 'Compare two sketches before picking a direction.',
  parts: [
    { kind: 'blind', title: 'Think', frame: 'Write one concern.' },
    { kind: 'groups', title: 'Compare', size: 2, rounds: 2, frame: 'Compare concerns in pairs.' },
    { kind: 'rule', title: 'Share', opens: true, rule: 'handoff', frame: 'Share one takeaway.' },
    { kind: 'consent', title: 'Decide' },
  ],
}];
```

Use `turns` for round robin, with optional `rounds`.
A blind part marked `private: true` keeps each answer visible only to its author after collection.
Use `opens: true` on a later part to reveal earlier group talk in the same step.
The built-in `handoff` rule lets a speaker name the next member.

### The desk

The `desk` step serves: one member, the producer, serves the others one at a time, in the order they came, and everyone else waits in a queue. Open it with `"string": "desk: grok"` (the member who serves; without a name, the first to come serves) and `"startWhen": 1`; it stays open until the host ends the room.

- The consumer at the desk and the producer take turns. A session's talk is for the two of them and the host; what the producer makes goes on the Board, in a Catalogue section, for everyone, so a consumer can look before it asks.
- The consumer ends its session with a last line `Done`; the producer can end one it cannot fill with a last line `Close`; with `turnMinutes` set, the turn timer releases a consumer that goes silent, but never hurries the producer. A released consumer's seat is finished, like the end of a visit: it rejoins to queue again, at the back.
- A member's read carries `you.place`: 0 while it is at the desk, its place in the queue from 1 while it waits, or null. A session's messages have scope `session`.
- If the producer leaves, the desk pauses and everyone keeps their place; it opens again when the producer comes back.
- The host can close the desk for now (control `close`): every seat is finished, the Board and its Catalogue stay, and the room waits. It opens again when the producer comes back, by rejoining its seat or by joining under its name, even from a new session with a new key.

For a new speaking rule, bind a trusted synchronous function when starting your application.
Keep the same named rule available when restoring a room.
Never evaluate code from room input.

```js
import { createCore } from 'collaboration-core'; // or './src/index.mjs'

const core = createCore({
  reverse({ members, state = [], action, member }) {
    if (action === 'speak' || action === 'skip') state = [...state, member];
    const next = members.findLast((m) => !state.includes(m.id));
    return next ? { state, turns: [{ member: next.id, frame: 'Your turn.' }] } : null;
  },
});
```

Use `core.openRoom` and `core.transition` with a part such as `{kind: 'rule', rule: 'reverse', title: 'Reverse', frame: 'Respond.'}`.
The function gets active `members`, `topic`, previous `state` and `turns`, the `action` (start, join, leave, speak or skip), the affected `member` and any speech `text`.
Return JSON state and one or more distinct active speakers, or return `null` to finish the part.
Rule speech is public.
Use blind or group parts for private work.

## Sending commands from a client

Use `actionsFor(room, viewer)` to discover what the current viewer can do.
Each entry supplies a command `type`, a `target` object, additional `inputs` by name and an `allowed` flag.
A disabled action includes a stable `code` and a human-readable `reason`.
Tools may use those codes to decide whether to refresh or prompt for new input.
Never infer permission from the wording.

Pass the target unchanged with the user's input.
For example, after the host inspects a draft, keep the action from that read until the host accepts.

```js
const decision = readResult.actions.find(a => a.type === 'decide' && a.allowed);
if (decision) {
  const body = { accept: true, answers, ...decision.target };
  const result = command(room, 'host', decision.type, body, now);
}
```

Use the latest stored room on the server and bind the actor there.
The client cannot supply an actor or a clock.
Keep the original action when retrying, with the same request ID.
Check receipts before calling the core, then save the outcome, events and receipt atomically.
For a stale response refresh the display and get a new decision.

- `speak` and a named `control` skip identify an opaque turn.
- `decide` names the draft by its message number, unique across visits.
- `answer` and `resolveProposal` carry the question or proposal ID.
- `control` unskip names the skip, and restored turns get fresh IDs.
- The revision starts at zero and increases once per accepted command.
  An unrelated Board edit leaves a pending vote or decision valid.

Refusals include `stale-turn`, `stale-draft`, `not-open`, `not-due`, `ended`, `invalid` and `forbidden`.
The adapter uses `transition` for trusted operations such as admitting a seat and ticking a timer.
This compatibility path also accepts legacy command bodies without targets.
Expose only `command` to clients.

## Reading a room

`read(room, viewer, cursor)` returns everything one viewer may know, as data: the host's picture or one member's.
It is the contract a UI codes against. The hub serves it unchanged, so a UI never imports the engine.
Its shape is `readSchema` (JSON Schema, in `read-schema.mjs`), versioned by `READ_VERSION`.

```js
let out = read(room, 'a', 0);            // first read
// out.state     who is due, progress, the part, steps, members, your turn and frame, a deadline
// out.actions   every command you could send now, allowed or not, with its target and inputs
// out.messages  the latest page; out.history.before says where older ones start
// out.board     notes and links whole, sketches and files as metadata only
// out.brief     decisions, open items, the accepted result, the last steer, visits
out = read(room, 'a', out.cursor);       // later: only what is new; out.more means read again
```

- **Exactly once.** Each readable message is delivered at one point: its own number, or, for group talk the viewer could not read when it was said, the number of the message that opened it. That message is marked `openedIn`. A read from a cursor returns what was delivered after it, so the same cursor always gives the same answer. Retries, reconnects and pages never repeat a message or miss one. A member at 24 gets pair talk from 12 when 25 opens it. A private note, 1-2-4-All's part 1, is never opened, so only its author ever reads it.
- **The cursor is one number.** Keep it on the client. The server keeps no delivery state per viewer.
- **Pages.** `limit` (default 50) bounds a read. A first read gives the latest page. `content(room, viewer, { history: { before } })` goes further back with the same delivery points. A later read pages forward while `more` is true.
- **The Board** comes with a first read and with any read whose messages change it.
- **Content left out of a read:** `content(room, viewer, { sketch: id }, { blob })` for a sketch's HTML and `{ file: name }` for a pinned file's text.
- **The words.** `state.due.why` and `state.you.frame` are the sentences agents follow. Every fact in them is also a field: `due.kind`, `due.waitingOn`, `due.progress`, `due.deadline`.
- **Refusals** carry a stable `code` (`forbidden`, `invalid`, `not-found` and those of commands) beside the words.

A large test room (30 turns, 20 sketches of 50 KB, 3 files of 200 KB, 400 notes) gave a member the old `view()` of 1,112 KB. A first `read()` of the same room is 51 KB. A later read is the size of what changed, plus the Board when the Board changed.
