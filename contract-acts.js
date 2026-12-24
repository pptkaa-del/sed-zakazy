'use strict';
/* Акты приема-передачи выполненных работ с подрядчиками — ИП и самозанятыми (НПД).
   Word-документ (.docx) собирается без внешних зависимостей: ZIP + минимальный OOXML;
   образцы: «Акт к дог. с ИП», «Акт к дог. с самозанятым», «Акт к договору» и «Акт к ДС к договору» (НПД). */
const zlib = require('node:zlib');

/* ---------- ZIP (хранилище docx) ---------- */
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = b => { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function zip(entries) {
  const now = new Date();
  const t = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const d = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  const parts = [], central = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8'), raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8'), crc = crc32(raw);
    const data = zlib.deflateRawSync(raw, { level: 6 }), h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8); h.writeUInt16LE(t, 10); h.writeUInt16LE(d, 12);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10); c.writeUInt16LE(t, 12); c.writeUInt16LE(d, 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    parts.push(h, name, data); central.push(c, name); offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

/* ---------- WordprocessingML ---------- */
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
const rPr = ({ b, i, u, sz, color } = {}) => {
  const a = []; if (b) a.push('<w:b/><w:bCs/>'); if (i) a.push('<w:i/><w:iCs/>'); if (u) a.push('<w:u w:val="single"/>'); if (sz) a.push(`<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`); if (color) a.push(`<w:color w:val="${color}"/>`);
  return a.length ? `<w:rPr>${a.join('')}</w:rPr>` : '';
};
const run = (text, props = {}) => String(text ?? '').split('\n').map((t, k) => `<w:r>${rPr(props)}${k ? '<w:br/>' : ''}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`).join('');
const TAB = '<w:r><w:tab/></w:r>';
function p(content, o = {}) {
  const a = [];
  if (o.align) a.push(`<w:jc w:val="${o.align}"/>`);
  if (o.first) a.push(`<w:ind w:firstLine="${o.first}"/>`);
  if (o.left) a.push(`<w:ind w:left="${o.left}"/>`);
  if (o.before != null || o.after != null || o.line != null) a.push(`<w:spacing${o.before != null ? ` w:before="${o.before}"` : ''}${o.after != null ? ` w:after="${o.after}"` : ''}${o.line != null ? ` w:line="${o.line}" w:lineRule="auto"` : ''}/>`);
  if (o.keepNext) a.push('<w:keepNext/>');
  if (o.tabs) a.push(`<w:tabs>${o.tabs.map(([val, pos]) => `<w:tab w:val="${val}" w:pos="${pos}"/>`).join('')}</w:tabs>`);
  const body = Array.isArray(content) ? content.join('') : run(content, { b: o.b, i: o.i, u: o.u, sz: o.sz, color: o.color });
  return `<w:p>${a.length ? `<w:pPr>${a.join('')}</w:pPr>` : ''}${body}</w:p>`;
}
const BODY = { first: 567, align: 'both', after: 100 };
const cp = (text, o = {}) => p(text, { sz: 20, after: 40, before: 40, line: 240, ...o });

/* ---------- числа, суммы, даты ---------- */
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const n2 = v => String(Math.abs(Math.trunc(Number(v) || 0))).padStart(2, '0');
const fmtMoney = v => { const k = Math.round((Number(v) || 0) * 100), rub = Math.trunc(k / 100), kop = n2(k % 100); return `${String(rub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ').replace(/\u00a0/g, ' ')},${kop}`; };
const ONES_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUND = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];
const plural = (n, a, b, c) => { n = Math.abs(n) % 100; if (n >= 11 && n <= 19) return c; n %= 10; return n === 1 ? a : n >= 2 && n <= 4 ? b : c; };
const trip = (n, fem) => { const r = n % 100; return [HUND[Math.floor(n / 100)], ...(r >= 10 && r < 20 ? [TEENS[r - 10]] : [TENS[Math.floor(r / 10)], (fem ? ONES_F : ONES_M)[r % 10]])].filter(Boolean); };
function words(n) {
  n = Math.trunc(Math.abs(Number(n) || 0)); if (!n) return 'ноль';
  const mlrd = Math.floor(n / 1e9), m = Math.floor(n / 1e6) % 1000, t = Math.floor(n / 1000) % 1000, r = n % 1000, w = [];
  if (mlrd) w.push(...trip(mlrd), plural(mlrd, 'миллиард', 'миллиарда', 'миллиардов'));
  if (m) w.push(...trip(m), plural(m, 'миллион', 'миллиона', 'миллионов'));
  if (t) w.push(...trip(t, true), plural(t, 'тысяча', 'тысячи', 'тысяч'));
  if (r) w.push(...trip(r));
  return w.join(' ');
}
const amountWords = v => {
  const k = Math.round((Number(v) || 0) * 100), rub = Math.trunc(k / 100), kop = k % 100, w = words(rub);
  const rubText = String(rub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${rubText} (${w[0].toUpperCase() + w.slice(1)}) ${plural(rub, 'рубль', 'рубля', 'рублей')} ${n2(kop)} ${plural(kop, 'копейка', 'копейки', 'копеек')}`;
};
const DAY = s => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '')); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; };
const dateLong = s => { const d = DAY(s); return d ? `${n2(d.d)} ${MONTHS_GEN[d.m - 1]} ${d.y} г.` : ''; };
const dateShort = s => { const d = DAY(s); return d ? `${n2(d.d)}.${n2(d.m)}.${d.y}` : ''; };
const sentence = s => { const t = String(s || '').trim(); return t && !/[.!?…]$/.test(t) ? t + '.' : t; };

/* ---------- таблицы ---------- */
const PAGE_W = 9355;   // A4 210 мм минус поля 30 + 15 мм
const tc = (w, paras, o = {}) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${o.span ? `<w:gridSpan w:val="${o.span}"/>` : ''}<w:vAlign w:val="center"/></w:tcPr>${paras.join('')}</w:tc>`;
function itemsTable(rows, total) {
  const W = [620, 4235, 1250, 1550, 1700];
  const border = `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(k => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`).join('')}</w:tblBorders>`;
  const tblPr = `<w:tblPr><w:tblW w:w="${PAGE_W}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${border}<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="80" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>`;
  const grid = `<w:tblGrid>${W.map(w => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;
  const head = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${['№', 'Адрес', 'Количество, шт', 'Цена, руб.', 'Стоимость, руб.'].map((t, i) => tc(W[i], [cp(t, { b: true, align: 'center' })])).join('')}</w:tr>`;
  const body = rows.map((r, i) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${tc(W[0], [cp(String(i + 1), { align: 'center' })])}${tc(W[1], [cp(r.address, { align: 'left' })])}${tc(W[2], [cp('1', { align: 'center' })])}${tc(W[3], [cp(fmtMoney(r.price), { align: 'right' })])}${tc(W[4], [cp(fmtMoney(r.price), { align: 'right' })])}</w:tr>`).join('');
  const foot = `<w:tr><w:trPr><w:cantSplit/></w:trPr>${tc(W[0] + W[1], [cp('Итого:', { b: true, align: 'right' })], { span: 2 })}${tc(W[2], [cp(String(rows.length), { b: true, align: 'center' })])}${tc(W[3], [cp('', { align: 'right' })])}${tc(W[4], [cp(fmtMoney(total), { b: true, align: 'right' })])}</w:tr>`;
  return `<w:tbl>${tblPr}${grid}${head}${body}${foot}</w:tbl>`;
}
function signatures(customer, contractor, kind) {
  const noBorder = `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(k => `<w:${k} w:val="nil"/>`).join('')}</w:tblBorders>`;
  const W = [4677, 4678];
  const line = (t, o = {}) => cp(t || '', { align: 'left', after: 30, before: 0, ...o });
  const contact = r => [r.phone ? 'Тел.: ' + r.phone : '', r.email ? 'E-mail: ' + r.email : ''].filter(Boolean).join(' · ');
  const bankLine = r => [r.bik ? 'БИК ' + r.bik : '', r.acc ? 'р/с ' + r.acc : '', r.corr ? 'к/с ' + r.corr : ''].filter(Boolean).join(', ');
  const details = (r, o = {}) => [
    o.okpo && r.okpo ? line('ОКПО ' + r.okpo) : '',
    r.passport ? line('Паспорт: ' + r.passport) : '',
    r.addr ? line('Адрес: ' + r.addr) : '',
    r.paddr && r.paddr !== r.addr ? line('Почтовый адрес: ' + r.paddr) : '',
    contact(r) ? line(contact(r)) : '',
    r.bank ? line('Банк: ' + r.bank) : '',
    bankLine(r) ? line(bankLine(r)) : '',
  ].filter(Boolean);
  const left = [
    line('ЗАКАЗЧИК', { b: true, align: 'center', after: 120 }), line(customer.short, { b: true }), line(customer.ogrn ? 'ОГРН ' + customer.ogrn : ''),
    line(customer.inn && customer.kpp ? `ИНН/КПП ${customer.inn}/${customer.kpp}` : customer.inn ? 'ИНН ' + customer.inn : customer.kpp ? 'КПП ' + customer.kpp : ''), line(customer.position || ''), line(''), line(''),
    line('___________________ ' + (customer.signer || ''), { after: 80 }), line(customer.seal === false ? '' : 'М.П.'),
  ];
  left.splice(4, 0, ...details(customer, { okpo: true }));
  const right = kind === 'ip'
    ? [
      line('ПОДРЯДЧИК', { b: true, align: 'center', after: 120 }), line(contractor.shortName || 'ИП ' + contractor.fio, { b: true }), line(contractor.ogrnip ? 'ОГРНИП ' + contractor.ogrnip : ''),
      line(contractor.inn ? 'ИНН ' + contractor.inn : ''), line(contractor.role || 'Индивидуальный предприниматель'), line(''), line(''),
      line('___________________ ' + (contractor.signer || ''), { after: 80 }),
    ]
    : [
      line('ПОДРЯДЧИК', { b: true, align: 'center', after: 120 }), line(contractor.fio, { b: true }), line(contractor.inn ? 'ИНН ' + contractor.inn : ''),
      line(contractor.role || 'Самозанятый'), line(''), line(''), line(''),
      line('___________________ ' + (contractor.signer || ''), { after: 80 }),
    ];
  right.splice(kind === 'ip' ? 5 : 4, 0, ...details(contractor));
  return `<w:tbl><w:tblPr><w:tblW w:w="${PAGE_W}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${noBorder}<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="40" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${W.map(w => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid><w:tr><w:trPr><w:cantSplit/></w:trPr>${tc(W[0], left)}${tc(W[1], right)}</w:tr></w:tbl>`;
}

