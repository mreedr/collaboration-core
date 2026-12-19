// The host's page. It knows the room only through read() and acts only through the
// actions a read offers, sent as strict commands. It never imports the core.

const $main = document.getElementById('main');
const $crumb = document.getElementById('crumb');

// ---- small helpers ------------------------------------------------------------------

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method, headers: { accept: 'application/json', ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), { code: data.code });
  return data;
}

// h('div.class', { onclick, title }, child, 'text', …): children are nodes or text, never HTML.
function h(spec, attrs = {}, ...kids) {
  if (attrs === null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) { kids.unshift(attrs); attrs = {}; }
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

// Text with its web links made clickable; everything else stays plain text.
function linked(text) {
  return String(text).split(/(https?:\/\/[^\s<>"')\]]+)/).map((part, i) => {
    if (!(i % 2)) return part;
    const url = part.replace(/[.,;:!?]+$/, '');
    return [h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url), part.slice(url.length)];
  });
}

const when = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Typed text and focus survive a re-render: inputs carry data-key.
function keepInputs(container, render) {
  const values = new Map([...container.querySelectorAll('[data-key]')].map((el) => [el.dataset.key, el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value]));
  const focused = document.activeElement?.dataset?.key;
  const sel = focused && [document.activeElement.selectionStart, document.activeElement.selectionEnd];
  render();
  for (const el of container.querySelectorAll('[data-key]')) {
    if (!values.has(el.dataset.key)) continue;
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = values.get(el.dataset.key);
    else el.value = values.get(el.dataset.key);
  }
  const again = focused && container.querySelector(`[data-key="${CSS.escape(focused)}"]`);
  if (again) { again.focus(); try { again.setSelectionRange(...sel); } catch { /* not a text field */ } }
}

// Puts nodes in a container in order, leaving in place any already there: a frame that is not
// moved does not reload.
function settle(container, nodes) {
  nodes = nodes.filter(Boolean);
  for (const el of [...container.children]) if (!nodes.includes(el)) el.remove();
  nodes.forEach((n, i) => { if (container.children[i] !== n) container.insertBefore(n, container.children[i] ?? null); });
}

function show(title, node) {
  document.getElementById('viewer-title').textContent = title;
  document.getElementById('viewer-body').replaceChildren(node);
  document.getElementById('viewer').showModal();
}

// ---- routing --------------------------------------------------------------------------

let generation = 0;
function route() {
  generation += 1;
  const m = location.hash.match(/^#\/r\/([\w-]+)(?:\/m(\d+))?/);
  if (m) roomPage(m[1], generation, m[2] ? Number(m[2]) : null);
  else if (location.hash === '#/insights') insightsPage(generation);
  else homePage(generation);
}
addEventListener('hashchange', route);
// The first route() runs at the end of this file, once every constant below is set.

// ---- home: rooms and opening one ------------------------------------------------------

async function homePage(gen) {
  $crumb.textContent = '';
  document.title = 'Rooms';
  const { steps, starters } = await api('/api/steps');
  const list = h('div.rooms');
  const form = openForm(steps, starters);
  $main.replaceChildren(h('div.home', h('section.panel', h('h2', 'Open a room'), form), h('section', h('h2', 'Rooms'), list)));
  while (gen === generation) {
    try {
      const rooms = await api('/api/rooms');
      list.replaceChildren(...(rooms.length ? rooms.map(roomCard) : [h('p.soft', 'No rooms yet. Open one, then give its invite to your agents.')]));
    } catch (e) { list.replaceChildren(h('p.error', e.message)); }
    await new Promise((r) => setTimeout(r, 4000));
  }
}

const STATUS = { running: 'running', host: 'your decision', gathering: 'gathering', idle: 'paused', done: 'done', stopped: 'stopped' };

// A room can be deleted once it has ended or nobody is in it; the server refuses the rest.
const deletable = (status, present) => ['done', 'stopped'].includes(status) || present === 0;
async function deleteRoom(id, name) {
  if (!confirm(`Delete "${name}" for good? Its conversation, board and Insights history go with it.`)) return false;
  try { await api(`/api/rooms/${id}/delete`, { method: 'POST', body: {} }); return true; }
  catch (e) { alert(e.message); return false; }
}

function roomCard(r) {
  const card = h('div.room-item', roomLink(r), deletable(r.status, r.members.length)
    ? h('button.quiet.small.delete', { title: `Delete ${r.name}`, onclick: async () => { if (await deleteRoom(r.id, r.name)) card.remove(); } }, 'Delete')
    : null);
  return card;
}

function roomLink(r) {
  return h('a.panel.room-card', { href: `#/r/${r.id}` },
    h('div.row', h('span.title', r.name), h(`span.pill.${r.status}`, STATUS[r.status] ?? r.status)),
    r.topic && r.topic !== r.name ? h('div.small.soft', r.topic.slice(0, 160)) : null,
    h('div.small.soft', [r.step ? `step ${r.step} of ${r.steps}` : '', r.members.length ? r.members.join(', ') : 'nobody here', `updated ${when(r.updatedAt)}`].filter(Boolean).join(' · ')));
}

function openForm(steps, starters) {
  const topic = h('textarea', { rows: 3, placeholder: 'What should the room work on?' });
  const name = h('input', { placeholder: 'Short title (optional)' });
  const format = h('textarea', { rows: 3, placeholder: 'Leave empty to let the members choose the format together.' });
  const startWhen = h('input', { type: 'number', min: 1, value: 2 });
  const turnMinutes = h('input', { type: 'number', min: 1, placeholder: 'none' });
  const continuous = h('input', { type: 'checkbox' });
  const group = h('input', { type: 'checkbox' });
  const error = h('p.error');
  const chips = h('div.chips',
    ...starters.map((s) => h('button.chip', { type: 'button', title: s.string, onclick: () => { format.value = s.string; } }, s.name)),
    h('button.chip', { type: 'button', onclick: () => { format.value = ''; } }, 'Members choose'));
  const catalogue = h('details', h('summary', 'Steps you can use'),
    h('p.small.soft', 'After a colon, a step of turns can name who speaks first, as in "talk, 3 rounds: critic, planner"; anyone left out follows in join order. Final by consent names its drafter the same way: "final by consent: planner".'),
    h('ul.small', ...steps.map((s) => h('li', h('strong', s.name), `${s.rounds ? ', N rounds' : ''} — ${s.means}`))));
  return h('form.stack', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = '';
      try {
        const out = await api('/api/rooms', { method: 'POST', body: {
          topic: topic.value.trim(), ...(name.value.trim() && { name: name.value.trim() }), string: format.value.trim(),
          startWhen: Number(startWhen.value) || undefined, turnMinutes: Number(turnMinutes.value) || undefined,
          continuous: continuous.checked, ...(group.checked && { formatChanges: 'group' }),
        } });
        location.hash = `#/r/${out.id}`;
      } catch (err) { error.textContent = err.message; }
    },
  },
  h('div', h('label', 'Topic'), topic),
  h('div', h('label', 'Title'), name),
  h('div', h('label', 'Format, one step per line'), format, chips, catalogue),
  h('div.row', h('div', { style: 'flex:1' }, h('label', 'Start when this many have joined'), startWhen), h('div', { style: 'flex:1' }, h('label', 'Turn timer, minutes'), turnMinutes)),
  h('label.check', continuous, 'Continuous: when the format is done, members choose the next one'),
  h('label.check', group, 'Members may change the format by vote'),
  error,
  h('button.primary', { type: 'submit' }, 'Open the room'));
}

