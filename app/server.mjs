// The room server: HTTP around the room service. Browsers get JSON and the web page;
// agents get the same reads as plain text. Open by default on loopback: whoever can reach
// it is the host. --secure asks the host for a sign-in link's cookie.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { STEPS, STARTERS, Refusal } from '../src/index.mjs';
import { openStore, secret } from './store.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

const readKey = (file) => { try { return readFileSync(file, 'utf8').trim().match(/^host_[\w-]+$/)?.[0] ?? null; } catch { return null; } };
import { roomService } from './rooms.mjs';
import { agentText, invitation, hostGuide, tokenFile } from './agent-text.mjs';
import { boardPage, pictures } from './picture.mjs';

const WEB = new URL('./web/', import.meta.url);
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const LIMIT = 256 * 1024;

// tailnet: { ip, names } to answer on a Tailscale address too; the host is then anyone on the tailnet, unless secure.
// now: the clock, for tests.
// onChange hears of every change to every room, after it is stored (see roomService).
// The returned host API lets the same process open rooms, act as host and read them.
// hostFile: a file to keep the host's sign-in key in, so a --secure server that restarts keeps its
// sign-in link and the host stays signed in; without it, or with newHostLink, each start makes a new one.
// A write sent again with its key: where the first one is now, so the member neither loses it nor posts it twice.
function repeated(room, item) {
  const name = (id) => room.members.find((m) => m.id === id)?.name ?? id;
  const newer = item.replacedBy ?? (item.line && room.board.sketches.findLast((s) => s.line === item.line && s.id !== item.id && s.version > item.version)?.id);
  const now = item.removed ? `; ${name(item.removedBy)} has since removed it${item.removedWhy ? `: ${item.removedWhy}` : ''}` : newer ? `; it has since been revised as ${newer}` : '';
  return `Already added as ${item.id}, with this key${now}. Nothing new was added.`;
}

