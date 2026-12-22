// In-memory record of calls, plus an event bus the dashboard listens to (SSE).
// Kept small on purpose: swap for Postgres later without touching callers.
const { EventEmitter } = require('events');

const MAX_CALLS = 200;
const bus = new EventEmitter();
bus.setMaxListeners(100);

const calls = new Map(); // id -> call

function publicCall(call) {
  return {
    id: call.id,
    channel: call.channel,
    from: call.from,
    status: call.status,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    turns: call.turns,
    events: call.events,
    stats: stats(call),
    outcome: call.outcome,
  };
}

function stats(call) {
  const latencies = call.turns.filter((t) => t.role === 'agent' && t.firstTokenMs != null).map((t) => t.firstTokenMs);
  const sorted = [...latencies].sort((a, b) => a - b);
  const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);
  return {
    agentTurns: latencies.length,
    callerTurns: call.turns.filter((t) => t.role === 'caller').length,
    interruptions: call.turns.filter((t) => t.interrupted).length,
    toolCalls: call.events.filter((e) => e.kind === 'tool').length,
    p50: pct(50),
    p90: pct(90),
    durationMs: (call.endedAt || Date.now()) - call.startedAt,
  };
}

function emit(type, call, extra = {}) {
  bus.emit('event', { type, callId: call.id, call: publicCall(call), ...extra });
}

function createCall({ id, channel, from }) {
  const call = {
    id,
    channel, // 'phone' | 'browser' | 'test'
    from: from || 'unknown',
    status: 'live',
    startedAt: Date.now(),
    endedAt: null,
    turns: [],
    events: [],
    outcome: null,
  };
  calls.set(id, call);
  if (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value);
  emit('call.started', call);
  return call;
}

function addTurn(call, turn) {
  const t = { id: call.turns.length + 1, at: Date.now(), text: '', ...turn };
  call.turns.push(t);
  emit('turn.added', call, { turn: t });
  return t;
}

function updateTurn(call, turn, patch) {
  Object.assign(turn, patch);
  emit('turn.updated', call, { turn });
}

function addEvent(call, event) {
  const e = { at: Date.now(), ...event };
  call.events.push(e);
  emit('call.event', call, { event: e });
  return e;
}

function endCall(call, outcome) {
  if (call.status === 'ended') return;
  call.status = 'ended';
  call.endedAt = Date.now();
  if (outcome) call.outcome = outcome;
  emit('call.ended', call);
}

function listCalls() {
  return [...calls.values()].reverse().map(publicCall);
}

function getCall(id) {
  const c = calls.get(id);
  return c ? publicCall(c) : null;
}

module.exports = { bus, createCall, addTurn, updateTurn, addEvent, endCall, listCalls, getCall, publicCall };