/* ---------- документ ---------- */
const WORK_DEFAULT = 'монтаж/замена 4G-коммуникаторов';
function generateAct(input) {
  const d = input || {}, kind = d.kind === 'sz' ? 'sz' : 'ip';
  const docKind = d.docKind === 'ds' ? 'ds' : 'dog';
  const modernIp = d.modernIp === true;
  const cust = d.customer || {}, con = d.contractor || {};
  const rows = (Array.isArray(d.rows) ? d.rows : []).map(r => ({ address: String(r && r.address || '').trim(), price: Number(r && r.price != null ? r.price : d.price) || 0 }));
  if (!rows.length) throw new Error('Не выбрано ни одной выполненной точки');
  if (rows.some(r => !r.address)) throw new Error('У точки не указан адрес');
  if (rows.some(r => !(r.price > 0))) throw new Error('Укажите цену больше нуля');
  if (!String(d.contractNo || '').trim()) throw new Error('Укажите номер договора');
  if (!DAY(d.contractDate)) throw new Error('Укажите дату договора');
  if (docKind === 'ds') {
    if (!String(d.dsNo || '').trim()) throw new Error('Укажите номер дополнительного соглашения');
    if (!DAY(d.dsDate)) throw new Error('Укажите дату дополнительного соглашения');
  }
  if (!DAY(d.date)) throw new Error('Укажите дату акта');
  if (!DAY(d.periodFrom) || !DAY(d.periodTo)) throw new Error('Укажите период выполнения работ');
  if (d.periodFrom > d.periodTo) throw new Error('Начало периода позже окончания');
  const total = rows.reduce((a, r) => a + r.price, 0), rawCity = String(d.city || 'г.Москва').trim() || 'г.Москва', city = /^г\.?\s*/i.test(rawCity) ? rawCity.replace(/^г\.?\s*/i, 'г.') : 'г.' + rawCity, work = sentence(d.work || WORK_DEFAULT);
  const req = [];
  req.push(p('АКТ', { align: 'center', b: true, sz: 28, after: 0, keepNext: true }));
  req.push(p('приема-передачи выполненных работ', { align: 'center', b: true, sz: 24, after: 220, keepNext: true }));
  req.push(p([run(city), TAB, run(`«${n2(DAY(d.date).d)}» ${MONTHS_GEN[DAY(d.date).m - 1]} ${DAY(d.date).y} г.`)], { after: 220, tabs: [['right', PAGE_W]] }));
  const custName = [cust.full, cust.short && cust.short !== cust.full ? `(${cust.short})` : ''].filter(Boolean).join(' ');
  req.push(p(`${custName}, именуемое в дальнейшем «Заказчик», в лице ${cust.rep}, действующего на основании ${cust.basis || 'Устава'}, с одной стороны, и`, BODY));
  if (kind === 'ip') req.push(p(modernIp
    ? `Индивидуальный предприниматель ${con.fio}${con.shortName ? ` (${con.shortName})` : ''}${con.ogrnip ? ', ОГРНИП ' + con.ogrnip : ''}, именуемый в дальнейшем «Подрядчик», с другой стороны,`
    : `Индивидуальный предприниматель ${con.fio}${con.shortName ? ` (${con.shortName})` : ''}, именуемый в дальнейшем «Подрядчик»${con.ogrnip ? ', ОГРНИП ' + con.ogrnip : ''}, с другой стороны,`, BODY));
  else req.push(p(`${con.fio}, являющийся плательщиком налога на профессиональный доход, именуемый в дальнейшем «Подрядчик», с другой стороны,`, BODY));
  const dsPart = docKind === 'ds' ? `к Дополнительному соглашению №${String(d.dsNo).trim()} от ${dateShort(d.dsDate)}${kind === 'ip' ? 'г.' : ' г.'} (далее – Дополнительное соглашение) ` : '';
  req.push(p(`далее совместно именуемые «Стороны», а каждый по отдельности «Сторона», составили настоящий акт приема-передачи выполненных работ (далее – Акт) ${dsPart}к Договору №${String(d.contractNo).trim()} от ${dateShort(d.contractDate)}г., заключенному между Сторонами, (далее – Договор) о нижеследующем:`, BODY));
  req.push(p(`Подрядчик в соответствии с условиями ${docKind === 'ds' ? 'Договора и Дополнительного соглашения' : 'Договора'} выполнил следующие виды работ, предусмотренные Договором (далее – Работы): ${work}`, BODY));
  req.push(p('Объем выполненных работ:', { ...BODY, after: 100, keepNext: true }));
  req.push(itemsTable(rows, total));
  req.push(p('', { after: 0, sz: 8 }));
  req.push(p(`Период выполнения работ с ${dateLong(d.periodFrom)} по ${dateLong(d.periodTo)}`, BODY));
  req.push(p(`Количество выполненных точек: ${rows.length}.`, BODY));
  req.push(p('Работы выполнены в полном объеме, качественно, в установленные Договором сроки. Выполненные работы соответствуют условиям Договора. Недостатки не выявлены.', BODY));
  req.push(p('Заказчик принял Работы без замечаний.', BODY));
  const vat = kind === 'ip' ? ' НДС не облагается на основании п. 1 ст. 145 НК РФ.' : '';
  req.push(p(`Всего выполнено работ на сумму ${amountWords(total)}.${vat}`, BODY));
  req.push(p('Штрафные санкции по Договору: нет.', BODY));
  req.push(p(`Стоимость Работ, подлежащая оплате Подрядчику с учетом удержания штрафных санкций, составляет: ${amountWords(total)}.${vat}`, BODY));
  req.push(p('Оплата производится на условиях Договора.', BODY));
  req.push(p('Подрядчик предоставляет гарантию на Работы сроком 12 (Двенадцать) месяцев.', BODY));
  req.push(p('Настоящий Акт является неотъемлемой частью Договора, вступает в силу с даты его подписания Сторонами, составлен в 2 (Двух) имеющих одинаковую юридическую силу экземплярах, по 1 (Одному) для каждой Стороны.', BODY));
  req.push(p('ПОДПИСИ СТОРОН', { align: 'center', b: true, sz: 24, before: 260, after: 140, keepNext: true }));
  req.push(signatures(cust, con, kind));
  const body = req.join('');
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="850" w:right="850" w:bottom="850" w:left="1701" w:header="708" w:footer="708" w:gutter="0"/><w:cols w:space="708"/><w:docGrid w:linePitch="360"/></w:sectPr></w:body></w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="ru-RU" w:eastAsia="ru-RU" w:bidi="ar-RU"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>`;
  const iso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc('Акт приема-передачи выполненных работ')}</dc:title><dc:creator>${esc(cust.short || '')}</dc:creator><cp:lastModifiedBy>${esc(cust.short || '')}</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified></cp:coreProperties>`;
  return zip([{ name: '[Content_Types].xml', data: contentTypes }, { name: '_rels/.rels', data: rels }, { name: 'word/document.xml', data: document }, { name: 'word/_rels/document.xml.rels', data: docRels }, { name: 'word/styles.xml', data: styles }, { name: 'docProps/core.xml', data: core }]);
}

module.exports = { generateAct, amountWords, fmtMoney, words, dateLong, WORK_DEFAULT };