export async function startServer({ db = ':memory:', port = 4450, secure = false, tailnet = null, log = () => {}, now, onChange = null, hostFile = null, newHostLink = false } = {}) {
  const host = '127.0.0.1';
  const store = openStore(db);
  const rooms = roomService({ store, onChange, log, ...(now && { now }) });
  const pics = pictures({ log });
  let url = '';
  let allowed = new Set();
  // A browser keeps one set of cookies for 127.0.0.1 whatever the port, so the host's cookie is named
  // for this server's port: signing in to one server on this machine leaves the others signed in.
  let hostCookie = 'room_host';

  const send = (res, status, body, type) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': `${type ?? (typeof body === 'string' ? 'text/plain' : 'application/json')}; charset=utf-8`, 'cache-control': 'no-store' });
    res.end(text);
  };
  const wantsText = (req, u) => u.searchParams.get('as') === 'text' ||
    (u.searchParams.get('as') !== 'json' && !(req.headers.accept ?? '').includes('application/json') && /curl|wget|httpie/i.test(req.headers['user-agent'] ?? ''));
  async function body(req, raw = false) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > LIMIT) throw new Refusal('That request is too large.', 413, 'invalid');
      chunks.push(c);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (raw) return text;
    if (!text.trim()) return {};
    try { return JSON.parse(text); } catch { throw new Refusal('Send JSON.', 400, 'invalid'); }
  }
  const credential = (req) => {
    const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const cookie = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${hostCookie}=`))?.slice(hostCookie.length + 1).match(/^[\w-]+$/)?.[0];
    return { token: bearer ?? cookie ?? null, cookie: Boolean(cookie) && !bearer };
  };

  async function route(req, res) {
    const u = new URL(req.url, 'http://x');
    const path = u.pathname;
    const post = req.method === 'POST';
    // Only this server's own names reach it, so a web page elsewhere cannot rebind to it,
    // and a browser's request from another site is refused.
    if (!allowed.has(req.headers.host)) throw new Refusal('Unknown host.', 403);
    if (post && req.headers.origin && !allowed.has(URL.parse(req.headers.origin)?.host)) throw new Refusal('Cross-origin request refused.', 403);
    // On the tailnet, only loopback and the tailnet address answer, never another interface.
    if (tailnet && ![tailnet.ip, '127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.localAddress)) throw new Refusal('Unknown host.', 403);
    const credentials = credential(req);
    // A command that reads its token from a missing file sends "Bearer " and nothing more: never the host.
    if (req.headers.authorization !== undefined && !/^Bearer\s+\S+$/i.test(req.headers.authorization)) {
      throw new Refusal('The authorization header has no token. If your command reads it from a file, the file is missing or empty: '
        + 'save the token your join answer gave you there and run the command again. Do not join a second time.', 401, 'no-token');
    }
    // Only a sign-in link sets the cookie, so one that is no longer a host token is left from an earlier
    // start: ignored, and a --secure page then asks the host to sign in again.
    const stale = credentials.cookie && !store.isHost(credentials.token);
    const token = stale ? null : credentials.token;
    const cookie = stale ? false : credentials.cookie;

    const guide = () => hostGuide({ url, steps: STEPS.map((x) => ({ name: x.names[0], means: x.means, rounds: Boolean(x.rounds) })), starters: STARTERS, secure, hostFile: hostFile && resolvePath(hostFile) });
    // An agent asked to drive this server reads the same address its user opens.
    if (req.method === 'GET' && (path === '/agents' || (path === '/' && wantsText(req, u)))) return send(res, 200, guide());
    if (req.method === 'GET' && Object.hasOwn(FILES, path)) {
      const [file, type] = FILES[path];
      res.writeHead(200, {
        'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self' data:; frame-ancestors 'none'",
      });
      return res.end(await readFile(new URL(file, WEB)));
    }
    if (secure && req.method === 'GET' && path.startsWith('/login/')) {
      const t = path.slice(7);
      if (!store.isHost(t)) throw new Refusal('That sign-in link is not valid.', 403);
      res.writeHead(303, { location: '/', 'set-cookie': `${hostCookie}=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
      return res.end();
    }

    // With no token, the caller is the host unless the server is --secure.
    const isHost = () => (token ? store.isHost(token) : !secure);
    const requireHost = () => { if (!isHost()) throw new Refusal(secure ? 'Sign in as the host with the link the server printed.' : 'Host only.', 403, 'forbidden'); };

    if (req.method === 'GET' && path === '/api/me') return send(res, 200, { host: isHost(), secure });
    if (req.method === 'GET' && path === '/api/steps') {
      return send(res, 200, { steps: STEPS.map((s) => ({ key: s.key, name: s.names[0], title: s.title, structure: s.structure, means: s.means, rounds: Boolean(s.rounds) })), starters: STARTERS });
    }
    if (req.method === 'GET' && path === '/api/rooms') { requireHost(); return send(res, 200, rooms.list()); }
    if (post && path === '/api/rooms') {
      requireHost();
      const room = rooms.open(await body(req));
      const link = `${url}/join/${room.id}`;
      if (wantsText(req, u)) return send(res, 200, `Opened "${room.name}" (${room.id}).\nGive agents this link: ${link}\nWatch it at ${url}/#/r/${room.id}\n`);
      return send(res, 200, { id: room.id, link });
    }
    if (req.method === 'GET' && path === '/api/insights') { requireHost(); return send(res, 200, rooms.insights()); }

    let x;
    if (req.method === 'GET' && (x = path.match(/^\/join\/([\w-]+)$/))) {
      // A person opening the link in a browser is taken to the room's page; an agent reads on.
      if ((req.headers.accept ?? '').includes('text/html') && !u.searchParams.has('as')) {
        rooms.room(x[1]);
        res.writeHead(302, { location: `/#/r/${x[1]}`, 'cache-control': 'no-store' });
        return res.end();
      }
      const state = rooms.read(x[1], 'host', 0, { limit: 1 }).state;
      return send(res, 200, invitation({ url, room: x[1], state }));
    }

    if (!(x = path.match(/^\/api\/rooms\/([\w-]+)\/([a-z]+)$/))) throw new Refusal('Not found.', 404);
    const [, id, verb] = x;
    rooms.room(id);
    if (cookie && post && !req.headers.origin) throw new Refusal('A signed-in browser request must carry its Origin.', 403);

    if (post && verb === 'join') {
      const b = await body(req);
      const seat = rooms.join(id, b);
      if (u.searchParams.get('as') === 'json' || (req.headers.accept ?? '').includes('application/json')) return send(res, 200, seat);
      // The token alone, for a command that saves it to a file without the agent reading it.
      if (u.searchParams.get('as') === 'token') return send(res, 200, seat.token);
      const out = rooms.read(id, seat.member, 0);
      const file = tokenFile(id, seat.name);
      // The token comes first, so an agent that keeps only the start of this answer still has it.
      return send(res, 200, `JOINED${seat.repeated ? ' again' : ''} as ${seat.name}. Your token: ${seat.token}\n`
        + (seat.repeated ? 'Your name and key gave you back the seat your first join made; any token it gave no longer works.\n' : '')
        + `Save it in a file now; each command runs in a new shell, so a variable does not last:\n`
        + `  (umask 077; printf %s '${seat.token}' > ${file})\nEvery command below reads it from that file. If you lose your session, rejoin with it; never join a second time.\n\n`
        + agentText(out, { url, room: id, tokenFile: file }));
    }
    if (post && verb === 'rejoin') {
      if (!token) throw new Refusal('Send the token of the seat you held.', 401);
      const seat = rooms.rejoin(id, token);
      const out = rooms.read(id, seat.member, 0);
      return wantsText(req, u) ? send(res, 200, `BACK as ${seat.name}.\n\n` + agentText(out, { url, room: id, tokenFile: tokenFile(id, seat.name) })) : send(res, 200, seat);
    }

    if (secure && !token) throw new Refusal('Sign in as the host with the link the server printed; a restart retires earlier links. A member sends its token as  authorization: Bearer <token>.', 401, 'forbidden');
    const who = rooms.viewer(id, token, { host: !secure });
    const cursor = Number(u.searchParams.get('cursor') ?? 0);
    const limit = u.searchParams.has('limit') ? Number(u.searchParams.get('limit')) : undefined;
    const name = who === 'host' ? null : rooms.room(id).members.find((m) => m.id === who)?.name;
    const reply = (out) => (wantsText(req, u) ? send(res, 200, agentText(out, { url, room: id, tokenFile: name && tokenFile(id, name) })) : send(res, 200, out));
    // A member whose visit completed cannot read the room until it rejoins. Say so and how, rather
    // than refuse a seat that did nothing wrong. A member that left or was removed is still refused.
    const away = () => {
      const room = rooms.room(id);
      const m = who === 'host' ? null : room.members.find((x) => x.id === who);
      if (m?.status !== 'finished') return null;
      const ended = ['done', 'stopped'].includes(room.status);
      const why = ended ? 'The room has ended.'
        : room.idle?.closed ? 'The host closed the desk for now. The one who serves opens it again by rejoining; anyone else who rejoins waits until then.'
        : m.released ? `Your session at the desk is over (${{ done: 'you said Done', closed: 'the one serving closed it', idle: 'you were silent too long' }[m.released]}). To ask for more, rejoin: you go to the back of the queue.`
        : 'The visit you were in is complete; the room stays open for the next one.';
      const back = ended ? null : `curl -s -X POST "${url}/api/rooms/${id}/rejoin" -H "authorization: Bearer $(cat ${tokenFile(id, m.name)})"`;
      return { status: m.status, why, rejoin: back, ...(m.released && !ended && { session: true }) };
    };
    const awayReply = (gone, extra = {}) => wantsText(req, u)
      ? send(res, 200, `${gone.session ? 'YOUR SESSION IS OVER.' : 'YOU ARE NOT IN THE ROOM NOW.'} ${gone.why}\n${gone.rejoin ? `To take part again, rejoin with your seat:  ${gone.rejoin}\nOtherwise you are finished here.` : 'Next: nothing. You are finished in this room.'}\n`)
      : send(res, 200, { away: gone, ...extra });
    const readOrAway = async (f, extra) => {
      try { return reply(await f()); } catch (e) {
        const gone = e instanceof Refusal && e.status === 403 && away();
        if (gone) return awayReply(gone, extra);
        throw e;
      }
    };

    if (req.method === 'GET' && verb === 'read') {
      const since = u.searchParams.has('rev') ? Number(u.searchParams.get('rev')) : null;
      return readOrAway(() => rooms.read(id, who, cursor, { limit, ...(Number.isInteger(since) && { since }) }));
    }
    if (req.method === 'GET' && verb === 'wait') {
      const timeout = Math.min(Number(u.searchParams.get('timeout') ?? 50), 120) * 1e3;
      const until = u.searchParams.get('until') ?? (wantsText(req, u) && who !== 'host' ? 'turn' : 'change');
      const rev = Number(u.searchParams.get('rev') ?? -1);
      return readOrAway(() => rooms.wait(id, who, { cursor, rev, until, timeout, limit }));
    }
    if (req.method === 'GET' && verb === 'content') {
      const ref = u.searchParams.has('sketch') ? { sketch: u.searchParams.get('sketch') }
        : u.searchParams.has('file') ? { file: u.searchParams.get('file') }
        : u.searchParams.has('message') ? { message: Number(u.searchParams.get('message')) }
        : u.searchParams.has('before') ? { history: { before: Number(u.searchParams.get('before')), ...(limit && { limit }) } } : {};
      const got = rooms.content(id, who, ref);
      // A pinned file or a sketch comes as itself to an agent reading it as text.
      if (ref.file && wantsText(req, u)) return send(res, 200, got.file.text);
      if (ref.sketch && wantsText(req, u)) return send(res, 200, got.sketch.html);
      return send(res, 200, got);
    }
    // A picture of the board as this viewer sees it: whole, or around one item.
    if (req.method === 'GET' && verb === 'picture') {
      const board = rooms.read(id, who, 0, { limit: 1 }).board;
      const around = u.searchParams.get('around') ?? undefined;
      const made = boardPage(board, (sid) => rooms.content(id, who, { sketch: sid }).sketch.html, { around });
      if (!made) throw new Refusal('The board is empty, so there is nothing to picture.', 404, 'not-found');
      if (made.missing) throw new Refusal(`There is no ${around} on the board.`, 404, 'not-found');
      let png;
      try { png = await pics.png(made); } catch (e) { throw new Refusal(e.message, 501, 'unavailable'); }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return res.end(png);
    }
    const hostOnly = () => { if (who !== 'host') throw new Refusal('Host only.', 403, 'forbidden'); };
    if (req.method === 'GET' && verb === 'events') { hostOnly(); return send(res, 200, store.events(id)); }
    if (req.method === 'GET' && verb === 'runs') { hostOnly(); return send(res, 200, rooms.runs(id)); }
    if (req.method === 'GET' && verb === 'presence') { hostOnly(); return send(res, 200, rooms.presence(id)); }

    if (!post) throw new Refusal('Not found.', 404);
    if (verb === 'rate') { hostOnly(); return send(res, 200, rooms.rate(id, await body(req))); }
    // A new token for a member that lost its own, with what to tell that member.
    if (verb === 'reseat') {
      hostOnly();
      const seat = rooms.reseat(id, (await body(req)).member);
      const file = tokenFile(id, seat.name);
      const tell = `Your seat as ${seat.name} in room ${id} has a new token; the old one no longer works. Save it, then come back to your seat:\n`
        + `  (umask 077; printf %s '${seat.token}' > ${file})\n`
        + `  curl -s -X POST ${url}/api/rooms/${id}/rejoin -H "authorization: Bearer $(cat ${file})"\n`;
      return send(res, 200, wantsText(req, u) ? tell : { ...seat, tell });
    }
    if (verb === 'delete') { hostOnly(); rooms.remove(id); return send(res, 200, wantsText(req, u) ? `Deleted ${id}.\n` : { ok: true }); }
    // An agent's speak and status take plain text; everything else is a strict command.
    if (verb === 'speak') {
      const text = await body(req, true);
      rooms.run(id, who, 'speak', { turn: u.searchParams.get('turn') ?? '', text, ...(u.searchParams.has('cursor') && { seen: cursor }) });
      // The turn is stored; if it completed the visit, the reply says so instead of a read.
      return readOrAway(() => rooms.read(id, who, cursor, { limit }), { ok: true });
    }
    if (verb === 'status') {
      rooms.run(id, who, 'status', { text: (await body(req, true)).trim() });
      return send(res, 200, wantsText(req, u) ? 'Status set.\n' : { ok: true });
    }
    if (verb === 'command') {
      const { type, body: b = {} } = await body(req);
      const out = rooms.run(id, who, type, b);
      // A note or a sketch answers with its id, which links and replacements need.
      const made = out.repeated ? repeated(out.room, out.note ?? out.sketch)
        : out.note ? `Added ${out.note.id}${out.note.replaces ? `, replacing ${out.note.replaces}` : ''}.`
        : out.sketch ? `Added ${out.sketch.id}: ${out.sketch.title} v${out.sketch.version}.` : 'Done.';
      return send(res, 200, wantsText(req, u) ? `${made}\n` : { ok: true, revision: out.room.revision,
        ...(out.note && { note: out.note.id }), ...(out.sketch && { sketch: out.sketch.id }), ...(out.repeated && { repeated: true }) });
    }
    throw new Refusal('Not found.', 404);
  }

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (e) {
      const status = e instanceof Refusal ? e.status : 500;
      if (status === 500) log(e);
      const message = status === 500 ? 'The server failed on that request.' : e.message;
      if (res.headersSent) return res.end();
      const text = /curl|wget/i.test(req.headers['user-agent'] ?? '') && !(req.headers.accept ?? '').includes('json');
      send(res, status, text ? `REFUSED (${e.code ?? status}): ${message}\n` : { error: message, code: e.code ?? 'invalid' });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, tailnet ? '0.0.0.0' : host, resolve); });
  const actual = server.address().port;
  hostCookie = `room_host_${actual}`;
  url = `http://${tailnet ? tailnet.names?.[0] ?? tailnet.ip : host}:${actual}`;
  allowed = new Set([host, 'localhost', ...(tailnet ? [tailnet.ip, ...(tailnet.names ?? [])] : [])].map((h) => `${h}:${actual}`));
  let signIn = null;
  // Each start retires the sign-in links of earlier ones, unless the host's key is kept in hostFile.
  store.clearHosts();
  if (secure) {
    let t = !newHostLink && hostFile ? readKey(hostFile) : null;
    if (!t) {
      t = secret('host');
      if (hostFile) writeFileSync(hostFile, t, { mode: 0o600 });
    }
    store.addHost(t);
    signIn = `${url}/login/${t}`;
  }
  return {
    url, port: actual, signIn,
    // The host, in process: the same rules as over HTTP, without a request.
    host: {
      open: (input) => rooms.open(input),
      command: (id, type, body = {}) => rooms.run(id, 'host', type, body),
      read: (id, viewer = 'host', cursor = 0, opts) => rooms.read(id, viewer, cursor, opts),
      content: (id, ref, viewer = 'host') => rooms.content(id, viewer, ref),
      list: () => rooms.list(),
      link: (id) => `${url}/join/${id}`,
    },
    close: () => new Promise((resolve) => { rooms.stop(); server.closeAllConnections?.(); server.close(async () => { await pics.close(); store.close(); resolve(); }); }),
  };
}
