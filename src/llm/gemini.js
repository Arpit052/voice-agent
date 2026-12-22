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

// Models are tried in order when one is overloaded (429/5xx) or too slow to
// answer. On a live call a quick answer from a smaller model beats silence.
const BUSY = new Set([429, 500, 502, 503, 504]);
const FIRST_BYTE_MS = Number(process.env.GEMINI_TIMEOUT_MS || 5000);

function modelPlan() {
  const fallbacks = (process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-flash-lite-latest')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const primary = config.gemini.model;
  // primary twice (a 503 spike often clears in a moment), then the fallbacks
  return [primary, primary, ...fallbacks.filter((m) => m !== primary)];
}

async function openStream(baseBody, signal) {
  const plan = modelPlan();
  const failures = [];
  for (let i = 0; i < plan.length; i++) {
    const model = plan[i];
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (i > 0 && plan[i] === plan[i - 1]) await new Promise((r) => setTimeout(r, 300));

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => ac.abort(), FIRST_BYTE_MS);
    try {
      const body = { ...baseBody, generationConfig: generationConfig(model) };
      const res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        res.model = model;
        res.attempts = failures;
        return res;
      }
      const text = await res.text().catch(() => '');
      const short = (text.match(/"message":\s*"([^"]+)"/) || [])[1] || text.slice(0, 160);
      // This model doesn't accept that thinking setting: try the next one, same model.
      if (res.status === 400 && /thinking/i.test(short)) {
        const next = (thinkingChoice.get(model) || 0) + 1;
        if (next < THINKING_VARIANTS.length) {
          thinkingChoice.set(model, next);
          i--;
          continue;
        }
      }
      failures.push(`${model} ${res.status}`);
      if (!BUSY.has(res.status)) throw new Error(`Gemini ${res.status} (${model}): ${short}`);
    } catch (err) {
      clearTimeout(timer);
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (err.name === 'AbortError') failures.push(`${model} timeout`);
      else if (/^Gemini \d/.test(err.message)) throw err;
      else failures.push(`${model} ${err.message}`);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
  throw new Error(`Gemini busy, every model failed: ${failures.join(', ')}`);
}

async function* streamReply({ system, history, tools, signal }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: toContents(history),
  };
  if (tools && tools.length) body.tools = [{ functionDeclarations: tools }];

  const res = await openStream(body, signal);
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