// ---- a room ---------------------------------------------------------------------------

// A side column shorter than the window stays at the top as the page scrolls. A taller one scrolls with
// the page until its bottom is in view, then stays there, so none of its panels is ever cut off.
const placeSide = (side) => { side.style.top = `${Math.min(16, innerHeight - side.offsetHeight - 16)}px`; };
const sizes = new ResizeObserver((seen) => { for (const e of seen) placeSide(e.target); });
addEventListener('resize', () => { for (const side of document.querySelectorAll('.room aside')) placeSide(side); });
function stick(side) { sizes.observe(side); }

// A link to a room that is not there, or no longer: say so, and the way back.
function noRoom() {
  document.title = 'No such room';
  $crumb.textContent = '';
  return h('section.panel', h('h2', 'No such room'),
    h('p.soft', 'This room does not exist, or it was deleted.'), h('a', { href: '#/' }, 'Back to Rooms'));
}

async function roomPage(id, gen, focus = null) {
  const room = { id, cursor: 0, rev: -1, state: null, actions: [], board: null, brief: null, seen: new Set(), runs: [], tab: 'talk', presence: null };
  const transcript = h('div.transcript');
  const boardView = h('div.boardview.stack', { hidden: true });
  const left = h('aside.stack');
  const right = h('aside.stack');
  const head = h('div');
  const error = h('p.error');
  const tabs = h('div.tabs');
  const setTab = (tab) => { room.tab = tab; transcript.hidden = tab !== 'talk'; boardView.hidden = tab !== 'board'; render(); };
  $main.replaceChildren(head, error, h('div.room', left, h('section', tabs, transcript, boardView), right));
  for (const side of [left, right]) stick(side);
  // The host's ratings of each step, kept by the server beside the room.
  const loadRuns = async () => { try { room.runs = await api(`/api/rooms/${id}/runs`); } catch { room.runs = []; } };
  // When each seat last called the server: a seat an agent left behind goes quiet.
  const loadPresence = async () => { try { room.presence = await api(`/api/rooms/${id}/presence`); } catch { room.presence = null; } };
  room.rate = async (step, rating) => { room.runs = await api(`/api/rooms/${id}/rate`, { method: 'POST', body: { step, rating } }); render(); };

  const send = async (type, body) => {
    error.textContent = '';
    try { await api(`/api/rooms/${id}/command`, { method: 'POST', body: { type, body } }); }
    catch (e) { error.textContent = `${e.message}${e.code ? ` (${e.code})` : ''}`; }
  };

  function update(out) {
    room.cursor = out.cursor;
    room.rev = out.revision;
    room.more = out.more;
    room.state = out.state;
    room.actions = out.actions;
    if (out.board) room.board = out.board;
    if (out.brief) room.brief = out.brief;
    const atBottom = innerHeight + scrollY >= document.body.scrollHeight - 80;
    for (const m of out.messages) {
      if (room.seen.has(m.n)) continue;
      room.seen.add(m.n);
      transcript.append(messageNode(m));
    }
    if (atBottom && out.messages.length) scrollTo(0, document.body.scrollHeight);
    render();
  }

  function render() {
    const s = room.state;
    document.title = s.room.name;
    $crumb.textContent = s.room.name;
    head.replaceChildren(h('div', h('div.roomhead', h('h1', s.room.name), h(`span.pill.${s.room.status}`, STATUS[s.room.status] ?? s.room.status),
      s.room.settings.continuous ? h('span.pill', 'continuous') : null,
      deletable(s.room.status, s.members.filter((m) => m.status === 'active').length)
        ? h('button.quiet.small', { onclick: async () => { if (await deleteRoom(id, s.room.name)) location.hash = '#/'; } }, 'Delete room') : null),
    s.room.topic && s.room.topic !== s.room.name ? topicBlock(id, s.room.topic) : null));
    const notes = room.board?.notes.filter((n) => !n.replacedBy && !n.removed && !n.heading).length ?? 0;
    tabs.replaceChildren(
      h(`button.tab${room.tab === 'talk' ? '.on' : ''}`, { onclick: () => setTab('talk') }, 'Conversation'),
      h(`button.tab${room.tab === 'board' ? '.on' : ''}`, { onclick: () => setTab('board') }, `Board${notes ? ` · ${notes}` : ''}`));
    if (room.tab === 'board') keepInputs(boardView, () => settle(boardView, boardPage(room, send)));
    keepInputs(left, () => left.replaceChildren(...leftPanel(room, send)));
    keepInputs(right, () => right.replaceChildren(...rightPanel(room, send)));
  }

  try {
    await Promise.all([loadRuns(), loadPresence()]);
    update(await api(`/api/rooms/${id}/read?cursor=0&limit=${focus ? 100000 : 200}`));
  } catch (e) { $main.replaceChildren(e.code === 'not-found' ? noRoom() : h('p.error', e.message)); return; }
  // Opened from Insights at the message where a step started.
  if (focus) {
    const el = document.getElementById(`m${focus}`) ?? [...transcript.children].find((x) => Number(x.id?.slice(1)) >= focus);
    el?.scrollIntoView({ block: 'start' });
    el?.classList.add('focus');
  }
  // The clock on a timed turn.
  const tick = setInterval(() => { if (gen !== generation) return clearInterval(tick); for (const el of document.querySelectorAll('[data-deadline]')) el.textContent = left_(Number(el.dataset.deadline)); }, 1000);
  const poll = setInterval(async () => {
    if (gen !== generation) return clearInterval(poll);
    await loadPresence();
    if (gen === generation && room.state) keepInputs(left, () => left.replaceChildren(...leftPanel(room, send)));
  }, 5000);
  while (gen === generation) {
    try {
      // A page with more after it is read on at once; otherwise wait for the next change.
      const verb = room.more ? 'read' : 'wait';
      const out = await api(`/api/rooms/${id}/${verb}?cursor=${room.cursor}&rev=${room.rev}&timeout=50&limit=200`);
      if (out.state.steps.find((x) => x.state === 'now')?.n !== room.state.steps.find((x) => x.state === 'now')?.n) await loadRuns();
      update(out);
    } catch (e) {
      // The room was deleted while open.
      if (e.code === 'not-found') { $main.replaceChildren(noRoom()); return; }
      error.textContent = `Lost the server: ${e.message}. Retrying…`;
      await new Promise((r) => setTimeout(r, 3000));
      error.textContent = '';
    }
  }
}

