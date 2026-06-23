// Medicity WhatsApp QR engine
// Links a WhatsApp number by QR (like WhatsApp Web), relays messages to/from the CRM.
// Incoming messages are written to Supabase (wa_messages); the CRM reads them live.
// NOTE: This uses WhatsApp unofficially (Baileys). Use a number you can risk; bulk/spam can get it banned.

import express from 'express';
import qrcode from 'qrcode';
import pino from 'pino';
import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';

const PORT   = process.env.PORT || 8080;
const TOKEN  = process.env.ENGINE_TOKEN  || 'change-me';          // shared secret the CRM sends
const SB_URL = process.env.SUPABASE_URL  || '';                  // https://xxxx.supabase.co
const SB_KEY = process.env.SUPABASE_KEY  || '';                  // publishable key

let sock = null, curQR = null, connected = false, lastErr = '', starting = false;

async function sbInsert(row){
  if(!SB_URL || !SB_KEY) return;
  try{
    await fetch(SB_URL + '/rest/v1/wa_messages', {
      method:'POST',
      headers:{ apikey:SB_KEY, Authorization:'Bearer '+SB_KEY, 'Content-Type':'application/json', Prefer:'return=minimal' },
      body: JSON.stringify(row)
    });
  }catch(e){ console.error('supabase insert failed:', e.message); }
}

async function start(){
  if (starting) return;          // only one socket at a time (prevents reconnect storms)
  starting = true;
  let state, saveCreds, version;
  try {
    ({ state, saveCreds } = await useMultiFileAuthState('auth'));   // session persisted in ./auth
    ({ version } = await fetchLatestBaileysVersion());
  } catch(e){ starting=false; lastErr='init '+e.message; console.error('init error', e.message); setTimeout(start, 5000); return; }
  sock = makeWASocket({ version, auth: state, logger: pino({ level:'silent' }), browser: ['Medicity CRM','Chrome','1.0'] });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) { curQR = await qrcode.toDataURL(qr); console.log('QR ready — scan it in the CRM WhatsApp tab'); }
    if (connection === 'open') { connected = true; curQR = null; lastErr=''; console.log('✅ WhatsApp connected'); }
    if (connection === 'close') {
      connected = false; starting = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      lastErr = 'closed ('+code+')';
      if (code === DisconnectReason.loggedOut) { curQR=null; console.log('Logged out — clearing session to allow re-link.'); try{ const fs=await import('fs'); fs.rmSync('auth',{recursive:true,force:true}); }catch(e){} setTimeout(start, 3000); }
      else { console.log('connection closed ('+code+') — reconnecting in 5s'); setTimeout(start, 5000); }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      const jid = m.key.remoteJid || '';
      if (jid.endsWith('@g.us') || jid === 'status@broadcast') continue; // skip groups & status
      if (m.key.fromMe) continue; // outgoing handled by /send (avoid duplicates)
      const text = m.message?.conversation
        || m.message?.extendedTextMessage?.text
        || m.message?.imageMessage?.caption
        || m.message?.videoMessage?.caption || '';
      const phone = jid.split('@')[0].replace(/[^0-9]/g,'');
      if (!phone) continue;
      await sbInsert({
        id: (m.key.id || ('i'+Date.now())) + '_i',
        phone, name: m.pushName || '', from_me: false,
        text: text || '[media/other message]',
        ts: new Date((Number(m.messageTimestamp)||Date.now()/1000) * 1000).toISOString()
      });
    }
  });
}
start();

// ---- HTTP API the CRM calls ----
const app = express();
app.use(express.json({ limit:'2mb' }));
app.use((req,res,next)=>{ res.set('Access-Control-Allow-Origin','*'); res.set('Access-Control-Allow-Headers','content-type,x-engine-token'); res.set('Access-Control-Allow-Methods','GET,POST,OPTIONS'); if(req.method==='OPTIONS') return res.end(); next(); });
const auth = (req,res,next)=>{ if((req.headers['x-engine-token']||req.query.token)!==TOKEN) return res.status(401).json({error:'unauthorized'}); next(); };

app.get('/status', auth, (req,res)=> res.json({ connected, hasQR: !!curQR, lastErr }));
app.get('/qr',     auth, (req,res)=> res.json({ connected, qr: curQR }));            // qr = data:image PNG or null
app.post('/send',  auth, async (req,res)=>{
  try{
    const { to, text } = req.body || {};
    if(!to || !text) return res.status(400).json({ error:'to & text required' });
    if(!connected || !sock) return res.status(409).json({ error:'WhatsApp not connected — scan the QR first' });
    const num = String(to).replace(/[^0-9]/g,'');
    await sock.sendMessage(num + '@s.whatsapp.net', { text });
    await sbInsert({ id:'out_'+Date.now()+'_'+Math.random().toString(36).slice(2,6), phone:num, name:'', from_me:true, text, ts:new Date().toISOString() });
    res.json({ ok:true });
  }catch(e){ res.status(500).json({ error:e.message }); }
});

app.listen(PORT, ()=> console.log('WhatsApp engine listening on :'+PORT));
