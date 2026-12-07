// Assistant JARVIS, stage 1: a private Telegram bot (phone + PC) for the owner only.
//  - pushes an alert when a paper trade opens or closes, and a daily report;
//  - /status /open /trades /jarvis /help, and free chat (Claude answers in the owner's language, knowing the desk status).
// It can NOT place, change or close trades, send e-mail or post anywhere (no such access in this stage). Needs TELEGRAM_BOT_TOKEN (+ TELEGRAM_OWNER_ID; until that is set the bot only tells
// the sender their chat id, nothing else) and, for free chat, ANTHROPIC_API_KEY. Only messages from the owner's chat id are ever answered with desk information.
'use strict';
const ASSIST = `You are JARVIS, the owner's personal assistant, chatting on Telegram. Reply in the language the owner writes in (Hinglish if they write Hinglish), short and direct, no flattery; give a clear view and say plainly when you are unsure.
You currently only know the paper-trading desk status given below. You have NO access yet to e-mail, social media, calendar or the internet, and you cannot place or change trades: never claim to have done something you cannot do; say what the owner can do instead.
Paper-trading results are experiments, not advice to risk real money; live trading is off.`;
function createBot({ token, ownerId, fetchFn = fetch, getStatus, claude, log }) {
  const api = async (method, body, ms = 15000) => { const r = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) }); const j = await r.json(); if (!j.ok) throw new Error(`${method}: ${j.description || r.status}`); return j.result; };
  const send = (chat, text) => api('sendMessage', { chat_id: chat, text: String(text).slice(0, 3900) });
  const history = []; let offset = 0, stopped = false, warnedUnauth = new Set();
  async function onMessage(m) {
    const chat = m.chat && m.chat.id, text = (m.text || '').trim(); if (!chat || !text) return;
    if (!ownerId) return send(chat, `Setup: your chat id is ${chat}. Put it in TELEGRAM_OWNER_ID on the server and restart. Until then I do not share anything.`);
    if (String(chat) !== String(ownerId)) { if (!warnedUnauth.has(chat)) { warnedUnauth.add(chat); await send(chat, 'Not authorized.'); } return; }
    const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
    if (cmd === '/start' || cmd === '/help') return send(chat, 'Jarvis here. Commands: /status (desk summary), /open (open trades), /trades (last closed), /jarvis (AI trader decisions). Or just write to me. I send alerts when a paper trade opens or closes, and a daily report at 08:00 Dubai.');
    if (cmd === '/status') return send(chat, getStatus('status'));
    if (cmd === '/open') return send(chat, getStatus('open'));
    if (cmd === '/trades') return send(chat, getStatus('trades'));
    if (cmd === '/jarvis') return send(chat, getStatus('jarvis'));
    if (!claude) return send(chat, 'Chat needs ANTHROPIC_API_KEY on the server. Commands still work: /help');
    history.push({ role: 'user', content: text }); while (history.length > 12) history.shift();
    try { await api('sendChatAction', { chat_id: chat, action: 'typing' }); } catch {}
    const reply = await claude(ASSIST + '\n\nDesk status now:\n' + getStatus('status') + '\n' + getStatus('open'), history);
    history.push({ role: 'assistant', content: reply }); await send(chat, reply);
  }
  async function loop() {
    while (!stopped) {
      try { const ups = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, 40000); for (const u of ups) { offset = u.update_id + 1; if (u.message) { try { await onMessage(u.message); } catch (e) { log('error', 'Telegram message: ' + e.message); } } } }
      catch (e) { if (!stopped) { log('error', 'Telegram poll: ' + e.message); await new Promise((r) => setTimeout(r, 8000)); } }
    }
  }
  return { start() { loop(); }, stop() { stopped = true; }, notify: (text) => (ownerId ? send(ownerId, text).catch((e) => log('error', 'Telegram notify: ' + e.message)) : null), onMessage };
}
async function claudeChat(system, messages, fetchFn = fetch) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) throw new Error('no ANTHROPIC_API_KEY');
  const r = await fetchFn('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(90000), headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.ASSISTANT_MODEL || process.env.JARVIS_MODEL || 'claude-sonnet-5-5', max_tokens: 700, system, messages }) });
  if (!r.ok) throw new Error('Anthropic API ' + r.status); const j = await r.json(); return (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim() || '(no answer)';
}
module.exports = { createBot, claudeChat };
