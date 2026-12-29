#!/usr/bin/env node
'use strict';
/*
 * Управление предприятием — сервер.
 * Только встроенные модули Node.js (22+), без npm-зависимостей.
 *
 *   node server.js                         запустить сервер
 *   node server.js useradd <логин> <роль> "<Имя>" [пароль]
 *   node server.js passwd  <логин> [пароль]
 *   node server.js userdel <логин>
 *   node server.js unblock <логин>         снять блокировку
 *   node server.js users
 *   node server.js backup  [файл.json]     выгрузить все записи основной организации в JSON
 *   node server.js orgs                    организации и их состояние
 *   node server.js orgunblock <id>         снять блокировку организации и срок
 *   node server.js archive [код]           резервная копия всей системы или организации (папка backups)
 *   node server.js restore <файл.zip> [код] восстановить систему или организацию из копии
 *
 * Настройки берутся из переменных окружения и из файла sed.env рядом с server.js
 * (строки вида КЛЮЧ=значение; переменные окружения важнее файла).
 *
 * Роли: admin, manager, accountant, user (руководитель), worker (работник), viewer.
 * Организации: у каждой свои данные и пользователи. «Основная» хранится прямо в DATA_DIR,
 * остальные — в DATA_DIR/orgs/<id>/. Администратор системы (флаг sys) заводит и блокирует организации.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const readline = require('node:readline');
const os = require('node:os');
const { spawn } = require('node:child_process');

/* sed.env: optional KEY=value file next to server.js (panel hosting without env settings) */
try {
  for (const line of fs.readFileSync(path.join(__dirname, 'sed.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {}

/* Listening: PORT may be a number or a Unix socket path; SOCKET / APP_SOCKET also accepted. */
const RAW_PORT = process.env.PORT || process.env.SOCKET || process.env.APP_SOCKET || '3000';
const LISTEN_SOCKET = /^\d+$/.test(RAW_PORT) ? null : RAW_PORT;
const PORT = LISTEN_SOCKET ? null : Number(RAW_PORT);
const HOST = process.env.HOST || '0.0.0.0';
/* Data lives outside the app folder by default, so a web server can never serve it as static files. */
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(os.homedir(), 'sed-zakazy-data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
// the presentation of the system (PDF) — downloaded by the system administrator from his menu
const PRESENTATION_FILE = path.join(__dirname, 'docs', 'presentation.pdf');
const MAX_FILE = Number(process.env.MAX_FILE_MB || 50) * 1048576;
const MAX_BACKUP = Number(process.env.BACKUP_MAX_MB || 2048) * 1048576;
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const MAX_JSON = 4 * 1048576;
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 14);
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const TRUST_PROXY = process.env.TRUST_PROXY !== '0';

// «products»: the catalogue of products (изделия) with their components from the warehouse
const COLLECTIONS = ['projects', 'orders', 'invoices', 'tasks', 'counterparties', 'points', 'stock', 'jobs', 'products'];
const ROLES = {
  admin:      'Администратор',
  head:       'Руководитель',
  office:     'Сотрудник офиса', // the same rights as «Руководитель»
  accountant: 'Бухгалтер',
  worker:     'Сотрудник',
  contractor: 'Подрядчик',
  executor:   'Исполнитель',   // only in «Управление заявками»
};
/* «Сотрудник» and «Подрядчик» work in the field: only their points; a contractor's access ends on a set date */
const FIELD = u => u && (u.role === 'worker' || u.role === 'contractor');
const contractorExpired = u => u && u.role === 'contractor' && u.accessUntil && localDateNow() > u.accessUntil;
function localDateNow() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
const PAY_FIELDS = ['status', 'paidAt', 'payNo', 'paidAmount', 'paidBy', 'receipt'];
// «Руководитель» works like the administrator but neither marks invoices paid nor manages users
const HEAD = u => u && (u.role === 'admin' || u.role === 'head' || u.role === 'office');
const canEdit = u => HEAD(u);
const canPay = u => u.role === 'admin' || u.role === 'accountant';
/* «Сотрудник» загружает счета и правит/удаляет только свои неоплаченные */
const canAddInvoice = u => canEdit(u);
const ownsInvoice = (u, inv) => false;
const SEEN_FIELDS = ['seenAt', 'seenBy', 'seenLastAt', 'seenCount'];
/* Map points: everyone except «Просмотр» adds points and marks them done; author, manager or admin edits and deletes */
const POINT_STATUS_FIELDS = ['status', 'doneAt', 'doneBy'];
const canWork = u => !FIELD(u);
/* Assignments («Задачи сотрудникам»): admins, managers and leaders create them; a worker sees only his own and changes only the status */
const canLead = u => canEdit(u);
// «В планах», «Ожидание старта», «В работе», «Выполнена»
const JOB_STATUS = ['new', 'wait', 'work', 'done'];
const JOB_WORKER_FIELDS = ['status', 'report'];
// «Задействован транспорт» of a task of the plan: only the vehicles of the organization
const taskCps = a => [...new Set((Array.isArray(a) ? a : []).map(String))].filter(id => db.counterparties && db.counterparties[id]).slice(0, 30);
const taskVehicles = a => [...new Set((Array.isArray(a) ? a : []).map(String))].filter(id => db.vehicles && db.vehicles[id]).slice(0, 30);
const onJob = (u, j) => j.leaderId === u.id || j.respId === u.id || (j.workers || []).includes(u.id);
// the tasks of «Задачи сотрудникам» made from «Планирование работ» are closed by the responsible of the work (none — by a manager)
const mayClosePlan = (u, j) => j.respId ? j.respId === u.id : mayEditJob(u, j);
const mayEditJob = (u, j) => canEdit(u);
/* «Планирование работ» of a work → «Задачи сотрудникам»: every employee marked in the cells gets an assigned task (своим ходом) — one per
   type of works and run of days in a row with the same time and comment. At every save of the planning: new marks make tasks, changed
   ones update them, a removed mark removes its task (if it is not done and has no photos or report); the past days are not touched. */
function jpSyncTasks(j, user, jid){
  const P = j.plan || {}, cells = P.cells || {}, dOk = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const tz = (db.reqCfg && db.reqCfg.tz) || process.env.TZ || 'Europe/Moscow', today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
  const nextDay = d => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
  const US = orgUsers(), staffOk = id => US.some(u => u.id === id && !u.sys && !u.blocked), nm = id => (US.find(u => u.id === id) || {}).name || '';
  const cpN = id => (db.counterparties && db.counterparties[id] && (db.counterparties[id].name || db.counterparties[id].short)) || '';
  const L = db.etasks = Array.isArray(db.etasks) ? db.etasks : [], now = new Date().toISOString(), want = new Map();
  for (const r of (P.rows || [])) {
    const days = Object.keys(cells).filter(k => k.startsWith(r.id + '|')).map(k => k.slice(r.id.length + 1)).filter(dOk).sort();
    for (const uid of [...new Set(days.flatMap(d => cells[r.id + '|' + d].people || []))].filter(staffOk)) {
      const runs = []; for (const d of days) { const c = cells[r.id + '|' + d]; if (!(c.people || []).includes(uid)) continue;
        const sig = [c.tFrom || P.tFrom || '', c.tTo || P.tTo || '', c.comment || ''].join('|'), last = runs[runs.length - 1];
        if (last && last.sig === sig && nextDay(last.end) === d) { last.end = d; last.cells.push(c); } else runs.push({ start: d, end: d, sig, cells: [c] }); }
      for (const run of runs) { if (run.end < today) continue;
        const c0 = run.cells[0], tF = c0.tFrom || P.tFrom || '', tT = c0.tTo || P.tTo || '';
        const mates = [...new Set(run.cells.flatMap(c => (c.people || []).filter(x => x !== uid)))].map(nm).filter(Boolean), cps = [...new Set(run.cells.flatMap(c => c.cps || []))].map(cpN).filter(Boolean), eq = [...new Set(run.cells.flatMap(c => c.equip || []))];
        const note = [tF || tT ? `Время работ:${tF ? ' с ' + tF : ''}${tT ? ' до ' + tT : ''}` : '', mates.length ? 'Вместе с: ' + mates.join(', ') : '', cps.length ? 'Подрядчики: ' + cps.join(', ') : '', eq.length ? 'Спецтехника: ' + eq.join(', ') : '', c0.comment || ''].filter(Boolean).join('\n');
        want.set([jid, r.id, uid, run.start, run.end].join('|'), { uid, start: run.start, end: run.end, tFrom: tF, tTo: tT, title: `${String(j.title || 'Работа').slice(0, 200)}: ${r.name}`.slice(0, 300), note: note.slice(0, 5000) }); } } }
  let made = 0, upd = 0, del = 0, no = Math.max(0, ...L.map(x => x.no || 0)); const rids = new Set((P.rows || []).map(r => r.id));
  for (let i = L.length - 1; i >= 0; i--) { const t = L[i]; if (t.planKey && t.planKey.startsWith('|') && rids.has(t.planKey.split('|')[1])) { t.planKey = jid + t.planKey; t.jobId = jid; }   // the tasks of the first version had no id of the work
    if (!t.planKey || !t.planKey.startsWith(jid + '|')) continue; const w = want.get(t.planKey);
    if (w) { if (t.title !== w.title || t.note !== w.note || t.tFrom !== w.tFrom || t.tTo !== w.tTo) { Object.assign(t, { title: w.title, note: w.note, tFrom: w.tFrom, tTo: w.tTo, upd: now }); upd++; } want.delete(t.planKey); continue; }
    if (t.done || (t.end || t.start) < today || t.report || Object.keys(t.photos || {}).length || (t.extra || []).length) continue;
    L.splice(i, 1); del++; }
  for (const [key, w] of want) { L.push({ id: newId(), no: ++no, title: w.title, note: w.note, start: w.start, end: w.end, tFrom: w.tFrom, tTo: w.tTo, assignee: w.uid, vehicle: 'self', assignedAt: now, assignedBy: user.id, jobId: jid, planKey: key, done: false, by: user.id, at: now, lat: null, lng: null, photoSpec: [], photos: {} }); made++; }
  return { made, upd, del };
}
function cleanJob(d){
  const out = {};
  if ('title' in d) out.title = String(d.title || '').trim().slice(0, 200);
  if ('description' in d) out.description = String(d.description || '').slice(0, 4000);
  if ('due' in d) out.due = /^\d{4}-\d{2}-\d{2}$/.test(d.due || '') ? d.due : '';
  if ('start' in d) out.start = /^\d{4}-\d{2}-\d{2}$/.test(d.start || '') ? d.start : '';
  if ('orderId' in d) out.orderId = d.orderId && db.orders[d.orderId] ? d.orderId : null;
  if ('respId' in d) { const r = orgUsers().find(u => u.id === d.respId && !u.sys && !u.blocked); out.respId = r ? r.id : null; }   // «Ответственный» — any user
  if ('leaderId' in d) { const l = orgUsers().find(u => u.id === d.leaderId); out.leaderId = l && HEAD(l) ? l.id : null; }
  // a work: «Производство», «Монтаж» or both; the customer; documents
  // «Эксплуатация» — a work of requests: each request has an executor and a vehicle
  if ('kind' in d) out.kind = ['prod', 'mount', 'both', 'ops'].includes(d.kind) ? d.kind : 'mount';
  // настройки актов работы — общие для всех её подрядчиков: дата для актов и стоимость точки по промежуткам дат
  if ('actSettings' in d) out.actSettings = actSettingsNorm(d.actSettings);
  // a priority work goes to the top of the list
  if ('priority' in d) out.priority = !!d.priority;
  // «Производство»: how many products the work makes
  if ('qty' in d) out.qty = d.qty === null || d.qty === '' || !(Number(d.qty) > 0) ? null : Math.min(1e7, Math.round(Number(d.qty) * 1000) / 1000);
  // the group of a work («Группы» in «Работы»)
  // «Дополнительная задача»: a work of its own, shown under its main work in «Работы»; one level only (the main work is not an additional one)
  if ('parentId' in d) out.parentId = d.parentId && db.jobs[String(d.parentId)] && !db.jobs[String(d.parentId)].parentId ? String(d.parentId) : null;
  if ('groupId' in d) out.groupId = d.groupId && (db.jobGroups || []).some(g => g.id === d.groupId) ? String(d.groupId) : null;
  if ('customerId' in d) out.customerId = d.customerId && db.counterparties[d.customerId] ? d.customerId : null;
  if ('docs' in d) out.docs = (Array.isArray(d.docs) ? d.docs : []).filter(f => f && db.files[f.id]).slice(0, 200)
    .map(f => ({ id: f.id, name: String(f.name || db.files[f.id].name).slice(0, 200), ...(f.title && String(f.title).trim() ? { title: String(f.title).trim().slice(0, 200) } : {}), size: db.files[f.id].size, type: db.files[f.id].type, at: db.files[f.id].at, by: db.files[f.id].by }));
  if ('workers' in d) out.workers = [...new Set((Array.isArray(d.workers) ? d.workers : []).filter(id => orgUsers().some(u => u.id === id)))].slice(0, 50);
  // up to 5000 places: points from «Карта объектов» keep the object number and its marks
  if ('places' in d) out.places = (Array.isArray(d.places) ? d.places : []).slice(0, 5000)
    .filter(x => x && Number.isFinite(Number(x.lat)) && Number.isFinite(Number(x.lng)) && Math.abs(x.lat) <= 90 && Math.abs(x.lng) <= 180)
    .map(x => ({ id: String(x.id || newId()).slice(0, 40), lat: Math.round(Number(x.lat) * 1e6) / 1e6, lng: Math.round(Number(x.lng) * 1e6) / 1e6, label: String(x.label || '').trim().slice(0, 200),
      ...(x.assignee && users.some(u => u.id === x.assignee) ? { assignee: String(x.assignee) } : {}),
      ...(Array.isArray(x.coAssignees) && x.coAssignees.length ? { coAssignees: [...new Set(x.coAssignees.map(String))].filter(id => id !== x.assignee && users.some(u => u.id === id)).slice(0, 20) } : {}),
      ...(isNeed(x.need) ? { need: x.need } : {}),
      ...(x.ptype ? { ptype: String(x.ptype).trim().slice(0, 100) } : {}),
      ...(x.addr !== undefined ? { addr: String(x.addr || '').trim().slice(0, 300) } : {}),
      ...(x.cpAssignee && db.counterparties && db.counterparties[x.cpAssignee] ? { cpAssignee: String(x.cpAssignee) } : {}),
      ...(x.dtNo ? { dtNo: String(x.dtNo).slice(0, 60), cats: (Array.isArray(x.cats) ? x.cats : []).filter(c => ['mkad', 'ttk', 'bridge', 'other', 'check'].includes(c)), road: String(x.road || '').slice(0, 200) } : {}) }));
  if ('report' in d) out.report = String(d.report || '').slice(0, 4000);
  // the key features of a work and what is happening with it now; the percent done by hand (when the work has no points)
  // the minimum of points a worker should do in a day on this work («Успеваемость» in «Сотрудники»)
  // a personal minimum of points a day for chosen workers of the work (instead of the common one)
  if ('minByWorker' in d) out.minByWorker = Object.fromEntries(Object.entries(d.minByWorker && typeof d.minByWorker === 'object' ? d.minByWorker : {})
    .filter(([id, v]) => users.some(u => u.id === id) && Number(v) > 0).slice(0, 500).map(([id, v]) => [id, Math.min(10000, Math.round(Number(v)))]));
  if ('minPerDay' in d) out.minPerDay = d.minPerDay === null || d.minPerDay === '' || !(Number(d.minPerDay) > 0) ? null : Math.min(10000, Math.round(Number(d.minPerDay)));
  // the warranty after the work is done: its last day; when it passes the work goes to the archive
  if ('warrantyUntil' in d) out.warrantyUntil = /^\d{4}-\d{2}-\d{2}$/.test(d.warrantyUntil || '') ? d.warrantyUntil : '';
  if ('warrantyNote' in d) out.warrantyNote = String(d.warrantyNote || '').trim().slice(0, 500);
  if ('features' in d) out.features = String(d.features || '').trim().slice(0, 2000);
  if ('happening' in d) out.happening = String(d.happening || '').trim().slice(0, 2000);
  if ('progress' in d) out.progress = d.progress === null || d.progress === '' || !Number.isFinite(Number(d.progress)) ? null : Math.max(0, Math.min(100, Math.round(Number(d.progress))));
  // which photos a worker must take at every point, e.g. «Общий вид», «До замены», «После замены»
  // materials for a montage work: warehouse positions and quantities to be written off
  if ('materials' in d) out.materials = (Array.isArray(d.materials) ? d.materials : []).slice(0, 500).filter(x => x && String(x.name || '').trim() && Number(x.qty) > 0)
    .map(x => ({ id: String(x.id || newId()).slice(0, 40), stockId: x.stockId && db.stock[x.stockId] ? x.stockId : null, name: String(x.name).trim().slice(0, 300), qty: Math.round(Number(x.qty) * 1000) / 1000, unit: String(x.unit || 'шт').slice(0, 20) }));
  // what is given to the contractor for the work: warehouse positions or typed by hand, with the price (for the waybill М-15)
  if ('toCp' in d) out.toCp = (Array.isArray(d.toCp) ? d.toCp : []).slice(0, 300).filter(x => x && String(x.name || '').trim())
    .map(x => ({ id: String(x.id || newId()).slice(0, 40), stockId: x.stockId && db.stock[x.stockId] ? x.stockId : null, name: String(x.name).trim().slice(0, 300), code: String(x.code || '').trim().slice(0, 60), unit: String(x.unit || 'шт').trim().slice(0, 20),
      qty: Math.max(0, Math.round((Number(x.qty) || 0) * 1000) / 1000), price: Math.max(0, Math.round((Number(x.price) || 0) * 100) / 100) }));
  /* «Планирование работ» of a project: the rows — the types of works, the columns — the dates; a cell — who is busy on this work this day
     (employees, contractors of «Контрагенты») and the special equipment */
  if ('plan' in d) { const P = d.plan && typeof d.plan === 'object' ? d.plan : {}, day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '', hhmm = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : '';
    const rows = (Array.isArray(P.rows) ? P.rows : []).slice(0, 100).map(r => ({ id: String(r && r.id || newId()).slice(0, 40), name: String(r && r.name || '').trim().slice(0, 200) })).filter(r => r.name), ids = new Set(rows.map(r => r.id)), cells = {};
    for (const [k, v] of Object.entries(P.cells && typeof P.cells === 'object' ? P.cells : {}).slice(0, 6000)) { const [rid, dd] = String(k).split('|'); if (!ids.has(rid) || !day(dd) || !v) continue;
      const people = [...new Set((Array.isArray(v.people) ? v.people : []).map(String))].filter(id => users.some(u => u.id === id)).slice(0, 60);
      const cps = [...new Set((Array.isArray(v.cps) ? v.cps : []).map(String))].filter(id => db.counterparties && db.counterparties[id]).slice(0, 30);
      const equip = (Array.isArray(v.equip) ? v.equip : []).map(x => String(x || '').trim().slice(0, 100)).filter(Boolean).slice(0, 40);
      const comment = String(v.comment || '').trim().slice(0, 1000), tFrom = hhmm(v.tFrom), tTo = hhmm(v.tTo);
      if (people.length || cps.length || equip.length || comment) cells[rid + '|' + dd] = { people, cps, equip, ...(comment ? { comment } : {}), ...(tFrom ? { tFrom } : {}), ...(tTo ? { tTo } : {}) }; }
    out.plan = { rows, from: day(P.from), to: day(P.to), cells, ...(hhmm(P.tFrom) ? { tFrom: hhmm(P.tFrom) } : {}), ...(hhmm(P.tTo) ? { tTo: hhmm(P.tTo) } : {}) }; }
  if ('photoSpec' in d) out.photoSpec = [...new Set((Array.isArray(d.photoSpec) ? d.photoSpec : String(d.photoSpec || '').split('\n')).map(x => String(x).trim().slice(0, 80)).filter(Boolean))].slice(0, 20);
  if ('status' in d) out.status = d.status;
  return out;
}
/* A work with production («Производство» or «Производство и монтаж») gets its own order on «Заказы на производство» */
function nextOrderNumber(){
  const list = listOf('orders'), num = o => /^(.*?)(\d+)$/.exec(String(o.number || '').trim());
  const parsed = list.map(num).filter(Boolean);
  if (!parsed.length) return 'З-1';
  const last = list.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).map(num).find(Boolean) || parsed[0];
  const prefix = last[1], width = last[2].length;
  return prefix + String(Math.max(...parsed.filter(m => m[1] === prefix).map(m => Number(m[2]))) + 1).padStart(width, '0');
}
function ensureJobOrder(j, jid, user, changed = {}){
  if (!['prod', 'both'].includes(j.kind) || (j.noOrder && !j.orderId)) return false;
  const cp = j.customerId && db.counterparties[j.customerId];
  const o = j.orderId && db.orders[j.orderId];
  if (o) {   // the work is the master: what changed in it goes to its order
    if (o.jobId !== jid) return false;
    let ch = false;
    if ('title' in changed && j.title) { o.title = j.title; ch = true; }
    if ('due' in changed) { o.deadline = j.due || ''; ch = true; }
    if ('customerId' in changed) { o.customerId = cp ? j.customerId : null; o.customer = cp ? cp.name : ''; ch = true; }
    return ch;
  }
  const oid = newId();
  db.orders[oid] = { number: nextOrderNumber(), orderNo: '', status: 'new', title: j.title || 'Без названия', customerId: cp ? j.customerId : null, customer: cp ? cp.name : '',
    deadline: j.due || '', billNo: '', billDate: '', components: [], specs: (j.docs || []).map(f => ({ ...f })), comments: [], jobId: jid,
    createdBy: user.id, createdAt: new Date().toISOString() };
  j.orderId = oid;
  return true;
}
// marks on map points: special vehicles needed (lift, fencing, both), own fencing, own fencing + lift
const DT_NEEDS = ['lift', 'fence', 'lift_fence', 'own_fence', 'own_fence_lift'];
// the organization's own marks (db.meta.dtNeeds: id, name, colour) are valid too
const isNeed = n => DT_NEEDS.includes(n) || ((db.meta && db.meta.dtNeeds) || []).some(x => x.id === n);
/* Warehouse: managers and admins keep the item list; they and «Сотрудник» record receipts and issues */
const canMoveStock = u => canEdit(u);
const qtyOk = v => Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 1e9;
const mayEditPoint = (u, pt) => canEdit(u) || pt.createdBy === u.id;
/* Invoice lines (goods): cleaned on every save; the receipt to the warehouse is posted through its own endpoint */
const r3 = v => Math.round(Number(v) * 1000) / 1000, r2 = v => Math.round(Number(v) * 100) / 100;
function cleanItems(list){
  if (!Array.isArray(list)) return [];
  return list.slice(0, 500).map(x => ({
    id: String(x && x.id || newId()).slice(0, 40),
    name: String(x && x.name || '').trim().slice(0, 300),
    sku: String(x && x.sku || '').trim().slice(0, 100),
    unit: String(x && x.unit || 'шт').trim().slice(0, 20) || 'шт',
    qty: qtyOk(x && x.qty) ? r3(x.qty) : 0,
    price: Number.isFinite(Number(x && x.price)) && Number(x.price) >= 0 ? r2(x.price) : 0,
    sum: Number.isFinite(Number(x && x.sum)) && Number(x.sum) >= 0 ? r2(x.sum) : 0,
    stockId: x && x.stockId && db.stock[x.stockId] ? x.stockId : null,
    ...(x && x.tgt ? { tgt: String(x.tgt).slice(0, 60) } : {}),   // «Закупка для» of this line, when the invoice is for several
  })).filter(x => x.name);
}
/* an invoice for several purchases: splits — the other «Закупка для» with the numbers of their lines ({ key, note, pos }) */
const cleanSplits = v => (Array.isArray(v) ? v : []).slice(0, 30).map(x => ({ key: String(x && x.key || '').slice(0, 60), note: String(x && x.note || '').trim().slice(0, 300), pos: String(x && x.pos || '').replace(/[^\d,\-\s;]/g, '').slice(0, 300) })).filter(x => x.key && x.pos);
/* a waybill: the uploaded file and what was read from it (or typed) — number, date, supplier */
function cleanWaybill(w){
  if (!w || !w.file || !db.files[w.file.id]) return null;
  const f = db.files[w.file.id];
  return { file: { id: w.file.id, name: String(w.file.name || f.name || 'накладная').slice(0, 200), type: f.type }, number: String(w.number || '').trim().slice(0, 60),
    date: /^\d{4}-\d{2}-\d{2}$/.test(w.date || '') ? w.date : '', supplier: String(w.supplier || '').trim().slice(0, 300), inn: /^(\d{10}|\d{12})$/.test(w.inn || '') ? w.inn : '' };
}
const waybillLabel = (wb, sup) => `накладной № ${wb.number || '—'}${wb.date ? ' от ' + wb.date.split('-').reverse().join('.') : ''}${(wb.supplier || sup) ? ', ' + (wb.supplier || sup) : ''}`;
/* receipt lines go to the warehouse: a line finds its position by id, article or name, otherwise a new position is made */
/* «Список на весь объём работы» from the posted invoices of the work: the lines of every posted invoice whose «Закупка для» is this work
   are added to the list once (marked with the invoice, can be changed after); a cancelled receipt takes its
   lines away. The draft being edited gets them too; a saved write-off follows the list. */
// the list the invoice goes to: of the work («Закупка для» — a work) or of the production order («Закупка для» — an order)
const invTarget = inv => !inv || INV_FOR[inv.forKind] ? null : inv.jobId && db.jobs[inv.jobId] ? 'jobs|' + inv.jobId : inv.orderId && db.orders[inv.orderId] ? 'orders|' + inv.orderId : null;
// the «Закупка для» of a line (tgt: 'job:<id>', 'for:<kind>' or an order id) → the list it goes to; no tgt — of the invoice
const tgtList = k => !k || k.startsWith('for:') ? null : k.startsWith('job:') ? (db.jobs[k.slice(4)] ? 'jobs|' + k.slice(4) : null) : db.orders[k] ? 'orders|' + k : null;
const lnTarget = (inv, ln) => ln && ln.tgt ? tgtList(ln.tgt) : invTarget(inv);
const invTargets = inv => [...new Set([invTarget(inv), ...((inv.income && inv.income.lines) || inv.items || []).map(ln => lnTarget(inv, ln))].filter(Boolean))];
// a line of a waybill takes the «Закупка для» of the same line of the invoice (by the warehouse position or the name)
const nrm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const itemTgt = (inv, ln) => { const it = (inv.items || []).find(x => x.tgt && ((ln.stockId && x.stockId === ln.stockId) || nrm(x.name) === nrm(ln.name))); return it ? it.tgt : null; };
function woFullInvSync(jid, user, dropInv, col = 'jobs'){
  const j = db[col] && db[col][jid]; if (!j) return 0; let n = 0;
  const F = j.woFull ? { ...j.woFull, lines: [...(j.woFull.lines || [])] } : { lines: [] }, src = new Set([...(j.woInv || []), ...(F.fromInv || [])]), add = [];   // woInv: the invoices taken in (kept when the list is deleted)
  delete F.fromInv;
  if (dropInv) { const was = F.lines.length; F.lines = F.lines.filter(x => x.inv !== dropInv); n = was - F.lines.length; [...src].forEach(k => { if (k === dropInv || k.startsWith(dropInv + ':')) src.delete(k); });
    if (j.woDraft && Array.isArray(j.woDraft.full)) j.woDraft.full = j.woDraft.full.filter(x => x.inv !== dropInv); }
  for (const [iid, inv] of Object.entries(db.invoices || {})) { if (!inv.income || !invTargets(inv).includes(col + '|' + jid)) continue;
    const pk = ln => ln.part ? iid + ':' + ln.part : iid;   // each waybill (part) of the invoice is taken once
    const newParts = new Set((inv.income.lines || []).map(pk).filter(k => !src.has(k))); if (!newParts.size) continue; newParts.forEach(k => src.add(k));
    for (const ln of (inv.income.lines || [])) { const q = Number(ln.qty); if (!newParts.has(pk(ln)) || !(q > 0) || !ln.name || lnTarget(inv, ln) !== col + '|' + jid) continue;
      const sid = ln.stockId && db.stock[ln.stockId] ? ln.stockId : null; add.push({ id: newId(), stockId: sid, name: sid ? db.stock[sid].name : String(ln.name).slice(0, 300), unit: String((sid && db.stock[sid].unit) || ln.unit || 'шт').slice(0, 20), qty: r3(q), inv: iid }); } }
  j.woInv = [...src]; if (j.woFull) delete j.woFull.fromInv; if (!n && !add.length) return 0;
  F.lines.push(...add); delete j.woReady;
  if (j.woDraft && Array.isArray(j.woDraft.full)) j.woDraft.full.push(...add.map(x => ({ ...x, qty: String(x.qty), per: '' })));
  if (F.lines.length) j.woFull = { ...F, at: F.at || new Date().toISOString(), by: F.by || user.id }; else delete j.woFull;
  if (j.writeoff && j.writeoff.applied) woApply(col, jid, j.woMap || {}, user);
  return n + add.length;
}
// a position found by the article (or tied before) is taken only when the names have common words: the code of another supplier may coincide with a different good
const nameWords = s => [...new Set(normName(s).split(/[^a-zа-я0-9]+/).filter(w => w.length >= 3 && !/^\d+$/.test(w)))];
const namesAlike = (a, b) => { const A = nameWords(a), B = new Set(nameWords(b)); if (!A.length || !B.size) return true; const c = A.filter(w => B.has(w)).length; return c >= Math.min(2, A.length, B.size); };
function postIncome(lines, label, ref, user, opt = {}){
  const at = new Date().toISOString(), out = [];
  let created = 0;
  for (const ln of lines) {
    let it = ln.stockId && db.stock[ln.stockId] && namesAlike(db.stock[ln.stockId].name, ln.name) ? db.stock[ln.stockId] : null;
    if (!it) {
      const all = listOf('stock');
      const f = (ln.sku && all.find(x => x.sku && normName(x.sku) === normName(ln.sku) && namesAlike(x.name, ln.name))) || all.find(x => normName(x.name) === normName(ln.name));
      if (f) it = db.stock[f.id];
    }
    let sid;
    if (it) sid = Object.keys(db.stock).find(k => db.stock[k] === it);
    else {
      sid = newId(); created++;
      it = db.stock[sid] = { name: ln.name, sku: ln.sku, unit: ln.unit, location: '', minQty: 0, note: 'Добавлено по ' + label, qty: 0, moves: [], acctQty: 0, createdAt: at, createdBy: user.id };
    }
    // the price of a unit: the one of the line (the sum ÷ the quantity when only the sum is known); the price of the position becomes the
    // average of what is on the books and what came; the previous price is kept with the line — cancelling the receipt returns it
    const q0 = Number(it.acctQty) || 0, p0 = it.price, s0 = it.acctSum, lp = Number(ln.price) > 0 ? Number(ln.price) : Number(ln.sum) > 0 && ln.qty > 0 ? r2(Number(ln.sum) / ln.qty) : 0;
    if (lp > 0) { const pv = Number(p0); it.price = p0 == null || p0 === '' || !Number.isFinite(pv) || q0 <= 0 ? lp : r2((pv * q0 + lp * ln.qty) / (q0 + ln.qty)); if (s0 != null && Number.isFinite(Number(s0))) it.acctSum = r2(Number(s0) + lp * ln.qty); }
    // a receipt goes both to the actual and to the accounting balance (a purchase from an IP — «acctOnly» — only to the accounting one)
    if (!opt.acctOnly) it.qty = r3((Number(it.qty) || 0) + ln.qty); it.acctQty = r3((Number(it.acctQty) || 0) + ln.qty);
    it.moves = Array.isArray(it.moves) ? it.moves : [];
    const mv = { id: newId(), type: 'in', acct: true, ...(opt.acctOnly ? { acctOnly: true } : {}), acctBalance: it.acctQty, qty: ln.qty, orderId: ref.orderId || null, ...(ref.invoiceId ? { invoiceId: ref.invoiceId } : {}), ...(ref.receiptId ? { receiptId: ref.receiptId } : {}), note: 'Приход по ' + label, by: user.id, at, balance: it.qty };
    it.moves.push(mv); it.updatedAt = at; it.updatedBy = user.id;
    out.push({ ...ln, stockId: sid, moveId: mv.id, ...(opt.acctOnly ? { acctOnly: true } : {}), ...(lp > 0 ? { price: lp, prevPrice: p0 ?? null, prevSum: s0 ?? null } : {}) });
  }
  return { at, out, created };
}
/* cancelling a receipt: first check that every quantity is still on the shelf, then roll back; returns an error text or '' */
function rollbackIncome(lines, user){
  for (const ln of lines) {
    const it = db.stock[ln.stockId];
    if (it && (it.moves || []).some(x => x.id === ln.moveId) && (Number(ln.acctOnly ? it.acctQty : it.qty) || 0) + 1e-9 < ln.qty)
      return `«${it.name}»: на складе ${it.qty} ${it.unit || ''}, часть прихода уже израсходована. Отменить приход нельзя`.replace(' ,', ',');
  }
  for (const ln of lines) {
    const it = db.stock[ln.stockId]; if (!it) continue;
    const i = (it.moves || []).findIndex(x => x.id === ln.moveId); if (i < 0) continue;
    const was = it.moves[i]; it.moves.splice(i, 1); if (!was.acctOnly) it.qty = r3((Number(it.qty) || 0) - ln.qty); if (was.acct) it.acctQty = r3((Number(it.acctQty) || 0) - ln.qty);
    it.updatedAt = new Date().toISOString(); it.updatedBy = user.id;
  }
  // the prices before the receipt (backwards: the first line of a position keeps the oldest one)
  for (const ln of lines.slice().reverse()) { const it = db.stock[ln.stockId]; if (!it || !('prevPrice' in ln)) continue;
    if (ln.prevPrice == null) delete it.price; else it.price = ln.prevPrice; if (ln.prevSum == null) delete it.acctSum; else it.acctSum = ln.prevSum; }
  return '';
}
/* The order's purchase lines bought by this invoice get its supplier and number:
   lines whose name matches a line of the invoice, or that already carry its number; a line with a supplier is left alone */
// «Изменения» of a work: who changed what and when; the last 300 entries
const short = v => v == null ? '' : Array.isArray(v) ? (v.length ? String(v.length) : '') : typeof v === 'object' ? JSON.stringify(v).slice(0, 200) : String(v).slice(0, 300);
function jobLog(j, user, e){ if (!j) return; j.history = (Array.isArray(j.history) ? j.history : []).concat({ at: new Date().toISOString(), by: user.id, ...e }).slice(-300); }
function diffOf(old, patch, skip = []){ return Object.keys(patch).filter(k => !skip.includes(k) && JSON.stringify(old[k] ?? null) !== JSON.stringify(patch[k] ?? null)).map(k => ({ f: k, from: short(old[k]), to: short(patch[k]) })); }
// the due date of a work moved: its plan tasks follow — the last ones end on the new date, none ends later, a start is not after the end
function shiftPlan(j, newDue, user){
  if (!j || !/^\d{4}-\d{2}-\d{2}$/.test(newDue || '')) return 0;
  const T = Object.values(db.tasks || {}).filter(t => t.jobId === j.__id && !t.done && /^\d{4}-\d{2}-\d{2}$/.test(t.end || ''));
  if (!T.length) return 0;
  const maxEnd = T.reduce((a, t) => t.end > a ? t.end : a, ''); let n = 0;
  for (const t of T) { const was = { start: t.start, end: t.end };
    if (t.end === maxEnd || t.end > newDue) t.end = newDue;
    if (t.start && t.start > t.end) t.start = t.end;
    if (t.start !== was.start || t.end !== was.end) { n++; t.updatedAt = new Date().toISOString(); t.updatedBy = user.id;
      jobLog(j, user, { t: 'task', act: 'edit', title: t.title, kind: t.kind, ch: [...(t.start !== was.start ? [{ f: 'start', from: was.start, to: t.start }] : []), { f: 'end', from: was.end, to: t.end }], auto: true }); } }
  return n;
}
/* «Сообщения»: the common chat of the organization («all») and a chat of two users («u:<id>|<id>», the ids sorted);
   a message may name a work (a project); files and photos — the files of the organization */
// messages do not change the revision: the other users do not reload all the data for every message (they poll /api/rev → msgs, msgsLast)
const msgSave = () => { const e = ctx(); writeJSON(e.file, e.db); e.stamp = stamp(e.file); };
const msgChat = (a, b) => 'u:' + [a, b].sort().join('|');
const msgSees = (u, x) => x.chat === 'all' || x.chat.slice(2).split('|').includes(u.id);
const msgList = () => (Array.isArray(db.msgs) ? db.msgs : (db.msgs = []));
// the common chat is split by works: a message of the common chat with a work belongs to the chat «job:<id>» (read apart; until it is opened — as the common chat)
const msgKey = x => x.chat === 'all' && x.jobId ? 'job:' + x.jobId : x.chat;
const msgReadAt = (R, k) => R[k] || (k.startsWith('job:') ? R.all : '') || '';
function msgUnread(u){ const R = (db.msgRead || {})[u.id] || {}; return msgList().filter(x => x.by !== u.id && msgSees(u, x) && x.at > msgReadAt(R, msgKey(x))).length; }
const msgLast = u => { const L = msgList(); for (let i = L.length - 1; i >= 0; i--) if (msgSees(u, L[i])) return L[i].id; return ''; };
const jobToOrderSt = st => st === 'done' ? 'closed' : st === 'work' ? 'work' : 'new';
function fillOrderSuppliers(inv){
  const o = inv && db.orders[inv.orderId];
  if (!o || !Array.isArray(o.components) || !String(inv.supplier || '').trim()) return 0;
  const names = (inv.items || []).map(x => normName(x.name)).filter(Boolean), num = String(inv.number || '').trim();
  let n = 0;
  for (const c of o.components) {
    if (String(c.supplier || '').trim()) continue;
    const cn = normName(c.name); if (!cn) continue;
    const hit = (num && String(c.invNo || '').trim() === num) || names.some(x => x === cn || (cn.length >= 6 && x.includes(cn)) || (x.length >= 6 && cn.includes(x)));
    if (!hit) continue;
    c.supplier = inv.supplier; if (!String(c.invNo || '').trim() && num) c.invNo = num; n++;
  }
  if (n) { o.updatedAt = new Date().toISOString(); }
  return n;
}
/* Supplier of an invoice: found among counterparties by INN or name, otherwise added */
function ensureSupplier(name, inn, user, note){
  name = String(name || '').trim(); inn = String(inn || '').replace(/\D/g, '').slice(0, 12);
  if (!name) return { id: null, created: false };
  const all = listOf('counterparties');
  let c = (inn && all.find(x => x.inn === inn)) || all.find(x => normName(x.name) === normName(name));
  if (c) {
    const d = db.counterparties[c.id];
    if (!(d.roles || []).includes('supplier')) d.roles = [...(d.roles || []), 'supplier'];
    if (inn && !d.inn) d.inn = inn;
    return { id: c.id, created: false };
  }
  const id = newId();
  db.counterparties[id] = { name, inn, roles: ['supplier'], contacts: [], contracts: [], comments: [], note, createdAt: new Date().toISOString(), createdBy: user.id };
  return { id, created: true };
}
const validPoint = d => Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng)) && Math.abs(d.lat) <= 90 && Math.abs(d.lng) <= 180;

/* Version of the running app: changes when the code is updated, so open pages can offer a reload */
const APP_VERSION = crypto.createHash('sha1')
  .update(fs.readFileSync(path.join(__dirname, 'server.js')))
  .update((() => { try { return fs.readFileSync(path.join(__dirname, 'public', 'index.html')); } catch { return ''; } })())
  .digest('hex').slice(0, 12);

fs.mkdirSync(path.join(DATA_DIR, 'files'), { recursive: true });

/* ---------- storage: JSON files with atomic writes ---------- */
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') { console.error(`Не удалось прочитать ${file}:`, e.message); process.exit(1); }
    return fallback;
  }
}
function writeJSON(file, value) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  fs.renameSync(tmp, file);
}
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const ORGS_FILE = path.join(DATA_DIR, 'orgs.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');

function loadDb(file) {
  const d = readJSON(file, { rev: 0, files: {} });
  COLLECTIONS.forEach(c => { d[c] = d[c] || {}; });
  // permanent task numbers, the same for everyone who sees the task
  let jn = Math.max(0, ...Object.values(d.jobs).map(j => j.no || 0));
  Object.values(d.jobs).filter(j => !j.no).sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '')).forEach(j => { j.no = ++jn; });
  d.files = d.files || {};
  d.meta = d.meta || {};
  d.dt = d.dt || null;
  // the prices of the positions from the receipts posted before the prices were kept (once): see pricesFromIncomes
  if (!d.meta.pricesFromIncomes && Object.keys(d.stock || {}).length) { const n = pricesFromIncomes(d); d.meta.pricesFromIncomes = { at: new Date().toISOString(), filled: n, auto: true }; try { writeJSON(file, d); } catch (e) {} }
  // записи истории подрядчиков, созданные прошлыми обновлениями по отчёту Д2, больше не считаем выполненной работой:
  // отчёт Д2 заменяет исполнителя, а не добавляет прежнего (ручные снятия из закрытых/переназначения остаются)
  let cleanD2Hist = false;
  for (const j of Object.values(d.jobs || {})) for (const pl of j.places || []) if (Array.isArray(pl.cpDoneHist) && pl.cpDoneHist.some(h => h && h.source === 'd2-update')) {
    pl.cpDoneHist = pl.cpDoneHist.filter(h => !(h && h.source === 'd2-update')); if (!pl.cpDoneHist.length) delete pl.cpDoneHist; cleanD2Hist = true;
  }
  if (cleanD2Hist) { try { writeJSON(file, d); } catch (e) {} }
  // количество выполненных у подрядчиков — по загруженным отчётам Д2: сохраняем результаты применённых строк
  // (ключ «работа|номер точки», последняя загрузка по точке важнее); старые отметки pl.d2 переносим один раз
  let d2Built = false;
  if (!d.d2done || typeof d.d2done !== 'object') {
    d.d2done = {}; d2Built = true;
    for (const [jid, j] of Object.entries(d.jobs || {})) for (const pl of j.places || []) {
      const dm = pl.d2 || (pl.reportAt ? {} : null);
      if (!dm || !pl.doneAt) continue;
      const no = String(pl.dtNo || String(pl.label || '').split(' · ')[0] || pl.label || '').trim(); if (!no) continue;
      const key = jid + '|' + no;
      const rec = { jobId: jid, no, cpId: pl.doneByCp || '', uid: pl.doneBy || '', brigade: String(dm.brigade || ''), at: pl.doneAt, loadedAt: String(dm.at || pl.reportAt || ''), by: String(dm.by || pl.reportBy || ''), file: String(dm.file || ''), link: String(dm.link || ''), jobTitle: String(j.title || ''), placeId: String(pl.id || ''), label: String(pl.label || ''), addr: String(pl.addr || ''), ptype: String(pl.ptype || ''), lat: Number(pl.lat) || 0, lng: Number(pl.lng) || 0, notWorking: !!pl.notWorking };
      const old = d.d2done[key]; if (!old || String(rec.loadedAt || rec.at) >= String(old.loadedAt || old.at)) d.d2done[key] = rec;
    }
  }
  if (d.d2done && Object.keys(d.d2done).length && !d.d2active) { d.d2active = true; d2Built = true; }
  if (d2Built) { try { writeJSON(file, d); } catch (e) {} }
  // прежние настройки актов по отдельным подрядчикам → общие настройки работы
  let actBuilt = false;
  for (const j of Object.values(d.jobs || {})) if (j && j.actSettings !== undefined && !(j.actSettings && typeof j.actSettings === 'object' && !Array.isArray(j.actSettings) && ('rules' in j.actSettings || 'date' in j.actSettings))) {
    j.actSettings = actSettingsNorm(j.actSettings); actBuilt = true;
  }
  if (actBuilt) { try { writeJSON(file, d); } catch (e) {} }
  return d;
}
/* the price of a unit of a warehouse position from the receipts that came to it: waybills («Приходы»), invoices («Счета» → оприходовано)
   and purchase receipts («Чеки»); the average weighted by the quantity; only positions without a price get it (all — when «all») */
function pricesFromIncomes(d, all = false){
  const acc = {}, add = (sid, qty, price, sum) => { const q = Number(qty) || 0, pr = Number(price) > 0 ? Number(price) : Number(sum) > 0 && q > 0 ? Number(sum) / q : 0; if (!sid || !(q > 0) || !(pr > 0)) return; const a = acc[sid] || (acc[sid] = { q: 0, s: 0 }); a.q += q; a.s += pr * q; };
  for (const r of Object.values(d.receipts || {})) for (const l of r.lines || []) add(l.stockId, l.qty, l.price, l.sum);
  for (const inv of Object.values(d.invoices || {})) for (const l of (inv.income && inv.income.lines) || []) add(l.stockId, l.qty, l.price, l.sum);
  for (const c of Array.isArray(d.checks) ? d.checks : []) { if (!Array.isArray(c.stock)) continue; c.stock.forEach((l, i) => { const it = (c.items || [])[i]; add(l.stockId, l.qty, l.price ?? (it && it.price), null); }); }
  let n = 0;
  for (const [sid, a] of Object.entries(acc)) { const it = d.stock && d.stock[sid]; if (!it) continue; const has = it.price != null && it.price !== '' && Number(it.price) > 0; if (has && !all) continue;
    it.price = Math.round(a.s / a.q * 100) / 100; n++; }
  return n;
}
/* The hosting may run several copies of the app (e.g. Passenger) or a CLI command may edit
   users while the server runs: re-read files when another process has changed them. */
const stamp = f => { try { const st = fs.statSync(f); return st.mtimeMs + ':' + st.size + ':' + st.ino; } catch { return ''; } };

/* ---------- organizations: each has its own data file and attachments ---------- */
const MAIN_ORG = 'main';
const orgDir = id => id === MAIN_ORG ? DATA_DIR : path.join(DATA_DIR, 'orgs', id);
const firstRun = !fs.existsSync(ORGS_FILE);
let orgs = readJSON(ORGS_FILE, null), orgsStamp;
let users = readJSON(USERS_FILE, []), usersStamp;
if (!orgs) {
  // update from a single-company install: its data and users become the main organization, its admins — system administrators
  orgs = [{ id: MAIN_ORG, name: process.env.ORG_NAME || 'Основная организация', createdAt: new Date().toISOString() }];
  users.forEach(u => { if (!u.orgId) { u.orgId = MAIN_ORG; if (u.role === 'admin') u.sys = true; } });
  if (users.length) writeJSON(USERS_FILE, users);
  writeJSON(ORGS_FILE, orgs);
}
orgsStamp = stamp(ORGS_FILE); usersStamp = stamp(USERS_FILE);
// older roles: «Менеджер» and «Руководитель» become administrators, «Просмотр» — «Сотрудник»
const OLD_ROLES = { manager: 'admin', user: 'admin', viewer: 'worker' };
// «Этикетки для модемов» moved into «Дополнительные модули»: a hidden «refs:sn» becomes a hidden «refs:mods»
const hideMoved = h => { if (Array.isArray(h) && h.includes('refs:sn')) { const i = h.indexOf('refs:sn'); h.splice(i, 1); if (!h.includes('refs:mods')) h.push('refs:mods'); return true; } return false; };
const normUsers = () => { let ch = false; users.forEach(u => { if (!u.orgId) { u.orgId = MAIN_ORG; ch = true; } if (OLD_ROLES[u.role]) { u.wasRole = u.role; u.role = OLD_ROLES[u.role]; ch = true; } if (hideMoved(u.hide)) ch = true; }); return ch; };
if (normUsers() && users.length) writeJSON(USERS_FILE, users);
if (Array.isArray(orgs) && orgs.reduce((a, o) => hideMoved(o.hide) || a, false)) writeJSON(ORGS_FILE, orgs);
function syncFromDisk() {
  const b = stamp(USERS_FILE); if (b !== usersStamp) { users = readJSON(USERS_FILE, []); normUsers(); usersStamp = b; }
  const c = stamp(ORGS_FILE); if (c !== orgsStamp) { orgs = readJSON(ORGS_FILE, orgs); orgsStamp = c; }
}
const saveUsers = () => { writeJSON(USERS_FILE, users); usersStamp = stamp(USERS_FILE); };
const saveOrgs = () => { writeJSON(ORGS_FILE, orgs); orgsStamp = stamp(ORGS_FILE); };
/* «Написать администратору»: a user of an organization writes to its administrators, an administrator of an organization — to the system
   administrator. One thread per user: { kind: 'admin' | 'sys', orgId, uid, msgs: [{ id, by, text, at }], userRead, staffRead } */
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');
let chat = null, chatStamp;
const chatDb = () => { const st = stamp(CHAT_FILE); if (!chat || st !== chatStamp) { chat = readJSON(CHAT_FILE, { threads: {} }); if (!chat.threads) chat.threads = {}; if (!chat.files) chat.files = {}; chatStamp = st; } return chat; };
// the attachments of the conversations: DATA_DIR/chat-files/<id>; { name, type, size, at, by, thread } in chat.files
const CHAT_FILES = path.join(DATA_DIR, 'chat-files');
const saveChat = () => { writeJSON(CHAT_FILE, chat); chatStamp = stamp(CHAT_FILE); };
/* «Запросить пробный доступ» on the login page: the requests go to the system administrator (tab «Запросы доступа») */
const TRIALS_FILE = path.join(DATA_DIR, 'trials.json');
let trials = null, trialsStamp;
const trialsDb = () => { const st = stamp(TRIALS_FILE); if (!trials || st !== trialsStamp) { trials = readJSON(TRIALS_FILE, []); if (!Array.isArray(trials)) trials = []; trialsStamp = st; } return trials; };
const saveTrials = () => { writeJSON(TRIALS_FILE, trials); trialsStamp = stamp(TRIALS_FILE); };
const TRIAL_TYPES = { all: 'Все сервисы', requests: 'Управление заявками', transport: 'Транспортная организация', ip: 'ИП / самозанятый' };
const trialsNew = () => trialsDb().filter(x => x.status === 'new').length;
const isOrgAdmin = u => u && u.role === 'admin' && !u.sys;
// the thread a user writes in himself: to the administrators of his organization or (an administrator) to the system administrator
const chatMine = u => !u || u.sys ? null : isOrgAdmin(u) ? { kind: 'sys', key: `sys:${u.orgId}:${u.id}` } : { kind: 'admin', key: `admin:${u.orgId}:${u.id}` };
// who answers in a thread: the administrators of the organization / the system administrators
const chatStaff = (u, th) => !!u && !u.blocked && (th.kind === 'admin' ? isOrgAdmin(u) && u.orgId === th.orgId : !!u.sys);
const chatOwn = (u, th) => !!u && th.uid === u.id && th.orgId === u.orgId;
const url_dl = req => /[?&]dl=1\b/.test(req.url || '');
const chatUnread = u => { if (!u) return 0; let n = 0; for (const th of Object.values(chatDb().threads)) {
  if (chatOwn(u, th)) n += th.msgs.filter(x => x.by !== u.id && x.at > (th.userRead || '')).length;
  else if (chatStaff(u, th)) n += th.msgs.filter(x => x.by === th.uid && x.at > (th.staffRead || '')).length; } return n; };
async function chatApi(req, res, p, m, user) {
  const C = chatDb(), uName = id => users.find(u => u.id === id)?.name || 'Пользователь', mine = chatMine(user);
  const fileOf = id => { const f = C.files[id]; return f ? { id, name: f.name, type: f.type, size: f.size } : null; };
  const pubMsg = th => x => ({ id: x.id, by: x.by, name: uName(x.by), staff: x.by !== th.uid, text: x.text, at: x.at, files: (x.files || []).map(fileOf).filter(Boolean) });
  const canTh = key => { const th = C.threads[key]; return !!th && (chatOwn(user, th) || chatStaff(user, th)); };
  // a file is uploaded first, then sent with the message; files not sent within a day are removed
  if (p[2] === 'upload' && m === 'POST') {
    let name = 'файл'; try { name = decodeURIComponent(String(req.headers['x-filename'] || 'файл')); } catch {}
    name = name.replace(/[\\/\r\n"]/g, '_').slice(0, 200) || 'файл';
    const buf = await readBody(req, MAX_FILE); if (!buf.length) return fail(res, 400, 'Пустой файл');
    const type = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    fs.mkdirSync(CHAT_FILES, { recursive: true });
    const day = new Date(Date.now() - 864e5).toISOString();
    for (const [fid, f] of Object.entries(C.files)) if (!f.thread && f.at < day) { delete C.files[fid]; try { fs.unlinkSync(path.join(CHAT_FILES, fid)); } catch {} }
    const id = newId(); fs.writeFileSync(path.join(CHAT_FILES, id), buf);
    C.files[id] = { name, type, size: buf.length, at: new Date().toISOString(), by: user.id, thread: null }; saveChat();
    return send(res, 200, fileOf(id));
  }
  if (p[2] === 'f' && p[3] && m === 'GET') {
    const id = p[3], f = C.files[id];
    if (!/^[\w-]+$/.test(id) || !f || !(f.thread ? canTh(f.thread) : f.by === user.id)) return fail(res, 404, 'Файл не найден');
    const fp = path.join(CHAT_FILES, id); if (!fs.existsSync(fp)) return fail(res, 404, 'Файл не найден');
    const inline = INLINE.has(f.type), enc = encodeURIComponent(f.name);
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': inline ? f.type + (f.type.startsWith('text/') ? '; charset=utf-8' : '') : 'application/octet-stream', 'Content-Length': f.size,
      'Content-Disposition': `${inline && !url_dl(req) ? 'inline' : 'attachment'}; filename="${enc}"; filename*=UTF-8''${enc}`, 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox", 'Cache-Control': 'private, no-cache' });
    return fs.createReadStream(fp).pipe(res);
  }
  const body = m === 'POST' ? await readJsonBody(req) : null;
  if (m === 'GET' && !p[2]) {
    const inbox = Object.entries(C.threads).filter(([, th]) => chatStaff(user, th) && th.msgs.length).map(([key, th]) => { const last = th.msgs[th.msgs.length - 1], o = users.find(u => u.id === th.uid);
      return { key, kind: th.kind, uid: th.uid, name: uName(th.uid), role: o ? ROLES[o.role] : '', org: orgById(th.orgId)?.name || '', last: last.at, lastText: (last.text || ((last.files || []).length ? '📎 файл' : '')).slice(0, 120), lastBy: last.by === th.uid ? 'user' : 'staff', unread: th.msgs.filter(x => x.by === th.uid && x.at > (th.staffRead || '')).length }; })
      .sort((a, b) => b.last.localeCompare(a.last));
    const th = mine && C.threads[mine.key];
    const staffCount = mine ? (mine.kind === 'admin' ? users.filter(u => isOrgAdmin(u) && u.orgId === user.orgId && !u.blocked).length : users.filter(u => u.sys && !u.blocked).length) : 0;
    return send(res, 200, { mine: mine ? { ...mine, staffCount, unread: th ? th.msgs.filter(x => x.by !== user.id && x.at > (th.userRead || '')).length : 0 } : null, inbox, canInbox: isOrgAdmin(user) || !!user.sys, unread: chatUnread(user) });
  }
  if (p[2] !== 't' || !p[3]) return fail(res, 404, 'Не найдено');
  const key = decodeURIComponent(p[3]); let th = C.threads[key];
  const own = mine && mine.key === key;
  if (!th && own) th = { kind: mine.kind, orgId: user.orgId, uid: user.id, msgs: [], userRead: '', staffRead: '' };
  if (!th || !(own || chatOwn(user, th) || chatStaff(user, th))) return fail(res, 404, 'Переписка не найдена');
  const asOwner = own || chatOwn(user, th), now = new Date().toISOString();
  if (m === 'GET') {
    const was = asOwner ? th.userRead : th.staffRead;
    if (C.threads[key] && th.msgs.length && th.msgs[th.msgs.length - 1].at > (was || '')) { if (asOwner) th.userRead = now; else th.staffRead = now; saveChat(); }
    const o = users.find(u => u.id === th.uid);
    return send(res, 200, { key, kind: th.kind, owner: { id: th.uid, name: uName(th.uid), role: o ? ROLES[o.role] : '', org: orgById(th.orgId)?.name || '' }, asOwner, msgs: th.msgs.map(pubMsg(th)) });
  }
  if (m === 'POST') {
    const text = String(body?.text ?? '').trim().slice(0, 4000);
    const files = [...new Set((Array.isArray(body?.files) ? body.files : []).map(String))].filter(id => C.files[id] && C.files[id].by === user.id && !C.files[id].thread).slice(0, 20);
    if (!text && !files.length) return fail(res, 400, 'Напишите сообщение или прикрепите файл');
    if (th.msgs.length >= 2000) th.msgs = th.msgs.slice(-1500);
    files.forEach(id => { C.files[id].thread = key; });
    th.msgs.push({ id: newId(), by: user.id, text, at: now, ...(files.length ? { files } : {}) }); if (asOwner) th.userRead = now; else th.staffRead = now;
    C.threads[key] = th; saveChat(); return send(res, 200, { ok: true, msg: pubMsg(th)(th.msgs[th.msgs.length - 1]) });
  }
  return fail(res, 405, 'Метод не поддерживается');
}
const orgById = id => orgs.find(o => o.id === id);
/* the kind of system an organization works in: «Все сервисы» (all) or «Управление заявками» (requests) */
// «Все сервисы», «Управление заявками», «Транспортная организация» (спецтехника и грузоперевозки)
// «ИП / самозанятый» (ip): договоры, счета, налог 6 %, сканы документов
const ORG_TYPES = ['all', 'requests', 'transport', 'ip'];
const IP_ROLES = ['admin', 'head', 'accountant'];
const orgType = u => { const o = u && orgById(u.orgId); return o && ORG_TYPES.includes(o.type) ? o.type : 'all'; };
const REQ_ROLES = ['admin', 'head', 'executor', 'worker'];
// «time» — late and/or left early in one mark (the old «late» and «early» are still read)
const STAFF_MARKS = ['sick', 'vacation', 'time', 'late', 'early', 'absent'];
const workCalOf = () => { const c = db.workCal && typeof db.workCal === 'object' ? db.workCal : {}; return { from: c.from || '09:00', to: c.to || '18:00', off: c.off || [], work: c.work || [] }; };
/* «ФКУ Упрдор»: systems of a request, replaced equipment, monthly report documents */
const UPR = require('./upr-reports.js');
const MAIL = require('./mail.js');
const CONTRACT_ACTS = require('./contract-acts.js');
/* «Почта»: one IMAP connection per user, closed after 2 minutes without work; the last letters opened are kept for their attachments */
const MAILC = new Map(), MAILM = new Map();
function mailDrop(uid){ const x = MAILC.get(uid); if (x) { clearTimeout(x.t); x.p.then(c => c.close(), () => {}); MAILC.delete(uid); } for (const k of [...MAILM.keys()]) if (k.startsWith(uid + '|')) MAILM.delete(k); }
function mailConn(uid, acc, o){ const key = acc.at + '|' + acc.login; let x = MAILC.get(uid);
  if (x && (x.key !== key || x.dead)) { mailDrop(uid); x = null; }
  if (!x) { const c = new MAIL.Imap(o); x = { key, p: c.open().then(() => c) }; x.p.catch(() => { if (MAILC.get(uid) === x) MAILC.delete(uid); }); MAILC.set(uid, x); }
  clearTimeout(x.t); x.t = setTimeout(() => mailDrop(uid), 120000);
  return x.p.then(c => { if (c.dead) { mailDrop(uid); throw Object.assign(new Error('Соединение с почтовым сервером закрыто'), { conn: true }); } return c; }); }
// the folders: their names (INBOX → «Входящие»), the special ones by their marks or names, the counts of letters and of unread ones
async function mailFolders(c, quick){ const r = await c.cmd('LIST "" "*"'), F = [];
  for (const l of r.lines) { const mm = l.text.match(/^\* LIST /i); if (!mm) continue; const d = MAIL.parseData(l, mm[0].length), fl = (d[0] || []).map(x => String(x).toLowerCase()), delim = MAIL.str(d[1]), raw = MAIL.str(d[2]);
    if (fl.includes('\\noselect') || fl.includes('\\nonexistent')) continue; const path = MAIL.mutf7Decode(raw), last = path.split(delim || '/').pop(), lc = path.toLowerCase();
    const special = /^inbox$/i.test(path) ? 'inbox' : fl.includes('\\sent') || /^(sent|отправленные|sent items|sent messages|\[gmail\]\/(sent mail|отправленные))$/i.test(lc) ? 'sent' : fl.includes('\\trash') || /^(trash|deleted|deleted items|deleted messages|корзина|удал[её]нные)$/i.test(last) ? 'trash'
      : fl.includes('\\drafts') || /^(drafts|черновики)$/i.test(last) ? 'drafts' : fl.includes('\\junk') || /^(spam|junk|спам|нежелательные)$/i.test(last) ? 'junk' : fl.includes('\\archive') || /^(archive|архив)$/i.test(last) ? 'archive' : fl.includes('\\all') ? 'all' : fl.includes('\\flagged') ? 'flagged' : '';
    F.push({ path, name: special === 'inbox' ? 'Входящие' : last, depth: delim ? path.split(delim).length - 1 : 0, special }); }
  const ord = { inbox: 0, drafts: 1, sent: 2, flagged: 3, archive: 4, all: 5, junk: 6, trash: 7 }; F.sort((a, b) => (ord[a.special] ?? 9) - (ord[b.special] ?? 9) || a.path.localeCompare(b.path));
  // several «Отправленные» (a mark and a name): the marked one stays special
  for (const k of ['sent', 'trash', 'drafts', 'junk']) { const S = F.filter(f => f.special === k); if (S.length > 1) S.slice(1).forEach(f => { f.special = ''; }); }
  if (!quick) for (const f of F.slice(0, 40)) { try { const s = await c.cmd(['STATUS ', MAIL.q(MAIL.mutf7Encode(f.path)), ' (MESSAGES UNSEEN)']); const t = s.lines.map(l => l.text).join(' '); f.total = Number((t.match(/MESSAGES (\d+)/i) || [])[1]) || 0; f.unseen = Number((t.match(/UNSEEN (\d+)/i) || [])[1]) || 0; } catch (e) { if (e.conn) throw e; } }
  return F; }
async function mailMsg(c, uid, box, n){ const k = uid + '|' + box + '|' + n; if (MAILM.has(k)) return MAILM.get(k);
  await c.select(box); const r = await c.cmd(`UID FETCH ${n} (UID FLAGS INTERNALDATE BODY.PEEK[])`); let f = null; for (const l of r.lines) { const x = MAIL.fetchItems(l); if (x && Number(x.UID) === n) f = x; }
  if (!f || !f.BODY) throw Object.assign(new Error('Письмо не найдено — возможно, его уже переместили или удалили'), { status: 404 });
  const fl = (f.FLAGS || []).map(x => String(x).toLowerCase()), mime = MAIL.parseMime(Buffer.isBuffer(f.BODY) ? f.BODY : Buffer.from(MAIL.str(f.BODY))), d = Date.parse(MAIL.h1(mime.H || {}, 'date')) || Date.parse(MAIL.str(f.INTERNALDATE)) || 0;
  const x = { mime, seen: fl.includes('\\seen'), flagged: fl.includes('\\flagged'), date: d ? new Date(d).toISOString() : '' };
  MAILM.set(k, x); if (MAILM.size > 12) MAILM.delete(MAILM.keys().next().value); return x; }
const mailForget = (uid, box, U) => U.forEach(n => MAILM.delete(uid + '|' + box + '|' + n));

const UPR_SYS = Object.keys(UPR.SYSTEMS);
const REPORTS = new Map();
const reqCfgOf = () => { const c = db.reqCfg && typeof db.reqCfg === 'object' ? db.reqCfg : {}; return { tz: c.tz || 'Europe/Moscow', contract: { ...UPR.DEFAULT_CONTRACT, ...(c.contract || {}), prices: { ...UPR.DEFAULT_CONTRACT.prices, ...((c.contract || {}).prices || {}) } }, tg: c.tg || {}, devToken: c.devToken || '' }; };
/* a message to the Telegram chat of the organization (when the administrator set it up); never blocks the request */
function reqNotify(text) {
  const tg = reqCfgOf().tg; if (!tg.token || !tg.chat) return;
  const body = JSON.stringify({ chat_id: tg.chat, text: ((tg.prefix ? tg.prefix + ': ' : '') + text).slice(0, 4000) });
  try {
    const rq = require('node:https').request({ host: 'api.telegram.org', path: `/bot${encodeURIComponent(tg.token)}/sendMessage`, method: 'POST', timeout: 8000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, r => r.resume());
    rq.on('error', e => console.error('Telegram:', e.message)); rq.on('timeout', () => rq.destroy()); rq.end(body);
  } catch (e) { console.error('Telegram:', e.message); }
}
/* tabs and sub-tabs of «Все сервисы»: an organization and a user keep a list of the HIDDEN ones (new sections are visible by default) */
const SECTIONS = { works: ['works'], prodscr: [], stock: ['stock', 'inc', 'wo', 'pay', 'checks', 'trips'], cps: [], staff: [], staffp: [], plan: [], dt: [], gmap: [], devs: [], msgs: [], mail: [], preq: [], etasks: [], notes: ['task', 'shared'], transport: ['cars', 'parts'], ai: [], refs: ['list', 'draw', 'vault', 'labels', 'netshare', 'ssh', 'est', 'calc', 'mods'] };
const SECTION_KEYS = Object.entries(SECTIONS).flatMap(([k, subs]) => [k, ...subs.map(x => k + ':' + x)]);
const cleanHide = a => [...new Set((Array.isArray(a) ? a : []).filter(k => SECTION_KEYS.includes(k)))];
// what is hidden for a user: hidden for the organization or for him; a hidden tab hides its sub-tabs
const hiddenFor = u => { const o = u && orgById(u.orgId); return [...new Set([...((o && o.hide) || []), ...((u && u.hide) || [])])]; };
const sees = (u, key) => { const H = hiddenFor(u), top = key.split(':')[0]; return !H.includes(key) && !H.includes(top); };
// a request is seen by its author, the executors («Исполнитель» sees all, new ones too), the administrator and the manager
const REQ_EXEC = u => HEAD(u) || (u && u.role === 'executor');
const reqSees = (u, r) => REQ_EXEC(u) || r.by === u.id || r.assignee === u.id;
/* the equipment of a requests organization: the administrator keeps the list; an item is general (everyone) or fixed to chosen users */
const eqSees = (u, e) => REQ_EXEC(u) || !(e.owners || []).length || (e.owners || []).includes(u.id);
/* serial numbers of labels: the text of a number and the index of every number already printed in the organization */
const serialStr = (t, n) => (t.serial.prefix || '') + String(n).padStart(t.serial.digits || 1, '0') + (t.serial.suffix || '');
function labelSerials(){
  if (db.labelSerials && typeof db.labelSerials === 'object') return db.labelSerials;
  const S = db.labelSerials = {};
  for (const [id, t] of Object.entries(db.labels || {})) for (const x of t.prints || []) {
    if (x.manual && !S[x.manual]) S[x.manual] = { l: id, at: x.at, by: x.by, manual: true };
    else if (x.from !== undefined && !x.reprint && x.count) for (let n = x.from; n < x.from + x.count; n++) { const sn = serialStr(t, n); if (!S[sn]) S[sn] = { l: id, at: x.at, by: x.by }; }
  }
  return S;
}
/* values read by a barcode scanner into labels ({scan}): value → where, when and with which serial number it was printed first */
function labelScans(){
  if (!db.labelScans || typeof db.labelScans !== 'object') db.labelScans = {};
  return db.labelScans;
}
/* where every file of the organization is used: file id → up to five places */
function fileUsage(){
  const used = new Map(), add = (id, what) => { if (!id || !db.files[id]) return; const L = used.get(id) || []; if (L.length < 5 && !L.includes(what)) L.push(what); used.set(id, L); };
    for (const i of Object.values(db.invoices || {})) { add(i.file && i.file.id, `Счёт № ${i.number || '—'}`); add(i.receipt && i.receipt.id, `Чек к счёту № ${i.number || '—'}`); for (const w of [i.income && i.income.waybill, ...((i.income && i.income.parts) || []).slice(1).map(x => x.waybill)]) if (w) add(w.file && w.file.id, `Накладная № ${w.number || '—'} (счёт № ${i.number || '—'})`); }
    for (const r of Object.values(db.receipts || {})) add(r.file && r.file.id, `Накладная № ${r.number || '—'}`);
    for (const t of Array.isArray(db.etasks) ? db.etasks : []) for (const f of [...Object.values(t.photos || {}), ...(t.extra || [])]) add(f && f.id, `Фото задачи сотрудникам № ${t.no || ''}`);
    for (const j of Object.values(db.jobs || {})) {
      for (const f of j.docs || []) add(f.id, `${j.title || ''}`);
      for (const x of j.buy || []) for (const f of x.files || []) add(f.id, `Купить · ${j.title || ''}`);
      for (const pl of j.places || []) for (const v of Object.values(pl.photos || {})) for (const f of [].concat(v || [])) add(f && (f.id || f), `Фото точки · ${j.title || ''}`);
    }
    for (const o of Object.values(db.orders || {})) { for (const f of o.specs || []) add(f.id, `Заказ ${o.number || ''}`); for (const p2 of o.products || []) for (const f of p2.files || []) add(f.id, `Изделие ${p2.name || ''} · заказ ${o.number || ''}`); }
    for (const n of db.notes || []) for (const f of n.files || []) add(f.id, n.type === 'shared' ? 'Общая задача' : 'Заметка');
    for (const d of Object.values(db.devs || {})) for (const f of d.files || []) add(f.id, `Разработка № ${d.no || ''} · ${d.name || ''}`);
    for (const t of Object.values(db.labels || {})) for (const x of t.items || []) if (x.img) add(x.img.id, `Этикетка «${t.name}»`);
    for (const r of Object.values(db.requests || {})) for (const f of [...(r.files || []), ...(r.doneFiles || [])]) add(f.id, `Заявка № ${r.no || ''}`);
    for (const d of db.reqDocs || []) if (d.file) add(d.file.id, `Инструкция «${d.title}»`);
    for (const r of db.refs || []) for (const f of r.files || []) add(f.id, `Справочник «${r.title || ''}»`);
    for (const o of Object.values(db.tOrders || {})) for (const f of o.docs || []) add(f.id, `Заказ № ${o.no || ''}`);
    for (const t of db.trips || []) for (const f of t.files || []) add(f.id, `Путевой лист ${t.date || ''}`);
    for (const c of db.checks || []) for (const f of c.files || []) add(f.id, c.kind === 'fuel' ? 'Чек заправки' : `Чек покупки · ${c.seller || ''}`);
    for (const v of Object.values(db.vehicles || {})) for (const d of v.docs || []) if (d.file) add(d.file.id, `Транспорт ${v.name || ''} · ${d.title || ''}`);
    for (const c of Object.values(db.counterparties || {})) for (const k of ['files', 'docs', 'contracts']) for (const f of [].concat(c[k] || [])) add(f && (f.file ? f.file.id : f.id), `Контрагент ${c.name || ''}`);
    // the checks of the payments of the contracts of a contractor
    for (const c of Object.values(db.counterparties || {})) for (const k of c.contracts || []) for (const p of (k && k.pays) || []) for (const x of p.checks || []) for (const f of x.files || []) add(f.id, `Чек по договору № ${k.number || 'б/н'} · ${c.name || ''}`);
    // the scans of the documents of the employees («Учётка → Сотрудники»)
    for (const [uid, e] of Object.entries(db.emps || {})) for (const d of (e && e.docs) || []) for (const f of d.files || []) add(f.id, `Документ сотрудника · ${(orgUsers().find(u => u.id === uid) || {}).name || ''}`);
  return used;
}
/* «Потенциальные разработки»: the author and the administrator manage a development; the author chooses who sees it
   and who may add data to it (fields, documents, links, comments) */
const devManage = (u, d) => d.by === u.id || u.role === 'admin';
const devEdit = (u, d) => devManage(u, d) || (d.editors || []).includes(u.id);
const devSees = (u, d) => devEdit(u, d) || (d.viewers || []).includes(u.id);

/* the database of the organization the current request works in (AsyncLocalStorage keeps it per request) */
const dbs = new Map();
function orgEntry(id) {
  let e = dbs.get(id);
  if (!e) {
    const dir = orgDir(id);
    e = { id, file: path.join(dir, 'db.json'), files: path.join(dir, 'files') };
    fs.mkdirSync(e.files, { recursive: true });
    e.db = loadDb(e.file); e.stamp = stamp(e.file);
    dbs.set(id, e);
  } else { const st = stamp(e.file); if (st !== e.stamp) { e.db = loadDb(e.file); e.stamp = st; } }
  return e;
}
const als = new AsyncLocalStorage();
const ctx = () => { const e = als.getStore(); if (!e) throw new Error('Нет контекста организации'); return e; };
const db = new Proxy({}, {
  get: (_, k) => ctx().db[k],
  set: (_, k, v) => { ctx().db[k] = v; return true; },
  has: (_, k) => k in ctx().db,
});
const filesDir = () => ctx().files;
const saveDb = () => { const e = ctx(); e.db.rev++; writeJSON(e.file, e.db); e.stamp = stamp(e.file); };
const orgUsers = () => { const id = ctx().id; return users.filter(u => u.orgId === id); };
/* ---------- акты выполненных работ подрядчикам (ИП и самозанятые) ---------- */
const ACT_CUSTOMER_FALLBACK = { full: 'Общество с ограниченной ответственностью «ТЕЛЕКОМ-ИНЖИНИРИНГ»', short: 'ООО «ТЕЛЕКОМ-ИНЖИНИРИНГ»', ogrn: '1107746986423', inn: '7730635493', kpp: '771601001',
  rep: 'Генерального директора Астафьева Андрея Викторовича', basis: 'Устава', position: 'Генеральный директор', signer: '/А.В. Астафьев/' };
const actTxt = (v, n = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const actDig = (v, n) => String(v ?? '').replace(/\D/g, '').slice(0, n);
const actDay = v => { const s = String(v || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return ''; const d = new Date(s + 'T00:00:00Z'); return !isNaN(d) && d.toISOString().slice(0, 10) === s ? s : ''; };
const actPriceNum = v => { const s = String(v ?? '').replace(/\s/g, '').replace(',', '.'); if (s === '') return NaN; const n = Number(s); return isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
/* настройки актов работы — общие для всех её подрядчиков: дата акта и стоимость точки по промежуткам дат;
   прежний формат { подрядчик: {date,rules} } при загрузке переносится в общие (берётся первый заполненный) */
function actSettingsNorm(v) {
  let s = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  if (!('rules' in s) && !('date' in s)) s = Object.values(s).find(x => x && typeof x === 'object' && (actDay(x.date) || (Array.isArray(x.rules) && x.rules.length))) || {};
  const date = actDay(s.date);
  const rules = (Array.isArray(s.rules) ? s.rules : []).slice(0, 100).map(r => { const from = actDay(r && r.from), to = actDay(r && r.to), price = actPriceNum(r && r.price); return from && to && from <= to && price > 0 ? { from, to, price } : null; }).filter(Boolean).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return { ...(date ? { date } : {}), rules };
}
const actJobSettings = j => actSettingsNorm(j && j.actSettings);
/* цены за точку: базовая — для точек вне периодов; правило { from, to?, price } действует в промежутке дат включительно
   (без to — начиная с from без ограничения; при пересечении более позднее начало важнее) */
function actSavedPrices(c) {
  const savedBase = actPriceNum(c && c.actBasePrice), base = savedBase > 0 ? savedBase : 692;
  const rules = Array.isArray(c && c.actPriceRules) ? c.actPriceRules.map(r => ({ from: actDay(r && r.from), ...(actDay(r && r.to) ? { to: actDay(r && r.to) } : {}), price: actPriceNum(r && r.price) })).filter(r => r.from && r.price > 0 && (!r.to || r.to >= r.from)).sort((a, b) => a.from.localeCompare(b.from) || String(a.to || '').localeCompare(String(b.to || ''))) : [];
  return { base, rules };
}
const actPriceForDay = (day, base, rules) => { let p = base; for (const r of rules || []) if (day && r.from <= day && (!r.to || day <= r.to) && r.price > 0) p = r.price; return p; };
function actOrgNames(raw) {
  const s = actTxt(raw, 400), m = /^(?:Общество\s+с\s+ограниченной\s+ответственностью|ООО)\s*[«"']?([^»"']+?)[»"']?$/i.exec(s);
  if (!m) return { full: s, short: s };
  const core = m[1].trim().replace(/[.,;]+$/, ''); return { full: `Общество с ограниченной ответственностью «${core}»`, short: `ООО «${core}»` };
}
const actFio = raw => actTxt(raw, 250).replace(/^(?:Индивидуальный\s+предприниматель|ИП|Самозанятый|Самозанятая|Плательщик\s+НПД)\s+/i, '').trim();
const actInitial = w => (String(w || '').replace(/\./g, '')[0] || '').toUpperCase();
function actInitials(parts) { if (!parts || !parts.length) return ''; return (parts.length >= 3 ? `${actInitial(parts[1])}.${actInitial(parts[2])}.` : parts.length === 2 ? `${actInitial(parts[1])}.` : ''); }
function actGenSurname(w) { const low = w.toLowerCase();
  if (/(ова|ева|ёва|ина|ына|ская|цкая)$/.test(low)) return w.replace(/[ая]$/, 'ой');
  if (/(ий|ый|ой)$/.test(low)) return w.replace(/(ий|ый|ой)$/, 'ого');
  if (/[ая]$/.test(low)) return w.replace(/[ая]$/, 'ой');
  if (/ь$/.test(low)) return w.replace(/ь$/, 'я');
  if (/[бвгджзйклмнпрстфхцчшщ]$/i.test(w)) return w + 'а';
  return w; }
function actGenName(w) { const low = w.toLowerCase();
  if (/[ая]$/.test(low)) return w.slice(0, -1) + (low.endsWith('я') ? 'и' : 'ы');
  if (/[йь]$/.test(low)) return w.slice(0, -1) + 'я';
  if (/[бвгджзклмнпрстфхцчшщ]$/i.test(w)) return w + 'а';
  return w; }
const actGenPatr = w => /ич$/i.test(w) ? w + 'а' : /на$/i.test(w) ? w.slice(0, -1) + 'ы' : w;
function actFioGen(fio) { const p = String(fio || '').split(/\s+/).filter(Boolean); if (!p.length) return '';
  p[0] = actGenSurname(p[0]); if (p[1]) p[1] = actGenName(p[1]); if (p[2]) p[2] = actGenPatr(p[2]); return p.join(' '); }
function actGenPosition(pos) { const s = actTxt(pos, 250), low = s.toLowerCase();
  const M = { 'генеральный директор': 'Генерального директора', 'директор': 'Директора', 'президент': 'Президента', 'руководитель': 'Руководителя', 'индивидуальный предприниматель': 'Индивидуального предпринимателя', 'управляющий': 'Управляющего' };
  return M[low] || s; }
/* ФИО и должность из «Руководитель (должность, ФИО)» реквизитов организации — в родительный падеж для «в лице …» */
function actParseHead(raw, fallbackPos) {
  const parts = actTxt(raw, 300).split(/\s+/).filter(Boolean); if (!parts.length) return null;
  let fio = parts, pos = '';
  if (parts.length >= 4) { fio = parts.slice(-3); pos = parts.slice(0, -3).join(' '); }
  else if (parts.length === 3) pos = fallbackPos || 'Генеральный директор';
  else return { position: actTxt(raw, 250), rep: '', signer: '' };
  const initials = actInitials(fio);
  return { position: pos || fallbackPos || 'Генеральный директор', rep: `${actGenPosition(pos || fallbackPos || 'Генеральный директор')} ${actFioGen(fio.join(' '))}`.trim(), signer: initials ? `/${initials} ${fio[0]}/` : '' };
}
function actCustomerDefaults(db) {
  const or = (db.meta && db.meta.orgReq) || {}, rawFull = actTxt(or.full, 400), fb = ACT_CUSTOMER_FALLBACK;
  // реквизиты из «Администрирование → Реквизиты организации»; если их ещё нет (или это та же организация из образца) — данные образца
  const same = !rawFull || /телеком[\s-]*инжиниринг/i.test(rawFull) || actDig(or.inn, 12) === '7730635493' || actDig(or.ogrn, 15) === '1107746986423';
  const names = rawFull ? actOrgNames(rawFull) : { full: fb.full, short: fb.short }, base = same ? fb : { ogrn: '', inn: '', kpp: '', rep: '', basis: '', position: '', signer: '' };
  let position = base.position, rep = base.rep, signer = base.signer;
  const head = actParseHead(or.head, base.position || 'Генеральный директор');
  if (head) { position = head.position || position; rep = head.rep || rep; signer = head.signer || signer; }
  return { full: names.full || fb.full, short: names.short || names.full || fb.short, ogrn: actDig(or.ogrn, 15) || base.ogrn, inn: actDig(or.inn, 12) || base.inn, kpp: actDig(or.kpp, 9) || base.kpp,
    addr: actTxt(or.addr, 400), paddr: actTxt(or.paddr, 400), phone: actTxt(or.phone, 120), email: actTxt(or.email, 200), bank: actTxt(or.bank, 400),
    bik: actDig(or.bik, 9), acc: actDig(or.acc, 30), corr: actDig(or.corr, 30), okpo: actDig(or.okpo, 10),
    rep, basis: same ? 'Устава' : '', position, signer };
}
/* другие подписанты заказчика для актов: сохраняются в реквизитах организации (meta.actSigners) и выбираются в окне акта */
const actSignerFields = src => { const s = src && typeof src === 'object' ? src : {}; return { rep: actTxt(s.rep, 400), basis: actTxt(s.basis, 200), position: actTxt(s.position, 250), signer: actTxt(s.signer, 160) }; };
function actSavedSigners(db) {
  const L = db.meta && Array.isArray(db.meta.actSigners) ? db.meta.actSigners : [];
  return L.slice(0, 50).map(s => ({ id: String(s && s.id || ''), ...actSignerFields(s) })).filter(s => s.id && s.rep && s.basis && s.position && s.signer);
}
function actDefaultSignerId(db) {
  const id = String((db.meta && db.meta.actDefaultSigner) || '');
  return id && actSavedSigners(db).some(s => s.id === id) ? id : '';
}
function actContractorDefaults(c, kind) {
  const req = c.req || {}, fio = actFio(req.full) || actFio(c.name) || actTxt(c.name, 250), parts = fio.split(/\s+/).filter(Boolean);
  const inn = actDig(c.inn || req.inn || '', 12), ogrnip = actDig(req.ogrn || c.ogrn || '', 15), init = actInitials(parts), surname = parts[0] || fio;
  const extras = { addr: actTxt(req.addr, 400), paddr: actTxt(req.paddr, 400), passport: actTxt(req.passport, 500), phone: actTxt(req.phone || c.phone || '', 120), email: actTxt(req.email || c.email || '', 200), bank: actTxt(req.bank, 400),
    bik: actDig(req.bik, 9), acc: actDig(req.acc, 30), corr: actDig(req.corr, 30) };
  if (kind === 'sz') return { ...extras, fio, inn, role: 'Самозанятый', signer: init ? `/ ${init} ${surname} /` : `/ ${fio} /` };
  return { ...extras, fio, shortName: parts.length >= 2 ? `ИП ${parts[0]} ${parts[1]}` : (fio ? `ИП ${fio}` : 'ИП'), ogrnip, inn, role: 'Индивидуальный предприниматель', signer: init ? `/${init} ${surname}/` : `/${fio}/` };
}
/* загруженные акты подрядчика: из них берутся дата акта, договор (и доп. соглашение) для новых актов;
   файл и распознанные реквизиты хранятся в actDocs карточки контрагента */
const cleanActDocs = a => (Array.isArray(a) ? a : []).slice(-20).map(d => {
  const f = d && d.file, ff = f && f.id && db.files[f.id]; if (!ff) return null;
  const price = actPriceNum(d.price);
  return { id: String(d.id || ''), file: { id: f.id, name: actTxt(f.name || ff.name, 200), type: ff.type || '', size: ff.size || 0, at: ff.at || '' },
    docKind: d.docKind === 'ds' ? 'ds' : 'dog', date: actDay(d.date), contractNo: actTxt(d.contractNo, 80), contractDate: actDay(d.contractDate),
    dsNo: actTxt(d.dsNo, 80), dsDate: actDay(d.dsDate), work: actTxt(d.work, 1000), periodFrom: actDay(d.periodFrom), periodTo: actDay(d.periodTo),
    price: price > 0 ? price : 0, contractorKind: d.contractorKind === 'ip' ? 'ip' : d.contractorKind === 'sz' ? 'sz' : '',
    contractorFio: actTxt(d.contractorFio, 250), contractorInn: actDig(d.contractorInn, 12), contractorShort: actTxt(d.contractorShort, 300), contractorSigner: actTxt(d.contractorSigner, 160), contractorOgrnip: actDig(d.contractorOgrnip, 15), at: actTxt(d.at, 40) };
}).filter(Boolean);
function actUploadedFor(c, docKind, kind) {
  const want = docKind === 'ds' ? 'ds' : 'dog', k = kind === 'ip' ? 'ip' : 'sz';
  return cleanActDocs(c && c.actDocs).filter(d => d.docKind === want && (k === 'ip' ? d.contractorKind === 'ip' : d.contractorKind !== 'ip')).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.at || '').localeCompare(String(a.at || '')))[0] || null;
}
/* дополнительные соглашения, приложенные к договору: файл + распознанные номер и дата */
const cleanContractDs = a => (Array.isArray(a) ? a : []).slice(-20).map(d => {
  const f = d && d.file, ff = f && f.id && db.files[f.id]; if (!ff) return null;
  return { id: String(d.id || ''), file: { id: f.id, name: actTxt(f.name || ff.name, 200), type: ff.type || '', size: ff.size || 0, at: ff.at || '' },
    number: actTxt(d.number, 80), date: actDay(d.date), contractNo: actTxt(d.contractNo, 80), contractDate: actDay(d.contractDate), at: actTxt(d.at, 40) };
}).filter(Boolean);
const withCleanContractDs = list => (Array.isArray(list) ? list : []).map(k => k && typeof k === 'object' && k.ds !== undefined ? { ...k, ds: cleanContractDs(k.ds) } : k);
function actDsForContract(k, up) {
  const list = k ? cleanContractDs(k.ds) : []; if (!list.length) return null;
  if (up && up.dsNo) {
    const hit = list.find(d => d.number === up.dsNo && (!up.dsDate || d.date === up.dsDate)) || list.find(d => d.number === up.dsNo);
    if (hit) return hit;
  }
  return list.slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.at || '').localeCompare(String(a.at || '')))[0] || null;
}
/* реквизиты подрядчика для акта: карточка + распознанные данные подходящего загруженного акта; для новых ИП-актов — короткое имя с инициалами */
function actContractorFor(c, kind, docKind, modernIp) {
  const up = actUploadedFor(c, docKind, kind), contractor = actContractorDefaults(c, kind), parts = String(contractor.fio || '').split(/\s+/).filter(Boolean);
  if (up) {
    if (!contractor.fio && up.contractorFio) contractor.fio = up.contractorFio;
    if (!contractor.inn && up.contractorInn) contractor.inn = up.contractorInn;
    if (kind === 'ip') { if (up.contractorShort) contractor.shortName = up.contractorShort; if (up.contractorOgrnip) contractor.ogrnip = up.contractorOgrnip; }
  }
  if (modernIp && kind === 'ip' && !up && parts.length >= 2) contractor.shortName = `ИП ${parts[0]} ${actInitials(parts).replace(/\./g, '. ').trim()}`;
  return contractor;
}
const actDonePoints = (db, cid) => {
  // у подрядчиков количество выполненных берётся из загруженных отчётов Д2: одна уникальная точка (номер объекта)
  // на подрядчика; последняя загрузка по точке важнее (переназначение отчётом убирает прежнего исполнителя)
  if (db.d2active) {
    const byNo = new Map();
    for (const rec of Object.values(db.d2done || {})) {
      if (!rec || rec.cpId !== cid || !rec.at) continue;
      const no = String(rec.no || '').trim(); if (!no) continue;
      const old = byNo.get(no);
      if (!old || String(rec.at) > String(old.at) || (String(rec.at) === String(old.at) && String(rec.loadedAt || '') >= String(old.loadedAt || ''))) byNo.set(no, rec);
    }
    const out = [];
    for (const rec of byNo.values()) {
      const j = db.jobs && db.jobs[rec.jobId], places = (j && j.places) || [];
      const pl = places.find(x => rec.placeId && x.id === rec.placeId) || places.find(x => String(x.dtNo || String(x.label || '').split(' · ')[0] || x.label || '').trim() === rec.no) || null;
      const d = new Date(rec.at), day = isNaN(d) ? '' : localDate(d);
      out.push({ key: `d2|${rec.jobId || ''}|${rec.no}`, no: rec.no, addr: actTxt((pl && pl.addr) || rec.addr || '', 300), doneAt: String(rec.at), doneDay: day, jobId: rec.jobId || '', job: (j && j.title) || rec.jobTitle || '', notWorking: pl ? !!pl.notWorking : !!rec.notWorking, d2: true });
    }
    return out.sort((a, b) => a.doneAt.localeCompare(b.doneAt) || String(a.no).localeCompare(String(b.no), 'ru', { numeric: true }));
  }
  const out = [], push = (jid, j, pl, at, hist) => {
    const d = new Date(at), day = isNaN(d) ? '' : localDate(d);
    const no = hist ? (hist.no || pl.dtNo || String(pl.label || '').split(' · ')[0] || pl.label || '') : (pl.dtNo || String(pl.label || '').split(' · ')[0] || pl.label || '');
    const addr = hist ? (hist.addr !== undefined && hist.addr !== '' ? hist.addr : pl.addr) : pl.addr;
    out.push({ key: hist ? `${jid}|${pl.id}|h:${hist.id || hist.idx}` : `${jid}|${pl.id}`, no, addr: actTxt(addr, 300), doneAt: String(at), doneDay: day, jobId: jid, job: hist && hist.jobTitle ? hist.jobTitle : (j.title || ''), notWorking: hist ? !!hist.notWorking : !!pl.notWorking, ...(hist ? { historic: true } : {}) });
  };
  for (const [jid, j] of Object.entries(db.jobs || {})) for (const pl of j.places || []) {
    if (pl.doneAt && (pl.cpAssignee === cid || pl.doneByCp === cid)) push(jid, j, pl, pl.doneAt, null);
    (Array.isArray(pl.cpDoneHist) ? pl.cpDoneHist : []).forEach((h, i) => { if (h && h.cpId === cid && h.at) push(jid, j, pl, h.at, { ...h, idx: i }); });
  }
  return out.sort((a, b) => a.doneAt.localeCompare(b.doneAt) || String(a.no).localeCompare(String(b.no), 'ru', { numeric: true }));
};
function actDefaults(db, c, kind, docKind, modernIp) {
  const dk = docKind === 'ds' ? 'ds' : 'dog';
  const contracts = (Array.isArray(c.contracts) ? c.contracts : []).filter(k => k && typeof k === 'object').map(k => ({ id: String(k.id || ''), number: actTxt(k.number, 80), date: actDay(k.date), subject: actTxt(k.subject, 1000), jobId: k.jobId || null, jobTitle: k.jobId && db.jobs[k.jobId] ? String(db.jobs[k.jobId].title || '') : '', ds: cleanContractDs(k.ds) })).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const k = contracts[0] || null;
  const up = actUploadedFor(c, dk, kind);
  const matched = up ? (contracts.find(x => x.number === up.contractNo && (!up.contractDate || x.date === up.contractDate)) || contracts.find(x => x.number === up.contractNo)) : k;
  const selK = matched || k;
  // общие настройки актов из вкладки «Подрядчики» работы: дата акта и стоимость точки по промежуткам дат (для всех подрядчиков)
  const ws = selK && selK.jobId ? actJobSettings((db.jobs || {})[selK.jobId]) : { rules: [] };
  const wsRules = ws.rules, wsDate = ws.date || '';
  const saved = actSavedPrices(c);
  const prices = { base: saved.base, rules: (wsRules.length ? wsRules : saved.rules) };
  const points = actDonePoints(db, c.id).map(p => ({ ...p, price: actPriceForDay(p.doneDay, prices.base, prices.rules) }));
  const today = localDate();
  const periodDays = (selK && selK.jobId ? points.filter(p => p.jobId === selK.jobId) : points).map(p => p.doneDay).filter(Boolean).sort();
  const dsContracts = contracts.filter(x => (x.ds || []).length);
  let dsOwner = matched || (!up ? k : null);
  if (!dsOwner && up) {
    if (up.dsNo) dsOwner = dsContracts.find(x => x.ds.some(d => d.number === up.dsNo && (!up.dsDate || d.date === up.dsDate))) || dsContracts.find(x => x.ds.some(d => d.number === up.dsNo)) || null;
    if (!dsOwner && dsContracts.length === 1) dsOwner = dsContracts[0];
  }
  const dsUp = dsOwner ? actDsForContract(dsOwner, up) : null;
  let date = wsDate || (up && up.date ? up.date : today), contractNo = up ? (up.contractNo || (k && k.number) || '') : (k ? k.number : ''), contractDate = up ? (up.contractDate || (matched && matched.date) || '') : (k ? actDay(k.date) : '');
  let from = (up && up.periodFrom) || (up ? contractDate : (selK && actDay(selK.date))) || periodDays[0] || today, to = (up && up.periodTo) || date;
  // по умолчанию период охватывает все выполненные точки выбранной работы: дата акта и дата выполнения не ограничивают акт.
  // Сузить период вручную (например, чтобы разделить акт и ДС по датам) можно в форме акта.
  if (periodDays.length) { if (periodDays[0] < from) from = periodDays[0]; const last = periodDays[periodDays.length - 1]; if (last > to) to = last; }
  if (from > to) to = from;
  const price = up && up.price > 0 ? up.price : prices.base, customer = actCustomerDefaults(db), primarySigner = { rep: customer.rep, basis: customer.basis, position: customer.position, signer: customer.signer }, signers = actSavedSigners(db), defaultSignerId = actDefaultSignerId(db);
  const defaultSigner = defaultSignerId && signers.find(s => s.id === defaultSignerId);
  if (defaultSigner) Object.assign(customer, { rep: defaultSigner.rep, basis: defaultSigner.basis, position: defaultSigner.position, signer: defaultSigner.signer });
  const contractor = actContractorFor(c, kind, dk, modernIp === true);
  const dsNo = dsUp ? (dsUp.number || (up && up.dsNo) || '') : (up ? up.dsNo : ''), dsDate = dsUp ? (dsUp.date || (up && up.dsDate) || '') : (up ? up.dsDate : '');
  return { kind, docKind: dk, date, city: 'г.Москва', contractId: matched ? matched.id : '', contractNo, contractDate, dsNo, dsDate,
    work: (up && up.work) || (matched && matched.subject) || (k && k.subject) || CONTRACT_ACTS.WORK_DEFAULT,
    periodFrom: from, periodTo: to, price, basePrice: price, priceRules: prices.rules, savedBasePrice: saved.base, savedPriceRules: saved.rules, workSettings: (wsDate || wsRules.length) ? { date: wsDate, rules: wsRules } : null, contracts, points, signers, customer, primarySigner, defaultSignerId, contractor,
    dsSource: dsUp ? { id: dsUp.id, name: dsUp.file.name, number: dsUp.number, date: dsUp.date } : null,
    uploaded: up ? { id: up.id, name: up.file.name, date: up.date, contractNo: up.contractNo, contractDate: up.contractDate, dsNo: up.dsNo, dsDate: up.dsDate, contractorKind: up.contractorKind } : null };
}
/* сохраняем факт выполнения точки подрядчиком: если выполнение снимут, а точку потом перевыполнит сотрудник или другой
   подрядчик, прежний результат не пропадает из «Сделанных точек» и актов */
function rememberCpDone(j, pl, source) {
  if (!pl || !pl.doneAt) return;
  const ids = [...new Set([pl.cpAssignee, pl.doneByCp].filter(id => id && db.counterparties && db.counterparties[id]))];
  if (!ids.length) return;
  const list = Array.isArray(pl.cpDoneHist) ? pl.cpDoneHist.slice() : [];
  const no = pl.dtNo || String(pl.label || '').split(' · ')[0] || pl.label || '';
  const snap = { no: String(no).slice(0, 80), addr: String(pl.addr || '').slice(0, 300), ptype: String(pl.ptype || '').slice(0, 100), notWorking: !!pl.notWorking, jobId: String(j.id || ''), jobTitle: String(j.title || '').slice(0, 300) };
  ids.forEach(cpId => {
    if (list.some(h => h && h.cpId === cpId && h.at === pl.doneAt)) return;
    list.push({ id: newId(), cpId, at: String(pl.doneAt), by: pl.doneBy || null, doneByCp: pl.doneByCp || null, source: source || '', ...snap });
  });
  pl.cpDoneHist = list.slice(-100);
}
/* перевод выполненной точки на другого исполнителя: дата/время, фото, комментарий и отметки сохраняются;
   прежний исполнитель теряет зачёт (это именно перенос, а не история снятия), данные Д2 и карта обновляются */
function transferPlaceExecutor(j, jid, pl, cp, u, user, now) {
  if (!j || !pl || !pl.doneAt || (!cp && !u)) return false;
  const cpId = cp ? String(cp) : '', uid = u ? String(u.id) : '';
  const oldCp = pl.doneByCp || '', oldU = pl.doneBy || '';
  const same = cpId ? oldCp === cpId && !oldU : (!oldCp && oldU === uid);
  if (!same) {
    pl.executorEdits = (Array.isArray(pl.executorEdits) ? pl.executorEdits : []).slice(-19);
    pl.executorEdits.push({ at: now, by: user.id, from: oldCp ? 'cp:' + oldCp : oldU, to: cpId ? 'cp:' + cpId : uid });
  }
  let cpUser = null;
  if (cpId) {
    cpUser = orgUsers().find(x => x.cpId === cpId && !x.blocked) || null;
    pl.doneByCp = cpId; pl.doneBy = null; pl.cpAssignee = cpId; delete pl.coAssignees;
    if (cpUser) pl.assignee = cpUser.id; else delete pl.assignee;
  } else {
    pl.doneBy = uid; delete pl.doneByCp; pl.assignee = uid; delete pl.cpAssignee; delete pl.coAssignees;
  }
  const wU = cpId ? cpUser : u;
  if (wU && FIELD(wU)) { j.workers = Array.isArray(j.workers) ? j.workers : []; if (!j.workers.includes(wU.id)) j.workers.push(wU.id); }
  // данные Д2 для подрядчиков: запись «работа|номер точки» указывает на нового исполнителя
  const no = String(pl.dtNo || String(pl.label || '').split(' · ')[0] || pl.label || '').trim();
  if (db.d2active && no) {
    db.d2done = db.d2done && typeof db.d2done === 'object' ? db.d2done : {};
    const key = jid + '|' + no, old = db.d2done[key];
    const base = { ...(old || {}), jobId: jid, no, at: String((old && old.at) || pl.doneAt || now), jobTitle: String(j.title || ''), placeId: String(pl.id || ''), label: String(pl.label || ''), addr: String(pl.addr || ''), ptype: String(pl.ptype || ''), lat: Number(pl.lat) || 0, lng: Number(pl.lng) || 0, notWorking: !!pl.notWorking, file: String((old && old.file) || ''), link: String((old && old.link) || (pl.d2 && pl.d2.link) || ''), brigade: String((old && old.brigade) || (pl.d2 && pl.d2.brigade) || '') };
    if (cpId) db.d2done[key] = { ...base, cpId, uid: '', loadedAt: now, by: user.id, manual: true };
    else if (old) db.d2done[key] = { ...base, cpId: '', uid, loadedAt: now, by: user.id, manual: true };
  }
  // назначение на карте объектов для этой точки — тоже на нового исполнителя
  if (db.dt && Array.isArray(db.dt.points)) for (const pt of db.dt.points) {
    if (!pt || !pt.no || pt.no !== no) continue;
    if (cpId) { pt.cpAssignee = cpId; if (cpUser) pt.assignee = cpUser.id; else delete pt.assignee; }
    else { delete pt.cpAssignee; pt.assignee = uid; }
    delete pt.coAssignees; pt.assignedAt = now; pt.assignedBy = user.id;
  }
  j.updatedAt = now; j.updatedBy = user.id;
  return true;
}
/* the administrator removes the completion from a work point: photos, comment and the mark go, the point is open again,
   a finished work becomes «В работе» again (used by «Удалить выполнение» and «Убрать из закрытых» on the object map) */
function clearPlaceDone(j, pl, user) {
  rememberCpDone(j, pl, 'clear');
  const ph = pl.photos || {}, files = [...Object.entries(ph).filter(([k]) => k !== '_extra').map(([, f]) => f), ...(ph._extra || [])];
  for (const f of files) if (f && f.id && db.files[f.id]) { delete db.files[f.id]; try { fs.unlinkSync(path.join(filesDir(), f.id)); } catch {} }
  ['doneAt', 'doneBy', 'doneByCp', 'adminMark', 'notWorking', 'comment', 'editedAt', 'editedBy', 'reportAt', 'reportBy'].forEach(k => delete pl[k]); pl.photos = {};
  pl.clearedAt = new Date().toISOString(); pl.clearedBy = user.id;
  if (j.status === 'done') { j.status = 'work'; j.doneAt = null; j.doneBy = null; }
  j.updatedAt = pl.clearedAt; j.updatedBy = user.id;
}

/* blocked by the system administrator or the paid term is over (the last day still works) */
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ruDate = s => s ? s.split('-').reverse().join('.') : '';
function orgState(o) {
  if (!o) return { blocked: true, message: 'Организация не найдена. Обратитесь к администратору системы.' };
  if (o.blocked) return { blocked: true, reason: 'manual', message: `Доступ организации «${o.name}» заблокирован администратором системы.${o.blockNote ? ' ' + o.blockNote : ''} Обратитесь к администратору системы.` };
  if (o.until && localDate() > o.until) return { blocked: true, reason: 'expired', message: `Срок работы организации «${o.name}» истёк ${ruDate(o.until)}. Доступ заблокирован. Для продления обратитесь к администратору системы.` };
  const left = o.until ? Math.round((Date.parse(o.until) - Date.parse(localDate())) / 864e5) : null;
  return { blocked: false, left, warn: left !== null && left <= 7 ? `Доступ организации действует до ${ruDate(o.until)} включительно${left === 0 ? ' (последний день)' : ` (осталось ${left} дн.)`}.` : '' };
}

let secret;
try { secret = fs.readFileSync(SECRET_FILE); } catch {
  secret = crypto.randomBytes(32); fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
}
/* «SSH-консоль»: the manager or the administrator keeps his servers and commands (encrypted, only for himself) and connects;
   the server of the program runs the OpenSSH client («ssh -tt»), its output goes to the browser as a stream (SSE), the keys come back by POST */
const SSH_BIN = process.env.SSH_BIN || 'ssh';
const SSH_SESS = new Map();   // sid → a running connection
try { for (const f of fs.readdirSync(path.join(DATA_DIR, 'ssh-tmp'))) fs.unlinkSync(path.join(DATA_DIR, 'ssh-tmp', f)); } catch {}
const sshTmp = () => { const d = path.join(DATA_DIR, 'ssh-tmp'); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; };
const sshHome = () => { const d = path.join(DATA_DIR, 'ssh-home'); fs.mkdirSync(path.join(d, '.ssh'), { recursive: true, mode: 0o700 }); return d; };
function sshEmit(S, ev, data) { const msg = (ev ? `event: ${ev}\n` : '') + (ev ? '' : `id: ${S.seq}\n`) + `data: ${data}\n\n`; for (const r of S.subs) { try { r.write(msg); } catch {} } }
function sshPush(S, buf) {
  S.seq++; const b64 = buf.toString('base64'); S.chunks.push([S.seq, b64]); S.size += b64.length;
  while (S.size > 2e6 && S.chunks.length > 1) S.size -= S.chunks.shift()[1].length;   // the last ~1.5 MB of the output for a reconnect
  sshEmit(S, null, b64);
}
function sshCleanup(S) { for (const f of S.tmp) { try { fs.unlinkSync(f); } catch {} } S.tmp = []; }
function sshClose(S, why) { if (S.closed) return; S.why = why || ''; sshCleanup(S); try { process.kill(-S.proc.pid, 'SIGTERM'); } catch { try { S.proc.kill('SIGTERM'); } catch {} } setTimeout(() => { if (!S.closed) { try { process.kill(-S.proc.pid, 'SIGKILL'); } catch {} } }, 3000).unref(); }
setInterval(() => { const now = Date.now();
  for (const [sid, S] of SSH_SESS) {
    if (!S.closed && !S.subs.size && now - S.last > 30 * 60e3) sshClose(S, 'нет активности 30 минут');
    if (S.closed && now - S.closedAt > 10 * 60e3) SSH_SESS.delete(sid);
  } }, 60e3).unref();
function sshStart(user, srv, cols, rows) {
  const host = String(srv.host || '').trim(), login = String(srv.user || '').trim(), port = Number(srv.port) || 22;
  if (!/^[A-Za-z0-9.:\[\]_-]+$/.test(host) || host.startsWith('-')) throw new Error('Неверный адрес сервера');
  if (!/^[A-Za-z0-9._@\\-]+$/.test(login) || login.startsWith('-')) throw new Error('Неверное имя пользователя');
  if (!(port >= 1 && port <= 65535)) throw new Error('Неверный порт');
  const c = Math.max(20, Math.min(400, Math.round(Number(cols) || 120))), r = Math.max(5, Math.min(200, Math.round(Number(rows) || 32)));
  const tmp = [], args = ['-tt', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'UserKnownHostsFile=' + path.join(DATA_DIR, 'ssh_known_hosts'), '-o', 'ServerAliveInterval=30', '-o', 'ConnectTimeout=15', '-p', String(port)];
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: sshHome(), TERM: 'xterm-256color', LANG: 'C.UTF-8' };
  if (srv.auth === 'key' && srv.key) {
    const f = path.join(sshTmp(), 'k-' + crypto.randomBytes(8).toString('hex')); fs.writeFileSync(f, String(srv.key).replace(/\r\n/g, '\n').trim() + '\n', { mode: 0o600 }); tmp.push(f);
    args.push('-i', f, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey');
    if (srv.password) { const a = path.join(sshTmp(), 'a-' + crypto.randomBytes(8).toString('hex') + '.sh'); fs.writeFileSync(a, '#!/bin/sh\nprintf \'%s\\n\' "$SED_SSH_PW"\n', { mode: 0o700 }); tmp.push(a); Object.assign(env, { SSH_ASKPASS: a, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', SED_SSH_PW: String(srv.password) }); }
  } else if (srv.password) {
    // the password is given by an askpass script from the environment of this process only (it is not written to a file)
    const a = path.join(sshTmp(), 'a-' + crypto.randomBytes(8).toString('hex') + '.sh'); fs.writeFileSync(a, '#!/bin/sh\nprintf \'%s\\n\' "$SED_SSH_PW"\n', { mode: 0o700 }); tmp.push(a);
    Object.assign(env, { SSH_ASKPASS: a, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', SED_SSH_PW: String(srv.password) });
    args.push('-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'NumberOfPasswordPrompts=1', '-o', 'PubkeyAuthentication=no');
  }
  args.push('--', login + '@' + host);
  // Linux and other Unix servers: the size of the terminal of the browser (ssh without a local terminal cannot pass it)
  if (srv.os !== 'other') args.push(`stty cols ${c} rows ${r} 2>/dev/null; exec "\${SHELL:-/bin/sh}" -l`);
  const proc = spawn(SSH_BIN, args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const sid = crypto.randomBytes(12).toString('base64url');
  const S = { sid, uid: user.id, orgId: user.orgId, srvId: srv.id || '', name: srv.name || host, host, proc, chunks: [], size: 0, seq: 0, subs: new Set(), last: Date.now(), closed: false, code: null, tmp, at: new Date().toISOString() };
  SSH_SESS.set(sid, S);
  proc.stdout.on('data', b => sshPush(S, b)); proc.stderr.on('data', b => { if (!S.hostKey && /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(b.toString())) S.hostKey = true; sshPush(S, b); });
  proc.on('error', e => { sshPush(S, Buffer.from(e.code === 'ENOENT' ? '\r\n[На сервере программы не установлен клиент SSH (OpenSSH). Установите пакет openssh-client.]\r\n' : '\r\n[Ошибка запуска ssh: ' + e.message + ']\r\n')); });
  proc.on('close', code => { S.closed = true; S.closedAt = Date.now(); S.code = code; sshCleanup(S); sshEmit(S, 'exit', JSON.stringify({ code, why: S.why || '', hostKey: !!S.hostKey, srvId: S.srvId })); for (const r of S.subs) { try { r.end(); } catch {} } S.subs.clear(); });
  // the key and the askpass script are needed only at the login
  setTimeout(() => { for (const f of S.tmp) { try { fs.unlinkSync(f); } catch {} } S.tmp = []; }, 60e3).unref();
  return S;
}
/* «Сетевая папка»: a file server in another network runs a small agent (public/netshare/) on its own 127.0.0.1 and opens a reverse SSH tunnel
   «ssh -N -R 127.0.0.1:<port>:127.0.0.1:<agent port> user@<this server>»; the program asks the agent through 127.0.0.1:<port> for the list of files.
   NETSHARE_HOST — where the tunnels end (127.0.0.1; in Docker — the address of the host), NETSHARE_PORTS — the allowed ports of the tunnels. */
const NS_HOST = process.env.NETSHARE_HOST || '127.0.0.1';
const NS_PORTS = (() => { const m = String(process.env.NETSHARE_PORTS || '20000-20999').match(/^(\d+)-(\d+)$/); return m ? [Number(m[1]), Number(m[2])] : [20000, 20999]; })();
const nsSees = (u, x) => HEAD(u) || !x.restricted || (x.viewers || []).includes(u.id);
const nsPublic = x => ({ id: x.id, name: x.name, root: x.root, port: x.port, restricted: !!x.restricted, viewers: x.viewers || [], at: x.at, by: x.by });
// a GET to the agent through the tunnel; the answer must be the JSON of the agent
function nsAgent(x, pth, q){
  return new Promise(resolve => {
    const token = (vaultDec(x.token) || {}).t || '';
    const rq = http.get({ host: NS_HOST, port: x.port, path: pth + '?' + new URLSearchParams(q).toString(), headers: { 'X-Token': token, Host: 'localhost' }, timeout: 10000 }, r => {
      const ch = []; let n = 0;
      r.on('data', c => { n += c.length; if (n > 8e6) { rq.destroy(); return resolve({ ok: false, error: 'Слишком большой ответ агента' }); } ch.push(c); });
      r.on('end', () => { try { const j = JSON.parse(Buffer.concat(ch).toString('utf8')); resolve(j && typeof j === 'object' ? j : { ok: false, error: 'Неверный ответ агента' }); } catch { resolve({ ok: false, error: 'Ответ не похож на агента «Сетевая папка» — проверьте порт' }); } });
    });
    rq.on('timeout', () => { rq.destroy(); resolve({ ok: false, error: 'Агент не ответил за 10 секунд' }); });
    rq.on('error', e => resolve({ ok: false, offline: true, error: e.code === 'ECONNREFUSED' ? 'Нет подключения: туннель не открыт или агент не запущен' : 'Нет подключения: ' + e.code }));
  });
}
/* «Личное хранилище»: the entries of a user are kept encrypted (AES-256-GCM) with a key derived from secret.key */
const VAULT_KEY = crypto.createHash('sha256').update(Buffer.concat([secret, Buffer.from('sed-vault-v1')])).digest();
const vaultEnc = obj => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', VAULT_KEY, iv); const e = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return 'v1:' + Buffer.concat([iv, c.getAuthTag(), e]).toString('base64'); };
const vaultDec = s => { try { const b = Buffer.from(String(s).slice(3), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', VAULT_KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')); } catch { return null; } };

/* ---------- passwords and sessions ---------- */
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function checkPassword(u, pw) {
  const h = crypto.scryptSync(pw, u.salt, 64);
  return crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'));
}
const sign = s => crypto.createHmac('sha256', secret).update(s).digest('base64url');
function makeSession(u) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const body = `${u.id}.${exp}.${u.ver || 0}`;
  return `${body}.${sign(body)}`;
}
/* the system administrator «as the administrator of the main organization» (the switch in his header): while it is on, he is seen
   as an ordinary administrator of his organization — the data, the users, every section; the changes he makes go to his own record */
const actingViews = new WeakMap();
const asActing = u => {
  if (!u || !u.sys || !u.actAsOrg) return u;
  let v = actingViews.get(u);
  if (!v) { v = new Proxy(u, { get: (t, k) => k === 'sys' ? false : k === 'role' ? 'admin' : k === 'actingSys' ? true : t[k] }); actingViews.set(u, v); }
  return v;
};
function sessionUser(req) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const parts = m[1].split('.');
  if (parts.length !== 4) return null;
  const body = parts.slice(0, 3).join('.');
  const a = Buffer.from(sign(body)), b = Buffer.from(parts[3]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Number(parts[1]) < Date.now()) return null;
  const u = users.find(x => x.id === parts[0]);
  if (!u || u.blocked || String(u.ver || 0) !== parts[2] || contractorExpired(u)) return null;
  return asActing(u);
}
function cookie(req, value, maxAge) {
  const secure = COOKIE_SECURE || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
  return `sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/* login throttling: 10 failed attempts per 10 minutes per IP and login */
const attempts = new Map();
function clientIp(req) {
  return (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;
}
function throttled(ip) {
  const now = Date.now(), a = (attempts.get(ip) || []).filter(t => now - t < 600e3);
  attempts.set(ip, a);
  return a.length >= 10;
}

/* ---------- http helpers ---------- */
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
};
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SEC_HEADERS,
    'Content-Type': isBuf || typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}
const fail = (res, status, message) => send(res, status, { error: message });
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Слишком большой запрос'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJsonBody(req) {
  const buf = await readBody(req, MAX_JSON);
  try { const v = JSON.parse(buf.toString('utf8') || '{}'); if (v && typeof v === 'object' && !Array.isArray(v)) { req._json = v; return v; } } catch {}
  throw Object.assign(new Error('Некорректный JSON'), { status: 400 });
}
const newId = () => crypto.randomBytes(9).toString('base64url');
const clean = obj => { const o = { ...obj }; delete o.id; return o; };
const listOf = c => Object.entries(db[c]).map(([id, d]) => ({ id, ...d }));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
/* files that are safe to show inline; everything else is downloaded */
const INLINE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'text/csv']);

/* ---------- API ---------- */
/* «История изменений» (the administrator): every successful change made through the API — who, when, in which section,
   what (added / changed / deleted / an action) and the fields; secrets (passwords, keys, the vault) are never written */
const AUDIT_SKIP = new Set(['seen', 'seensec', 'login', 'logout', 'rev', 'setup', 'trial', 'msgs', 'chat', 'prefs', 'sn-guest', 'audit', 'act-as', 'acting']);
const AUDIT_SEC = { gmaps: 'Карта', preqs: 'Закупка расходников', jobs: 'Работы', orders: 'Заказы', invoices: 'Счета', tasks: 'План-график', counterparties: 'Контрагенты', points: 'Точки', stock: 'Склад', products: 'Продукция', projects: 'Проекты',
  receipts: 'Приходы', d2: 'Отчёты из Д2', akb: 'Жизнь АКБ', offmod: 'Модемы не на связи', m15: 'Накладные М-15', orgreq: 'Реквизиты организации', users: 'Пользователи', files: 'Файлы', notes: 'Мои задачи', etasks: 'Задачи сотрудникам', est: 'Быстрая смета', snmap: 'Этикетки для модемов', dt: 'Карта объектов', vehicles: 'Транспорт',
  parts: 'Запчасти', checks: 'Чеки', ipbuys: 'Закупка у ИП', trips: 'Путевые листы', refs: 'Справочники', labels: 'Печать этикеток', netshare: 'Сетевая папка', ssh: 'SSH-консоль', devs: 'Разработки', jobgroups: 'Группы работ',
  cal: 'Мой календарь', overtime: 'Ненорм. день', vault: 'Личное хранилище', orgs: 'Организации', password: 'Пароль', requests: 'Заявки', reqEquip: 'Оборудование', staffMarks: 'Отметки сотрудников', workCal: 'График работы', tor: 'Заказы транспорта' };
const AUDIT_SUB = { pay: 'отметил оплату', done: 'отметил выполнение', move: 'скорректировал местоположение', income: 'оприходовал', moves: 'движение по складу', reqs: 'требования', writeoff: 'список списания', comment: 'комментарий', guest: 'гостевая страница', 'api-key': 'ключ доступа', cfg: 'конфигурация модема', read: 'прочитано' };
const AUDIT_SECRET = /pass|secret|token|key|hash|salt|pin|cred/i;
const auditLabel = o => { if (!o || typeof o !== 'object') return ''; for (const k of ['title', 'name', 'number', 'label', 'login', 'imei', 'no', 'text']) if (o[k] != null && o[k] !== '' && typeof o[k] !== 'object') return String(o[k]).slice(0, 120); return ''; };
function auditPre(p) {
  try { const c = db[p[1]]; if (c && typeof c === 'object' && p[2]) { const o = Array.isArray(c) ? c.find(x => x && x.id === p[2]) : c[p[2]]; if (o) {
    if (p[3] === 'places' && p[4]) { const pl = (o.places || []).find(x => x.id === p[4]); return [auditLabel(o), pl ? 'точка «' + (pl.label || pl.id) + '»' : ''].filter(Boolean).join(' · '); }
    return auditLabel(o); } } if (p[1] === 'users' && p[2]) { const u = users.find(x => x.id === p[2]); if (u) return u.name + ' (' + u.login + ')'; } } catch {}
  return '';
}
const auditVal = v => v == null ? '' : typeof v === 'object' ? (Array.isArray(v) ? `[${v.length}]` : '{…}') : String(v).replace(/\s+/g, ' ').slice(0, 80);
let auditT = null;
function auditLog(req, res, p, m, pre) {
  if (res.statusCode >= 400 || AUDIT_SKIP.has(p[1])) return;
  if (p[1] === 'est' && p[2] === 'sheets' && m === 'PATCH') return;
  if (p[1] === 'mail') return;   // the mailbox is personal: its letters and passwords are not written into the log   // the estimate saves itself at every key — only creation and deletion are written
  const u = sessionUser(req); if (!u || ['orgs', 'server', 'trials', 'backups', 'restore'].includes(p[1])) return;
  const b = req._json || {}, sec = AUDIT_SEC[p[1]] || p[1], sub = p.slice(3).find(x => AUDIT_SUB[x]) || (p[2] && AUDIT_SUB[p[2]] ? p[2] : '');
  const act = sub ? (m === 'DELETE' ? 'Удалил: ' : '') + AUDIT_SUB[sub] : m === 'DELETE' ? 'Удалил' : m === 'POST' && (p.length <= 2 || ['works', 'mats', 'sheets'].includes(p[2]) && p.length === 3) ? 'Добавил' : m === 'POST' ? 'Действие' : 'Изменил';
  const hide = ['vault', 'password', 'ssh', 'netshare'].includes(p[1]) || (p[1] === 'snmap' && p[2] === 'cfg');
  const fields = hide ? [] : Object.keys(b).filter(k => !AUDIT_SECRET.test(k)).slice(0, 25).map(k => [k, auditVal(b[k])]);
  const obj = pre || (hide ? '' : auditLabel(b)) || '';
  const A = db.audit = Array.isArray(db.audit) ? db.audit : [];
  A.push({ at: new Date().toISOString(), by: u.id, name: u.name, role: u.role, act, sec, obj, path: '/' + p.slice(1).join('/'), m, fields, ip: clientIp(req) });
  if (A.length > 30000) A.splice(0, A.length - 30000);
  // written a little later in one go (the change itself is already saved by its handler)
  const e = ctx(); clearTimeout(auditT); auditT = setTimeout(() => { try { writeJSON(e.file, e.db); e.stamp = stamp(e.file); } catch {} }, 1500);
}
async function api(req, res, url) {
  const m = req.method; if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return apiInner(req, res, url);
  const p = url.pathname.split('/').filter(Boolean), pre = auditPre(p);
  try { return await apiInner(req, res, url); } finally { try { auditLog(req, res, p, m, pre); } catch (e) {} }
}
/* the price of a unit from the accounting balance of 1C: the sum of the balance divided by its quantity */
const acctPrice = r => r.sum != null && Number(r.qty) > 0 ? Math.round(r.sum / r.qty * 100) / 100 : null;
function acctSetPrice(it, r, now){ const pr = acctPrice(r); if (pr == null) return false; it.price = pr; it.priceAt = now; it.priceSrc = '1С'; it.acctSum = r.sum; return true; }
async function apiInner(req, res, url) {
  const p = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const m = req.method;

  if (m !== 'GET' && req.headers['x-sed'] !== '1') return fail(res, 403, 'Запрос отклонён');

  if (p[1] === 'setup' && m === 'GET') return send(res, 200, { needed: users.length === 0 });
  const blockedFail = st => send(res, 423, { error: st.message, orgBlocked: true });
  if (p[1] === 'setup' && m === 'POST') {
    if (users.length) return fail(res, 409, 'Администратор уже создан. Войдите со своим логином');
    const b = await readJsonBody(req);
    const err = validateUser(b, true); if (err) return fail(res, 400, err);
    const u = addUser(String(b.login), 'admin', String(b.name).trim(), String(b.password), MAIN_ORG, true);
    console.log(`Через браузер создан администратор системы «${u.login}».`);
    return send(res, 200, meInfo(asActing(u)), { 'Set-Cookie': cookie(req, makeSession(u), SESSION_DAYS * 86400) });
  }
  // a request for a trial access — without a session; a hidden field catches robots, an address may send 5 an hour
  if (p[1] === 'trial' && m === 'POST') {
    const b = await readJsonBody(req) || {}, t = (v, n) => String(v ?? '').trim().slice(0, n), key = 'trial|' + clientIp(req), now = Date.now();
    const a = (attempts.get(key) || []).filter(x => now - x < 3600e3); attempts.set(key, a);
    if (a.length >= 5) return fail(res, 429, 'Слишком много запросов с этого адреса. Попробуйте через час.');
    if (t(b.website, 200)) return send(res, 200, { ok: true });
    const x = { org: t(b.org, 200), type: TRIAL_TYPES[b.type] ? b.type : '', name: t(b.name, 200), phone: t(b.phone, 40), email: t(b.email, 200).toLowerCase(), comment: t(b.comment, 2000) };
    if (!x.org) return fail(res, 400, 'Укажите название организации');
    if (!x.type) return fail(res, 400, 'Выберите тип системы');
    if (!x.name) return fail(res, 400, 'Укажите имя контактного лица');
    if (x.phone.replace(/\D/g, '').length < 6) return fail(res, 400, 'Укажите номер телефона');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x.email)) return fail(res, 400, 'Укажите почту, например name@company.ru');
    const L = trialsDb(); if (L.length >= 5000) L.splice(0, L.length - 4000);
    L.push({ id: newId(), at: new Date().toISOString(), ...x, ip: clientIp(req), status: 'new' }); saveTrials(); a.push(now);
    return send(res, 200, { ok: true });
  }
  if (p[1] === 'login' && m === 'POST') {
    const { login = '', password = '' } = await readJsonBody(req);
    const key = clientIp(req) + '|' + String(login).trim().toLowerCase();
    if (throttled(key)) return fail(res, 429, 'Слишком много попыток входа. Подождите 10 минут.');
    const u = users.find(x => x.login === String(login).trim().toLowerCase());
    if (!u || !checkPassword(u, String(password))) {
      attempts.get(key).push(Date.now());
      return fail(res, 401, 'Неверный логин или пароль');
    }
    if (u.blocked) return fail(res, 403, 'Учётная запись заблокирована. Обратитесь к администратору');
    if (contractorExpired(u)) return fail(res, 403, `Срок доступа подрядчика истёк ${u.accessUntil.split('-').reverse().join('.')}. Обратитесь к администратору`);
    const ost = orgState(orgById(u.orgId)); if (ost.blocked) return blockedFail(ost);
    u.lastLoginAt = new Date().toISOString(); saveUsers();
    return send(res, 200, meInfo(asActing(u)), { 'Set-Cookie': cookie(req, makeSession(u), SESSION_DAYS * 86400) });
  }
  if (p[1] === 'logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) });

  const user = sessionUser(req);
  if (!user) return fail(res, 401, 'Требуется вход');

  const ost = orgState(orgById(user.orgId));
  if (ost.blocked) return blockedFail(ost);
  if (p[1] === 'me' && m === 'GET') return send(res, 200, meInfo(user));
  if (p[1] === 'orgs') return orgsApi(req, res, p, m, user);
  if (p[1] === 'backups') return backupsApi(req, res, p, m, user);
  if (p[1] === 'stats') return statsApi(req, res, m, user);
  if (p[1] === 'chat') return chatApi(req, res, p, m, user);
  // the switch of the system administrator: «Интерфейс основной организации» ↔ «Администратор системы»
  if (p[1] === 'sys-mode' && m === 'POST') {
    const real = users.find(x => x.id === user.id);
    if (!real || !real.sys) return fail(res, 403, 'Переключение есть только у администратора системы');
    const b = await readJsonBody(req) || {}; real.actAsOrg = !!b.org; saveUsers();
    return send(res, 200, meInfo(asActing(real)));
  }
  if (p[1] === 'prefs' && m === 'PUT') { user.prefs = cleanPrefs(await readJsonBody(req) || {}); saveUsers(); return send(res, 200, { ok: true, prefs: user.prefs }); }
  // the system administrator manages organizations, backups and the server, not the work of an organization
  if (p[1] === 'presentation.pdf' && m === 'GET') {
    if (!user.sys) return fail(res, 403, 'Презентацию скачивает администратор системы');
    let st; try { st = fs.statSync(PRESENTATION_FILE); } catch { return fail(res, 404, 'Файл презентации не найден на сервере'); }
    const name = encodeURIComponent('Управление предприятием — презентация.pdf');
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/pdf', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="presentation.pdf"; filename*=UTF-8''${name}`, 'Cache-Control': 'private, no-cache' });
    return fs.createReadStream(PRESENTATION_FILE).pipe(res);
  }
  if (user.sys && !['rev', 'password', 'trials'].includes(p[1])) return fail(res, 403, 'Администратор системы управляет организациями. Для работы с данными войдите администратором организации');
  // «Сотрудник» and «Подрядчик» see and change only the work given to them
  // in the requests system an employee makes and does requests and attaches files to them
  if ((FIELD(user) || user.role === 'executor') && !['rev', 'data', 'password', 'jobs', 'overtime', 'checks', 'trips', 'tor', 'vault', 'netshare', 'snmap', 'akb', 'offmod', 'cal', 'msgs', 'mail', 'preqs', 'feed', 'seensec', 'est', 'etasks', 'seen'].includes(p[1]) && !(orgType(user) === 'requests' && ['requests', 'files'].includes(p[1]))
    && !(p[1] === 'devs' || p[1] === 'notes' || p[1] === 'files')) return fail(res, 403, 'Недостаточно прав');
  if (p[1] === 'users') {
    if (user.role !== 'admin') return fail(res, 403, 'Управлять пользователями может только администратор');
    const target = p[2] && orgUsers().find(u => u.id === p[2]);
    if (m === 'GET' && !p[2]) return send(res, 200, orgUsers().map(adminUser));
    if (m === 'POST' && !p[2]) {
      const b = await readJsonBody(req);
      const err = validateUser(b, true); if (err) return fail(res, 400, err);
      if (!ROLES[b.role]) return fail(res, 400, 'Неизвестная роль');
      if (orgType(user) === 'ip' && !IP_ROLES.includes(b.role)) return fail(res, 400, 'В организации «ИП / самозанятый» роли: администратор, руководитель, бухгалтер');
      if (orgType(user) === 'requests' ? !REQ_ROLES.includes(b.role) : b.role === 'executor') return fail(res, 400, orgType(user) === 'requests' ? 'В системе заявок роли: администратор, руководитель, исполнитель, пользователь' : 'Роль «Исполнитель» есть только в системе заявок');
      if (b.role === 'contractor' && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.accessUntil || ''))) return fail(res, 400, 'Для подрядчика укажите, до какой даты у него доступ');
      const nu = addUser(String(b.login), b.role, String(b.name).trim(), String(b.password), user.orgId);
      if (b.role === 'contractor') nu.accessUntil = String(b.accessUntil);
      // made from a counterparty «Подрядчик» — the link is kept (the card of the counterparty lists its users)
      if (b.cpId && db.counterparties[b.cpId]) { nu.cpId = String(b.cpId); saveUsers(); }
      nu.hide = cleanHide(b.hide); saveUsers();
      return send(res, 200, adminUser(nu));
    }
    if (!target) return fail(res, 404, 'Пользователь не найден');
    if (target.sys && !user.sys) return fail(res, 403, 'Учётную запись администратора системы меняет только он сам');
    if (m === 'PATCH') {
      const b = await readJsonBody(req);
      if (b.role !== undefined) {
        if (!ROLES[b.role]) return fail(res, 400, 'Неизвестная роль');
        if (orgType(user) === 'ip' && !IP_ROLES.includes(b.role)) return fail(res, 400, 'В организации «ИП / самозанятый» роли: администратор, руководитель, бухгалтер');
        if (orgType(user) === 'requests' ? !REQ_ROLES.includes(b.role) : b.role === 'executor') return fail(res, 400, orgType(user) === 'requests' ? 'В системе заявок роли: администратор, руководитель, исполнитель, пользователь' : 'Роль «Исполнитель» есть только в системе заявок');
        if (target.id === user.id && b.role !== 'admin') return fail(res, 400, 'Нельзя снять роль администратора с самого себя');
        target.role = b.role;
      }
      if (b.accessUntil !== undefined || b.role !== undefined) {
        if (target.role === 'contractor') {
          const d = String(b.accessUntil ?? target.accessUntil ?? '');
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return fail(res, 400, 'Для подрядчика укажите, до какой даты у него доступ');
          target.accessUntil = d;
        } else delete target.accessUntil;
      }
      if (b.hide !== undefined) target.hide = cleanHide(b.hide);
      if (b.name !== undefined) { if (!String(b.name).trim()) return fail(res, 400, 'Укажите имя'); target.name = String(b.name).trim().slice(0, 120); }
      if (b.login !== undefined) {
        const login = String(b.login).trim().toLowerCase();
        if (!/^[a-z0-9._-]{2,40}$/.test(login)) return fail(res, 400, 'Логин: от 2 символов, латиница, цифры, точка, дефис или подчёркивание');
        if (users.some(u => u.login === login && u.id !== target.id)) return fail(res, 400, 'Такой логин уже есть');
        target.login = login;
      }
      if (b.blocked !== undefined) {
        if (target.id === user.id) return fail(res, 400, 'Нельзя заблокировать самого себя');
        target.blocked = !!b.blocked;
        if (target.blocked) target.ver = (target.ver || 0) + 1;   // end active sessions
      }
      if (b.password !== undefined) {
        if (String(b.password).length < 8) return fail(res, 400, 'Пароль должен быть не короче 8 символов');
        Object.assign(target, hashPassword(String(b.password)), { ver: (target.ver || 0) + 1 });
      }
      saveUsers();
      return send(res, 200, adminUser(target));
    }
    if (m === 'DELETE') {
      if (target.id === user.id) return fail(res, 400, 'Нельзя удалить самого себя');
      if (target.sys) return fail(res, 400, 'Администратора системы удалить нельзя');
      users = users.filter(u => u.id !== target.id); saveUsers();
      return send(res, 200, { ok: true });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'audit' && m === 'GET') {
    if (user.role !== 'admin') return fail(res, 403, 'Историю изменений видит администратор');
    const q = String(url.searchParams.get('q') || '').toLowerCase(), by = url.searchParams.get('by') || '', sec = url.searchParams.get('sec') || '', from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '', act = url.searchParams.get('act') || '';
    const A = Array.isArray(db.audit) ? db.audit : [], out = [];
    for (let i = A.length - 1; i >= 0 && out.length < 2000; i--) { const x = A[i];
      if (by && x.by !== by) continue; if (sec && x.sec !== sec) continue; if (from && x.at.slice(0, 10) < from) continue; if (to && x.at.slice(0, 10) > to) continue;
      if (act && !(act === 'add' ? x.act === 'Добавил' : act === 'del' ? x.act.startsWith('Удалил') : act === 'edit' ? x.act === 'Изменил' : !['Добавил', 'Изменил'].includes(x.act) && !x.act.startsWith('Удалил'))) continue;
      if (q && ![x.name, x.sec, x.obj, x.act, x.path, ...(x.fields || []).map(f => f.join(' '))].join(' ').toLowerCase().includes(q)) continue;
      out.push(x); }
    return send(res, 200, { list: out, total: A.length, secs: [...new Set(A.map(x => x.sec))].sort() });
  }
  /* «Лента событий»: what is new and what changed in the system — the change log filtered by what the user may see;
     personal sections (notes, the calendar, the mail, the vault, the messages) never get here; employees and contractors do not get the feed */
  if (p[1] === 'feed' && m === 'GET') {
    if (user.sys || FIELD(user) || orgType(user) === 'requests') return send(res, 200, { list: [] });
    const KEY = { jobs: 'works', projects: 'works', jobgroups: 'works', orders: 'works', points: 'works', d2: 'works', dt: 'dt', tasks: 'plan', counterparties: 'cps', stock: 'stock:stock', products: 'stock:prods',
      receipts: 'stock:inc', m15: 'stock:inc', invoices: 'stock:pay', ipbuys: 'stock:ipbuy', vehicles: 'transport:cars', tor: 'transport:cars', parts: 'transport:parts', devs: 'devs', etasks: 'etasks',
      est: 'refs:est', offmod: 'refs:mods', akb: 'refs:mods', snmap: 'refs:labels', labels: 'refs:labels', refs: 'refs:list', preqs: 'preq', gmaps: 'gmap', checks: 'stock:checks', trips: 'stock:trips' };
    const ACC = HEAD(user) || user.role === 'accountant', A = Array.isArray(db.audit) ? db.audit : [], out = [];
    // «только для бухгалтера»: загруженные новые счета, чеки, чеки на топливо, сделанные списания, путевые листы, закупки у ИП
    const onlyAcc = url.searchParams.get('acc') === '1';
    const accCat = (q, x, fv) => x.m === 'POST' && q.length === 1 && x.act === 'Добавил' ? ({ invoices: 'inv', trips: 'trip', ipbuys: 'ipb', checks: fv.kind === 'fuel' ? 'fuel' : 'check' })[q[0]] || ''
      : ['orders', 'jobs'].includes(q[0]) && ['writeoff', 'woready'].includes(q[2]) && x.m === 'POST' ? 'wo' : q[0] === 'ipbuys' && q[2] === 'bought' ? 'ipb' : '';
    for (let i = A.length - 1; i >= 0 && i >= A.length - 8000 && out.length < 120; i--) { const x = A[i], q = String(x.path || '').split('/').filter(Boolean), k = KEY[q[0]];
      if (!k || !sees(user, k) || ['wodraft', 'seen'].includes(q[2]) || (q[0] === 'stock' && q[1] === 'acct-file')) continue;
      if (q[0] === 'preqs') { const r = (db.preqs || []).find(e => e.id === q[1]); if (!ACC && !(r && r.by === user.id)) continue; }
      else if (['invoices', 'ipbuys', 'receipts', 'm15', 'checks', 'trips'].includes(q[0]) && !ACC) continue;
      const fv0 = Object.fromEntries(x.fields || []), cat = accCat(q, x, fv0); if (onlyAcc && !cat) continue;
      else if (q[0] === 'etasks' && !HEAD(user)) continue;
      const link = q[0] === 'jobs' && db.jobs[q[1]] ? { job: q[1] } : q[0] === 'preqs' ? { hash: 'preq' } : q[0] === 'gmaps' ? { hash: 'gmap' } : { hash: { orders: 'orders', invoices: 'pay', ipbuys: 'ipbuy', stock: 'stock', products: 'prods', receipts: 'inc', m15: 'inc', tasks: 'plan', counterparties: 'cps', devs: 'devs', dt: 'dt', points: 'dt',
        vehicles: 'transport', tor: 'transport', parts: 'tparts', etasks: 'etasks', checks: 'checks', trips: 'trips', est: 'est', offmod: 'offmod', akb: 'akb', snmap: 'labels', labels: 'labels', refs: 'refs' }[q[0]] || 'works' };
      const prev = out[out.length - 1];
      // the same person changing the same thing one change after another — one line «×N»
      if (prev && prev.by === x.by && prev.path === x.path && prev.act === x.act && prev.cat === cat && !['inv', 'check', 'fuel', 'trip', 'ipb'].includes(cat) && Date.parse(prev.at0) - Date.parse(x.at) < 15 * 60000) { prev.n++; prev.at0 = x.at; continue; }
      const fv = Object.fromEntries(x.fields || []), PST = { new: 'Новая', ok: 'Согласована', order: 'Заказана', done: 'Получена', no: 'Отклонена', cancel: 'Отменена' };
      const SUBV = { status: 'сменил статус', comment: 'написал комментарий', comments: 'написал комментарий', got: 'отметил покупку', done: 'отметил выполнение', places: 'изменил точки', move: 'скорректировал местоположение', income: 'оприходовал',
        writeoff: 'сохранил список списания', woready: 'отметил «Готов к выгрузке»', wofull: 'изменил список на весь объём', reqs: 'изменил заявки', files: 'прикрепил файл', photos: 'добавил фото', bought: 'отметил «Куплено»', unbought: 'снял «Куплено»', reports: 'добавил отчёт' };
      const NOUN = { 'комментарий': 'написал комментарий', 'требования': 'изменил требования', 'список списания': 'сохранил список списания', 'движение по складу': 'изменил движение по складу', 'гостевая страница': 'изменил гостевую страницу', 'прочитано': 'отметил прочитанным' };
      let verb = x.act === 'Действие' ? (SUBV[q[3]] || SUBV[q[2]] || SUBV[q[4]] || 'изменил') : NOUN[x.act] || String(x.act || '').replace(/^Удалил: /, 'удалил ').replace(/^./, c => c.toLowerCase());
      const CATV = { inv: 'загрузил счёт', check: 'загрузил чек', fuel: 'загрузил чек на топливо', trip: 'загрузил путевой лист', ipb: q[2] === 'bought' ? 'отметил «Куплено» (закупка у ИП)' : 'добавил закупку у ИП', wo: q[2] === 'woready' ? 'сохранил списание, готово к выгрузке' : 'сохранил списание' };
      if (cat) verb = CATV[cat];
      if (verb === 'сменил статус' && fv.status) verb += ': ' + (q[0] === 'preqs' ? PST[fv.status] || fv.status : fv.status);
      let obj = /^\d+$/.test(x.obj || '') ? (q[0] === 'preqs' ? 'заявка № ' : '№ ') + x.obj : x.obj;
      if (!obj && q[0] === 'trips' && fv.jobId && db.jobs[fv.jobId]) obj = db.jobs[fv.jobId].title;
      if (!obj && q[0] === 'checks') obj = [/^\d{4}-\d{2}-\d{2}$/.test(fv.date || '') ? fv.date.split('-').reverse().join('.') : fv.date, fv.sum || fv.amount ? (fv.sum || fv.amount) + ' ₽' : ''].filter(Boolean).join(' · ');
      out.push({ at: x.at, at0: x.at, by: x.by, name: x.name, act: x.act, verb, cat, sec: x.sec, obj, path: x.path, n: 1, link, fields: (x.fields || []).map(f => f[0]).filter(f => !/^(id|_|rev)/.test(f)).slice(0, 6) });
    }
    return send(res, 200, { list: out.map(({ at0, path, ...r }) => r) });
  }
  if (p[1] === 'rev' && m === 'GET') return send(res, 200, { rev: db.rev, version: APP_VERSION, chat: chatUnread(user), msgs: user.sys ? 0 : msgUnread(user), msgsLast: user.sys ? '' : msgLast(user), ...(user.sys ? { trials: trialsNew() } : {}) });
  // «Запросы доступа»: the system administrator sees the requests, marks them (new / done / rejected), writes a note, deletes
  if (p[1] === 'trials') {
    if (!user.sys) return fail(res, 403, 'Запросы доступа видит администратор системы');
    const L = trialsDb();
    if (m === 'GET' && !p[2]) return send(res, 200, { list: L.slice().reverse(), types: TRIAL_TYPES });
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Запрос не найден — обновите страницу');
    if (m === 'PATCH') { const b = await readJsonBody(req) || {};
      if (b.status !== undefined) { if (!['new', 'done', 'rejected'].includes(b.status)) return fail(res, 400, 'Неизвестный статус'); x.status = b.status; x.handledAt = new Date().toISOString(); x.handledBy = user.id; }
      if (b.note !== undefined) x.note = String(b.note).slice(0, 2000);
      if (b.orgId !== undefined) x.orgId = String(b.orgId).slice(0, 40);
      saveTrials(); return send(res, 200, { ok: true, item: x }); }
    if (m === 'DELETE') { trials = L.filter(e => e !== x); saveTrials(); return send(res, 200, { ok: true }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'data' && m === 'GET') {
    // points written into works before they were marked on the map get the mark
    if (db.dt && Array.isArray(db.dt.points) && db.dt.points.some(x => x.need)) {
      const nd = new Map(db.dt.points.filter(x => x.need).map(x => [x.no, x.need])); let ch = false;
      for (const j of Object.values(db.jobs || {})) for (const pl of j.places || []) if (pl.dtNo && !pl.need && nd.has(pl.dtNo)) { pl.need = nd.get(pl.dtNo); ch = true; }
      if (ch) saveDb();
    }
    // the order of a production work follows the status of the work (they could part before)
    { let ch = false; for (const j of Object.values(db.jobs || {})) { const o = j.orderId && db.orders[j.orderId]; if (o && o.status !== jobToOrderSt(j.status)) { o.status = jobToOrderSt(j.status); ch = true; } } if (ch) saveDb(); }
    // production is part of «Работы»: an order without a work gets one
    if (HEAD(user)) { let ch = false; const linked = new Set(Object.values(db.jobs || {}).map(j => j.orderId).filter(Boolean));
      for (const [oid, o] of Object.entries(db.orders || {})) if (!linked.has(oid) && !o.jobId) {
        const id = newId(), st = o.status === 'closed' ? 'done' : o.status === 'work' ? 'work' : 'new';
        db.jobs[id] = { kind: 'prod', title: o.title || o.number || 'Заказ', customerId: o.customerId || null, due: o.deadline || '', description: '', docs: [], photoSpec: [], workers: [], places: [], status: st, report: '',
          no: Math.max(0, ...Object.values(db.jobs).map(j => j.no || 0)) + 1, orderId: oid, leaderId: null, createdBy: user.id, createdAt: o.createdAt || new Date().toISOString(), fromOrder: true };
        o.jobId = id; ch = true; }
      if (ch) saveDb(); }
    // works with production made before orders were created for them
    if (HEAD(user)) { let ch = false; for (const [jid, j] of Object.entries(db.jobs || {})) if (ensureJobOrder(j, jid, user)) ch = true; if (ch) saveDb(); }
    const out = { rev: db.rev, users: Object.fromEntries(orgUsers().map(u => [u.id, u.name])), meta: (({ checkApi, ...M }) => ({ ...M, checkApi: checkApi && checkApi.tok ? { set: true } : null }))(db.meta || {}),   // the token of the receipt service never leaves the server
      // the system administrator does not work with the organization's data: he is not offered as staff
      staff: orgUsers().filter(u => !u.blocked && !u.sys).map(u => ({ id: u.id, name: u.name, role: u.role })) };
    // a worker gets only the points assigned to him; points without an executor only when he is the job's only worker
    // an employee gets only the points assigned to him personally (points without an executor are not shown to anybody of the workers)
    const mine = j => ({ ...j, places: (j.places || []).filter(x => x.assignee === user.id || (x.coAssignees || []).includes(user.id)) });
    COLLECTIONS.forEach(c => { out[c] = FIELD(user) ? (c === 'jobs' ? listOf(c).filter(j => (j.workers || []).includes(user.id)).map(mine) : []) : listOf(c); });
    // отчёт Д2 — основание для количества выполненных у подрядчиков (только руководству/офису)
    out.d2active = HEAD(user) ? !!db.d2active : false;
    out.d2done = HEAD(user) && db.d2done && typeof db.d2done === 'object' ? db.d2done : {};
    if (orgType(user) === 'requests') {
      out.requests = Object.entries(db.requests || {}).map(([id, r]) => ({ id, ...r })).filter(r => reqSees(user, r));
      out.reqUsers = orgUsers().filter(u => !u.blocked && !u.sys).map(u => ({ id: u.id, name: u.name, role: u.role }));
      out.reqDocs = Array.isArray(db.reqDocs) ? db.reqDocs : [];
      // the equipment the user sees, with the history of its problems (from all requests: what happened and what was done)
      const RQ = Object.values(db.requests || {});
      out.reqEquip = (Array.isArray(db.reqEquip) ? db.reqEquip : []).filter(e => eqSees(user, e)).map(e => ({ ...e,
        hist: RQ.filter(r => r.eqId === e.id).sort((a, b) => String(b.at).localeCompare(String(a.at))).map(r => ({ no: r.no, at: r.at, title: r.title, text: r.text, status: r.status, by: r.by, assignee: r.assignee || null, takenAt: r.takenAt || null, doneAt: r.doneAt || null, doneBy: r.doneBy || null, doneNote: r.doneNote || '', repl: r.repl || [] })) }));
      out.devReadings = Array.isArray(db.devReadings) ? db.devReadings.slice(-10).reverse() : [];
    }
    out.devs = sees(user, 'devs') ? Object.entries(db.devs || {}).map(([id, d]) => ({ id, ...d })).filter(d => devSees(user, d)) : [];
    out.labels = FIELD(user) || !sees(user, 'refs:labels') ? [] : Object.entries(db.labels || {}).map(([id, t]) => ({ id, ...t }));
    // printed serial numbers — the page warns about a repeat while the number is typed
    if (!FIELD(user) && out.labels.length) { const S = labelSerials(), SC = labelScans(); out.labelSerials = Object.fromEntries(Object.entries(S).slice(-20000).map(([k, v]) => [k, [v.l, v.at, v.by]]));
      out.labelScans = Object.fromEntries(Object.entries(SC).slice(-20000).map(([k, v]) => [k, [v.l, v.at, v.by, v.serial || '']])); }
    out.receipts = FIELD(user) || !sees(user, 'stock:inc') ? [] : Object.entries(db.receipts || {}).map(([id, r]) => ({ id, ...r }));
    // «Задачи сотрудникам»: managers see all; the others — the tasks assigned to them (with the name of the vehicle)
    { const vn = id => id === 'self' ? 'Своим ходом' : (db.vehicles && db.vehicles[id] ? [db.vehicles[id].name, db.vehicles[id].plate].filter(Boolean).join(' ') : '');
      out.etasks = (Array.isArray(db.etasks) ? db.etasks : []).filter(t => HEAD(user) || t.assignee === user.id).map(t => ({ ...t, vehName: vn(t.vehicle) })); }
    // what of the assigned to him the user has already seen (the window «Новое для вас» shows the rest)
    { const S0 = (db.seenItems || {})[user.id]; out.seen = S0 ? { init: S0.init, keys: Object.keys(S0.keys || {}) } : null; }
    if (FIELD(user)) { out.meta = {}; out.staff = []; }
    // irregular working hours: an employee sees his own entries, a manager sees everyone's
    out.overtime = (Array.isArray(db.overtime) ? db.overtime : []).filter(x => HEAD(user) || x.by === user.id);
    // the marks of the manager (sick leave, vacation, late, left early, absence) and the working schedule
    out.staffMarks = (Array.isArray(db.staffMarks) ? db.staffMarks : []).filter(x => HEAD(user) || x.user === user.id);
    // the monthly ratings 1–5 the manager gives: a manager sees all, an employee only his own
    out.staffRatings = (Array.isArray(db.staffRatings) ? db.staffRatings : []).filter(x => HEAD(user) || x.user === user.id);
    out.workCal = workCalOf();
    // «Справочники»: a manager sees all; the others — the open ones and those he is chosen for
    // «Сетевая папка»: the connections the user may browse (without the key of the agent)
    if (orgType(user) !== 'requests' && sees(user, 'refs:netshare')) out.netshares = (Array.isArray(db.netshares) ? db.netshares : []).filter(x => nsSees(user, x)).map(nsPublic);
    if (orgType(user) !== 'requests' && sees(user, 'refs:list')) out.refs = (Array.isArray(db.refs) ? db.refs : []).filter(r => HEAD(user) || !r.restricted || (r.viewers || []).includes(user.id));
    // «Загрузить чек»: an employee sees his own receipts, a manager and the accountant see everyone's; the vehicles to choose for a refuelling
    if (orgType(user) !== 'requests') {
      // «Учётка → Чеки / Путевые листы» can be hidden for an office user; field staff and a transport organization always have their own
      const ckOff = k => !FIELD(user) && orgType(user) !== 'transport' && !sees(user, 'stock:' + k);
      out.checks = ckOff('checks') ? [] : (Array.isArray(db.checks) ? db.checks : []).filter(x => HEAD(user) || user.role === 'accountant' || x.by === user.id);
      out.trips = ckOff('trips') ? [] : (Array.isArray(db.trips) ? db.trips : []).filter(x => HEAD(user) || user.role === 'accountant' || x.by === user.id);
      // a transport organization: the orders (rent of special vehicles, cargo); a driver gets his own
      if (orgType(user) === 'transport') {
        out.tOrders = Object.entries(db.tOrders || {}).map(([id, x]) => ({ id, ...x })).filter(x => HEAD(user) || user.role === 'accountant' || x.driverId === user.id);
      }
      out.vehBrief = Object.entries(db.vehicles || {}).map(([id, v]) => ({ id, name: v.name, plate: v.plate || '' })).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    }
    // «Транспорт»: the vehicles of the company with maintenance and documents, and the spare parts — for managers
    if (HEAD(user) && orgType(user) !== 'requests') {
      out.vehicles = sees(user, 'transport:cars') || sees(user, 'transport:parts') ? Object.entries(db.vehicles || {}).map(([id, v]) => ({ id, ...v })) : [];
      out.parts = sees(user, 'transport:parts') ? (Array.isArray(db.parts) ? db.parts : []) : [];
    }
    out.jobGroups = Array.isArray(db.jobGroups) ? db.jobGroups : [];
    // «Экран производства» for an employee or a contractor (they get only their own works): the productions to view — a short copy, nothing to change
    if (FIELD(user) && sees(user, 'prodscr')) {
      const J = listOf('jobs').filter(j => ['prod', 'both'].includes(j.kind) && j.orderId && db.orders[j.orderId]);
      out.prodScr = { jobs: J.map(j => { const P = j.places || [], c = P.filter(x => x.doneAt).length;
          return { id: j.id, no: j.no, title: j.title, kind: j.kind, status: j.status, due: j.due || '', qty: j.qty || null, priority: !!j.priority, groupId: j.groupId || null, orderId: j.orderId, custName: (db.counterparties[j.customerId] || {}).name || '', places: [], progress: P.length ? Math.round(c / P.length * 100) : j.progress ?? null }; }),
        orders: J.map(j => { const o = db.orders[j.orderId]; return { id: j.orderId, number: o.number, deadline: o.deadline || '', products: (o.products || []).map(p => ({ id: p.id, productId: p.productId || null, name: p.name, qty: p.qty, unit: p.unit, note: p.note, components: p.components || [], files: p.files || [] })) }; }) };
    }
    if (FIELD(user)) out.notes = (db.notes || []).filter(n => n.type === 'shared' && n.assignee === user.id);
    else if (sees(user, 'notes')) out.notes = (db.notes || []).filter(n => n.by === user.id || (n.type === 'shared' && ((n.share || []).includes(user.id) || n.assignee === user.id)));
    return send(res, 200, out);
  }
  // hidden sections: their data is not given and their actions are refused
  { const need = { devs: 'devs', labels: 'refs:labels', receipts: 'stock:inc', notes: 'notes', 'stock-acct': 'stock:stock' }[p[1]];
    if (need && !user.sys && !sees(user, need)) return fail(res, 403, 'Этот раздел для вас закрыт'); }
  if (p[1] === 'devs') {
    if (orgType(user) === 'requests') return fail(res, 403, 'Разработки есть только в системе «Все сервисы»');
    if (!db.devs || typeof db.devs !== 'object') db.devs = {};
    const D = db.devs, now = new Date().toISOString();
    const txt = (v, n) => String(v || '').trim().slice(0, n);
    const cleanFiles = a => (Array.isArray(a) ? a : []).filter(f => f && db.files[f.id]).slice(0, 200).map(f => ({ id: f.id, name: String(f.name || db.files[f.id].name).slice(0, 200), type: db.files[f.id].type, size: db.files[f.id].size, at: f.at || db.files[f.id].at, by: f.by || db.files[f.id].by }));
    const cleanLinks = a => (Array.isArray(a) ? a : []).slice(0, 100).map(l => ({ id: String(l && l.id || newId()).slice(0, 20), title: txt(l && l.title, 200), url: txt(l && l.url, 1000) }))
      .filter(l => /^https?:\/\/[^\s]+$/i.test(l.url)).map(l => ({ ...l, title: l.title || l.url }));
    const people = a => [...new Set((Array.isArray(a) ? a : []).filter(id => orgUsers().some(u => u.id === id && !u.sys)))].slice(0, 200);
    const fields = (b, d) => { for (const [k, n] of [['name', 200], ['short', 1000], ['cost', 200], ['compCost', 1000], ['desc', 10000], ['features', 5000], ['needs', 5000]]) if (b[k] !== undefined) d[k] = txt(b[k], n);
      if (b.files !== undefined) d.files = cleanFiles(b.files); if (b.links !== undefined) d.links = cleanLinks(b.links); };
    const access = (b, d) => { if (b.editors !== undefined) d.editors = people(b.editors).filter(id => id !== d.by);
      if (b.viewers !== undefined) d.viewers = people(b.viewers).filter(id => id !== d.by && !(d.editors || []).includes(id)); };
    const out = (id, d) => ({ ok: true, dev: { id, ...d }, rev: db.rev });
    if (m === 'GET' && !p[2]) return send(res, 200, Object.entries(D).map(([id, d]) => ({ id, ...d })).filter(d => devSees(user, d)));
    if (m === 'POST' && !p[2]) {
      if (FIELD(user)) return fail(res, 403, 'Создавать разработки может администратор, руководитель или бухгалтер');
      const b = await readJsonBody(req);
      if (!txt(b.name, 200)) return fail(res, 400, 'Укажите наименование проекта');
      const id = newId(), d = { no: Math.max(0, ...Object.values(D).map(x => x.no || 0)) + 1, by: user.id, at: now, files: [], links: [], comments: [], viewers: [], editors: [] };
      fields(b, d); access(b, d); D[id] = d; saveDb();
      return send(res, 200, out(id, d));
    }
    const d = p[2] && D[p[2]];
    if (!d || !devSees(user, d)) return fail(res, 404, 'Разработка не найдена — обновите страницу');
    if (p[3] === 'comments') {
      if (!devEdit(user, d)) return fail(res, 403, 'Добавлять данные к разработке могут только те, кому это разрешено');
      d.comments = Array.isArray(d.comments) ? d.comments : [];
      if (m === 'POST') { const b = await readJsonBody(req), t = txt(b.text, 4000); if (!t) return fail(res, 400, 'Пустой комментарий');
        d.comments.push({ id: newId(), by: user.id, at: now, text: t }); d.updatedAt = now; d.updatedBy = user.id; saveDb(); return send(res, 200, out(p[2], d)); }
      if (m === 'DELETE' && p[4]) { const c = d.comments.find(x => x.id === p[4]); if (!c) return fail(res, 404, 'Комментарий не найден');
        if (c.by !== user.id && !devManage(user, d)) return fail(res, 403, 'Удалить можно только свой комментарий');
        d.comments = d.comments.filter(x => x !== c); saveDb(); return send(res, 200, out(p[2], d)); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (m === 'PATCH' && p.length === 3) {
      if (!devEdit(user, d)) return fail(res, 403, 'Добавлять данные к разработке могут только те, кому это разрешено');
      const b = await readJsonBody(req);
      if ((b.viewers !== undefined || b.editors !== undefined) && !devManage(user, d)) return fail(res, 403, 'Кто видит разработку, выбирает её автор или администратор');
      if (b.name !== undefined && !txt(b.name, 200)) return fail(res, 400, 'Укажите наименование проекта');
      fields(b, d); access(b, d); d.updatedAt = now; d.updatedBy = user.id; saveDb();
      return send(res, 200, out(p[2], d));
    }
    if (m === 'DELETE' && p.length === 3) {
      if (!devManage(user, d)) return fail(res, 403, 'Удалить разработку может её автор или администратор');
      delete D[p[2]]; saveDb(); return send(res, 200, { ok: true, rev: db.rev });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* label templates for production: size in millimetres, elements (text with fields, barcode of the serial number) and the serial counter;
     the next serial number is handed out by the server, so two people never print the same one */
  if (p[1] === 'labels') {
    if (!db.labels || typeof db.labels !== 'object') db.labels = {};
    const L = db.labels, now = new Date().toISOString();
    const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n * 10) / 10)) : d; };
    const cleanTpl = (b, old = {}) => {
      const ref = b.ref && ((b.ref.type === 'order' && db.orders[b.ref.id]) || (b.ref.type === 'job' && db.jobs[b.ref.id])) ? { type: b.ref.type, id: b.ref.id } : null;
      const sr = b.serial || {};
      return { name: String(b.name || old.name || 'Этикетка').trim().slice(0, 120) || 'Этикетка', w: num(b.w, 10, 300, 58), h: num(b.h, 10, 300, 40), ref,
        // printing: the turn of the label on the printer's tape and a shift to hit the label exactly
        // not sent (an older page) — the saved value stays; it was reset to 0 on every save before
        rot: b.rot === undefined ? (Number(old.rot) || 0) : [0, 90, 180, 270].includes(Number(b.rot)) ? Number(b.rot) : 0,
        flip: b.flip === undefined ? !!old.flip : !!b.flip,
        scale: b.scale === undefined ? (Number(old.scale) || 100) : num(b.scale, 30, 200, 100),
        sx: b.sx === undefined ? (Number(old.sx) || 100) : num(b.sx, 30, 200, 100),
        sy: b.sy === undefined ? (Number(old.sy) || 100) : num(b.sy, 30, 200, 100),
        dx: b.dx === undefined ? (Number(old.dx) || 0) : num(b.dx, -30, 30, 0), dy: b.dy === undefined ? (Number(old.dy) || 0) : num(b.dy, -30, 30, 0),
        serial: { prefix: String(sr.prefix || '').slice(0, 30), suffix: String(sr.suffix || '').slice(0, 30), digits: num(sr.digits, 1, 12, 6) | 0,
          next: old.serial ? old.serial.next : Math.max(0, Math.floor(Number(sr.next) || 1)) },
        items: (Array.isArray(b.items) ? b.items : []).slice(0, 40).filter(x => x && ['text', 'barcode', 'line', 'box', 'qr', 'image'].includes(x.type) && (x.type !== 'image' || (x.img && db.files[x.img.id]))).map(x => ({
          id: String(x.id || newId()).slice(0, 20), type: x.type, text: String(x.text || '').slice(0, 300), x: num(x.x, -50, 300, 2), y: num(x.y, -50, 300, 2),
          w: num(x.w, 0.2, 300, 30), h: num(x.h, 0.2, 300, 8), size: num(x.size, 3, 120, 10), bold: !!x.bold, align: ['left', 'center', 'right'].includes(x.align) ? x.align : 'left',
          // a QR code: what it holds — fields joined by a separator, a typed text, or a typed text with fields
          ...(x.type === 'qr' ? { mode: ['fields', 'text', 'mix'].includes(x.mode) ? x.mode : 'fields', fields: (Array.isArray(x.fields) ? x.fields : []).filter(k => ['serial', 'scan', 'name', 'order', 'customer', 'date'].includes(k)).slice(0, 6),
            // the elements of the label (by their numbers) whose printed values go into the code
            ...(Array.isArray(x.els) ? { els: x.els.map(e => String(e).slice(0, 20)).slice(0, 40) } : {}),
            sep: String(x.sep ?? ';').slice(0, 5), ec: ['L', 'M', 'Q', 'H'].includes(x.ec) ? x.ec : 'M' } : {}),
          // a picture: an uploaded file, its proportions, black-and-white or in colour
          ...(x.type === 'image' ? { img: { id: x.img.id, name: String(x.img.name || db.files[x.img.id].name).slice(0, 200) }, ar: num(x.ar, 0.01, 100, 1), lock: x.lock !== false, bw: x.bw !== false } : {}) })) };
    };
    if (m === 'POST' && !p[2]) {
      if (!canEdit(user)) return fail(res, 403, 'Создавать этикетки может руководитель или администратор');
      const id = newId(); L[id] = { ...cleanTpl(await readJsonBody(req)), prints: [], createdAt: now, createdBy: user.id };
      saveDb(); return send(res, 200, { ok: true, id, label: { id, ...L[id] }, rev: db.rev });
    }
    const t = p[2] && L[p[2]];
    if (!t) return fail(res, 404, 'Этикетка не найдена — обновите страницу');
    if (m === 'PUT' && p.length === 3) {
      if (!canEdit(user)) return fail(res, 403, 'Менять этикетки может руководитель или администратор');
      const b = await readJsonBody(req);
      Object.assign(t, cleanTpl(b, t), { updatedAt: now, updatedBy: user.id });
      // the counter is changed on purpose only: «Следующий номер»
      if (b.serial && b.serial.setNext !== undefined) { const n = Math.floor(Number(b.serial.setNext)); if (!(n >= 0 && n < 1e12)) return fail(res, 400, 'Неверный номер'); t.serial.next = n; t.prints.push({ at: now, by: user.id, set: n }); }
      saveDb(); return send(res, 200, { ok: true, label: { id: p[2], ...t }, rev: db.rev });
    }
    // every printed serial number of the organization: serial → where and when it was printed first
    const S = labelSerials();
    const mark = (sn, extra = {}) => { if (!S[sn]) S[sn] = { l: p[2], at: now, by: user.id, ...extra }; };
    // the value from the scanner: unique too — a repeat only on purpose (force)
    const SC = labelScans(), fmtAt = at => new Date(at).toLocaleString('ru-RU', { timeZone: process.env.TZ || 'Europe/Moscow' });
    const scanDup = (scan, force) => { const was = scan && SC[scan]; if (!was || force) return null; const u = users.find(x => x.id === was.by), tl = L[was.l];
      return { error: `Значение со сканера «${scan}» уже печаталось ${fmtAt(was.at)}${was.serial ? ' с номером ' + was.serial : ''}${u ? ', ' + u.name : ''}${tl ? ` (этикетка «${tl.name}»)` : ''}`, dupScan: { scan, ...was, label: tl ? tl.name : '' } }; };
    const dateOf = b => /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : undefined;
    const markScan = (scan, sn) => { if (!scan) return; if (!SC[scan]) SC[scan] = { l: p[2], at: now, by: user.id, serial: sn }; else SC[scan].repeats = (SC[scan].repeats || 0) + 1; if (S[sn] && !S[sn].scan) S[sn].scan = scan; };
    // «Печать следующей»: the next free number(s) — numbers already printed (by hand or before the counter was moved back) are skipped
    if (m === 'POST' && p[3] === 'next') {
      const b = await readJsonBody(req), count = Math.min(500, Math.max(1, Math.floor(Number(b.count) || 1))), scan = String(b.scan || '').trim().slice(0, 200);
      if (scan && count > 1) return fail(res, 400, 'Со значением со сканера печатается одна этикетка — уберите количество или значение');
      const sd = scanDup(scan, b.force); if (sd) return send(res, 409, sd);
      const nums = [], skipped = []; let n = t.serial.next;
      while (nums.length < count && n < t.serial.next + count + 10000) { const sn = serialStr(t, n); if (S[sn]) skipped.push(sn); else { nums.push(n); mark(sn); } n++; }
      if (nums.length < count) return fail(res, 409, 'Не удалось подобрать свободные номера — проверьте префикс и счётчик');
      t.serial.next = nums[nums.length - 1] + 1;
      const serials = nums.map(x => serialStr(t, x));
      markScan(scan, serials[0]); const date = dateOf(b); if (date) serials.forEach(sn => { if (S[sn] && !S[sn].date) S[sn].date = date; });
      t.prints = (t.prints || []).concat({ at: now, by: user.id, from: nums[0], count, scan: scan || undefined, date, list: serials.length > 1 && nums[nums.length - 1] - nums[0] + 1 !== count ? serials : undefined, skipped: skipped.length ? skipped.slice(0, 50) : undefined }).slice(-300);
      saveDb(); return send(res, 200, { ok: true, from: nums[0], count, nums, serials, skipped, next: t.serial.next, rev: db.rev });
    }
    // a serial number typed by hand: printed if it was never printed before; a repeat only on purpose (force)
    if (m === 'POST' && p[3] === 'manual') {
      const b = await readJsonBody(req), sn = String(b.serial || '').trim().slice(0, 60), scan = String(b.scan || '').trim().slice(0, 200);
      if (!sn) return fail(res, 400, 'Введите серийный номер');
      const sd = scanDup(scan, b.force); if (sd) return send(res, 409, sd);
      const was = S[sn];
      if (was && !b.force) { const tl = L[was.l], u = users.find(x => x.id === was.by);
        return send(res, 409, { error: `Номер ${sn} уже печатался ${new Date(was.at).toLocaleString('ru-RU', { timeZone: process.env.TZ || 'Europe/Moscow' })}${u ? ', ' + u.name : ''}${tl ? ` (этикетка «${tl.name}»)` : ''}`, dup: { serial: sn, ...was, label: tl ? tl.name : '' } }); }
      mark(sn, { manual: true }); markScan(scan, sn); const date = dateOf(b); if (date && S[sn] && !S[sn].date) S[sn].date = date;
      t.manual = [sn, ...(t.manual || []).filter(x => x !== sn)].slice(0, 200);
      t.prints = (t.prints || []).concat({ at: now, by: user.id, manual: sn, scan: scan || undefined, date, ...(was ? { reprint: true } : {}) }).slice(-300);
      saveDb(); return send(res, 200, { ok: true, serial: sn, repeat: !!was, rev: db.rev });
    }
    // reprint of a number already printed: only written into the log
    if (m === 'POST' && p[3] === 'reprint') {
      const b = await readJsonBody(req), sn = b.serial !== undefined ? String(b.serial).trim() : serialStr(t, Math.floor(Number(b.n)));
      if (!S[sn]) return fail(res, 400, `Номер ${sn} ещё не печатался`);
      t.prints = (t.prints || []).concat({ at: now, by: user.id, manual: sn, reprint: true, scan: S[sn].scan || undefined, date: S[sn].date }).slice(-300);
      saveDb(); return send(res, 200, { ok: true, serial: sn, scan: S[sn].scan || '', date: S[sn].date || '', rev: db.rev });
    }
    if (m === 'DELETE' && p.length === 3) {
      if (!canEdit(user)) return fail(res, 403, 'Удалить этикетку может руководитель или администратор');
      delete L[p[2]]; saveDb(); return send(res, 200, { ok: true, rev: db.rev });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Управление заявками»: a user makes a request and chooses who does it; the executor takes it and marks it done;
     the author cancels it or sends it back to work; the administrator and the manager see and change everything */
  if (p[1] === 'requests') {
    if (orgType(user) !== 'requests') return fail(res, 403, 'Заявки есть только в системе «Управление заявками»');
    if (!db.requests || typeof db.requests !== 'object') db.requests = {};
    const R = db.requests, boss = HEAD(user), now = new Date().toISOString();
    const okUser = id => !!id && orgUsers().some(u => u.id === id && !u.blocked && !u.sys);
    const cleanFiles = a => (Array.isArray(a) ? a : []).filter(f => f && db.files[f.id]).slice(0, 30).map(f => ({ id: f.id, name: String(f.name || db.files[f.id].name).slice(0, 200), type: db.files[f.id].type }));
    const out = (id, r) => ({ ok: true, request: { id, ...r }, rev: db.rev });
    if (m === 'GET' && !p[2]) return send(res, 200, Object.entries(R).map(([id, r]) => ({ id, ...r })).filter(r => reqSees(user, r)));
    if (m === 'POST' && !p[2]) {
      const b = await readJsonBody(req), text = String(b.text || '').trim().slice(0, 4000);
      // the title is the first line of the description when it is not given
      const title = (String(b.title || '').trim() || text.split('\n')[0]).slice(0, 200);
      if (!title) return fail(res, 400, 'Опишите проблему');
      if (b.system !== undefined && b.system !== '' && !UPR_SYS.includes(b.system)) return fail(res, 400, 'Выберите систему');
      if (b.assignee && !okUser(b.assignee)) return fail(res, 400, 'Исполнитель не найден');
      const eq = b.eqId ? (db.reqEquip || []).find(e => e.id === b.eqId) : null;
      if (b.eqId && (!eq || !eqSees(user, eq))) return fail(res, 400, 'Оборудование не найдено');
      const id = newId(), no = Math.max(0, ...Object.values(R).map(r => r.no || 0)) + 1;
      R[id] = { no, title, text, eqId: eq ? eq.id : null, system: b.system || (eq && eq.system) || '', due: /^\d{4}-\d{2}-\d{2}$/.test(b.due || '') ? b.due : '', urgent: !!b.urgent,
        assignee: b.assignee || null, files: cleanFiles(b.files), status: 'new', by: user.id, at: now, comments: [], history: [{ at: now, by: user.id, act: 'created', to: b.assignee || null }] };
      saveDb();
      reqNotify(`Новая заявка №${no}${eq ? ' · ' + eq.name + (eq.invNo ? ' (инв. ' + eq.invNo + ')' : '') : ''}${R[id].system ? ' (' + UPR.SYSTEMS[R[id].system] + ')' : ''}.\n${title}${text && text !== title ? '\n' + text : ''}\nЗаявитель: ${user.name}${R[id].files.length ? `\nФото и файлов: ${R[id].files.length}` : ''}`);
      return send(res, 200, out(id, R[id]));
    }
    const r = p[2] && R[p[2]];
    if (!r || !reqSees(user, r)) return fail(res, 404, 'Заявка не найдена — обновите страницу');
    const author = r.by === user.id, executor = r.assignee === user.id;
    if (p[3] === 'comments' && m === 'POST') {
      const b = await readJsonBody(req), t = String(b.text || '').trim().slice(0, 2000);
      if (!t) return fail(res, 400, 'Пустой комментарий');
      r.comments = Array.isArray(r.comments) ? r.comments : [];
      r.comments.push({ id: newId(), by: user.id, at: now, text: t }); r.updatedAt = now;
      saveDb();
      return send(res, 200, out(p[2], r));
    }
    if (m === 'PATCH' && p.length === 3) {
      const b = await readJsonBody(req), act = b.action, note = String(b.note || '').trim().slice(0, 2000);
      const log = (a, extra = {}) => { r.history = Array.isArray(r.history) ? r.history : []; r.history.push({ at: now, by: user.id, act: a, ...(note ? { note } : {}), ...extra }); r.updatedAt = now; };
      if (act === 'take') {
        if (!REQ_EXEC(user)) return fail(res, 403, 'Приступить к выполнению может исполнитель');
        if (r.status !== 'new') return fail(res, 409, 'Заявка уже в работе или закрыта');
        r.assignee = user.id;
        r.status = 'work'; r.takenAt = now; log('take');
      } else if (act === 'done' || act === 'reject') {
        // «Выполнена» or «Отклонена»: what was done (or why it is rejected), the replaced equipment and the photos of the result
        if (!(executor || boss)) return fail(res, 403, 'Закрыть заявку может исполнитель заявки');
        if (!['new', 'work'].includes(r.status)) return fail(res, 409, 'Заявка уже закрыта');
        if (note.length < 3) return fail(res, 400, act === 'done' ? 'Опишите, что было сделано' : 'Напишите причину отклонения');
        let repl = [];
        if (act === 'done' && Array.isArray(b.repl)) {
          if (b.repl.length > 15) return fail(res, 400, 'Слишком много замен (не более 15)');
          for (const [i, x] of b.repl.entries()) {
            const cat = String(x && x.category || '').trim(), nw = String(x && x.newSerial || '').trim().slice(0, 100), old = String(x && x.oldSerial || '').trim().slice(0, 100), eq = String(x && x.equipment || '').trim().slice(0, 200);
            if (!UPR.EQUIPMENT.includes(cat)) return fail(res, 400, `Замена № ${i + 1}: выберите оборудование из списка`);
            if (!nw || !old) return fail(res, 400, `Замена № ${i + 1}: укажите серийные номера нового и старого оборудования`);
            repl.push({ category: cat, equipment: eq || cat, newSerial: nw, oldSerial: old });
          }
        }
        r.status = act; r.doneAt = now; r.doneBy = user.id; r.doneNote = note; r.repl = repl; r.doneFiles = cleanFiles(b.files); log(act);
        reqNotify(`Заявка №${r.no} ${act === 'done' ? 'закрыта' : 'отклонена'}${r.system ? ' (' + UPR.SYSTEMS[r.system] + ')' : ''}.\nОтвет исполнителя: ${note.slice(0, 700)}${repl.length ? '\nЗамен оборудования: ' + repl.length : ''}\nИсполнитель: ${user.name}`);
      } else if (act === 'photos') {
        // more photos to an open request: its author, executor or a manager
        if (!(author || executor || boss)) return fail(res, 403, 'Добавить фото может автор или исполнитель заявки');
        if (!['new', 'work'].includes(r.status)) return fail(res, 409, 'Заявка уже закрыта');
        const add = cleanFiles(b.files); if (!add.length) return fail(res, 400, 'Выберите фото');
        r.files = cleanFiles([...(r.files || []), ...add]); log('photos');
      } else if (act === 'dates') {
        // the administrator corrects the date of creation and closing
        if (user.role !== 'admin') return fail(res, 403, 'Только администратор может менять даты');
        const at = Date.parse(b.at), dn = b.doneAt ? Date.parse(b.doneAt) : null;
        if (!Number.isFinite(at)) return fail(res, 400, 'Укажите корректную дату создания');
        const closed = ['done', 'reject', 'cancel'].includes(r.status);
        if (closed && !Number.isFinite(dn)) return fail(res, 400, 'У закрытой заявки должна быть дата закрытия');
        if (closed && dn < at) return fail(res, 400, 'Дата закрытия раньше даты создания');
        r.at = new Date(at).toISOString(); if (closed) { const k = r.status === 'cancel' ? 'cancelAt' : 'doneAt'; r[k] = new Date(dn).toISOString(); }
        log('dates');
      } else if (act === 'reopen') {
        if (!(author || boss)) return fail(res, 403, 'Вернуть заявку в работу может её автор');
        if (!['done', 'cancel', 'reject'].includes(r.status)) return fail(res, 409, 'Заявка не закрыта');
        r.status = r.assignee ? 'work' : 'new'; r.doneAt = null; r.doneBy = null; log('reopen');
      } else if (act === 'cancel') {
        if (!(author || boss)) return fail(res, 403, 'Отменить заявку может её автор');
        if (!['new', 'work'].includes(r.status)) return fail(res, 409, 'Заявка уже закрыта');
        r.status = 'cancel'; r.cancelAt = now; log('cancel');
      } else if (act === 'assign') {
        if (!(boss || (author && r.status === 'new'))) return fail(res, 403, 'Сменить исполнителя может руководитель или автор, пока заявка не в работе');
        if (b.assignee && !okUser(b.assignee)) return fail(res, 400, 'Исполнитель не найден');
        if (!['new', 'work'].includes(r.status)) return fail(res, 409, 'Заявка закрыта');
        r.assignee = b.assignee || null; if (!r.assignee) r.status = 'new'; log('assign', { to: r.assignee });
      } else if (act === 'edit') {
        if (!(boss || (author && r.status === 'new'))) return fail(res, 403, 'Изменить заявку может автор, пока её не взяли в работу');
        if (b.title !== undefined) { const t = String(b.title).trim().slice(0, 200); if (!t) return fail(res, 400, 'Напишите, что нужно сделать'); r.title = t; }
        if (b.text !== undefined) r.text = String(b.text).trim().slice(0, 4000);
        if (b.due !== undefined) r.due = /^\d{4}-\d{2}-\d{2}$/.test(b.due || '') ? b.due : '';
        if (b.urgent !== undefined) r.urgent = !!b.urgent;
        if (b.files !== undefined) r.files = cleanFiles(b.files);
        if (b.system !== undefined) { if (b.system && !UPR_SYS.includes(b.system)) return fail(res, 400, 'Выберите систему'); r.system = b.system || ''; }
        if (b.eqId !== undefined) { const eq = b.eqId ? (db.reqEquip || []).find(e => e.id === b.eqId) : null; if (b.eqId && !eq) return fail(res, 400, 'Оборудование не найдено'); r.eqId = eq ? eq.id : null; }
        log('edit');
      } else return fail(res, 400, 'Неизвестное действие');
      saveDb();
      return send(res, 200, out(p[2], r));
    }
    if (m === 'DELETE' && p.length === 3) {
      if (!(boss || (author && r.status === 'new' && !(r.comments || []).length))) return fail(res, 403, 'Удалить можно свою заявку, пока её не взяли в работу, — иначе отмените её');
      delete R[p[2]]; saveDb();
      return send(res, 200, { ok: true, rev: db.rev });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Справочники»: a manager adds files or text, says what it belongs to (a work, a name typed by hand, or general information)
     and who sees it (everyone or chosen employees); the others only read */
  /* «SSH-консоль»: servers and commands of the user (encrypted), connections */
  if (p[1] === 'ssh') {
    if (orgType(user) === 'requests' || !HEAD(user) || !sees(user, 'refs:ssh')) return fail(res, 403, 'SSH-консоль доступна руководителю и администратору');
    if (!db.sshVault || typeof db.sshVault !== 'object') db.sshVault = {};
    const V = db.sshVault[user.id] = db.sshVault[user.id] || { servers: [], cmds: [] }, now = new Date().toISOString(), t = (v, n) => String(v ?? '').slice(0, n);
    const srvOf = x => ({ id: x.id, at: x.at, ...(vaultDec(x.data) || {}) });
    // «Кто ещё видит»: the owner chooses the other users of the SSH console; they connect and run commands, but cannot change them or see the password or key
    const canSsh = u => u && !u.sys && !u.blocked && HEAD(u) && sees(u, 'refs:ssh');
    const cleanShare = a => [...new Set((Array.isArray(a) ? a : []).map(String))].filter(id => id !== user.id && canSsh(orgUsers().find(u => u.id === id)));
    const meta = (x, owner) => owner === user.id ? { share: Array.isArray(x.share) ? x.share : [] } : { shared: true, owner };
    const srvPublic = (x, owner = user.id) => { const v = srvOf(x); return { id: v.id, name: v.name, host: v.host, port: v.port, user: v.user, auth: v.auth, os: v.os, hasPassword: !!v.password, hasKey: !!v.key, ...meta(x, owner) }; };
    const cmdOf = (x, owner = user.id) => ({ id: x.id, at: x.at, ...(vaultDec(x.data) || {}), ...meta(x, owner) });
    const sharedTo = kind => Object.entries(db.sshVault).filter(([uid]) => uid !== user.id && orgUsers().some(u => u.id === uid)).flatMap(([uid, W]) => (W[kind] || []).filter(x => (x.share || []).includes(user.id)).map(x => [x, uid]));
    const mine = S => S && S.uid === user.id && S.orgId === user.orgId;
    if (m === 'GET' && !p[2]) return send(res, 200, { servers: [...V.servers.map(x => srvPublic(x)), ...sharedTo('servers').map(([x, uid]) => srvPublic(x, uid))], cmds: [...V.cmds.map(x => cmdOf(x)), ...sharedTo('cmds').map(([x, uid]) => cmdOf(x, uid))], sessions: [...SSH_SESS.values()].filter(mine).map(S => ({ sid: S.sid, name: S.name, closed: S.closed, at: S.at })) });
    if (p[2] === 'servers') {
      const x = p[3] && V.servers.find(e => e.id === p[3]);
      if (m === 'DELETE' && x) { V.servers = V.servers.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
      // «👁 Показать пароль» in the card of the server: only to the one who added it (those it is shared with never get it)
      if (m === 'GET' && p[4] === 'secret') { if (!x) return fail(res, 403, 'Пароль сервера видит только тот, кто его добавил'); return send(res, 200, { password: srvOf(x).password || '' }); }
      // «Забыть ключ сервера»: after a reinstall the server has a new host key and ssh refuses it; the owner removes the remembered one,
      // the next connection remembers the new key
      if (m === 'POST' && p[4] === 'forget-key') {
        if (!x) return fail(res, 403, 'Забыть ключ может только тот, кто добавил сервер');
        const v = srvOf(x), host = String(v.host || '').replace(/^\[|\]$/g, ''), port = Number(v.port) || 22, file = path.join(DATA_DIR, 'ssh_known_hosts');
        if (!/^[A-Za-z0-9.:_-]+$/.test(host) || host.startsWith('-')) return fail(res, 400, 'Неверный адрес сервера');
        if (!fs.existsSync(file)) return send(res, 200, { ok: true, removed: 0 });
        const names = [host, `[${host}]:${port}`], before = fs.readFileSync(file, 'utf8');
        const run = n => new Promise(ok => { const k = spawn(process.env.SSH_KEYGEN_BIN || 'ssh-keygen', ['-f', file, '-R', n], { stdio: 'ignore' }); k.on('error', () => ok(false)); k.on('close', c => ok(c === 0)); });
        let tool = true; for (const n of names) tool = (await run(n)) && tool;
        // without ssh-keygen: the plain (not hashed) lines of this host
        if (!tool) { const L = fs.readFileSync(file, 'utf8').split('\n'); fs.writeFileSync(file, L.filter(l => !l.trim() || l.startsWith('#') || !l.split(/\s+/)[0].split(',').some(h => names.includes(h))).join('\n')); }
        try { fs.unlinkSync(file + '.old'); } catch {}
        const after = fs.readFileSync(file, 'utf8'), removed = before.split('\n').filter(Boolean).length - after.split('\n').filter(Boolean).length;
        return send(res, 200, { ok: true, removed });
      }
      if (m === 'POST' || m === 'PUT') {
        const b = await readJsonBody(req), old = x ? srvOf(x) : {};
        const v = { name: t(b.name, 200).trim(), host: t(b.host, 255).trim(), port: Number(b.port) || 22, user: t(b.user, 100).trim(), auth: b.auth === 'key' ? 'key' : 'password', os: b.os === 'other' ? 'other' : 'linux',
          password: b.password != null && b.password !== '' ? t(b.password, 500) : b.clearPassword ? '' : old.password || '', key: b.key != null && String(b.key).trim() ? t(b.key, 20000) : old.key || '' };
        if (!v.host) return fail(res, 400, 'Укажите адрес сервера'); if (!/^[A-Za-z0-9.:\[\]_-]+$/.test(v.host) || v.host.startsWith('-')) return fail(res, 400, 'Адрес сервера: только буквы, цифры, точки, двоеточия и дефисы');
        if (!v.user) return fail(res, 400, 'Укажите пользователя'); if (!/^[A-Za-z0-9._@\\-]+$/.test(v.user) || v.user.startsWith('-')) return fail(res, 400, 'Пользователь: только латиница, цифры, точка, дефис, @ и \\');
        if (!(v.port >= 1 && v.port <= 65535)) return fail(res, 400, 'Порт — от 1 до 65535');
        if (v.auth === 'key' && !v.key) return fail(res, 400, 'Вставьте закрытый ключ');
        if (!v.name) v.name = v.user + '@' + v.host;
        if (p[3] && !x) return fail(res, 403, 'Этот сервер добавил другой пользователь — изменить его может только он');
        if (x) { x.data = vaultEnc(v); x.updatedAt = now; } else { if (V.servers.length >= 200) return fail(res, 400, 'Слишком много серверов'); V.servers.push({ id: newId(), at: now, data: vaultEnc(v) }); }
        const it = x || V.servers[V.servers.length - 1]; if (b.share !== undefined) it.share = cleanShare(b.share);
        saveDb(); return send(res, 200, { ok: true, server: srvPublic(it), rev: db.rev });
      }
      return fail(res, 404, 'Сервер не найден');
    }
    if (p[2] === 'cmds') {
      const x = p[3] && V.cmds.find(e => e.id === p[3]);
      if (m === 'DELETE' && x) { V.cmds = V.cmds.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
      if (m === 'POST' || m === 'PUT') {
        const b = await readJsonBody(req), v = { title: t(b.title, 200).trim(), cmd: t(b.cmd, 10000), serverId: t(b.serverId, 40) || '' };
        if (!v.cmd.trim()) return fail(res, 400, 'Напишите команду'); if (!v.title) v.title = v.cmd.split('\n')[0].slice(0, 80);
        if (p[3] && !x) return fail(res, 403, 'Эту команду добавил другой пользователь — изменить её может только он');
        if (x) { x.data = vaultEnc(v); x.updatedAt = now; } else { if (V.cmds.length >= 500) return fail(res, 400, 'Слишком много команд'); V.cmds.push({ id: newId(), at: now, data: vaultEnc(v) }); }
        const it = x || V.cmds[V.cmds.length - 1]; if (b.share !== undefined) it.share = cleanShare(b.share);
        saveDb(); return send(res, 200, { ok: true, cmd: cmdOf(it), rev: db.rev });
      }
      return fail(res, 404, 'Команда не найдена');
    }
    if (p[2] === 'connect' && m === 'POST') {
      const b = await readJsonBody(req), x = V.servers.find(e => e.id === b.serverId) || sharedTo('servers').map(([e]) => e).find(e => e.id === b.serverId); if (!x) return fail(res, 404, 'Сервер не найден');
      if ([...SSH_SESS.values()].filter(S => mine(S) && !S.closed).length >= 5) return fail(res, 400, 'Открыто уже 5 подключений — закройте лишние');
      try { const S = sshStart(user, srvOf(x), b.cols, b.rows); return send(res, 200, { ok: true, sid: S.sid, name: S.name }); } catch (e) { return fail(res, 400, e.message); }
    }
    if (p[2] === 's' && p[3]) {
      const S = SSH_SESS.get(p[3]); if (!mine(S)) return fail(res, 404, 'Подключение не найдено — подключитесь заново');
      if (p[4] === 'stream' && m === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
        const since = Number(req.headers['last-event-id'] || url.searchParams.get('since') || 0);
        res.write('retry: 2000\n\n'); for (const [i, b64] of S.chunks) if (i > since) res.write(`id: ${i}\ndata: ${b64}\n\n`);
        if (S.closed) { res.write(`event: exit\ndata: ${JSON.stringify({ code: S.code, why: S.why || '', hostKey: !!S.hostKey, srvId: S.srvId })}\n\n`); return res.end(); }
        S.subs.add(res); S.last = Date.now();
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25e3);
        req.on('close', () => { clearInterval(ping); S.subs.delete(res); S.last = Date.now(); });
        return;
      }
      if (p[4] === 'input' && m === 'POST') { const b = await readJsonBody(req); if (S.closed) return fail(res, 409, 'Соединение закрыто'); const d = String(b.d ?? ''); if (d.length > 100000) return fail(res, 400, 'Слишком много текста за раз'); S.proc.stdin.write(d); S.last = Date.now(); return send(res, 200, { ok: true }); }
      if (p[4] === 'close' && m === 'POST') { sshClose(S, 'закрыто пользователем'); if (S.closed) SSH_SESS.delete(S.sid); return send(res, 200, { ok: true }); }
    }
    return fail(res, 404, 'Не найдено');
  }
  /* «Сетевая папка»: the administrator and the manager set up the connections; the chosen users browse the tree of folders */
  /* «Почта»: the mailbox of the user (IMAP + SMTP). The settings are his only, the password is kept encrypted; the letters stay on the mail server */
  if (p[1] === 'mail') {
    if (!sees(user, 'mail')) return fail(res, 403, 'Вкладка «Почта» для вас закрыта');
    const A = db.mailAcc = db.mailAcc && typeof db.mailAcc === 'object' ? db.mailAcc : {}, acc = A[user.id], url = new URL(req.url, 'http://x'), qs = k => String(url.searchParams.get(k) || '');
    const pub = a => a && { email: a.email, name: a.name, login: a.login, imapHost: a.imap.host, imapPort: a.imap.port, imapSec: a.imap.sec, smtpHost: a.smtp.host, smtpPort: a.smtp.port, smtpSec: a.smtp.sec, sentCopy: a.sentCopy !== false, at: a.at };
    const cfg = (a, kind) => ({ ...a[kind], user: a.login, pass: (vaultDec(a.pass) || {}).p || '' });
    if (p[2] === 'acc') {
      if (m === 'GET') return send(res, 200, { acc: pub(acc) || null });
      if (m === 'DELETE') { delete A[user.id]; mailDrop(user.id); saveDb(); return send(res, 200, { ok: true }); }
      if (m === 'PUT') { const b = await readJsonBody(req) || {}, t = (v, n) => String(v ?? '').trim().slice(0, n), host = v => t(v, 200).toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '');
        const sec = v => ['ssl', 'starttls', 'none'].includes(v) ? v : 'ssl', port = (v, d) => { const n = Number(v) || d; if (!MAIL.MAIL_PORTS.includes(n)) throw Object.assign(new Error('Порт ' + n + ' не похож на почтовый: ' + MAIL.MAIL_PORTS.join(', ')), { status: 400 }); return n; };
        const email = t(b.email, 200); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Укажите адрес почты');
        const a = { email, name: t(b.name, 120), login: t(b.login, 200) || email, imap: { host: host(b.imapHost), port: port(b.imapPort, 993), sec: sec(b.imapSec) }, smtp: { host: host(b.smtpHost), port: port(b.smtpPort, 465), sec: sec(b.smtpSec) }, sentCopy: b.sentCopy !== false, at: new Date().toISOString() };
        if (!a.imap.host || !a.smtp.host) return fail(res, 400, 'Укажите серверы IMAP и SMTP');
        const pass = String(b.pass || '') || (acc && acc.login === a.login ? (vaultDec(acc.pass) || {}).p : ''); if (!pass) return fail(res, 400, 'Укажите пароль (для Яндекса, Mail.ru и Gmail — пароль приложения)');
        a.pass = vaultEnc({ p: pass });
        // the settings are checked before they are kept: the login to IMAP and to SMTP
        try { const c = new MAIL.Imap(cfg(a, 'imap')); await c.open(); c.close(); } catch (e) { return fail(res, 400, e.message); }
        try { await MAIL.smtpSession(cfg(a, 'smtp'), async () => {}); } catch (e) { return fail(res, 400, e.message); }
        A[user.id] = a; mailDrop(user.id); saveDb(); return send(res, 200, { acc: pub(a) }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (!acc) return fail(res, 400, 'Почтовый ящик не подключён');
    const run = async fn => { try { return await fn(await mailConn(user.id, acc, cfg(acc, 'imap'))); } catch (e) { if (!e.conn) throw e; mailDrop(user.id); return fn(await mailConn(user.id, acc, cfg(acc, 'imap'))); } };
    const uidsOf = v => [...new Set((Array.isArray(v) ? v : [v]).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 500);
    try {
      if (p[2] === 'folders' && m === 'GET') return send(res, 200, { folders: await run(c => mailFolders(c)) });
      if (p[2] === 'unseen' && m === 'GET') { const n = await run(async c => { const r = await c.cmd('STATUS "INBOX" (UNSEEN)'); const x = r.lines.map(l => l.text.match(/UNSEEN (\d+)/i)).find(Boolean); return x ? Number(x[1]) : 0; }); return send(res, 200, { unseen: n }); }
      if (p[2] === 'list' && m === 'GET') { const box = qs('folder') || 'INBOX', page = Math.max(0, Number(qs('page')) || 0), search = qs('q').trim().slice(0, 200), only = qs('only');
        const out = await run(async c => { const sel = await c.select(box); let uids = [];
          if (sel.exists) { let crit = only === 'unseen' ? 'UNSEEN' : only === 'flagged' ? 'FLAGGED' : 'ALL', r;
            if (search) { const L = Buffer.from(search, 'utf8'); const P = ['UID SEARCH CHARSET UTF-8 ', ...(crit !== 'ALL' ? [crit + ' '] : []), 'OR OR SUBJECT ', L, ' FROM ', L, ' TO ', L];
              try { r = await c.cmd(P); } catch (e) { if (e.conn) throw e; r = await c.cmd(['UID SEARCH ', ...(crit !== 'ALL' ? [crit + ' '] : []), 'OR SUBJECT ', L, ' FROM ', L]); } }
            else r = await c.cmd('UID SEARCH ' + crit);
            for (const l of r.lines) { const x = l.text.match(/^\* SEARCH ?(.*)$/i); if (x) uids.push(...x[1].trim().split(/\s+/).filter(Boolean).map(Number)); } }
          uids.sort((a, b) => b - a); const total = uids.length, pg = uids.slice(page * 50, page * 50 + 50); if (!pg.length) return { total, items: [] };
          const r = await c.cmd(`UID FETCH ${pg.join(',')} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE CONTENT-TYPE)])`), items = [];
          for (const l of r.lines) { const f = MAIL.fetchItems(l); if (!f || !f.UID) continue; const H = MAIL.headers(f.BODY ? f.BODY.toString('latin1') : ''), fl = (f.FLAGS || []).map(x => String(x).toLowerCase());
            const d = Date.parse(MAIL.h1(H, 'date')) || Date.parse(MAIL.str(f.INTERNALDATE)) || 0;
            items.push({ uid: Number(f.UID), from: MAIL.addrs(MAIL.h1(H, 'from'))[0] || null, to: MAIL.addrs(MAIL.h1(H, 'to')).slice(0, 5), subject: MAIL.decWords(MAIL.h1(H, 'subject')), date: d ? new Date(d).toISOString() : '', seen: fl.includes('\\seen'), flagged: fl.includes('\\flagged'), answered: fl.includes('\\answered'),
              att: /multipart\/(mixed|related|report)/i.test(MAIL.h1(H, 'content-type')), size: Number(f['RFC822.SIZE']) || 0 }); }
          items.sort((a, b) => b.uid - a.uid); return { total, items }; });
        return send(res, 200, out); }
      if (p[2] === 'msg' && m === 'GET') { const box = qs('folder') || 'INBOX', uid = Number(qs('uid')); const x = await run(c => mailMsg(c, user.id, box, uid));
        if (!x.seen) { await run(async c => { await c.select(box); await c.cmd(`UID STORE ${uid} +FLAGS.SILENT (\\Seen)`); }).catch(() => {}); x.seen = true; }
        const M = x.mime, cids = new Map(M.atts.filter(a => a.cid && a.size < 3e6 && /^image\//.test(a.type)).map(a => [a.cid, `data:${a.type};base64,${a.data.toString('base64')}`]));
        const html = M.html ? M.html.replace(/cid:([^"'\s)>]+)/gi, (mm, id) => cids.get(decodeURIComponent(id)) || cids.get(id) || mm) : '';
        const H = M.H || {};
        return send(res, 200, { uid, folder: box, subject: MAIL.decWords(MAIL.h1(H, 'subject')), from: MAIL.addrs(MAIL.h1(H, 'from')), to: MAIL.addrs((H.to || []).join(', ')), cc: MAIL.addrs((H.cc || []).join(', ')), replyTo: MAIL.addrs(MAIL.h1(H, 'reply-to')),
          date: x.date, messageId: MAIL.h1(H, 'message-id'), references: MAIL.h1(H, 'references'), text: M.text.slice(0, 2e6), html: html.slice(0, 6e6), flagged: x.flagged,
          atts: M.atts.map((a, i) => ({ i, name: a.name, type: a.type, size: a.size, inline: a.inline && !!a.cid && cids.has(a.cid) && /cid:/i.test(M.html) })) }); }
      if (p[2] === 'att' && m === 'GET') { const box = qs('folder') || 'INBOX', uid = Number(qs('uid')), i = Number(qs('i')); const x = await run(c => mailMsg(c, user.id, box, uid)), a = x.mime.atts[i]; if (!a) return fail(res, 404, 'Вложение не найдено');
        const name = a.name || 'file', ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_'), view = qs('view') === '1' && /^(image\/(png|jpe?g|gif|webp)|application\/pdf|text\/plain)$/.test(a.type);
        res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': view ? a.type : 'application/octet-stream', 'Content-Length': a.data.length, 'Content-Disposition': `${view ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" });
        return res.end(a.data); }
      if (p[2] === 'flag' && m === 'POST') { const b = await readJsonBody(req) || {}, box = String(b.folder || 'INBOX'), U = uidsOf(b.uids ?? b.uid); if (!U.length) return fail(res, 400, 'Не выбраны письма');
        await run(async c => { await c.select(box); for (const [k, f] of [['seen', '\\Seen'], ['flagged', '\\Flagged']]) if (k in b) await c.cmd(`UID STORE ${U.join(',')} ${b[k] ? '+' : '-'}FLAGS.SILENT (${f})`); }); mailForget(user.id, box, U); return send(res, 200, { ok: true }); }
      if ((p[2] === 'move' || p[2] === 'del') && m === 'POST') { const b = await readJsonBody(req) || {}, box = String(b.folder || 'INBOX'), U = uidsOf(b.uids ?? b.uid); if (!U.length) return fail(res, 400, 'Не выбраны письма');
        const r = await run(async c => { const F = await mailFolders(c, true), trash = (F.find(f => f.special === 'trash') || {}).path;
          let to = p[2] === 'move' ? String(b.to || '') : trash; if (p[2] === 'move' && !F.some(f => f.path === to)) throw Object.assign(new Error('Нет такой папки'), { status: 400 });
          await c.select(box); const set = U.join(',');
          if (!to || to === box) { await c.cmd(`UID STORE ${set} +FLAGS.SILENT (\\Deleted)`); await c.cmd(c.caps.has('UIDPLUS') ? `UID EXPUNGE ${set}` : 'EXPUNGE'); return { gone: true }; }
          if (c.caps.has('MOVE')) await c.cmd(['UID MOVE ', set, ' ', MAIL.q(MAIL.mutf7Encode(to))]);
          else { await c.cmd(['UID COPY ', set, ' ', MAIL.q(MAIL.mutf7Encode(to))]); await c.cmd(`UID STORE ${set} +FLAGS.SILENT (\\Deleted)`); await c.cmd(c.caps.has('UIDPLUS') ? `UID EXPUNGE ${set}` : 'EXPUNGE'); }
          c.sel = null; return { to }; });
        mailForget(user.id, box, U); return send(res, 200, { ok: true, ...r }); }
      if (p[2] === 'send' && m === 'POST') { const b = await readJsonBody(req) || {}, L = v => MAIL.addrs(String(v || '')).filter(a => /^[^\s@<>]+@[^\s@<>]+$/.test(a.addr)).slice(0, 100);
        const to = L(b.to), cc = L(b.cc), bcc = L(b.bcc); if (!to.length && !cc.length && !bcc.length) return fail(res, 400, 'Укажите адрес получателя');
        let size = 0; const atts = (Array.isArray(b.files) ? b.files : []).slice(0, 30).map(f => { const data = Buffer.from(String(f.data || ''), 'base64'); size += data.length; return { name: String(f.name || 'file').slice(0, 200), type: String(f.type || ''), data }; });
        // «Переслать»: the attachments of the letter forwarded go with it
        if (b.fwd && b.fwd.uid) { const x = await run(c => mailMsg(c, user.id, String(b.fwd.folder || 'INBOX'), Number(b.fwd.uid))); for (const a of x.mime.atts) if (!(b.fwd.skip || []).includes(a.name)) { atts.push({ name: a.name, type: a.type, data: a.data }); size += a.data.length; } }
        if (size > 24 * 1048576) return fail(res, 400, 'Вложения больше 24 МБ — почтовые серверы такие письма не принимают');
        const msg = await MAIL.smtpSend(cfg(acc, 'smtp'), { from: { name: acc.name, addr: acc.email }, to, cc, bcc, subject: String(b.subject || '').slice(0, 500), text: String(b.text || '').slice(0, 2e6), atts, inReplyTo: String(b.inReplyTo || '').slice(0, 500), references: String(b.references || '').slice(0, 2000) });
        let saved = false;
        if (acc.sentCopy !== false) await run(async c => { const F = await mailFolders(c, true), sent = (F.find(f => f.special === 'sent') || {}).path; if (!sent) return; await c.cmd(['APPEND ', MAIL.q(MAIL.mutf7Encode(sent)), ' (\\Seen) ', msg.raw]); saved = true; }).catch(() => {});
        if (b.reply && b.reply.uid) await run(async c => { await c.select(String(b.reply.folder || 'INBOX')); await c.cmd(`UID STORE ${Number(b.reply.uid)} +FLAGS.SILENT (\\Answered)`); }).catch(() => {});
        return send(res, 200, { ok: true, saved }); }
    } catch (e) { return fail(res, e.status || 502, e.message || 'Ошибка почтового сервера'); }
    return fail(res, 404, 'Не найдено');
  }
  if (p[1] === 'netshare') {
    if (orgType(user) === 'requests' || !sees(user, 'refs:netshare')) return fail(res, 403, 'Этот раздел для вас закрыт');
    if (!Array.isArray(db.netshares)) db.netshares = [];
    const N = db.netshares, txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const clean = (b, old) => {
      const name = txt(b.name, 200); if (!name) return 'Напишите название подключения';
      const root = txt(b.root, 500); if (!root) return 'Укажите диск или папку на сервере, например D:\\ или /srv/share';
      const port = Number(b.port); if (!Number.isInteger(port) || port < NS_PORTS[0] || port > NS_PORTS[1]) return `Порт туннеля — от ${NS_PORTS[0]} до ${NS_PORTS[1]}`;
      if (N.some(e => e.port === port && e !== old)) return 'Этот порт уже занят другим подключением';
      const viewers = [...new Set((Array.isArray(b.viewers) ? b.viewers : []).filter(id => orgUsers().some(u => u.id === id && !u.sys)))];
      return { name, root, port, restricted: !!b.restricted, viewers };
    };
    if (m === 'GET' && !p[2]) return send(res, 200, N.filter(x => nsSees(user, x)).map(nsPublic));
    if (m === 'POST' && !p[2]) {
      if (!HEAD(user)) return fail(res, 403, 'Подключения настраивает руководитель или администратор');
      const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v);
      const t = crypto.randomBytes(24).toString('base64url'), x = { id: newId(), ...v, token: vaultEnc({ t }), at: new Date().toISOString(), by: user.id };
      N.push(x); saveDb(); return send(res, 200, { ok: true, share: nsPublic(x), token: t, rev: db.rev });
    }
    const x = p[2] && N.find(e => e.id === p[2]);
    if (!x || !nsSees(user, x)) return fail(res, 404, 'Подключение не найдено — обновите страницу');
    if (p[3] === 'list' && m === 'GET') {
      const sub = String(url.searchParams.get('path') || '').slice(0, 2000);
      if (sub.split(/[\\/]/).includes('..')) return fail(res, 400, 'Недопустимый путь');
      const r = await nsAgent(x, '/list', { root: x.root, path: sub });
      if (!r.ok) return fail(res, r.offline ? 502 : 400, r.error || 'Агент вернул ошибку');
      const entries = (Array.isArray(r.entries) ? r.entries : []).slice(0, 5000).map(e => ({ name: String(e.name || '').slice(0, 500), dir: !!e.dir, size: Number.isFinite(e.size) ? e.size : null, mtime: typeof e.mtime === 'string' ? e.mtime.slice(0, 40) : null }));
      return send(res, 200, { ok: true, path: sub, total: Number(r.total) || entries.length, entries });
    }
    // a file of the network folder: the agent sends it through the tunnel, the server passes it on to the browser as it comes
    if (p[3] === 'file' && m === 'GET') {
      const sub = String(url.searchParams.get('path') || '').slice(0, 2000);
      if (!sub || sub.split(/[\\/]/).includes('..')) return fail(res, 400, 'Недопустимый путь');
      const token = (vaultDec(x.token) || {}).t || '';
      return new Promise(done => {
        const rq = http.get({ host: NS_HOST, port: x.port, path: '/file?' + new URLSearchParams({ root: x.root, path: sub }).toString(), headers: { 'X-Token': token, Host: 'localhost' }, timeout: 30000 }, r => {
          if (r.statusCode !== 200 || !/octet-stream/.test(r.headers['content-type'] || '')) {
            const ch = []; r.on('data', c => { if (ch.length < 200) ch.push(c); }); r.on('end', () => { let e = ''; try { e = JSON.parse(Buffer.concat(ch).toString('utf8')).error || ''; } catch {}
              if (r.statusCode === 404 && e === 'Не найдено') e = 'Агент старой версии не умеет отдавать файлы — скачайте netshare-agent заново (инструкция подключения) и перезапустите его';
              fail(res, r.statusCode === 404 ? 404 : r.statusCode === 403 ? 403 : 400, e || 'Агент вернул ошибку'); done(); });
            return;
          }
          const name = decodeURIComponent(String(r.headers['x-name'] || '') || '') || sub.split(/[\\/]/).pop() || 'file', ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', ...(r.headers['content-length'] ? { 'Content-Length': r.headers['content-length'] } : {}),
            'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          rq.setTimeout(0); r.pipe(res); r.on('end', done); r.on('error', () => { res.destroy(); done(); }); res.on('close', () => { rq.destroy(); done(); });
        });
        rq.on('timeout', () => { rq.destroy(); if (!res.headersSent) fail(res, 504, 'Агент не ответил за 30 секунд'); done(); });
        rq.on('error', e => { if (!res.headersSent) fail(res, 502, e.code === 'ECONNREFUSED' ? 'Нет подключения: туннель не открыт или агент не запущен' : 'Нет подключения: ' + e.code); else res.destroy(); done(); });
      });
    }
    if (p[3] === 'ping' && m === 'GET') { const r = await nsAgent(x, '/ping', {}); return send(res, 200, { ok: !!r.ok && r.agent === 'sed-netshare', host: r.ok ? String(r.host || '').slice(0, 100) : '', platform: r.ok ? String(r.platform || '').slice(0, 20) : '', v: r.ok ? Number(r.v) || 1 : 0, error: r.ok ? '' : r.error }); }
    if (!HEAD(user)) return fail(res, 403, 'Подключения настраивает руководитель или администратор');
    if (p[3] === 'token' && m === 'GET') return send(res, 200, { token: (vaultDec(x.token) || {}).t || '' });
    if (p[3] === 'token' && m === 'POST') { const t = crypto.randomBytes(24).toString('base64url'); x.token = vaultEnc({ t }); saveDb(); return send(res, 200, { ok: true, token: t, rev: db.rev }); }
    if (m === 'PUT' && p.length === 3) { const v = clean(await readJsonBody(req), x); if (typeof v === 'string') return fail(res, 400, v); Object.assign(x, v, { updatedAt: new Date().toISOString() }); saveDb(); return send(res, 200, { ok: true, share: nsPublic(x), rev: db.rev }); }
    if (m === 'DELETE' && p.length === 3) { db.netshares = N.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Личное хранилище»: passwords and notes of the user himself — nobody else (not even the administrator) reads them */
  if (p[1] === 'vault') {
    if (orgType(user) === 'requests' || !sees(user, 'refs:vault')) return fail(res, 403, 'Этот раздел для вас закрыт');
    if (!db.vault || typeof db.vault !== 'object') db.vault = {};
    const V = db.vault[user.id] = db.vault[user.id] || { pw: [], notes: [] }, kind = p[2], now = new Date().toISOString();
    if (!Array.isArray(V.contacts)) V.contacts = [];
    const open = x => ({ id: x.id, at: x.at, updatedAt: x.updatedAt || null, ...(vaultDec(x.data) || { title: '(не удалось прочитать)' }) });
    if (m === 'GET' && !p[2]) return send(res, 200, { pw: V.pw.map(open), notes: V.notes.map(open), contacts: V.contacts.map(open) });
    if (!['pw', 'notes', 'contacts'].includes(kind)) return fail(res, 404, 'Не найдено');
    const L = V[kind], t = (v, n) => String(v ?? '').slice(0, n);
    const clean = b => kind === 'contacts'
      ? (t(b.name, 200).trim() || t(b.phone, 60).trim() ? { name: t(b.name, 200).trim(), phone: t(b.phone, 60).trim(), note: t(b.note, 2000) } : 'Укажите ФИО или номер телефона')
      : kind === 'pw'
      ? (t(b.title, 200).trim() ? { title: t(b.title, 200).trim(), login: t(b.login, 300), pass: t(b.pass, 500), url: t(b.url, 500).trim(), note: t(b.note, 2000) } : 'Напишите, от чего этот логин и пароль')
      : (() => { const pics = (Array.isArray(b.pics) ? b.pics : []).filter(x => typeof x === 'string' && x.length <= 1.6e6 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(x)).slice(0, 6);
          // pictures (from «Рисовалка») are kept inside the note, encrypted with it — so nobody else sees them, not even in «Файлы»
          return t(b.title, 200).trim() || t(b.text, 20000).trim() || pics.length ? { title: t(b.title, 200).trim(), text: t(b.text, 20000), ...(pics.length ? { pics } : {}) } : 'Заметка пустая'; })();
    if (m === 'POST' && !p[3]) {
      if (L.length >= 2000) return fail(res, 400, 'Слишком много записей');
      const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v);
      const x = { id: newId(), at: now, data: vaultEnc(v) }; L.push(x); saveDb(); return send(res, 200, { ok: true, item: open(x), rev: db.rev });
    }
    const x = p[3] && L.find(e => e.id === p[3]); if (!x) return fail(res, 404, 'Запись не найдена — обновите страницу');
    if (m === 'PUT') { const b = await readJsonBody(req); if (kind === 'notes' && b.pics === undefined) b.pics = (vaultDec(x.data) || {}).pics;   // a save without «pics» keeps the pictures
      const v = clean(b); if (typeof v === 'string') return fail(res, 400, v); x.data = vaultEnc(v); x.updatedAt = now; saveDb(); return send(res, 200, { ok: true, item: open(x), rev: db.rev }); }
    if (m === 'DELETE') { V[kind] = L.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Этикетки для модемов»: IMEI and SN of a device (from the scanner) with the ICCID of its SIM card; each number may be recorded only once */
  /* «ИП / самозанятый»: договоры, счета, доходы для налога, сканы документов и реквизиты — all in the database of the organization */
  if (p[1] === 'ip') {
    if (orgType(user) !== 'ip') return fail(res, 403, 'Этот раздел есть только у организации «ИП / самозанятый»');
    if (!db.ip || typeof db.ip !== 'object') db.ip = {};
    const I = db.ip; ['contracts', 'invoices', 'incomes', 'docs'].forEach(k => { if (!Array.isArray(I[k])) I[k] = []; });
    if (!I.profile) I.profile = { status: 'ip', taxRate: 6 }; if (!I.contrib || typeof I.contrib !== 'object') I.contrib = {};
    const ed = HEAD(user) || user.role === 'accountant', t = (v, n) => String(v ?? '').trim().slice(0, n), now = new Date().toISOString();
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '';
    const amt = v => { const x = Math.round(Number(String(v ?? '').replace(/\s/g, '').replace(',', '.')) * 100) / 100; return isFinite(x) && x >= 0 ? x : 0; };
    const out = () => { saveDb(); return send(res, 200, { ok: true, ip: I, rev: db.rev }); };
    if (m === 'GET' && !p[2]) return send(res, 200, { ip: I });
    if (!ed) return fail(res, 403, 'Изменять может администратор, руководитель или бухгалтер');
    if (p[2] === 'profile' && m === 'PUT') {
      const b = await readJsonBody(req) || {};
      I.profile = { status: b.status === 'sz' ? 'sz' : 'ip', name: t(b.name, 300), inn: t(b.inn, 12), ogrnip: t(b.ogrnip, 15), address: t(b.address, 500), city: t(b.city, 100), phone: t(b.phone, 60), email: t(b.email, 200),
        bank: t(b.bank, 300), bik: t(b.bik, 9), account: t(b.account, 20), corr: t(b.corr, 20), taxRate: Math.min(20, Math.max(0, Number(b.taxRate) || 6)) };
      return out();
    }
    // «Страховые взносы» of a quarter: the tax of an ИП is reduced by them
    if (p[2] === 'contrib' && m === 'PUT') { const b = await readJsonBody(req) || {}, key = String(b.key || ''); if (!/^\d{4}-Q[1-4]$/.test(key)) return fail(res, 400, 'Неверный период'); I.contrib[key] = amt(b.sum); return out(); }
    const kinds = { contracts: 'Договор', invoices: 'Счёт', incomes: 'Доход', docs: 'Документ' }, k = p[2];
    if (!kinds[k]) return fail(res, 404, 'Не найдено');
    const L = I[k];
    // the next number within the year of the document
    const nextNo = date => { const y = String(date || localDateNow()).slice(0, 4), ns = L.filter(x => String(x.date || '').startsWith(y)).map(x => parseInt(String(x.no || '').split(/[-/]/).pop(), 10) || 0); return String((ns.length ? Math.max(...ns) : 0) + 1); };
    const clean = (b, old) => {
      if (k === 'contracts') {
        const date = day(b.date) || localDateNow();
        const v = { no: t(b.no, 40) || old?.no || nextNo(date), date, kind: t(b.kind, 100) || 'оказания услуг', client: t(b.client, 300), clientInn: t(b.clientInn, 12), clientType: b.clientType === 'person' ? 'person' : 'company',
          clientAddress: t(b.clientAddress, 500), clientRep: t(b.clientRep, 300), subject: t(b.subject, 5000), sum: amt(b.sum), until: day(b.until), payment: t(b.payment, 3000), status: ['draft', 'active', 'closed'].includes(b.status) ? b.status : 'active' };
        return v.client ? v : 'Укажите заказчика';
      }
      if (k === 'invoices') {
        const date = day(b.date) || localDateNow();
        const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 100).map(l => ({ name: t(l.name, 500), qty: amt(l.qty) || 1, unit: t(l.unit, 20) || 'шт', price: amt(l.price) })).filter(l => l.name);
        const v = { no: t(b.no, 40) || old?.no || nextNo(date), date, contractId: t(b.contractId, 40), client: t(b.client, 300), clientInn: t(b.clientInn, 12), clientType: b.clientType === 'person' ? 'person' : 'company', lines,
          total: Math.round(lines.reduce((a, l) => a + l.qty * l.price, 0) * 100) / 100, due: day(b.due), paid: !!b.paid, paidAt: b.paid ? day(b.paidAt) || localDateNow() : '', note: t(b.note, 2000) };
        if (!v.client) return 'Укажите плательщика';
        return lines.length ? v : 'Добавьте хотя бы одну строку';
      }
      if (k === 'incomes') { const v = { date: day(b.date) || localDateNow(), sum: amt(b.sum), from: b.from === 'person' ? 'person' : 'company', comment: t(b.comment, 500) }; return v.sum > 0 ? v : 'Укажите сумму'; }
      const v = { kind: ['contract', 'invoice', 'act', 'check', 'supp', 'other'].includes(b.kind) ? b.kind : 'other', title: t(b.title, 300), date: day(b.date) || localDateNow(), contractId: t(b.contractId, 40), invoiceId: t(b.invoiceId, 40),
        files: (Array.isArray(b.files) ? b.files : []).filter(f => f && db.files[f.id]).slice(0, 20).map(f => ({ id: f.id, name: db.files[f.id].name, type: db.files[f.id].type, size: db.files[f.id].size })) };
      return v.files.length ? v : 'Прикрепите файл';
    };
    if (m === 'POST' && !p[3]) {
      if (L.length >= 20000) return fail(res, 400, 'Слишком много записей');
      const v = clean(await readJsonBody(req) || {}); if (typeof v === 'string') return fail(res, 400, v);
      L.push({ id: newId(), ...v, at: now, by: user.id }); return out();
    }
    const x = p[3] && L.find(e => e.id === p[3]); if (!x) return fail(res, 404, kinds[k] + ' не найден — обновите страницу');
    if (m === 'PUT') { const v = clean(await readJsonBody(req) || {}, x); if (typeof v === 'string') return fail(res, 400, v); Object.assign(x, v, { updatedAt: now, updatedBy: user.id }); return out(); }
    if (m === 'DELETE') { I[k] = L.filter(e => e !== x); return out(); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Жизнь АКБ» (Дополнительные модули): the records of the batteries — the serial number (from a scanner), the date and a comment;
     every record is kept, the history of a battery is all the records of its serial number */
  /* «Модемы не на связи» (Дополнительные модули): the point, the SN of the modem, the IP address, «ping», «данные в систему»
     and «проверено СДП» (ticks), who did it and a comment; added from the row of the table, changed cell by cell */
  /* «Учётка → Сотрудники»: the personnel card of every user (birthday, clothes size, the tools given out, the documents with scans) and
     «Учётка → Отпуска»: the vacations. The head (admin, head, office) sees and edits all, the accountant sees all, the others — only their own card */
  if (p[1] === 'emp' || p[1] === 'vac') {
    if (orgType(user) === 'requests' || FIELD(user)) return fail(res, 403, 'Этот раздел для вас закрыт');
    const E = db.emps = db.emps && typeof db.emps === 'object' && !Array.isArray(db.emps) ? db.emps : {}, V = db.vacs = Array.isArray(db.vacs) ? db.vacs : [];
    const all = HEAD(user) || user.role === 'accountant', ed = HEAD(user), now = new Date().toISOString();
    const txt = (v, n) => String(v ?? '').trim().slice(0, n), day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '', arr = (v, n) => (Array.isArray(v) ? v : []).filter(x => x && typeof x === 'object').slice(0, n);
    const users = orgUsers().filter(u => !u.sys), uOk = id => users.some(u => u.id === id);
    const files = a => arr(a, 20).filter(f => db.files && db.files[f.id]).map(f => ({ id: f.id, name: txt(f.name || db.files[f.id].name, 200) }));
    const DOCK = ['passport', 'license', 'permit', 'cert', 'medical', 'other'], VK = ['main', 'extra', 'unpaid', 'study', 'sick'];
    const cleanE = b => ({ birth: day(b.birth), size: txt(b.size, 20), height: txt(b.height, 10), shoe: txt(b.shoe, 10), note: txt(b.note, 2000),
      tools: arr(b.tools, 300).filter(t => txt(t.name, 200)).map(t => ({ id: txt(t.id || newId(), 40), name: txt(t.name, 200), inv: txt(t.inv, 60), qty: Math.max(1, Math.round(Number(t.qty) || 1)), date: day(t.date), back: day(t.back), note: txt(t.note, 500) })),
      docs: arr(b.docs, 100).filter(d => txt(d.title, 200) || txt(d.no, 100) || files(d.files).length).map(d => ({ id: txt(d.id || newId(), 40), kind: DOCK.includes(d.kind) ? d.kind : 'other', title: txt(d.title, 200), no: txt(d.no, 100), issued: day(d.issued), until: day(d.until), note: txt(d.note, 1000), files: files(d.files) })) });
    if (p[1] === 'emp') {
      if (m === 'GET' && !p[2]) { const out = {}; for (const u of users) if (all || u.id === user.id) out[u.id] = E[u.id] || {}; return send(res, 200, { emps: out, edit: ed }); }
      if (m === 'PUT' && p[2]) { if (!ed) return fail(res, 403, 'Сведения о сотрудниках меняет руководитель'); if (!uOk(p[2])) return fail(res, 404, 'Сотрудник не найден');
        E[p[2]] = { ...cleanE(await readJsonBody(req) || {}), upd: now, updBy: user.id }; saveDb(); return send(res, 200, { item: E[p[2]], rev: db.rev }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    const cleanV = (b, o = {}) => ({ userId: txt(b.userId ?? o.userId, 40), start: day(b.start ?? o.start), end: day(b.end ?? o.end), kind: VK.includes(b.kind ?? o.kind) ? (b.kind ?? o.kind) : 'main', note: txt(b.note ?? o.note, 500) });
    const bad = c => !uOk(c.userId) ? 'Выберите сотрудника' : !c.start || !c.end ? 'Укажите даты начала и окончания' : c.end < c.start ? 'Окончание не может быть раньше начала' : '';
    if (m === 'GET' && !p[2]) return send(res, 200, { list: V.filter(x => uOk(x.userId)), edit: ed });
    if (!ed) return fail(res, 403, 'Отпуска вносит руководитель');
    if (m === 'POST' && !p[2]) { const c = cleanV(await readJsonBody(req) || {}), e = bad(c); if (e) return fail(res, 400, e);
      const x = { id: newId(), ...c, at: now, by: user.id }; V.push(x); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    const x = p[2] && V.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Отпуск не найден');
    if (m === 'PATCH') { const c = cleanV(await readJsonBody(req) || {}, x), e = bad(c); if (e) return fail(res, 400, e); Object.assign(x, c, { upd: now, updBy: user.id }); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'DELETE') { V.splice(V.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  const OFFMAP_ICONS = ['dot', 'star', 'flag', 'check', 'cross', 'warn', 'bolt', 'q', 'home', 'tri', 'sq', 'dia', 'circle', 'pin'];
  if (p[1] === 'offmod') {
    if (orgType(user) === 'requests' || !sees(user, 'refs:mods')) return fail(res, 403, 'Этот раздел для вас закрыт');
    const L = db.offmod = Array.isArray(db.offmod) ? db.offmod : [], now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    // строка считается проверенной, когда отмечены все 4 проверки — «да» или «нет» (Ping, Данные в систему, Подключение, Проверено СДП)
    const offDone = x => !!x && ['ping', 'data', 'conn', 'sdp'].every(k => x[k] === true || x[k] === false);
    // «Ping», «Данные в систему», «Подключение»: «да» (true), «нет» (false) or not marked (null)
    const yn = v => v === true || v === 'yes' ? true : v === false || v === 'no' ? false : null;
    // the rows of before had one tick: an empty one meant nothing for sure — it becomes «не отмечено», not «нет»
    if (L.some(x => !x.tri)) { L.forEach(x => { if (x.tri) return; for (const k of ['ping', 'data', 'conn']) x[k] = x[k] ? true : null; x.tri = 1; }); saveDb(); }
    const clean = (b, o = {}) => ({ point: txt(b.point ?? o.point, 80), sn: txt(b.sn ?? o.sn, 80).replace(/\s+/g, ''), ip: txt(b.ip ?? o.ip, 60).replace(/\s+/g, ''),
      ping: b.ping !== undefined ? yn(b.ping) : yn(o.ping), data: b.data !== undefined ? yn(b.data) : yn(o.data), conn: b.conn !== undefined ? yn(b.conn) : yn(o.conn),
      sdp: b.sdp !== undefined ? yn(b.sdp) : yn(o.sdp), tri: 1, comment: txt(b.comment ?? o.comment, 2000),
      dt: ['RTMS', 'WT'].includes(String(b.dt ?? o.dt ?? '').toUpperCase()) ? String(b.dt ?? o.dt).toUpperCase() : '', who: txt(b.who ?? o.who, 200) });
    // the IP address (and the type, when its firmware is WT or RTMS) of the modem from «Этикетки для модемов» by its SN
    const fromLabels = c => { if (!c.sn) return c; const z = (Array.isArray(db.snmap) ? db.snmap : []).find(e => String(e.sn || '').toUpperCase() === c.sn.toUpperCase()); if (!z) return c;
      if (!c.ip && z.ip) c.ip = z.ip; if (!c.dt && ['RTMS', 'WT'].includes(String(z.fw || '').toUpperCase())) c.dt = String(z.fw).toUpperCase(); return c; };
    // the maps of points: the numbers of points, their coordinates are taken from another map («Карта объектов» or a map made here before)
    if (p[2] === 'maps') {
      const M = db.offmaps = Array.isArray(db.offmaps) ? db.offmaps : [], nk = v => String(v ?? '').trim().toUpperCase(), nz = v => nk(v).replace(/^0+(?=\d)/, '');
      // the maps of works: the points of a montage work (its places: the object number and the coordinates)
      const jobPts = j => (j.places || []).map(x => ({ no: x.dtNo || x.label, lat: x.lat, lng: x.lng })).filter(x => x.no);
      const srcPts = src => src === 'dt' ? ((db.dt && db.dt.points) || []) : src.startsWith('job:') ? (db.jobs[src.slice(4)] ? jobPts(db.jobs[src.slice(4)]) : null) : ((M.find(e => e.id === src) || {}).points || null);
      const srcName = src => src === 'dt' ? 'Карта объектов' : src.startsWith('job:') ? 'Работа «' + ((db.jobs[src.slice(4)] || {}).title || '') + '»' : (M.find(e => e.id === src) || {}).name || '';
      if (m === 'GET' && !p[3]) { const jobs = Object.entries(db.jobs || {}).map(([id, j]) => ({ id: 'job:' + id, name: j.title || 'Без названия', n: jobPts(j).length, done: j.status === 'done', at: j.createdAt || '' }))
          .filter(x => x.n).sort((a, b) => a.done - b.done || b.at.localeCompare(a.at));
        const gmaps = sees(user, 'gmap') ? (Array.isArray(db.gmaps) ? db.gmaps : []).map(x => ({ id: x.id, name: x.name || 'Без названия', jobId: x.jobId || '', jobTitle: (db.jobs[x.jobId] || {}).title || '', n: (x.feats || []).filter(f => f && f.t === 'pt').length, upd: x.upd || x.at || '' })) : [];
        return send(res, 200, { list: M, jobs, gmaps }); }
      /* «Добавить на карту» из таблицы «Модемы не на связи»: точки текущей таблицы вставляются в выбранную карту,
         координаты берутся с карты-источника по совпадению названия (номера) точки */
      if (m === 'POST' && p[3] === 'add') {
        const b = await readJsonBody(req) || {}, src = String(b.source || 'dt'), target = String(b.target || ''), rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 5000);
        const nm = v => nk(v).replace(/ё/g, 'Е').replace(/\s+/g, ' ').replace(/^№\s*/, '');
        const keysOf = (name, extra = []) => { const out = new Set(); const add = v => { const n = nm(v); if (!n) return; out.add(n); const num = x => { if (/^\d+$/.test(x)) out.add(x.replace(/^0+(?=\d)/, '')); }; num(n); for (const part of n.split('/')) { const p = part.trim(); if (p) { out.add(p); num(p); } } const cut = n.split(/\s*[·•]\s*|\s+[-—–]\s+/)[0].trim(); if (cut && cut !== n) { out.add(cut); num(cut); } const m = n.match(/^(\d+)(?:[\/\s]|$)/); if (m) { out.add(m[1]); num(m[1]); } }; [name, ...extra].forEach(add); return [...out]; };
        const srcLabel = s => s === 'dt' ? 'Карта объектов' : s.startsWith('job:') ? 'Работа «' + ((db.jobs[s.slice(4)] || {}).title || '') + '»' : s.startsWith('om:') ? 'Карта модемов «' + ((M.find(e => e.id === s.slice(3)) || {}).name || '') + '»' : s.startsWith('gm:') ? 'Карта «' + (((db.gmaps || []).find(e => e.id === s.slice(3)) || {}).name || '') + '»' : '';
        const srcList = (() => {
          if (src === 'dt') return ((db.dt && db.dt.points) || []).map(p => ({ name: p.no, extra: [], lat: Number(p.lat), lng: Number(p.lng) }));
          if (src.startsWith('job:')) { const j = db.jobs[src.slice(4)]; return j ? (j.places || []).map(pl => ({ name: pl.dtNo || pl.label || '', extra: [pl.label, pl.dtNo], lat: Number(pl.lat), lng: Number(pl.lng) })) : null; }
          if (src.startsWith('om:')) { const m = M.find(e => e.id === src.slice(3)); return m ? (m.points || []).map(p => ({ name: p.no, extra: [], lat: Number(p.lat), lng: Number(p.lng) })) : null; }
          if (src.startsWith('gm:')) { if (!sees(user, 'gmap')) return null; const x = (db.gmaps || []).find(e => e.id === src.slice(3)); return x ? (x.feats || []).filter(f => f && f.t === 'pt' && Array.isArray(f.g)).map(f => { const a = f.a || {}; return { name: f.n || a['№'] || a['Номер'] || a['Номер точки'] || '', extra: [a['№'], a['Номер'], a['Номер точки'], a['Название']], lat: Number(f.g[0]), lng: Number(f.g[1]) }; }) : null; }
          return null;
        })();
        if (!srcList) return fail(res, 400, 'Карта-источник не найдена');
        if (!rows.length) return fail(res, 400, 'Нет точек для добавления — таблица пуста');
        let tgtType = '', tgt = null;
        if (target.startsWith('gm:')) { if (!sees(user, 'gmap')) return fail(res, 403, 'Раздел «Карта» недоступен'); tgtType = 'gm'; tgt = (db.gmaps || []).find(e => e.id === target.slice(3)) || null; }
        else if (target.startsWith('off:')) { tgtType = 'off'; tgt = M.find(e => e.id === target.slice(4)) || null; }
        if (!tgt) return fail(res, 400, 'Выберите карту, на которую вставить точки');
        const idx = new Map();
        for (const sp of srcList) { if (!Number.isFinite(sp.lat) || !Number.isFinite(sp.lng)) continue; for (const k of keysOf(sp.name, sp.extra)) if (!idx.has(k)) idx.set(k, sp); }
        if (!idx.size) return fail(res, 400, 'На карте-источнике нет точек с названиями и координатами');
        const targetJob = tgtType === 'gm' && tgt.jobId ? db.jobs[tgt.jobId] : null;
        const targetDoneKeys = new Set(), targetOpenKeys = new Set();
        if (targetJob) for (const pl of targetJob.places || []) { const dst = pl.doneAt ? targetDoneKeys : targetOpenKeys; for (const k of keysOf(pl.dtNo, [pl.label])) dst.add(k); }
        const featDone = f => {
          const a = f.a || {}, st = String(a['Статус'] ?? a['статус'] ?? '').trim().toLowerCase(), keys = keysOf(f.n, [a['№'], a['Номер'], a['Номер точки'], a['Название']]);
          if (/закрыт|выполнен/.test(st) && !/не\s*закрыт|не\s*выполн/.test(st)) return true;
          if (a['Дата закрытия']) return true;
          const done = keys.some(k => targetDoneKeys.has(k)), open = keys.some(k => targetOpenKeys.has(k));
          if (a['Новая точка']) {
            // новая точка ещё не назначена — она открыта; после назначения закрыта, если в работе нет открытого места с этим номером
            if (!f.asg && !a['Исполнитель']) return false;
            return done && !open;
          }
          // старый импортированный признак «Не закрыта» мог устареть: если в работе точка уже выполнена и открытой нет — считаем выполненной
          return done && !open;
        };
        const existingOpen = new Set(), existingDone = new Set();
        if (tgtType === 'gm') {
          tgt.layers = Array.isArray(tgt.layers) && tgt.layers.length ? tgt.layers : [{ id: newId(), name: 'Слой', on: true, labels: false, by: '', cols: [] }];
          tgt.feats = Array.isArray(tgt.feats) ? tgt.feats : [];
          for (const f of tgt.feats) if (f && f.t === 'pt') { const a = f.a || {}, dst = featDone(f) ? existingDone : existingOpen; for (const k of keysOf(f.n, [a['№'], a['Номер'], a['Номер точки'], a['Название']])) dst.add(k); }
        } else {
          tgt.points = Array.isArray(tgt.points) ? tgt.points : [];
          for (const p of tgt.points) for (const k of keysOf(p.no)) existingOpen.add(k);
        }
        const LAYER_NAME = 'Модемы не на связи';
        let layer = null;
        if (tgtType === 'gm') { layer = tgt.layers.find(l => String(l.name || '').trim() === LAYER_NAME); if (!layer) { layer = { id: newId(), name: LAYER_NAME, on: true, labels: false, by: '', cols: [] }; tgt.layers.push(layer); } }
        const srcLbl = srcLabel(src), added = [], missing = [], skipped = [], seen = new Set(), afterDone = [];
        const rowNames = raw => { const s = String(raw ?? '').trim(); if (!s) return []; const t = s.split(/[\s,;]+/).filter(Boolean); return t.length > 1 ? [s, ...t] : [s]; };
        for (const r of rows) {
          if (!r || typeof r !== 'object') continue;
          const raw = String(r.point ?? r.name ?? '').trim(); if (!raw) continue;
          const rawParts = rowNames(raw), fullHit = rawParts.length <= 2 ? keysOf(raw).some(k => idx.has(k)) : idx.has(nm(raw));
          const names = fullHit ? [raw] : rawParts.slice(1);
          if (!names.length) { missing.push(raw); continue; }
          for (const name of names) {
            const keys = keysOf(name), sp = keys.map(k => idx.get(k)).find(Boolean);
            if (!sp) { missing.push(name); continue; }
            const idKey = nm(name); if (seen.has(idKey)) continue; seen.add(idKey);
            if (keys.some(k => existingOpen.has(k))) { skipped.push(name); continue; }
            const replacesDone = keys.some(k => existingDone.has(k));
            const lat = Math.round(sp.lat * 1e7) / 1e7, lng = Math.round(sp.lng * 1e7) / 1e7;
            if (tgtType === 'gm') {
              const a = { '№': name, 'Статус': 'Не закрыта', 'Новая точка': 'да', 'Источник координат': srcLbl };
              const sn = txt(r.sn, 100), ip = txt(r.ip, 100), dt = txt(r.dt, 20), cm = txt(r.comment, 500), wh = txt(r.who, 200);
              if (sn) a['SN модема'] = sn; if (ip) a['IP-адрес'] = ip; if (dt) a['Тип ДТ'] = dt; if (cm) a['Комментарий'] = cm; if (wh) a['Кто делал'] = wh;
              tgt.feats.push({ id: newId(), l: layer.id, t: 'pt', g: [lat, lng], n: name.slice(0, 200), d: '', c: '', a });
            } else tgt.points.push({ no: name, lat, lng });
            for (const k of keys) existingOpen.add(k);
            added.push(name); if (replacesDone) afterDone.push(name);
          }
        }
        if (added.length) { tgt.upd = now; if (tgtType === 'gm') { tgt.updBy = user.id; tgt.ver = (tgt.ver || 1) + 1; } saveDb(); }
        return send(res, 200, { ok: true, added: added.length, skipped: skipped.length, notfound: missing.length, afterDone: afterDone.length, names: added, afterDoneNames: afterDone, missing: missing.slice(0, 200), skippedNames: skipped.slice(0, 200), source: src, sourceLabel: srcLbl, target, targetType: tgtType, targetName: tgt.name || '', layer: layer ? layer.name : '', item: tgt, rev: db.rev });
      }
      if (m === 'POST' && !p[3]) { const b = await readJsonBody(req) || {}, name = txt(b.name, 120), src = String(b.src || 'dt'), S = srcPts(src);
        if (!name) return fail(res, 400, 'Укажите название карты'); if (!S) return fail(res, 400, 'Карта-источник не найдена');
        const nos = [...new Set((Array.isArray(b.nos) ? b.nos : String(b.nos || '').split(/[\s,;]+/)).map(v => txt(v, 60)).filter(Boolean))].slice(0, 20000);
        if (!nos.length) return fail(res, 400, 'Укажите номера точек');
        const by = new Map(), byZ = new Map(); S.forEach(x => { if (!Number.isFinite(Number(x.lat)) || !Number.isFinite(Number(x.lng))) return; if (!by.has(nk(x.no))) by.set(nk(x.no), x); if (!byZ.has(nz(x.no))) byZ.set(nz(x.no), x); });
        const points = [], missing = []; nos.forEach(no => { const s = by.get(nk(no)) || byZ.get(nz(no)); if (s) points.push({ no, lat: Number(s.lat), lng: Number(s.lng) }); else missing.push(no); });
        if (!points.length) return fail(res, 400, `Ни одной из точек (${nos.length}) нет на карте-источнике`);
        const x = { id: newId(), name, src, srcName: srcName(src), points, missing, at: now, by: user.id };
        M.push(x); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
      const x = p[3] && M.find(e => e.id === p[3]); if (!x) return fail(res, 404, 'Карта не найдена');
      // the name, the description, the labels and the style of points (like «Google Мои карты»): a colour and an icon for the chosen points;
      // color / icon null — back to the colour by the table and the plain pin
      if (m === 'PATCH') { const b = await readJsonBody(req) || {};
        if ('name' in b) { const name = txt(b.name, 120); if (!name) return fail(res, 400, 'Укажите название карты'); x.name = name; }
        if ('desc' in b) x.desc = txt(b.desc, 2000);
        if ('labels' in b) x.labels = !!b.labels;
        if (b.style && typeof b.style === 'object') { const st = b.style, nos = new Set((Array.isArray(st.nos) ? st.nos : []).map(String)), all = !!st.all;
          const col = st.color === null ? null : /^#[0-9a-f]{6}$/i.test(String(st.color || '')) ? String(st.color).toLowerCase() : undefined;
          const ic = st.icon === null ? null : OFFMAP_ICONS.includes(String(st.icon || '')) ? String(st.icon) : undefined;
          if (col === undefined && ic === undefined) return fail(res, 400, 'Не указан цвет или значок');
          let n = 0; x.points.forEach(pt => { if (!all && !nos.has(pt.no)) return; n++;
            if (col !== undefined) { if (col) pt.color = col; else delete pt.color; } if (ic !== undefined) { if (ic) pt.icon = ic; else delete pt.icon; } });
          if (!n) return fail(res, 400, 'Точки не выбраны'); }
        x.upd = now; saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
      if (m === 'DELETE') { if (x.by !== user.id && !HEAD(user)) return fail(res, 403, 'Удалить карту может её автор, руководитель или администратор'); M.splice(M.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (p[2] === 'archive-done' && m === 'POST') { let n = 0; L.forEach(x => { if (!x.archivedAt && offDone(x)) { x.archivedAt = now; x.archivedBy = user.id; x.archivedAuto = 1; n++; } }); if (n) saveDb(); return send(res, 200, { ok: true, count: n, list: L.slice(-10000), rev: db.rev }); }
    if (m === 'GET' && !p[2]) {
      // при первом открытии после обновления переносим в архив уже отмеченные 4 проверки строки (один раз)
      if (!(db.meta && db.meta.offmodArchV)) { L.forEach(x => { if (!x.archivedAt && offDone(x)) { x.archivedAt = now; x.archivedBy = user.id; x.archivedAuto = 1; } }); db.meta = db.meta || {}; db.meta.offmodArchV = 1; saveDb(); }
      return send(res, 200, { list: L.slice(-10000) });
    }
    if (m === 'POST' && !p[2]) { const c = fromLabels(clean(await readJsonBody(req) || {})); if (!c.point && !c.sn && !c.ip) return fail(res, 400, 'Укажите номер точки, SN модема или IP-адрес');
      // a new row must not repeat a point, an SN or an IP address already in the table
      const nk = v => String(v || '').trim().toUpperCase(), F = [['point', 'номер точки'], ['sn', 'SN'], ['ip', 'IP-адрес']];
      for (let i = 0; i < L.length; i++) { const hit = F.find(([k]) => c[k] && nk(c[k]) === nk(L[i][k])); if (hit) return fail(res, 409, `Совпадение со строкой № ${i + 1}: ${hit[1]} ${L[i][hit[0]]} уже есть в таблице`); }
      const x = { id: newId(), ...c, at: now, by: user.id }; if (offDone(x)) { x.archivedAt = now; x.archivedBy = user.id; x.archivedAuto = 1; } L.push(x); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    // fill empty SN fields from a D2 export: { map: { pointNumber: serialNumber } }
    // only empty SN are filled; existing different SN, duplicate SN and unknown points are reported, not overwritten
    if (p[2] === 'fill-sn' && m === 'POST') {
      const b = await readJsonBody(req) || {};
      const raw = b.map && typeof b.map === 'object' && !Array.isArray(b.map) ? b.map : {};
      const np = v => String(v ?? '').replace(/\s+/g, '').toUpperCase().replace(/^0+(?=\d)/, '');
      const nsn = v => String(v ?? '').replace(/\s+/g, '').toUpperCase();
      const MP = new Map();
      for (const [k, v] of Object.entries(raw)) { const kk = np(k), vv = txt(v, 80).replace(/\s+/g, ''); if (kk && vv && !MP.has(kk)) MP.set(kk, vv); }
      if (!MP.size) return fail(res, 400, 'В таблице не найдено ни одного SN');
      let filled = 0, already = 0; const conflicts = [], duplicates = [], notFound = [];
      const used = new Set();
      for (const x of L) for (const part of String(x.sn || '').split('/')) { const k = nsn(part); if (k) used.add(k); }
      for (let i = 0; i < L.length; i++) {
        const x = L[i], keys = np(x.point).split(/[/,;]+/).filter(Boolean);
        if (!keys.length) continue;
        let sn = MP.get(np(x.point));
        // a row may contain several point numbers: collect their SN in the same order (SN1/SN2)
        if (!sn && keys.length > 1) { const ss = keys.map(k => MP.get(k)).filter(Boolean); if (ss.length) sn = [...new Set(ss)].join('/'); }
        const have = String(x.sn || '').replace(/\s+/g, '');
        if (have) {
          if (sn && nsn(sn) === nsn(have)) already++;
          else if (sn) conflicts.push({ row: i + 1, point: x.point, old: have, new: sn });
          continue;
        }
        if (!sn) { notFound.push(x.point || ''); continue; }
        const parts = sn.split('/').map(nsn).filter(Boolean);
        if (parts.some(k => used.has(k))) { duplicates.push({ row: i + 1, point: x.point, sn }); continue; }
        const c = clean({ sn }, x);
        // a filled SN is a new SN for this row: take its IP from «Этикетки для модемов», as the inline edit does
        const z = (Array.isArray(db.snmap) ? db.snmap : []).find(e => String(e.sn || '').toUpperCase() === c.sn.toUpperCase());
        if (z && z.ip) c.ip = z.ip;
        fromLabels(c);
        Object.assign(x, c, { upd: now, updBy: user.id });
        parts.forEach(k => used.add(k)); filled++;
      }
      if (filled) saveDb();
      return send(res, 200, { ok: true, filled, already, conflicts, duplicates, notFound: notFound.slice(0, 50), notFoundCount: notFound.length, total: L.length, rev: db.rev });
    }
    // fill «Кто делал» from a D2 report, using the saved brigade → user/contractor map
    // the rules repeat the offline fill: one report per object; if there are several, the latest approved one;
    // a report without a brigade falls back to «Ответственный исполнитель» (e.g. 14807/14822)
    if (p[2] === 'fill-who' && m === 'POST') {
      const b = await readJsonBody(req) || {}, rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 20000), file = String(b.file || '').slice(0, 200);
      if (!rows.length) return fail(res, 400, 'В отчёте нет строк');
      const M = db.d2map && typeof db.d2map === 'object' ? db.d2map : {};
      const add = (map, k, r) => { if (!map.has(k)) map.set(k, []); map.get(k).push(r); };
      const byNo = new Map(), byPart = new Map();
      for (const r of rows) {
        const no = String(r.no || '').trim(); if (!no) continue;
        add(byNo, no, r);
        if (/[/,;]/.test(no)) for (const part of no.split(/[/,;]+/)) { const p = part.trim(); if (p) add(byPart, p, r); }
      }
      const performerOf = r => {
        const brigade = String(r.brigade || '').trim(), uid = M[brigade];
        if (uid) {
          if (String(uid).startsWith('cp:')) { const cp = (db.counterparties || {})[String(uid).slice(3)]; if (cp && cp.name) return String(cp.name).trim(); }
          else { const u = orgUsers().find(x => x.id === uid); if (u) return String(u.name || '').trim() + (ROLES[u.role] ? ' — ' + ROLES[u.role] : ''); }
        }
        if (!brigade) { const ex = String(r.exec || '').trim(); if (ex) return ex; }
        return '';
      };
      const choose = cand => {
        if (cand.length === 1) return cand[0];
        const appr = cand.filter(r => String(r.reportStatus || String(r.status || '').split(' / ')[0] || '').trim() === 'Утвержден');
        if (!appr.length) return null;
        return appr.reduce((best, r) => (Date.parse(r.mod || r.at || '') || 0) > (Date.parse(best.mod || best.at || '') || 0) ? r : best);
      };
      let filled = 0, already = 0; const conflicts = [], unmapped = [], noReport = [], noApproved = [];
      for (let i = 0; i < L.length; i++) {
        const x = L[i], pt = String(x.point || '').trim(); if (!pt) continue;
        let cand = byNo.get(pt) || [];
        if (!cand.length) { const parts = pt.split(/[/,;]+/).map(s => s.trim()).filter(Boolean); if (parts.length === 1) cand = byPart.get(parts[0]) || []; }
        const chosen = cand.length ? choose(cand) : null;
        const performer = chosen ? performerOf(chosen) : '';
        const have = String(x.who || '').trim();
        if (have) {
          if (performer) { if (have === performer) already++; else conflicts.push({ row: i + 1, point: pt, old: have, new: performer }); }
          continue;
        }
        if (!cand.length) { noReport.push(pt); continue; }
        if (!chosen) { noApproved.push(pt); continue; }
        if (!performer) { unmapped.push({ point: pt, brigade: String(chosen.brigade || '').trim() }); continue; }
        x.who = performer; x.upd = now; x.updBy = user.id; filled++;
      }
      if (filled) saveDb();
      return send(res, 200, {
        ok: true, filled, already, conflicts: conflicts.slice(0, 100), conflictsCount: conflicts.length,
        unmapped: unmapped.slice(0, 50), unmappedCount: unmapped.length,
        noReport: noReport.slice(0, 50), noReportCount: noReport.length,
        noApproved: noApproved.slice(0, 50), noApprovedCount: noApproved.length,
        total: L.length, reportRows: rows.length, file, rev: db.rev,
      });
    }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Строка не найдена');
    if (m === 'PATCH') { const b = await readJsonBody(req) || {}, c = clean(b, x), wasDone = offDone(x);
      // a new SN: the IP of this modem from «Этикетки для модемов» replaces the old one (when it is known there); an empty IP / type is filled
      if ('sn' in b && !('ip' in b) && c.sn !== x.sn) { const z = (Array.isArray(db.snmap) ? db.snmap : []).find(e => String(e.sn || '').toUpperCase() === c.sn.toUpperCase()); if (z && z.ip) c.ip = z.ip; }
      if (!('ip' in b)) fromLabels(c);
      if (!c.point && !c.sn && !c.ip) return fail(res, 400, 'Строка не может быть пустой');
      Object.assign(x, c, { upd: now, updBy: user.id });
      if ('archive' in b) { if (b.archive) { if (!x.archivedAt) { x.archivedAt = now; x.archivedBy = user.id; delete x.archivedAuto; } } else { delete x.archivedAt; delete x.archivedBy; delete x.archivedAuto; } }
      else if (!x.archivedAt && !wasDone && offDone(x)) { x.archivedAt = now; x.archivedBy = user.id; x.archivedAuto = 1; }
      saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'DELETE') { if (x.by !== user.id && !HEAD(user)) return fail(res, 403, 'Удалить строку может её автор, руководитель или администратор'); L.splice(L.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'akb') {
    if (orgType(user) === 'requests' || !sees(user, 'refs:mods')) return fail(res, 403, 'Этот раздел для вас закрыт');
    const L = db.akb = Array.isArray(db.akb) ? db.akb : [], now = new Date().toISOString(), sn = v => String(v ?? '').trim().replace(/\s+/g, '').slice(0, 80);   // as scanned (the case is kept), compared without the case
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : localDate();
    if (m === 'GET' && !p[2]) return send(res, 200, { list: L.slice(-20000) });
    if (m === 'POST' && !p[2]) { const b = await readJsonBody(req) || {}, s = sn(b.sn), c = String(b.comment || '').trim().slice(0, 2000);
      if (!s) return fail(res, 400, 'Отсканируйте или введите серийный номер АКБ'); if (!c) return fail(res, 400, 'Напишите комментарий');
      const x = { id: newId(), sn: s, date: day(b.date), comment: c, at: now, by: user.id }; L.push(x); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Запись не найдена');
    if (x.by !== user.id && !HEAD(user)) return fail(res, 403, 'Изменить запись может её автор, руководитель или администратор');
    if (m === 'PATCH') { const b = await readJsonBody(req) || {}; if ('comment' in b) { const c = String(b.comment || '').trim().slice(0, 2000); if (!c) return fail(res, 400, 'Комментарий не может быть пустым'); x.comment = c; }
      if ('date' in b) x.date = day(b.date); if ('sn' in b) { const s = sn(b.sn); if (!s) return fail(res, 400, 'Серийный номер не может быть пустым'); x.sn = s; }
      x.upd = now; x.updBy = user.id; saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'DELETE') { L.splice(L.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'snmap') {
    if (orgType(user) === 'requests' || !sees(user, 'refs:mods')) return fail(res, 403, 'Этот раздел для вас закрыт');
    if (!Array.isArray(db.snmap)) db.snmap = [];
    const L = db.snmap, F = { imei: 'IMEI', sn: 'SN', iccid: 'ICCID', ip: 'IP-адрес' }, num = v => String(v ?? '').replace(/\s+/g, '').toUpperCase().slice(0, 40);
    const ipOk = v => /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(v) || (/^[0-9A-F:]+$/.test(v) && v.includes(':') && v.length >= 3);
    const pub = x => ({ id: x.id, imei: x.imei, sn: x.sn, iccid: x.iccid, ip: x.ip || '', fw: x.fw || '', at: x.at, by: x.by, updatedAt: x.updatedAt || null, updatedBy: x.updatedBy || null });
    const fwOf = v => String(v ?? '').trim().toUpperCase().replace(/[^0-9A-ZА-Я_. -]/g, '').slice(0, 20);   // «Прошивка»: WT, RTMS…
    const dup = (k, v, self) => v && L.find(e => e !== self && e[k] === v);
    if (m === 'GET' && !p[2]) return send(res, 200, { list: L.map(pub) });
    // «Гостевая страница»: /comm with a login and a password of its own, for people outside the system (only IMEI, SN, ICCID, IP-адрес)
    if (p[2] === 'guest') {
      if (!HEAD(user)) return fail(res, 403, 'Гостевую страницу настраивает руководитель или администратор');
      const info = () => { const G = db.snmapGuest; return G && G.hash ? { enabled: true, login: G.login, at: G.at, by: G.by, lastAt: G.lastAt || null, lastIp: G.lastIp || '' } : { enabled: false }; };
      if (m === 'GET') return send(res, 200, info());
      if (m === 'POST') { const b = await readJsonBody(req) || {}, login = String(b.login || '').trim().toLowerCase(), pw = String(b.password || '');
        if (!/^[a-z0-9._-]{3,40}$/.test(login)) return fail(res, 400, 'Логин: 3–40 латинских букв, цифр, точек, дефисов');
        if (pw.length < 4 || pw.length > 100) return fail(res, 400, 'Пароль — не короче 4 знаков');
        const mine = ctx().id; for (const o of orgs) if (o.id !== mine) { const G = orgEntry(o.id).db.snmapGuest; if (G && G.login === login) return fail(res, 400, 'Такой логин гостевой страницы уже занят другой организацией'); }
        db.snmapGuest = { login, ...hashPassword(pw), ver: crypto.randomBytes(6).toString('hex'), at: new Date().toISOString(), by: user.id }; saveDb(); return send(res, 200, info()); }
      if (m === 'DELETE') { if (db.snmapGuest) { db.snmapGuest = null; saveDb(); } return send(res, 200, info()); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    // «Доступ для другого сервера»: the manager turns it on, sees and copies the key, issues a new one or turns it off
    if (p[2] === 'api-key') {
      if (!HEAD(user)) return fail(res, 403, 'Доступ для другого сервера настраивает руководитель или администратор');
      const A = db.snmapApi, info = () => db.snmapApi ? { enabled: true, key: vaultDec(db.snmapApi.key) || '', at: db.snmapApi.at, by: db.snmapApi.by, lastUsedAt: db.snmapApi.lastUsedAt || null, lastIp: db.snmapApi.lastIp || '', orgId: user.orgId } : { enabled: false, orgId: user.orgId };
      if (m === 'GET') return send(res, 200, info());
      if (m === 'POST') { const k = crypto.randomBytes(24).toString('base64url'); db.snmapApi = { key: vaultEnc(k), hash: snHash(k).toString('hex'), at: new Date().toISOString(), by: user.id }; saveDb(); return send(res, 200, info()); }
      if (m === 'DELETE') { if (A) { db.snmapApi = null; saveDb(); } return send(res, 200, info()); }   // «delete» does not reach the database through the proxy
      return fail(res, 405, 'Метод не поддерживается');
    }
    // «Прошить модем»: the configurations of the modem (.ini of the utility of the manufacturer) — kept encrypted: they hold the command password of the modem;
    // everybody of the module reads them (to flash a modem), the manager or the administrator adds and deletes
    if (p[2] === 'cfg') {
      if (!Array.isArray(db.snmapCfg)) db.snmapCfg = [];
      const C = db.snmapCfg, cpub = x => ({ id: x.id, name: x.name, text: vaultDec(x.text) || '', at: x.at, by: x.by });
      if (m === 'GET') return send(res, 200, { list: C.map(cpub) });
      if (!HEAD(user)) return fail(res, 403, 'Конфигурации добавляет руководитель или администратор');
      if (m === 'POST' && !p[3]) {
        const b = await readJsonBody(req) || {}, name = String(b.name || '').trim().slice(0, 60), text = String(b.text || '').slice(0, 200000);
        if (!name) return fail(res, 400, 'Укажите название конфигурации'); if (!/^\s*\[[^\]]+\]/m.test(text)) return fail(res, 400, 'Это не файл конфигурации (.ini)');
        if (C.length >= 50) return fail(res, 400, 'Слишком много конфигураций');
        const old = C.find(x => x.name.toLowerCase() === name.toLowerCase()), v = { name, text: vaultEnc(text), at: new Date().toISOString(), by: user.id };
        if (old) Object.assign(old, v); else C.push({ id: newId(), ...v });
        saveDb(); return send(res, 200, { list: C.map(cpub) });
      }
      if (m === 'DELETE' && p[3]) { db.snmapCfg = C.filter(x => x.id !== p[3]); saveDb(); return send(res, 200, { list: db.snmapCfg.map(cpub) }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (m === 'POST' && !p[2]) {
      const b = await readJsonBody(req) || {}, x = { imei: num(b.imei), sn: num(b.sn), iccid: num(b.iccid), ip: num(b.ip) };
      if (x.ip && !ipOk(x.ip)) return fail(res, 400, 'IP-адрес — например 10.0.0.1');
      for (const k of Object.keys(F)) { if (!x[k]) return fail(res, 400, 'Не указан ' + F[k]); const d = dup(k, x[k]); if (d) return fail(res, 409, `${F[k]} ${x[k]} уже записан (${new Date(d.at).toLocaleDateString('ru-RU')})`); }
      if (L.length >= 100000) return fail(res, 400, 'Слишком много записей');
      const it = { id: newId(), ...x, fw: fwOf(b.fw), at: new Date().toISOString(), by: user.id }; L.push(it); saveDb(); return send(res, 200, { ok: true, item: pub(it), rev: db.rev });
    }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Запись не найдена — обновите страницу');
    if (m === 'PUT') {
      const b = await readJsonBody(req) || {}, upd = {};
      for (const k of Object.keys(F)) if (b[k] !== undefined) { const v = num(b[k]); if (!v) return fail(res, 400, F[k] + ' не может быть пустым'); if (k === 'ip' && !ipOk(v)) return fail(res, 400, 'IP-адрес — например 10.0.0.1'); const d = dup(k, v, x); if (d) return fail(res, 409, `${F[k]} ${v} уже записан в другой строке`); upd[k] = v; }
      if ('fw' in b) upd.fw = fwOf(b.fw); Object.assign(x, upd, { updatedAt: new Date().toISOString(), updatedBy: user.id }); saveDb(); return send(res, 200, { ok: true, item: pub(x), rev: db.rev });
    }
    if (m === 'DELETE') { if (!HEAD(user) && x.by !== user.id) return fail(res, 403, 'Удалить строку может тот, кто её записал, или руководитель'); db.snmap = L.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'refs') {
    if (user.sys || orgType(user) === 'requests') return fail(res, 403, 'Недоступно');
    if (!HEAD(user)) return fail(res, 403, 'Справочники ведёт руководитель или администратор');
    if (!sees(user, 'refs:list')) return fail(res, 403, 'Этот раздел для вас закрыт');
    if (!Array.isArray(db.refs)) db.refs = [];
    const R = db.refs, now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const clean = b => {
      const title = txt(b.title, 300), text = txt(b.text, 20000);
      const files = (Array.isArray(b.files) ? b.files : []).filter(f => f && db.files[f.id]).slice(0, 50).map(f => ({ id: f.id, name: db.files[f.id].name, type: db.files[f.id].type, size: db.files[f.id].size }));
      if (!title) return 'Напишите название справочника';
      if (!text && !files.length) return 'Загрузите файл или внесите текст';
      const s0 = b.scope || {}; let scope;
      if (s0.type === 'job') { const j = db.jobs[s0.jobId]; if (!j) return 'Выберите проект'; scope = { type: 'job', jobId: s0.jobId, name: `${j.title || ''}` }; }
      else if (s0.type === 'other') { const name = txt(s0.name, 200); if (!name) return 'Впишите, к чему относится справочник'; scope = { type: 'other', name }; }
      else scope = { type: 'common', name: 'Общая информация' };
      const restricted = !!b.restricted, viewers = restricted ? [...new Set((Array.isArray(b.viewers) ? b.viewers : []).filter(id => orgUsers().some(u => u.id === id && !u.sys)))] : [];
      if (restricted && !viewers.length) return 'Выберите сотрудников, которые видят справочник';
      return { title, text, files, scope, restricted, viewers };
    };
    if (m === 'POST' && !p[2]) { const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v); const x = { id: newId(), ...v, at: now, by: user.id }; R.push(x); saveDb(); return send(res, 200, { ok: true, ref: x, rev: db.rev }); }
    const x = p[2] && R.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Справочник не найден — обновите страницу');
    if (m === 'PUT') { const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v); Object.assign(x, v, { updatedAt: now, updatedBy: user.id }); saveDb(); return send(res, 200, { ok: true, ref: x, rev: db.rev }); }
    if (m === 'DELETE') { db.refs = R.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Заказы» of a transport organization: rent of special vehicles or a cargo transport — the client, the date and time, the route,
     the vehicle and the driver, the rate (hour / shift / trip / km), planned and actual quantity, the sum, the status, the payment, documents.
     Managers create and change; the accountant marks the payment; the driver starts and finishes his own orders. */
  if (p[1] === 'tor') {
    if (orgType(user) !== 'transport') return fail(res, 403, 'Заказы есть только у транспортной организации');
    if (!db.tOrders || typeof db.tOrders !== 'object') db.tOrders = {};
    const O = db.tOrders, now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const D = /^\d{4}-\d{2}-\d{2}$/, T = /^([01]\d|2[0-3]):[0-5]\d$/;
    const num = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : NaN; };
    const files = a => (Array.isArray(a) ? a : []).filter(f => f && db.files[f.id]).slice(0, 50).map(f => ({ id: f.id, name: db.files[f.id].name, type: db.files[f.id].type, size: db.files[f.id].size, at: f.at || db.files[f.id].at }));
    const total = x => { const q = x.factQty != null ? x.factQty : x.planQty; return x.sumManual != null ? x.sumManual : q != null && x.price != null ? Math.round(q * x.price * 100) / 100 : null; };
    const out = (id, x) => { x.sum = total(x); saveDb(); return send(res, 200, { ok: true, order: { id, ...x }, rev: db.rev }); };
    const log = (x, act, extra = {}) => { x.history = Array.isArray(x.history) ? x.history : []; x.history.push({ at: now, by: user.id, act, ...extra }); x.updatedAt = now; };
    const clean = (b, old = {}) => {
      const kind = ['rent', 'cargo'].includes(b.kind) ? b.kind : old.kind || 'cargo';
      const date = b.date !== undefined ? String(b.date || '') : old.date || '';
      if (!D.test(date)) return 'Укажите дату';
      const t1 = b.timeFrom !== undefined ? String(b.timeFrom || '') : old.timeFrom || '', t2 = b.timeTo !== undefined ? String(b.timeTo || '') : old.timeTo || '';
      if ((t1 && !T.test(t1)) || (t2 && !T.test(t2))) return 'Время — в формате 09:00';
      const dateTo = b.dateTo !== undefined ? (D.test(b.dateTo || '') ? b.dateTo : '') : old.dateTo || '';
      if (dateTo && dateTo < date) return 'Дата окончания раньше даты начала';
      const clientId = b.clientId !== undefined ? (b.clientId && db.counterparties[b.clientId] ? b.clientId : null) : old.clientId || null;
      const clientName = txt(b.clientName ?? old.clientName, 200);
      if (!clientId && !clientName) return 'Укажите клиента';
      const vehicleId = b.vehicleId !== undefined ? (b.vehicleId || null) : old.vehicleId || null;
      if (vehicleId && !(db.vehicles || {})[vehicleId]) return 'Транспорт не найден';
      const driverId = b.driverId !== undefined ? (b.driverId || null) : old.driverId || null;
      if (driverId && !orgUsers().some(u => u.id === driverId && !u.sys)) return 'Водитель не найден';
      const unit = ['hour', 'shift', 'trip', 'km'].includes(b.unit) ? b.unit : old.unit || (kind === 'rent' ? 'hour' : 'trip');
      const price = b.price !== undefined ? num(b.price) : old.price ?? null, planQty = b.planQty !== undefined ? num(b.planQty) : old.planQty ?? null;
      const sumManual = b.sumManual !== undefined ? num(b.sumManual) : old.sumManual ?? null;
      if ([price, planQty, sumManual].some(Number.isNaN)) return 'Цена, количество и сумма — числа';
      return { kind, date, dateTo, timeFrom: t1, timeTo: t2, clientId, clientName: clientId ? db.counterparties[clientId].name : clientName, phone: txt(b.phone ?? old.phone, 60),
        from: txt(b.from ?? old.from, 300), to: txt(b.to ?? old.to, 300), cargo: txt(b.cargo ?? old.cargo, 1000), vehicleId, driverId, unit, price, planQty, sumManual, note: txt(b.note ?? old.note, 2000) };
    };
    if (m === 'POST' && !p[2]) {
      if (!HEAD(user)) return fail(res, 403, 'Заказы создаёт руководитель или диспетчер');
      const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v);
      const id = newId(), no = Math.max(0, ...Object.values(O).map(x => x.no || 0)) + 1;
      O[id] = { no, ...v, status: v.driverId && v.vehicleId ? 'assigned' : 'new', paid: false, factQty: null, docs: [], at: now, by: user.id, history: [] };
      log(O[id], 'created');
      return out(id, O[id]);
    }
    const x = p[2] && O[p[2]];
    if (!x || !(HEAD(user) || user.role === 'accountant' || x.driverId === user.id)) return fail(res, 404, 'Заказ не найден — обновите страницу');
    if (m === 'PATCH' && p.length === 3) {
      const b = await readJsonBody(req), act = b.action, driver = x.driverId === user.id;
      if (act === 'edit') {
        if (!HEAD(user)) return fail(res, 403, 'Изменять заказ может руководитель или диспетчер');
        const v = clean(b, x); if (typeof v === 'string') return fail(res, 400, v);
        Object.assign(x, v); if (x.status === 'new' && x.driverId && x.vehicleId) x.status = 'assigned'; log(x, 'edit');
      } else if (act === 'start') {
        if (!(driver || HEAD(user))) return fail(res, 403, 'Начать может водитель заказа');
        if (!['new', 'assigned'].includes(x.status)) return fail(res, 409, 'Заказ уже выполняется или закрыт');
        x.status = 'work'; x.startAt = now; log(x, 'start');
      } else if (act === 'done') {
        if (!(driver || HEAD(user))) return fail(res, 403, 'Завершить может водитель заказа');
        if (['done', 'cancel'].includes(x.status)) return fail(res, 409, 'Заказ уже закрыт');
        const q = num(b.factQty); if (q === null || Number.isNaN(q)) return fail(res, 400, x.unit === 'km' ? 'Укажите, сколько километров' : x.unit === 'trip' ? 'Укажите, сколько рейсов' : x.unit === 'shift' ? 'Укажите, сколько смен' : 'Укажите, сколько часов');
        x.factQty = q; x.status = 'done'; x.doneAt = now; x.doneBy = user.id; x.doneNote = txt(b.note, 1000);
        x.docs = files([...(x.docs || []), ...(Array.isArray(b.files) ? b.files : [])]); log(x, 'done', { qty: q });
      } else if (act === 'cancel') {
        if (!HEAD(user)) return fail(res, 403, 'Отменить может руководитель или диспетчер');
        x.status = 'cancel'; log(x, 'cancel', { note: txt(b.note, 500) });
      } else if (act === 'reopen') {
        if (!HEAD(user)) return fail(res, 403, 'Вернуть в работу может руководитель или диспетчер');
        x.status = x.startAt ? 'work' : x.driverId && x.vehicleId ? 'assigned' : 'new'; x.doneAt = null; log(x, 'reopen');
      } else if (act === 'paid') {
        if (!(HEAD(user) || user.role === 'accountant')) return fail(res, 403, 'Оплату отмечает бухгалтер или руководитель');
        x.paid = !!b.paid; x.paidAt = x.paid ? now : null; log(x, x.paid ? 'paid' : 'unpaid');
      } else if (act === 'docs') {
        if (!(driver || HEAD(user) || user.role === 'accountant')) return fail(res, 403, 'Нет доступа');
        x.docs = files(b.files); log(x, 'docs');
      } else return fail(res, 400, 'Неизвестное действие');
      return out(p[2], x);
    }
    if (m === 'DELETE' && p.length === 3) { if (!HEAD(user)) return fail(res, 403, 'Удалить заказ может руководитель'); delete O[p[2]]; saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Путевые листы»: an employee uploads the photo of a waybill and says which work it belongs to (and the vehicle, if he likes) */
  if (p[1] === 'trips') {
    if (user.sys || orgType(user) === 'requests') return fail(res, 403, 'Недоступно');
    if (!Array.isArray(db.trips)) db.trips = [];
    const T = db.trips;
    if (m === 'POST' && !p[2]) {
      const b = await readJsonBody(req);
      const files = (Array.isArray(b.files) ? b.files : []).filter(f => f && db.files[f.id]).slice(0, 10).map(f => ({ id: f.id, name: db.files[f.id].name, type: db.files[f.id].type }));
      if (!files.length) return fail(res, 400, 'Загрузите фото путевого листа');
      const tr = orgType(user) === 'transport', j = !tr && b.jobId && db.jobs[b.jobId], to = tr && b.orderId && (db.tOrders || {})[b.orderId];
      if (tr ? !to : !j) return fail(res, 400, tr ? 'Выберите, к какому заказу относится путевой лист' : 'Выберите, к какой работе относится путевой лист');
      if (FIELD(user) && (tr ? to.driverId !== user.id : !onJob(user, j))) return fail(res, 403, tr ? 'Это не ваш заказ' : 'Это не ваша работа');
      if (b.vehicleId && !(db.vehicles || {})[b.vehicleId]) return fail(res, 400, 'Транспорт не найден');
      const x = { id: newId(), by: user.id, at: new Date().toISOString(), date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : localDate(), jobId: tr ? null : b.jobId, orderId: tr ? b.orderId : null, vehicleId: b.vehicleId || null, note: String(b.note || '').trim().slice(0, 1000), files };
      T.push(x); saveDb();
      return send(res, 200, { ok: true, trip: x, rev: db.rev });
    }
    const x = p[2] && T.find(e => e.id === p[2]);
    if (!x || !(x.by === user.id || HEAD(user))) return fail(res, 404, 'Путевой лист не найден — обновите страницу');
    if (m === 'DELETE') { db.trips = T.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Загрузить чек»: a refuelling (photo of the receipt, the vehicle) and a purchase (the work, photo, date, seller, goods with quantity and price, sum) */
  /* «Закупка у ИП» («Учётка»): the positions bought from an individual entrepreneur — the name, for which work or production,
     the quantity and the price; the accountant marks a position bought — it goes to the accounting balance of the warehouse */
  /* «Закупка расходников»: a request for consumables — what (lines from the warehouse or new), how many, by when, for which work;
     the head, the office or the accountant agree it, mark it ordered and received; the author sees his requests, they see all */
  /* «Карта» — карты в стиле «Google Мои карты»: слои, точки, линии, многоугольники, круги; каждая карта прикреплена к работе.
     Карта сохраняется целиком; «ver» не даёт затереть чужую правку (409 — в ответе последняя версия) */
  if (p[1] === 'gmaps') {
    if (orgType(user) === 'requests' || FIELD(user) || user.role === 'contractor') return fail(res, 403, 'Недоступно');
    if (!sees(user, 'gmap')) return fail(res, 403, 'Раздел «Карта» скрыт');
    const L = db.gmaps = Array.isArray(db.gmaps) ? db.gmaps : [], now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const jobOk = id => (db.jobs[id] ? String(id) : '');
    const col = v => /^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toLowerCase() : '';
    const ll = a => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite) && Math.abs(a[0]) <= 90 && Math.abs(a[1]) <= 180 ? [Math.round(a[0] * 1e7) / 1e7, Math.round(a[1] * 1e7) / 1e7] : null;
    const cleanMap = (b, o) => {
      const name = txt(b.name ?? o.name, 200); if (!name) return 'Укажите название карты';
      const jobId = jobOk(b.jobId ?? o.jobId); if (!jobId) return 'Выберите работу, к которой прикрепляется карта';
      const layers = [], ids = new Set();
      for (const l of (Array.isArray(b.layers) ? b.layers : o.layers || []).slice(0, 100)) { if (!l || typeof l !== 'object') continue;
        const id = txt(l.id, 40) || newId(); if (ids.has(id)) continue; ids.add(id);
        layers.push({ id, name: txt(l.name, 120) || 'Слой', on: l.on !== false, labels: !!l.labels, by: txt(l.by, 120), cols: (Array.isArray(l.cols) ? l.cols : []).slice(0, 40).map(c => txt(c, 120)).filter(Boolean) }); }
      if (!layers.length) layers.push({ id: newId(), name: 'Слой без названия', on: true, labels: false, by: '', cols: [] });
      const feats = [], fids = new Set(), T = ['pt', 'ln', 'pg', 'ci'];
      for (const f of (Array.isArray(b.feats) ? b.feats : o.feats || []).slice(0, 20000)) { if (!f || typeof f !== 'object' || !T.includes(f.t)) continue;
        let g;
        if (f.t === 'pt' || f.t === 'ci') g = ll(f.g); else { g = (Array.isArray(f.g) ? f.g : []).slice(0, 5000).map(ll).filter(Boolean); if (g.length < (f.t === 'pg' ? 3 : 2)) g = null; }
        if (!g) continue;
        const id = txt(f.id, 40) || newId(); if (fids.has(id)) continue; fids.add(id);
        const a = {}; if (f.a && typeof f.a === 'object') for (const [k, v] of Object.entries(f.a).slice(0, 40)) { const kk = txt(k, 120); if (kk) a[kk] = txt(v, 1000); }
        const x = { id, l: ids.has(f.l) ? f.l : layers[0].id, t: f.t, g, n: txt(f.n, 200), d: txt(f.d, 4000), c: col(f.c), asg: txt(f.asg, 80) };
        if (f.t === 'ci') { const r = Number(f.r); if (!(r > 0 && r < 2e7)) continue; x.r = Math.round(r * 10) / 10; }
        if (f.t !== 'pt') { const w = Number(f.w); x.w = w >= 1 && w <= 12 ? Math.round(w) : 3; }
        if (f.t === 'pg' || f.t === 'ci') { const op = Number(f.o); x.o = op >= 0 && op <= 1 ? Math.round(op * 100) / 100 : 0.25; }
        if (f.t === 'pt') x.i = txt(f.i, 8);
        if (Object.keys(a).length) x.a = a;
        feats.push(x); }
      const v = b.view && ll([Number(b.view.lat), Number(b.view.lng)]), z = Number(b.view && b.view.z);
      return { name, jobId, desc: txt(b.desc ?? o.desc, 4000), layers, feats, view: v && z >= 1 && z <= 20 ? { lat: v[0], lng: v[1], z: Math.round(z) } : (o.view || null) };
    };
    if (m === 'GET' && !p[2]) return send(res, 200, { list: L });
    if (m === 'POST' && !p[2]) { const b = await readJsonBody(req) || {}, c = cleanMap(b, {}); if (typeof c === 'string') return fail(res, 400, c);
      const x = { id: newId(), ...c, by: user.id, at: now, upd: now, updBy: user.id, ver: 1 }; L.push(x); saveDb(); return send(res, 200, { item: x }); }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Карта не найдена');
    /* назначить исполнителя выбранным меткам и записать их в работу карты (как «Назначить исполнителя» → «Сохранить точки в БД» в «Карте объектов») */
    if (m === 'POST' && p[3] === 'assign') {
      if (!canEdit(user)) return fail(res, 403, 'Назначать исполнителя может руководитель или администратор');
      const b = await readJsonBody(req) || {};
      if (b.ver != null && Number(b.ver) !== x.ver) return send(res, 409, { error: 'Карту только что изменил ' + (users.find(u => u.id === x.updBy)?.name || 'другой пользователь') + ' — загружена последняя версия', item: x });
      const ids = new Set((Array.isArray(b.ids) ? b.ids : []).slice(0, 5000).map(String));
      if (!ids.size) return fail(res, 400, 'Не выбрано ни одной метки');
      const targets = (x.feats || []).filter(f => f.t === 'pt' && ids.has(f.id));
      if (!targets.length) return fail(res, 400, 'Среди выбранных объектов нет меток');
      const asg = String(b.assignee || '').trim().slice(0, 80), cpId = asg.startsWith('cp:') ? asg.slice(3) : null;
      const cp = cpId && db.counterparties ? db.counterparties[cpId] : null;
      if (cpId && !cp) return fail(res, 400, 'Подрядчик не найден в контрагентах');
      const whoUser = !cp && asg ? orgUsers().find(u => u.id === asg && !u.blocked) : null;
      if (asg && !cp && !whoUser) return fail(res, 400, 'Исполнитель не найден');
      const job = db.jobs[x.jobId];
      if (!job) return fail(res, 409, 'Работа карты не найдена — выберите работу в свойствах карты');
      if (!Array.isArray(job.places)) job.places = [];
      const places = job.places, at = new Date().toISOString(), plainName = cp ? txt(cp.name, 200) : whoUser ? txt(whoUser.name, 200) : '';
      const dtP = db.dt && Array.isArray(db.dt.points) ? db.dt.points : [];
      // карта дополнительной задачи меняет исполнителя только в своей работе, но не в общей «Карте объектов» (и не в основной задаче)
      const dtGlobal = !job.parentId;
      const cpUser = cp ? (orgUsers().find(u => u.cpId === cpId && !u.blocked) || null) : null;
      const sameDoneExecutor = pl => { if (!pl || !pl.doneAt) return false;
        if (cp) return pl.doneByCp === cpId || (cpUser && pl.doneBy === cpUser.id) || (!pl.doneByCp && !pl.doneBy && pl.cpAssignee === cpId);
        return pl.doneBy === whoUser.id || (!pl.doneBy && !pl.doneByCp && pl.assignee === whoUser.id); };
      // каждому выбранному месту на карте — своё место работы: уже занятое другим выбранным пунктом не переиспользуем;
      // выполненную другим сотрудником точку не переиспользуем — для нового сотрудника создаётся новая точка, старая отметка остаётся
      const existingPlaces = places.slice(), usedPlaces = new Set();
      let added = 0, updated = 0, cleared = 0, count = 0, forDone = 0;
      for (const f of targets) {
        const fa = f.a && typeof f.a === 'object' ? f.a : {}, lat = Number(f.g[0]), lng = Number(f.g[1]);
        const attrNo = txt(fa['№'] ?? fa['Номер'] ?? '', 60);
        const dq = (attrNo ? dtP.find(p => String(p.no ?? '') === attrNo) : null) || dtP.find(p => Math.abs(Number(p.lat) - lat) < 1e-6 && Math.abs(Number(p.lng) - lng) < 1e-6);
        const dtNo = attrNo || (dq ? txt(dq.no, 60) : '');
        const matches = pred => {
          let pl = dtNo ? existingPlaces.find(pl => !usedPlaces.has(pl.id) && pred(pl) && pl.dtNo && String(pl.dtNo) === dtNo) : null;
          if (!pl) {
            const near = existingPlaces.filter(pl => !usedPlaces.has(pl.id) && pred(pl) && Math.abs(Number(pl.lat) - lat) < 1e-6 && Math.abs(Number(pl.lng) - lng) < 1e-6);
            pl = near.find(pl => txt(pl.label, 200) === txt(f.n, 200)) || near[0] || null;
          }
          return pl || null;
        };
        const findOpen = () => matches(pl => !pl.doneAt);
        const findSameDone = () => matches(pl => !!pl.doneAt && sameDoneExecutor(pl));
        const fst = String(fa['Статус'] ?? fa['статус'] ?? '').trim().toLowerCase();
        const featClosed = (/закрыт|выполнен/.test(fst) && !/не\s*закрыт|не\s*выполн/.test(fst)) || !!fa['Дата закрытия'];
        const featFresh = !!fa['Новая точка'] || /не\s*закрыт/.test(fst);
        if (asg) {
          const pl = findOpen() || findSameDone();
          const oldDone = !pl && !!matches(pl => !!pl.doneAt && !sameDoneExecutor(pl));
          const keepMark = featClosed || (oldDone && !featFresh);
          if (pl) {
            usedPlaces.add(pl.id);
            if (cp) { pl.cpAssignee = cpId; delete pl.assignee; } else { pl.assignee = whoUser.id; delete pl.cpAssignee; }
            delete pl.coAssignees; updated++;
          } else {
            const np = { id: newId(), lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, label: txt(f.n || dtNo || 'Точка', 200) };
            if (dtNo) np.dtNo = dtNo;
            const addr = txt(fa['Адрес'] ?? fa['адрес'] ?? '', 300); if (addr) np.addr = addr;
            const pt = txt(fa['Тип точки'] ?? fa['Тип'] ?? '', 100); if (pt) np.ptype = pt;
            if (cp) np.cpAssignee = cpId; else np.assignee = whoUser.id;
            places.push(np); usedPlaces.add(np.id); added++;
            if (oldDone) forDone++;
          }
          if (!keepMark) { f.asg = asg; f.a = f.a || {}; f.a['Исполнитель'] = plainName; }
          if (dq && dtGlobal) { if (cp) { dq.cpAssignee = cpId; delete dq.assignee; } else { dq.assignee = whoUser.id; delete dq.cpAssignee; } delete dq.coAssignees; dq.assignedAt = at; dq.assignedBy = user.id; }
          count++;
        } else {
          const oldDone = !!matches(pl => !!pl.doneAt && !sameDoneExecutor(pl));
          const preserve = featClosed || (oldDone && !featFresh);
          if (!preserve) {
            const pl = findOpen();
            if (pl) {
              usedPlaces.add(pl.id); if (pl.assignee || pl.cpAssignee || (pl.coAssignees || []).length) cleared++; delete pl.assignee; delete pl.cpAssignee; delete pl.coAssignees;
              if (dq && dtGlobal) { delete dq.assignee; delete dq.cpAssignee; delete dq.coAssignees; delete dq.assignedAt; delete dq.assignedBy; }
              delete f.asg; if (f.a) { delete f.a['Исполнитель']; if (!Object.keys(f.a).length) delete f.a; }
            }
          }
          count++;
        }
      }
      if (asg) { const fieldUser = cp ? orgUsers().find(u => u.cpId === cpId && !u.blocked) : whoUser; if (fieldUser && FIELD(fieldUser) && !(job.workers || []).includes(fieldUser.id)) job.workers = [...(job.workers || []), fieldUser.id]; }
      x.upd = now; x.updBy = user.id; x.ver = (x.ver || 1) + 1; saveDb();
      return send(res, 200, { ok: true, item: x, count, added, updated, cleared, forDone, jobId: job.id, jobTitle: txt(job.title, 200) });
    }
    if (m === 'PATCH' && !p[3]) { const b = await readJsonBody(req) || {};
      if (b.ver != null && Number(b.ver) !== x.ver) return send(res, 409, { error: 'Карту только что изменил ' + (users.find(u => u.id === x.updBy)?.name || 'другой пользователь') + ' — загружена последняя версия', item: x });
      const c = cleanMap(b, x); if (typeof c === 'string') return fail(res, 400, c);
      Object.assign(x, c, { upd: now, updBy: user.id, ver: (x.ver || 1) + 1 }); saveDb(); return send(res, 200, { item: x }); }
    if (m === 'DELETE' && !p[3]) { if (!(HEAD(user) || x.by === user.id)) return fail(res, 403, 'Удалить карту может её автор или руководитель');
      L.splice(L.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'preqs') {
    if (orgType(user) === 'requests' || user.role === 'contractor') return fail(res, 403, 'Недоступно');
    if (!sees(user, 'preq')) return fail(res, 403, 'Раздел «Закупка расходников» скрыт');
    const L = db.preqs = Array.isArray(db.preqs) ? db.preqs : [], now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const MAN = HEAD(user) || user.role === 'accountant', ST = ['new', 'ok', 'order', 'done', 'no', 'cancel'];
    const num = v => { const n = Number(String(v ?? '').replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
    const forOk = f => { const [k, id] = String(f || '').split(':'); return (k === 'job' && db.jobs[id]) || (k === 'order' && db.orders[id]) ? k + ':' + id : ''; };
    const vis = x => MAN || x.by === user.id;
    const clean = (b, o = {}) => {
      const lines = [];
      for (const [i, l] of (Array.isArray(b.lines) ? b.lines : o.lines || []).slice(0, 200).entries()) {
        const name = txt(l && l.name, 300), qty = num(l && l.qty); if (!name && !(qty > 0)) continue;
        if (!name) return `Строка ${i + 1}: укажите, что купить`; if (!(qty > 0) || qty > 1e9) return `Строка ${i + 1}: количество больше нуля`;
        const sid = l.stockId && db.stock[l.stockId] ? l.stockId : (Object.entries(db.stock || {}).find(([, it]) => normName(it.name) === normName(name)) || [])[0] || null;
        lines.push({ id: txt(l.id, 40) || newId(), name, qty: r3(qty), unit: txt(l.unit, 20) || (sid && db.stock[sid].unit) || 'шт', stockId: sid, note: txt(l.note, 300), got: !!l.got });
      }
      if (!lines.length) return 'Добавьте хотя бы одну позицию';
      const need = txt(b.need ?? o.need, 10);
      return { lines, urgent: !!(b.urgent ?? o.urgent), need: /^\d{4}-\d{2}-\d{2}$/.test(need) ? need : '', for: forOk(b.for ?? o.for), note: txt(b.note ?? o.note, 2000) };
    };
    const hist = (x, what) => { (x.hist = x.hist || []).push({ at: now, by: user.id, what }); if (x.hist.length > 100) x.hist.splice(0, x.hist.length - 100); };
    if (m === 'GET' && !p[2]) return send(res, 200, { list: L.filter(vis).slice(-2000), man: MAN });
    if (m === 'POST' && !p[2]) { const b = await readJsonBody(req) || {}, c = clean(b); if (typeof c === 'string') return fail(res, 400, c);
      const x = { id: newId(), no: Math.max(0, ...L.map(e => e.no || 0)) + 1, ...c, status: 'new', at: now, by: user.id, comments: [], hist: [] }; hist(x, 'создал заявку');
      L.push(x); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x || !vis(x)) return fail(res, 404, 'Заявка не найдена');
    const own = x.by === user.id;
    if (m === 'PATCH' && !p[3]) {
      if (!(MAN && x.status !== 'done') && !(own && x.status === 'new')) return fail(res, 403, own ? 'Заявку уже взяли в работу — напишите комментарий, если нужно что-то изменить' : 'Недостаточно прав');
      const b = await readJsonBody(req) || {}, c = clean(b, x); if (typeof c === 'string') return fail(res, 400, c);
      Object.assign(x, c, { upd: now, updBy: user.id }); hist(x, 'изменил заявку'); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'POST' && p[3] === 'status') {
      const b = await readJsonBody(req) || {}, st = String(b.status || ''); if (!ST.includes(st)) return fail(res, 400, 'Неизвестный статус');
      const mayAuthor = own && ((x.status === 'new' && st === 'cancel') || (x.status === 'cancel' && st === 'new'));
      if (!MAN && !mayAuthor) return fail(res, 403, 'Статус меняет руководитель, офис или бухгалтер');
      if (st === 'no' && !txt(b.reason, 500)) return fail(res, 400, 'Укажите причину отказа');
      const was = x.status; x.status = st; x.stAt = now; x.stBy = user.id;
      if (st === 'no') x.reason = txt(b.reason, 500); else delete x.reason;
      if (st === 'done') x.lines.forEach(l => { l.got = true; });
      hist(x, `статус: ${{ new: 'Новая', ok: 'Согласована', order: 'Заказана', done: 'Получена', no: 'Отклонена', cancel: 'Отменена' }[st]}${st === 'no' ? ' — ' + x.reason : ''}`);
      if (was !== st && x.by !== user.id) { x.unseen = true; }
      saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'POST' && p[3] === 'got') {   // a line is bought / received
      if (!MAN) return fail(res, 403, 'Отмечает руководитель, офис или бухгалтер');
      const b = await readJsonBody(req) || {}, l = x.lines.find(e => e.id === b.line); if (!l) return fail(res, 404, 'Позиция не найдена');
      l.got = !!b.got; hist(x, `${l.got ? 'отметил' : 'снял отметку'} «${l.name}»`); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'POST' && p[3] === 'comment') {
      const b = await readJsonBody(req) || {}, t = txt(b.text, 2000); if (!t) return fail(res, 400, 'Напишите комментарий');
      (x.comments = x.comments || []).push({ id: newId(), at: now, by: user.id, text: t }); if (x.by !== user.id) x.unseen = true;
      saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'POST' && p[3] === 'seen') { if (own && x.unseen) { delete x.unseen; saveDb(); } return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'DELETE' && !p[3]) {
      if (!(user.role === 'admin' || (own && ['new', 'cancel'].includes(x.status)))) return fail(res, 403, 'Удалить можно свою новую или отменённую заявку');
      L.splice(L.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'ipbuys') {
    if (user.sys || orgType(user) === 'requests') return fail(res, 403, 'Недоступно');
    const may = HEAD(user) || user.role === 'accountant', acc = user.role === 'admin' || user.role === 'accountant';
    if (!may) return fail(res, 403, 'Закупки у ИП ведут руководитель, офис, бухгалтер или администратор');
    const L = db.ipBuys = Array.isArray(db.ipBuys) ? db.ipBuys : [], now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const num = v => { const n = Number(String(v ?? '').replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
    const forOk = f => { const [k, id] = String(f || '').split(':'); return (k === 'job' && db.jobs[id]) || (k === 'order' && db.orders[id]) ? k + ':' + id : ''; };
    const clean = (b, o = {}) => { const name = txt(b.name ?? o.name, 300), qty = num(b.qty ?? o.qty), price = num(b.price ?? o.price), forId = forOk(b.for ?? o.for);
      if (!name) return 'Укажите наименование позиции'; if (!forId) return 'Укажите, для какой работы или производства'; if (!(qty > 0)) return 'Количество — больше нуля'; if (!(price >= 0)) return 'Стоимость — число';
      return { name, unit: txt(b.unit ?? o.unit, 20) || 'шт', qty: r3(qty), price: r2(price), for: forId, note: txt(b.note ?? o.note, 500) }; };
    const label = x => `закупке у ИП № ${x.no}`, ref = x => { const [k, id] = x.for.split(':'); return { orderId: k === 'order' ? id : (db.jobs[id] && db.jobs[id].orderId) || null }; };
    if (m === 'GET' && !p[2]) return send(res, 200, { list: L.slice(-3000) });
    if (m === 'POST' && !p[2]) { const b = await readJsonBody(req) || {}, c = clean(b); if (typeof c === 'string') return fail(res, 400, c);
      const x = { id: newId(), no: Math.max(0, ...L.map(e => e.no || 0)) + 1, ...c, status: 'new', at: now, by: user.id }; L.push(x); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Позиция не найдена');
    if (m === 'PATCH' && !p[3]) { if (x.status === 'bought') return fail(res, 409, 'Позиция уже куплена — сначала снимите отметку'); const b = await readJsonBody(req) || {}, c = clean(b, x); if (typeof c === 'string') return fail(res, 400, c);
      Object.assign(x, c, { upd: now, updBy: user.id }); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'DELETE' && !p[3]) { if (x.status === 'bought' && user.role !== 'admin') return fail(res, 409, 'Купленную позицию удаляет администратор (приход на склад отменится)');
      if (x.status === 'bought' && x.income) { const e = rollbackIncome(x.income, user); if (e) return fail(res, 409, e); }
      L.splice(L.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    if (m === 'POST' && p[3] === 'bought') { if (!acc) return fail(res, 403, 'Отмечает покупку бухгалтер или администратор'); if (x.status === 'bought') return fail(res, 409, 'Уже отмечено');
      const r = postIncome([{ name: x.name, sku: '', unit: x.unit, qty: x.qty, price: x.price }], label(x), ref(x), user, { acctOnly: true });
      Object.assign(x, { status: 'bought', boughtAt: now, boughtBy: user.id, income: r.out, stockNew: r.created }); saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'POST' && p[3] === 'unbought') { if (!acc) return fail(res, 403, 'Снимает отметку бухгалтер или администратор'); if (x.status !== 'bought') return fail(res, 409, 'Позиция не отмечена купленной');
      if (x.income) { const e = rollbackIncome(x.income, user); if (e) return fail(res, 409, e); for (const l of x.income) { const it = db.stock[l.stockId]; if (it && !(it.moves || []).length && !Number(it.qty) && !Number(it.acctQty) && /^Добавлено по закупке у ИП/.test(it.note || '')) delete db.stock[l.stockId]; } }
      Object.assign(x, { status: 'new', boughtAt: null, boughtBy: null }); delete x.income; delete x.stockNew; saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'checks') {
    if (user.sys || orgType(user) === 'requests') return fail(res, 403, 'Недоступно');
    if (!Array.isArray(db.checks)) db.checks = [];
    const C = db.checks, now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n), D = /^\d{4}-\d{2}-\d{2}$/;
    const money = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : NaN; };
    if (m === 'POST' && !p[2]) {
      const b = await readJsonBody(req), kind = b.kind === 'fuel' ? 'fuel' : b.kind === 'buy' ? 'buy' : '';
      if (!kind) return fail(res, 400, 'Выберите: заправка или покупка');
      const files = (Array.isArray(b.files) ? b.files : []).filter(f => f && db.files[f.id]).slice(0, 10).map(f => ({ id: f.id, name: db.files[f.id].name, type: db.files[f.id].type }));
      if (!files.length) return fail(res, 400, 'Загрузите фото или картинку чека');
      const date = D.test(b.date || '') ? b.date : localDate();
      const x = { id: newId(), kind, by: user.id, at: now, date, files, note: txt(b.note, 1000) };
      if (kind === 'fuel') {
        if (!b.vehicleId || !(db.vehicles || {})[b.vehicleId]) return fail(res, 400, 'Выберите, какой транспорт заправлен');
        const sum = money(b.sum), liters = money(b.liters);
        if (Number.isNaN(sum) || Number.isNaN(liters)) return fail(res, 400, 'Сумма и литры — числа');
        Object.assign(x, { vehicleId: b.vehicleId, sum, liters });
      } else {
        const job = b.jobId && db.jobs[b.jobId], work = txt(b.work, 200);
        if (!job && !work) return fail(res, 400, 'Укажите, на какой вид работ покупка');
        const seller = txt(b.seller, 300); if (!seller) return fail(res, 400, 'Укажите, у кого куплено');
        const items = [];
        for (const [i, it] of (Array.isArray(b.items) ? b.items : []).slice(0, 100).entries()) {
          const name = txt(it && it.name, 300), qty = money(it && it.qty), price = money(it && it.price);
          if (!name && qty == null && price == null) continue;
          if (!name) return fail(res, 400, `Строка ${i + 1}: что куплено`);
          if (qty == null || Number.isNaN(qty) || qty <= 0) return fail(res, 400, `Строка ${i + 1}: количество`);
          if (price == null || Number.isNaN(price)) return fail(res, 400, `Строка ${i + 1}: цена`);
          items.push({ name, qty, unit: txt(it.unit, 20), price });
        }
        if (!items.length) return fail(res, 400, 'Укажите, что куплено: наименование, количество и цену');
        const calc = Math.round(items.reduce((a, it) => a + it.qty * it.price, 0) * 100) / 100, sum = money(b.sum);
        if (Number.isNaN(sum)) return fail(res, 400, 'Сумма — число');
        Object.assign(x, { jobId: job ? b.jobId : null, work: job ? '' : work, seller, items, sum: sum == null ? calc : sum });
        // the goods of the receipt go to the warehouse (the actual and the accounting balance): a position is found by its name or made;
        // the price of the position becomes the average of what was on the books and what was bought
        if (b.toStock !== false) {
          const r = postIncome(items.map(it => ({ name: it.name, sku: '', unit: it.unit || 'шт', qty: it.qty, price: it.price })), `чеку от ${date.split('-').reverse().join('.')}, ${seller}`, { orderId: (job && job.orderId) || null }, user);
          r.out.forEach(ln => { const mv = (db.stock[ln.stockId]?.moves || []).find(v => v.id === ln.moveId); if (mv) mv.checkId = x.id; });
          x.stock = r.out.map(l => ({ stockId: l.stockId, moveId: l.moveId, qty: l.qty, ...('prevPrice' in l ? { prevPrice: l.prevPrice, prevSum: l.prevSum } : {}) })); x.stockAt = r.at; x.stockNew = r.created;
        }
      }
      C.push(x); saveDb();
      return send(res, 200, { ok: true, check: x, rev: db.rev });
    }
    const x = p[2] && C.find(e => e.id === p[2]);
    if (!x || !(x.by === user.id || HEAD(user) || user.role === 'accountant')) return fail(res, 404, 'Чек не найден — обновите страницу');
    /* отметка об оплате (возмещении) чека — как у счетов: дата, сумма, номер платёжного поручения; ставит и снимает бухгалтер или администратор */
    if (p[3] === 'pay' && !p[4]) {
      if (!(user.role === 'admin' || user.role === 'accountant')) return fail(res, 403, 'Отметить оплату может бухгалтер или администратор');
      if (m === 'POST') { const b = await readJsonBody(req) || {}, paidAt = D.test(b.paidAt || '') ? b.paidAt : localDate(), amt = money(b.amount);
        if (Number.isNaN(amt)) return fail(res, 400, 'Сумма оплаты — число');
        x.pay = { at: paidAt, amount: amt == null ? (x.sum ?? null) : amt, no: txt(b.no, 60), note: txt(b.note, 500), by: user.id, markedAt: now };
        saveDb(); return send(res, 200, { ok: true, check: x, rev: db.rev }); }
      if (m === 'DELETE') { if (!x.pay) return fail(res, 409, 'Чек не отмечен оплаченным'); delete x.pay; saveDb(); return send(res, 200, { ok: true, check: x, rev: db.rev }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (m === 'DELETE' && !(x.by === user.id || HEAD(user))) return fail(res, 403, 'Удалить чек может его автор или руководитель');
    // deleting a receipt takes its goods back from the warehouse (when they are still there)
    if (m === 'DELETE') { if (Array.isArray(x.stock) && x.stock.length) { const e = rollbackIncome(x.stock, user); if (e) return fail(res, 409, e.replace('Отменить приход нельзя', 'Удалить чек нельзя'));
        // a position this receipt made and nothing else moved is removed with it
        for (const l of x.stock) { const it = db.stock[l.stockId]; if (it && !(it.moves || []).length && !Number(it.qty) && !Number(it.acctQty) && /^Добавлено по чеку/.test(it.note || '')) delete db.stock[l.stockId]; } }
      db.checks = C.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Транспорт» (managers): a vehicle — name, number, VIN, year, mileage, note; its maintenance (date, mileage, what was done)
     and documents (work orders for repairs and so on); spare parts — number, description, link, the vehicle they fit */
  if (p[1] === 'vehicles' || p[1] === 'parts') {
    if (!HEAD(user)) return fail(res, 403, 'Транспорт ведёт руководитель или администратор');
    if (orgType(user) === 'requests') return fail(res, 403, 'Транспорт есть только в системе «Все сервисы»');
    if (!sees(user, p[1] === 'parts' ? 'transport:parts' : 'transport:cars')) return fail(res, 403, 'Этот раздел для вас закрыт');
    if (!db.vehicles || typeof db.vehicles !== 'object') db.vehicles = {};
    if (!Array.isArray(db.parts)) db.parts = [];
    const V = db.vehicles, now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const D = /^\d{4}-\d{2}-\d{2}$/, km = v => v === '' || v == null ? null : Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : NaN;
    const link = v => { const u = txt(v, 1000); return !u || /^https?:\/\/\S+$/i.test(u) ? u : null; };
    const done = (body = { ok: true }) => { saveDb(); return send(res, 200, { ...body, rev: db.rev }); };
    if (p[1] === 'parts') {
      const clean = b => {
        const number = txt(b.number, 100), name = txt(b.name, 1000), l = link(b.link);
        if (!number && !name) return 'Укажите номер или описание запчасти';
        if (l === null) return 'Ссылка должна начинаться с http:// или https://';
        if (b.vehicleId && !V[b.vehicleId]) return 'Транспорт не найден';
        return { number, name, link: l, vehicleId: b.vehicleId || null, note: txt(b.note, 500) };
      };
      if (m === 'POST' && !p[2]) { const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v); const x = { id: newId(), ...v, at: now, by: user.id }; db.parts.push(x); return done({ ok: true, part: x }); }
      const x = p[2] && db.parts.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Запчасть не найдена — обновите страницу');
      if (m === 'PUT') { const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v); Object.assign(x, v, { updatedAt: now, updatedBy: user.id }); return done({ ok: true, part: x }); }
      if (m === 'DELETE') { db.parts = db.parts.filter(e => e !== x); return done(); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    const cleanV = (b, old = {}) => {
      const name = txt(b.name ?? old.name, 200); if (!name) return 'Укажите транспорт (марка, модель)';
      const mileage = km(b.mileage ?? old.mileage); if (Number.isNaN(mileage)) return 'Пробег — число километров';
      const year = b.year === undefined ? old.year || '' : txt(b.year, 4); if (year && !/^\d{4}$/.test(year)) return 'Год выпуска — четыре цифры';
      const toEvery = km(b.toEvery ?? old.toEvery); if (Number.isNaN(toEvery)) return 'Интервал ТО — число километров';
      return { name, plate: txt(b.plate ?? old.plate, 20).toUpperCase(), vin: txt(b.vin ?? old.vin, 17).toUpperCase(), year, mileage, toEvery, driver: txt(b.driver ?? old.driver, 200), note: txt(b.note ?? old.note, 2000) };
    };
    if (m === 'POST' && !p[2]) { const v = cleanV(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v); const id = newId(); V[id] = { ...v, to: [], docs: [], at: now, by: user.id }; return done({ ok: true, vehicle: { id, ...V[id] } }); }
    const v = p[2] && V[p[2]]; if (!v) return fail(res, 404, 'Транспорт не найден — обновите страницу');
    const out = () => done({ ok: true, vehicle: { id: p[2], ...v } });
    if (m === 'PATCH' && p.length === 3) { const c = cleanV(await readJsonBody(req), v); if (typeof c === 'string') return fail(res, 400, c); Object.assign(v, c, { updatedAt: now, updatedBy: user.id }); return out(); }
    if (m === 'DELETE' && p.length === 3) { delete V[p[2]]; db.parts.forEach(x => { if (x.vehicleId === p[2]) x.vehicleId = null; }); return done(); }
    if (p[3] === 'to') {
      v.to = Array.isArray(v.to) ? v.to : [];
      if (m === 'POST' && !p[4]) {
        const b = await readJsonBody(req), date = String(b.date || ''), mileage = km(b.mileage);
        if (!D.test(date)) return fail(res, 400, 'Укажите дату ТО');
        if (mileage === null || Number.isNaN(mileage)) return fail(res, 400, 'Укажите пробег на ТО');
        v.to.push({ id: newId(), date, mileage, work: txt(b.work, 2000), cost: txt(b.cost, 30), at: now, by: user.id });
        v.to.sort((a, c) => a.date.localeCompare(c.date) || a.mileage - c.mileage);
        if (!(v.mileage >= mileage)) v.mileage = mileage;
        return out();
      }
      if (m === 'DELETE' && p[4]) { v.to = v.to.filter(x => x.id !== p[4]); return out(); }
    }
    if (p[3] === 'docs') {
      v.docs = Array.isArray(v.docs) ? v.docs : [];
      if (m === 'POST' && !p[4]) {
        const b = await readJsonBody(req), f = b.file && db.files[b.file.id];
        if (!f) return fail(res, 400, 'Выберите файл');
        v.docs.push({ id: newId(), title: txt(b.title, 200) || f.name, date: D.test(b.date || '') ? b.date : '', file: { id: b.file.id, name: f.name, type: f.type, size: f.size }, at: now, by: user.id });
        return out();
      }
      if (m === 'DELETE' && p[4]) { v.docs = v.docs.filter(x => x.id !== p[4]); return out(); }
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* the manager marks an employee: sick leave and vacation (a period), late and left early (a day and a time), absence (a day) */
  if (p[1] === 'staff-marks') {
    if (!HEAD(user)) return fail(res, 403, 'Отметки ставит руководитель или администратор');
    if (!Array.isArray(db.staffMarks)) db.staffMarks = [];
    const M = db.staffMarks, D = /^\d{4}-\d{2}-\d{2}$/, T = /^([01]\d|2[0-3]):[0-5]\d$/;
    const clean = b => {
      const type = String(b.type || '');
      if (!STAFF_MARKS.includes(type)) return 'Выберите, что отметить';
      if (!orgUsers().some(u => u.id === b.user && !u.sys)) return 'Сотрудник не найден';
      const from = String(b.from || ''), range = type === 'sick' || type === 'vacation', to = range ? String(b.to || from) : from;
      if (!D.test(from) || Number.isNaN(Date.parse(from))) return 'Укажите дату';
      if (range && (!D.test(to) || to < from)) return 'Дата окончания раньше начала';
      const time = type === 'late' || type === 'early' ? String(b.time || '') : '';
      if ((type === 'late' || type === 'early') && !T.test(time)) return type === 'late' ? 'Укажите, во сколько пришёл' : 'Укажите, во сколько ушёл';
      const tin = type === 'time' ? String(b.tin || '') : '', tout = type === 'time' ? String(b.tout || '') : '';
      if (type === 'time') {
        if (!tin && !tout) return 'Укажите, во сколько пришёл или во сколько ушёл';
        if ((tin && !T.test(tin)) || (tout && !T.test(tout))) return 'Неверное время';
        if (tin && tout && tout <= tin) return 'Время ухода раньше времени прихода';
      }
      return { user: b.user, type, from, to, time, tin, tout, note: String(b.note || '').trim().slice(0, 1000) };
    };
    if (m === 'POST' && !p[2]) {
      const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v);
      const x = { id: newId(), ...v, by: user.id, at: new Date().toISOString() }; M.push(x); saveDb();
      return send(res, 200, { ok: true, mark: x, rev: db.rev });
    }
    const x = p[2] && M.find(e => e.id === p[2]);
    if (!x) return fail(res, 404, 'Отметка не найдена — обновите страницу');
    if (m === 'PUT') { const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v); Object.assign(x, v, { updatedAt: new Date().toISOString(), updatedBy: user.id }); saveDb(); return send(res, 200, { ok: true, mark: x, rev: db.rev }); }
    if (m === 'DELETE') { db.staffMarks = M.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* the working schedule of the organization: the hours of a working day and the exceptions of the calendar */
  /* the rating of an employee for a month: 1 — отлынивал … 3 — работал нормально … 5 — вкалывал; 0 removes it */
  if (p[1] === 'staff-ratings' && m === 'PUT') {
    if (!HEAD(user)) return fail(res, 403, 'Оценки ставит руководитель или администратор');
    const b = await readJsonBody(req), score = Number(b.score), ym = String(b.ym || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return fail(res, 400, 'Укажите месяц');
    if (!orgUsers().some(u => u.id === b.user && !u.sys)) return fail(res, 400, 'Сотрудник не найден');
    if (!(Number.isInteger(score) && score >= 0 && score <= 5)) return fail(res, 400, 'Оценка — от 1 до 5');
    if (!Array.isArray(db.staffRatings)) db.staffRatings = [];
    db.staffRatings = db.staffRatings.filter(x => !(x.user === b.user && x.ym === ym));
    let x = null;
    if (score) { x = { user: b.user, ym, score, note: String(b.note || '').trim().slice(0, 500), by: user.id, at: new Date().toISOString() }; db.staffRatings.push(x); }
    saveDb(); return send(res, 200, { ok: true, rating: x, rev: db.rev });
  }
  if (p[1] === 'workcal' && m === 'PUT') {
    if (!HEAD(user)) return fail(res, 403, 'График меняет руководитель или администратор');
    const b = await readJsonBody(req), T = /^([01]\d|2[0-3]):[0-5]\d$/, D = /^\d{4}-\d{2}-\d{2}$/;
    if (!T.test(b.from || '') || !T.test(b.to || '') || b.to <= b.from) return fail(res, 400, 'Укажите начало и окончание рабочего дня');
    const dates = a => [...new Set((Array.isArray(a) ? a : []).filter(d => D.test(d)))].sort().slice(0, 400);
    const off = dates(b.off), work = dates(b.work).filter(d => !off.includes(d));
    db.workCal = { from: b.from, to: b.to, off, work }; saveDb();
    return send(res, 200, { ok: true, workCal: db.workCal, rev: db.rev });
  }
  /* «Ненормированный рабочий день»: an employee enters the date, the start and the end of his working day and a comment;
     the manager sees the entries in «Сотрудники». The end before the start means the day went past midnight. */
  if (p[1] === 'overtime') {
    if (user.sys) return fail(res, 403, 'Недоступно');
    if (!Array.isArray(db.overtime)) db.overtime = [];
    const O = db.overtime, T = /^([01]\d|2[0-3]):[0-5]\d$/;
    const clean = b => {
      const date = String(b.date || ''), from = String(b.from || ''), to = String(b.to || ''), note = String(b.note || '').trim().slice(0, 1000);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return 'Укажите дату';
      if (date > localDate(new Date(Date.now() + 864e5))) return 'Дата не может быть в будущем';
      if (!T.test(from)) return 'Укажите время начала';
      if (!T.test(to)) return 'Укажите время окончания';
      if (from === to) return 'Время начала и окончания совпадают';
      return { date, from, to, note };
    };
    if (m === 'POST' && !p[2]) {
      const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v);
      const x = { id: newId(), by: user.id, ...v, at: new Date().toISOString() };
      O.push(x); saveDb();
      return send(res, 200, { ok: true, entry: x, rev: db.rev });
    }
    const x = p[2] && O.find(e => e.id === p[2]);
    if (!x || !(x.by === user.id || HEAD(user))) return fail(res, 404, 'Запись не найдена — обновите страницу');
    if (m === 'PUT') {
      // the employee himself or a manager (the manager corrects what was entered)
      if (x.by !== user.id && !HEAD(user)) return fail(res, 403, 'Изменить запись может сотрудник или руководитель');
      const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v);
      Object.assign(x, v, { updatedAt: new Date().toISOString(), ...(x.by !== user.id ? { updatedBy: user.id } : {}) }); saveDb();
      return send(res, 200, { ok: true, entry: x, rev: db.rev });
    }
    if (m === 'DELETE') { db.overtime = O.filter(e => e !== x); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Оборудование» of a requests organization: the administrator (and a manager) adds, changes and removes */
  if (p[1] === 'req-equip') {
    if (orgType(user) !== 'requests') return fail(res, 403, 'Оборудование есть только в системе «Управление заявками»');
    if (!HEAD(user)) return fail(res, 403, 'Список оборудования ведёт администратор');
    if (!Array.isArray(db.reqEquip)) db.reqEquip = [];
    const E = db.reqEquip, now = new Date().toISOString(), txt = (v, n) => String(v ?? '').trim().slice(0, n);
    const clean = b => {
      const name = txt(b.name, 200); if (!name) return 'Напишите название оборудования';
      const invNo = txt(b.invNo, 60);
      if (invNo && E.some(e => e.invNo && e.invNo.toLowerCase() === invNo.toLowerCase() && e.id !== b._id)) return 'Такой инвентарный номер уже есть';
      if (b.system && !UPR_SYS.includes(b.system)) return 'Неизвестная система';
      const owners = [...new Set((Array.isArray(b.owners) ? b.owners : []).filter(id => orgUsers().some(u => u.id === id && !u.sys)))];
      return { name, invNo, place: txt(b.place, 200), system: b.system || '', owners, note: txt(b.note, 1000) };
    };
    if (m === 'POST' && !p[2]) { const v = clean(await readJsonBody(req)); if (typeof v === 'string') return fail(res, 400, v); const x = { id: newId(), ...v, at: now, by: user.id }; E.push(x); saveDb(); return send(res, 200, { ok: true, eq: x, rev: db.rev }); }
    const x = p[2] && E.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Оборудование не найдено — обновите страницу');
    if (m === 'PUT') { const v = clean({ ...(await readJsonBody(req)), _id: x.id }); if (typeof v === 'string') return fail(res, 400, v); Object.assign(x, v, { updatedAt: now }); saveDb(); return send(res, 200, { ok: true, eq: x, rev: db.rev }); }
    if (m === 'DELETE') { db.reqEquip = E.filter(e => e !== x); for (const r of Object.values(db.requests || {})) if (r.eqId === x.id) { r.eqName = x.name + (x.invNo ? ' (инв. ' + x.invNo + ')' : ''); r.eqId = null; } saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Инструкции» of a requests organization: everyone reads, the administrator adds and removes */
  if (p[1] === 'req-docs') {
    if (orgType(user) !== 'requests') return fail(res, 403, 'Инструкции есть только в системе «Управление заявками»');
    if (user.role !== 'admin') return fail(res, 403, 'Инструкции добавляет администратор');
    if (!Array.isArray(db.reqDocs)) db.reqDocs = [];
    if (m === 'POST' && !p[2]) {
      const b = await readJsonBody(req), title = String(b.title || '').trim().slice(0, 200), f = b.file && db.files[b.file.id];
      if (!title) return fail(res, 400, 'Напишите название');
      if (!f) return fail(res, 400, 'Выберите файл');
      const d = { id: newId(), title, file: { id: b.file.id, name: f.name, type: f.type, size: f.size }, at: new Date().toISOString(), by: user.id };
      db.reqDocs.push(d); saveDb();
      return send(res, 200, { ok: true, doc: d, rev: db.rev });
    }
    if (m === 'DELETE' && p[2]) { db.reqDocs = db.reqDocs.filter(d => d.id !== p[2]); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* settings of a requests organization (the administrator): the contract for the reports, the time zone, Telegram, the key of the devices */
  if (p[1] === 'req-cfg') {
    if (orgType(user) !== 'requests' || user.role !== 'admin') return fail(res, 403, 'Настройки меняет администратор');
    if (m === 'GET') return send(res, 200, reqCfgOf());
    if (m === 'PUT') {
      const b = await readJsonBody(req), c = reqCfgOf(), money = v => /^\d{1,9}([.,]\d{1,2})?$/.test(String(v ?? '').trim()) ? String(v).trim().replace(',', '.') : null;
      if (b.contract) {
        const k = b.contract, prices = {};
        for (const s of UPR_SYS) { const v = money(k.prices && k.prices[s]); if (v === null) return fail(res, 400, 'Цена за день: число, например 365.28'); prices[s] = v; }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(k.date || '')) return fail(res, 400, 'Укажите дату контракта');
        const vat = Number(k.vat); if (!(vat >= 0 && vat <= 100)) return fail(res, 400, 'Ставка НДС от 0 до 100');
        const prev = k.prevTotal === '' || k.prevTotal == null ? '' : money(k.prevTotal); if (prev === null) return fail(res, 400, 'Оказано до периода: число или пусто');
        c.contract = { no: String(k.no || '').trim().slice(0, 60), date: k.date, prices, vat, prevTotal: prev };
      }
      if (b.tz !== undefined) { try { new Intl.DateTimeFormat('ru', { timeZone: String(b.tz) }); c.tz = String(b.tz); } catch { return fail(res, 400, 'Неизвестный часовой пояс'); } }
      if (b.tg) c.tg = { token: b.tg.token === undefined ? (c.tg.token || '') : String(b.tg.token).trim().slice(0, 100), chat: String(b.tg.chat || '').trim().slice(0, 40), prefix: String(b.tg.prefix || '').trim().slice(0, 60) };
      if (b.newDevToken) c.devToken = require('node:crypto').randomBytes(18).toString('base64url');
      db.reqCfg = c; saveDb();
      return send(res, 200, { ok: true, cfg: c, rev: db.rev });
    }
    if (m === 'POST' && p[2] === 'tg-test') { if (!reqCfgOf().tg.token || !reqCfgOf().tg.chat) return fail(res, 400, 'Укажите токен бота и чат'); reqNotify('Проверка уведомлений: связь с системой заявок работает.'); return send(res, 200, { ok: true }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Отчётная документация»: 7 Word documents for a month — the requests created in the month and the replaced equipment */
  if (p[1] === 'req-report' && m === 'POST') {
    if (orgType(user) !== 'requests' || user.role !== 'admin') return fail(res, 403, 'Отчёты формирует администратор');
    const b = await readJsonBody(req), c = reqCfgOf(), tz = c.tz;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(b.period || '')) return fail(res, 400, 'Выберите отчётный месяц');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.docDate || '') || Number.isNaN(Date.parse(b.docDate))) return fail(res, 400, 'Укажите дату документов');
    const [y, mo] = b.period.split('-').map(Number), skipped = [];
    const tickets = [], repl = [];
    for (const r of Object.values(db.requests || {})) {
      if (r.status === 'cancel') continue;
      if (!UPR_SYS.includes(r.system)) { skipped.push(r.no); continue; }
      const closed = ['done', 'reject'].includes(r.status) && r.doneAt ? UPR.localStamp(r.doneAt, tz) : null;
      const eq = (r.repl || []).map(x => x.equipment);
      tickets.push({ number: r.no, system: r.system, description: (r.text || r.title || '').trim(), created: UPR.localStamp(r.at, tz), closed, answer: r.doneNote || '', equipment: eq.join('; '), overdue: !!(r.due && (closed ? closed.slice(0, 10) : UPR.localStamp(new Date().toISOString(), tz).slice(0, 10)) > r.due) });
      for (const x of r.repl || []) repl.push({ date: closed ? closed.slice(0, 10) : UPR.localStamp(r.doneAt || r.at, tz).slice(0, 10), system: r.system, category: x.category, equipment: x.equipment, ticket: r.no, newSerial: x.newSerial, oldSerial: x.oldSerial });
    }
    let out;
    try {
      out = UPR.generate({ year: y, month: mo, docDate: b.docDate, contractNo: c.contract.no, contractDate: c.contract.date, prices: c.contract.prices, vat: c.contract.vat,
        prevTotal: c.contract.prevTotal, penalty: '0', letterNo: String(b.letterNo || '').trim().slice(0, 40) || '___/' + String(y).slice(2) }, tickets, repl);
    } catch (e) { console.error('Отчёт:', e); return fail(res, 500, 'Не удалось сформировать документы: ' + e.message); }
    const inPeriod = skipped.filter(no => { const r = Object.values(db.requests).find(x => x.no === no); return r && UPR.localStamp(r.at, tz).slice(0, 7) === b.period; });
    if (inPeriod.length) out.warnings.unshift(`Без системы, не вошли в отчёт: заявки № ${inPeriod.join(', ')}`);
    const name = `Отчетная документация ${b.period}.zip`, key = require('node:crypto').randomBytes(12).toString('base64url');
    // the archive waits 15 minutes for its download by a plain link (the browser keeps the file name)
    const now = Date.now(); for (const [k, v] of REPORTS) if (v.until < now) REPORTS.delete(k);
    REPORTS.set(key, { buf: out.zip, name, user: user.id, until: now + 15 * 60e3 });
    return send(res, 200, { ok: true, url: `/api/req-report/${key}`, name, warnings: out.warnings, totals: out.totals, files: out.files.map(f => f.name) });
  }
  if (p[1] === 'req-report' && m === 'GET' && p[2]) {
    const x = REPORTS.get(p[2]);
    if (!x || x.user !== user.id || x.until < Date.now()) return fail(res, 404, 'Документы устарели — сформируйте заново');
    return send(res, 200, x.buf, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="report.zip"; filename*=UTF-8''${encodeURIComponent(x.name)}` });
  }
  /* «Мои задачи»: a personal to-do list — each administrator sees and changes only his own notes */
  /* «Мои задачи»: personal tasks («task»), notes with drawings and pictures («memo») and shared tasks («shared»):
     a shared task is seen by the users chosen by its author; they can write comments */
  /* «Мой календарь»: the own entries of a user — a date, a time (from–to, may be empty), what, a comment; nobody else sees them */
  if (p[1] === 'cal') {
    if (!db.cal || typeof db.cal !== 'object') db.cal = {};
    const L = Array.isArray(db.cal[user.id]) ? db.cal[user.id] : (db.cal[user.id] = []);
    const t = (v, n) => String(v ?? '').trim().slice(0, n), tm = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : '';
    const clean = b => { const v = { date: /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? String(b.date) : '', time: tm(b.time), timeTo: tm(b.timeTo), title: t(b.title, 300), comment: t(b.comment, 5000), done: !!b.done };
      if (!v.date) return 'Укажите дату'; if (!v.title && !v.comment) return 'Напишите, что запланировано, или комментарий'; if (v.timeTo && v.time && v.timeTo < v.time) return 'Время окончания раньше начала'; return v; };
    const out = () => { saveDb(); return send(res, 200, { list: L }); };
    if (m === 'GET' && !p[2]) return send(res, 200, { list: L });
    if (m === 'POST' && !p[2]) { if (L.length >= 5000) return fail(res, 400, 'Слишком много записей'); const v = clean(await readJsonBody(req) || {}); if (typeof v === 'string') return fail(res, 400, v); L.push({ id: newId(), ...v, at: new Date().toISOString() }); return out(); }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Запись не найдена — обновите страницу');
    if (m === 'PUT') { const v = clean({ ...x, ...(await readJsonBody(req) || {}) }); if (typeof v === 'string') return fail(res, 400, v); Object.assign(x, v, { editedAt: new Date().toISOString() }); return out(); }
    if (m === 'DELETE') { db.cal[user.id] = L.filter(e => e !== x); saveDb(); return send(res, 200, { list: db.cal[user.id] }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'notes') {
    if (!Array.isArray(db.notes)) db.notes = [];
    const N = db.notes;
    // a shared task is seen by its author, the chosen users and its executor; an employee (field staff) sees only the tasks assigned to him
    const sees = n => FIELD(user) ? n.type === 'shared' && n.assignee === user.id : n.by === user.id || (n.type === 'shared' && ((n.share || []).includes(user.id) || n.assignee === user.id));
    const okAssignee = id => !!id && orgUsers().some(u => u.id === id && !u.sys && !u.blocked);
    const dueOk = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '';
    const cleanFiles = a => (Array.isArray(a) ? a : []).filter(f => f && db.files[f.id]).slice(0, 30).map(f => ({ id: f.id, name: String(f.name || db.files[f.id].name).slice(0, 200), type: db.files[f.id].type, at: db.files[f.id].at }));
    const cleanShare = a => [...new Set((Array.isArray(a) ? a : []).filter(id => id !== user.id && orgUsers().some(u => u.id === id && !FIELD(u) && !u.sys)))].slice(0, 50);
    if (m === 'GET' && !p[2]) return send(res, 200, N.filter(sees));
    if (m === 'POST' && !p[2]) {
      if (FIELD(user)) return fail(res, 403, 'Создавать задачи сотрудник не может');
      const b = await readJsonBody(req), text = String(b.text || '').trim().slice(0, 4000), type = ['task', 'memo', 'shared'].includes(b.type) ? b.type : 'task';
      if (!text && !(b.files || []).length) return fail(res, 400, 'Напишите текст');
      if (b.assignee && !okAssignee(b.assignee)) return fail(res, 400, 'Исполнитель не найден');
      if (type === 'shared' && !cleanShare(b.share).length && !b.assignee) return fail(res, 400, 'Выберите исполнителя или тех, кто увидит общую задачу');
      const n = { id: newId(), type, text, done: false, urgent: !!b.urgent, at: new Date().toISOString(), by: user.id, files: cleanFiles(b.files) };
      if (type === 'shared') { n.share = cleanShare(b.share); n.comments = []; n.assignee = b.assignee || null; n.due = dueOk(b.due); }
      if (n.urgent) n.urgentAt = n.at;
      N.unshift(n); saveDb();
      return send(res, 200, { ok: true, note: n, rev: db.rev });
    }
    const n = p[2] && N.find(x => x.id === p[2] && sees(x));
    if (!n) return fail(res, 404, 'Задача не найдена — обновите страницу');
    const own = n.by === user.id;
    // comments on a shared task: everyone who sees it
    if (p[3] === 'comments') {
      n.comments = Array.isArray(n.comments) ? n.comments : [];
      if (m === 'POST') { const b = await readJsonBody(req), t = String(b.text || '').trim().slice(0, 2000); if (!t) return fail(res, 400, 'Пустой комментарий');
        const c = { id: newId(), by: user.id, at: new Date().toISOString(), text: t }; n.comments.push(c); saveDb(); return send(res, 200, { ok: true, note: n, rev: db.rev }); }
      if (m === 'DELETE' && p[4]) { const c = n.comments.find(x => x.id === p[4]); if (!c) return fail(res, 404, 'Комментарий не найден'); if (c.by !== user.id && !own) return fail(res, 403, 'Удалить можно только свой комментарий');
        n.comments = n.comments.filter(x => x !== c); saveDb(); return send(res, 200, { ok: true, note: n, rev: db.rev }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (m === 'PATCH') {
      const b = await readJsonBody(req);
      // participants of a shared task may tick it done; everything else is for its author
      if (!own && Object.keys(b).some(k => k !== 'done')) return fail(res, 403, 'Изменить общую задачу может её автор');
      if (b.text !== undefined) { const t = String(b.text).trim().slice(0, 4000); if (!t && !(n.files || []).length) return fail(res, 400, 'Напишите текст'); n.text = t; n.editedAt = new Date().toISOString(); }
      // urgent: the task goes to the top of the list and is shown in red
      if (b.urgent !== undefined) { n.urgent = !!b.urgent; n.urgentAt = n.urgent ? new Date().toISOString() : null; }
      if (b.files !== undefined) n.files = cleanFiles(b.files);
      if (b.assignee !== undefined && n.type === 'shared') { if (b.assignee && !okAssignee(b.assignee)) return fail(res, 400, 'Исполнитель не найден'); n.assignee = b.assignee || null; }
      if (b.due !== undefined && n.type === 'shared') n.due = dueOk(b.due);
      if (b.share !== undefined && n.type === 'shared') { const sh = cleanShare(b.share); if (!sh.length && !n.assignee) return fail(res, 400, 'Выберите исполнителя или тех, кто увидит общую задачу'); n.share = sh; }
      if (b.done !== undefined) { n.done = !!b.done; n.doneAt = n.done ? new Date().toISOString() : null; n.doneBy = n.done ? user.id : null; }
      saveDb();
      return send(res, 200, { ok: true, note: n, rev: db.rev });
    }
    if (m === 'DELETE') { if (!own) return fail(res, 403, 'Удалить общую задачу может её автор'); N.splice(N.indexOf(n), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'password' && m === 'POST') {
    const { current = '', next = '' } = await readJsonBody(req);
    if (!checkPassword(user, String(current))) return fail(res, 400, 'Текущий пароль указан неверно');
    if (String(next).length < 8) return fail(res, 400, 'Новый пароль должен быть не короче 8 символов');
    Object.assign(user, hashPassword(String(next)), { ver: (user.ver || 0) + 1 });
    saveUsers();
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, makeSession(user), SESSION_DAYS * 86400) });
  }

  /* accounting balances from a 1C export: rows are matched by article, then by name */
  /* «Карта объектов»: objects with coordinates from a spreadsheet; which of them stand on the MKAD, the TTK or an overpass
     is worked out in the browser from OpenStreetMap and stored here, so everybody sees the same result */
  if (p[1] === 'dt') {
    if (m === 'GET') return send(res, 200, db.dt || { points: [] });
    if (m === 'PUT') {
      if (!canEdit(user)) return fail(res, 403, 'Загружать точки может менеджер или администратор');
      const b = await readJsonBody(req);
      const CATS = ['mkad', 'ttk', 'bridge', 'other', 'check'];
      if (!Array.isArray(b.points) || b.points.length > 50000) return fail(res, 400, 'Нет точек или их слишком много');
      const points = b.points.map(x => ({
        no: String(x.no ?? '').trim().slice(0, 60), lat: Number(x.lat), lng: Number(x.lng),
        cats: (Array.isArray(x.cats) ? x.cats : []).filter(c => CATS.includes(c)),
        road: String(x.road || '').slice(0, 200), bridge: String(x.bridge || '').slice(0, 200), other: String(x.other || '').slice(0, 300),
        dist: x.dist != null && x.dist !== '' && Number.isFinite(Number(x.dist)) ? Math.round(Number(x.dist) * 10) / 10 : null, note: String(x.note || '').slice(0, 300),
        ...(x.checkedAt ? { checkedAt: String(x.checkedAt).slice(0, 40), checkedBy: String(x.checkedBy || '').slice(0, 40), checkedWas: String(x.checkedWas || '').slice(0, 40) } : {}),
        ...(x.addedAt ? { addedAt: String(x.addedAt).slice(0, 40), addedBy: String(x.addedBy || '').slice(0, 40) } : {}),
        ...(x.assignee ? { assignee: String(x.assignee).slice(0, 40), assignedAt: String(x.assignedAt || '').slice(0, 40), assignedBy: String(x.assignedBy || '').slice(0, 40) } : {}),
      })).filter(x => Number.isFinite(x.lat) && Number.isFinite(x.lng) && Math.abs(x.lat) <= 90 && Math.abs(x.lng) <= 180);
      if (!points.length) return fail(res, 400, 'Не нашлось ни одной точки с координатами');
      // a new file of the same objects keeps who they were assigned to
      const prev = new Map(((db.dt && db.dt.points) || []).filter(x => x.assignee || x.cpAssignee || (x.coAssignees || []).length).map(x => [x.no, x]));
      points.forEach(x => { const o = prev.get(x.no); if (!o) return; if (!x.assignee && o.assignee) Object.assign(x, { assignee: o.assignee, assignedAt: o.assignedAt, assignedBy: o.assignedBy });
        if (!x.cpAssignee && o.cpAssignee) x.cpAssignee = o.cpAssignee; if ((o.coAssignees || []).length && !x.coAssignees) x.coAssignees = o.coAssignees.slice(); });
      // the comments of the points stay (they are kept on the server only, the file does not bring them)
      const pc = new Map(((db.dt && db.dt.points) || []).filter(x => (x.comments || []).length).map(x => [x.no, x.comments]));
      points.forEach(x => { if (pc.has(x.no)) x.comments = pc.get(x.no); });
      db.dt = { points, file: String(b.file || '').slice(0, 200), at: new Date().toISOString(), by: user.id,
        classifiedAt: b.classifiedAt || null, radius: b.radius || null, source: String(b.source || '').slice(0, 200) };
      saveDb();
      return send(res, 200, { ok: true, count: points.length, rev: db.rev });
    }
    /* the answer for a point marked «проверить»: what it really stands on */
    if (m === 'PATCH' && p[2] === 'point') {
      if (!canEdit(user)) return fail(res, 403, 'Отмечать проверку может администратор');
      const b = await readJsonBody(req), P = db.dt && db.dt.points, i = Number(b.i);
      if (!P || !Number.isInteger(i) || !P[i] || P[i].no !== String(b.no ?? '')) return fail(res, 409, 'Точка не найдена — обновите страницу');
      const cats = (Array.isArray(b.cats) ? b.cats : []).filter(c => ['mkad', 'ttk', 'bridge', 'other'].includes(c));
      const pt = P[i];
      if (cats.includes('other') && !String(b.other || '').trim()) return fail(res, 400, 'Укажите, что именно «другое»');
      if (!pt.checkedAt) pt.checkedWas = (pt.cats || []).join(',');
      pt.cats = cats.includes('other') ? ['other'] : [...new Set(cats)]; pt.other = cats.includes('other') ? String(b.other).trim().slice(0, 300) : '';
      pt.checkedAt = new Date().toISOString(); pt.checkedBy = user.id;
      saveDb();
      return send(res, 200, { ok: true, point: pt, rev: db.rev });
    }
    /* assign (or clear) the executor of many points at once */
    if (m === 'PATCH' && p[2] === 'assign') {
      if (!canEdit(user)) return fail(res, 403, 'Назначать исполнителя может администратор');
      const b = await readJsonBody(req), P = db.dt && db.dt.points;
      if (!P) return fail(res, 409, 'Точек нет');
      // «cp:<id>» — a contractor of «Контрагенты»; a user tied to that counterparty (a contractor user) gets the points too
      const cpId = String(b.assignee || '').startsWith('cp:') ? String(b.assignee).slice(3) : null, cp = cpId && db.counterparties[cpId];
      if (cpId && !cp) return fail(res, 400, 'Подрядчик не найден в контрагентах');
      const who = cp ? orgUsers().find(u => u.cpId === cpId && !u.blocked) || null : b.assignee ? orgUsers().find(u => u.id === b.assignee && !u.blocked) : null;
      if (b.assignee && !cp && !who) return fail(res, 400, 'Исполнитель не найден');
      const nos = new Set((Array.isArray(b.nos) ? b.nos : []).map(String));
      if (!nos.size) return fail(res, 400, 'Не выделено ни одной точки');
      const at = new Date().toISOString(); let n = 0;
      // more executors of a point (employees): «more» — their ids; the main one stays in «assignee»
      const more = [...new Set((Array.isArray(b.more) ? b.more : []).map(String))].filter(id => id !== (who && who.id) && orgUsers().some(u => u.id === id && !u.blocked && !u.sys)).slice(0, 20);
      const put = x => { if (cp) x.cpAssignee = cpId; else delete x.cpAssignee; if (who) x.assignee = who.id; else delete x.assignee; if (more.length && (who || cp)) x.coAssignees = more; else delete x.coAssignees; };
      for (const x of P) if (nos.has(x.no)) {
        put(x); if (who || cp) Object.assign(x, { assignedAt: at, assignedBy: user.id }); else { delete x.assignedAt; delete x.assignedBy; }
        n++;
      }
      // the same points already written into works get the same executor. Clearing — in every work; assigning — only in the work chosen
      // on the map (jobId), otherwise in the newest open work with that point: a point that moved to another work must not stay
      // with the executor in the old one too (it was counted twice in «Назначенных работах»)
      const jid = b.jobId && db.jobs[String(b.jobId)] ? String(b.jobId) : null, JS = Object.entries(db.jobs);
      const owner = new Map();
      if (who || cp) for (const [id, j] of JS) { if (jid ? id !== jid : j.status === 'done') continue;
        for (const pl of j.places || []) if (pl.dtNo && nos.has(pl.dtNo) && !pl.doneAt) { const o = owner.get(pl.dtNo); if (!o || (db.jobs[o].createdAt || '') <= (j.createdAt || '')) owner.set(pl.dtNo, id); } }
      let inJobs = 0, doneMoved = 0;
      for (const [id, j] of JS) for (const pl of j.places || []) if (pl.dtNo && nos.has(pl.dtNo)) {
        if (pl.doneAt) {
          // смена исполнителя на карте для уже выполненных точек: выполнение переводится на выбранного (только администратор)
          if ((who || cp) && HEAD(user) && (!jid || jid === id)) { if (transferPlaceExecutor(j, id, pl, cpId, who, user, at)) doneMoved++; }
          continue;
        }
        if (who || cp) { if (owner.get(pl.dtNo) !== id) { if (!jid && j.status !== 'done' && (pl.cpAssignee || pl.assignee || (pl.coAssignees || []).length)) { delete pl.cpAssignee; delete pl.assignee; delete pl.coAssignees; } continue; } }
        put(pl); for (const u of [who, ...more.map(id => orgUsers().find(x => x.id === id))].filter(Boolean)) if (!(j.workers || []).includes(u.id) && FIELD(u)) j.workers = [...(j.workers || []), u.id];
        inJobs++;
      }
      saveDb();
      return send(res, 200, { ok: true, count: n, inJobs, done: doneMoved, rev: db.rev, linked: who ? who.id : null });
    }
    /* «Убрать из закрытых» (только администратор): с выбранных точек карты снимается выполнение во всех работах,
       где они закрыты (или только в выбранной работе b.jobId); фото, комментарий и отметка закрытия удаляются, точки снова в работе */
    if (m === 'POST' && p[2] === 'unclose') {
      if (user.role !== 'admin') return fail(res, 403, 'Убирать точки из закрытых может только администратор');
      const b = await readJsonBody(req) || {}, nos = new Set((Array.isArray(b.nos) ? b.nos : []).map(String).filter(Boolean));
      if (!nos.size) return fail(res, 400, 'Не выбрано ни одной точки');
      const scopeJob = b.jobId ? db.jobs[String(b.jobId)] : null;
      if (b.jobId && !scopeJob) return fail(res, 400, 'Работа для снятия выполнения не найдена');
      let cleared = 0, jobs = 0; const pts = new Set();
      for (const [jid, j] of Object.entries(db.jobs || {})) { if (scopeJob && jid !== String(b.jobId)) continue; let touched = false;
        for (const pl of j.places || []) if (pl.dtNo && nos.has(String(pl.dtNo)) && pl.doneAt) { clearPlaceDone(j, pl, user); cleared++; pts.add(String(pl.dtNo)); touched = true; }
        if (touched) jobs++;
      }
      if (cleared) saveDb();
      return send(res, 200, { ok: true, cleared, points: pts.size, jobs, rev: db.rev });
    }
    /* own marks: a name and a colour; deleting one removes it from the points */
    if (p[2] === 'needs') {
      if (!canEdit(user)) return fail(res, 403, 'Создавать пометки может администратор или руководитель');
      db.meta.dtNeeds = Array.isArray(db.meta.dtNeeds) ? db.meta.dtNeeds : [];
      if (m === 'POST' && !p[3]) {
        const b = await readJsonBody(req), name = String(b.name || '').trim().slice(0, 60), color = HEX(b.color);
        if (!name) return fail(res, 400, 'Укажите название пометки');
        if (!color) return fail(res, 400, 'Выберите цвет');
        if (db.meta.dtNeeds.some(x => x.name.toLowerCase() === name.toLowerCase())) return fail(res, 409, 'Такая пометка уже есть');
        const n = { id: 'c_' + newId().replace(/[^A-Za-z0-9]/g, '').slice(0, 10), name, color, at: new Date().toISOString(), by: user.id };
        db.meta.dtNeeds.push(n); saveDb();
        return send(res, 200, { ok: true, need: n, rev: db.rev });
      }
      const n = p[3] && db.meta.dtNeeds.find(x => x.id === p[3]);
      if (!n) return fail(res, 404, 'Пометка не найдена');
      if (m === 'PATCH') {
        const b = await readJsonBody(req);
        if (b.name !== undefined) { const nm = String(b.name).trim().slice(0, 60); if (!nm) return fail(res, 400, 'Укажите название пометки'); n.name = nm; }
        if (b.color !== undefined) { const c = HEX(b.color); if (!c) return fail(res, 400, 'Выберите цвет'); n.color = c; }
        saveDb(); return send(res, 200, { ok: true, need: n, rev: db.rev });
      }
      if (m === 'DELETE') {
        db.meta.dtNeeds = db.meta.dtNeeds.filter(x => x.id !== n.id); let k = 0;
        for (const x of (db.dt && db.dt.points) || []) if (x.need === n.id) { delete x.need; delete x.needAt; delete x.needBy; k++; }
        for (const j of Object.values(db.jobs)) for (const pl of j.places || []) if (pl.need === n.id) delete pl.need;
        saveDb(); return send(res, 200, { ok: true, cleared: k, rev: db.rev });
      }
      return fail(res, 405, 'Метод не поддерживается');
    }
    /* «Тип точки» for the chosen points (and the same points in works) */
    if (m === 'PATCH' && p[2] === 'ptype') {
      if (!canEdit(user)) return fail(res, 403, 'Тип точки задаёт руководитель или администратор');
      const b = await readJsonBody(req) || {}, P = db.dt && db.dt.points; if (!P) return fail(res, 409, 'Точек нет');
      const v = String(b.ptype || '').trim().slice(0, 100), nos = new Set((Array.isArray(b.nos) ? b.nos : []).map(String)); if (!nos.size) return fail(res, 400, 'Не выбрано ни одной точки');
      let n = 0; for (const x of P) if (nos.has(x.no)) { x.ptype = v; n++; }
      for (const j of Object.values(db.jobs)) for (const pl of j.places || []) if (pl.dtNo && nos.has(pl.dtNo)) pl.ptype = v;
      saveDb(); return send(res, 200, { ok: true, count: n, rev: db.rev });
    }
    /* a mark about what the work at a point needs: special vehicles or own fencing; goes to the same points in works */
    if (m === 'PATCH' && p[2] === 'need') {
      if (!canEdit(user)) return fail(res, 403, 'Ставить пометки может администратор или руководитель');
      const b = await readJsonBody(req), P = db.dt && db.dt.points;
      if (!P) return fail(res, 409, 'Точек нет');
      const need = String(b.need || '');
      if (need && !isNeed(need)) return fail(res, 400, 'Неизвестная пометка');
      const nos = new Set((Array.isArray(b.nos) ? b.nos : []).map(String));
      if (!nos.size) return fail(res, 400, 'Не выбрано ни одной точки');
      const at = new Date().toISOString(); let n = 0;
      for (const x of P) if (nos.has(x.no)) { if (need) Object.assign(x, { need, needAt: at, needBy: user.id }); else { delete x.need; delete x.needAt; delete x.needBy; } n++; }
      for (const j of Object.values(db.jobs)) for (const pl of j.places || []) if (pl.dtNo && nos.has(pl.dtNo)) { if (need) pl.need = need; else delete pl.need; }
      saveDb();
      return send(res, 200, { ok: true, count: n, rev: db.rev });
    }
    /* a point added by hand on the map, and removing a point */
    /* a point changed (the number, the coordinates — moved on the map, the road, the type): the works keep their copy of it in step */
    if (m === 'PATCH' && p[2] === 'edit') {
      if (!canEdit(user)) return fail(res, 403, 'Изменять точки может руководитель или администратор');
      const b = await readJsonBody(req) || {}, pt = db.dt && (db.dt.points || []).find(x => x.no === String(b.no || ''));
      if (!pt) return fail(res, 404, 'Точка не найдена — обновите страницу');
      const oldNo = pt.no, nn = b.newNo !== undefined ? String(b.newNo).trim().slice(0, 60) : oldNo;
      if (!nn) return fail(res, 400, 'Укажите номер объекта');
      if (nn !== oldNo && db.dt.points.some(x => x.no === nn)) return fail(res, 409, `Объект ${nn} уже есть на карте`);
      const lat = b.lat !== undefined ? Number(b.lat) : pt.lat, lng = b.lng !== undefined ? Number(b.lng) : pt.lng;
      if (!(Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng))) return fail(res, 400, 'Неверные координаты');
      pt.no = nn; pt.lat = Math.round(lat * 1e6) / 1e6; pt.lng = Math.round(lng * 1e6) / 1e6;
      if (b.road !== undefined) pt.road = String(b.road || '').trim().slice(0, 200);
      if (b.ptype !== undefined) pt.ptype = String(b.ptype || '').trim().slice(0, 100);   // «Тип точки» — a free name (шкаф, опора, камера…)
      if (b.cats !== undefined) { const cats = (Array.isArray(b.cats) ? b.cats : []).filter(c => ['mkad', 'ttk', 'bridge', 'other'].includes(c));
        if (cats.includes('other') && !String(b.other || '').trim()) return fail(res, 400, 'Укажите, что именно «другое»');
        pt.cats = cats.includes('other') ? ['other'] : cats; pt.other = cats.includes('other') ? String(b.other).trim().slice(0, 300) : ''; pt.dist = null; delete pt.checkedAt; delete pt.checkedBy; delete pt.checkedWas; }
      pt.editedAt = new Date().toISOString(); pt.editedBy = user.id;
      let jobsN = 0;
      for (const j of Object.values(db.jobs || {})) { let ch = false; for (const pl of j.places || []) if (pl.dtNo === oldNo) { pl.dtNo = pt.no; pl.lat = pt.lat; pl.lng = pt.lng; pl.road = pt.road || ''; pl.cats = (pt.cats || []).slice(); pl.ptype = pt.ptype || ''; if (String(pl.label || '').startsWith(oldNo)) pl.label = pt.no + String(pl.label).slice(oldNo.length); ch = true; }
        if (ch) { jobsN++; j.updatedAt = pt.editedAt; } }
      saveDb(); return send(res, 200, { ok: true, i: db.dt.points.indexOf(pt), point: pt, jobs: jobsN, rev: db.rev });
    }
    /* the comments of a point: anybody who sees the map writes; the author or a manager deletes */
    if (p[2] === 'comment') {
      const b = await readJsonBody(req) || {}, pt = db.dt && (db.dt.points || []).find(x => x.no === String(b.no || ''));
      if (!pt) return fail(res, 404, 'Точка не найдена — обновите страницу');
      pt.comments = Array.isArray(pt.comments) ? pt.comments : [];
      if (m === 'POST') { const text = String(b.text || '').trim().slice(0, 2000); if (!text) return fail(res, 400, 'Напишите комментарий'); if (pt.comments.length >= 500) return fail(res, 400, 'Слишком много комментариев');
        pt.comments.push({ id: newId(), text, by: user.id, at: new Date().toISOString() }); saveDb(); return send(res, 200, { ok: true, comments: pt.comments, rev: db.rev }); }
      if (m === 'DELETE') { const c = pt.comments.find(x => x.id === b.id); if (!c) return fail(res, 404, 'Комментарий не найден');
        if (c.by !== user.id && !canEdit(user)) return fail(res, 403, 'Удалить может автор или руководитель');
        pt.comments = pt.comments.filter(x => x !== c); saveDb(); return send(res, 200, { ok: true, comments: pt.comments, rev: db.rev }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (m === 'POST' && p[2] === 'point') {
      if (!canEdit(user)) return fail(res, 403, 'Добавлять точки может администратор');
      const b = await readJsonBody(req), lat = Number(b.lat), lng = Number(b.lng), no = String(b.no ?? '').trim().slice(0, 60);
      if (!no) return fail(res, 400, 'Укажите номер объекта');
      if (!(Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng))) return fail(res, 400, 'Неверные координаты');
      if (!db.dt) db.dt = { points: [], file: '', at: new Date().toISOString(), by: user.id, classifiedAt: null, radius: null, source: '' };
      if (db.dt.points.some(x => x.no === no)) return fail(res, 409, `Объект ${no} уже есть на карте`);
      const cats = (Array.isArray(b.cats) ? b.cats : []).filter(c => ['mkad', 'ttk', 'bridge', 'other'].includes(c));
      if (cats.includes('other') && !String(b.other || '').trim()) return fail(res, 400, 'Укажите, что именно «другое»');
      const pt = { no, lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, cats: cats.includes('other') ? ['other'] : cats, other: cats.includes('other') ? String(b.other).trim().slice(0, 300) : '',
        road: String(b.road || '').trim().slice(0, 200), bridge: '', dist: null, note: String(b.note || '').slice(0, 300), ptype: String(b.ptype || '').trim().slice(0, 100), addedAt: new Date().toISOString(), addedBy: user.id };
      db.dt.points.push(pt); saveDb();
      return send(res, 200, { ok: true, i: db.dt.points.length - 1, point: pt, rev: db.rev });
    }
    if (m === 'DELETE' && p[2] === 'point') {
      if (!canEdit(user)) return fail(res, 403, 'Удалять точки может менеджер или администратор');
      const b = await readJsonBody(req), P = db.dt && db.dt.points, i = Number(b.i);
      if (!P || !Number.isInteger(i) || !P[i] || P[i].no !== String(b.no ?? '')) return fail(res, 409, 'Точка не найдена — обновите страницу');
      P.splice(i, 1); saveDb();
      return send(res, 200, { ok: true, rev: db.rev });
    }
    /* several points at once (the selection) */
    if (m === 'POST' && p[2] === 'delete') {
      if (!canEdit(user)) return fail(res, 403, 'Удалять точки может администратор или руководитель');
      const b = await readJsonBody(req), nos = new Set((Array.isArray(b.nos) ? b.nos : []).map(String));
      if (!db.dt || !nos.size) return fail(res, 400, 'Не выбрано ни одной точки');
      const n0 = db.dt.points.length; db.dt.points = db.dt.points.filter(x => !nos.has(x.no)); saveDb();
      return send(res, 200, { ok: true, count: n0 - db.dt.points.length, rev: db.rev });
    }
    /* «Сбросить карту»: every point leaves the map; the works keep theirs */
    if (m === 'POST' && p[2] === 'reset') {
      if (!canEdit(user)) return fail(res, 403, 'Сбросить карту может администратор или руководитель');
      const n = db.dt ? db.dt.points.length : 0;
      db.dt = { points: [], file: '', at: new Date().toISOString(), by: user.id, classifiedAt: null, radius: null, source: '', resetAt: new Date().toISOString(), resetBy: user.id, resetCount: n };
      saveDb();
      return send(res, 200, { ok: true, count: n, rev: db.rev });
    }
    /* the points of a work back on the map (after a reset): object number, place, marks, executor */
    if (m === 'POST' && p[2] === 'restore') {
      if (!canEdit(user)) return fail(res, 403, 'Недостаточно прав');
      const b = await readJsonBody(req), j = db.jobs[String(b.jobId || '')];
      if (!j) return fail(res, 404, 'Работа не найдена');
      if (!db.dt) db.dt = { points: [], file: '', at: new Date().toISOString(), by: user.id, classifiedAt: null, radius: null, source: '' };
      const have = new Set(db.dt.points.map(x => x.no)); let n = 0;
      for (const pl of j.places || []) {
        if (!pl.dtNo || have.has(pl.dtNo)) continue;
        db.dt.points.push({ no: pl.dtNo, lat: pl.lat, lng: pl.lng, cats: (pl.cats || []).slice(), road: pl.road || '', bridge: '', dist: null,
          ...(pl.assignee ? { assignee: pl.assignee } : {}), ...(isNeed(pl.need) ? { need: pl.need } : {}), restoredFrom: j.id });
        have.add(pl.dtNo); n++;
      }
      saveDb();
      return send(res, 200, { ok: true, count: n, rev: db.rev });
    }
    if (m === 'POST' && p[2] === 'overpass') {
      // the same Overpass query from the server, for browsers that cannot reach OpenStreetMap themselves
      if (!canEdit(user)) return fail(res, 403, 'Недостаточно прав');
      const b = await readJsonBody(req), q = String(b.q || '');
      if (!q || q.length > 200000 || !/^\[out:json\]/.test(q)) return fail(res, 400, 'Неверный запрос');
      const errs = [];
      for (const url of ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
        try {
          const enc = encodeURIComponent(q), viaGet = enc.length < 7000;   // GET: the mail.ru mirror refuses POST
          const r = await fetch(viaGet ? url + '?data=' + enc : url, { method: viaGet ? 'GET' : 'POST', body: viaGet ? undefined : 'data=' + enc, headers: { ...(viaGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }), 'User-Agent': 'sed-zakazy' }, signal: AbortSignal.timeout(200e3) });
          if (!r.ok) { errs.push(new URL(url).host + ': ' + r.status); continue; }
          const text = await r.text();
          return send(res, 200, text, { 'Content-Type': 'application/json; charset=utf-8' });
        } catch (e) { errs.push(new URL(url).host + ': ' + (e.name === 'TimeoutError' ? 'нет ответа' : e.cause?.code || e.message)); }
      }
      return fail(res, 502, 'сервер тоже не достучался до OpenStreetMap (' + errs.join('; ') + ')');
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Очистить наименования»: the names of the lines of the waybills and invoices read before the cleaning (the code of the goods and
     «№ п/п» before the name, the number of the customs declaration, «Страница N из M», the id of the document) are cleaned; the warehouse
     positions made of them get the clean name everywhere (merged with a position that has it already) */
  if (p[1] === 'stock-clean-names' && m === 'POST') {
    if (user.role !== 'admin') return fail(res, 403, 'Очищает наименования администратор');
    let lines = 0, positions = 0, merged = 0;
    const fixLine = ln => { if (!ln || typeof ln.name !== 'string') return; const c = docNameCleanS(ln.name); if (!c || c === ln.name) return; const was = ln.name; ln.name = c; lines++;
      const it = ln.stockId && db.stock[ln.stockId]; if (!it || normName(docNameCleanS(it.name)) !== normName(c) || it.name === c) return;
      const twin = listOf('stock').find(x => x.id !== ln.stockId && normName(x.name) === normName(c));
      if (twin) { mergeStock(ln.stockId, twin.id, user); renameStockEverywhere(twin.id, was, db.stock[twin.id].name, user); merged++; } else { renameStockEverywhere(ln.stockId, it.name, c, user); positions++; } };
    for (const r of Object.values(db.receipts || {})) (r.lines || []).forEach(fixLine);
    for (const inv of Object.values(db.invoices || {})) { (inv.items || []).forEach(fixLine); ((inv.income && inv.income.lines) || []).forEach(fixLine); }
    // the positions that were made of such lines and are not tied to a line any more
    for (const [id, it] of Object.entries(db.stock)) { const c = docNameCleanS(it.name); if (!c || c === it.name) continue; const twin = listOf('stock').find(x => x.id !== id && normName(x.name) === normName(c));
      if (twin) { const was = it.name; mergeStock(id, twin.id, user); renameStockEverywhere(twin.id, was, db.stock[twin.id].name, user); merged++; } else { renameStockEverywhere(id, it.name, c, user); positions++; } }
    if (lines || positions || merged) saveDb();
    return send(res, 200, { ok: true, lines, positions, merged, rev: db.rev });
  }
  // «Цены из накладных»: the prices of the positions without a price from the waybills, invoices and receipts posted earlier
  if (p[1] === 'stock-prices' && m === 'POST') {
    if (!canEdit(user)) return fail(res, 403, 'Цены заполняет руководитель или администратор');
    const b = await readJsonBody(req) || {}, n = pricesFromIncomes(db, !!b.all); db.meta = db.meta || {}; db.meta.pricesFromIncomes = { at: new Date().toISOString(), filled: n, by: user.id };
    if (n) saveDb(); else msgSave(); return send(res, 200, { ok: true, filled: n, rev: db.rev });
  }
  if (p[1] === 'stock-acct' && m === 'POST') {
    if (user.role !== 'admin') return fail(res, 403, 'Загружать выгрузку из 1С может только администратор');
    const b = await readJsonBody(req);
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 20000) : [];
    if (!rows.length) return fail(res, 400, 'В файле не найдено строк с остатками');
    const agg = new Map();
    for (const r of rows) {
      const name = String(r.name || '').trim(), sku = String(r.sku || '').trim(), qty = Number(r.qty);
      if (!name || !Number.isFinite(qty)) continue;
      const key = sku ? 'a:' + normName(sku) : 'n:' + normName(name);
      const cur = agg.get(key) || { name, sku, unit: String(r.unit || '').trim(), qty: 0, sum: null };
      cur.qty = Math.round((cur.qty + qty) * 1000) / 1000; const sm = Number(r.sum); if (r.sum != null && r.sum !== '' && Number.isFinite(sm)) cur.sum = Math.round(((cur.sum || 0) + sm) * 100) / 100; agg.set(key, cur);
    }
    const items = Object.entries(db.stock);
    const bySku = new Map(items.filter(([, it]) => it.sku).map(([id, it]) => [normName(it.sku), id]));
    const byName = new Map(items.map(([id, it]) => [normName(it.name), id]));
    const seen = new Set(); let matched = 0, created = 0, skipped = 0, priced = 0;
    const now = new Date().toISOString();
    for (const r of agg.values()) {
      const id = (r.sku && bySku.get(normName(r.sku))) || byName.get(normName(r.name));
      if (id) { if (!seen.has(id)) { db.stock[id].acctQty = r.qty; seen.add(id); matched++; } else db.stock[id].acctQty = Math.round((db.stock[id].acctQty + r.qty) * 1000) / 1000; if (acctSetPrice(db.stock[id], r, now)) priced++; set1c(db.stock[id], r); }
      else if (b.createMissing) {
        const nid = newId();
        // a new position: the quantity of the file goes to the accounting and to the actual balance
        const q0 = r3(Math.max(0, r.qty));
        db.stock[nid] = { name: r.name, name1c: r.name, sku: r.sku, unit: r.unit || 'шт', location: '', minQty: 0, note: 'Добавлено из выгрузки 1С', qty: q0, acctQty: r.qty, createdAt: now, createdBy: user.id,
          moves: q0 > 0 ? [{ id: newId(), type: 'init', qty: q0, acct: true, acctBalance: r.qty, balance: q0, note: 'Новая позиция из выгрузки 1С' + (b.file ? ' (' + String(b.file).slice(0, 200) + ')' : ''), by: user.id, at: now }] : [] };
        if (acctSetPrice(db.stock[nid], r, now)) priced++;
        seen.add(nid); created++;
      } else skipped++;
    }
    let zeroed = 0;
    for (const [id, it] of items) if (!seen.has(id)) { if (Number(it.acctQty)) zeroed++; it.acctQty = 0; }   // not in the export: nothing on the books
    db.meta.acct = { at: now, by: user.id, file: String(b.file || '').slice(0, 200), rows: agg.size, matched, created, skipped, zeroed, priced };
    saveDb();
    return send(res, 200, db.meta.acct);
  }

  /* «Администрирование» → «Начальные остатки»: a table from 1C; the quantity becomes both the actual and the accounting balance */
  if (p[1] === 'stock-initial' && m === 'POST') {
    if (user.role !== 'admin') return fail(res, 403, 'Загружать начальные остатки может только администратор');
    const b = await readJsonBody(req);
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 20000) : [];
    const agg = new Map();
    for (const r of rows) {
      const name = String(r.name || '').trim(), sku = String(r.sku || '').trim(), qty = Number(r.qty);
      if (!name || !Number.isFinite(qty) || qty < 0) continue;
      const key = sku ? 'a:' + normName(sku) : 'n:' + normName(name);
      const cur = agg.get(key) || { name, sku, unit: String(r.unit || '').trim(), qty: 0, sum: null };
      cur.qty = r3(cur.qty + qty); const sm = Number(r.sum); if (r.sum != null && r.sum !== '' && Number.isFinite(sm)) cur.sum = Math.round(((cur.sum || 0) + sm) * 100) / 100; agg.set(key, cur);
    }
    if (!agg.size) return fail(res, 400, 'В файле не найдено строк с наименованием и количеством');
    const items = Object.entries(db.stock);
    const bySku = new Map(items.filter(([, it]) => it.sku).map(([id, it]) => [normName(it.sku), id]));
    const byName = new Map(items.map(([id, it]) => [normName(it.name), id]));
    const now = new Date().toISOString(), file = String(b.file || '').slice(0, 200), seen = new Set();
    // the balances were already loaded: a repeated upload updates the accounting balance of every line of the file,
    // the positions not in the file get 0 on the books, the actual balance of the existing positions stays
    const again = !!(db.meta.acct || db.meta.initial);
    let matched = 0, created = 0, zeroed = 0, priced = 0;
    for (const r of agg.values()) {
      let id = (r.sku && bySku.get(normName(r.sku))) || byName.get(normName(r.name));
      if (id && again) { const it = db.stock[id]; set1c(it, r); if (!seen.has(id)) { matched++; it.acctQty = r.qty; } else it.acctQty = r3((Number(it.acctQty) || 0) + r.qty); if (acctSetPrice(it, r, now)) priced++; seen.add(id); it.updatedAt = now; it.updatedBy = user.id; continue; }
      if (!id) { id = newId(); created++; db.stock[id] = { name: r.name, sku: r.sku, unit: r.unit || 'шт', location: '', minQty: 0, note: 'Добавлено из начальных остатков 1С', qty: 0, moves: [], acctQty: 0, createdAt: now, createdBy: user.id }; }
      else if (!seen.has(id)) matched++;
      const it = db.stock[id], q = seen.has(id) ? r3((Number(it.qty) || 0) + r.qty) : r.qty;
      it.qty = q; it.acctQty = q; seen.add(id); if (acctSetPrice(it, r, now)) priced++;
      it.moves = Array.isArray(it.moves) ? it.moves : [];
      it.moves.push({ id: newId(), type: 'init', qty: r.qty, acct: true, acctBalance: q, balance: q, note: 'Начальный остаток из 1С' + (file ? ' (' + file + ')' : ''), by: user.id, at: now });
      it.updatedAt = now; it.updatedBy = user.id;
    }
    if (again) for (const [id, it] of items) if (!seen.has(id) && Number(it.acctQty)) { it.acctQty = 0; zeroed++; }
    db.meta.initial = { at: now, by: user.id, file, rows: agg.size, matched, created, again, zeroed, priced };
    if (again) db.meta.acct = { at: now, by: user.id, file, rows: agg.size, matched, created, skipped: 0, zeroed, priced };
    saveDb();
    return send(res, 200, db.meta.initial);
  }
  /* «Администрирование» → «Файлы»: every uploaded file of the organization and where it is used; unused files may be deleted */
  if (p[1] === 'admin-files') {
    if (user.role !== 'admin') return fail(res, 403, 'Файлами управляет только администратор');
    const used = fileUsage();
    if (m === 'GET' && p.length === 2) {
      const list = Object.entries(db.files).map(([id, f]) => ({ id, name: f.name, type: f.type, size: f.size || 0, at: f.at || null, by: f.by || null, used: used.get(id) || [] }))
        .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
      return send(res, 200, list);
    }
    // the server checks again that a file is used nowhere; «all unused» leaves files younger than a day (they may be in a form not saved yet)
    const drop = id => { delete db.files[id]; try { fs.unlinkSync(path.join(filesDir(), id)); } catch {} };
    if (m === 'DELETE' && p[2] && p.length === 3) {
      if (!db.files[p[2]]) return fail(res, 404, 'Файл не найден — обновите список');
      if (used.has(p[2])) return fail(res, 409, 'Файл используется: ' + used.get(p[2]).join(', ') + '. Удалить можно только неиспользуемый файл');
      const size = db.files[p[2]].size || 0; drop(p[2]); saveDb();
      return send(res, 200, { ok: true, deleted: 1, size, rev: db.rev });
    }
    if (m === 'POST' && p[2] === 'delete-unused') {
      const day = Date.now() - 864e5; let n = 0, size = 0, young = 0;
      for (const [id, f] of Object.entries(db.files)) { if (used.has(id)) continue; if (f.at && Date.parse(f.at) > day) { young++; continue; } size += f.size || 0; drop(id); n++; }
      if (n) saveDb();
      return send(res, 200, { ok: true, deleted: n, size, young, rev: db.rev });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* saving the write-off list: only when every line is covered by the accounting balances */
  /* «Удалить списание»: the saved write-off list is cancelled — what it took goes back to the accounting balance
     (a move «Отмена списания» in every position), the list of the materials stays */
  if ((p[1] === 'orders' || p[1] === 'jobs') && p[3] === 'writeoff' && m === 'DELETE') {
    if (!canEdit(user)) return fail(res, 403, 'Удалить списание может администратор или руководитель');
    const target = db[p[1]] && db[p[1]][p[2]]; if (!target) return fail(res, 404, p[1] === 'jobs' ? 'Работа не найдена' : 'Заказ не найден');
    if (!target.writeoff) return fail(res, 400, 'Списание не сохранено');
    const prev = woTaken(target), at = new Date().toISOString(), what = p[1] === 'jobs' ? `работе «${target.title || ''}»` : `заказу ${target.number || ''} · ${target.title || ''}`; let n = 0;
    const real = !!target.writeoff.real;
    for (const [sid, q] of Object.entries(prev)) { const it = db.stock[sid]; if (!it || !q) continue;
      it.acctQty = r3((Number(it.acctQty) || 0) + q); if (real) it.qty = r3((Number(it.qty) || 0) + q); it.moves = Array.isArray(it.moves) ? it.moves : [];
      it.moves.push({ id: newId(), type: 'wo', qty: -q, ...(real ? { real: -q } : {}), acct: true, acctBalance: it.acctQty, balance: Number(it.qty) || 0, orderId: p[1] === 'orders' ? p[2] : (target.orderId || null), note: 'Отмена списания по ' + what, by: user.id, at });
      it.updatedAt = at; it.updatedBy = user.id; n++; }
    target.woCancelled = { at, by: user.id, was: target.writeoff.at }; delete target.writeoff; delete target.woReady; saveDb();
    return send(res, 200, { ok: true, returned: n, rev: db.rev });
  }
  if ((p[1] === 'orders' || p[1] === 'jobs') && p[3] === 'writeoff' && m === 'POST') {
    if (!canEdit(user)) return fail(res, 403, 'Сохранить список для списания может администратор или руководитель');
    const o = woDoc(p[1], p[2]); if (!o) return fail(res, 404, p[1] === 'jobs' ? 'Работа не найдена' : 'Заказ не найден');
    const b = await readJsonBody(req), map = {};
    for (const [k, v] of Object.entries(b.map || {})) if (/^(id|n):/.test(k) && db.stock[v]) map[k] = v;
    const r = woApply(p[1], p[2], map, user); if (r.error) return fail(res, 400, r.error);
    delete db[p[1]][p[2]].woReady;   // changed — to be marked ready again
    saveDb();
    return send(res, 200, { ok: true, writeoff: r.writeoff, rev: db.rev });
  }
  /* «Готов к выгрузке»: the list is saved (written off the accounting warehouse) and given to the accountant — only then «Скачать для 1С»
     and the list in «Учётка → Списание материалов» for the accountant; any change of the list takes the mark away */
  if ((p[1] === 'orders' || p[1] === 'jobs') && p[3] === 'woready' && (m === 'POST' || m === 'DELETE')) {
    if (!canEdit(user)) return fail(res, 403, 'Отметить готовность может администратор или руководитель');
    const x = db[p[1]] && db[p[1]][p[2]]; if (!x) return fail(res, 404, p[1] === 'jobs' ? 'Работа не найдена' : 'Заказ не найден');
    if (m === 'DELETE') { delete x.woReady; saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    if (!woFullOn(x)) return fail(res, 400, 'Сначала составьте и сохраните список на весь объём');
    const b = await readJsonBody(req) || {}, map = {};
    for (const [k, v] of Object.entries(b.map || {})) if (/^(id|n):/.test(k) && db.stock[v]) map[k] = v;
    const r = woApply(p[1], p[2], map, user); if (r.error) return fail(res, 400, r.error);
    x.woReady = { at: new Date().toISOString(), by: user.id }; saveDb();
    return send(res, 200, { ok: true, writeoff: r.writeoff, woReady: x.woReady, rev: db.rev });
  }
  /* the draft of a write-off list: kept on every change until «Сохранить»; «Вернуть как было» deletes it.
     full — the lines «на весь объём» being edited (orders), map — the replaced nomenclature */
  if ((p[1] === 'orders' || p[1] === 'jobs') && p[3] === 'wodraft' && (m === 'PUT' || m === 'DELETE')) {
    if (!canEdit(user)) return fail(res, 403, 'Список для списания ведёт администратор или руководитель');
    const target = db[p[1]] && db[p[1]][p[2]]; if (!target) return fail(res, 404, p[1] === 'jobs' ? 'Работа не найдена' : 'Заказ не найден');
    if (m === 'DELETE') { delete target.woDraft; saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    const b = await readJsonBody(req), d = { at: new Date().toISOString(), by: user.id };
    if (Array.isArray(b.full)) d.full = b.full.slice(0, 1000).map(x => ({ id: String(x && x.id || newId()).slice(0, 40), stockId: x && x.stockId && db.stock[x.stockId] ? x.stockId : null, name: String(x && x.name || '').slice(0, 300), unit: String(x && x.unit || '').slice(0, 20), qty: String((x && x.qty) ?? '').slice(0, 30), per: String((x && x.per) ?? '').slice(0, 30), ...(x && x.inv && db.invoices[x.inv] ? { inv: String(x.inv) } : {}) }));
    if (b.units !== undefined) d.units = String(b.units ?? '').slice(0, 30);
    if (b.map && typeof b.map === 'object') { d.map = {}; for (const [k, v] of Object.entries(b.map)) if (/^(id|n):/.test(k) && db.stock[v]) d.map[k] = v; }
    if (!d.full && !d.map) { delete target.woDraft; saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    target.woDraft = d; saveDb(); return send(res, 200, { ok: true, woDraft: d, rev: db.rev });
  }
  /* the write-off list «на весь объём» of an order (production): the materials for the whole volume instead of the products */
  // «Добавить из оприходованных счетов»: the posted invoices of the work not taken into the list yet
  if ((p[1] === 'jobs' || p[1] === 'orders') && p[3] === 'wofull-inv' && m === 'POST') {
    if (!canEdit(user)) return fail(res, 403, 'Список для списания ведёт администратор или руководитель');
    if (!db[p[1]][p[2]]) return fail(res, 404, p[1] === 'jobs' ? 'Работа не найдена' : 'Заказ не найден');
    const n = woFullInvSync(p[2], user, null, p[1]); if (n) saveDb(); return send(res, 200, { ok: true, added: n, rev: db.rev });
  }
  if ((p[1] === 'orders' || p[1] === 'jobs') && p[3] === 'wofull' && (m === 'PUT' || m === 'DELETE')) {
    if (!canEdit(user)) return fail(res, 403, 'Список для списания ведёт администратор или руководитель');
    const o = db[p[1]] && db[p[1]][p[2]]; if (!o) return fail(res, 404, p[1] === 'jobs' ? 'Работа не найдена' : 'Заказ не найден');
    delete o.woReady;   // the list changes — to be marked ready again
    if (m === 'DELETE') { delete o.woFull; if (o.woDraft) { delete o.woDraft.full; if (!o.woDraft.map) delete o.woDraft; } saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    const b = await readJsonBody(req), lines = [];
    for (const [i, x] of (Array.isArray(b.lines) ? b.lines : []).slice(0, 1000).entries()) {
      const name = String(x && x.name || '').trim().slice(0, 300), qty = Number(x && x.qty);
      if (!name && !(qty > 0)) continue;
      if (!name) return fail(res, 400, `Строка ${i + 1}: укажите номенклатуру`);
      if (!(qty > 0) || qty > 1e9) return fail(res, 400, `Строка ${i + 1}: укажите количество больше нуля`);
      const sid = x.stockId && db.stock[x.stockId] && normName(db.stock[x.stockId].name) === normName(name) ? x.stockId : (Object.entries(db.stock).find(([, it]) => normName(it.name) === normName(name)) || [])[0] || null;
      const per = Number(x.per); lines.push({ id: String(x.id || newId()).slice(0, 40), stockId: sid, name: sid ? db.stock[sid].name : name, unit: String((sid && db.stock[sid].unit) || x.unit || 'шт').slice(0, 20), qty: r3(qty), ...(x.per != null && x.per !== '' && per > 0 && per <= 1e9 ? { per: r3(per) } : {}), ...(x.inv && db.invoices[x.inv] ? { inv: x.inv } : {}) });
    }
    if (!lines.length) return fail(res, 400, 'Добавьте хотя бы одну строку');
    const units = Number(b.units); o.woFull = { lines, ...(units > 0 && units <= 1e9 ? { units: r3(units) } : {}), at: new Date().toISOString(), by: user.id };
    if (o.woDraft) { delete o.woDraft.full; if (!o.woDraft.map) delete o.woDraft; }
    // the write-off is already saved — it follows the list at once
    let reapplied = null;
    if (o.writeoff && o.writeoff.applied) { const r = woApply(p[1], p[2], o.woMap || {}, user); if (!r.error) reapplied = r.writeoff; }
    saveDb();
    return send(res, 200, { ok: true, woFull: o.woFull, writeoff: reapplied, rev: db.rev });
  }
  /* write-off list for an order: Excel with highlighting */
  if ((p[1] === 'orders' || p[1] === 'jobs') && p[3] === 'writeoff-table.xlsx' && m === 'GET') {
    const o = woDoc(p[1], p[2]); if (!o) return fail(res, 404, 'Не найдено');
    const buf = writeoffPlainXlsx(o), name = `Таблица списания ${/^работа/.test(o.number || '') ? '' : o.number || ''} ${o.title || ''}`.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 90) + '.xlsx';
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="writeoff-table.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    return res.end(buf);
  }
  if ((p[1] === 'orders' || p[1] === 'jobs') && p[3] === 'writeoff.xlsx' && m === 'GET') {
    const o = woDoc(p[1], p[2]);
    if (!o) return fail(res, 404, 'Не найдено');
    if (!o.woReady) return fail(res, 403, 'Список ещё не готов к выгрузке — нажмите «Готов к выгрузке» в списке для списания');
    const buf = writeoffXlsx(o);
    const name = `Списание ${/^работа/.test(o.number || '') ? '' : o.number || ''} ${o.title || ''}`.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 90) + '.xlsx';
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="writeoff.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    return res.end(buf);
  }

  if (p[1] === 'invoices-zip' && m === 'GET') {
    if (!canPay(user) && !canEdit(user)) return fail(res, 403, 'Скачивать архив счетов может бухгалтер, руководитель или администратор');
    return sendInvoicesZip(res, user, url.searchParams.get('order') || '');
  }

  if (p[1] === 'files' && m === 'POST') {
    // every user of an organization uploads files: photos of points, receipts («Загрузить чек»), documents
    let name = 'файл';
    try { name = decodeURIComponent(String(req.headers['x-filename'] || 'файл')); } catch {}
    name = name.replace(/[\\/\r\n"]/g, '_').slice(0, 200) || 'файл';
    const buf = await readBody(req, MAX_FILE);
    if (!buf.length) return fail(res, 400, 'Пустой файл');
    const id = newId();
    fs.writeFileSync(path.join(filesDir(), id), buf);
    const type = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    db.files[id] = { name, type, size: buf.length, at: new Date().toISOString(), by: user.id };
    saveDb();
    return send(res, 200, { id, url: '/files/' + id, name, size: buf.length, at: db.files[id].at, by: user.id });
  }

  /* warehouse receipts and issues: the server keeps the balance */
  /* «Корректировка» (administrator): the actual and the accounting balance and the price of a unit are set by hand;
     the change is kept as a move «adj» with the differences */
  if (p[1] === 'stock' && p[3] === 'adjust' && m === 'POST' && p.length === 4) {
    const it = db.stock[p[2]]; if (!it) return fail(res, 404, 'Позиция склада не найдена');
    if (user.role !== 'admin') return fail(res, 403, 'Остатки и цену исправляет администратор');
    const b = await readJsonBody(req) || {}, num = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
    const q = num(b.qty), a = num(b.acctQty), pr = num(b.price);
    if ([q, a, pr].some(Number.isNaN) || (q != null && q < 0) || (a != null && a < 0) || (pr != null && pr < 0)) return fail(res, 400, 'Остатки и цена — неотрицательные числа');
    const dq = q == null ? 0 : r3(q - (Number(it.qty) || 0)), da = a == null ? 0 : r3(a - (Number(it.acctQty) || 0)), p0 = it.price ?? null, pNew = pr == null ? p0 : r2(pr);
    if (!dq && !da && pNew === p0) return send(res, 200, { ok: true, same: true, rev: db.rev });
    if (q != null) it.qty = r3(q); if (a != null) it.acctQty = r3(a);
    if (pr != null) { it.price = r2(pr); it.priceAt = new Date().toISOString(); if (it.acctSum != null) it.acctSum = r2(it.price * (Number(it.acctQty) || 0)); }
    const at = new Date().toISOString(); it.moves = Array.isArray(it.moves) ? it.moves : [];
    it.moves.push({ id: newId(), type: 'adj', qty: dq, acctQty: da, acct: true, acctBalance: Number(it.acctQty) || 0, balance: Number(it.qty) || 0, ...(pNew !== p0 ? { priceFrom: p0, priceTo: pNew } : {}), note: String(b.note || '').trim().slice(0, 500), by: user.id, at });
    it.updatedAt = at; it.updatedBy = user.id; saveDb();
    return send(res, 200, { ok: true, rev: db.rev });
  }
  if (p[1] === 'stock' && p[3] === 'moves' && m === 'POST' && p.length === 4) {
    const it = db.stock[p[2]];
    if (!it) return fail(res, 404, 'Позиция склада не найдена');
    if (!canMoveStock(user)) return fail(res, 403, 'Недостаточно прав');
    const b = await readJsonBody(req);
    if (!['in', 'out'].includes(b.type)) return fail(res, 400, 'Укажите приход или расход');
    if (!qtyOk(b.qty)) return fail(res, 400, 'Количество должно быть больше нуля');
    const qty = Math.round(Number(b.qty) * 1000) / 1000;
    const bal = Number(it.qty) || 0;
    if (b.type === 'out' && qty > bal + 1e-9) return fail(res, 409, `На складе только ${bal} ${it.unit || ''}`.trim());
    if (b.orderId && !db.orders[b.orderId]) return fail(res, 400, 'Заказ не найден');
    it.qty = Math.round((bal + (b.type === 'in' ? qty : -qty)) * 1000) / 1000;
    // a receipt goes to the accounting balance too; an issue («Расход») and the starting quantity of a new position («+ Позиция») change only the actual one
    const toAcct = b.type === 'in' && b.acct !== false;
    if (toAcct) it.acctQty = r3((Number(it.acctQty) || 0) + qty);
    it.moves = Array.isArray(it.moves) ? it.moves : [];
    const mv = { id: newId(), type: b.type, ...(toAcct ? { acct: true, acctBalance: it.acctQty } : {}), qty, orderId: b.orderId || null, note: String(b.note || '').slice(0, 500), by: user.id, at: new Date().toISOString(), balance: it.qty };
    it.moves.push(mv);
    it.updatedAt = mv.at; it.updatedBy = user.id;
    saveDb();
    return send(res, 200, { ok: true, qty: it.qty, move: mv });
  }

  /* receipt to the warehouse: made on the basis of an uploaded waybill (накладная) — from an invoice («Приход по счёту»)
     or on its own («Приход по накладной»); posted with its own button, cancelled by a manager or admin */
  /* a receipt as an Excel file for 1C: «Поступление (акты, накладные, УПД)» → «Товары» → «Загрузить» → «Из файла» */
  if (m === 'GET' && ((p[1] === 'invoices' && p[3] === 'income.xlsx') || (p[1] === 'receipts' && p[3] === 'receipt.xlsx')) && p.length === 4) {
    if (FIELD(user)) return fail(res, 403, 'Недостаточно прав');
    let doc;
    if (p[1] === 'invoices') {
      const inv = db.invoices[p[2]]; if (!inv) return fail(res, 404, 'Счёт не найден');
      const wb = inv.income && inv.income.waybill;
      const wbs = ((inv.income && inv.income.parts) || []).map(x => x.waybill).filter(Boolean);
      doc = { lines: inv.income ? inv.income.lines : inv.items || [], number: wbs.length > 1 ? wbs.map(w => w.number || '—').join(', ') : wb ? wb.number : inv.number, date: wb ? wb.date : inv.date, kind: wb ? 'Накладная' : 'Счёт' + (inv.income && inv.income.edo ? ' (документы в ЭДО)' : ''),
        supplier: (wb && wb.supplier) || inv.supplier, inn: (wb && wb.inn) || inv.supplierInn || '', invoice: `№ ${inv.number || '—'}${inv.date ? ' от ' + ruDate(inv.date) : ''}`, orderId: inv.orderId, income: inv.income };
    } else {
      const r = (db.receipts || {})[p[2]]; if (!r) return fail(res, 404, 'Приход не найден');
      doc = { lines: r.lines, number: r.number, date: r.date, kind: 'Накладная', supplier: r.supplier, inn: r.inn || '', invoice: '', orderId: r.orderId, income: r };
    }
    const buf = receiptXlsx(doc);
    const name = `Поступление ${doc.number || ''} ${doc.date ? ruDate(doc.date) : ''} ${doc.supplier || ''}`.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) + '.xlsx';
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="receipt.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    return res.end(buf);
  }
  /* «Удалить приход» (только администратор): убирает приход по счёту целиком — и ожидающий,
     и оприходованный (тогда остатки склада возвращаются), — но сам счёт оставляет в «Счетах» */
  if (p[1] === 'invoices' && p[3] === 'income' && p[4] === 'delete' && p.length === 5 && m === 'DELETE') {
    if (user.role !== 'admin') return fail(res, 403, 'Удалить приход может только администратор');
    const inv = db.invoices[p[2]];
    if (!inv) return fail(res, 404, 'Счёт не найден');
    const rolledBack = !!inv.income;
    if (inv.income) {
      const err = rollbackIncome(inv.income.lines, user); if (err) return fail(res, 409, err);
      delete inv.income;
      for (const c of ['jobs', 'orders']) for (const jid of Object.keys(db[c] || {})) if ((db[c][jid].woInv || []).some(k => k === p[2] || k.startsWith(p[2] + ':')) || (db[c][jid].woDraft?.full || []).some(x => x.inv === p[2])) woFullInvSync(jid, user, p[2], c);
    }
    // the invoice's lines are the pending receipt: without them it is no longer in «Приходы»
    inv.items = []; inv.splits = [];
    inv.updatedAt = new Date().toISOString(); inv.updatedBy = user.id;
    saveDb();
    return send(res, 200, { ok: true, rolledBack, rev: db.rev });
  }
  if (p[1] === 'invoices' && p[3] === 'income' && p.length === 4) {
    const inv = db.invoices[p[2]];
    if (!inv) return fail(res, 404, 'Счёт не найден');
    if (m === 'POST') {
      if (!canMoveStock(user)) return fail(res, 403, 'Недостаточно прав');
      if (inv.income && !inv.income.partial) return fail(res, 409, 'Приход по этому счёту уже оприходован');
      // the basis: an uploaded waybill, or the invoice itself when the documents come through ЭДО
      const b = await readJsonBody(req), edo = !!b.edo, wb = edo ? null : cleanWaybill(b.waybill);
      if (!wb && !edo) return fail(res, 400, 'Загрузите накладную или отметьте «Документы в ЭДО» — тогда приход делается на основании счёта');
      const lines = cleanItems(b.lines).filter(x => x.qty > 0);
      if (!lines.length) return fail(res, 400, 'Нет строк с количеством');
      const label = edo ? `счёту № ${inv.number || '—'}${inv.date ? ' от ' + inv.date.split('-').reverse().join('.') : ''}${inv.supplier ? ', ' + inv.supplier : ''} (документы в ЭДО)` : waybillLabel(wb, inv.supplier) + ` (счёт № ${inv.number || '—'})`;
      const r = postIncome(lines, label, { orderId: inv.orderId || null, invoiceId: p[2] }, user);
      /* the sum of the waybill less than the invoice — a part: the invoice waits for a waybill on the rest («Ожидает накладную на остаток»);
         every waybill is a part of the receipt, the lines of all of them make the receipt */
      const lnSum = L => L.reduce((a, x) => a + (Number(x.sum) || (Number(x.qty) || 0) * (Number(x.price) || 0)), 0);
      const total = Number(inv.amount) || lnSum(inv.items || []), prev = inv.income, k = prev ? (prev.parts || []).length : 0;
      const out = r.out.map(x => { const tg = itemTgt(inv, x); return { ...x, ...(k ? { part: k } : {}), ...(tg ? { tgt: tg } : {}) }; }), part = { at: r.at, by: user.id, n: out.length, sum: r2(lnSum(out)), ...(edo ? { edo: true } : { waybill: wb }) };
      if (!prev) inv.income = { at: r.at, by: user.id, lines: out, ...(edo ? { edo: true } : { waybill: wb }), parts: [part] };
      else { prev.lines = [...(prev.lines || []), ...out]; prev.parts = [...(prev.parts || []), part]; prev.lastAt = r.at; prev.lastBy = user.id; }
      const got = r2(inv.income.parts.reduce((a, x) => a + (x.sum || 0), 0));
      inv.income.got = got; inv.income.partial = !edo && total > 0 && got < total - 0.009;
      if (!inv.income.partial) { if (!prev && !(inv.splits || []).length) inv.items = out.map(({ moveId, part, ...x }) => x); delete inv.income.partial; }
      fillOrderSuppliers(inv);
      for (const t of invTargets(inv)) { const [c, id] = t.split('|'); woFullInvSync(id, user, null, c); }   // the lines go to «Список на весь объём» of the work or of the order
      saveDb();
      return send(res, 200, { ok: true, lines: r.out.length, created: r.created, partial: !!inv.income.partial, got: inv.income.got, total: r2(total), rev: db.rev });
    }
    if (m === 'DELETE') {
      if (!canEdit(user)) return fail(res, 403, 'Отменить приход может менеджер или администратор');
      if (!inv.income) return fail(res, 409, 'Приход не оприходован');
      const err = rollbackIncome(inv.income.lines, user); if (err) return fail(res, 409, err);
      delete inv.income; inv.updatedAt = new Date().toISOString(); inv.updatedBy = user.id;
      for (const c of ['jobs', 'orders']) for (const jid of Object.keys(db[c] || {})) if ((db[c][jid].woInv || []).some(k => k === p[2] || k.startsWith(p[2] + ':')) || (db[c][jid].woDraft?.full || []).some(x => x.inv === p[2])) woFullInvSync(jid, user, p[2], c);
      saveDb();
      return send(res, 200, { ok: true, rev: db.rev });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'receipts') {
    if (!db.receipts || typeof db.receipts !== 'object') db.receipts = {};
    /* the name of a line of a posted waybill (administrator): the line is renamed; the warehouse position made by this waybill
       (nothing else moved it) gets the new name too */
    if (m === 'PATCH' && p[2] && p[3] === 'lines' && p[4] != null) {
      if (user.role !== 'admin') return fail(res, 403, 'Наименование в приходе исправляет администратор');
      const r = db.receipts[p[2]]; if (!r) return fail(res, 404, 'Приход не найден');
      const i = Number(p[4]), ln = Number.isInteger(i) && (r.lines || [])[i]; if (!ln) return fail(res, 404, 'Строка не найдена');
      const b = await readJsonBody(req) || {}, name = String(b.name || '').trim().slice(0, 300); if (!name) return fail(res, 400, 'Укажите наименование');
      const was = ln.name, it = ln.stockId && db.stock[ln.stockId];
      ln.name = name; let stockRenamed = false, places = 0, merged = null;
      // the new name goes everywhere the position is used: the warehouse, the products, the works, the write-off lists, the documents;
      // a position with this name exists already — the two are merged into it
      if (it) { const oldName = it.name, twin = listOf('stock').find(x => x.id !== ln.stockId && normName(x.name) === normName(name));
        const sid = twin ? mergeStock(ln.stockId, twin.id, user) : ln.stockId; if (twin) merged = db.stock[sid].name;
        places = renameStockEverywhere(sid, oldName, twin ? db.stock[sid].name : name, user); stockRenamed = true; }
      r.edits = (Array.isArray(r.edits) ? r.edits : []).concat({ at: new Date().toISOString(), by: user.id, line: i, from: was, to: name }).slice(-100);
      saveDb(); return send(res, 200, { ok: true, stockRenamed, places, merged, rev: db.rev });
    }
    if (m === 'POST' && !p[2]) {
      if (!canMoveStock(user)) return fail(res, 403, 'Недостаточно прав');
      const b = await readJsonBody(req), wb = cleanWaybill(b.waybill);
      if (!wb) return fail(res, 400, 'Загрузите накладную — приход делается на её основании');
      if (!wb.number) return fail(res, 400, 'Укажите номер накладной');
      const lines = cleanItems(b.lines).filter(x => x.qty > 0);
      if (!lines.length) return fail(res, 400, 'Нет строк с количеством');
      const orderId = b.orderId && db.orders[b.orderId] ? b.orderId : null, id = newId();
      const r = postIncome(lines, waybillLabel(wb), { orderId, receiptId: id }, user);
      db.receipts[id] = { ...wb, orderId, lines: r.out, at: r.at, by: user.id };
      if (wb.supplier) { const sup = ensureSupplier(wb.supplier, wb.inn, user, `Добавлен по накладной № ${wb.number || '—'}`); if (sup.id) db.receipts[id].supplierId = sup.id; }
      saveDb();
      return send(res, 200, { ok: true, id, lines: r.out.length, created: r.created, rev: db.rev });
    }
    const rc = p[2] && db.receipts[p[2]];
    if (!rc) return fail(res, 404, 'Приход не найден');
    if (m === 'DELETE') {
      if (!canEdit(user)) return fail(res, 403, 'Отменить приход может менеджер или администратор');
      const err = rollbackIncome(rc.lines, user); if (err) return fail(res, 409, err);
      delete db.receipts[p[2]];
      saveDb();
      return send(res, 200, { ok: true, rev: db.rev });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }

  /* a worker's report at a point of a job: the photos the job asks for, extra photos and a comment */
  /* lists of a work: «Что нужно сделать» (todo) and «Что нужно купить» (buy, with links and pictures);
     each item is changed on its own, so two people adding to a list do not overwrite each other */
  /* «Что взять с собой»: the manager makes the checklist of a work; every employee of the work ticks what he has packed — each for himself */
  if (p[1] === 'jobs' && p[3] === 'kit') {
    const j = db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена');
    const L = j.kit = Array.isArray(j.kit) ? j.kit : [], now = new Date().toISOString(), ed = mayEditJob(user, j);
    const out = () => { j.updatedAt = now; saveDb(); return send(res, 200, { ok: true, kit: L, rev: db.rev }); };
    if (m === 'POST' && p.length === 4) {
      if (!ed) return fail(res, 403, 'Чек-лист составляет руководитель или администратор');
      const b = await readJsonBody(req) || {}, texts = (Array.isArray(b.texts) ? b.texts : [b.text]).map(t => String(t || '').trim().slice(0, 300)).filter(Boolean).slice(0, 100);
      if (!texts.length) return fail(res, 400, 'Напишите, что взять');
      if (L.length + texts.length > 200) return fail(res, 400, 'Слишком много пунктов');
      texts.forEach(text => L.push({ id: newId(), text, at: now, by: user.id, got: {} }));
      return out();
    }
    // «Снять мои отметки» — before the next trip
    if (m === 'POST' && p[4] === 'reset') { if (!(onJob(user, j) || ed)) return fail(res, 403, 'Недостаточно прав'); L.forEach(x => { if (x.got) delete x.got[user.id]; }); return out(); }
    const it = p[4] && L.find(x => x.id === p[4]); if (!it) return fail(res, 404, 'Пункт не найден — обновите страницу');
    if (m === 'POST' && p[5] === 'got') {
      if (!(onJob(user, j) || ed)) return fail(res, 403, 'Отмечать могут участники работы');
      const b = await readJsonBody(req) || {}; it.got = it.got && typeof it.got === 'object' ? it.got : {};
      if (b.got) it.got[user.id] = now; else delete it.got[user.id];
      return out();
    }
    if (!ed) return fail(res, 403, 'Чек-лист меняет руководитель или администратор');
    if (m === 'PATCH') { const b = await readJsonBody(req) || {}, t = String(b.text ?? '').trim().slice(0, 300); if (!t) return fail(res, 400, 'Пустой пункт — удалите его'); it.text = t; it.editedAt = now; return out(); }
    if (m === 'DELETE') { L.splice(L.indexOf(it), 1); return out(); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Эксплуатация»: the requests of a work — what to do, by when, the executor (he becomes a worker of the work and sees it) and the vehicle, the state */
  /* «Группы» of works: a name; a work has «groupId»; a deleted group leaves its works without a group */
  if (p[1] === 'jobgroups') {
    if (!canEdit(user)) return fail(res, 403, 'Группы меняет руководитель или администратор');
    const G = db.jobGroups = Array.isArray(db.jobGroups) ? db.jobGroups : [], nm = v => String(v ?? '').trim().slice(0, 100);
    const out = () => { saveDb(); return send(res, 200, { ok: true, jobGroups: G, rev: db.rev }); };
    const same = (n, self) => G.find(g => g !== self && g.name.toLowerCase() === n.toLowerCase());
    if (m === 'POST' && !p[2]) { const n = nm((await readJsonBody(req) || {}).name); if (!n) return fail(res, 400, 'Укажите название группы'); if (same(n)) return fail(res, 400, 'Такая группа уже есть'); if (G.length >= 500) return fail(res, 400, 'Слишком много групп');
      G.push({ id: newId(), name: n, at: new Date().toISOString(), by: user.id }); return out(); }
    const g = p[2] && G.find(x => x.id === p[2]); if (!g) return fail(res, 404, 'Группа не найдена — обновите страницу');
    if (m === 'PATCH') { const n = nm((await readJsonBody(req) || {}).name); if (!n) return fail(res, 400, 'Укажите название группы'); if (same(n, g)) return fail(res, 400, 'Такая группа уже есть'); g.name = n; return out(); }
    if (m === 'DELETE') { G.splice(G.indexOf(g), 1); for (const j of Object.values(db.jobs || {})) if (j.groupId === g.id) j.groupId = null; return out(); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Быстрая смета»: the base of works and materials (a material belongs to one or more works; a work has any number of materials)
     and the estimates made of them */
  if (p[1] === 'est') {
    const E = db.est = db.est && typeof db.est === 'object' ? db.est : {}; ['works', 'mats', 'sheets'].forEach(k => { if (!Array.isArray(E[k])) E[k] = []; });
    const now = new Date().toISOString(), str = (v, n) => String(v ?? '').trim().slice(0, n), num = v => { const x = Number(String(v ?? '').replace(',', '.').replace(/\s/g, '')); return isFinite(x) && x >= 0 ? Math.round(x * 100) / 100 : 0; };
    const baseEd = !FIELD(user) && user.role !== 'executor';
    const save = () => { const e = ctx(); writeJSON(e.file, e.db); e.stamp = stamp(e.file); };
    const out = () => send(res, 200, { works: E.works, mats: E.mats, sheets: E.sheets.filter(x => !FIELD(user) || x.by === user.id || x.shared), canBase: baseEd });
    if (m === 'GET' && !p[2]) return out();
    const kind = p[2];
    if (kind === 'works' || kind === 'mats') {
      if (!baseEd) return fail(res, 403, 'Базу работ и материалов меняют сотрудники офиса, руководитель или администратор');
      const L = E[kind], label = kind === 'works' ? 'Работа' : 'Материал';
      const clean = (b, o = {}) => { const r = { name: str(b.name ?? o.name, 200), unit: str(b.unit ?? o.unit, 20), price: num(b.price ?? o.price) };
        if (kind === 'mats') r.works = [...new Set((Array.isArray(b.works) ? b.works : o.works || []).map(String))].filter(id => E.works.some(w => w.id === id)); return r; };
      const dup = (n, self) => L.find(x => x !== self && x.name.toLowerCase() === n.toLowerCase());
      if (m === 'POST' && !p[3]) { const b = await readJsonBody(req) || {}, r = clean(b); if (!r.name) return fail(res, 400, 'Укажите наименование'); if (dup(r.name)) return fail(res, 400, label + ' «' + r.name + '» уже есть в базе'); if (L.length >= 20000) return fail(res, 400, 'Слишком много записей');
        // a new work may be given its materials at once
        const it = { id: newId(), ...r, at: now, by: user.id }; L.push(it);
        if (kind === 'works' && Array.isArray(b.mats)) E.mats.forEach(x => { if (b.mats.includes(x.id) && !x.works.includes(it.id)) x.works.push(it.id); });
        save(); return send(res, 200, { id: it.id, works: E.works, mats: E.mats }); }
      const it = p[3] && L.find(x => x.id === p[3]); if (!it) return fail(res, 404, label + ' не найден' + (kind === 'works' ? 'а' : '') + ' — обновите страницу');
      if (m === 'PATCH') { const b = await readJsonBody(req) || {}, r = clean(b, it); if (!r.name) return fail(res, 400, 'Укажите наименование'); if (dup(r.name, it)) return fail(res, 400, label + ' «' + r.name + '» уже есть в базе'); Object.assign(it, r);
        if (kind === 'works' && Array.isArray(b.mats)) E.mats.forEach(x => { const has = x.works.includes(it.id), want = b.mats.includes(x.id); if (want && !has) x.works.push(it.id); if (!want && has) x.works = x.works.filter(w => w !== it.id); });
        save(); return send(res, 200, { ok: true, works: E.works, mats: E.mats }); }
      if (m === 'DELETE') { L.splice(L.indexOf(it), 1); if (kind === 'works') E.mats.forEach(x => { x.works = x.works.filter(w => w !== it.id); }); save(); return send(res, 200, { ok: true, works: E.works, mats: E.mats }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    if (kind === 'sheets') {
      const cleanRows = rows => (Array.isArray(rows) ? rows : []).slice(0, 1000).map(r => ({ id: str(r.id, 40) || newId(), workId: str(r.workId, 40), name: str(r.name, 200), unit: str(r.unit, 20), price: num(r.price), qty: num(r.qty),
        mats: (Array.isArray(r.mats) ? r.mats : []).slice(0, 100).map(x => ({ id: str(x.id, 40) || newId(), matId: str(x.matId, 40), name: str(x.name, 200), unit: str(x.unit, 20), price: num(x.price), qty: num(x.qty), hand: !!x.hand })) }));
      const clean = (b, o = {}) => ({ name: str(b.name ?? o.name, 200) || 'Смета', workOnly: b.workOnly !== undefined ? !!b.workOnly : !!o.workOnly, shared: b.shared !== undefined ? !!b.shared : o.shared !== false, rows: b.rows !== undefined ? cleanRows(b.rows) : o.rows || [] });
      if (m === 'POST' && !p[3]) { if (E.sheets.length >= 5000) return fail(res, 400, 'Слишком много смет'); const it = { id: newId(), ...clean(await readJsonBody(req) || {}), by: user.id, at: now, upd: now }; E.sheets.unshift(it); save(); return send(res, 200, { id: it.id, sheet: it }); }
      const it = p[3] && E.sheets.find(x => x.id === p[3]); if (!it || (FIELD(user) && it.by !== user.id && !it.shared)) return fail(res, 404, 'Смета не найдена — обновите страницу');
      const mine = it.by === user.id || canEdit(user);
      if (m === 'PATCH') { if (!mine && !baseEd) return fail(res, 403, 'Смету меняет её автор'); Object.assign(it, clean(await readJsonBody(req) || {}, it), { upd: now, updBy: user.id }); save(); return send(res, 200, { ok: true, sheet: it }); }
      if (m === 'DELETE') { if (!mine) return fail(res, 403, 'Удалить смету может её автор, руководитель или администратор'); E.sheets.splice(E.sheets.indexOf(it), 1); save(); return send(res, 200, { ok: true }); }
      return fail(res, 405, 'Метод не поддерживается');
    }
    return fail(res, 404, 'Не найдено');
  }
  /* «Задачи сотрудникам»: a manager creates a task (nobody is assigned), then assigns an employee, the dates and the transport
     («своим ходом» or a vehicle of the company); the employee (or a manager) marks it done */
  /* «Новое для вас»: the keys (et:<id>, job:<id>, note:<id>, task:<id>) of the assigned works and tasks the user has seen;
     «init» — the first time: the old ones are marked seen at once */
  /* «Новое»: when the user last opened a section (Счета, Приходы, Чеки, …): what was added by others after it is highlighted until he opens it */
  if (p[1] === 'seensec') {
    db.seenSec = db.seenSec && typeof db.seenSec === 'object' ? db.seenSec : {};
    const now = new Date().toISOString(), fresh = !db.seenSec[user.id], S0 = db.seenSec[user.id] = db.seenSec[user.id] || { init: now, secs: {} };
    if (m === 'POST') { const b = await readJsonBody(req) || {}, sec = String(b.sec || ''); if (!/^[a-z]{2,12}$/.test(sec)) return fail(res, 400, 'Неизвестный раздел');
      S0.secs[sec] = now; { const e = ctx(); writeJSON(e.file, e.db); e.stamp = stamp(e.file); } }   // no new revision: the others need not reload
    else if (fresh) { const e = ctx(); writeJSON(e.file, e.db); e.stamp = stamp(e.file); }
    return send(res, 200, { init: S0.init, secs: S0.secs, now });
  }
  if (p[1] === 'seen' && m === 'POST') {
    const b = await readJsonBody(req) || {}, keys = (Array.isArray(b.keys) ? b.keys : []).map(String).filter(k => /^(et|job|note|task):[\w-]{1,40}$/.test(k)).slice(0, 5000);
    db.seenItems = db.seenItems && typeof db.seenItems === 'object' ? db.seenItems : {};
    const S0 = db.seenItems[user.id] = db.seenItems[user.id] || { init: new Date().toISOString(), keys: {} }, now = new Date().toISOString();
    keys.forEach(k => { S0.keys[k] = now; });
    const K = Object.entries(S0.keys); if (K.length > 5000) S0.keys = Object.fromEntries(K.sort((a, b) => b[1].localeCompare(a[1])).slice(0, 4000));
    { const e = ctx(); writeJSON(e.file, e.db); e.stamp = stamp(e.file); }   // no new revision: the others need not reload
    return send(res, 200, { ok: true, init: S0.init, keys: Object.keys(S0.keys) });
  }
  /* «Отчёты из Д2» (Дополнительные модули): the brigade of Д2 → a user of the system; a report «Работы приняты» marks the point of a work done
     by that user at the time of the report */
  if (p[1] === 'd2') {
    if (!HEAD(user)) return fail(res, 403, 'Отчёты из Д2 загружает руководитель или администратор');
    // a brigade is a user of the system or a contractor of «Контрагенты» («cp:<id>»)
    const M = db.d2map = db.d2map && typeof db.d2map === 'object' ? db.d2map : {}, staffOk = id => orgUsers().some(u => u.id === id && !u.sys) || (String(id).startsWith('cp:') && !!(db.counterparties || {})[String(id).slice(3)]);
    if (p[2] === 'map') {
      if (m === 'GET') return send(res, 200, { map: M, log: (db.d2log || []).slice(-30).reverse() });
      if (m === 'PUT') { const b = await readJsonBody(req) || {}, src = b.map && typeof b.map === 'object' ? b.map : {}, out = {};
        for (const [k, v] of Object.entries(src).slice(0, 500)) { const key = String(k).trim().slice(0, 200); if (key && staffOk(String(v))) out[key] = String(v); }
        db.d2map = out; saveDb(); return send(res, 200, { map: out, log: (db.d2log || []).slice(-30).reverse() }); }
    }
    if (p[2] === 'apply' && m === 'POST') {
      const b = await readJsonBody(req) || {}, rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 20000), now = new Date().toISOString(), file = String(b.file || '').slice(0, 200);
      const jobId = b.jobId ? String(b.jobId) : '', scopeJob = jobId ? db.jobs[jobId] : null;
      if (jobId && !scopeJob) return fail(res, 400, 'Работа для закрытия точек не найдена');
      const d2done = db.d2done = db.d2done && typeof db.d2done === 'object' ? db.d2done : {};
      // «какая работа»: строки отчёта закрывают/обновляют точки только выбранной работы; точки других работ убираются
      const allByNo = new Map(), byNo = scopeJob ? new Map() : allByNo, addTo = (map, k, item) => { if (!map.has(k)) map.set(k, []); if (!map.get(k).some(x => x.pl === item.pl)) map.get(k).push(item); };
      for (const [jid, j] of Object.entries(db.jobs || {})) for (const pl of j.places || []) {
        const keys = new Set([pl.dtNo, String(pl.label || '').split(' · ')[0]].filter(Boolean).map(x => String(x).trim()));
        for (const k of keys) for (const part of [k, ...k.split('/')]) { const kk = part.trim(); if (!kk) continue; const item = { jid, j, pl }; addTo(allByNo, kk, item); if (scopeJob && jid === jobId) addTo(byNo, kk, item); } }
      const res2 = [], touched = new Set(); let done = 0, updated = 0;
      // данные выполнения по строке Д2: отчёт — источник истины о выполненной точке (дата/время, исполнитель, ссылка);
      // прежний исполнитель заменяется, а не добавляется в историю: иначе после загрузки отчёта счётчики завышаются
      const applyRow = ({ jid, j, pl }, cp, uid, cpUser, at, brigade, link) => {
        if (Array.isArray(pl.cpDoneHist) && pl.cpDoneHist.some(h => h && h.source === 'd2-update')) {
          pl.cpDoneHist = pl.cpDoneHist.filter(h => !(h && h.source === 'd2-update'));
          if (!pl.cpDoneHist.length) delete pl.cpDoneHist;
        }
        pl.doneAt = at || pl.doneAt || now;
        pl.doneBy = cp ? null : uid;
        if (cp) { pl.doneByCp = cp; pl.cpAssignee = cp; if (cpUser) pl.assignee = cpUser.id; else delete pl.assignee; }
        else { delete pl.doneByCp; delete pl.cpAssignee; pl.assignee = uid; }
        const addWorker = u => { if (u && FIELD(u)) { j.workers = Array.isArray(j.workers) ? j.workers : []; if (!j.workers.includes(u.id)) j.workers.push(u.id); } };
        if (cp) addWorker(cpUser); else addWorker(orgUsers().find(u => u.id === uid) || null);
        pl.reportAt = now; pl.reportBy = user.id; pl.d2 = { link: String(link || '').slice(0, 500), brigade, file, at: now, by: user.id };
        j.updatedAt = now; j.updatedBy = user.id; touched.add(jid);
      };
      // сохраняем результат применённой строки Д2 для подсчёта выполненных у подрядчика (одна строка — одна точка работы)
      const keepD2 = (arr, row, cp, uid, brigade) => {
        const no = String(row.no || '').trim(); if (!no) return;
        const seenJ = new Set();
        for (const x of arr) { if (seenJ.has(x.jid)) continue; seenJ.add(x.jid); const pl = x.pl;
          d2done[x.jid + '|' + no] = { jobId: x.jid, no, cpId: cp || '', uid: uid || '', brigade: String(brigade || ''), at: pl.doneAt || now, loadedAt: now, by: user.id, file, link: String(row.link || '').slice(0, 500), jobTitle: String(x.j.title || ''), placeId: String(pl.id || ''), label: String(pl.label || ''), addr: String(pl.addr || ''), ptype: String(pl.ptype || ''), lat: Number(pl.lat) || 0, lng: Number(pl.lng) || 0, notWorking: !!pl.notWorking };
          db.d2active = true;
        }
      };
      for (const r of rows) {
        const no = String(r.no || '').trim(), brigade = String(r.brigade || '').trim(), uid = M[brigade], at = Date.parse(r.at) ? new Date(r.at).toISOString() : null;
        const out = { no, brigade };
        if (!no) continue;
        // the point is done when the report or the request says «Работы приняты» or «Заявка закрыта»
        if (!/работы\s+приняты|заявка\s+закрыта/i.test(String(r.status || ''))) { res2.push({ ...out, st: 'notaccepted' }); continue; }
        if (!uid) { res2.push({ ...out, st: 'nobrigade' }); continue; }
        const L = byNo.get(no) || []; if (!L.length) { const other = scopeJob ? (allByNo.get(no) || []) : []; res2.push(other.length ? { ...out, st: 'otherjob', job: other[0].j.no } : { ...out, st: 'nopoint' }); continue; }
        const cp = String(uid).startsWith('cp:') && db.counterparties[String(uid).slice(3)] ? String(uid).slice(3) : null;
        const cpUser = cp ? (orgUsers().find(u => u.cpId === cp && !u.blocked) || null) : null;
        const open = L.filter(x => !x.pl.doneAt);
        if (open.length) {
          for (const x of open) { applyRow(x, cp, uid, cpUser, at, brigade, r.link); done++; }
          keepD2(open, r, cp, uid, brigade);
          res2.push({ ...out, st: 'done', job: open[0].j.no, n: open.length });
        } else {
          // уже выполненные точки тоже обновляем по отчёту (дата, исполнитель, ссылка), а не пропускаем
          for (const x of L) { applyRow(x, cp, uid, cpUser, at, brigade, r.link); updated++; }
          keepD2(L, r, cp, uid, brigade);
          res2.push({ ...out, st: 'updated', job: L[0].j.no, n: L.length });
        }
      }
      // the works follow their points: in work after the first, done when all are closed (as when an employee closes them)
      for (const jid of touched) { const j = db.jobs[jid], all = j.places || [], left = all.filter(x => !x.doneAt).length;
        if (!left && j.status !== 'done') Object.assign(j, { status: 'done', doneAt: now, doneBy: user.id });
        else if (left && (j.status === 'new' || j.status === 'wait')) Object.assign(j, { status: 'work', startedAt: now, startedBy: user.id }); }
      const cnt = k => res2.filter(x => x.st === k).length;
      const sum = { at: now, by: user.id, file, jobId: scopeJob ? jobId : '', jobTitle: scopeJob ? scopeJob.title : '', rows: rows.length, done, updated, already: cnt('already'), otherjob: cnt('otherjob'), nopoint: cnt('nopoint'), nobrigade: cnt('nobrigade'), notaccepted: cnt('notaccepted'), jobs: touched.size };
      db.d2log = (Array.isArray(db.d2log) ? db.d2log : []).concat(sum).slice(-200);
      saveDb(); return send(res, 200, { ...sum, results: res2, rev: db.rev });
    }
    return fail(res, 404, 'Не найдено');
  }
  /* the requisites of the own organization (the administrator): for the documents — накладная М-15 and others */
  /* «Проверка чеков»: the receipt from the FNS by the data of its QR code, through proverkacheka.com (the service gives the goods,
     the seller, its INN and the total). The token of the service is entered by the administrator and kept encrypted; it is never sent
     to the browser. The answers are kept by the QR data, so one receipt costs one request. */
  if (p[1] === 'checkapi') {
    db.meta = db.meta || {}; const C = db.meta.checkApi || null, tok = () => { const v = C && C.tok && vaultDec(C.tok); return v && v.t || ''; };
    if (m === 'GET' && !p[2]) return send(res, 200, { set: !!tok(), at: C && C.at || null, by: C && C.by || null, tail: tok() ? tok().slice(-4) : '' });
    if (m === 'PUT' && !p[2]) { if (user.role !== 'admin') return fail(res, 403, 'Токен вносит администратор');
      const b = await readJsonBody(req) || {}, v = String(b.token || '').trim().slice(0, 200);
      if (!v) { delete db.meta.checkApi; saveDb(); return send(res, 200, { set: false, rev: db.rev }); }
      if (!/^[\w.\-]{8,200}$/.test(v)) return fail(res, 400, 'Токен — строка из букв, цифр, точек и дефисов');
      db.meta.checkApi = { tok: vaultEnc({ t: v }), at: new Date().toISOString(), by: user.id }; saveDb(); return send(res, 200, { set: true, tail: v.slice(-4), rev: db.rev }); }
    if (m === 'POST' && p[2] === 'receipt') {
      const b = await readJsonBody(req) || {}, raw = String(b.qrraw || '').trim().slice(0, 300);
      if (!/(^|&)fn=\d+/.test(raw) || !/(^|&)fp=\d+/.test(raw) || !/(^|&)i=\d+/.test(raw)) return fail(res, 400, 'Это не QR-код кассового чека');
      const T = tok(); if (!T) return fail(res, 409, 'Токен проверки чеков не указан — Администрирование → Проверка чеков');
      db.checkCache = db.checkCache && typeof db.checkCache === 'object' ? db.checkCache : {};
      const norm = j => { const its = Array.isArray(j.items) ? j.items : [];
        return { seller: String(j.user || j.retailPlace || '').trim(), inn: String(j.userInn || '').trim(), place: String(j.retailPlace || '').trim(), date: String(j.dateTime || '').slice(0, 10), total: (Number(j.totalSum) || 0) / 100,
          items: its.map(x => ({ name: String(x.name || '').trim(), qty: Number(x.quantity) || 0, price: (Number(x.price) || 0) / 100, sum: (Number(x.sum) || 0) / 100 })).filter(x => x.name) }; };
      if (db.checkCache[raw]) return send(res, 200, { ok: true, cached: true, ...db.checkCache[raw].r });
      let r, j;
      try { r = await fetch(process.env.CHECKAPI_URL || 'https://proverkacheka.com/api/v1/check/get', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: T, qrraw: raw }).toString(), signal: AbortSignal.timeout(25000) }); j = await r.json(); }
      catch (e) { return fail(res, 502, 'Сервис проверки чеков не ответил: ' + (e && e.message || e)); }
      const MSG = { 0: 'Чек некорректен', 2: 'Данные чека пока не получены из ФНС — попробуйте позже', 3: 'Закончился лимит запросов сервиса проверки чеков', 4: 'Сервис просит подождать перед следующим запросом', 5: 'Ошибка сервиса проверки чеков' };
      if (!j || j.code !== 1 || !j.data || !j.data.json) return fail(res, 422, (MSG[j && j.code] || 'Чек не найден') + (j && typeof j.data === 'string' ? ': ' + j.data.slice(0, 200) : ''));
      const out = norm(j.data.json); db.checkCache[raw] = { at: new Date().toISOString(), by: user.id, r: out };
      const ks = Object.keys(db.checkCache); if (ks.length > 3000) ks.slice(0, ks.length - 3000).forEach(k => delete db.checkCache[k]);
      msgSave(); return send(res, 200, { ok: true, ...out });   // the cache is not a change of the data (no new revision)
    }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'orgreq') {
    if (m === 'GET') return send(res, 200, { req: (db.meta || {}).orgReq || {} });
    if (m === 'PUT') { if (user.role !== 'admin') return fail(res, 403, 'Реквизиты организации вносит администратор');
      const b = await readJsonBody(req) || {}, out = {}; for (const [k, v] of Object.entries(b.req || {}).slice(0, 40)) if (/^[a-zA-Z]{2,20}$/.test(k)) out[k] = String(v ?? '').trim().slice(0, 500);
      db.meta = db.meta || {}; db.meta.orgReq = { ...out, at: new Date().toISOString(), by: user.id }; saveDb(); return send(res, 200, { req: db.meta.orgReq, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* другие подписанты заказчика для актов: список хранится в реквизитах организации, доступен руководителю/офису/администратору */
  if (p[1] === 'act-signers') {
    if (!HEAD(user)) return fail(res, 403, 'Подписантов актов ведёт руководитель или администратор');
    const meta = db.meta = db.meta || {}, L = Array.isArray(meta.actSigners) ? meta.actSigners : [];
    if (m === 'GET') return send(res, 200, { list: actSavedSigners(db), defaultSignerId: actDefaultSignerId(db) });
    if (p[2] === 'default' && (m === 'PUT' || m === 'POST')) {
      const b = await readJsonBody(req) || {}, want = String(b.id || '').trim();
      if (want && want !== 'default') { if (!L.some(e => e && e.id === want)) return fail(res, 404, 'Подписант не найден — обновите страницу'); meta.actDefaultSigner = want; }
      else delete meta.actDefaultSigner;
      meta.actSigners = L; saveDb();
      return send(res, 200, { ok: true, defaultSignerId: actDefaultSignerId(db), list: actSavedSigners(db), rev: db.rev });
    }
    if (m === 'POST') {
      if (L.length >= 50) return fail(res, 400, 'Слишком много подписантов');
      const f = actSignerFields(await readJsonBody(req));
      if (!f.rep || !f.basis || !f.position || !f.signer) return fail(res, 400, 'Заполните представителя в родительном падеже, основание, должность и подпись');
      const x = { id: newId(), ...f, at: new Date().toISOString(), by: user.id }; L.push(x); meta.actSigners = L; saveDb();
      return send(res, 200, { ok: true, item: x, list: actSavedSigners(db), defaultSignerId: actDefaultSignerId(db), rev: db.rev });
    }
    const x = p[2] && L.find(e => e && e.id === p[2]);
    if (!x) return fail(res, 404, 'Подписант не найден — обновите страницу');
    if (m === 'PUT') {
      const f = actSignerFields(await readJsonBody(req));
      if (!f.rep || !f.basis || !f.position || !f.signer) return fail(res, 400, 'Заполните представителя в родительном падеже, основание, должность и подпись');
      Object.assign(x, f, { upd: new Date().toISOString(), updBy: user.id }); meta.actSigners = L; saveDb();
      return send(res, 200, { ok: true, item: x, list: actSavedSigners(db), defaultSignerId: actDefaultSignerId(db), rev: db.rev });
    }
    if (m === 'DELETE') { meta.actSigners = L.filter(e => e !== x); if (meta.actDefaultSigner === x.id) delete meta.actDefaultSigner; saveDb(); return send(res, 200, { ok: true, list: actSavedSigners(db), defaultSignerId: actDefaultSignerId(db), rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* «Накладная на отпуск материалов на сторону» (форма М-15) — to a contractor of «Контрагенты» for a work */
  if (p[1] === 'm15') {
    if (!HEAD(user)) return fail(res, 403, 'Накладные М-15 оформляет руководитель или администратор');
    const L = db.m15 = Array.isArray(db.m15) ? db.m15 : [], now = new Date().toISOString(), str = (v, n) => String(v ?? '').trim().slice(0, n);
    const clean = (b, o = {}) => ({ date: /^\d{4}-\d{2}-\d{2}$/.test(b.date ?? '') ? b.date : o.date || now.slice(0, 10), cpId: b.cpId !== undefined ? (db.counterparties[b.cpId] ? String(b.cpId) : '') : o.cpId || '', jobId: b.jobId !== undefined ? (db.jobs[b.jobId] ? String(b.jobId) : '') : o.jobId || '',
      vat: ['20', '10', '0', 'none', 'in20'].includes(String(b.vat ?? o.vat ?? 'none')) ? String(b.vat ?? o.vat ?? 'none') : 'none',
      noCost: b.noCost !== undefined ? b.noCost === true : !!o.noCost,
      basis: str(b.basis ?? o.basis, 300), via: str(b.via ?? o.via, 200), sender: str(b.sender ?? o.sender, 200), receiver: str(b.receiver ?? o.receiver, 200), opCode: str(b.opCode ?? o.opCode, 20),
      corr: str(b.corr ?? o.corr, 40), corrCode: str(b.corrCode ?? o.corrCode, 40), allowed: str(b.allowed ?? o.allowed, 200), chief: str(b.chief ?? o.chief, 200), issued: str(b.issued ?? o.issued, 200), received: str(b.received ?? o.received, 200),
      lines: (Array.isArray(b.lines) ? b.lines : o.lines || []).slice(0, 300).map(x => ({ name: str(x.name, 300), code: str(x.code, 60), unit: str(x.unit, 20), ucode: str(x.ucode, 10), qty: Math.max(0, Number(x.qty) || 0), price: (b.noCost !== undefined ? b.noCost === true : !!o.noCost) ? 0 : Math.max(0, Number(x.price) || 0), acct: str(x.acct, 20), ...(x.ptype ? { ptype: str(x.ptype, 100) } : {}) })).filter(x => x.name) });
    if (m === 'GET') return send(res, 200, { list: L.slice(-500).reverse() });
    if (m === 'POST' && !p[2]) { const b = await readJsonBody(req) || {}, c = clean(b); if (!c.cpId) return fail(res, 400, 'Выберите подрядчика (получателя)'); if (!c.lines.length) return fail(res, 400, 'Добавьте хотя бы один материал');
      // the number by order (shown as 00001); a number typed by hand is kept if it is free
      const want = Math.round(Number(b.no) || 0), no = want > 0 && !L.some(x => x.no === want) ? want : Math.max(0, ...L.map(x => x.no || 0)) + 1;
      const it = { id: newId(), no, ...c, at: now, by: user.id }; L.push(it); saveDb(); return send(res, 200, { item: it, rev: db.rev }); }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x) return fail(res, 404, 'Накладная не найдена');
    if (m === 'PATCH') { const b = await readJsonBody(req) || {}; Object.assign(x, clean(b, x), { upd: now, updBy: user.id }); if (b.no && Number(b.no) > 0) { const n2 = Math.round(Number(b.no)); if (L.some(e => e !== x && e.no === n2)) return fail(res, 409, `Накладная № ${String(n2).padStart(5, '0')} уже есть`); x.no = n2; } saveDb(); return send(res, 200, { item: x, rev: db.rev }); }
    if (m === 'DELETE') { if (user.role !== 'admin') return fail(res, 403, 'Удалять накладные может только администратор'); L.splice(L.indexOf(x), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  // the tasks of «Задачи сотрудникам» from «Планирование работ» are kept in step with the planning at every save of it; this — a manual resync
  // «Закрыть задачи по планированию»: the responsible of the work closes at once all open tasks of the planning that have begun (start ≤ today)
  if (p[1] === 'jobs' && p[3] === 'plan-close' && m === 'POST') {
    const j = db.jobs && db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена');
    if (!mayClosePlan(user, j)) return fail(res, 403, j.respId ? 'Закрыть задачи по планированию может только ответственный за работу' : 'Ответственный за работу не назначен — закрывает руководитель');
    const tz = (db.reqCfg && db.reqCfg.tz) || process.env.TZ || 'Europe/Moscow', today = new Date().toLocaleDateString('en-CA', { timeZone: tz }), now = new Date().toISOString();
    let n = 0; for (const t of (Array.isArray(db.etasks) ? db.etasks : [])) if (t.planKey && t.planKey.startsWith(p[2] + '|') && !t.done && t.start && t.start <= today) { t.done = true; t.doneAt = now; t.doneBy = user.id; t.upd = now; n++; }
    if (n) saveDb(); return send(res, 200, { ok: true, closed: n, rev: db.rev });
  }
  if (p[1] === 'jobs' && p[3] === 'plan-tasks' && m === 'POST') {
    const j = db.jobs && db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена'); if (!mayEditJob(user, j)) return fail(res, 403, 'Недостаточно прав');
    const r = jpSyncTasks(j, user, p[2]); if (r.made || r.upd || r.del) saveDb(); return send(res, 200, { ok: true, ...r, rev: db.rev });
  }
  if (p[1] === 'etasks') {
    const L = db.etasks = Array.isArray(db.etasks) ? db.etasks : [], now = new Date().toISOString(), str = (v, n) => String(v ?? '').trim().slice(0, n);
    const dOk = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    const staffOk = id => orgUsers().some(u => u.id === id && !u.sys && !u.blocked);
    const vehOk = v => v === 'self' || !!(db.vehicles && db.vehicles[v]);
    // the place of the work (optional) and the photos that are needed: the names, one per photo
    const geo = (b, t) => { if (!('lat' in b) && !('lng' in b)) return null; if (b.lat === '' || b.lat == null) { t.lat = null; t.lng = null; return null; }
      const la = Number(b.lat), ln = Number(b.lng); if (!(isFinite(la) && isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180 && (la || ln))) return 'Неверные координаты — например 55.751244, 37.618423';
      t.lat = Math.round(la * 1e6) / 1e6; t.lng = Math.round(ln * 1e6) / 1e6; return null; };
    const specOf = v => [...new Set((Array.isArray(v) ? v : String(v || '').split(/\n/)).map(x => String(x).trim().slice(0, 100)).filter(Boolean))].slice(0, 20);
    if (m === 'POST' && !p[2]) {
      if (!HEAD(user)) return fail(res, 403, 'Задачи создают руководители');
      const b = await readJsonBody(req) || {}, title = str(b.title, 300); if (!title) return fail(res, 400, 'Укажите, что нужно сделать');
      const start = dOk(b.start) ? b.start : '', end = dOk(b.end) ? b.end : start; if (start && end < start) return fail(res, 400, 'Окончание раньше начала');
      if (L.length >= 20000) L.splice(0, L.length - 19000);
      const t = { id: newId(), no: Math.max(0, ...L.map(x => x.no || 0)) + 1, title, note: str(b.note, 5000), start, end, assignee: null, vehicle: '', jobId: b.jobId && db.jobs[b.jobId] ? b.jobId : null, done: false, by: user.id, at: now, lat: null, lng: null, photoSpec: specOf(b.photoSpec), photos: {} };
      { const ge = geo(b, t); if (ge) return fail(res, 400, ge); }
      L.push(t); saveDb(); return send(res, 200, { ok: true, id: t.id, rev: db.rev });
    }
    const t = p[2] && L.find(x => x.id === p[2]); if (!t || (!HEAD(user) && t.assignee !== user.id)) return fail(res, 404, 'Задача не найдена — обновите страницу');
    if (m === 'PATCH') {
      const b = await readJsonBody(req) || {};
      if (!HEAD(user)) { if (Object.keys(b).some(k => !['done', 'report', 'photo', 'extra', 'extraDel'].includes(k))) return fail(res, 403, 'Сотрудник отмечает только выполнение и прикладывает фото');
        if ('report' in b) t.report = str(b.report, 3000); }
      // a photo of the list: { photo: { name, file } } — file: an uploaded file or null to remove it
      if ('photo' in b) { const ph = b.photo || {}, nm = String(ph.name || ''), spec = t.photoSpec || [];
        if (!spec.includes(nm)) return fail(res, 400, 'Такого фото нет в списке задачи');
        t.photos = t.photos && typeof t.photos === 'object' ? t.photos : {};
        if (ph.file && ph.file.id) { const f = db.files[ph.file.id]; if (!f) return fail(res, 400, 'Файл не найден — загрузите фото ещё раз'); t.photos[nm] = { id: ph.file.id, name: f.name, type: f.type, at: now, by: user.id }; }
        else delete t.photos[nm]; }
      // more photos besides the list (any number up to 50); the author of a photo or a manager removes it
      if ('extra' in b) { const ids = (Array.isArray(b.extra) ? b.extra : [b.extra]).map(x => x && x.id).filter(id => id && db.files[id]); t.extra = Array.isArray(t.extra) ? t.extra : [];
        for (const id of ids) if (t.extra.length < 50 && !t.extra.some(x => x.id === id)) t.extra.push({ id, name: db.files[id].name, type: db.files[id].type, at: now, by: user.id }); }
      if ('extraDel' in b) { const x = (t.extra || []).find(e => e.id === String(b.extraDel)); if (x && (x.by === user.id || HEAD(user))) t.extra = t.extra.filter(e => e !== x); }
      else {
        if ('title' in b) { const v = str(b.title, 300); if (!v) return fail(res, 400, 'Укажите, что нужно сделать'); t.title = v; }
        if ('note' in b) t.note = str(b.note, 5000);
        if ('start' in b) t.start = dOk(b.start) ? b.start : '';
        if ('end' in b) t.end = dOk(b.end) ? b.end : '';
        if ('jobId' in b) t.jobId = b.jobId && db.jobs[b.jobId] ? b.jobId : null;
        { const ge = geo(b, t); if (ge) return fail(res, 400, ge); }
        if ('photoSpec' in b) t.photoSpec = specOf(b.photoSpec);
        if ('assignee' in b) {
          if (b.assignee) { if (!staffOk(b.assignee)) return fail(res, 400, 'Сотрудник не найден');
            const v = String(b.vehicle ?? t.vehicle ?? ''); if (!vehOk(v)) return fail(res, 400, 'Выберите транспорт или «Своим ходом»');
            if (!t.start) return fail(res, 400, 'Укажите дату, на которую назначается задача');
            if (t.assignee !== b.assignee) { t.assignedAt = now; t.assignedBy = user.id; }
            t.assignee = b.assignee; t.vehicle = v; }
          else { t.assignee = null; t.vehicle = ''; t.assignedAt = null; t.assignedBy = null; t.done = false; t.doneAt = null; t.doneBy = null; }
        } else if ('vehicle' in b && t.assignee) { if (!vehOk(String(b.vehicle))) return fail(res, 400, 'Выберите транспорт или «Своим ходом»'); t.vehicle = String(b.vehicle); }
        if (t.start && t.end && t.end < t.start) t.end = t.start; if (t.start && !t.end) t.end = t.start;
      }
      if ('done' in b && t.planKey) return fail(res, 403, 'Задачу из планирования работ закрывает ответственный за работу — кнопкой «Закрыть задачи» в планировании');
      if ('done' in b) { if (!t.assignee && b.done) return fail(res, 400, 'Сначала назначьте задачу сотруднику');
        const miss = (t.photoSpec || []).filter(n => !(t.photos || {})[n]); if (b.done && miss.length && !HEAD(user)) return fail(res, 400, 'Не хватает фото: ' + miss.join(', ')); t.done = !!b.done; t.doneAt = t.done ? now : null; t.doneBy = t.done ? user.id : null; }
      t.upd = now; saveDb(); return send(res, 200, { ok: true, rev: db.rev });
    }
    if (m === 'DELETE') { if (!HEAD(user)) return fail(res, 403, 'Удалить задачу может руководитель'); L.splice(L.indexOf(t), 1); saveDb(); return send(res, 200, { ok: true, rev: db.rev }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* the drafts of the forms: what a user typed in a form is kept at every change until «Сохранить» (as the write-off list);
     per user, by the key of the form; not a change of the data (no new revision) */
  if (p[1] === 'drafts') {
    db.drafts = db.drafts && typeof db.drafts === 'object' ? db.drafts : {}; const D = db.drafts[user.id] = db.drafts[user.id] || {};
    const save = () => { const e = ctx(); writeJSON(e.file, e.db); e.stamp = stamp(e.file); }, now = Date.now();
    for (const [k, v] of Object.entries(D)) if (!v || now - Date.parse(v.at) > 30 * 864e5) delete D[k];
    if (m === 'GET') return send(res, 200, { drafts: D });
    const b = await readJsonBody(req) || {}, key = String(b.key || '').slice(0, 300); if (!key) return fail(res, 400, 'Нет ключа черновика');
    if (m === 'PUT') { const s = JSON.stringify(b.data ?? null); if (s.length > 300000) return fail(res, 413, 'Черновик слишком большой');
      D[key] = { at: new Date().toISOString(), data: b.data }; const ks = Object.keys(D); if (ks.length > 100) ks.sort((a, c) => D[a].at.localeCompare(D[c].at)).slice(0, ks.length - 100).forEach(k => delete D[k]);
      save(); return send(res, 200, { ok: true, at: D[key].at }); }
    if (m === 'DELETE') { delete D[key]; save(); return send(res, 200, { ok: true }); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'msgs') {
    const L = msgList(), now = new Date().toISOString();
    db.msgRead = db.msgRead && typeof db.msgRead === 'object' ? db.msgRead : {}; const R = db.msgRead[user.id] = db.msgRead[user.id] || {};
    const out = () => { const list = L.filter(x => msgSees(user, x)).slice(-3000), jobs = {}; list.forEach(x => { if (x.jobId && db.jobs[x.jobId]) jobs[x.jobId] = db.jobs[x.jobId].title || 'Работа'; });
      return send(res, 200, { list, read: R, jobs, users: orgUsers().filter(u => !u.sys && !u.blocked).map(u => ({ id: u.id, name: u.name, role: u.role })) }); };
    if (m === 'GET' && !p[2]) return out();
    // «прочитано»: a chat is read up to now
    if (p[2] === 'read' && m === 'POST') { const b = await readJsonBody(req) || {}, c = String(b.chat || ''); if (c !== 'all' && !(c.startsWith('job:') && db.jobs[c.slice(4)]) && !(c.startsWith('u:') && c.slice(2).split('|').includes(user.id))) return fail(res, 400, 'Неизвестный чат'); R[c] = now; msgSave(); return send(res, 200, { ok: true, read: R }); }
    if (m === 'POST' && !p[2]) {
      const b = await readJsonBody(req) || {}, to = String(b.to || ''), text = String(b.text || '').trim().slice(0, 5000);
      let chat = 'all'; if (to !== 'all') { const u = orgUsers().find(x => x.id === to && !x.sys); if (!u || u.id === user.id) return fail(res, 400, 'Получатель не найден'); chat = msgChat(user.id, u.id); }
      const files = (Array.isArray(b.files) ? b.files : []).filter(f => f && db.files[f.id]).slice(0, 20).map(f => ({ id: f.id, name: String(db.files[f.id].name || f.name || 'файл').slice(0, 200), type: db.files[f.id].type || '', size: db.files[f.id].size || 0 }));
      if (!text && !files.length) return fail(res, 400, 'Напишите сообщение или прикрепите файл');
      const jobId = b.jobId && db.jobs[b.jobId] ? String(b.jobId) : null;
      if (L.length >= 50000) L.splice(0, L.length - 49000);
      const it = { id: newId(), chat, by: user.id, at: now, text, jobId, files }; L.push(it); R[msgKey(it)] = now; msgSave(); return out();
    }
    const x = p[2] && L.find(e => e.id === p[2]); if (!x || !msgSees(user, x)) return fail(res, 404, 'Сообщение не найдено');
    if (m === 'DELETE') { if (x.by !== user.id && user.role !== 'admin') return fail(res, 403, 'Удалить может автор или администратор'); L.splice(L.indexOf(x), 1); msgSave(); return out(); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'jobs' && p[3] === 'reqs') {
    const j = db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена');
    const own = it => it && it.assignee === user.id;
    const L = j.reqs = Array.isArray(j.reqs) ? j.reqs : [], now = new Date().toISOString();
    const t = (v, n) => String(v ?? '').trim().slice(0, n), day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '';
    const who = v => v && orgUsers().some(u => u.id === v) ? String(v) : '';
    const veh = v => taskVehicles(v ? [v] : [])[0] || '';
    const out = () => { j.updatedAt = now; j.updatedBy = user.id; saveDb(); return send(res, 200, { ok: true, reqs: L, workers: j.workers || [], rev: db.rev }); };
    const addWorker = id => { if (id && !(j.workers || []).includes(id)) j.workers = [...(j.workers || []), id]; };
    if (m === 'POST' && !p[4]) {
      if (!mayEditJob(user, j)) return fail(res, 403, 'Заявки добавляет руководитель или администратор');
      const b = await readJsonBody(req) || {}, text = t(b.text, 3000); if (!text) return fail(res, 400, 'Напишите, что нужно сделать');
      if (L.length >= 5000) return fail(res, 400, 'Слишком много заявок');
      const x = { id: newId(), no: (L.reduce((a, r) => Math.max(a, r.no || 0), 0) + 1), text, address: t(b.address, 500), due: day(b.due), assignee: who(b.assignee), vehicle: veh(b.vehicle), status: 'new', comment: t(b.comment, 3000), at: now, by: user.id };
      L.push(x); addWorker(x.assignee); jobLog(j, user, { t: 'req', act: 'add', no: x.no, text: x.text.slice(0, 300) }); return out();
    }
    const it = p[4] && L.find(x => x.id === p[4]); if (!it) return fail(res, 404, 'Заявка не найдена — обновите страницу');
    if (m === 'PATCH') {
      if (!(mayEditJob(user, j) || own(it))) return fail(res, 403, 'Заявку меняет руководитель, администратор или её исполнитель');
      const b = await readJsonBody(req) || {}, head = mayEditJob(user, j);
      if (head) { if (b.text !== undefined) { const v = t(b.text, 3000); if (!v) return fail(res, 400, 'Пустая заявка — удалите её'); it.text = v; }
        if (b.address !== undefined) it.address = t(b.address, 500); if (b.due !== undefined) it.due = day(b.due);
        if (b.assignee !== undefined) { it.assignee = who(b.assignee); addWorker(it.assignee); } if (b.vehicle !== undefined) it.vehicle = veh(b.vehicle); }
      if (b.comment !== undefined) it.comment = t(b.comment, 3000);
      if (b.status !== undefined && ['new', 'work', 'done'].includes(b.status)) { it.status = b.status; it.doneAt = b.status === 'done' ? now : null; it.doneBy = b.status === 'done' ? user.id : null; }
      it.editedAt = now; it.editedBy = user.id; jobLog(j, user, { t: 'req', act: 'edit', no: it.no, text: String(it.text || '').slice(0, 300), ch: Object.keys(b).filter(k => ['text', 'address', 'due', 'assignee', 'vehicle', 'comment', 'status'].includes(k)).map(k => ({ f: k, to: short(b[k]) })) }); return out();
    }
    if (m === 'DELETE') { if (!mayEditJob(user, j)) return fail(res, 403, 'Удаляет руководитель или администратор'); jobLog(j, user, { t: 'req', act: 'del', no: it.no, text: String(it.text || '').slice(0, 300) }); L.splice(L.indexOf(it), 1); return out(); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  if (p[1] === 'jobs' && p[3] === 'list' && ['todo', 'buy'].includes(p[4])) {
    const j = db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена');
    if (!(mayEditJob(user, j) || onJob(user, j))) return fail(res, 403, 'Список работы меняют руководитель, администратор и участники работы');
    const k = p[4], now = new Date().toISOString(), L = j[k] = Array.isArray(j[k]) ? j[k] : [];
    const links = a => (Array.isArray(a) ? a : []).slice(0, 20).map(l => ({ url: String(l && l.url || '').trim().slice(0, 1000), title: String(l && l.title || '').trim().slice(0, 200) }))
      .filter(l => /^https?:\/\/\S+$/i.test(l.url)).map(l => ({ ...l, title: l.title || l.url }));
    const files = a => (Array.isArray(a) ? a : []).filter(f => f && db.files[f.id]).slice(0, 20).map(f => ({ id: f.id, name: String(f.name || db.files[f.id].name).slice(0, 200), type: db.files[f.id].type }));
    const out = () => { j.updatedAt = now; j.updatedBy = user.id; saveDb(); return send(res, 200, { ok: true, list: L, rev: db.rev }); };
    if (m === 'POST' && p.length === 5) {
      const b = await readJsonBody(req), text = String(b.text || '').trim().slice(0, 2000);
      if (!text && !(b.links || []).length && !(b.files || []).length) return fail(res, 400, 'Напишите, что нужно');
      L.push({ id: newId(), text, done: false, at: now, by: user.id, ...(k === 'buy' ? { links: links(b.links), files: files(b.files) } : {}) });
      jobLog(j, user, { t: 'list', k, act: 'add', text: text.slice(0, 300) });
      return out();
    }
    const it = p[5] && L.find(x => x.id === p[5]); if (!it) return fail(res, 404, 'Пункт не найден — обновите страницу');
    if (m === 'PATCH') {
      const b = await readJsonBody(req);
      if (b.text !== undefined) { const t = String(b.text).trim().slice(0, 2000); if (!t && !(it.links || []).length && !(it.files || []).length) return fail(res, 400, 'Пустой пункт — удалите его'); it.text = t; }
      if (b.text !== undefined && String(b.text).trim() !== it.text) jobLog(j, user, { t: 'list', k, act: 'edit', text: String(b.text).trim().slice(0, 300), from: String(it.text || '').slice(0, 300) });
      if (b.done !== undefined && !!b.done !== !!it.done) jobLog(j, user, { t: 'list', k, act: b.done ? 'done' : 'undone', text: String(it.text || '').slice(0, 300) });
      if (b.done !== undefined) { it.done = !!b.done; it.doneAt = it.done ? now : null; it.doneBy = it.done ? user.id : null; }
      if (k === 'buy' && b.links !== undefined) it.links = links(b.links);
      if (k === 'buy' && b.files !== undefined) it.files = files(b.files);
      it.editedAt = now; it.editedBy = user.id;
      return out();
    }
    if (m === 'DELETE') { jobLog(j, user, { t: 'list', k, act: 'del', text: String(it.text || '').slice(0, 300) }); L.splice(L.indexOf(it), 1); return out(); }
    return fail(res, 405, 'Метод не поддерживается');
  }
  /* the addresses of the points of a work from a table (administrator): rows { no, addr } — a point is found by its object number, its name or the first part of the name */
  /* a document of a work: its title (how it is shown in the work) and the name of its file (how it is downloaded — the file itself
     gets it too); the extension of the file stays when it is not typed */
  if (p[1] === 'jobs' && p[3] === 'docs' && p[4] && m === 'PATCH') {
    const j = db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена'); if (!mayEditJob(user, j)) return fail(res, 403, 'Недостаточно прав');
    const d = (j.docs || []).find(x => x.id === p[4]); if (!d) return fail(res, 404, 'Документ не найден');
    const b = await readJsonBody(req) || {}, bad = /[\\/:*?"<>|\u0000-\u001f]/g;
    if ('title' in b) { const v = String(b.title || '').trim().slice(0, 200); if (v) d.title = v; else delete d.title; }
    if ('name' in b) { let v = String(b.name || '').replace(bad, ' ').replace(/\s+/g, ' ').trim().slice(0, 200); if (!v) return fail(res, 400, 'Имя файла не может быть пустым');
      const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(d.name || '') || [''])[0]; if (ext && !/\.[A-Za-z0-9]{1,8}$/.test(v)) v += ext;
      d.name = v; if (db.files[d.id]) db.files[d.id].name = v; }
    j.updatedAt = new Date().toISOString(); j.updatedBy = user.id; saveDb(); return send(res, 200, { ok: true, doc: d, rev: db.rev });
  }
  if (p[1] === 'jobs' && p[3] === 'addrs' && !p[4]) {
    if (m !== 'POST') return fail(res, 405, 'Метод не поддерживается');
    if (user.role !== 'admin') return fail(res, 403, 'Загружать адреса точек может только администратор');
    const j = db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена');
    const b = await readJsonBody(req) || {}, rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 20000);
    const nk = v => String(v ?? '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' '), idx = new Map();
    for (const pl of j.places || []) for (const k of [pl.dtNo, pl.label, String(pl.label || '').split(' · ')[0]]) { const n = nk(k); if (n && !idx.has(n)) idx.set(n, pl); }
    let set = 0; const notFound = [], at = new Date().toISOString();
    for (const r of rows) { const key = nk(r && r.no), addr = String(r && r.addr || '').trim().slice(0, 300); if (!key || !addr) continue; const pl = idx.get(key); if (!pl) { notFound.push(String(r.no).slice(0, 60)); continue; } if (pl.addr !== addr) { pl.addr = addr; set++; } }
    if (set) { j.updatedAt = at; j.updatedBy = user.id; saveDb(); }
    return send(res, 200, { ok: true, set, notFound: notFound.slice(0, 200), notFoundN: notFound.length, rev: db.rev });
  }
  /* перевести выполнение уже закрытых точек на другого исполнителя (сотрудника или подрядчика): руководитель/офис/администратор;
     дата/время, фото и комментарий сохраняются, прежний исполнитель теряет зачёт */
  if (p[1] === 'jobs' && p[3] === 'executors' && p.length === 4 && m === 'POST') {
    if (!HEAD(user)) return fail(res, 403, 'Переводить выполнение точек может руководитель, офис или администратор');
    const j = db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена');
    const b = await readJsonBody(req) || {}, w = String(b.who || '');
    const cp = w.startsWith('cp:') && db.counterparties[w.slice(3)] ? w.slice(3) : null;
    const u = !cp && orgUsers().find(x => x.id === w && !x.sys && !x.blocked);
    if (!cp && !u) return fail(res, 400, 'Выберите исполнителя');
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String))].slice(0, 5000);
    if (!ids.length) return fail(res, 400, 'Не выбрано ни одной точки');
    const now = new Date().toISOString(); let n = 0;
    for (const pid of ids) {
      const pl = (j.places || []).find(x => x.id === pid);
      if (!pl || !pl.doneAt) continue;
      if (transferPlaceExecutor(j, p[2], pl, cp, u, user, now)) n++;
    }
    if (!n) return fail(res, 400, 'Среди выбранных нет выполненных точек');
    saveDb(); return send(res, 200, { ok: true, count: n, rev: db.rev });
  }
  if (p[1] === 'jobs' && p[3] === 'places' && p[4]) {
    const j = db.jobs[p[2]]; if (!j) return fail(res, 404, 'Работа не найдена');
    const pl = (j.places || []).find(x => x.id === p[4]); if (!pl) return fail(res, 404, 'Точка не найдена');
    const mayReport = mayEditJob(user, j) || pl.assignee === user.id || (pl.coAssignees || []).includes(user.id) || j.leaderId === user.id;
    if (!mayReport) return fail(res, 403, 'Это не ваша точка');
    const touch = () => { pl.reportAt = new Date().toISOString(); pl.reportBy = user.id; j.updatedAt = pl.reportAt; j.updatedBy = user.id; };
    // the address of a point: the head, the office or the administrator
    if (p[5] === 'addr') { if (m !== 'PATCH') return fail(res, 405, 'Метод не поддерживается'); if (!HEAD(user)) return fail(res, 403, 'Адрес точки указывает руководитель или администратор');
      const b = await readJsonBody(req) || {}, v = String(b.addr || '').trim().slice(0, 300); if (v) pl.addr = v; else delete pl.addr; j.updatedAt = new Date().toISOString(); j.updatedBy = user.id; saveDb(); return send(res, 200, { ok: true, place: pl, rev: db.rev }); }
    pl.photos = pl.photos || {};
    // a closed point: the worker may correct it for 24 hours; after that — and always for other people's points — only the administrator.
    // «Руководитель» sees closed points but does not change them
    const adm = user.role === 'admin';
    if (pl.doneAt && m !== 'GET' && !adm) {
      if (HEAD(user) && pl.doneBy !== user.id) return fail(res, 403, 'Изменять и удалять выполненные точки может администратор');
      if (Date.now() - Date.parse(pl.doneAt) > 864e5) return fail(res, 409, 'Прошло больше суток после закрытия точки — изменить данные может администратор');
    }
    // «Скорректировать»: the employee puts the point where it really is (a tap on the map or «Я здесь»), with a comment;
    // the first place is kept in «orig», every correction — in «moves»
    if (p[5] === 'move' && m === 'POST') {
      const b = await readJsonBody(req) || {}, lat = Number(b.lat), lng = Number(b.lng);
      if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return fail(res, 400, 'Неверные координаты');
      const at = new Date().toISOString(), note = String(b.note || '').trim().slice(0, 1000), acc = isFinite(Number(b.acc)) ? Math.round(Number(b.acc)) : null;
      if (!pl.orig) pl.orig = { lat: pl.lat, lng: pl.lng };
      pl.moves = (Array.isArray(pl.moves) ? pl.moves : []).slice(-49);
      pl.moves.push({ at, by: user.id, from: [pl.lat, pl.lng], to: [lat, lng], note, acc, how: b.how === 'gps' ? 'gps' : 'map' });
      Object.assign(pl, { lat: Math.round(lat * 1e7) / 1e7, lng: Math.round(lng * 1e7) / 1e7, movedAt: at, movedBy: user.id, moveNote: note });
      j.updatedAt = at; j.updatedBy = user.id;
      saveDb(); return send(res, 200, { ok: true, place: pl, rev: db.rev });
    }
    /* the administrator marks a point done for a worker or a contractor — without the photos: who did it, when, «не работает» */
    if (p[5] === 'admindone' && m === 'POST') {
      if (!adm) return fail(res, 403, 'Отметить выполнение без фото может только администратор');
      const b = await readJsonBody(req) || {}, w = String(b.who || ''), now = new Date().toISOString();
      const cp = w.startsWith('cp:') && db.counterparties[w.slice(3)] ? w.slice(3) : null, u = !cp && orgUsers().find(x => x.id === w && !x.sys);
      if (!cp && !u) return fail(res, 400, 'Выберите, кто выполнил точку');
      const t0 = Date.parse(b.at || ''), at = isFinite(t0) && t0 <= Date.now() + 6e4 ? new Date(t0).toISOString() : now;
      if (pl.doneAt) rememberCpDone(j, pl, 'overwrite');
      Object.assign(pl, { doneAt: at, doneBy: u ? u.id : null, notWorking: !!b.notWorking, adminMark: { by: user.id, at: now, note: String(b.note || '').trim().slice(0, 1000) } });
      if (cp) { pl.doneByCp = cp; pl.cpAssignee = pl.cpAssignee || cp; } else { delete pl.doneByCp; if (!pl.assignee) pl.assignee = u.id; }
      if (b.note) pl.comment = String(pl.comment ? pl.comment + '\n' : '') + String(b.note).trim().slice(0, 1000);
      j.updatedAt = now; j.updatedBy = user.id;
      const all = j.places || [], left = all.filter(x => !x.doneAt).length;
      if (!left && j.status !== 'done') Object.assign(j, { status: 'done', doneAt: now, doneBy: user.id });
      else if (left && (j.status === 'new' || j.status === 'wait')) Object.assign(j, { status: 'work', startedAt: now, startedBy: user.id });
      saveDb(); return send(res, 200, { ok: true, place: pl, left, status: j.status, rev: db.rev });
    }
    if (p[5] === 'done' && m === 'POST') {
      const b = await readJsonBody(req), notWorking = !!b.notWorking;
      const missing = (j.photoSpec || []).filter(n => !pl.photos[n]);
      if (missing.length) return fail(res, 400, 'Не хватает фото: ' + missing.join(', '));   // photos are required even when the device does not work
      const at = new Date().toISOString(), first = !pl.doneAt;
      Object.assign(pl, { notWorking, comment: String(b.comment ?? pl.comment ?? '').slice(0, 4000) });
      if (first) { pl.doneAt = at; pl.doneBy = user.id; } else { pl.editedAt = at; pl.editedBy = user.id; }
      touch();
      // the job follows its points: in work after the first one, done when every point is closed
      const all = j.places || [], left = all.filter(x => !x.doneAt).length;
      if (!left && j.status !== 'done') Object.assign(j, { status: 'done', doneAt: at, doneBy: user.id });
      else if (left && (j.status === 'new' || j.status === 'wait')) Object.assign(j, { status: 'work', startedAt: at, startedBy: user.id });
      saveDb();
      return send(res, 200, { ok: true, place: pl, left, status: j.status, rev: db.rev });
    }
    /* the administrator deletes what was done at a point: photos, comment and the mark go, the point is again
       in the list of the employee it is assigned to */
    if (p[5] === 'done' && m === 'DELETE') {
      if (!adm) return fail(res, 403, 'Удалить выполнение точки может администратор');
      clearPlaceDone(j, pl, user);
      saveDb();
      return send(res, 200, { ok: true, place: pl, rev: db.rev });
    }
    if (p[5] === 'photo' && m === 'POST') {
      let slot = ''; try { slot = decodeURIComponent(String(req.headers['x-slot'] || '')).slice(0, 80); } catch {}
      let name = 'фото.jpg'; try { name = decodeURIComponent(String(req.headers['x-filename'] || 'фото.jpg')).replace(/[\\/\r\n"]/g, '_').slice(0, 200); } catch {}
      const type = String(req.headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
      if (!/^image\//.test(type)) return fail(res, 400, 'Нужна фотография (изображение)');
      const buf = await readBody(req, MAX_FILE); if (!buf.length) return fail(res, 400, 'Пустой файл');
      const fid = newId(); fs.writeFileSync(path.join(filesDir(), fid), buf);
      db.files[fid] = { name, type, size: buf.length, at: new Date().toISOString(), by: user.id };
      const f = { id: fid, name, type, size: buf.length, at: db.files[fid].at, by: user.id };
      const key = slot && (j.photoSpec || []).includes(slot) ? slot : '_extra';
      if (key === '_extra') pl.photos._extra = [...(pl.photos._extra || []), f].slice(-20); else pl.photos[key] = f;
      touch(); saveDb();
      return send(res, 200, { ok: true, place: pl, rev: db.rev });
    }
    if (p[5] === 'photo' && m === 'DELETE') {
      const b = await readJsonBody(req);
      if (b.slot === '_extra') pl.photos._extra = (pl.photos._extra || []).filter(f => f.id !== b.id); else delete pl.photos[String(b.slot || '')];
      touch(); saveDb();
      return send(res, 200, { ok: true, place: pl, rev: db.rev });
    }
    if (p[5] === 'comment' && m === 'PATCH') {
      const b = await readJsonBody(req); pl.comment = String(b.comment || '').slice(0, 4000); touch(); saveDb();
      return send(res, 200, { ok: true, place: pl, rev: db.rev });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }

  /* акты выполненных работ с подрядчиком (ИП или самозанятый): настройки по умолчанию и Word-файл;
     адреса берутся только из сделанных точек этого подрядчика */
  if (p[1] === 'counterparties' && p[3] === 'act' && ['ip', 'sz', 'dog', 'ds', 'ipdog', 'ipds'].includes(p[4]) && p.length === 5) {
    if (!HEAD(user)) return fail(res, 403, 'Акты с подрядчиками составляет руководитель или администратор');
    const found = db.counterparties[p[2]]; if (!found) return fail(res, 404, 'Контрагент не найден');
    const c = { ...found, id: p[2] };
    const routeKind = p[4], modernIp = routeKind === 'ipdog' || routeKind === 'ipds', kind = routeKind === 'ip' || modernIp ? 'ip' : 'sz', docKind = routeKind === 'ds' || routeKind === 'ipds' ? 'ds' : 'dog';
    if (m === 'GET') { const defs = actDefaults(db, c, kind, docKind, modernIp); defs.routeKind = routeKind; return send(res, 200, { defaults: defs }); }
    if (m !== 'POST') return fail(res, 405, 'Метод не поддерживается');
    const b = await readJsonBody(req) || {}, defC = actCustomerDefaults(db), defP = actContractorFor(c, kind, docKind, modernIp);
    const has = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k), pick = (o, k, base, n) => actTxt(has(o, k) ? o[k] : base, n);
    const cs = b.customer && typeof b.customer === 'object' ? b.customer : {}, ps = b.contractor && typeof b.contractor === 'object' ? b.contractor : {};
    const cust = { full: pick(cs, 'full', defC.full, 400), short: pick(cs, 'short', defC.short, 250), ogrn: actDig(pick(cs, 'ogrn', defC.ogrn, 30), 15), inn: actDig(pick(cs, 'inn', defC.inn, 30), 12), kpp: actDig(pick(cs, 'kpp', defC.kpp, 30), 9),
      addr: pick(cs, 'addr', defC.addr, 400), paddr: pick(cs, 'paddr', defC.paddr, 400), phone: pick(cs, 'phone', defC.phone, 120), email: pick(cs, 'email', defC.email, 200), bank: pick(cs, 'bank', defC.bank, 400),
      bik: actDig(pick(cs, 'bik', defC.bik, 30), 9), acc: actDig(pick(cs, 'acc', defC.acc, 40), 30), corr: actDig(pick(cs, 'corr', defC.corr, 40), 30), okpo: actDig(pick(cs, 'okpo', defC.okpo, 20), 10),
      rep: pick(cs, 'rep', defC.rep, 400), basis: pick(cs, 'basis', defC.basis, 200) || 'Устава', position: pick(cs, 'position', defC.position, 250), signer: pick(cs, 'signer', defC.signer, 160) };
    const ipRole = kind === 'ip' ? (pick(ps, 'role', defP.role, 150) || 'Индивидуальный предприниматель') : '';
    const con = { fio: pick(ps, 'fio', defP.fio, 250), shortName: kind === 'ip' ? (pick(ps, 'shortName', defP.shortName, 300) || defP.shortName || '') : '', ogrnip: kind === 'ip' ? (actDig(pick(ps, 'ogrnip', defP.ogrnip, 30), 15) || defP.ogrnip || '') : '',
      addr: pick(ps, 'addr', defP.addr, 400), paddr: pick(ps, 'paddr', defP.paddr, 400), passport: pick(ps, 'passport', defP.passport, 500), phone: pick(ps, 'phone', defP.phone, 120), email: pick(ps, 'email', defP.email, 200), bank: pick(ps, 'bank', defP.bank, 400),
      bik: actDig(pick(ps, 'bik', defP.bik, 30), 9), acc: actDig(pick(ps, 'acc', defP.acc, 40), 30), corr: actDig(pick(ps, 'corr', defP.corr, 40), 30),
      inn: actDig(pick(ps, 'inn', defP.inn, 30), 12), role: kind === 'ip' ? (/самозанят|нпд|профессиональн/i.test(ipRole) ? 'Индивидуальный предприниматель' : ipRole) : 'Самозанятый', signer: pick(ps, 'signer', defP.signer, 160) };
    if (!cust.full || !cust.short) return fail(res, 400, 'Заполните наименование заказчика в реквизитах для акта');
    if (!cust.rep) return fail(res, 400, 'Укажите представителя заказчика (должность и ФИО) в реквизитах для акта');
    if (!con.fio) return fail(res, 400, 'Не указано ФИО подрядчика в карточке контрагента');
    const chosenK = b.contractId ? (Array.isArray(c.contracts) ? c.contracts : []).find(k => k && String(k.id) === String(b.contractId)) : null;
    const jobRestrict = chosenK && chosenK.jobId ? String(chosenK.jobId) : '';
    const done = new Map(actDonePoints(db, c.id).map(x => [x.key, x])), picked = [], seen = new Set();
    for (const raw of (Array.isArray(b.keys) ? b.keys : []).slice(0, 5000)) { const key = String(raw || ''), x = done.get(key); if (!x || seen.has(key)) continue; seen.add(key);
      if (jobRestrict && String(x.jobId || '') !== jobRestrict) continue;
      if (!x.addr) return fail(res, 400, `У точки ${x.no || '—'} не указан адрес — укажите адрес в работе и повторите`); picked.push(x); }
    if (!picked.length) return fail(res, 400, jobRestrict ? 'По выбранной работе (договору) нет отмеченных точек с адресом' : 'Отметьте хотя бы одну сделанную точку с адресом');
    const savedPrices = actSavedPrices(found), basePrice = actPriceNum(b.basePrice !== undefined ? b.basePrice : b.price !== undefined ? b.price : savedPrices.base);
    if (!(basePrice > 0)) return fail(res, 400, 'Укажите цену за точку больше нуля');
    let rules = savedPrices.rules;
    if (b.priceRules !== undefined) {
      if (!Array.isArray(b.priceRules)) return fail(res, 400, 'Неверный список изменения стоимости');
      if (b.priceRules.length > 50) return fail(res, 400, 'Слишком много изменений стоимости');
      const byKey = new Map();
      for (const r of b.priceRules) {
        const from = actDay(r && r.from), to = actDay(r && r.to), pr = actPriceNum(r && r.price);
        if (!from || !(pr > 0)) return fail(res, 400, 'Проверьте дату и цену каждого изменения стоимости');
        if (r && r.to && !to) return fail(res, 400, 'Проверьте дату окончания периода стоимости');
        if (to && to < from) return fail(res, 400, 'Дата окончания периода не может быть раньше даты начала');
        byKey.set(from + '|' + to, { from, ...(to ? { to } : {}), price: pr });
      }
      rules = [...byKey.values()].sort((a, b) => a.from.localeCompare(b.from) || String(a.to || '').localeCompare(String(b.to || '')));
    }
    // дата и договор могли прийти из загруженного акта: если поле не заполнено в форме — берём их оттуда
    const up = actUploadedFor(c, docKind, kind);
    const date = actDay(b.date) || (up && up.date) || '', contractDate = actDay(b.contractDate) || (up && up.contractDate) || '';
    const contractNo = actTxt(b.contractNo, 80) || (up && up.contractNo) || '';
    const contractsDs = (Array.isArray(c.contracts) ? c.contracts : []).map(k => ({ ...k, ds: cleanContractDs(k.ds) }));
    const dsOwner = docKind === 'ds' ? (contractsDs.find(k => actTxt(k.number, 80) === contractNo && (!contractDate || actDay(k.date) === contractDate)) || contractsDs.find(k => actTxt(k.number, 80) === contractNo) || (!up && !contractNo ? contractsDs.find(k => (k.ds || []).length) : null)) : null;
    const dsUp = dsOwner ? actDsForContract(dsOwner, up) : null;
    const dsNo = docKind === 'ds' ? (actTxt(b.dsNo, 80) || (dsUp && dsUp.number) || (up && up.dsNo) || '') : '', dsDate = docKind === 'ds' ? (actDay(b.dsDate) || (dsUp && dsUp.date) || (up && up.dsDate) || '') : '';
    const work = actTxt(b.work, 1000) || (up && up.work) || CONTRACT_ACTS.WORK_DEFAULT;
    const periodFrom = actDay(b.periodFrom) || (up && up.periodFrom) || '', periodTo = actDay(b.periodTo) || (up && up.periodTo) || '';
    if (!date) return fail(res, 400, 'Укажите дату акта');
    if (!contractNo) return fail(res, 400, 'Укажите номер договора');
    if (!contractDate) return fail(res, 400, 'Укажите дату договора');
    if (docKind === 'ds') { if (!dsNo) return fail(res, 400, 'Укажите номер дополнительного соглашения'); if (!dsDate) return fail(res, 400, 'Укажите дату дополнительного соглашения'); }
    if (!periodFrom || !periodTo) return fail(res, 400, 'Укажите период выполнения работ');
    if (periodFrom > periodTo) return fail(res, 400, 'Начало периода позже окончания');
    const outPeriod = picked.find(x => { const dd = x.doneDay || ''; return (periodFrom && (!dd || dd < periodFrom)) || (periodTo && (!dd || dd > periodTo)); });
    if (outPeriod) return fail(res, 400, `Точка ${outPeriod.no || '—'} выполнена вне периода акта — измените период или снимите отметку`);
    let buf;
    try { buf = CONTRACT_ACTS.generateAct({ kind, docKind, modernIp, date, city: actTxt(b.city, 100) || 'г.Москва', contractNo, contractDate, dsNo, dsDate, work,
      periodFrom, periodTo, price: basePrice, rows: picked.map(x => ({ address: x.addr, price: actPriceForDay(x.doneDay, basePrice, rules) })), customer: cust, contractor: con }); }
    catch(e) { return fail(res, 400, e.message || 'Не удалось сформировать акт'); }
    if (b.savePrices === true) { found.actBasePrice = basePrice; found.actPriceRules = rules; found.updatedAt = new Date().toISOString(); found.updatedBy = user.id; saveDb(); }
    const dateRu = date.split('-').reverse().join('.');
    const safeRef = s => String(s || '').replace(/\//g, '-').replace(/[\\:*?"<>|]+/g, ' ');
    const title = routeKind === 'dog' ? `Акт к договору № ${safeRef(contractNo)}` : routeKind === 'ipdog' ? `Акт к договору (ИП) № ${safeRef(contractNo)}` : routeKind === 'ds' ? `Акт к ДС № ${safeRef(dsNo)} к договору № ${safeRef(contractNo)}` : routeKind === 'ipds' ? `Акт к ДС (ИП) № ${safeRef(dsNo)} к договору № ${safeRef(contractNo)}` : `Акт с ${kind === 'ip' ? 'ИП' : 'самозанятым'}`;
    const baseName = `${title} ${con.fio.replace(/\s+/g, ' ')} от ${dateRu}`.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'Content-Length': buf.length,
      'Content-Disposition': `attachment; filename="act.docx"; filename*=UTF-8''${encodeURIComponent(baseName + '.docx')}`, 'X-Act-Prices-Saved': b.savePrices === true ? '1' : '0', 'Cache-Control': 'no-store' });
    return res.end(buf);
  }
  /* comments on orders and counterparties: everyone except «Просмотр» may write; author or admin may delete */
  if ((p[1] === 'orders' || p[1] === 'counterparties') && p[3] === 'comments') {
    const o = db[p[1]][p[2]];
    if (!o) return fail(res, 404, 'Запись не найдена');
    o.comments = Array.isArray(o.comments) ? o.comments : [];
    if (m === 'POST' && p.length === 4) {
      if (FIELD(user)) return fail(res, 403, 'Недостаточно прав');
      const { text = '' } = await readJsonBody(req);
      const t = String(text).trim().slice(0, 2000);
      if (!t) return fail(res, 400, 'Пустой комментарий');
      const c = { id: newId(), by: user.id, at: new Date().toISOString(), text: t };
      o.comments.push(c); saveDb();
      return send(res, 200, c);
    }
    if (m === 'DELETE' && p.length === 5) {
      const c = o.comments.find(x => x.id === p[4]);
      if (!c) return fail(res, 404, 'Комментарий не найден');
      if (c.by !== user.id && !HEAD(user)) return fail(res, 403, 'Удалить можно только свой комментарий');
      o.comments = o.comments.filter(x => x.id !== c.id); saveDb();
      return send(res, 200, { ok: true });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }

  const col = p[1], id = p[2];
  if (!COLLECTIONS.includes(col) || p.length > 3) return fail(res, 404, 'Не найдено');

  if (m === 'POST' && !id) {
    if (!(col === 'invoices' ? canAddInvoice(user) : col === 'points' ? canWork(user) : col === 'jobs' ? canLead(user) : canEdit(user))) return fail(res, 403, 'Недостаточно прав');
    let data = clean(await readJsonBody(req));
    if (col === 'jobs') {
      const wantSt = data.status;
      const wantPar = data.parentId; data = cleanJob({ ...data, status: undefined, report: undefined }); data._st = wantSt;
      if (wantPar && !data.parentId) return fail(res, 400, 'Основная работа не найдена или сама является дополнительной задачей');
      if (!data.title) return fail(res, 400, 'Укажите название проекта');
      data.kind = data.kind || 'mount'; data.workers = data.workers || []; data.docs = data.docs || [];
      data.status = ['new', 'wait', 'work'].includes(data._st) ? data._st : 'new'; delete data._st; data.report = ''; data.places = data.places || [];
      jobWorkersFromPlaces(data);
      data.no = Math.max(0, ...Object.values(db.jobs).map(j => j.no || 0)) + 1;
      if (!data.leaderId) data.leaderId = canLead(user) ? user.id : null;
    }
    if (col === 'points') {
      if (!validPoint(data)) return fail(res, 400, 'Неверные координаты точки');
      data.lat = Number(data.lat); data.lng = Number(data.lng);
      data.status = 'todo'; delete data.doneAt; delete data.doneBy;
    }
    data.createdBy = user.id; data.createdAt = data.createdAt || new Date().toISOString();
    if (col === 'orders' || col === 'counterparties') data.comments = [];
    if (col === 'counterparties' && data.actDocs !== undefined) data.actDocs = cleanActDocs(data.actDocs);
    if (col === 'counterparties' && data.contracts !== undefined) data.contracts = withCleanContractDs(data.contracts);
    if (col === 'stock') { data.qty = 0; data.moves = []; data.acctQty = 0; }
    if (col === 'tasks') { data.vehicles = taskVehicles(data.vehicles); if (data.cps !== undefined) data.cps = taskCps(data.cps); }
    if (col === 'invoices') {
      // an invoice belongs to an order, or to a work (a mounting work has no order); a work with production gives its order
      if (INV_FOR[data.forKind]) {
        data.forNote = String(data.forNote || '').trim().slice(0, 300);
        if ((data.forKind === 'dev' || data.forKind === 'other') && !data.forNote) return fail(res, 400, data.forKind === 'dev' ? 'Укажите, какое изделие разрабатывается' : 'Укажите, для чего закупка');
        data.orderId = null; data.jobId = null;
      } else { delete data.forKind; delete data.forNote; }
      const job = data.jobId && db.jobs[data.jobId]; if (!job) data.jobId = null;
      if (data.forKind) {} else if (!data.orderId && job && job.orderId && db.orders[job.orderId]) data.orderId = job.orderId;
      if (data.orderId && !db.orders[data.orderId]) return fail(res, 400, 'Заказ не найден');
      if (!data.orderId && !job && !data.forKind) return fail(res, 400, 'Выберите, для чего закупка');
      if (!data.orderId) data.orderId = null;
      data.projectId = data.orderId ? db.orders[data.orderId].projectId || null : null;
      data.status = 'topay'; [...PAY_FIELDS.slice(1), ...SEEN_FIELDS].forEach(f => delete data[f]);
      delete data.income; data.items = cleanItems(data.items); data.splits = cleanSplits(data.splits);
    }
    let cpCreated = false;
    if (col === 'invoices') { const sup = ensureSupplier(data.supplier, data.supplierInn, user, `Добавлен по счёту № ${data.number || '—'}`); data.supplierId = sup.id; cpCreated = sup.created; }
    const nid = newId(); db[col][nid] = data;
    if (col === 'jobs') { delete data.orderId; ensureJobOrder(data, nid, user); jobLog(data, user, { t: 'created' }); }
    if (col === 'tasks' && db.jobs[data.jobId]) jobLog(db.jobs[data.jobId], user, { t: 'task', act: 'add', title: data.title, kind: data.kind, start: data.start, end: data.end });
    const linesFilled = col === 'invoices' ? fillOrderSuppliers(data) : 0;
    saveDb();
    return send(res, 200, { id: nid, rev: db.rev, cpCreated, linesFilled });
  }
  if (!id || !db[col][id]) return fail(res, 404, 'Запись не найдена');

  if (m === 'PATCH') {
    const patch = clean(await readJsonBody(req));
    delete patch.createdBy; delete patch.createdAt;
    if (col === 'orders' || col === 'counterparties') delete patch.comments;   // comments go through their own endpoint
    if (col === 'counterparties' && patch.actDocs !== undefined) patch.actDocs = cleanActDocs(patch.actDocs);
    if (col === 'counterparties' && patch.contracts !== undefined) patch.contracts = withCleanContractDs(patch.contracts);
    if (col === 'stock') { delete patch.qty; delete patch.moves; delete patch.acctQty;
      // a new name of a position goes everywhere it is used (see renameStockEverywhere)
      if (typeof patch.name === 'string' && patch.name.trim() && db.stock[id] && normName(patch.name) !== normName(db.stock[id].name)) {
        const nn = patch.name.trim().slice(0, 300); if (!canEdit(user)) return fail(res, 403, 'Недостаточно прав');
        const twin = listOf('stock').find(x => x.id !== id && normName(x.name) === normName(nn));
        if (twin) { const oldName = db.stock[id].name; mergeStock(id, twin.id, user); renameStockEverywhere(twin.id, oldName, db.stock[twin.id].name, user); saveDb(); return send(res, 200, { ok: true, merged: twin.id, rev: db.rev }); }
        renameStockEverywhere(id, db.stock[id].name, nn, user); patch.name = nn; } }
    if (col === 'tasks' && patch.vehicles !== undefined) patch.vehicles = taskVehicles(patch.vehicles);
    if (col === 'tasks' && patch.cps !== undefined) patch.cps = taskCps(patch.cps);   // balances change only through moves and the 1C import
    SEEN_FIELDS.forEach(f => delete patch[f]);   // set only by the server when the accountant downloads
    if (col === 'invoices') { delete patch.income; delete patch.supplierId; if ('items' in patch) { if (db.invoices[id].income) {   // after the income only the names of the lines are changed (the quantities and the prices stay)
          const nm = new Map((Array.isArray(patch.items) ? patch.items : []).filter(x => x && x.id).map(x => [String(x.id), String(x.name || '').replace(/\s+/g, ' ').trim().slice(0, 300)]));
          const I = db.invoices[id], ren = new Map((I.items || []).filter(x => nm.get(x.id) && nm.get(x.id) !== x.name).map(x => [normName(x.name), nm.get(x.id)]));
          patch.items = (I.items || []).map(x => nm.get(x.id) ? { ...x, name: nm.get(x.id) } : x);
          // the same names in the lines of the income of the invoice (and of its parts) follow
          const fix = L => (Array.isArray(L) ? L : []).forEach(l => { const v = l && ren.get(normName(l.name)); if (v) l.name = v; });
          if (ren.size) { fix(I.income.lines); (I.income.parts || []).forEach(pt => fix(pt.lines)); } } else patch.items = cleanItems(patch.items); } if ('splits' in patch) { if (db.invoices[id].income) delete patch.splits; else patch.splits = cleanSplits(patch.splits); } }
    const keys = Object.keys(patch);
    /* tasks: everyone except «Просмотр» may tick «Выполнено»; other changes need a manager or admin */
    if (col === 'tasks' && keys.length && keys.every(k => k === 'done')) {
      if (!canWork(user)) return fail(res, 403, 'Недостаточно прав');
      const t = db.tasks[id];
      t.done = !!patch.done; t.doneAt = t.done ? new Date().toISOString() : null; t.doneBy = t.done ? user.id : null;
      t.updatedAt = new Date().toISOString(); t.updatedBy = user.id;
      saveDb();
      return send(res, 200, { ok: true, rev: db.rev });
    }
    if (col === 'jobs') {
      const j = db.jobs[id], c = cleanJob(patch), ck = Object.keys(c);
      if (patch.parentId && !c.parentId) return fail(res, 400, 'Основная работа не найдена или сама является дополнительной задачей');
      if (c.parentId && (c.parentId === id || Object.values(db.jobs).some(x => x.parentId === id))) return fail(res, 400, c.parentId === id ? 'Работа не может быть дополнительной задачей к самой себе' : 'У этой работы есть свои дополнительные задачи — она не может стать дополнительной');
      // photos of a point taken for a list item that was renamed or removed become extra photos
      if (c.photoSpec) { const keep = new Set(c.photoSpec); for (const pl of (c.places || j.places || [])) { const src = (j.places || []).find(x => x.id === pl.id) || pl; const ph = src.photos; if (!ph) continue; for (const k of Object.keys(ph)) if (k !== '_extra' && !keep.has(k)) { ph._extra = [...(ph._extra || []), { ...ph[k], name: k + ' — ' + (ph[k].name || 'фото') }].slice(-20); delete ph[k]; } } }
      if (c.places) { const old = new Map((j.places || []).map(x => [x.id, x])); c.places.forEach(x => { const o = old.get(x.id); if (o) { ['photos', 'comment', 'reportAt', 'reportBy', 'doneAt', 'doneBy', 'notWorking', 'editedAt', 'editedBy', 'orig', 'moves', 'movedAt', 'movedBy', 'moveNote', 'doneByCp', 'adminMark', 'cpDoneHist', 'd2'].forEach(k => { if (o[k] !== undefined) x[k] = o[k]; }); if (x.ptype === undefined && o.ptype) x.ptype = o.ptype; if (x.addr === undefined && o.addr) x.addr = o.addr; } if (x.addr === '') delete x.addr; }); }
      const other = ck.filter(k => !JOB_WORKER_FIELDS.includes(k));
      if (other.length ? !mayEditJob(user, j) : !(mayEditJob(user, j) || onJob(user, j))) return fail(res, 403, 'Недостаточно прав');
      if ('title' in c && !c.title) return fail(res, 400, 'Укажите название проекта');
      if ('status' in c) {
        if (!JOB_STATUS.includes(c.status)) return fail(res, 400, 'Неизвестный статус');
        const t = new Date().toISOString();
        if (c.status === 'work' && !j.startedAt) { c.startedAt = t; c.startedBy = user.id; }
        c.doneAt = c.status === 'done' ? t : null; c.doneBy = c.status === 'done' ? user.id : null;
      }
      delete c.orderId;   // the order of a work is made and kept by the server
      { const ch = diffOf(j, c, ['history', 'updatedAt', 'updatedBy', 'doneAt', 'doneBy', 'startedAt', 'startedBy', 'woDraft']); if (ch.length) jobLog(j, user, { t: 'job', ch }); }
      const dueMoved = 'due' in c && c.due && c.due !== j.due;
      Object.assign(j, c, { updatedAt: new Date().toISOString(), updatedBy: user.id });
      if ('plan' in c) jpSyncTasks(j, user, id);   // «Планирование работ» → «Задачи сотрудникам»
      let planMoved = 0;
      if (dueMoved) { j.__id = id; planMoved = shiftPlan(j, c.due, user); delete j.__id; const o = j.orderId && db.orders[j.orderId]; if (o && o.deadline !== c.due) o.deadline = c.due; }
      if (c.places) jobWorkersFromPlaces(j);
      ensureJobOrder(j, id, user, c);
      saveDb();
      return send(res, 200, { ok: true, rev: db.rev, planMoved });
    }
    if (col === 'points') {
      const pt = db.points[id];
      const other = keys.filter(k => !POINT_STATUS_FIELDS.includes(k));
      if (!canWork(user)) return fail(res, 403, 'Недостаточно прав');
      if (other.length && !mayEditPoint(user, pt)) return fail(res, 403, 'Изменить точку может её автор, менеджер или администратор');
      if ('lat' in patch || 'lng' in patch) {
        const t = { lat: patch.lat ?? pt.lat, lng: patch.lng ?? pt.lng };
        if (!validPoint(t)) return fail(res, 400, 'Неверные координаты точки');
        patch.lat = Number(t.lat); patch.lng = Number(t.lng);
      }
      if ('status' in patch) {
        if (!['todo', 'done'].includes(patch.status)) return fail(res, 400, 'Неизвестный статус точки');
        patch.doneAt = patch.status === 'done' ? new Date().toISOString() : null;
        patch.doneBy = patch.status === 'done' ? user.id : null;
      }
      Object.assign(pt, patch, { updatedAt: new Date().toISOString(), updatedBy: user.id });
      saveDb();
      return send(res, 200, { ok: true, rev: db.rev });
    }
    const payKeys = col === 'invoices' ? keys.filter(k => PAY_FIELDS.includes(k)) : [];
    if (payKeys.length && !canPay(user)) return fail(res, 403, 'Отмечать оплату может только бухгалтер или администратор');
    const mayEdit = canEdit(user) || (col === 'invoices' && ownsInvoice(user, db[col][id]));
    if (keys.length > payKeys.length && !mayEdit) return fail(res, 403, 'Недостаточно прав');
    if (col === 'invoices' && patch.forKind !== undefined) {
      if (INV_FOR[patch.forKind]) {
        patch.forNote = String(patch.forNote ?? db[col][id].forNote ?? '').trim().slice(0, 300);
        if ((patch.forKind === 'dev' || patch.forKind === 'other') && !patch.forNote) return fail(res, 400, patch.forKind === 'dev' ? 'Укажите, какое изделие разрабатывается' : 'Укажите, для чего закупка');
        patch.orderId = null; patch.jobId = null; patch.projectId = null;
      } else { patch.forKind = null; patch.forNote = ''; if (!patch.orderId && !patch.jobId) return fail(res, 400, 'Выберите, для чего закупка'); }
    }
    if (col === 'invoices' && !INV_FOR[patch.forKind] && (patch.orderId !== undefined || patch.jobId !== undefined)) {
      if (patch.jobId !== undefined && patch.jobId && !db.jobs[patch.jobId]) return fail(res, 400, 'Работа не найдена');
      const jobId = patch.jobId !== undefined ? patch.jobId || null : db[col][id].jobId || null;
      if (patch.jobId !== undefined) patch.jobId = jobId;
      if (patch.orderId) { if (!db.orders[patch.orderId]) return fail(res, 400, 'Заказ не найден'); patch.projectId = db.orders[patch.orderId].projectId || null; }
      else if (patch.orderId !== undefined) { if (!jobId) return fail(res, 400, 'Выберите заказ или работу'); patch.orderId = null; patch.projectId = null; }
    }
    if (col === 'invoices' && patch.file !== undefined && (patch.file && patch.file.id) !== (db[col][id].file && db[col][id].file.id)) {
      SEEN_FIELDS.forEach(f => { patch[f] = null; });   // new invoice file: the accountant has not seen it yet
    }
    if (col === 'invoices' && db[col][id].status === 'paid' && keys.some(k => !PAY_FIELDS.includes(k) && k !== 'projectId') && !('status' in patch))
      return fail(res, 409, 'Оплаченный счёт нельзя изменить. Сначала снимите отметку об оплате');
    if (col === 'invoices' && 'status' in patch) {
      if (!['topay', 'paid'].includes(patch.status)) return fail(res, 400, 'Неизвестный статус счёта');
      patch.paidBy = patch.status === 'paid' ? user.id : null;
    }
    let cpCreated = false;
    if (col === 'invoices' && patch.supplier !== undefined && (normName(patch.supplier) !== normName(db.invoices[id].supplier) || !db.invoices[id].supplierId)) {
      const sup = ensureSupplier(patch.supplier, patch.supplierInn, user, `Добавлен по счёту № ${patch.number || db.invoices[id].number || '—'}`); patch.supplierId = sup.id; cpCreated = sup.created;
    }
    let planMoved = 0;
    if (col === 'orders') { const ch = diffOf(db.orders[id], patch, ['updatedAt', 'updatedBy', 'products', 'components', 'specs', 'woDraft', 'woMap', 'woFull']); const jid = Object.keys(db.jobs || {}).find(k => db.jobs[k].orderId === id), j = jid && db.jobs[jid]; if (ch.length && j) jobLog(j, user, { t: 'order', ch });
      // «Срок сдачи» of the order is the due date of its work: the work and its plan move
      if (j && patch.deadline && patch.deadline !== db.orders[id].deadline) { if (j.due !== patch.deadline) { jobLog(j, user, { t: 'job', ch: [{ f: 'due', from: j.due || '', to: patch.deadline }], auto: true }); j.due = patch.deadline; } j.__id = jid; planMoved = shiftPlan(j, patch.deadline, user); delete j.__id; } }
    if (col === 'tasks') { const t = db.tasks[id], ch = diffOf(t, patch, ['updatedAt', 'updatedBy', 'contractorsNote']); if (ch.length && db.jobs[t.jobId || patch.jobId]) jobLog(db.jobs[t.jobId || patch.jobId], user, { t: 'task', act: 'edit', title: t.title, kind: t.kind, ch }); }
    Object.assign(db[col][id], patch, { updatedAt: new Date().toISOString(), updatedBy: user.id });
    // a production work and its order have one status: the work's («Выполнена» — the order is closed)
    if (col === 'jobs' && 'status' in patch) { const o = db.jobs[id].orderId && db.orders[db.jobs[id].orderId]; if (o) o.status = jobToOrderSt(patch.status); }
    if (col === 'orders' && 'status' in patch) { const j = Object.values(db.jobs || {}).find(x => x.orderId === id); if (j && jobToOrderSt(j.status) !== patch.status) j.status = patch.status === 'closed' ? 'done' : patch.status === 'work' ? 'work' : (j.status === 'wait' ? 'wait' : 'new'); }
    const linesFilled = col === 'invoices' && ['supplier', 'number', 'items', 'orderId'].some(k => k in patch) ? fillOrderSuppliers(db[col][id]) : 0;
    saveDb();
    return send(res, 200, { ok: true, rev: db.rev, cpCreated, linesFilled, planMoved });
  }
  if (m === 'DELETE') {
    const d = db[col][id];
    if (col === 'points') {
      if (!mayEditPoint(user, d)) return fail(res, 403, 'Удалить точку может её автор, менеджер или администратор');
    } else if (col === 'jobs') {
      if (!mayEditJob(user, d)) return fail(res, 403, 'Удалить задачу может её автор, руководитель задачи, менеджер или администратор');
    } else if (!canEdit(user) && !(col === 'invoices' && ownsInvoice(user, d))) return fail(res, 403, 'Недостаточно прав');
    if (col === 'projects' && listOf('orders').some(o => o.projectId === id)) return fail(res, 409, 'В проекте есть заказы');
    if (col === 'orders' && listOf('invoices').some(i => i.orderId === id)) return fail(res, 409, 'По заказу есть счета');
    if (col === 'jobs' && listOf('invoices').some(i => i.jobId === id && !i.orderId)) return fail(res, 409, 'По работе есть счета — сначала удалите их');
    if (col === 'counterparties' && listOf('orders').some(o => o.customerId === id)) return fail(res, 409, 'Контрагент указан заказчиком в заказах');
    if (col === 'invoices' && d.status === 'paid') return fail(res, 409, 'Оплаченный счёт удалить нельзя');
    if (col === 'invoices' && d.income) return fail(res, 409, 'По счёту оприходован товар на склад. Сначала отмените приход');
    // a deleted order of a work is not made again automatically
    if (col === 'orders') for (const j of Object.values(db.jobs || {})) if (j.orderId === id) { j.orderId = null; j.noOrder = true; }
    if (col === 'jobs' && d.orderId && db.orders[d.orderId] && db.orders[d.orderId].jobId === id) delete db.orders[d.orderId].jobId;
    if (col === 'jobs') for (const x of Object.values(db.jobs)) if (x.parentId === id) x.parentId = null;   // its additional tasks become works of their own
    if (col === 'tasks' && db.jobs[d.jobId]) jobLog(db.jobs[d.jobId], user, { t: 'task', act: 'del', title: d.title, kind: d.kind, start: d.start, end: d.end });
    delete db[col][id]; saveDb();
    return send(res, 200, { ok: true, rev: db.rev });
  }
  return fail(res, 405, 'Метод не поддерживается');
}
/* ---------- organizations: only the system administrator ---------- */
const ORG_ID = /^[a-z0-9][a-z0-9-]{1,30}$/;
const orgOut = o => {
  const st = orgState(o), us = users.filter(u => u.orgId === o.id);
  return { id: o.id, name: o.name, type: ORG_TYPES.includes(o.type) ? o.type : 'all', hide: o.hide || [], until: o.until || '', blocked: !!o.blocked, blockNote: o.blockNote || '', note: o.note || '', createdAt: o.createdAt || null,
    state: st.blocked ? st.reason : 'active', left: st.left ?? null, users: us.length,
    admins: us.filter(u => u.role === 'admin').map(u => ({ id: u.id, login: u.login, name: u.name, blocked: !!u.blocked, sys: !!u.sys, lastLoginAt: u.lastLoginAt || null })) };
};
const validDate = v => v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v);
async function orgsApi(req, res, p, m, user) {
  if (!user.sys) return fail(res, 403, 'Организациями управляет только администратор системы');
  const o = p[2] && orgById(p[2]);
  if (m === 'GET' && !p[2]) return send(res, 200, orgs.map(orgOut));
  if (m === 'POST' && !p[2]) {
    const b = await readJsonBody(req);
    const name = String(b.name || '').trim().slice(0, 200);
    if (!name) return fail(res, 400, 'Укажите название организации');
    if (orgs.some(x => x.name.toLowerCase() === name.toLowerCase())) return fail(res, 400, 'Организация с таким названием уже есть');
    const until = String(b.until || ''); if (!validDate(until)) return fail(res, 400, 'Неверная дата');
    const a = b.admin || {};
    const err = validateUser(a, true); if (err) return fail(res, 400, 'Администратор организации: ' + err);
    let id = String(b.id || '').trim().toLowerCase();
    if (id && (!ORG_ID.test(id) || orgById(id))) return fail(res, 400, 'Код организации: латиница, цифры и дефис, не занятый');
    if (!id) do { id = 'o' + crypto.randomBytes(4).toString('hex'); } while (orgById(id));
    const org = { id, name, type: ORG_TYPES.includes(b.type) ? b.type : 'all', hide: cleanHide(b.hide), until, blocked: false, note: String(b.note || '').slice(0, 1000), createdAt: new Date().toISOString(), createdBy: user.id };
    orgs.push(org); saveOrgs(); orgEntry(id);
    addUser(String(a.login), 'admin', String(a.name).trim(), String(a.password), id);
    return send(res, 200, orgOut(org));
  }
  if (!o) return fail(res, 404, 'Организация не найдена');
  if (m === 'PATCH' && p.length === 3) {
    const b = await readJsonBody(req);
    if (b.name !== undefined) {
      const name = String(b.name).trim().slice(0, 200); if (!name) return fail(res, 400, 'Укажите название организации');
      if (orgs.some(x => x !== o && x.name.toLowerCase() === name.toLowerCase())) return fail(res, 400, 'Организация с таким названием уже есть');
      o.name = name;
    }
    if (b.until !== undefined) { if (!validDate(String(b.until))) return fail(res, 400, 'Неверная дата'); o.until = String(b.until); }
    if (b.type !== undefined) { if (!ORG_TYPES.includes(b.type)) return fail(res, 400, 'Неизвестный тип системы'); o.type = b.type; }
    if (b.hide !== undefined) o.hide = cleanHide(b.hide);
    if (b.blocked !== undefined) o.blocked = !!b.blocked;
    if (b.blockNote !== undefined) o.blockNote = String(b.blockNote).slice(0, 500);
    if (b.note !== undefined) o.note = String(b.note).slice(0, 1000);
    // the system administrator must not lock himself out
    if (o.id === user.orgId && orgState(o).blocked) { o.blocked = false; if (o.until && localDate() > o.until) o.until = ''; saveOrgs(); return fail(res, 400, 'Нельзя заблокировать организацию, в которой работает администратор системы'); }
    o.updatedAt = new Date().toISOString(); saveOrgs();
    return send(res, 200, orgOut(o));
  }
  /* administrators of an organization: add, reset password, block */
  if (p[3] === 'admins') {
    if (m === 'POST' && p.length === 4) {
      const b = await readJsonBody(req);
      const err = validateUser(b, true); if (err) return fail(res, 400, err);
      addUser(String(b.login), 'admin', String(b.name).trim(), String(b.password), o.id);
      return send(res, 200, orgOut(o));
    }
    const t = users.find(u => u.id === p[4] && u.orgId === o.id);
    if (!t) return fail(res, 404, 'Пользователь не найден');
    if (m === 'PATCH') {
      const b = await readJsonBody(req);
      if (b.password !== undefined) {
        if (String(b.password).length < 8) return fail(res, 400, 'Пароль должен быть не короче 8 символов');
        Object.assign(t, hashPassword(String(b.password)), { ver: (t.ver || 0) + 1 });
      }
      if (b.name !== undefined) { if (!String(b.name).trim()) return fail(res, 400, 'Укажите имя'); t.name = String(b.name).trim().slice(0, 120); }
      if (b.login !== undefined) {
        const login = String(b.login).trim().toLowerCase();
        if (!/^[a-z0-9._-]{2,40}$/.test(login)) return fail(res, 400, 'Логин: от 2 символов, латиница, цифры, точка, дефис или подчёркивание');
        if (users.some(u => u.login === login && u.id !== t.id)) return fail(res, 400, 'Такой логин уже есть');
        t.login = login;
      }
      if (b.blocked !== undefined) { if (t.id === user.id) return fail(res, 400, 'Нельзя заблокировать самого себя'); t.blocked = !!b.blocked; if (t.blocked) t.ver = (t.ver || 0) + 1; }
      saveUsers();
      return send(res, 200, orgOut(o));
    }
  }
  return fail(res, 405, 'Метод не поддерживается');
}
/* ---------- backups: a whole system or one organization, a ZIP in DATA_DIR/backups ----------
   inside: manifest.json, orgs.json, users.json, orgs/<id>/db.json, orgs/<id>/files/<file id> */
function readZip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw Object.assign(new Error('Файл не похож на резервную копию (не ZIP)'), { status: 400 });
  const n = buf.readUInt16LE(e + 10); let o = buf.readUInt32LE(e + 16);
  const out = new Map();
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(o) !== 0x02014b50) throw Object.assign(new Error('Повреждённый архив'), { status: 400 });
    const method = buf.readUInt16LE(o + 10), csize = buf.readUInt32LE(o + 20), nl = buf.readUInt16LE(o + 28), xl = buf.readUInt16LE(o + 30), cl = buf.readUInt16LE(o + 32), lo = buf.readUInt32LE(o + 42);
    const name = buf.slice(o + 46, o + 46 + nl).toString('utf8');
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28), raw = buf.slice(start, start + csize);
    if (!name.endsWith('/')) out.set(name, method === 0 ? raw : method === 8 ? require('node:zlib').inflateRawSync(raw) : null);
    o += 46 + nl + xl + cl;
  }
  return out;
}
const safeFile = s => /^[\w.-]+$/.test(s) && !s.startsWith('.');
const bIndexFile = () => path.join(BACKUP_DIR, 'index.json');
function backupList() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const L = readJSON(bIndexFile(), []);
  return L.filter(b => fs.existsSync(path.join(BACKUP_DIR, b.file)));
}
const saveBackupList = L => writeJSON(bIndexFile(), L);
const stampName = () => new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
function orgFilesEntries(id) {
  const e = orgEntry(id), out = [{ name: `orgs/${id}/db.json`, data: JSON.stringify(e.db) }];
  for (const fid of Object.keys(e.db.files || {})) {
    const fp = path.join(e.files, fid);
    if (safeFile(fid) && fs.existsSync(fp)) out.push({ name: `orgs/${id}/files/${fid}`, data: fs.readFileSync(fp) });
  }
  return out;
}
function makeBackup(orgId, user, note = '', auto = false) {
  const scope = orgId ? [orgById(orgId)] : orgs.slice();
  if (orgId && !scope[0]) throw Object.assign(new Error('Организация не найдена'), { status: 404 });
  const ids = scope.map(o => o.id);
  const manifest = { app: 'sed-zakazy', format: 1, type: orgId ? 'org' : 'system', orgId: orgId || null, orgName: orgId ? scope[0].name : null,
    orgs: scope.map(o => ({ id: o.id, name: o.name })), createdAt: new Date().toISOString(), by: user ? user.name : 'CLI', note };
  const entries = [{ name: 'manifest.json', data: JSON.stringify(manifest, null, 1) }, { name: 'orgs.json', data: JSON.stringify(scope, null, 1) },
    { name: 'users.json', data: JSON.stringify(users.filter(u => ids.includes(u.orgId)), null, 1) }];
  ids.forEach(id => entries.push(...orgFilesEntries(id)));
  const buf = zipStore(entries);
  const file = `${orgId ? 'org-' + orgId : 'system'}-${stampName()}-${crypto.randomBytes(2).toString('hex')}.zip`;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(path.join(BACKUP_DIR, file), buf, { mode: 0o600 });
  const rec = { id: newId(), file, type: manifest.type, orgId: orgId || null, orgName: manifest.orgName, orgs: manifest.orgs, createdAt: manifest.createdAt, by: manifest.by, size: buf.length,
    files: entries.filter(x => x.name.includes('/files/')).length, note, auto };
  const L = backupList(); L.unshift(rec); saveBackupList(L);
  return rec;
}
function loadBackup(rec) {
  const z = readZip(fs.readFileSync(path.join(BACKUP_DIR, rec.file)));
  const j = n => { const b = z.get(n); if (!b) throw Object.assign(new Error(`В копии нет ${n}`), { status: 400 }); return JSON.parse(b.toString('utf8')); };
  const manifest = j('manifest.json');
  if (manifest.app !== 'sed-zakazy') throw Object.assign(new Error('Это не резервная копия «Управления предприятием»'), { status: 400 });
  return { z, manifest, orgs: j('orgs.json'), users: j('users.json') };
}
/* replace one organization's data and attachments with those from the archive */
function writeOrgData(z, id) {
  const dbBuf = z.get(`orgs/${id}/db.json`); if (!dbBuf) throw Object.assign(new Error('В копии нет данных этой организации'), { status: 400 });
  const dir = orgDir(id), fdir = path.join(dir, 'files');
  fs.mkdirSync(fdir, { recursive: true });
  for (const f of fs.readdirSync(fdir)) fs.rmSync(path.join(fdir, f), { force: true, recursive: true });
  const pre = `orgs/${id}/files/`;
  for (const [n, b] of z) if (n.startsWith(pre) && b && safeFile(n.slice(pre.length))) fs.writeFileSync(path.join(fdir, n.slice(pre.length)), b);
  writeJSON(path.join(dir, 'db.json'), JSON.parse(dbBuf.toString('utf8')));
  dbs.delete(id);
}
function restoreBackup(rec, scope, orgId, user) {
  const B = loadBackup(rec);
  const keepMe = u => user && u.id === user.id;     // the administrator who restores keeps his own account and password
  let safety, skipped = [];
  if (scope === 'system') {
    if (B.manifest.type !== 'system') throw Object.assign(new Error('Это копия одной организации — восстановить из неё всю систему нельзя'), { status: 400 });
    safety = makeBackup(null, user, 'Автоматически перед восстановлением системы', true);
    const ids = B.orgs.map(o => o.id);
    if (!ids.includes(MAIN_ORG)) throw Object.assign(new Error('В копии нет основной организации'), { status: 400 });
    ids.forEach(id => writeOrgData(B.z, id));
    // organizations that appeared after the copy was made: their folders stay on disk but they leave the list
    orgs = B.orgs; saveOrgs();
    const me = user && users.find(keepMe);
    users = B.users.filter(u => !keepMe(u)); if (me) users.push(me);
    normUsers(); saveUsers(); dbs.clear();
  } else {
    const src = B.manifest.type === 'org' ? B.manifest.orgId : orgId;
    const o = B.orgs.find(x => x.id === src); if (!o) throw Object.assign(new Error('В копии нет такой организации'), { status: 400 });
    if (orgById(src)) safety = makeBackup(src, user, 'Автоматически перед восстановлением организации', true);
    writeOrgData(B.z, src);
    const cur = orgById(src); if (cur) Object.assign(cur, { name: o.name, until: o.until || '', blocked: !!o.blocked, blockNote: o.blockNote || '', note: o.note || '' }); else orgs.push(o);
    saveOrgs();
    const me = user && users.find(keepMe);
    const incoming = B.users.filter(u => u.orgId === src && !keepMe(u));
    users = users.filter(u => u.orgId !== src || keepMe(u));
    for (const u of incoming) { if (users.some(x => x.login === u.login)) skipped.push(u.login); else users.push(u); }
    if (me && !users.includes(me)) users.push(me);
    saveUsers();
  }
  return { safety, skipped };
}
const backupOut = b => ({ ...b });
async function backupsApi(req, res, p, m, user) {
  if (!user.sys) return fail(res, 403, 'Резервными копиями управляет только администратор системы');
  if (m === 'GET' && !p[2]) return send(res, 200, backupList().map(backupOut));
  if (m === 'POST' && !p[2]) {
    const b = await readJsonBody(req);
    const rec = makeBackup(b.orgId || null, user, String(b.note || '').slice(0, 300));
    return send(res, 200, backupOut(rec));
  }
  if (m === 'POST' && p[2] === 'upload') {
    const buf = await readBody(req, MAX_BACKUP);
    if (!buf.length) return fail(res, 400, 'Пустой файл');
    const tmp = path.join(BACKUP_DIR, 'upload-' + newId() + '.zip');
    fs.mkdirSync(BACKUP_DIR, { recursive: true }); fs.writeFileSync(tmp, buf, { mode: 0o600 });
    let B;
    try { B = loadBackup({ file: path.basename(tmp) }); } catch (e) { fs.rmSync(tmp, { force: true }); throw e.status ? e : Object.assign(new Error('Не удалось прочитать архив: ' + e.message), { status: 400 }); }
    const M = B.manifest;
    const file = `uploaded-${M.type === 'org' ? 'org-' + M.orgId : 'system'}-${stampName()}-${crypto.randomBytes(2).toString('hex')}.zip`;
    fs.renameSync(tmp, path.join(BACKUP_DIR, file));
    const rec = { id: newId(), file, type: M.type, orgId: M.orgId, orgName: M.orgName, orgs: M.orgs || B.orgs.map(o => ({ id: o.id, name: o.name })), createdAt: M.createdAt, by: M.by, size: buf.length,
      files: [...B.z.keys()].filter(n => n.includes('/files/')).length, note: 'Загружена из файла' + (req.headers['x-filename'] ? ' ' + decodeURIComponent(String(req.headers['x-filename'])).slice(0, 120) : ''), uploadedAt: new Date().toISOString(), uploaded: true };
    const L = backupList(); L.unshift(rec); saveBackupList(L);
    return send(res, 200, backupOut(rec));
  }
  const L = backupList(), rec = L.find(b => b.id === p[2]);
  if (!rec) return fail(res, 404, 'Копия не найдена');
  if (m === 'GET' && p[3] === 'download') {
    const fp = path.join(BACKUP_DIR, rec.file), st = fs.statSync(fp);
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/zip', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${rec.file}"`, 'Cache-Control': 'no-store' });
    return fs.createReadStream(fp).pipe(res);
  }
  if (m === 'POST' && p[3] === 'restore') {
    const b = await readJsonBody(req);
    const scope = b.scope === 'system' ? 'system' : 'org';
    const r = restoreBackup(rec, scope, b.orgId, user);
    console.log(`${user.login} восстановил ${scope === 'system' ? 'систему' : 'организацию ' + (b.orgId || rec.orgId)} из копии ${rec.file}`);
    return send(res, 200, { ok: true, safety: r.safety ? backupOut(r.safety) : null, skipped: r.skipped });
  }
  if (m === 'DELETE' && p.length === 3) {
    fs.rmSync(path.join(BACKUP_DIR, rec.file), { force: true });
    saveBackupList(L.filter(b => b !== rec));
    return send(res, 200, { ok: true });
  }
  return fail(res, 405, 'Метод не поддерживается');
}
/* the workers of a work are the people its points are assigned to */
function jobWorkersFromPlaces(j) {
  const ids = new Set(j.workers || []);
  for (const pl of j.places || []) if (pl.assignee) { const u = users.find(x => x.id === pl.assignee); if (u && FIELD(u)) ids.add(u.id); }
  j.workers = [...ids];
}

/* ---------- server load for the system administrator ---------- */
const reqLog = [];               // request times of the last 10 minutes
const lastSeen = new Map();      // user id → time of the last request
const startedAt = Date.now();
let reqTotal = 0;
function countRequest(u) {
  const t = Date.now(); reqTotal++; reqLog.push(t);
  while (reqLog.length && reqLog[0] < t - 600e3) reqLog.shift();
  if (u) lastSeen.set(u.id, t);
}
const dirSize = dir => { let n = 0, c = 0; try { for (const f of fs.readdirSync(dir, { withFileTypes: true })) if (f.isFile()) { n += fs.statSync(path.join(dir, f.name)).size; c++; } } catch {} return { bytes: n, count: c }; };
let cpuPrev = process.cpuUsage(), cpuAt = Date.now(), cpuPct = 0;
setInterval(() => { const u = process.cpuUsage(cpuPrev), dt = (Date.now() - cpuAt) * 1000; cpuPct = dt ? Math.round((u.user + u.system) / dt * 1000) / 10 : 0; cpuPrev = process.cpuUsage(); cpuAt = Date.now(); }, 5000).unref();
async function statsApi(req, res, m, user) {
  if (!user.sys) return fail(res, 403, 'Статистику сервера видит только администратор системы');
  if (m !== 'GET') return fail(res, 405, 'Метод не поддерживается');
  const mem = process.memoryUsage(), now = Date.now();
  let disk = null; try { const st = fs.statfsSync(DATA_DIR); disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize }; } catch {}
  const per = orgs.map(o => {
    const e = orgEntry(o.id), d = e.db, files = dirSize(e.files);
    let dbBytes = 0; try { dbBytes = fs.statSync(e.file).size; } catch {}
    const us = users.filter(u => u.orgId === o.id);
    return { id: o.id, name: o.name, state: orgState(o).blocked ? 'blocked' : 'active', users: us.length, online: us.filter(u => now - (lastSeen.get(u.id) || 0) < 300e3).length,
      orders: Object.keys(d.orders || {}).length, jobs: Object.keys(d.jobs || {}).length, points: (d.dt && d.dt.points || []).length,
      places: Object.values(d.jobs || {}).reduce((a, j) => a + (j.places || []).length, 0), files: files.count, filesBytes: files.bytes, dbBytes };
  });
  const backups = dirSize(BACKUP_DIR);
  return send(res, 200, {
    at: new Date().toISOString(), version: APP_VERSION, node: process.version, platform: `${os.type()} ${os.release()}`, host: os.hostname(),
    uptime: { process: Math.round((now - startedAt) / 1000), system: Math.round(os.uptime()) },
    memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external, total: os.totalmem(), free: os.freemem() },
    cpu: { cores: os.cpus().length, model: (os.cpus()[0] || {}).model || '', load: os.loadavg(), process: cpuPct },
    disk, data: { orgs: per.reduce((a, o) => a + o.dbBytes + o.filesBytes, 0), backups: backups.bytes, backupFiles: backups.count },
    requests: { total: reqTotal, perMin: reqLog.filter(t => t > now - 60e3).length, per10Min: reqLog.length },
    users: { total: users.length, online: [...lastSeen.values()].filter(t => now - t < 300e3).length },
    orgs: per,
  });
}
const publicUser = u => ({ id: u.id, login: u.login, name: u.name, role: u.role, roleName: ROLES[u.role] });
/* personal settings of a user: theme, text size, start page, what the map shows and in which colours */
const HEX = v => /^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toLowerCase() : null;
function cleanPrefs(b){
  const o = {};
  if (['system', 'light', 'dark', 'telecom', 'pink', 'engineer', 'upr', 'anime', 'xp', 'w98'].includes(b.theme)) o.theme = b.theme;
  if ([1, 1.1, 1.2, 1.35].includes(Number(b.scale))) o.scale = Number(b.scale);
  if (['pin', 'dot'].includes(b.marker)) o.marker = b.marker;
  if (['type', 'ptype', 'need', 'person'].includes(b.dtColor)) o.dtColor = b.dtColor;
  if (/^[a-z]{2,10}$/.test(String(b.start || ''))) o.start = String(b.start);
  if (b.dtShow && typeof b.dtShow === 'object') o.dtShow = Object.fromEntries(Object.entries(b.dtShow).filter(([k]) => /^[a-z_]{2,20}$/.test(k)).slice(0, 30).map(([k, v]) => [k, !!v]));
  if (b.colors && typeof b.colors === 'object') o.colors = Object.fromEntries(Object.entries(b.colors).filter(([k, v]) => /^[a-z_]{2,20}$/.test(k) && HEX(v)).slice(0, 30).map(([k, v]) => [k, HEX(v)]));
  return o;
}
/* Map background: OpenStreetMap by default, another tile source can be set in sed.env */
const MAP = {
  tiles: process.env.MAP_TILES || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  attribution: process.env.MAP_ATTRIBUTION || '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
  subdomains: process.env.MAP_SUBDOMAINS || 'abc',
  maxZoom: Number(process.env.MAP_MAX_ZOOM || 19),
};
const meInfo = u => { const o = orgById(u.orgId), st = orgState(o); return { ...publicUser(u), actingSys: !!u.actingSys, prefs: u.prefs || {}, map: MAP, sys: !!u.sys, hide: u.sys ? [] : hiddenFor(u), org: o ? { id: o.id, name: o.name, until: o.until || '', type: orgType(u), hide: o.hide || [] } : null, orgWarn: st.warn || '' }; };
const adminUser = u => ({ ...publicUser(u), cpId: u.cpId || null, sys: !!u.sys, hide: u.hide || [], accessUntil: u.accessUntil || '', expired: !!contractorExpired(u), blocked: !!u.blocked, lastLoginAt: u.lastLoginAt || null, createdAt: u.createdAt || null });

/* Remember that the accountant has opened the invoice file(s) */
function markSeen(user, fileIds) {
  if (user.role !== 'accountant') return;
  const ids = new Set([].concat(fileIds));
  const now = new Date().toISOString();
  let changed = false;
  for (const inv of Object.values(db.invoices)) {
    if (!inv.file || !ids.has(inv.file.id)) continue;
    if (!inv.seenAt) { inv.seenAt = now; inv.seenBy = user.id; }
    inv.seenLastAt = now; inv.seenCount = (inv.seenCount || 0) + 1;
    changed = true;
  }
  if (changed) saveDb();
}

/* ---------- names, write-off lines and a tiny XLSX writer ---------- */
const normName = s => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/["«»'“”„]/g, '').replace(/(\d)\s*[x×х*]\s*(?=\d)/g, '$1х').replace(/\s+/g, ' ').trim();
/* The write-off list of an order is taken from the accounting balances (1С). A line whose position is not in the balances
   or whose balance is short is «red»; the nomenclature of a line can be replaced (o.woMap: original line key → stock id). */
// a work's materials look like one product of quantity 1 for the write-off list
const woDoc = (col, id) => { const x = db[col] && db[col][id]; if (!x) return null; return col === 'jobs' ? { ...x, number: 'работа № ' + (x.no || ''), products: [{ name: x.title, qty: 1, components: x.materials || [] }] } : x; };
const woTaken = o => { const t = {}; if (o && o.writeoff && o.writeoff.applied) for (const L of o.writeoff.lines || []) if (L.stockId) t[L.stockId] = r3((t[L.stockId] || 0) + (Number(L.qty) || 0)); return t; };
// the write-off list «на весь объём» of an order: when it has lines the products of the order are not counted
const woFullOn = o => !!(o && o.woFull && Array.isArray(o.woFull.lines) && o.woFull.lines.length);
// the write-off list is made only «на весь объём» (of a work and of a production order) — the materials and the products are not written off
const woProducts = o => woFullOn(o) ? [{ name: 'Весь объём', qty: 1, components: o.woFull.lines }] : [];
/* writes the list off the books: the difference with what was written off before goes as a move of every position;
   short lines — as much as there is on the books */
function woApply(col, id, map, user) {
  const o = woDoc(col, id); if (!o) return { error: 'Не найдено' };
    const lines = writeoffLines(o, map);
    if (!lines.length) return { error: col === 'jobs' ? 'В работе нет материалов' : 'В изделиях заказа нет компонентов' };
    if (!lines.some(L => L.take > 0)) return { error: 'Нечего списывать: ни одной позиции нет в бухгалтерских остатках' };
    // lines that are short are written off as much as there is on the books (the rest is «не хватает»)
    const target = col === 'jobs' ? db.jobs[id] : o, at = new Date().toISOString(), prev = woTaken(target), next = {};
    lines.forEach(L => { if (L.stockId && L.take > 0) next[L.stockId] = r3((next[L.stockId] || 0) + L.take); });
    // the list «на весь объём» is written off from the actual balance too (the goods leave the shelf); what an earlier saving took
    // from the actual balance is counted (the field «real» of the saved list)
    const full = woFullOn(target), prevReal = target.writeoff && target.writeoff.real ? prev : {}, nextReal = full ? next : {};
    const what = col === 'jobs' ? `работе «${target.title || ''}»` : `заказу ${o.number || ''} · ${o.title || ''}`;
    for (const sid of new Set([...Object.keys(prev), ...Object.keys(next)])) {
      const it = db.stock[sid], d = r3((next[sid] || 0) - (prev[sid] || 0)), dr = r3((nextReal[sid] || 0) - (prevReal[sid] || 0)); if (!it || (!d && !dr)) continue;
      it.acctQty = r3((Number(it.acctQty) || 0) - d); if (dr) it.qty = r3((Number(it.qty) || 0) - dr);
      it.moves = Array.isArray(it.moves) ? it.moves : [];
      it.moves.push({ id: newId(), type: 'wo', qty: d || dr, ...(dr ? { real: dr } : {}), acct: true, acctBalance: it.acctQty, balance: Number(it.qty) || 0, orderId: col === 'orders' ? id : (target.orderId || null), note: (prev[sid] ? 'Изменён список для списания по ' : 'Списание по ') + what, by: user.id, at });
      it.updatedAt = at; it.updatedBy = user.id;
    }
    target.woMap = map;
    if (target.woDraft) { delete target.woDraft.map; if (!target.woDraft.full) delete target.woDraft; }
    target.writeoff = { at, by: user.id, applied: true, ...(full ? { real: true } : {}), lines: lines.map(L => ({ stockId: L.stockId, name: L.name, sku: L.sku, unit: L.unit, qty: L.take, need: L.need })) };
    saveDb();
  return { writeoff: target.writeoff };
}
/* a warehouse position gets a new name everywhere it is used: the position itself, the components of the products (catalogue and orders),
   the materials of the works, «Передаём подрядчику», the lists «на весь объём» and the drafts of the write-off lists, the saved write-off
   lists, the lines of invoices and waybills, the purchases from an IP; a line is the position when it carries its id or the old name.
   Returns how many lines were renamed (the position itself not counted) */
/* two warehouse positions become one (a new name of a position is the name of another one): the balances add up, the moves are joined,
   the price is the average weighted by the accounting balances; every reference to the merged position (stockId, the replacements of
   the write-off lists «id:…») goes to the one that stays; the merged position is deleted. Returns the id that stays */
function mergeStock(src, dst, user){
  const S = db.stock[src], T = db.stock[dst]; if (!S || !T || src === dst) return dst;
  const qa = Number(T.acctQty) || 0, qb = Number(S.acctQty) || 0, pa = Number(T.price), pb = Number(S.price), ha = T.price != null && T.price !== '' && Number.isFinite(pa), hb = S.price != null && S.price !== '' && Number.isFinite(pb);
  if (ha && hb) T.price = qa + qb > 0 ? r2((pa * qa + pb * qb) / (qa + qb)) : pa; else if (hb) T.price = pb;
  if (T.acctSum != null || S.acctSum != null) T.acctSum = r2((Number(T.acctSum) || (ha ? pa * qa : 0)) + (Number(S.acctSum) || (hb ? pb * qb : 0)));
  T.qty = r3((Number(T.qty) || 0) + (Number(S.qty) || 0)); T.acctQty = r3(qa + qb);
  const at = new Date().toISOString();
  T.moves = [...(T.moves || []), ...(S.moves || [])].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  T.moves.push({ id: newId(), type: 'adj', qty: Number(S.qty) || 0, acctQty: qb, acct: true, acctBalance: T.acctQty, balance: T.qty, note: `Объединена с позицией «${S.name}»`, by: user.id, at });
  if (!T.sku && S.sku) T.sku = S.sku; if (!T.name1c && S.name1c) T.name1c = S.name1c; if (!T.location && S.location) T.location = S.location; if (S.note && S.note !== T.note && !/^Добавлено по /.test(S.note)) T.note = [T.note, S.note].filter(Boolean).join('; ');
  T.updatedAt = at; T.updatedBy = user.id;
  // every reference: the field stockId, the maps of the replaced nomenclature («id:<old>» → id)
  const walk = (o, depth = 0) => { if (!o || typeof o !== 'object' || depth > 12) return; if (Array.isArray(o)) { o.forEach(x => walk(x, depth + 1)); return; }
    if (o.stockId === src) o.stockId = dst;
    for (const k of Object.keys(o)) { const v = o[k]; if (k === 'id:' + src) { if (!o['id:' + dst]) o['id:' + dst] = v === src ? dst : v; delete o[k]; continue; } if (v === src && (k === 'woMap' || /^(id|n):/.test(k))) o[k] = dst; else if (v && typeof v === 'object') walk(v, depth + 1); } };
  for (const k of ['orders', 'jobs', 'products', 'invoices', 'receipts']) walk(db[k]);
  for (const k of ['checks', 'ipBuys', 'm15']) walk(db[k]);
  delete db.stock[src];
  return dst;
}
/* the exact name of a position in 1C (as in the balances report): the files for 1C carry it, so 1C finds its nomenclature and does not
   make a second one; the article too, when the report has it */
const set1c = (it, r) => { if (!it || !r) return; const n = String(r.name || '').trim(); if (n) it.name1c = n; if (r.sku && !it.sku) it.sku = String(r.sku).trim(); };
const name1c = (it, fallback) => (it && (it.name1c || it.name)) || fallback || '';
// the same cleaning as the browser does when it reads a waybill (docNameClean): only the name of the goods stays
function docNameCleanS(s){
  let n = String(s || '').replace(/Страница\s+\d+\s+из\s+\d+/gi, ' ').replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\b\d{8}\/\d{6}\/\d{7}\b/g, ' ').replace(/(^|\s)\d{4}\/\d{6,8}(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  const mc = /^(?:\d{1,3}\s+)?((?:[A-Za-zА-Яа-яЁё0-9]{1,4}-)?\d{5,})\s+(?:\d{1,3}\s+)?(?=\S*[A-Za-zА-Яа-яЁё])/.exec(n); if (mc) n = n.slice(mc[0].length);   // a nomenclature code at the start with the number of the row
  const m = /^((?:\d+\s+){2,})(?=\D)/.exec(n); if (m) { const T = m[1].trim().split(/\s+/); if (T[T.length - 1].length <= 4) n = n.slice(m[0].length); }
  return n.trim();
}
function renameStockEverywhere(sid, oldName, newName, user){
  const it = db.stock[sid]; if (!it) return 0; const old = normName(oldName); let n = 0;
  const fix = x => { if (!x || typeof x !== 'object') return; if (x.stockId === sid || (!x.stockId && old && normName(x.name) === old)) { if (x.name !== newName) { x.name = newName; n++; } if (!x.stockId && 'stockId' in x) x.stockId = sid; } };
  const each = (L, f = fix) => (Array.isArray(L) ? L : []).forEach(f);
  it.name = newName; it.updatedAt = new Date().toISOString(); it.updatedBy = user.id;
  const wo = o => { if (!o) return; each(o.woFull && o.woFull.lines); each(o.woDraft && o.woDraft.full); each(o.writeoff && o.writeoff.lines); };
  for (const p of Object.values(db.products || {})) each(p.components);
  for (const o of Object.values(db.orders || {})) { for (const p of o.products || []) each(p.components); each(o.components); wo(o); }
  for (const j of Object.values(db.jobs || {})) { each(j.materials); each(j.toCp); wo(j); }
  for (const inv of Object.values(db.invoices || {})) { each(inv.items); each(inv.income && inv.income.lines); }
  for (const r of Object.values(db.receipts || {})) each(r.lines);
  for (const x of Array.isArray(db.ipBuys) ? db.ipBuys : []) { if ((x.income || []).some(l => l.stockId === sid) || normName(x.name) === old) { if (x.name !== newName) { x.name = newName; n++; } each(x.income); } }
  return n;
}
function writeoffLines(o, mapOverride) {
  const taken = woTaken(o);
  const byName = new Map(Object.entries(db.stock).map(([id, it]) => [normName(it.name), id]));
  const map = mapOverride || o.woMap || {};
  const lines = new Map();
  for (const p of woProducts(o)) {
    const k = Number(p.qty) || 0;
    for (const c of p.components || []) {
      const sid0 = (c.stockId && db.stock[c.stockId]) ? c.stockId : byName.get(normName(c.name));
      if (!sid0 && !String(c.name || '').trim()) continue;
      const key0 = sid0 ? 'id:' + sid0 : 'n:' + normName(c.name);
      const sid = map[key0] && db.stock[map[key0]] ? map[key0] : sid0;
      const it = sid ? db.stock[sid] : null;
      const key = sid ? 'id:' + sid : key0;
      const L = lines.get(key) || { key, keys: [], name: it ? it.name : c.name, sku: it ? it.sku || '' : '', unit: (it && it.unit) || c.unit || 'шт', need: 0, acct: it ? r3((Number(it.acctQty) || 0) + (taken[sid] || 0)) : 0, real: it ? Number(it.qty) || 0 : 0, inStock: !!it, stockId: sid || null, replaced: false, products: [] };
      if (!L.keys.includes(key0)) L.keys.push(key0);
      if (sid !== sid0) L.replaced = true;
      L.need = Math.round((L.need + (Number(c.qty) || 0) * k) * 1000) / 1000;
      if (p.name && !L.products.includes(p.name)) L.products.push(p.name);
      lines.set(key, L);
    }
  }
  return [...lines.values()].map(L => {
    const source = !L.inStock ? 'none' : L.acct >= L.need - 1e-9 ? 'acct' : 'short';
    const shortage = source === 'acct' ? 0 : Math.round((L.need - (L.inStock ? L.acct : 0)) * 1000) / 1000;
    // what will be written off: the quantity, but not more than the accounting balance
    const take = L.inStock ? r3(Math.max(0, Math.min(L.need, L.acct))) : 0;
    return { ...L, source, shortage, take };
  });   // in the order the lines were added to the list (not by name)
}
const SOURCE_LABEL = { acct: 'Хватает', short: 'Не хватает', none: 'Нет в бухгалтерских остатках' };
function zipStore(entries) {
  const now = new Date();
  const t = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const d = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  const parts = [], central = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8'), data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8'), crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8); h.writeUInt16LE(t, 10); h.writeUInt16LE(d, 12);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10); c.writeUInt16LE(t, 12); c.writeUInt16LE(d, 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    parts.push(h, name, data); central.push(c, name); offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
const xmlEsc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
const colName = i => { let s = ''; i++; while (i) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); } return s; };
/* rows: arrays of { v, s } (s = style index); numbers become numeric cells */
const xlsxBuffer = (sheetName, rows, widths) => xlsxBook([{ name: sheetName, rows, widths }]);
function xlsxSheet(rows, widths) {
  const sheetRows = rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((c, ci) => {
    if (c == null) return '';
    const ref = colName(ci) + (ri + 1), cell = typeof c === 'object' ? c : { v: c };
    const st = cell.s ? ` s="${cell.s}"` : '';
    if (typeof cell.v === 'number') return `<c r="${ref}"${st}><v>${cell.v}</v></c>`;
    return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(cell.v)}</t></is></c>`;
  }).join('') + '</row>').join('');
  const cols = widths ? '<cols>' + widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>' : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${sheetRows}</sheetData></worksheet>`;
}
/* sheets: [{ name, rows, widths }] */
function xlsxBook(sheets) {
  const fill = rgb => `<fill><patternFill patternType="solid"><fgColor rgb="FF${rgb}"/><bgColor indexed="64"/></patternFill></fill>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="General"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts>
<fills count="7"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fill('E3E8E5')}${fill('DFF2E4')}${fill('DDEBF8')}${fill('FBE1E1')}${fill('EDEFF2')}</fills>
<borders count="2"><border/><border><left style="thin"><color rgb="FFC8CFCB"/></left><right style="thin"><color rgb="FFC8CFCB"/></right><top style="thin"><color rgb="FFC8CFCB"/></top><bottom style="thin"><color rgb="FFC8CFCB"/></bottom></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="13"><xf/>
<xf fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1"><alignment wrapText="1" vertical="center"/></xf>
<xf borderId="1" applyBorder="1"><alignment wrapText="1" vertical="top"/></xf>
<xf numFmtId="164" borderId="1" applyNumberFormat="1" applyBorder="1"/>
<xf fillId="3" borderId="1" applyFill="1" applyBorder="1"><alignment wrapText="1" vertical="top"/></xf>
<xf numFmtId="164" fillId="3" borderId="1" applyNumberFormat="1" applyFill="1" applyBorder="1"/>
<xf fillId="4" borderId="1" applyFill="1" applyBorder="1"><alignment wrapText="1" vertical="top"/></xf>
<xf numFmtId="164" fillId="4" borderId="1" applyNumberFormat="1" applyFill="1" applyBorder="1"/>
<xf fillId="5" borderId="1" applyFill="1" applyBorder="1"><alignment wrapText="1" vertical="top"/></xf>
<xf numFmtId="164" fillId="5" borderId="1" applyNumberFormat="1" applyFill="1" applyBorder="1"/>
<xf fontId="2" applyFont="1"/>
<xf fillId="6" borderId="1" applyFill="1" applyBorder="1"><alignment wrapText="1" vertical="top"/></xf>
<xf numFmtId="164" fillId="6" borderId="1" applyNumberFormat="1" applyFill="1" applyBorder="1"/>
</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((x, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((x, i) => `<sheet name="${xmlEsc(x.name).slice(0, 31)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((x, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: styles },
    ...sheets.map((x, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: xlsxSheet(x.rows, x.widths) })),
  ];
  return zipStore(files);
}
/* sheet «Товары»: one header row and the goods — the form 1C reads with «Загрузить из файла» (columns are recognized by their headers);
   names are taken from the warehouse position, which carries the 1C name after the balances import; sheet «Реквизиты»: the document */
function receiptXlsx(d) {
  const lines = (d.lines || []).filter(x => x && x.name);
  const nameOf = x => { const it = x.stockId && db.stock[x.stockId]; return it ? name1c(it) : x.name; }, skuOf = x => { const it = x.stockId && db.stock[x.stockId]; return (it && it.sku) || x.sku || ''; };
  const sumOf = x => Number(x.sum) > 0 ? r2(x.sum) : r2((Number(x.qty) || 0) * (Number(x.price) || 0));
  const head = ['№', 'Номенклатура', 'Артикул', 'Единица', 'Количество', 'Цена', 'Сумма', 'Наименование в накладной'].map(v => ({ v, s: 1 }));
  const goods = [head, ...lines.map((x, i) => [{ v: i + 1, s: 3 }, { v: nameOf(x), s: 2 }, { v: skuOf(x), s: 2 }, { v: x.unit || 'шт', s: 2 }, { v: Number(x.qty) || 0, s: 3 },
    { v: Number(x.price) || 0, s: 3 }, { v: sumOf(x), s: 3 }, { v: x.name !== nameOf(x) ? x.name : '', s: 2 }])];
  const cp = d.inn ? null : Object.values(db.counterparties || {}).find(c => normName(c.name) === normName(d.supplier));
  const o = d.orderId && db.orders[d.orderId], u = d.income && d.income.by && users.find(x => x.id === d.income.by);
  const total = r2(lines.reduce((a, x) => a + sumOf(x), 0));
  const info = [
    [{ v: 'Поступление товаров', s: 10 }],
    [],
    ['Основание', d.kind],
    ['Номер входящего документа', d.number || ''],
    ['Дата входящего документа', d.date ? ruDate(d.date) : ''],
    ['Поставщик (контрагент)', d.supplier || ''],
    ['ИНН поставщика', d.inn || (cp && cp.inn) || ''],
    ...(d.invoice ? [['Счёт поставщика', d.invoice]] : []),
    ...(o ? [['Заказ', `${o.number || ''} · ${o.title || ''}`]] : []),
    ['Строк', lines.length],
    ['Сумма по строкам', total],
    ['Оприходовано на склад', d.income && d.income.at ? new Date(d.income.at).toLocaleString('ru-RU', { timeZone: process.env.TZ || 'Europe/Moscow' }) + (u ? ', ' + u.name : '') : 'ещё не оприходовано'],
    [],
    ['Как загрузить в 1С:Бухгалтерию 8:'],
    ['1. Покупки → Поступление (акты, накладные, УПД) → Поступление → Товары (накладная, УПД).'],
    ['2. Заполните контрагента, номер и дату входящего документа с этого листа.'],
    ['3. На вкладке «Товары» нажмите «Загрузить» (или «Ещё» → «Загрузить из файла») и выберите этот файл — данные на листе «Товары».'],
    ['4. Проверьте сопоставление номенклатуры и ставку НДС, проведите документ.'],
  ];
  return xlsxBook([{ name: 'Товары', rows: goods, widths: [5, 50, 16, 9, 12, 13, 14, 40] }, { name: 'Реквизиты', rows: info, widths: [30, 60] }]);
}
/* the write-off list as an Excel file for 1C: sheet «Товары» — one header row and the materials (1С:Бухгалтерия 8:
   «Требование-накладная» → «Материалы» → «Загрузить» → «Из файла»; columns are recognized by their headers);
   «Реквизиты» — what it is for and how to load; «Проверка остатков» — the coloured check against the accounting balances */
function writeoffXlsx(o) {
  const lines = writeoffLines(o);
  const fmt = iso => iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: process.env.TZ || 'Europe/Moscow' }) : 'не загружались';
  const job = /^работа/.test(o.number || ''), cp = o.customerId && db.counterparties[o.customerId];
  const ord = job && o.orderId && db.orders[o.orderId];
  const wb = o.writeoff, u = wb && users.find(x => x.id === wb.by);
  // the lines of the saved list when it is saved (that is what was taken off the books), otherwise the current ones
  const out = (wb && Array.isArray(wb.lines) && wb.lines.length ? woSavedOrdered(o, lines).map(L => { const it = L.stockId && db.stock[L.stockId]; return { name: it ? name1c(it) : L.name, sku: (it && it.sku) || L.sku || '', unit: (it && it.unit) || L.unit || 'шт', qty: Number(L.qty) || 0 }; })
    : lines.map(L => { const it = L.stockId && db.stock[L.stockId]; return { name: it ? name1c(it) : L.name, sku: (it && it.sku) || L.sku || '', unit: L.unit || 'шт', qty: L.take }; })).filter(L => L.qty > 0);
  // one line per nomenclature of 1C (the same name and unit twice in the file — 1C would make two lines or a second nomenclature)
  const m1 = new Map(); for (const L of out) { const k = normName(L.name) + '|' + normName(L.unit); const x = m1.get(k); if (x) { x.qty = r3(x.qty + L.qty); if (!x.sku && L.sku) x.sku = L.sku; } else m1.set(k, { ...L }); }
  out.splice(0, out.length, ...m1.values());
  const goods = [['№', 'Номенклатура', 'Артикул', 'Единица', 'Количество'].map(v => ({ v, s: 1 })),
    ...out.map((L, i) => [{ v: i + 1, s: 3 }, { v: L.name, s: 2 }, { v: L.sku || '', s: 2 }, { v: L.unit, s: 2 }, { v: L.qty, s: 3 }])];
  const bad = lines.filter(L => L.source !== 'acct'), inFile = new Set(out.map(L => normName(L.name)));
  const miss = lines.filter(L => !(L.take > 0) && !inFile.has(normName(L.stockId && db.stock[L.stockId] ? name1c(db.stock[L.stockId]) : L.name)));
  const info = [
    [{ v: 'Списание материалов', s: 10 }],
    [],
    ['Основание', job ? `${o.title || ''}` : `Заказ на производство ${o.number || ''} · ${o.title || ''}`],
    ...(ord ? [['Заказ на производство', `${ord.number || ''} · ${ord.title || ''}`]] : []),
    ...(cp || o.customer ? [['Заказчик', cp ? cp.name : o.customer]] : []),
    ...(woFullOn(o) ? [['Состав списка', 'на весь объём (изделия заказа не учитываются)']] : []),
    ['Список для списания', wb ? `сохранён ${fmt(wb.at)}${u ? ', ' + u.name : ''}` : 'ещё не сохранён — в файле текущие строки'],
    ['Строк', out.length],
    ['Бухгалтерские остатки', db.meta.acct ? `из 1С ${fmt(db.meta.acct.at)}${db.meta.acct.file ? ' (' + db.meta.acct.file + ')' : ''}` : 'выгрузка 1С не загружалась'],
    ...(bad.length ? [['Внимание', `не хватает в бухгалтерских остатках: ${bad.length} — см. лист «Проверка остатков»`]] : []),
    ...(miss.length ? [['Не вошли в файл', `${miss.length} поз. — их нет в бухгалтерских остатках, списывать в 1С нечего: ${miss.map(L => L.name).join('; ')}`.slice(0, 30000)]] : []),
    ['Сформирован', fmt(new Date().toISOString())],
    [],
    ['Как загрузить в 1С:Бухгалтерию 8:'],
    ['1. Производство → Требования-накладные (для монтажа — Склад → Списание товаров) → Создать.'],
    ['2. Укажите склад и счёт затрат; в комментарии — основание с этого листа.'],
    ['3. На вкладке «Материалы» («Товары») нажмите «Загрузить» (или «Ещё» → «Загрузить из файла») и выберите этот файл — данные на листе «Товары».'],
    ['4. Проверьте сопоставление номенклатуры и проведите документ.'],
  ];
  const st = { acct: [4, 5], short: [8, 9], none: [8, 9] };
  const check = [
    ['№', 'Наименование', 'Ед.', 'Нужно списать', 'Спишется', 'Бух. остаток', 'Факт. остаток', 'Состояние', 'Не хватает', 'Изделия'].map(v => ({ v, s: 1 })),
    ...lines.map((L, i) => { const [ts, ns] = st[L.source]; return [
      { v: i + 1, s: ns }, { v: L.name, s: ts }, { v: L.unit, s: ts }, { v: L.need, s: ns }, { v: L.take, s: ns },
      L.inStock ? { v: L.acct, s: ns } : { v: '—', s: ts }, L.inStock ? { v: L.real, s: ns } : { v: '—', s: ts },
      { v: SOURCE_LABEL[L.source], s: ts }, L.shortage ? { v: L.shortage, s: ns } : { v: '', s: ts }, { v: L.products.join(', '), s: ts }]; }),
    [],
    [{ v: 'Хватает бухгалтерского остатка', s: 4 }],
    [{ v: 'Позиции нет в бухгалтерских остатках или её не хватает', s: 8 }],
  ];
  return xlsxBook([{ name: 'Товары', rows: goods, widths: [5, 50, 16, 9, 12] }, { name: 'Реквизиты', rows: info, widths: [30, 70] }, { name: 'Проверка остатков', rows: check, widths: [5, 42, 7, 13, 11, 13, 13, 30, 12, 30] }]);
}

/* the plain table of a write-off: what had to be written off, what is written off (not more than the books), what is short */
// the lines of a saved write-off in the order of the list (older saves were sorted by name)
function woSavedOrdered(o, lines) {
  const pos = new Map(lines.map((L, i) => [L.stockId || 'n:' + normName(L.name), i]));
  return o.writeoff.lines.map((L, i) => ({ L, k: pos.has(L.stockId || 'n:' + normName(L.name)) ? pos.get(L.stockId || 'n:' + normName(L.name)) : 1e6 + i })).sort((a, b) => a.k - b.k).map(x => x.L);
}
// the saved write-off does not match the list any more (lines added, removed or changed after «Сохранить список»)
function woStale(o, lines) {
  if (!(o.writeoff && o.writeoff.applied)) return false;
  const a = woTaken(o), b = {}; lines.forEach(L => { if (L.stockId && L.take > 0) b[L.stockId] = r3((b[L.stockId] || 0) + L.take); });
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].some(k => Math.abs((a[k] || 0) - (b[k] || 0)) > 1e-9);
}
function writeoffPlainXlsx(o) {
  const lines = writeoffLines(o), wb = o.writeoff, saved = !!(wb && wb.applied && Array.isArray(wb.lines)), took = saved ? woTaken(o) : {};
  const fmt = iso => iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: process.env.TZ || 'Europe/Moscow' }) : '';
  // exactly the lines of the list, in its order; «Списано» — what the saved write-off took (or what will be taken)
  // by the current list and the books (with what this order already took): exactly what the window shows
  const rows = lines.map(L => ({ name: L.name, unit: L.unit || 'шт', need: L.need, got: L.take, short: r3(Math.max(0, L.need - L.take)) }));
  const what = /^работа/.test(o.number || '') ? `${o.title || ''}` : `Заказ ${o.number || ''} · ${o.title || ''}`;
  const t = [
    [{ v: 'Списание материалов — ' + what, s: 10 }],
    [saved ? `Списание сохранено ${fmt(wb.at)}` : 'Список ещё не сохранён — в столбце «Списано» показано, сколько спишется'],
    [],
    ['№', 'Номенклатура', 'Ед.', 'Нужно списать', 'Списано', 'Не хватает'].map(v => ({ v, s: 1 })),
    ...rows.map((x, i) => [{ v: i + 1, s: x.short ? 9 : 3 }, { v: x.name, s: x.short ? 8 : 2 }, { v: x.unit, s: x.short ? 8 : 2 }, { v: x.need, s: x.short ? 9 : 3 }, { v: x.got, s: x.short ? 9 : 3 }, x.short ? { v: x.short, s: 9 } : { v: '', s: 2 }]),
  ];
  return xlsxBook([{ name: 'Списание', rows: t, widths: [5, 60, 7, 15, 13, 13] }]);
}
/* ---------- ZIP of invoices to pay (stored, no compression; no dependencies) ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
const safeName = s => String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'без названия';
function writeAsync(res, buf) { return new Promise(r => { if (res.write(buf)) r(); else res.once('drain', r); }); }

/* «Закупка для»: besides an order or a work an invoice may be for the household needs, the development of a product (which one),
   equipment and tools, or something else (what exactly) */
const INV_FOR = { house: 'Хозяйственные нужды', dev: 'Разработка изделия', equip: 'Оборудование и инструмент', cons: 'Расходные материалы', other: 'Иное' };
const invForLabel = i => INV_FOR[i.forKind] ? INV_FOR[i.forKind] + (i.forNote ? ': ' + i.forNote : '') : '';
async function sendInvoicesZip(res, user, orderFilter) {
  const list = Object.entries(db.invoices).map(([id, i]) => ({ id, ...i }))
    .filter(i => i.status === 'topay' && (!orderFilter || i.orderId === orderFilter))
    .sort((a, b) => String((db.orders[a.orderId] || {}).number || '').localeCompare(String((db.orders[b.orderId] || {}).number || ''), 'ru', { numeric: true })
      || String(a.due || '9').localeCompare(String(b.due || '9')));
  if (!list.length) return fail(res, 404, 'Нет счетов к оплате');

  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  const used = new Set(), central = [], seenIds = [];
  const unique = name => {
    let n = name, k = 2; const dot = name.lastIndexOf('.');
    while (used.has(n.toLowerCase())) { n = dot > name.lastIndexOf('/') ? `${name.slice(0, dot)} (${k})${name.slice(dot)}` : `${name} (${k})`; k++; }
    used.add(n.toLowerCase()); return n;
  };
  const csvCell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const money = n => (Number(n) || 0).toFixed(2).replace('.', ',');
  const fmtD = d => d ? String(d).split('-').reverse().join('.') : '';
  const rows = [['Заказ', 'Выставлен счёт заказчику', '№ счёта', 'Дата счёта', 'Поставщик', 'Назначение', 'Сумма, ₽', 'Оплатить до', 'Файл в архиве']];
  let total = 0;

  const stamp = new Date().toISOString().slice(0, 10);
  const zipName = `Счета к оплате ${stamp}.zip`;
  res.writeHead(200, {
    ...SEC_HEADERS,
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="invoices-${stamp}.zip"; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    'Cache-Control': 'no-store',
  });
  let offset = 0;
  const addEntry = async (name, data) => {
    const nameBuf = Buffer.from(name, 'utf8'), crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(dosTime, 10); h.writeUInt16LE(dosDate, 12); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(0, 28);
    central.push({ nameBuf, crc, size: data.length, offset });
    await writeAsync(res, h); await writeAsync(res, nameBuf); await writeAsync(res, data);
    offset += 30 + nameBuf.length + data.length;
  };

  for (const i of list) {
    const o = db.orders[i.orderId] || {};
    const folder = safeName(INV_FOR[i.forKind] ? INV_FOR[i.forKind] : `Заказ ${o.number || '—'} ${o.title || ''}`);
    let inZip = 'нет файла';
    const meta = i.file && db.files[i.file.id];
    if (meta) {
      const fp = path.join(filesDir(), i.file.id);
      let data = null; try { data = fs.readFileSync(fp); } catch {}
      if (data) {
        const orig = meta.name || i.file.name || '';
        const ext = /\.[A-Za-z0-9]{1,6}$/.test(orig) ? orig.slice(orig.lastIndexOf('.')) : '';
        inZip = unique(`${folder}/Счёт ${safeName(i.number)} ${safeName(i.supplier)}${ext}`);
        await addEntry(inZip, data);
        seenIds.push(i.file.id);
      } else inZip = 'файл не найден на сервере';
    }
    total += Number(i.amount) || 0;
    rows.push([INV_FOR[i.forKind] ? invForLabel(i) : `${o.number || ''} ${o.title || ''}${o.orderNo ? ` (заказ № ${o.orderNo})` : ''}`.trim(), o.billNo ? `№ ${o.billNo}${o.billDate ? ' от ' + fmtD(o.billDate) : ''}` : '',
      i.number, fmtD(i.date), i.supplier, i.purpose, money(i.amount), fmtD(i.due), inZip]);
  }
  rows.push(['Итого', '', '', '', '', '', money(total), '', '']);
  await addEntry(unique('Реестр счетов к оплате.csv'), Buffer.from('\ufeff' + rows.map(r => r.map(csvCell).join(';')).join('\r\n'), 'utf8'));

  const cdStart = offset; let cdSize = 0;
  for (const e of central) {
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(dosTime, 12); c.writeUInt16LE(dosDate, 14); c.writeUInt32LE(e.crc, 16);
    c.writeUInt32LE(e.size, 20); c.writeUInt32LE(e.size, 24); c.writeUInt16LE(e.nameBuf.length, 28);
    c.writeUInt32LE(e.offset, 42);
    await writeAsync(res, c); await writeAsync(res, e.nameBuf);
    cdSize += 46 + e.nameBuf.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(cdStart, 16);
  res.end(end);
  markSeen(user, seenIds);
}

function serveFile(req, res, id) {
  const user = sessionUser(req);
  if (!user) return fail(res, 401, 'Требуется вход');
  if (orgState(orgById(user.orgId)).blocked) return fail(res, 423, 'Доступ организации заблокирован');
  const meta = db.files[id];
  if (!meta || !/^[\w-]+$/.test(id)) return fail(res, 404, 'Файл не найден');
  const fp = path.join(filesDir(), id);
  if (!fs.existsSync(fp)) return fail(res, 404, 'Файл не найден');
  markSeen(user, id);
  const inline = INLINE.has(meta.type);
  const enc = encodeURIComponent(meta.name);
  res.writeHead(200, {
    ...SEC_HEADERS,
    'Content-Type': inline ? meta.type + (meta.type.startsWith('text/') ? '; charset=utf-8' : '') : 'application/octet-stream',
    'Content-Length': meta.size,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${enc}"; filename*=UTF-8''${enc}`,
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    'Cache-Control': 'private, no-cache',
  });
  fs.createReadStream(fp).pipe(res);
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname === '/comm' || pathname === '/comm/' ? '/comm.html' : pathname;
  const fp = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!fp.startsWith(PUBLIC_DIR + path.sep)) return fail(res, 404, 'Не найдено');
  fs.readFile(fp, (err, buf) => {
    if (err) return fail(res, 404, 'Не найдено');
    // the page carries the version it was served with, so an old page left open on a phone knows to reload itself
    if (rel === '/index.html') buf = Buffer.from(buf.toString('utf8').split('__APP_VERSION__').join(APP_VERSION));
    res.writeHead(200, {
      ...SEC_HEADERS,
      'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
      'Cache-Control': rel === '/index.html' ? 'no-store' : 'no-cache',
    });
    res.end(buf);
  });
}

/* the readings of the power monitor: building and server room power (true — «в режиме»), the battery (raw value of the device, 840 and more — full) and the signal;
   a reading with the same state only refreshes the time of the last one */
const DEV_POWER = { 1: [false, false], 2: [true, true], 3: [false, true], 4: [true, false] };
/* the rows of «Этикетки для модемов» as JSON; the key goes in «Authorization: Bearer …» (or ?key=…); ?since=<time> — only rows added or changed after it */
const snHash = t => crypto.createHash('sha256').update(String(t)).digest();
const snRow = x => ({ imei: x.imei, sn: x.sn, iccid: x.iccid, ip: x.ip || '', fw: x.fw || '', at: x.at, updatedAt: x.updatedAt || x.at });
/* the guest page /comm of «Этикетки для модемов»: a login and a password set by the manager of an organization (kept as a hash);
   the guest sees only IMEI, SN, ICCID and IP-адрес of that organization, finds them and downloads Excel; a new password ends the old visits */
const SNG_DAYS = 30;
const sngCookie = (req, v, age) => `sng=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${COOKIE_SECURE || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : ''}`;
function sngSession(req) {
  const m = /(?:^|;\s*)sng=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return null;
  const [orgId, exp, ver, sig] = m[1].split('.'); if (!sig) return null;
  const want = Buffer.from(sign(`g.${orgId}.${exp}.${ver}`)), got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got) || Number(exp) < Date.now()) return null;
  return { orgId, ver };
}
async function snGuest(req, res, url) {
  const sub = url.pathname.split('/')[3] || '';
  if (req.method !== 'GET' && req.headers['x-sed'] !== '1') return fail(res, 403, 'Запрос отклонён');
  if (sub === 'login' && req.method === 'POST') {
    const tk = 'sng|' + clientIp(req); if (throttled(tk)) return fail(res, 429, 'Слишком много неверных попыток. Подождите 10 минут.');
    let b = {}; try { b = await readJsonBody(req) || {}; } catch { return fail(res, 400, 'Ожидается JSON'); }
    const login = String(b.login || '').trim().toLowerCase(), pw = String(b.password || '');
    for (const o of orgs) { const e = orgEntry(o.id), G = e.db.snmapGuest;
      if (G && G.hash && G.login === login && checkPassword(G, pw)) {
        const exp = Date.now() + SNG_DAYS * 864e5, body = `${o.id}.${exp}.${G.ver}`;
        G.lastAt = new Date().toISOString(); G.lastIp = clientIp(req); writeJSON(e.file, e.db); e.stamp = stamp(e.file);
        return send(res, 200, { ok: true, org: o.name }, { 'Set-Cookie': sngCookie(req, body + '.' + sign('g.' + body), SNG_DAYS * 86400) }); } }
    (attempts.get(tk) || attempts.set(tk, []).get(tk)).push(Date.now()); return fail(res, 401, 'Неверный логин или пароль');
  }
  if (sub === 'logout') return send(res, 200, { ok: true }, { 'Set-Cookie': sngCookie(req, '', 0) });
  const g = sngSession(req), o = g && orgById(g.orgId); if (!o) return fail(res, 401, 'Войдите');
  return await als.run(orgEntry(g.orgId), async () => {
    const G = db.snmapGuest; if (!G || G.ver !== g.ver) return fail(res, 401, 'Доступ изменён или выключен — войдите снова');
    const st = orgState(o); if (st.blocked) return fail(res, 423, st.message);
    const L = (Array.isArray(db.snmap) ? db.snmap : []).map((x, i) => ({ no: i + 1, imei: x.imei || '', sn: x.sn || '', iccid: x.iccid || '', ip: x.ip || '' }));
    if (sub === 'list' && req.method === 'GET') return send(res, 200, { org: o.name, count: L.length, items: L });
    if (sub === 'xlsx' && req.method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim().toUpperCase().replace(/\s+/g, ''), R = q ? L.filter(x => [x.imei, x.sn, x.iccid, x.ip].some(v => String(v).toUpperCase().includes(q))) : L;
      const buf = xlsxBuffer('Модемы', [['№', 'IMEI', 'SN', 'ICCID', 'IP-адрес'].map(v => ({ v, s: 1 })), ...R.map(x => [x.no, x.imei, x.sn, x.iccid, x.ip].map(v => ({ v, s: 2 })))], [7, 20, 18, 24, 16]);
      const name = `Модемы ${new Date().toISOString().slice(0, 10)}.xlsx`;
      return send(res, 200, buf, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="modems.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}` });
    }
    return fail(res, 404, 'Не найдено');
  });
}
async function snExport(req, res, url, o) {
  const st = orgState(o); if (st.blocked) return fail(res, 423, st.message);
  const A = db.snmapApi, m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i), key = m ? m[1] : url.searchParams.get('key') || '';
  const throttleKey = 'snexp|' + clientIp(req);
  if (throttled(throttleKey)) return fail(res, 429, 'Слишком много неверных ключей. Подождите 10 минут.');
  if (!A || !A.hash || !key || !crypto.timingSafeEqual(snHash(key), Buffer.from(A.hash, 'hex'))) { attempts.get(throttleKey).push(Date.now()); return fail(res, 401, 'Неверный ключ доступа'); }
  const since = url.searchParams.get('since'), L = (Array.isArray(db.snmap) ? db.snmap : []).map(snRow).filter(x => !since || String(x.updatedAt) > since);
  // when and from where it was last used (without a new revision — the open pages need not reload)
  A.lastUsedAt = new Date().toISOString(); A.lastIp = clientIp(req); { const e = ctx(); writeJSON(e.file, e.db); e.stamp = stamp(e.file); }
  return send(res, 200, { organization: o.name, generatedAt: new Date().toISOString(), count: L.length, items: L });
}
async function devIn(req, res, url, key) {
  const c = reqCfgOf();
  if (!c.devToken || key !== c.devToken) return fail(res, 403, 'Неверный ключ устройства');
  let b = Object.fromEntries(url.searchParams);
  if (req.method === 'POST') { try { b = { ...b, ...(await readJsonBody(req)) }; } catch { return fail(res, 400, 'Ожидается JSON'); } }
  else if (req.method !== 'GET') return fail(res, 405, 'Метод не поддерживается');
  const bool = v => v === undefined || v === '' ? null : ['1', 'true', 'on', 'yes'].includes(String(v).toLowerCase());
  const num = v => v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
  const pw = DEV_POWER[Number(b.power)] || [bool(b.building), bool(b.server)];
  const rd = { building: pw[0], server: pw[1], battery: num(b.battery), signal: num(b.signal) };
  if (rd.building === null && rd.server === null && rd.battery === null && rd.signal === null) return fail(res, 400, 'Нет данных: power (1–4) или building/server, battery, signal');
  if (!Array.isArray(db.devReadings)) db.devReadings = [];
  const L = db.devReadings, last = L[L.length - 1], now = new Date().toISOString(), full = x => x === null ? null : x >= 840;
  if (last && last.building === rd.building && last.server === rd.server && full(last.battery) === full(rd.battery)) Object.assign(last, rd, { upd: now });
  else { L.push({ no: (last ? last.no : 0) + 1, ...rd, at: now, upd: now }); if (L.length > 500) L.splice(0, L.length - 500); }
  saveDb();
  return send(res, 200, { ok: true });
}
function startServer() {
  if (!users.length) {
    const login = process.env.ADMIN_LOGIN, pw = process.env.ADMIN_PASSWORD;
    if (login && pw) { addUser(login, 'admin', process.env.ADMIN_NAME || 'Администратор', pw, MAIN_ORG, true); console.log(`Создан администратор системы «${login}».`); }
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try { syncFromDisk(); } catch (e) { console.error(e); }
    try {
      // a device of a requests organization reports the power of the building and the server room (no session: the key of the organization)
      if (url.pathname.startsWith('/api/dev-in/')) {
        const [, , , orgId, key] = url.pathname.split('/');
        const o = orgById(orgId);
        if (!o || o.type !== 'requests' || !key) return fail(res, 404, 'Не найдено');
        return await als.run(orgEntry(orgId), async () => devIn(req, res, url, key));
      }
      // the guest page of «Этикетки для модемов» (its own login, no session of the system)
      if (url.pathname.startsWith('/api/sn-guest/')) return await snGuest(req, res, url);
      // «Этикетки для модемов» for another server: GET /api/sn-export/<organization> with the key of the organization (no session)
      if (url.pathname.startsWith('/api/sn-export/')) {
        const orgId = url.pathname.split('/')[3] || '', o = orgById(orgId);
        if (!o || req.method !== 'GET') return fail(res, 404, 'Не найдено');
        return await als.run(orgEntry(orgId), async () => snExport(req, res, url, o));
      }
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/files/')) {
        // every request works inside the data of the signed-in user's organization
        const su = sessionUser(req), org = su && orgById(su.orgId) ? su.orgId : MAIN_ORG;
        countRequest(su);
        return await als.run(orgEntry(org), async () => {
          if (url.pathname.startsWith('/api/')) return await api(req, res, url);
          if (req.method === 'GET') return serveFile(req, res, url.pathname.slice(7));
          fail(res, 405, 'Метод не поддерживается');
        });
      }
      if (req.method === 'GET') return serveStatic(req, res, url.pathname);
      fail(res, 405, 'Метод не поддерживается');
    } catch (e) {
      if (!e.status) console.error(e);
      if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'Внутренняя ошибка сервера');
    }
  });
  server.requestTimeout = 10 * 60e3;
  if (LISTEN_SOCKET) {
    try { fs.unlinkSync(LISTEN_SOCKET); } catch {}
    server.listen(LISTEN_SOCKET, () => {
      try { fs.chmodSync(LISTEN_SOCKET, 0o666); } catch {}
      console.log(`Управление предприятием: запущено на сокете ${LISTEN_SOCKET}  (данные: ${DATA_DIR})`);
    });
  } else {
    server.listen(PORT, HOST, () => console.log(`Управление предприятием: запущено на http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}  (данные: ${DATA_DIR})`));
  }
  if (!users.length) console.log('Пользователей нет: откройте сайт в браузере и создайте администратора.');
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

/* ---------- CLI ---------- */
function addUser(login, role, name, pw, orgId = MAIN_ORG, sys = false) {
  const u = { id: 'u_' + newId(), login: login.toLowerCase(), name, role, orgId, ...(sys ? { sys: true } : {}), ...hashPassword(pw), ver: 0, createdAt: new Date().toISOString() };
  users.push(u); saveUsers(); return u;
}
function validateUser(b, isNew) {
  const login = String(b.login || '').trim();
  if (isNew && !/^[a-z0-9._-]{2,40}$/i.test(login)) return 'Логин: от 2 символов, латиница, цифры, точка, дефис или подчёркивание';
  if (isNew && users.some(u => u.login === login.toLowerCase())) return 'Такой логин уже есть';
  if (!String(b.name || '').trim()) return 'Укажите имя';
  if (String(b.password || '').length < 8) return 'Пароль должен быть не короче 8 символов';
  return null;
}
function askPassword(prompt) {
  return new Promise(resolve => {
    if (!process.stdin.isTTY) { console.error('Укажите пароль последним аргументом'); process.exit(1); }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = s => { if (s.includes(prompt)) process.stdout.write(s); };
    rl.question(prompt, a => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}
async function cli(cmd, args) {
  const need = n => { if (args.length < n) { console.error('Недостаточно аргументов. См. README.md'); process.exit(1); } };
  if (cmd === 'useradd') {
    need(3);
    const [login, role, name] = args;
    if (!ROLES[role]) { console.error('Роль должна быть одной из: ' + Object.keys(ROLES).join(', ')); process.exit(1); }
    if (!/^[a-z0-9._-]{2,40}$/i.test(login)) { console.error('Логин: латиница, цифры, точка, дефис, подчёркивание'); process.exit(1); }
    if (users.some(u => u.login === login.toLowerCase())) { console.error('Такой логин уже есть'); process.exit(1); }
    const pw = args[3] || await askPassword('Пароль: ');
    if (pw.length < 8) { console.error('Пароль должен быть не короче 8 символов'); process.exit(1); }
    addUser(login, role, name, pw);
    console.log(`Пользователь «${login}» (${ROLES[role]}) создан.`);
  } else if (cmd === 'passwd') {
    need(1);
    const u = users.find(x => x.login === args[0].toLowerCase()); if (!u) { console.error('Нет такого пользователя'); process.exit(1); }
    const pw = args[1] || await askPassword('Новый пароль: ');
    if (pw.length < 8) { console.error('Пароль должен быть не короче 8 символов'); process.exit(1); }
    Object.assign(u, hashPassword(pw), { ver: (u.ver || 0) + 1 }); saveUsers();
    console.log('Пароль изменён, прежние входы этого пользователя завершены.');
  } else if (cmd === 'userdel') {
    need(1);
    const n = users.length; users = users.filter(x => x.login !== args[0].toLowerCase()); saveUsers();
    console.log(n === users.length ? 'Нет такого пользователя' : 'Пользователь удалён.');
  } else if (cmd === 'unblock') {
    need(1);
    const u = users.find(x => x.login === args[0].toLowerCase()); if (!u) { console.error('Нет такого пользователя'); process.exit(1); }
    u.blocked = false; saveUsers(); console.log('Блокировка снята.');
  } else if (cmd === 'users') {
    if (!users.length) console.log('Пользователей нет.');
    users.forEach(u => console.log(`${u.login.padEnd(20)} ${ROLES[u.role].padEnd(14)} ${(orgById(u.orgId)?.name || u.orgId).padEnd(24)} ${u.sys ? 'АДМИН СИСТЕМЫ  ' : ''}${u.blocked ? 'ЗАБЛОКИРОВАН  ' : ''}${u.name}`));
  } else if (cmd === 'backup') {
    const file = args[0] || `backup-${new Date().toISOString().slice(0, 10)}.json`;
    const e = orgEntry(args[1] || MAIN_ORG);
    writeJSON(path.resolve(file), e.db);
    console.log(`Записи выгружены в ${file}. Файлы вложений лежат в ${e.files}.`);
  } else if (cmd === 'archive') {
    const r = makeBackup(args[0] || null, null, 'Создана из командной строки');
    console.log(`Резервная копия: ${path.join(BACKUP_DIR, r.file)} (${(r.size / 1048576).toFixed(1)} МБ)`);
  } else if (cmd === 'restore') {
    need(1);
    const src = path.resolve(args[0]); if (!fs.existsSync(src)) { console.error('Нет такого файла'); process.exit(1); }
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = path.dirname(src) === BACKUP_DIR ? path.basename(src) : 'cli-' + stampName() + '-' + path.basename(src).replace(/[^\w.-]/g, '_');
    if (path.dirname(src) !== BACKUP_DIR) fs.copyFileSync(src, path.join(BACKUP_DIR, file));
    const B = loadBackup({ file });
    const scope = B.manifest.type === 'system' && !args[1] ? 'system' : 'org';
    const r = restoreBackup({ file }, scope, args[1] || B.manifest.orgId, null);
    console.log(`Восстановлено: ${scope === 'system' ? 'вся система' : 'организация ' + (args[1] || B.manifest.orgId)}. Копия прежнего состояния: ${r.safety ? path.join(BACKUP_DIR, r.safety.file) : '—'}${r.skipped.length ? '. Пропущены логины (заняты): ' + r.skipped.join(', ') : ''}`);
  } else if (cmd === 'orgs') {
    orgs.forEach(o => { const st = orgState(o); console.log(`${o.id.padEnd(14)} ${(st.blocked ? (st.reason === 'expired' ? 'СРОК ИСТЁК' : 'ЗАБЛОКИРОВАНА') : 'работает').padEnd(14)} ${(o.until ? 'до ' + ruDate(o.until) : '').padEnd(14)} ${o.name}  (пользователей: ${users.filter(u => u.orgId === o.id).length})`); });
  } else if (cmd === 'orgunblock') {
    need(1);
    const o = orgById(args[0]); if (!o) { console.error('Нет такой организации. Список: node server.js orgs'); process.exit(1); }
    o.blocked = false; o.until = ''; saveOrgs(); console.log(`Организация «${o.name}» разблокирована, срок снят.`);
  } else {
    console.error(`Неизвестная команда «${cmd}». См. README.md`); process.exit(1);
  }
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd) cli(cmd, args); else startServer();
