// One live conversation. Speaks Twilio's Conversation Relay protocol, so the
// same code serves real phone calls and the in-browser test caller.
//
// In:  setup, prompt (partial + final), interrupt, dtmf, error
// Out: text tokens (streamed, last=true closes a turn), end
const crypto = require('crypto');
const store = require('./store');
const agent = require('./agent');
const llm = require('./llm');

const MAX_TOOL_ROUNDS = 4;
const HOLD_ON_MS = Number(process.env.HOLD_ON_MS || 2200);

class RelaySession {
  constructor({ send, close, channel }) {
    this.send = send; // (obj) => void
    this.close = close; // () => void
    this.channel = channel; // 'phone' | 'browser' | 'test'
    this.call = null;
    this.history = [];
    this.gen = 0;
    this.abort = null;
    this.lastAgentTurn = null;
    this.endTimer = null;
  }

  handle(msg) {
    switch (msg.type) {
      case 'setup':
        return this.onSetup(msg);
      case 'prompt':
        return this.onPrompt(msg);
      case 'interrupt':
        return this.onInterrupt(msg);
      case 'dtmf':
        return this.onCallerText(`(caller pressed ${msg.digit})`, Date.now());
      case 'error':
        if (this.call) store.addEvent(this.call, { kind: 'error', detail: msg.description || 'relay error' });
        return;
      default:
        return;
    }
  }

  onSetup(msg) {
    if (this.call) return; // reconnects re-send setup; keep the same call
    const id = msg.callSid || msg.sessionId || 'T' + crypto.randomBytes(6).toString('hex');
    this.call = store.createCall({ id, channel: this.channel, from: msg.from });
    this.ctx = { from: msg.from, callId: id, custom: msg.customParameters || {} };

    if (this.channel === 'phone') {
      // Twilio already speaks welcomeGreeting from the TwiML; just record it.
      this.lastAgentTurn = store.addTurn(this.call, { role: 'agent', text: agent.greeting, status: 'done', greeting: true });
      this.history.push({ role: 'assistant', text: agent.greeting });
    } else {
      this.speakFixed(agent.greeting, { greeting: true });
    }
  }

  onPrompt(msg) {
    if (!this.call) return;
    if (!msg.last) {
      store.bus.emit('event', { type: 'caller.partial', callId: this.call.id, text: msg.voicePrompt || '' });
      return;
    }
    const text = (msg.voicePrompt || '').trim();
    if (text) this.onCallerText(text, Date.now(), msg.lang);
  }

  onCallerText(text, receivedAt, lang) {
    // Caller spoke while we were still generating: that is a barge-in.
    if (this.abort) this.cancelGeneration();
    this.cancelEnd();
    store.addTurn(this.call, { role: 'caller', text, lang: lang || null, status: 'done' });
    this.history.push({ role: 'user', text });
    if (agent.wantsToHangUp(text)) return this.hangUp(receivedAt);
    this.respond(receivedAt);
  }

  // Caller clearly asked to end the call: goodbye and hang up, no model needed.
  hangUp(t0) {
    this.speakFixed(agent.goodbye, { firstTokenMs: Date.now() - t0 });
    store.addEvent(this.call, { kind: 'tool', name: 'end_call', args: { reason: 'caller asked to hang up' }, result: { ok: true }, ms: 0, turnId: this.lastAgentTurn.id });
    this.scheduleEnd(agent.goodbye);
  }

  onInterrupt(msg) {
    if (!this.call) return;
    this.cancelGeneration();
    this.cancelEnd();
    const turn = this.lastAgentTurn;
    if (!turn || turn.interrupted) return;
    const heard = (msg.utteranceUntilInterrupt || '').trim();
    store.updateTurn(this.call, turn, { interrupted: true, heard, status: 'interrupted' });
    // Tell the model what the caller actually heard, so it does not assume
    // the rest of its sentence landed.
    for (let i = this.history.length - 1; i >= 0; i--) {
      const h = this.history[i];
      if (h.role === 'assistant' && typeof h.text === 'string') {
        h.text = heard ? `${heard}… (interrupted by caller)` : '(interrupted by caller before speaking)';
        break;
      }
    }
  }

  cancelGeneration() {
    this.gen++;
    if (this.abort) this.abort.abort();
    this.abort = null;
    // A reply that never got a word out is dropped from the transcript.
    const t = this.lastAgentTurn;
    if (!t || !['thinking', 'tool', 'speaking'].includes(t.status)) return;
    const onlyFiller = !t.text || t.firstTokenMs == null; // the model never got a word out
    store.updateTurn(this.call, t, { status: onlyFiller ? 'skipped' : 'cut' });
  }

  cancelEnd() {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
  }

  token(text, last = false) {
    this.send({ type: 'text', token: text, last });
  }

