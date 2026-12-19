// The public action list doubles as the guard for client commands. The
// adapter supplies the viewer and is responsible for retry receipts.
import { active, member } from './messages.mjs';
import { due, turnOf } from './turns.mjs';
import { Refusal } from './refusal.mjs';

function requireViewer(room, viewer) {
  if (viewer !== 'host' && member(room, viewer)?.status !== 'active') {
    throw new Refusal('That member is not in the room.', 403);
  }
}

const blocked = (reason, code = 'not-open') => ({ reason, code });
const ended = blocked('The room has ended.', 'ended');
const notDue = blocked('Nobody is due to speak.', 'not-due');
const paused = blocked('The host paused the room, so your reply was not posted. Keep it, keep waiting, and send it again with the same turn when the room resumes.', 'paused');
const draftId = (room) => {
  const draft = room.messages.findLast((m) => m.kind === 'draft' && m.step === room.at.step);
  return draft?.n ?? null;
};

export function actionsFor(room, viewer) {
  requireViewer(room, viewer);
  const list = [];
  const add = (type, target, inputs, refusal) => {
    list.push({ type, target, inputs, allowed: !refusal, ...(refusal || {}) });
  };
  const p = room.part;
  const finished = ['done', 'stopped'].includes(room.status);
  const running = room.status === 'running';
  const people = active(room);
  const d = due(room);

  if (viewer === 'host') {
    // The adapter owns joining, disconnect credentials, timers and file paths.
    // A client can request a disconnect but can never mint a seat or tick.
    const control = (action, refusal, target = {}) => add('control', { action, ...target }, [], refusal);
    const closed = finished && ended;
    const waiting = ['idle', 'gathering'].includes(room.status);
    control('start', closed || (!waiting && blocked('The room has already started.')) ||
      (!people.length && blocked('Nobody has joined yet.')) ||
      (p?.kind === 'groups' && people.length < 2 && blocked('A group needs at least two members to resume.')));
    control('pause', closed || (!running && blocked('Only a running room can pause.')));
    control('reopen', !finished && blocked('Only an ended room can reopen.'));
    control('close', closed || (!(p?.kind === 'rule' && p.rule === 'desk' && ['running', 'idle'].includes(room.status)) && blocked('Only an open desk can close.')));
    control('stop', closed);
    control('finish', closed || (!room.settings.continuous && blocked('Only a continuous room is ended this way; it ends with its format.')));
    control('next', closed || (p?.kind === 'choosing' && blocked('Set the format yourself to override the members\' choice.')) ||
      (!running && room.status !== 'host' && blocked('The room is not running.')), { step: room.at.step });
    control('more', closed || (!(running && p?.kind === 'turns') && blocked('Add a round while members take turns.')),
      { step: room.at.step, part: room.at.part });

    const drafting = p?.kind === 'consent' && p.stage === 'draft';
    if (running && d.members.length && !drafting) {
      for (const id of d.members) control('skip', null, { member: id, turn: turnOf(room, id) });
    } else control('skip', closed || (drafting ? blocked('The draft cannot be skipped.') : notDue));
    const undo = running && p?.skipId && p.lastSkip?.length && p.lastSkip.every((item) => member(room, item.member)?.status === 'active');
    control('unskip', closed || (!undo && blocked('There is no skip to undo in this part.')),
      undo ? { skip: p.skipId } : {});
    const deciding = room.status === 'host' && p?.kind === 'consent';
    add('decide', deciding ? { draft: draftId(room) } : {}, ['accept', 'answers', 'note', 'end'],
      closed || (!deciding && blocked('There is no draft awaiting a decision.')));
    add('editFormat', {}, ['string', 'opening'], closed ||
      (room.status === 'idle' && p?.kind === 'choosing' && blocked('Resume the paused vote first.')));
    add('steer', {}, ['text'], closed);
    add('timer', {}, ['minutes'], closed);
    add('disconnect', {}, ['member'], closed || (!people.length && blocked('Nobody is connected.')));
    for (const q of room.questions) {
      if (q.status === 'open' || q.status === 'later') add('answer', { question: q.id }, ['choice', 'note']);
    }
    for (const proposal of room.proposals) {
      if (proposal.status === 'open') add('resolveProposal', { proposal: proposal.id }, ['accept'], closed);
    }
    add('pin', {}, ['name', 'text']);
    add('unpin', {}, ['name'], !room.files.length && blocked('No files are pinned.'));
    add('markNote', {}, ['id', 'important'], !room.board.notes.length && blocked('There are no notes yet.'));
  } else {
    const turn = turnOf(room, viewer);
    add('speak', turn ? { turn } : {}, ['text', 'vote', 'seen'],
      finished ? ended : room.idle?.reason === 'host' ? paused
        : !turn && blocked(d.why || 'It is not your turn.', 'not-due'));
    add('ask', {}, ['question', 'options', 'required'], finished && ended);
    add('propose', {}, ['string', 'reason'], finished ? ended :
      (p?.change || room.steps.length === room.at.step) && blocked('Propose a format on your turn while the members choose one.'));
    add('leave', {}, []);
    add('status', {}, ['text'], finished && ended);
  }
  const where = ['at', 'near', 'side', 'size'];
  const items = [...room.board.notes, ...room.board.sketches];
  add('note', {}, ['text', 'section', 'group', 'important', 'heading', 'replaces', 'key', ...where]);
  add('link', {}, ['from', 'to', 'label'], items.length < 2 && blocked('A link joins two items, and the board has fewer.'));
  add('sketch', {}, ['title', 'section', 'html', 'key', ...where]);
  add('place', {}, ['id', ...where], !items.length && blocked('There is nothing on the board to place yet.'));
  add('remove', {}, ['id', 'reason'], !items.some((x) => !x.removed) && blocked('There is nothing on the board to remove.'));
  add('restore', {}, ['id'], !items.some((x) => x.removed) && blocked('Nothing on the board has been removed.'));
  return list;
}

