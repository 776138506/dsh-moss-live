export class TranscriptError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = 'TranscriptError';
    this.code = code;
    this.status = status;
  }
}

const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const validText = value => typeof value === 'string' && value.isWellFormed()
  && !value.includes('\0') && [...value].length <= 200000;
const messageId = (callId, turnId, role) => `realtime:${callId}:${turnId}:${role}`;

export function validateTranscript(input) {
  if (!input || !validId(input.sessionId) || !validId(input.callId)
    || !Array.isArray(input.turns) || input.turns.length === 0 || input.turns.length > 500
    || !validId(input.source?.provider) || !validId(input.source?.model)) {
    throw new TranscriptError('invalid-transcript', 'Invalid realtime transcript', 400);
  }
  const ids = new Set();
  for (const turn of input.turns) {
    if (!turn || !validId(turn.id) || ids.has(turn.id) || !validText(turn.user) || !validText(turn.assistant)
      || (!turn.user.trim() && !turn.assistant.trim())
      || (Object.hasOwn(turn, 'cut') && typeof turn.cut !== 'boolean')) {
      throw new TranscriptError('invalid-transcript', 'Invalid realtime transcript turn', 400);
    }
    ids.add(turn.id);
  }
  return input;
}

function existingIds(events) {
  return new Set(events.flatMap(event => {
    if (event.type === 'user/message') return [event.data.id];
    if (event.type === 'assistant/message') return [event.data.message.id];
    return [];
  }));
}

/** Append external speech beside the Agent timeline without starting or joining an Agent turn. */
export async function appendRealtimeTranscript(ctx, input) {
  const request = validateTranscript(input);
  const controller = ctx.get('sessionController');
  if (typeof controller?.resolveAgent !== 'function') {
    throw new TranscriptError('transcripts-unavailable', 'Session services are unavailable', 503);
  }
  const found = await controller.resolveAgent(request.sessionId);
  const session = found?.agent?.session;
  if (!session) throw new TranscriptError('session-unavailable', 'Session is unavailable', 404);
  if (typeof session.append !== 'function' || typeof session.snapshotEvents !== 'function') {
    throw new TranscriptError('transcripts-unavailable', 'This Host cannot record realtime transcripts', 503);
  }
  const events = session.snapshotEvents();
  const existing = existingIds(events);
  const pending = request.turns.filter(turn =>
    !existing.has(messageId(request.callId, turn.id, 'user'))
    || !existing.has(messageId(request.callId, turn.id, 'assistant')));
  if (!pending.length) return { ok: true, status: 'duplicate' };

  let step = events.reduce((latest, event) => event.type === 'assistant/message'
    && event.data.turn === 0 && Number.isSafeInteger(event.data.step)
    ? Math.max(latest, event.data.step) : latest, 0) + 1;
  for (const item of pending) {
    const userId = messageId(request.callId, item.id, 'user');
    const assistantId = messageId(request.callId, item.id, 'assistant');
    if (item.user.trim() && !existing.has(userId)) {
      session.append('user/message', {
        id: userId, role: 'user', content: [{ type: 'text', text: item.user }],
        source: { kind: 'user', rpcId: request.callId },
      }, { surfaceOp: 'append' });
    }
    if (item.assistant.trim() && !existing.has(assistantId)) {
      session.append('assistant/message', {
        turn: 0, step: step++, stream: [], ...(item.cut ? { interrupted: true } : {}),
        message: {
          id: assistantId, role: 'assistant', content: [{ type: 'text', text: item.assistant }],
          source: { kind: 'model', provider: request.source.provider, model: request.source.model },
        },
      }, { surfaceOp: 'append' });
    }
  }
  if (!await ctx.get('sessions').flush(session)) {
    throw new TranscriptError('transcript-flush-failed', 'Realtime transcript was not durably flushed', 503);
  }
  return { ok: true, status: 'appended' };
}

/** Collapses interim MOSS events to the same final user/assistant turns as DSH Go. */
export class TranscriptLog {
  constructor() {
    this.turns = [];
    this.users = new Map();
    this.replies = new Map();
  }

  accept(event) {
    if (event.user) {
      let index = this.users.get(event.turn);
      if (index === undefined) {
        index = this.turns.push({ user: '', assistant: '', cut: false }) - 1;
        this.users.set(event.turn, index);
      }
      this.turns[index].user = event.text;
      return;
    }
    const key = event.reply || `turn:${event.turn}`;
    let index = this.replies.get(key);
    if (index === undefined) {
      const asked = this.users.get(event.turn);
      index = asked === this.turns.length - 1 && asked !== undefined
        ? asked : this.turns.push({ user: '', assistant: '', cut: false }) - 1;
      this.replies.set(key, index);
    }
    const turn = this.turns[index];
    turn.assistant = event.text;
    turn.cut = turn.cut || event.cut === true;
  }

  snapshot() {
    return this.turns.filter(turn => turn.user.trim() || turn.assistant.trim()).map((turn, index) => ({
      id: `turn-${index + 1}`, ...turn,
    }));
  }
}
