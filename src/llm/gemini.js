// Gemini, streamed over SSE with function calling. No SDK: plain fetch.
//
// streamReply() yields:
//   { type: 'text', text }                  - a chunk of the spoken reply
//   { type: 'tool_call', name, args, part } - the model wants a tool run
// History items (engine-neutral):
//   { role: 'user', text } | { role: 'assistant', text }
//   { role: 'assistant', parts }            - raw model parts (tool calls; keeps thought signatures)
//   { role: 'tool', name, result }
const config = require('../config');

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

function toContents(history) {
  const contents = [];
  for (const h of history) {
    let item;
    if (h.role === 'user') item = { role: 'user', parts: [{ text: h.text }] };
    else if (h.role === 'assistant' && h.parts) item = { role: 'model', parts: h.parts };
    else if (h.role === 'assistant') item = { role: 'model', parts: [{ text: h.text || '…' }] };
    else if (h.role === 'tool') item = { role: 'user', parts: [{ functionResponse: { name: h.name, response: { result: h.result } } }] };
    if (!item) continue;
    // Gemini wants alternating turns; merge consecutive same-role items.
    const prev = contents[contents.length - 1];
    if (prev && prev.role === item.role) prev.parts.push(...item.parts);
    else contents.push(item);
  }
  return contents;
}

// Thinking slows the first word down a lot, and a phone reply rarely needs it.
// Models differ in which setting they accept, so try the fastest one first and
// remember per model what worked.
const THINKING_VARIANTS = (() => {
  const env = process.env;
  if (env.GEMINI_THINKING_LEVEL) return [{ thinkingLevel: env.GEMINI_THINKING_LEVEL }, null];
  if (env.GEMINI_THINKING_BUDGET) return [{ thinkingBudget: Number(env.GEMINI_THINKING_BUDGET) }, null];
  return [{ thinkingLevel: 'minimal' }, { thinkingBudget: 0 }, { thinkingLevel: 'low' }, null];
})();
const thinkingChoice = new Map(); // model -> index into THINKING_VARIANTS

function generationConfig(model) {
  const g = { temperature: 0.6, maxOutputTokens: 400 };
  const t = THINKING_VARIANTS[thinkingChoice.get(model) || 0];
  if (t) g.thinkingConfig = t;
  return g;
}

// Model race ("hedging"). The first model starts at once; if it hasn't begun
// answering within HEDGE_MS, the next one starts too, and whichever answers
// first wins (the others are cancelled). Busy (429/5xx), missing (404) or
// timed-out models just drop out. On a phone call, a fast answer is the point.
const BUSY = new Set([429, 500, 502, 503, 504]);
const HEDGE_MS = Number(process.env.GEMINI_HEDGE_MS || 1500);
const HARD_MS = Number(process.env.GEMINI_TIMEOUT_MS || 8000);
const missing = new Set(); // models this key can't use (404): skip from now on

function modelPlan() {
  const fallbacks = (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.6-flash,gemini-3.5-flash-lite')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const all = [config.gemini.model, ...fallbacks];
  const plan = all.filter((m, i) => all.indexOf(m) === i && !missing.has(m));
  return plan.length ? plan : all.slice(0, 1);
}

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

function openStream(baseBody, signal) {
  const plan = modelPlan();
  const failures = [];
  const inflight = new Map(); // AbortController -> model
  let next = 0;
  let settled = false;

  return new Promise((resolve, reject) => {
    const finish = (fn, val, keep) => {
      if (settled) return;
      settled = true;
      for (const ac of inflight.keys()) if (ac !== keep) ac.abort();
      signal?.removeEventListener('abort', onOuterAbort);
      fn(val);
    };
    const onOuterAbort = () => finish(reject, abortError());
    if (signal?.aborted) return reject(abortError());
    signal?.addEventListener('abort', onOuterAbort);

    const dropOut = () => {
      if (settled) return;
      if (inflight.size === 0) {
        if (next < plan.length) launch();
        else finish(reject, new Error(`Gemini busy, every model failed: ${failures.join(', ')}`));
      }
    };

    const attempt = async (model) => {
      const ac = new AbortController();
      inflight.set(ac, model);
      const hard = setTimeout(() => ac.abort(), HARD_MS);
      try {
        const body = { ...baseBody, generationConfig: generationConfig(model) };
        const res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
        clearTimeout(hard);
        if (res.ok) {
          if (settled) return ac.abort();
          res.model = model;
          res.attempts = failures;
          res.abortController = ac;
          inflight.delete(ac);
          return finish(resolve, res, ac);
        }
        const text = await res.text().catch(() => '');
        const short = (text.match(/"message":\s*"([^"]+)"/) || [])[1] || text.slice(0, 160);
        inflight.delete(ac);
        if (res.status === 400 && /thinking/i.test(short)) {
          const n = (thinkingChoice.get(model) || 0) + 1;
          if (n < THINKING_VARIANTS.length) {
            thinkingChoice.set(model, n);
            return attempt(model); // same model, next thinking setting
          }
        }
        failures.push(`${model} ${res.status}`);
        if (res.status === 404) missing.add(model);
        if (BUSY.has(res.status) || res.status === 404) return dropOut();
        return finish(reject, new Error(`Gemini ${res.status} (${model}): ${short}`));
      } catch (err) {
        clearTimeout(hard);
        inflight.delete(ac);
        if (settled) return;
        failures.push(`${model} ${err.name === 'AbortError' ? 'timeout' : err.message}`);
        dropOut();
      }
    };

    const launch = () => {
      if (settled || next >= plan.length) return;
      attempt(plan[next++]);
      setTimeout(() => {
        if (!settled && next < plan.length) launch();
      }, HEDGE_MS);
    };
    launch();
  });
}

async function* streamReply({ system, history, tools, signal }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: toContents(history),
  };
  if (tools && tools.length) body.tools = [{ functionDeclarations: tools }];

  const res = await openStream(body, signal);
  signal?.addEventListener('abort', () => res.abortController.abort());
  yield { type: 'meta', model: res.model, attempts: res.attempts };

  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      const parts = json.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (part.thought) continue; // never speak the model's thinking
        if (part.functionCall) {
          yield { type: 'tool_call', name: part.functionCall.name, args: part.functionCall.args || {}, part };
        } else if (part.text) {
          yield { type: 'text', text: part.text };
        }
      }
    }
  }
}

module.exports = { streamReply, name: 'gemini' };