function invalid(message) { throw new Refusal(message, 400); }

function validateInputs(type, body) {
  if (['decide', 'resolveProposal'].includes(type) && typeof body.accept !== 'boolean') invalid('Choose accept or decline.');
  if (type === 'decide' && body.end !== undefined && (typeof body.end !== 'boolean' || (body.end && !body.accept))) invalid('end is true or false, and only an accepted draft can end the room.');
  if (type === 'speak' && body.seen !== undefined && (!Number.isInteger(body.seen) || body.seen < 0)) invalid('seen is the cursor of your last read.');
  if (type === 'editFormat' && typeof body.string !== 'string') invalid('Supply the next steps as text.');
  if (type === 'decide' && body.answers !== undefined &&
    (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers))) invalid('Give answers by question id.');
  if (type === 'ask' && (!Array.isArray(body.options) || body.options.some((v) => typeof v !== 'string'))) {
    invalid('Supply the options as a list of strings.');
  }
  for (const key of ['at', 'size']) {
    if (body[key] !== undefined && (!body[key] || typeof body[key] !== 'object' || Array.isArray(body[key]))) invalid(`Expected ${key} as an object, such as {"x":0,"y":0}.`);
  }
  for (const key of ['text', 'note', 'html', 'title', 'section', 'group', 'name', 'label', 'reason', 'string', 'question', 'vote', 'replaces', 'near', 'side', 'key']) {
    if (body[key] !== undefined && typeof body[key] !== 'string') invalid('Expected text for ' + key + '.');
  }
  for (const key of ['required', 'opening', 'important', 'heading']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') invalid('Expected true or false for ' + key + '.');
  }
}

export function checkCommand(room, actor, type, body, strict) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Supply a command body.');
  const control = type === 'control' ? body.action : null;
  // Keep legacy trusted transitions without targets working during migration.
  // A supplied target, even on that path, must always match.
  const guarded = { speak: 'turn', decide: 'draft', answer: 'question', resolveProposal: 'proposal' };
  const field = control === 'skip' ? 'turn' : control === 'unskip' ? 'skip'
    : ['next', 'more'].includes(control) ? 'step' : Object.hasOwn(guarded, type) ? guarded[type] : null;
  if (!strict && (!field || !Object.hasOwn(body, field))) return;
  const candidates = actionsFor(room, actor).filter((a) => a.type === type &&
    (type !== 'control' || a.target.action === control));
  if (!candidates.length) {
    if (actor === 'host' && ['answer', 'resolveProposal'].includes(type)) {
      throw new Refusal('That item is no longer open.', 409, 'not-open');
    }
    throw new Refusal('This command is unavailable to this participant.', 403);
  }
  if (field && (body[field] == null || body[field] === '')) invalid('Include the ' + field + ' target from the action.');
  const action = candidates.find((a) => Object.entries(a.target).every(([k, v]) => body[k] === v));
  if (field === 'turn' && action?.code === 'paused') throw new Refusal(action.reason, 409, 'paused');
  if (field === 'turn' && (!action || !action.allowed)) {
    throw new Refusal('Turn ' + body.turn + ' has passed, so your reply was not posted. Read the room for what came since; when it is your turn, post with the turn id the read gives you then. ' + due(room).why, 409, 'stale-turn');
  }
  if (field === 'draft' && (!action || !action.allowed)) {
    throw new Refusal('That draft is no longer awaiting a decision. Refresh before deciding.', 409, 'stale-draft');
  }
  if (!action) throw new Refusal('That action is no longer available. Refresh and try again.', 409, 'not-open');
  if (!action.allowed) throw new Refusal(action.reason, action.code === 'ended' ? 410 : 409, action.code);
  if (['answer', 'resolveProposal'].includes(type) && body.id !== undefined && body.id !== body[field]) invalid('Conflicting action targets.');
  if (strict) {
    for (const key of Object.keys(body)) {
      if (!Object.hasOwn(action.target, key) && !action.inputs.includes(key)) {
        invalid(`Unexpected field: ${key}. ${type} takes ${[...Object.keys(action.target), ...action.inputs].join(', ')}.`);
      }
    }
    validateInputs(type, body);
    if ((type === 'markNote' && !room.board.notes.some((n) => n.id === body.id)) ||
        (type === 'unpin' && !room.files.some((f) => f.name === body.name)) ||
        (type === 'disconnect' && member(room, body.member)?.status !== 'active')) {
      throw new Refusal('That item is no longer available. Refresh and try again.', 409, 'not-open');
    }
  }
}
