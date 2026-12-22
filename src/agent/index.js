// The agent: who it is, how it talks, and what it can do.
// Everything idea-specific lives in this folder. Swap the persona and tools
// once the final idea is chosen; the engine does not need to change.
const persona = require('./persona');
const tools = require('./tools');

// Rules every phone agent needs, whatever the persona.
const VOICE_RULES = `
You are speaking on a live phone call. Your words are turned into speech.
- Keep each reply to one or two short sentences. Ask one question at a time.
- No markdown, lists, emojis, URLs or symbols. Write numbers the way they are said ("four thirty pm", "two hundred rupees").
- Reply in the caller's language. If they mix Hindi and English, you may too.
- If you did not catch something, ask again briefly instead of guessing.
- Never invent facts, prices, times or names. Use a tool, or say you will check.
- Answer what the caller actually asked. Don't keep pushing the same offer or repeat yourself.
- Ending the call: if the caller asks to end, cut, disconnect or hang up the call (in any language, e.g. "call cut karo", "phone rakho", "bye"), or says they are done, say one short goodbye and call end_call in the same reply. Never argue or ask again.
- Speech-to-text can mishear. If a sentence looks garbled but mentions cutting or ending the call, treat it as a request to end.
`.trim();

// Fast path: a clear "end the call" request hangs up without waiting on the
// model, so a busy or confused model can never trap the caller on the line.
const HANG_UP = [
  /\b(cut|end|stop|close|disconnect|drop|finish)\b[\w\s]{0,20}\b(call|phone|line)\b/i,
  /\b(call|phone)\b[\w\s]{0,12}\b(cut|kaat|kat|band|rakh|rakho|end|disconnect)\b/i,
  /\bhang\s?up\b/i,
  /^\s*(ok(ay)?[\s,]*)?(bye|goodbye|bye bye|alvida)[\s.!]*$/i,
];
const wantsToHangUp = (text) => HANG_UP.some((r) => r.test(text || ''));

function systemPrompt(ctx) {
  const now = new Date().toLocaleString('en-IN', { timeZone: persona.timeZone, dateStyle: 'full', timeStyle: 'short' });
  return [persona.instructions.trim(), VOICE_RULES, `Current date and time: ${now}.`, ctx.from ? `Caller number: ${ctx.from}.` : '']
    .filter(Boolean)
    .join('\n\n');
}

module.exports = {
  name: persona.name,
  greeting: persona.greeting,
  goodbye: persona.goodbye || 'Okay, thank you for calling. Goodbye!',
  wantsToHangUp,
  filler: persona.filler || 'One moment.',
  holdOn: persona.holdOn || 'Just a second.',
  systemPrompt,
  tools: tools.declarations,
  runTool: tools.run,
  demoScript: persona.demoScript,
};