  speakFixed(text, extra = {}) {
    this.token(text, true);
    this.lastAgentTurn = store.addTurn(this.call, { role: 'agent', text, status: 'done', firstTokenMs: null, ...extra });
    this.history.push({ role: 'assistant', text });
  }

  async respond(t0) {
    const gen = ++this.gen;
    const ac = new AbortController();
    this.abort = ac;
    const turn = store.addTurn(this.call, { role: 'agent', text: '', status: 'thinking', firstTokenMs: null });
    this.lastAgentTurn = turn;
    let spoken = '';
    let endRequested = false;
    let fillerSent = false;
    let gotOutput = false;
    const stale = () => gen !== this.gen;

    // firstTokenMs = time to the model's first real word (fillers don't count).
    const say = (chunk, filler = false) => {
      if (filler) turn.fillerMs = turn.fillerMs ?? Date.now() - t0;
      else if (turn.firstTokenMs == null) turn.firstTokenMs = Date.now() - t0;
      spoken += chunk;
      this.token(chunk, false);
      store.updateTurn(this.call, turn, { text: spoken, status: 'speaking' });
    };

    // Model slow to start? Fill the silence once instead of leaving dead air.
    const slowTimer = setTimeout(() => {
      if (stale() || spoken) return;
      fillerSent = true;
      turn.heldOn = true;
      say(agent.holdOn + ' ', true);
    }, HOLD_ON_MS);

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const parts = [];
        const calls = [];
        let roundText = '';

        for await (const ev of llm.streamReply({
          system: agent.systemPrompt(this.ctx),
          history: this.history,
          tools: agent.tools,
          signal: ac.signal,
        })) {
          if (stale()) return;
          if (ev.type === 'text' || ev.type === 'tool_call') gotOutput = true;
          if (ev.type === 'text') {
            roundText += ev.text;
            parts.push({ text: ev.text });
            say(ev.text);
          } else if (ev.type === 'meta') {
            store.updateTurn(this.call, turn, { model: ev.model, retries: (ev.attempts || []).length });
          } else if (ev.type === 'tool_call') {
            calls.push(ev);
            parts.push(ev.part);
          }
        }
        if (stale()) return;
        if (!gotOutput) throw new Error('The model sent back an empty reply');

        this.history.push(calls.length ? { role: 'assistant', parts } : { role: 'assistant', text: roundText });
        if (!calls.length) break;

        for (const c of calls) {
          if (c.name !== 'end_call' && !spoken && !fillerSent) {
            fillerSent = true;
            say(agent.filler + ' ', true);
          }
          const started = Date.now();
          store.updateTurn(this.call, turn, { status: 'tool', tool: c.name });
          const result = await agent.runTool(c.name, c.args, { ...this.ctx, call: this.call });
          if (stale()) return;
          store.addEvent(this.call, { kind: 'tool', name: c.name, args: c.args, result, ms: Date.now() - started, turnId: turn.id });
          this.history.push({ role: 'tool', name: c.name, result });
          if (result && result.ending) endRequested = true;
        }

        // After end_call with the goodbye already said, stop here.
        if (endRequested && spoken.trim()) break;
      }

      clearTimeout(slowTimer);
      if (stale()) return;
      this.token('', true);
      store.updateTurn(this.call, turn, { status: 'done', totalMs: Date.now() - t0 });
      if (this.abort === ac) this.abort = null;
      if (endRequested) this.scheduleEnd(spoken);
    } catch (err) {
      clearTimeout(slowTimer);
      if (err.name === 'AbortError' || stale()) return;
      console.error('[relay] reply failed:', err.message);
      store.addEvent(this.call, { kind: 'error', detail: err.message });
      const sorry = spoken ? 'Sorry, I lost my train of thought. Could you say that again?' : 'Sorry, the line is a bit slow right now. Could you say that again?';
      this.token((spoken ? ' ' : '') + sorry, true);
      store.updateTurn(this.call, turn, { text: spoken + sorry, status: 'error' });
      this.history.push({ role: 'assistant', text: sorry });
      if (this.abort === ac) this.abort = null;
    }
  }

  scheduleEnd(lastText) {
    const handoffData = JSON.stringify({ reason: 'agent-ended', callId: this.call.id });
    // The browser waits for its own speech to finish; a phone call needs time
    // for Twilio to finish playing the goodbye before we hang up.
    const wait = this.channel === 'phone' ? Math.min(9000, 1200 + lastText.length * 60) : 0;
    this.endTimer = setTimeout(() => {
      this.send({ type: 'end', handoffData });
      store.endCall(this.call, 'agent ended the call');
    }, wait);
  }

  closed() {
    this.cancelGeneration();
    this.cancelEnd();
    if (this.call) store.endCall(this.call, this.call.outcome || 'caller hung up');
  }
}

module.exports = { RelaySession };
