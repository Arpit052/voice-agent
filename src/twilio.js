// Twilio glue: TwiML for incoming calls, request signature checks, and
// outbound calls. Plain fetch, no SDK.
const crypto = require('crypto');
const config = require('./config');
const agent = require('./agent');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function relayUrl(host) {
  const base = config.publicUrl || `https://${host}`;
  return base.replace(/^http/, 'ws') + '/relay';
}

function twiml(host) {
  const v = config.voice;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="${esc(relayUrl(host))}"
      welcomeGreeting="${esc(agent.greeting)}"
      language="${esc(v.language)}"
      ttsProvider="${esc(v.ttsProvider)}"
      voice="${esc(v.voice)}"
      transcriptionProvider="${esc(v.transcriptionProvider)}"
      interruptible="any"
      dtmfDetection="true" />
  </Connect>
</Response>`;
}

// https://www.twilio.com/docs/usage/webhooks/webhooks-security
function expectedSignature(url, params = {}) {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return crypto.createHmac('sha1', config.twilio.authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

function isValidSignature(signature, url, params) {
  if (!config.twilio.validateSignature || !config.twilio.authToken) return true;
  if (!signature) return false;
  const expected = Buffer.from(expectedSignature(url, params));
  const given = Buffer.from(String(signature));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function publicRequestUrl(req, scheme = 'https') {
  if (config.publicUrl) {
    const base = scheme === 'wss' ? config.publicUrl.replace(/^http/, 'ws') : config.publicUrl;
    return base + req.url;
  }
  return `${scheme}://${req.headers.host}${req.url}`;
}

async function placeCall(to, host) {
  if (!config.twilioReady) throw new Error('Twilio is not configured');
  const { accountSid, authToken, phoneNumber } = config.twilio;
  const body = new URLSearchParams({ To: to, From: phoneNumber, Twiml: twiml(host) });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`, {
    method: 'POST',
    headers: {
      authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message || `Twilio ${res.status}`);
  return { sid: json.sid, status: json.status };
}

module.exports = { twiml, isValidSignature, publicRequestUrl, placeCall, expectedSignature };