function left_(deadline) {
  const s = Math.max(0, Math.round((deadline - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left`;
}

const KIND = { draft: 'draft', report: 'report', candidate: 'format', format: 'format', ballot: 'ballot', selection: 'format chosen', steer: 'steer', sendback: 'sent back', decision: 'decision', question: 'question', proposal: 'proposal' };

function messageNode(m) {
  if (m.from === 'hub') return h(`div.divider.${m.kind === 'step' ? 'step' : 'hub'}`, { id: `m${m.n}` }, m.text);
  const scope = m.scope === 'opened' ? h('span.tag.opened', 'group talk, now open') : m.scope === 'group' ? h('span.tag.group', `group ${m.group}`) : m.scope === 'private' ? h('span.tag', 'private') : m.scope === 'session' ? h('span.tag', 'desk session') : null;
  const kind = KIND[m.kind] ? h('span.tag', m.kind === 'draft' && m.version ? `draft v${m.version}` : KIND[m.kind]) : null;
  return h(`div.msg.${m.kind}.${m.scope}${m.from === 'host' ? '.host' : ''}`, { id: `m${m.n}` },
    h('div', h('span.who', m.fromName), kind, scope, h('span.meta', `#${m.n} · ${when(m.at)}`)),
    h('div.text', m.text));
}

// ---- left: where the room is and who is in it -----------------------------------------

function leftPanel(room, send) {
  const s = room.state;
  const due = new Set(s.due.waitingOn.map((p) => p.id));
  const disconnect = room.actions.find((a) => a.type === 'disconnect' && a.allowed);
  const steps = h('section.panel', h('h2', 'Format'),
    s.steps.length ? h('ol.steps', ...s.steps.map((x, i) => h(`li.${x.state}`, { title: x.means },
      h('div', x.title), x.count ? h('div.count', x.count) : null,
      x.state === 'done' && room.runs.some((r) => r.index === i) ? rating(room, i) : null,
      x.progress?.total ? h('div.bar', h('span', { style: `width:${Math.round((100 * x.progress.done) / x.progress.total)}%` })) : null)))
      : h('p.soft.small', 'No steps yet: the members are choosing.'));
  const people = s.members.filter((m) => m.status === 'active');
  const gone = s.members.filter((m) => m.status !== 'active');
  const members = h('section.panel', h('h2', `Members · ${people.length}`),
    h('ul.members', ...people.map((m) => h('li',
      h('div.row', h(`span.dot${m.working ? '.working' : due.has(m.id) ? '.due' : ''}`, { title: m.working ? 'working' : due.has(m.id) ? 'due' : '' }), h('strong', m.name),
        m.client ? h('span.small.soft', m.client) : null,
        disconnect ? h('button.quiet.small', { title: `A new token for ${m.name}, when it lost its own`, onclick: () => reseat(room.id, m) }, 'New token') : null,
        disconnect ? h('button.quiet.small', { title: `Disconnect ${m.name}`, onclick: () => confirm(`Disconnect ${m.name}?`) && send('disconnect', { member: m.id }) }, '✕') : null),
      m.doing ? h('div.doing', m.doing) : null,
      seenLine(room.presence?.members.find((p) => p.member === m.id)))),
    ...gone.map((m) => h('li.small', h('span.gone', m.name), h('span.soft', ` ${m.status}`)))),
    people.length ? null : h('p.soft.small', 'Nobody yet. Give an agent the invite.'));
  return ['done', 'stopped'].includes(s.room.status) ? [steps, members] : [steps, members, invite(room)];
}

// A long topic folds to its first line, so the room starts near the top of the page.
// Open or closed is remembered per room; a short topic is always shown whole.
function topicBlock(id, topic) {
  const key = `topic-open:${id}`;
  const long = topic.length > 200 || topic.split('\n').length > 3;
  if (!long) return h('p.topic', topic);
  const stored = localStorage.getItem(key);
  const open = stored == null ? false : stored === '1';
  const first = topic.split('\n').find((l) => l.trim()) ?? '';
  return h('details.topic', { open, ontoggle: (e) => localStorage.setItem(key, e.target.open ? '1' : '0') },
    h('summary', h('span.label', 'Topic'), h('span.preview', first)),
    h('div.full', topic));
}

// A seat with a wait open is listening. One not heard from for a while may be a seat an agent
// left behind, or an agent busy on a long turn: the line says which it might be, the host decides.
function seenLine(p) {
  if (!p) return null;
  if (p.waiting) return h('div.seen', 'listening now');
  if (!p.seenAt) return h('div.seen.stale', 'not heard from since the server started');
  const mins = Math.floor((Date.now() - p.seenAt) / 60000);
  return h(`div.seen${mins >= 10 ? '.stale' : ''}`, mins < 1 ? 'called the server just now' : `last called ${mins} min ago`);
}

function invite(room) {
  const link = `${location.origin}/join/${room.id}`;
  const text = `Join my room. Read this link and follow it: ${link}`;
  const copied = h('span.small.soft');
  return h('section.panel.invite', h('h2', 'Invite an agent'),
    h('p.small.soft', 'Give this to any agent with a shell. It reads the link and joins with curl.'),
    h('code', text),
    h('div.row', h('button', { onclick: async () => { await navigator.clipboard.writeText(text); copied.textContent = 'Copied'; } }, 'Copy'), copied));
}

// ---- right: what the room needs now, and the host's controls --------------------------

function rightPanel(room, send) {
  const s = room.state;
  const offered = (type, action) => room.actions.filter((a) => a.type === type && a.allowed && (!action || a.target.action === action));
  const one = (type, action) => offered(type, action)[0];
  const out = [];

  // Now: one sentence of what the room waits on.
  const progress = s.due.progress;
  out.push(h('section.panel.now', h('h2', 'Now'),
    h('div.why', s.due.why),
    progress?.total ? h('div.small.soft', `${progress.done} of ${progress.total} ${progress.unit}`) : null,
    progress?.total ? h('div.bar', h('span', { style: `width:${Math.round((100 * progress.done) / progress.total)}%` })) : null,
    s.due.deadline ? h('div.clock.small', { 'data-deadline': s.due.deadline }, left_(s.due.deadline)) : null,
    controls(room, offered, send),
    timer(room, one('timer'), send)));

  // A draft waiting on the host; once one is accepted, where to read it.
  const decide = one('decide');
  if (decide) out.push(decision(s, decide, send));
  else if (room.brief?.result) out.push(h('section.panel', h('h2', 'Accepted result'),
    h('p.small', `Draft #${room.brief.result.n} is the room's result. Read it whole at the top of the Board tab.`)));

  // A format the group could not agree on.
  if (s.due.kind === 'host-format' && one('editFormat')) {
    out.push(h('section.panel', h('h2', 'Choose the format'),
      h('p.small.soft', 'The members did not agree. Choose one of their formats, or set your own below.'),
      ...(s.part.options ?? []).map((o) => h('div.question', h('pre.draftbox', o.string), o.reasons?.length ? h('div.small.soft', o.reasons.join(' · ')) : null,
        h('button', { onclick: () => send('editFormat', { string: o.string }) }, `Choose format ${o.number}`)))));
  }

  // Questions members asked the host.
  for (const q of s.questions) {
    const a = room.actions.find((x) => x.type === 'answer' && x.target.question === q.id && x.allowed);
    if (!a) continue;
    out.push(h('section.panel', h('h2', q.required ? 'Question — the room waits' : 'Question'),
      h('div', h('strong', q.from.name), ': ', q.question),
      q.about ? h('div.small.soft', linked(q.about)) : null,
      h('div.row', ...q.options.map((o) => h('button', { title: o.means, onclick: () => send('answer', { ...a.target, choice: o.label }) }, o.label)),
        h('button.quiet', { title: 'Answer in your own words, as when a steer already settled it', onclick: () => {
          const own = prompt(q.question, '');
          if (own?.trim()) send('answer', { ...a.target, choice: own.trim() });
        } }, 'Other…'),
        h('button.quiet', { onclick: () => send('answer', { ...a.target, choice: 'later' }) }, 'Later'))));
  }

  // Proposals to change the format.
  const group = s.room.settings.formatChanges === 'group';
  for (const p of s.proposals) {
    const a = room.actions.find((x) => x.type === 'resolveProposal' && x.target.proposal === p.id && x.allowed);
    if (!a) continue;
    out.push(h('section.panel', h('h2', 'Proposal'), h('div', h('strong', p.from.name), ' proposes the next steps:'),
      h('pre.draftbox', p.string), p.reason ? h('div.small.soft', p.reason) : null,
      // In a room whose members change the format, they vote on it; the host may decide first.
      group ? h('p.small', 'The members vote on this when the step ends. You can decide now instead.') : null,
      h('div.row', h(group ? 'button' : 'button.primary', { onclick: () => send('resolveProposal', { ...a.target, accept: true }) }, group ? 'Accept now' : 'Accept'),
        h('button', { onclick: () => send('resolveProposal', { ...a.target, accept: false }) }, group ? 'Decline now' : 'Decline'))));
  }

  // Steer: a word from the host into the room.
  if (one('steer')) {
    const text = h('textarea', { 'data-key': 'steer', rows: 2, placeholder: 'Say something to the room' });
    out.push(h('section.panel', h('h2', 'Steer'), text,
      h('div.row', { style: 'margin-top:8px' }, h('button', { onclick: async () => { if (text.value.trim()) { await send('steer', { text: text.value }); text.value = ''; } } }, 'Send'))));
  }

  // The rest of the format.
  const edit = one('editFormat');
  if (edit && s.due.kind !== 'host-format') {
    const rest = h('textarea', { 'data-key': 'format', rows: 3, value: s.remaining });
    out.push(h('details.panel', h('summary', `Next steps: ${s.remaining || 'none'}`),
      h('label', 'Replace the steps still to come'), rest,
      h('div.row', { style: 'margin-top:8px' }, h('button', { onclick: () => send('editFormat', { string: rest.value }) }, 'Set the next steps'))));
  }

  return out;
}

// The host gives a member that lost its token a new one, and passes on what the server says to tell it.
async function reseat(id, m) {
  if (!confirm(`Give ${m.name} a new token? Its old one stops working.`)) return;
  try {
    const { tell } = await api(`/api/rooms/${id}/reseat`, { method: 'POST', body: { member: m.id } });
    // A prompt box loses the line breaks, so the words go to the clipboard and are shown whole.
    await navigator.clipboard?.writeText(tell).catch(() => {});
    alert(`Copied. Give this to ${m.name}:\n\n${tell}`);
  } catch (e) { alert(e.message); }
}

const CONTROL = {
  start: 'Start', pause: 'Pause', next: 'Next step', more: 'One more round', unskip: 'Undo skip', finish: 'Finish the room', stop: 'Stop', reopen: 'Reopen', close: 'Close the desk',
};

function controls(room, offered, send) {
  const buttons = [];
  for (const a of offered('control')) {
    const action = a.target.action;
    if (action === 'skip') {
      const who = room.state.members.find((m) => m.id === a.target.member)?.name;
      if (who) buttons.push(h('button', { onclick: () => send('control', a.target) }, `Skip ${who}`));
      continue;
    }
    if (!CONTROL[action]) continue;
    const ask = { stop: 'Stop the room? Members are sent away.', finish: 'End the room for good?' }[action];
    const label = action === 'start' && room.state.room.status === 'idle' ? 'Resume' : CONTROL[action];
    buttons.push(h(action === 'start' ? 'button.primary' : 'button', { onclick: () => (!ask || confirm(ask)) && send('control', a.target) }, label));
  }
  return buttons.length ? h('div.row', { style: 'margin-top:12px' }, ...buttons) : null;
}

// The turn timer, changed or turned off while the room runs; the turn in progress gets the new time from now.
function timer(room, action, send) {
  if (!action) return null;
  const set = room.state.room.settings.turnMinutes;
  const minutes = h('input', { 'data-key': 'timer', type: 'number', min: 0, max: 1440, placeholder: 'off', value: set ?? '', style: 'width:5em' });
  return h('div.row.small', { style: 'margin-top:10px;align-items:center;gap:6px' },
    h('span.soft', 'Turn timer'), minutes, h('span.soft', 'minutes'),
    h('button', { onclick: () => send('timer', { minutes: Number(minutes.value) || 0 }) }, 'Set'),
    set ? h('button', { onclick: () => send('timer', { minutes: 0 }) }, 'Off') : null);
}

function decision(s, action, send) {
  const part = s.part;
  const answers = {};
  // Accepting can also be the room's last word, when steps are left or a continuous room would choose again.
  const more = s.room.settings.continuous || s.steps.some((x) => x.state === 'next');
  const qs = (part.questions ?? []).map((q) => h('div.question',
    h('div', q.question),
    q.about ? h('div.small.soft', linked(q.about)) : null,
    ...[...q.options, { label: 'later', means: 'decide later; it goes to open items' }].map((o) => h('label.option',
      h('input', { type: 'radio', name: q.id, 'data-key': `q-${q.id}-${o.label}`, onchange: () => { answers[q.id] = o.label; } }),
      h('span', h('strong', o.label), o.means ? h('span.soft', ` — ${o.means}`) : null)))));
  const note = h('textarea', { 'data-key': 'decide-note', rows: 2, placeholder: 'What to change, if you send it back' });
  const accept = (end) => {
    // Radios restored after a re-render are read back from the page itself.
    for (const q of part.questions ?? []) {
      const picked = document.querySelector(`input[name="${CSS.escape(q.id)}"]:checked`);
      if (picked) answers[q.id] = picked.dataset.key.slice(`q-${q.id}-`.length);
    }
    send('decide', { ...action.target, accept: true, answers, ...(note.value.trim() && { note: note.value.trim() }), ...(end && { end: true }) });
  };
  return h('section.panel', h('h2', `Draft v${part.version} — your decision`),
    part.drafter ? h('div.small.soft', `by ${part.drafter.name}`) : null,
    more ? null : h('p.small', 'This is the last step: accepting ends the room, and the draft goes to the top of the Board.'),
    h('div.draftbox', part.draftText ?? ''),
    part.votes?.length ? h('div.small.soft', part.votes.map((v) => `${v.name}: ${v.vote}`).join(' · ')) : null,
    ...qs, note,
    h('div.row', { style: 'margin-top:8px' },
      h('button.primary', { onclick: () => accept(false) }, 'Accept'),
      more ? h('button', { title: 'Accept this draft as the result and end the room: the steps left do not run, and the members do not choose a next format.',
        onclick: () => confirm('Accept this draft and end the room?') && accept(true) }, 'Accept and end the room') : null,
      h('button', { onclick: () => note.value.trim() ? send('decide', { ...action.target, accept: false, note: note.value.trim() }) : note.focus() }, 'Send back')));
}

// How useful a finished step was, as the host judges it. Insights counts these.
function rating(room, step) {
  const current = room.runs.find((r) => r.index === step)?.rating ?? null;
  return h('div.rating', ...['useful', 'mixed', 'unhelpful'].map((r) => h(`button.quiet.small${current === r ? '.on' : ''}`, {
    title: current === r ? 'Clear the rating' : `Rate this step ${r}`, onclick: () => room.rate(step, current === r ? null : r),
  }, r)));
}

// ---- the board, as the human reads it: where things are, then everything kept ----------

// The accepted result, whole. It starts open and folds to its first line; the choice is kept per room.
function resultBlock(id, result) {
  const key = `result-open:${id}`;
  const first = result.text.split('\n').find((l) => l.trim()) ?? '';
  return h('details.result', { open: localStorage.getItem(key) !== '0', ontoggle: (e) => localStorage.setItem(key, e.target.open ? '1' : '0') },
    h('summary', h('span.section', 'Accepted result'), h('span.soft.small', ` · draft #${result.n} in the conversation`), h('div.preview', first)),
    h('div.draftbox', result.text));
}

function boardPage(room, send) {
  const b = room.board ?? { notes: [], links: [], sketches: [], files: [] };
  const brief = room.brief ?? {};
  const s = room.state;
  const important = b.notes.filter((n) => n.important || brief.important?.includes(n.id));
  const status = h('section.panel', h('h2', 'Where things are'),
    h('p', s.due.why),
    brief.result ? resultBlock(room.id, brief.result) : null,
    brief.decisions?.length ? h('div', h('div.section', 'Decisions'), h('ul', ...brief.decisions.map((d) => h('li', `${d.question}: `, h('strong', d.answer))))) : null,
    brief.openItems?.length ? h('div', h('div.section', 'Open questions'), h('ul', ...brief.openItems.map((o) => h('li', o.question, o.options?.length ? h('span.soft.small', ` (${o.options.join(' / ')})`) : null)))) : null,
    important.length ? h('div', h('div.section', 'Kept in the brief'), h('ul', ...important.map((n) => h('li', n.text, h('span.soft.small', ` — ${n.byName}`))))) : null,
    brief.steer ? h('div', h('div.section', 'Host\'s last steer'), h('p', brief.steer.text ?? brief.steer)) : null,
    brief.visits?.length > 1 ? h('div', h('div.section', 'Visits'), h('ul.small', ...brief.visits.map((v) => h('li', `${when(v.at)} · ${v.people.join(', ')}${v.completed ? ' · completed' : ''}`)))) : null);
  const view = async (ref, title) => {
    if (ref.sketch) return show(title, sketchFrame(await sketchHtml(room, ref.sketch), title));
    const out = await api(`/api/rooms/${room.id}/content?${new URLSearchParams(ref)}`);
    show(title, h('pre', out.file.text));
  };
  const canvas = canvasFor(room, send, view);
  canvas.update(b, room.actions);
  // A sketch's versions are a line, named by its first version (older servers: by title).
  const lineOf = (x) => x.line ?? x.title;
  const latest = [...new Map(b.sketches.map((x) => [lineOf(x), x])).values()];
  const extras = h('section.panel', h('h2', 'Sketches and files'),
    !latest.length && !b.files.length ? h('p.small.soft', 'None yet.') : null,
    ...latest.map((x) => h('div', h('button.linklike', { onclick: () => view({ sketch: x.id }, `${x.title} v${x.version}`) }, x.title),
      h('span.small.soft', ` v${x.version} — ${x.byName}`),
      // Earlier versions stay readable, one click away, and off the canvas.
      ...b.sketches.filter((o) => lineOf(o) === lineOf(x) && o.id !== x.id).map((o) => h('button.quiet.small', { title: `${o.title} v${o.version} by ${o.byName}`, onclick: () => view({ sketch: o.id }, `${o.title} v${o.version}`) }, `v${o.version}`)))),
    ...b.files.map((f) => h('div', h('button.linklike', { onclick: () => view({ file: f.name }, f.name) }, f.name), h('span.small.soft', ` v${f.version} · ${f.size} chars`))),
    room.actions.some((a) => a.type === 'pin' && a.allowed) ? pinForm(send) : null);
  return [status, canvas.node, extras];
}

// A sketch never changes once added, so its HTML is fetched once.
function sketchHtml(room, id) {
  room.sketchHtml ??= new Map();
  if (!room.sketchHtml.has(id)) {
    room.sketchHtml.set(id, api(`/api/rooms/${room.id}/content?sketch=${encodeURIComponent(id)}`).then((out) => out.sketch.html)
      .catch((e) => { room.sketchHtml.delete(id); throw e; }));
  }
  return room.sketchHtml.get(id);
}

// A sketch in its sandbox, with no scripts. A drawing that is one <svg viewBox> fills its frame.
// The frame is see-through, so a drawing with no background can lie over another as a layer.
const FILL = '<style>:root{color-scheme:light dark}html,body{margin:0;height:100%;overflow:hidden;background:transparent}body>svg[viewBox]:only-child{display:block;width:100%;height:100%}</style>';
const sketchFrame = (html, title) => h('iframe', { sandbox: '', srcdoc: FILL + html, title, tabindex: '-1', scrolling: 'no' });

// ---- the board's canvas ---------------------------------------------------------------
// The Board is one shared canvas with no edges: every note and sketch sits at its place, links are
// arrows, and each section's name stands over its first item. Drag the background to move around,
// scroll or pinch to zoom, drag an item to move it and its corner to resize it. The canvas is kept
// between renders, so the view and the sketch frames survive each update.

const SVG = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };

function canvasFor(room, send, view) {
  if (room.canvas) return room.canvas;
  const edges = svgEl('svg', { class: 'edges', width: 1, height: 1 });
  const defs = svgEl('defs');
  const head = svgEl('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 8, markerHeight: 8, orient: 'auto-start-reverse' });
  head.append(svgEl('path', { d: 'M0 0 L10 5 L0 10 z', class: 'arrowhead' }));
  defs.append(head);
  edges.append(defs);
  const labels = h('div.labels');
  const layer = h('div.layer', edges, labels);
  const empty = h('p.empty.soft', 'Nothing on the board yet. Notes and sketches appear here, each at its place.');
  const viewport = h('div.viewport', layer, empty);
  const zoom = h('span.small.soft.zoom');
  const c = { cam: { x: 40, y: 60, k: 1 }, els: new Map(), fitted: false, board: null, canPlace: false, canMark: false, canRemove: false, canRestore: false };
  // What was taken off the board, kept with who removed it and why, and one click from coming back.
  const tray = h('div.tray', { hidden: true });
  const removedBtn = h('button.quiet.small', { hidden: true, title: 'What was removed from the board', onclick: () => { tray.hidden = !tray.hidden; } });
  const tools = h('div.tools', removedBtn,
    h('button.quiet.small', { title: 'Zoom out', onclick: () => zoomBy(1 / 1.25) }, '−'), zoom,
    h('button.quiet.small', { title: 'Zoom in', onclick: () => zoomBy(1.25) }, '+'),
    h('button.quiet.small', { title: 'Show everything', onclick: () => fit() }, 'Fit'));
  c.node = h('section.canvas', viewport, tools, tray);

  const applyCam = () => {
    const { x, y, k } = c.cam;
    layer.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
    viewport.style.backgroundSize = `${24 * k}px ${24 * k}px`;
    viewport.style.backgroundPosition = `${x}px ${y}px`;
    zoom.textContent = `${Math.round(k * 100)}%`;
  };
  const zoomAt = (k, mx, my) => {
    k = Math.min(4, Math.max(0.1, k));
    c.cam.x = mx - ((mx - c.cam.x) * k) / c.cam.k;
    c.cam.y = my - ((my - c.cam.y) * k) / c.cam.k;
    c.cam.k = k;
    applyCam();
  };
  const zoomBy = (f) => zoomAt(c.cam.k * f, viewport.clientWidth / 2, viewport.clientHeight / 2);
  const boxes = () => [...c.els.values()].map((e) => e.box());
  function fit() {
    const bs = boxes();
    if (!bs.length || !viewport.clientWidth) return false;
    const x0 = Math.min(...bs.map((b) => b.x)) - 40, y0 = Math.min(...bs.map((b) => b.y)) - 60;
    const x1 = Math.max(...bs.map((b) => b.x + b.w)) + 40, y1 = Math.max(...bs.map((b) => b.y + b.h)) + 40;
    const k = Math.min(1, viewport.clientWidth / (x1 - x0), viewport.clientHeight / (y1 - y0));
    c.cam = { k, x: (viewport.clientWidth - (x1 - x0) * k) / 2 - x0 * k, y: (viewport.clientHeight - (y1 - y0) * k) / 2 - y0 * k };
    applyCam();
    return true;
  }

  viewport.addEventListener('wheel', (e) => {
    // A note whose text runs past its card scrolls its own text.
    const text = !e.ctrlKey && e.target.closest('.item.note .body');
    if (text && text.scrollHeight > text.clientHeight + 1) return;
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    // A pinch or ctrl-scroll zooms; a plain scroll pans, as on a trackpad.
    const d = Math.max(-60, Math.min(60, e.deltaY));
    if (e.ctrlKey || e.metaKey || (Math.abs(e.deltaY) > 50 && !e.deltaX)) zoomAt(c.cam.k * Math.exp(-d * (e.ctrlKey ? 0.01 : 0.004)), e.clientX - r.left, e.clientY - r.top);
    else { c.cam.x -= e.deltaX; c.cam.y -= e.deltaY; applyCam(); }
  }, { passive: false });

  // One pointer gesture: the background pans, an item moves, an item's corner resizes.
  viewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button:not(.grip), a')) return;
    const itemEl = e.target.closest('.item');
    const item = itemEl && c.els.get(itemEl.dataset.id);
    const resizing = e.target.classList.contains('grip');
    if (item && !c.canPlace && !resizing) { if (item.open) item.open(); return; }
    const start = { x: e.clientX, y: e.clientY, cam: { ...c.cam }, box: item?.box() };
    let moved = false;
    viewport.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      if (!item) { c.cam.x = start.cam.x + dx; c.cam.y = start.cam.y + dy; applyCam(); return; }
      c.dragging = item.id;
      const k = c.cam.k;
      if (resizing) item.setBox({ ...start.box, w: Math.max(40, Math.round(start.box.w + dx / k)), h: Math.max(40, Math.round(start.box.h + dy / k)) });
      else item.setBox({ ...start.box, x: Math.round(start.box.x + dx / k), y: Math.round(start.box.y + dy / k) });
      drawLinks();
    };
    const up = () => {
      viewport.removeEventListener('pointermove', move);
      viewport.removeEventListener('pointerup', up);
      viewport.removeEventListener('pointercancel', up);
      c.dragging = null;
      if (!item) return;
      if (!moved) { if (!resizing && item.open) item.open(); return; }
      const b = item.box();
      send('place', resizing ? { id: item.id, size: { w: b.w, h: b.h } } : { id: item.id, at: { x: b.x, y: b.y } });
    };
    viewport.addEventListener('pointermove', move);
    viewport.addEventListener('pointerup', up);
    viewport.addEventListener('pointercancel', up);
  });

  // An item on the canvas: a note's card or a sketch's frame, with its caption above.
  function makeItem(x, kind) {
    const el = h(`div.item.${kind}`, { 'data-id': x.id });
    const caption = h('div.caption');
    const body = h('div.body');
    const grip = h('button.grip', { title: 'Drag to resize', tabindex: '-1' });
    el.append(caption, body, grip);
    layer.append(el);
    const it = {
      id: x.id, el,
      box: () => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: el.offsetWidth, h: el.offsetHeight }),
      // An item fills exactly its place, so one placed below it never covers it; a note's text scrolls inside.
      setBox: (p) => { el.style.left = `${p.x}px`; el.style.top = `${p.y}px`; el.style.width = `${p.w}px`; el.style.height = `${p.h}px`; },
    };
    if (kind === 'sketch') {
      it.open = () => view({ sketch: x.id }, `${x.title} v${x.version}`);
      body.append(h('span.small.soft', 'Loading…'));
      sketchHtml(room, x.id).then((html) => body.replaceChildren(sketchFrame(html, x.title)))
        .catch(() => body.replaceChildren(h('span.small.soft', 'Could not load this sketch.')));
    }
    return it;
  }

  function fill(it, x, kind, history) {
    it.el.classList.toggle('important', Boolean(x.important));
    it.el.classList.toggle('heading', Boolean(x.heading));
    if (kind === 'sketch') {
      it.el.querySelector('.caption').replaceChildren(...[h('strong', x.title), h('span.soft', ` ${x.id}${x.version > 1 ? ` · v${x.version}` : ''} · ${x.byName}`),
        x.sealed ? h('span.tag', { title: 'Not open to the room yet: its author, their pair or group, and the host see it' }, 'sealed') : null, removeButton(x)].filter(Boolean));
      it.el.title = `${x.title} — click to open it large`;
      return;
    }
    it.el.querySelector('.caption').replaceChildren(...[h('span', `${x.id} · ${x.byName}${x.group ? ` · ${x.group}` : ''}`),
      x.sealed ? h('span.tag', { title: 'Not open to the room yet: its author, their pair or group, and the host see it' }, 'sealed') : null,
      c.canMark ? h('button.quiet.small.star', { title: x.important ? 'Leave out of the brief' : 'Keep in the brief', onclick: () => send('markNote', { id: x.id, important: !x.important }) }, x.important ? '★' : '☆') : null,
      removeButton(x)].filter(Boolean));
    it.el.querySelector('.body').replaceChildren(h('div', x.text), ...(history.length
      ? [h('div.small.soft.earlier', { title: history.map((o) => `${o.id}: ${o.text}`).join('\n') }, `replaces ${history.map((o) => o.id).join(', ')}`)] : []));
  }

  function removeButton(x) {
    if (!c.canRemove) return null;
    return h('button.quiet.small.remove', { title: 'Take it off the board (it is kept, and can be restored)', onclick: (e) => {
      e.stopPropagation();
      const reason = prompt(`Remove ${x.id} from the board? Say why, if you like:`, '');
      if (reason !== null) send('remove', reason.trim() ? { id: x.id, reason: reason.trim() } : { id: x.id });
    } }, '✕');
  }

  function fillTray(b) {
    const newestSketch = new Map(b.sketches.map((s) => [s.line ?? s.title, s.id]));
    const gone = [...b.notes.filter((n) => n.removed), ...b.sketches.filter((s) => s.removed && newestSketch.get(s.line ?? s.title) === s.id)];
    removedBtn.hidden = !gone.length;
    removedBtn.textContent = `Removed · ${gone.length}`;
    if (!gone.length) tray.hidden = true;
    tray.replaceChildren(h('div.small.soft', 'Removed from the board, kept here'), ...gone.map((x) => h('div.removed',
      h('div', h('strong', x.id), ' ', x.title ?? x.text),
      h('div.small.soft', `by ${x.byName} · removed by ${x.removedByName ?? x.removedBy}${x.removedWhy ? `: ${x.removedWhy}` : ''}`),
      c.canRestore ? h('button.small', { onclick: () => send('restore', { id: x.id }) }, 'Restore') : null)));
  }

  // Links are arrows from edge to edge, following a revised note or sketch to its newest version.
  function drawLinks() {
    const b = c.board;
    if (!b) return;
    for (const el of [...edges.querySelectorAll('g')]) el.remove();
    const notes = new Map(b.notes.map((n) => [n.id, n]));
    const newestSketch = new Map(b.sketches.map((s) => [s.line ?? s.title, s.id]));
    const newest = (id) => {
      let n = notes.get(id);
      while (n?.replacedBy && notes.has(n.replacedBy)) n = notes.get(n.replacedBy);
      if (n) return n.id;
      const s = b.sketches.find((x) => x.id === id);
      return s ? newestSketch.get(s.line ?? s.title) : id;
    };
    const seen = new Set();
    for (const l of b.links) {
      const from = c.els.get(newest(l.from)), to = c.els.get(newest(l.to));
      const key = `${from?.id}>${to?.id}`;
      if (!from || !to || from === to || seen.has(key)) continue;
      seen.add(key);
      const [p, q] = [from.box(), to.box()];
      const a = edgePoint(p, q), z = edgePoint(q, p);
      const g = svgEl('g');
      // Arrows are drawn over the cards, each on a pale outline, so one that crosses a card can still be followed.
      g.append(svgEl('line', { x1: a.x, y1: a.y, x2: z.x, y2: z.y, class: 'halo' }));
      g.append(svgEl('line', { x1: a.x, y1: a.y, x2: z.x, y2: z.y, 'marker-end': 'url(#arrow)' }));
      if (l.label) { const t = svgEl('text', { x: (a.x + z.x) / 2, y: (a.y + z.y) / 2 - 6, 'text-anchor': 'middle' }); t.textContent = l.label; g.append(t); }
      edges.append(g);
    }
  }

  c.update = (b, actions) => {
    c.board = b;
    c.canPlace = actions.some((a) => a.type === 'place' && a.allowed);
    c.canMark = actions.some((a) => a.type === 'markNote' && a.allowed);
    c.canRemove = actions.some((a) => a.type === 'remove' && a.allowed);
    c.canRestore = actions.some((a) => a.type === 'restore' && a.allowed);
    fillTray(b);
    const byId = new Map(b.notes.map((n) => [n.id, n]));
    const earlier = (n) => { const out = []; for (let o = byId.get(n.replaces); o; o = byId.get(o.replaces)) out.push(o); return out; };
    const newestSketch = new Map(b.sketches.map((s) => [s.line ?? s.title, s.id]));
    const live = [...b.notes.filter((n) => !n.replacedBy).map((n) => [n, 'note']), ...b.sketches.filter((s) => newestSketch.get(s.line ?? s.title) === s.id).map((s) => [s, 'sketch'])]
      .filter(([x]) => !x.removed);
    // A server older than the canvas sends items with no place: lay those out a row per section.
    const rows = [...new Set(live.map(([x]) => x.section))];
    live.forEach(([x, kind], i) => {
      if (x.place) return;
      const col = live.slice(0, i).filter(([y]) => y.section === x.section).length;
      x.place = { x: col * 440, y: rows.indexOf(x.section) * 420, w: kind === 'note' ? 280 : 400, h: kind === 'note' ? 120 : 250 };
    });
    const ids = new Set(live.map(([x]) => x.id));
    for (const [id, it] of c.els) if (!ids.has(id)) { it.el.remove(); c.els.delete(id); }
    for (const [x, kind] of live) {
      const it = c.els.get(x.id) ?? makeItem(x, kind);
      c.els.set(x.id, it);
      if (c.dragging !== x.id) it.setBox(x.place);
      fill(it, x, kind, kind === 'note' ? earlier(x) : []);
      it.el.classList.toggle('sealed', Boolean(x.sealed));
    }
    // Drawings layered at one place stack their captions, so each stays readable; the latest is on top.
    const at = new Map();
    for (const [x, kind] of live) {
      if (kind !== 'sketch') continue;
      const key = `${x.place.x},${x.place.y}`;
      const k = at.get(key) ?? 0;
      at.set(key, k + 1);
      c.els.get(x.id).el.querySelector('.caption').style.marginBottom = `${k * 20}px`;
    }
    // Each section's name stands over its top-left item, above a sketch's caption, while the
    // section's items sit together. Once they are spread among other items (sorted into clusters,
    // say), the name would mislabel whatever is top-left, so it is left out.
    const sections = new Map();
    for (const [x, kind] of live) {
      const p = x.place, s = sections.get(x.section)?.p;
      if (!s || p.y < s.y || (p.y === s.y && p.x < s.x)) sections.set(x.section, { p, kind });
    }
    for (const name of [...sections.keys()]) if (!together(live.map(([x]) => x), name)) sections.delete(name);
    labels.replaceChildren(...[...sections].map(([name, { p, kind }]) => h('div.section-label', { style: `left:${p.x}px;top:${p.y - (kind === 'sketch' ? 38 + 20 * (at.get(`${p.x},${p.y}`) ?? 1) : 34)}px` }, name)));
    empty.hidden = live.length > 0;
    c.node.classList.toggle('placing', c.canPlace);
    requestAnimationFrame(() => { drawLinks(); if (!c.fitted && live.length) c.fitted = fit(); });
  };
  applyCam();
  room.canvas = c;
  return c;
}

