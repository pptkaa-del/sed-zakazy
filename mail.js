'use strict';
/* «Почта»: a mailbox of a user — IMAP (folders, letters, flags, moving) and SMTP (sending), no outside packages.
   One IMAP connection per user is kept for a short while and its commands go one after another. */
const tls = require('node:tls');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');

const MAIL_PORTS = [993, 143, 465, 587, 25, 2525, 1143, 1025, 3143, 3025, 3465, 3993];   // the ports of mail servers (no other places of the net)

/* ---------- the modified UTF-7 of the folder names (RFC 3501) ---------- */
function mutf7Decode(s){ return String(s).replace(/&([^-]*)-/g, (m, b) => { if (!b) return '&'; const buf = Buffer.from(b.replace(/,/g, '/'), 'base64'); let o = ''; for (let i = 0; i + 1 < buf.length; i += 2) o += String.fromCharCode(buf.readUInt16BE(i)); return o; }); }
function mutf7Encode(s){ let o = '', run = ''; const flush = () => { if (!run) return; const b = Buffer.alloc(run.length * 2); for (let i = 0; i < run.length; i++) b.writeUInt16BE(run.charCodeAt(i), i * 2); o += '&' + b.toString('base64').replace(/=+$/, '').replace(/\//g, ',') + '-'; run = ''; };
  for (const ch of String(s)) { const c = ch.charCodeAt(0); if (c >= 0x20 && c <= 0x7e) { flush(); o += ch === '&' ? '&-' : ch; } else run += ch; } flush(); return o; }

/* ---------- IMAP ---------- */
const q = s => '"' + String(s).replace(/[\\"]/g, m => '\\' + m) + '"';
class Imap {
  constructor(o){ this.o = o; this.buf = Buffer.alloc(0); this.n = 0; this.cur = null; this.queue = Promise.resolve(); this.sel = null; this.caps = new Set(); this.dead = false; }
  async open(){
    const o = this.o, port = Number(o.port) || 993; if (!MAIL_PORTS.includes(port)) throw new Error('Недопустимый порт IMAP');
    const plain = o.sec === 'starttls' || o.sec === 'none';
    this.sock = await new Promise((ok, no) => { const s = plain ? net.connect({ host: o.host, port }) : tls.connect({ host: o.host, port, servername: o.host });
      const t = setTimeout(() => { s.destroy(); no(new Error('Сервер IMAP не отвечает')); }, 15000);
      s.once(plain ? 'connect' : 'secureConnect', () => { clearTimeout(t); ok(s); }); s.once('error', e => { clearTimeout(t); no(new Error('IMAP: ' + e.message)); }); });
    this.bind();
    await this.greet();
    if (o.sec === 'starttls') { await this.cmd('STARTTLS'); this.sock.removeAllListeners('data'); this.sock = await new Promise((ok, no) => { const s = tls.connect({ socket: this.sock, servername: o.host }); s.once('secureConnect', () => ok(s)); s.once('error', e => no(new Error('IMAP STARTTLS: ' + e.message))); }); this.bind(); }
    const r = await this.cmd('CAPABILITY'); this.capsFrom(r);
    try { await this.cmd(['LOGIN ', q(o.user), ' ', q(o.pass)]); } catch (e) { throw new Error('Почтовый сервер не принял логин или пароль' + (e.text ? ': ' + e.text : '') + '. Для Яндекса, Mail.ru и Gmail нужен пароль приложения.'); }
    this.capsFrom(await this.cmd('CAPABILITY'));
  }
  capsFrom(r){ for (const l of r.lines) { const s = l.text || ''; const m = s.match(/^\* CAPABILITY (.*)$/i); if (m) this.caps = new Set(m[1].toUpperCase().split(/\s+/)); } }
  bind(){ this.sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.pump(); }); this.sock.on('error', () => this.kill('Соединение с почтовым сервером прервано')); this.sock.on('close', () => this.kill('Соединение с почтовым сервером закрыто')); this.sock.setTimeout(120000, () => this.kill('Почтовый сервер не отвечает')); }
  kill(msg){ if (this.dead) return; this.dead = true; try { this.sock.destroy(); } catch {} const c = this.cur; this.cur = null; if (c) c.no(Object.assign(new Error(msg), { conn: true })); if (this.greetW) this.greetW.no(new Error(msg)); }
  greet(){ return new Promise((ok, no) => { this.greetW = { ok, no }; this.pump(); }); }
  // the stream → logical lines: a line that ends with {n} is followed by n bytes of a literal and then goes on
  pump(){
    for (;;) {
      if (!this.line) this.line = { parts: [], text: '' };
      if (this.need != null) { if (this.buf.length < this.need) return; this.line.parts.push(this.buf.subarray(0, this.need)); this.line.text += '\u0000L' + (this.line.parts.length - 1) + '\u0000'; this.buf = this.buf.subarray(this.need); this.need = null; continue; }
      const i = this.buf.indexOf('\r\n'); if (i < 0) return; const s = this.buf.subarray(0, i).toString('latin1'); this.buf = this.buf.subarray(i + 2);
      const m = s.match(/\{(\d+)\+?\}$/); if (m) { this.line.text += s.slice(0, -m[0].length); this.need = Number(m[1]); continue; }
      this.line.text += s; const L = this.line; this.line = null; this.got(L);
    }
  }
  got(L){
    if (this.greetW) { const w = this.greetW; this.greetW = null; return /^\* (OK|PREAUTH)/i.test(L.text) ? w.ok() : w.no(new Error('Сервер IMAP отказал: ' + L.text.slice(0, 200))); }
    const c = this.cur; if (!c) return;
    if (L.text.startsWith('+')) { if (c.cont) c.cont(); return; }
    if (L.text.startsWith(c.tag + ' ')) { this.cur = null; const m = L.text.slice(c.tag.length + 1).match(/^(OK|NO|BAD)\s*(.*)$/i) || [];
      if ((m[1] || '').toUpperCase() === 'OK') c.ok({ lines: c.lines, text: m[2] || '' }); else c.no(Object.assign(new Error('IMAP: ' + (m[2] || L.text).slice(0, 300)), { text: (m[2] || '').slice(0, 300) })); return; }
    c.lines.push(L);
  }
  // a command: a string, or parts where a Buffer goes as a literal (after «+» from the server)
  cmd(parts){ const run = () => new Promise((ok, no) => {
      if (this.dead) return no(Object.assign(new Error('Соединение с почтовым сервером закрыто'), { conn: true }));
      const tag = 'A' + (++this.n), P = typeof parts === 'string' ? [parts] : parts; this.cur = { tag, lines: [], ok, no };
      const chunks = []; let cur = tag + ' '; for (const p of P) { if (Buffer.isBuffer(p)) { chunks.push(cur + '{' + p.length + '}\r\n'); cur = ''; chunks.push(p); } else cur += p; } chunks.push(cur + '\r\n');
      let k = 0; const next = () => { while (k < chunks.length) { const ch = chunks[k++]; this.sock.write(ch); if (typeof ch === 'string' && ch.endsWith('}\r\n')) { this.cur.cont = next; return; } } };
      next(); });
    const p = this.queue.then(run, run); this.queue = p.catch(() => {}); return p; }
  async select(box){ if (this.sel === box) return this.selInfo; const r = await this.cmd(['SELECT ', q(mutf7Encode(box))]); let exists = 0; for (const l of r.lines) { const m = l.text.match(/^\* (\d+) EXISTS/i); if (m) exists = Number(m[1]); } this.sel = box; this.selInfo = { exists }; return this.selInfo; }
  close(){ if (this.dead) return; try { this.sock.write('Z LOGOUT\r\n'); } catch {} setTimeout(() => this.kill('closed'), 300); }
}

/* the parser of IMAP data: atoms, "strings", literals, (lists), NIL */
function parseData(L, from = 0){ const s = L.text, out = []; let i = from; const st = [out];
  while (i < s.length) { const c = s[i];
    if (c === ' ') { i++; continue; }
    if (c === '(' || c === '[') { const a = []; st[st.length - 1].push(a); st.push(a); i++; continue; }
    if (c === ')' || c === ']') { if (st.length > 1) st.pop(); i++; continue; }
    if (c === '"') { let j = i + 1, v = ''; while (j < s.length && s[j] !== '"') { if (s[j] === '\\') j++; v += s[j++]; } st[st.length - 1].push(Buffer.from(v, 'latin1')); i = j + 1; continue; }
    if (c === '\u0000') { const j = s.indexOf('\u0000', i + 1); st[st.length - 1].push(L.parts[Number(s.slice(i + 2, j))]); i = j + 1; continue; }
    let j = i; while (j < s.length && !' ()[]"\u0000'.includes(s[j])) j++; if (j === i) { i++; continue; } const a = s.slice(i, j); st[st.length - 1].push(a.toUpperCase() === 'NIL' ? null : a); i = j; }
  return out; }
const str = v => v == null ? '' : Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
// «* 12 FETCH (UID 5 FLAGS (\Seen) BODY[HEADER.FIELDS (...)] {n}…)» → { UID: '5', FLAGS: [...], 'BODY[HEADER.FIELDS': Buffer … }
function fetchItems(L){ const m = L.text.match(/^\* \d+ FETCH /i); if (!m) return null; const d = parseData(L, m[0].length)[0] || [], o = {};
  for (let i = 0; i < d.length; i++) { const k = String(d[i]).toUpperCase();
    if (k === 'BODY' || k === 'BODY.PEEK' || k === 'RFC822' || k === 'BINARY') { if (Array.isArray(d[i + 1])) i++; o.BODY = d[++i]; continue; }
    o[k] = d[++i]; }
  return o; }

/* ---------- MIME ---------- */
const decText = (buf, cs) => { cs = String(cs || 'utf-8').toLowerCase().replace(/^(x-|cp)?-?(125\d)$/, 'windows-$2').replace(/^cp866$/, 'ibm866');
  if (cs === 'utf8') cs = 'utf-8'; if (/^(us-)?ascii$/.test(cs)) cs = 'utf-8'; try { return new TextDecoder(cs).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); } };
const qpDec = (s, hdr) => { const b = []; s = hdr ? s.replace(/_/g, ' ') : s.replace(/=\r?\n/g, ''); for (let i = 0; i < s.length; i++) { if (s[i] === '=' && /^[0-9a-f]{2}$/i.test(s.slice(i + 1, i + 3))) { b.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; } else b.push(s.charCodeAt(i) & 255); } return Buffer.from(b); };
// =?charset?B|Q?...?= in the headers (neighbouring words go together; a bad one stays as it is)
function decWords(s){ s = String(s || ''); const raw = Buffer.from(s, 'latin1'); if (/[\x80-\xff]/.test(s)) s = decText(raw, 'utf-8');
  return s.replace(/(=\?[^?]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi, '$1').replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bq])\?([^?]*)\?=/gi, (m, cs, e, t) => { try { return decText(e.toLowerCase() === 'b' ? Buffer.from(t, 'base64') : qpDec(t, true), cs); } catch { return m; } }); }
