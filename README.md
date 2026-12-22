# Untitled agent

A phone agent you can actually talk to. It answers a real call on Twilio, holds a natural conversation, takes actions while you talk, and lets you cut in mid-sentence.

> Working name. The persona and tools in `src/agent/` are placeholders until the final idea is chosen.

## What's in it

- **Real-time voice over Twilio Conversation Relay.** Twilio handles speech-to-text, text-to-speech and turn-taking. The server streams the model's reply token by token, so the caller hears the first words quickly.
- **Interruptions handled properly.** When the caller talks over the agent, generation stops at once, and the model is told exactly what the caller heard before they cut in.
- **Tools mid-call.** The agent can look things up and take actions (function calling). While a tool runs, it says a short filler line so the caller never hears dead air.
- **Live dashboard.** Every call shows up as it happens: transcript, partial speech, tool calls with timings, interruptions, and first-word latency per reply (median and slowest 10%).
- **Browser test caller.** Talk to the agent from the browser, no phone needed. It uses the same protocol and the same server code path as a phone call.
- **"Call me" button.** Enter a number and the agent rings you (protected by an access code).
- **Works offline too.** Without a Gemini key, a small demo brain runs instead, so everything can be tried with no keys and no cost.

## How a call flows

```
Caller ── phone ──> Twilio ──(speech to text)──> /relay WebSocket ──> agent session ──> Gemini (streaming + tools)
Caller <── voice ── Twilio <──(text to speech)── text tokens <──────────┘
                                                     └──> dashboard (Server-Sent Events)
```

## Run it

Needs Node 20 or newer.

```bash
npm install
cp .env.example .env     # optional: add keys
npm run dev              # http://localhost:3000
npm test                 # end-to-end check against a simulated Twilio call
```

Open the page, press **Start a test call**, and talk (Chrome or Edge for voice input), or type as the caller.

## Connect a real phone number

1. Deploy the server somewhere with a public https URL (Render, Railway, Fly.io), or run `ngrok http 3000` locally. Set `PUBLIC_URL`.
2. In the Twilio Console, buy a number and set its **Voice webhook** ("A call comes in") to `POST https://YOUR-URL/twiml`.
3. Put `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_PHONE_NUMBER` in `.env`. Requests from Twilio are checked with the `X-Twilio-Signature` header.
4. Call the number. The call appears on the dashboard live.

## Project layout

```
server.js            HTTP routes, WebSocket upgrade, rate limits
src/relay.js         one conversation: streaming, interruptions, tools, latency
src/llm/gemini.js    Gemini streaming with function calls (no SDK)
src/llm/demo.js      offline demo brain
src/agent/           persona, voice rules and tools  <- idea-specific
src/twilio.js        TwiML, signature check, outbound calls
src/store.js         call records + live event bus
public/              dashboard, voice orb, browser caller
test/relay.test.js   simulated Twilio call, end to end
```

## License

MIT
