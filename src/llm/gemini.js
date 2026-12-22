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

function generationConfig() {
  const g = { temperature: 0.6, maxOutputTokens: 400 };
  const env = process.env;
  if (env.GEMINI_THINKING_LEVEL) g.thinkingConfig = { thinkingLevel: env.GEMINI_THINKING_LEVEL };
  else if (env.GEMINI_THINKING_BUDGET) g.thinkingConfig = { thinkingBudget: Number(env.GEMINI_THINKING_BUDGET) };
  return g;
}

async function* streamReply({ system, history, tools, signal }) {
  const url = `${BASE}/models/${encodeURIComponent(config.gemini.model)}:streamGenerateContent?alt=sse`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: toContents(history),
    generationConfig: generationConfig(),
  };
  if (tools && tools.length) body.tools = [{ functionDeclarations: tools }];

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Gemini ${res.status}: ${text.slice(0, 300)}`);
  }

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