function headers(raw){ const H = {}; String(raw).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).forEach(l => { const i = l.indexOf(':'); if (i < 1) return; const k = l.slice(0, i).trim().toLowerCase(); (H[k] = H[k] || []).push(l.slice(i + 1).trim()); }); return H; }
const h1 = (H, k) => (H[k] || [])[0] || '';
// «text/plain; charset="utf-8"; name*=UTF-8''%D0%A4» → { value, params } (RFC 2231 too)
function hparams(v){ const parts = []; let cur = '', inq = false; for (const c of String(v)) { if (c === '"') inq = !inq; if (c === ';' && !inq) { parts.push(cur); cur = ''; } else cur += c; } parts.push(cur);
  const P = {}, ext = {}; parts.slice(1).forEach(p => { const i = p.indexOf('='); if (i < 0) return; let k = p.slice(0, i).trim().toLowerCase(), val = p.slice(i + 1).trim(); if (val.startsWith('"')) val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    const m = k.match(/^([^*]+)\*(\d+)?(\*)?$/); if (m && (m[2] != null || m[3])) { (ext[m[1]] = ext[m[1]] || []).push({ n: Number(m[2] || 0), v: val, enc: !!m[3] }); } else P[k] = val; });
  for (const [k, L] of Object.entries(ext)) { L.sort((a, b) => a.n - b.n); let cs = 'utf-8', txt = ''; L.forEach((x, i) => { let v = x.v; if (x.enc && i === 0) { const m = v.match(/^([^']*)'[^']*'(.*)$/); if (m) { cs = m[1] || cs; v = m[2]; } } txt += x.enc ? v : encodeURIComponent(v); });
    try { P[k] = decText(Buffer.from(txt.replace(/%([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1'), cs); } catch { P[k] = txt; } }
  for (const k of Object.keys(P)) P[k] = decWords(P[k]);
  return { value: parts[0].trim().toLowerCase(), params: P }; }
function bodyBuf(raw, cte){ cte = String(cte || '').toLowerCase(); if (cte === 'base64') return Buffer.from(raw.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64'); if (cte === 'quoted-printable') return qpDec(raw.toString('latin1')); return raw; }
function splitHB(buf){ let i = buf.indexOf('\r\n\r\n'), n = 4; const j = buf.indexOf('\n\n'); if (i < 0 || (j >= 0 && j < i)) { i = j; n = 2; } return i < 0 ? [buf, Buffer.alloc(0)] : [buf.subarray(0, i), buf.subarray(i + n)]; }
// the parts of a letter: text, html, attachments (inline pictures have a cid)
function parseMime(buf, out = { text: '', html: '', atts: [] }, depth = 0){
  const [hb, body] = splitHB(buf), H = headers(hb.toString('latin1')), ct = hparams(h1(H, 'content-type') || 'text/plain'), cd = hparams(h1(H, 'content-disposition')), cte = h1(H, 'content-transfer-encoding');
  if (depth === 0) out.H = H;
  if (ct.value.startsWith('multipart/') && ct.params.boundary && depth < 12) { const b = Buffer.from('--' + ct.params.boundary), parts = []; let i = body.indexOf(b);
    while (i >= 0) { let s = i + b.length; if (body.subarray(s, s + 2).toString() === '--') break; if (body[s] === 13) s++; if (body[s] === 10) s++; const e = body.indexOf(b, s); if (e < 0) { parts.push(body.subarray(s)); break; } let ee = e; if (body[ee - 1] === 10) ee--; if (body[ee - 1] === 13) ee--; parts.push(body.subarray(s, ee)); i = e; }
    const alt = ct.value === 'multipart/alternative'; for (const p of parts) { const sub = parseMime(p, alt ? { text: '', html: '', atts: [] } : out, depth + 1); if (alt) { if (sub.text) out.text = out.text || sub.text; if (sub.html) out.html = out.html || sub.html; out.atts.push(...sub.atts); } }
    return out; }
  if (ct.value === 'message/rfc822' && cd.value !== 'attachment' && depth < 12) { const inner = parseMime(bodyBuf(body, cte), { text: '', html: '', atts: [] }, depth + 1); const sh = inner.H || {};
    const head = `\n\n---------- Вложенное письмо ----------\nОт: ${decWords(h1(sh, 'from'))}\nТема: ${decWords(h1(sh, 'subject'))}\nДата: ${h1(sh, 'date')}\n\n`; out.text += head + (inner.text || ''); if (inner.html) out.html += '<hr><p>' + head.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') + '</p>' + inner.html; out.atts.push(...inner.atts); return out; }
  const name = cd.params.filename || ct.params.name || '', data = bodyBuf(body, cte), cid = h1(H, 'content-id').replace(/^<|>$/g, '');
  if (!name && cd.value !== 'attachment' && (ct.value === 'text/plain' || ct.value === 'text/html')) { const t = decText(data, ct.params.charset); if (ct.value === 'text/html') out.html += t; else out.text += (out.text ? '\n' : '') + t; return out; }
  out.atts.push({ name: name || (cid ? 'image' : 'attachment') + (ct.value.includes('/') && !name ? '.' + ct.value.split('/')[1].replace(/[^a-z0-9]/g, '').slice(0, 5) : ''), type: ct.value, size: data.length, cid, inline: cd.value === 'inline' || (!!cid && !cd.value), data });
  return out; }
// «"Иван" <a@b.ru>, c@d.ru» → [{ name, addr }]
function addrs(v){ const s = decWords(v), out = []; let cur = '', inq = false, ang = 0; for (const c of s) { if (c === '"') inq = !inq; if (c === '<') ang++; if (c === '>') ang--; if ((c === ',' || c === ';') && !inq && ang <= 0) { out.push(cur); cur = ''; } else cur += c; } out.push(cur);
  return out.map(x => x.trim()).filter(Boolean).map(x => { const m = x.match(/^(.*)<([^>]*)>\s*$/); return m ? { name: m[1].trim().replace(/^"|"$/g, '').trim(), addr: m[2].trim() } : { name: '', addr: x.replace(/^"|"$/g, '') }; }); }

/* ---------- SMTP ---------- */
function smtpConn(o){ const port = Number(o.port) || 465; if (!MAIL_PORTS.includes(port)) return Promise.reject(new Error('Недопустимый порт SMTP'));
  const secure = o.sec !== 'starttls' && o.sec !== 'none';
  return new Promise((ok, no) => { const s = secure ? tls.connect({ host: o.host, port, servername: o.host }) : net.connect({ host: o.host, port }); const t = setTimeout(() => { s.destroy(); no(new Error('Сервер SMTP не отвечает')); }, 15000);
    s.once(secure ? 'secureConnect' : 'connect', () => { clearTimeout(t); ok(s); }); s.once('error', e => { clearTimeout(t); no(new Error('SMTP: ' + e.message)); }); }); }
function smtpReader(sock){ let buf = '', lines = [], waiter = null; const R = { sock };
  const on = d => { buf += d.toString('latin1'); let i; while ((i = buf.indexOf('\r\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 2); lines.push(l); if (/^\d{3} /.test(l) || /^\d{3}$/.test(l)) { const all = lines; lines = []; if (waiter) { const w = waiter; waiter = null; w.ok({ code: Number(l.slice(0, 3)), text: all.map(x => x.slice(4)).join('\n') }); } else R.early = { code: Number(l.slice(0, 3)), text: all.map(x => x.slice(4)).join('\n') }; } } };
  R.bind = s => { R.sock = s; s.on('data', on); s.on('error', e => { if (waiter) { waiter.no(new Error('SMTP: ' + e.message)); waiter = null; } }); s.setTimeout(60000, () => { s.destroy(); if (waiter) { waiter.no(new Error('Сервер SMTP не отвечает')); waiter = null; } }); };
  R.read = () => new Promise((ok, no) => { if (R.early) { const e = R.early; R.early = null; return ok(e); } waiter = { ok, no }; });
  R.say = async (line, want) => { if (line != null) R.sock.write(line + '\r\n'); const r = await R.read(); if (want && !want.includes(r.code)) throw Object.assign(new Error(`SMTP ${r.code}: ${r.text.slice(0, 300)}`), { code: r.code }); return r; };
  R.unbind = () => R.sock.removeListener('data', on);
  R.bind(sock); return R; }
async function smtpSession(o, fn){ let s = await smtpConn(o), R = smtpReader(s);
  try { await R.say(null, [220]); const host = (os.hostname() || 'localhost').replace(/[^\w.-]/g, '') || 'localhost'; let e = await R.say('EHLO ' + host, [250]);
    if (o.sec === 'starttls') { await R.say('STARTTLS', [220]); R.unbind(); s = await new Promise((ok, no) => { const t = tls.connect({ socket: s, servername: o.host }); t.once('secureConnect', () => ok(t)); t.once('error', er => no(new Error('SMTP STARTTLS: ' + er.message))); }); R.bind(s); e = await R.say('EHLO ' + host, [250]); }
    const auth = (e.text.match(/^AUTH[ =](.*)$/im) || [])[1] || '';
    try { if (/PLAIN/i.test(auth) || !/LOGIN/i.test(auth)) await R.say('AUTH PLAIN ' + Buffer.from('\0' + o.user + '\0' + o.pass).toString('base64'), [235]);
      else { await R.say('AUTH LOGIN', [334]); await R.say(Buffer.from(o.user).toString('base64'), [334]); await R.say(Buffer.from(o.pass).toString('base64'), [235]); } }
    catch (er) { throw new Error('Сервер отправки (SMTP) не принял логин или пароль: ' + er.message.replace(/^SMTP /, '')); }
    return await fn(R);
  } finally { try { s.write('QUIT\r\n'); } catch {} setTimeout(() => { try { s.destroy(); } catch {} }, 500); } }
// the header words: plain ASCII stays, anything else — =?UTF-8?B?…?=
const encWord = s => /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
const encAddr = a => a.name ? `${/^[\x20-\x7e]*$/.test(a.name) ? '"' + a.name.replace(/["\\]/g, '') + '"' : encWord(a.name)} <${a.addr}>` : a.addr;
const b64lines = b => b.toString('base64').replace(/.{76}/g, '$&\r\n');
function buildMessage(m){ const bnd = '=_sed_' + crypto.randomBytes(12).toString('hex'), dom = (m.from.addr.split('@')[1] || 'localhost').replace(/[^\w.-]/g, '');
  const id = `<${crypto.randomBytes(12).toString('hex')}@${dom}>`;
  const H = [`From: ${encAddr(m.from)}`, `To: ${m.to.map(encAddr).join(', ')}`, ...(m.cc.length ? [`Cc: ${m.cc.map(encAddr).join(', ')}`] : []), `Subject: ${encWord(m.subject || '')}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: ${id}`, 'MIME-Version: 1.0',
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`, `References: ${[m.references, m.inReplyTo].filter(Boolean).join(' ').slice(-900)}`] : [])];
  const textPart = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(Buffer.from(m.text || '', 'utf8'))}`;
  if (!m.atts.length) return { id, raw: Buffer.from(H.join('\r\n') + '\r\n' + textPart + '\r\n', 'utf8') };
  const fn = n => `name="${encWord(n).replace(/"/g, '')}"`;
  const parts = m.atts.map(a => { const e = encodeURIComponent(a.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    return `Content-Type: ${(a.type || 'application/octet-stream').replace(/[^\w.+/-]/g, '') || 'application/octet-stream'}; ${fn(a.name)}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${encWord(a.name).replace(/"/g, '')}"; filename*=UTF-8''${e}\r\n\r\n${b64lines(a.data)}`; });
  const raw = H.join('\r\n') + `\r\nContent-Type: multipart/mixed; boundary="${bnd}"\r\n\r\nThis is a multi-part message in MIME format.\r\n` + [textPart, ...parts].map(p => `--${bnd}\r\n${p}\r\n`).join('') + `--${bnd}--\r\n`;
  return { id, raw: Buffer.from(raw, 'utf8') }; }
async function smtpSend(o, m){ const msg = buildMessage(m), rcpt = [...m.to, ...m.cc, ...m.bcc].map(a => a.addr);
  await smtpSession(o, async R => { await R.say(`MAIL FROM:<${m.from.addr}>`, [250]); for (const a of rcpt) await R.say(`RCPT TO:<${a}>`, [250, 251]); await R.say('DATA', [354]);
    const body = msg.raw.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..'); R.sock.write(Buffer.from(body, 'latin1')); await R.say((body.endsWith('\r\n') ? '' : '\r\n') + '.', [250]); });
  return msg; }

module.exports = { Imap, parseData, fetchItems, str, mutf7Decode, mutf7Encode, parseMime, headers, h1, hparams, decWords, addrs, smtpSession, smtpSend, buildMessage, MAIL_PORTS, q };