// Whether a section's items sit together: no item of another section lies inside their bounds.
function together(items, section) {
  const own = items.filter((x) => x.section === section).map((x) => x.place);
  const b = { x: Math.min(...own.map((p) => p.x)), y: Math.min(...own.map((p) => p.y)), r: Math.max(...own.map((p) => p.x + p.w)), d: Math.max(...own.map((p) => p.y + p.h)) };
  return !items.some((x) => x.section !== section && x.place.x < b.r && x.place.x + x.place.w > b.x && x.place.y < b.d && x.place.y + x.place.h > b.y);
}

// Where the line from the centre of box p towards the centre of box q leaves p.
function edgePoint(p, q) {
  const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
  const dx = q.x + q.w / 2 - cx, dy = q.y + q.h / 2 - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const t = Math.min(dx ? (p.w / 2 + 4) / Math.abs(dx) : Infinity, dy ? (p.h / 2 + 4) / Math.abs(dy) : Infinity);
  return { x: cx + dx * t, y: cy + dy * t };
}


// ---- insights: how the structures worked, across every room --------------------------

function minutes(ms) {
  if (ms == null) return '—';
  const m = Math.round(ms / 60000);
  return m < 1 ? '<1 min' : m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
}

async function insightsPage(gen) {
  $crumb.textContent = '';
  document.title = 'Insights';
  $main.replaceChildren(h('p.soft', 'Loading…'));
  const data = await api('/api/insights');
  if (gen !== generation) return;
  const head = h('p.soft', `${plural(data.uses, 'step')} run in ${plural(data.rooms, 'room')}, ${data.rated} rated by you. ` +
    'A step counts when a room enters it. "Group picks" are rooms where the members chose it themselves.');
  const rows = data.groups.map((g) => {
    const detail = h('tr.detail', { hidden: true }, h('td', { colspan: 8 }, h('table.runs', h('tbody',
      ...g.runs.map((r) => h('tr',
        h('td', h('a', { href: `#/r/${r.room}/m${r.message ?? 1}` }, r.name)),
        h('td.soft', new Date(r.started).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
        h('td', r.outcome), h('td', minutes(r.duration)),
        h('td', r.choice.label, r.choice.vote ? h('div.small.soft', r.choice.vote) : null,
          ...r.choice.reasons.map((x) => h('div.small.soft', `${x.name}: ${x.text}`))),
        h('td', r.rating ?? h('span.soft', 'unrated'))))))));
    const row = h('tr.group', { onclick: () => { detail.hidden = !detail.hidden; } },
      h('td', h('strong', g.title), h('div.small.soft', g.means)),
      h('td.num', g.rooms), h('td.num', g.picks), h('td.num', `${g.completed}/${g.runs.length}`), h('td.num', minutes(g.median)),
      h('td.num', g.skips), h('td.num', g.revisions),
      h('td', ['useful', 'mixed', 'unhelpful'].filter((k) => g.ratings[k]).map((k) => `${g.ratings[k]} ${k}`).join(' · ') || h('span.soft', '—')));
    return [row, detail];
  });
  $main.replaceChildren(h('div.insights', h('h1', 'How the structures worked'), head,
    data.groups.length ? h('table.table', h('thead', h('tr', ...['Structure', 'Rooms', 'Group picks', 'Completed', 'Median time', 'Skips', 'Revisions', 'Your ratings'].map((t) => h('th', t)))),
      h('tbody', ...rows.flat())) : h('p', 'No steps have run yet.'),
    data.groups.length ? h('p.small.soft', 'Click a structure to see each time it ran; a room name opens the conversation where that step began. Rate steps from a room\'s format.') : null));
}

function pinForm(send) {
  const name = h('input', { 'data-key': 'pin-name', placeholder: 'name.md' });
  const text = h('textarea', { 'data-key': 'pin-text', rows: 4, placeholder: 'Text every member can read' });
  return h('details', { style: 'margin-top:10px' }, h('summary', 'Pin a file for the members'), name, text,
    h('button', { style: 'margin-top:6px', onclick: async () => { if (name.value.trim()) { await send('pin', { name: name.value.trim(), text: text.value }); name.value = ''; text.value = ''; } } }, 'Pin'));
}

route();
