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
- When the caller's need is fully handled and they are done, say a short goodbye and call end_call.
`.trim();

function systemPrompt(ctx) {
  const now = new Date().toLocaleString('en-IN', { timeZone: persona.timeZone, dateStyle: 'full', timeStyle: 'short' });
  return [persona.instructions.trim(), VOICE_RULES, `Current date and time: ${now}.`, ctx.from ? `Caller number: ${ctx.from}.` : '']
    .filter(Boolean)
    .join('\n\n');
}

module.exports = {
  name: persona.name,
  greeting: persona.greeting,
  filler: persona.filler || 'One moment.',
  holdOn: persona.holdOn || 'Just a second.',
  systemPrompt,
  tools: tools.declarations,
  runTool: tools.run,
  demoScript: persona.demoScript,
};
