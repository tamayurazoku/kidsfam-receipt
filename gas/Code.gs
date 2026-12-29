/**
 * きっずふぁむ 領収書アプリ — Google Apps Script 側（保存・集計・AI読み取り・カレンダー照合）
 *
 * スクリプトプロパティ（プロジェクトの設定 → スクリプト プロパティ）:
 *   CLAUDE_API_KEY  : Claude API キー（必須）
 *   APP_TOKEN       : アプリとの合言葉（setup() を実行すると自動で作成されます）
 *   ROOT_FOLDER_ID  : 保存先フォルダID（未設定なら DEFAULT_ROOT_FOLDER_ID）
 *   FACILITY_FOLDER_ID : 施設利用料（レッスン室）の2か所目の保存先（未設定なら DEFAULT_FACILITY_FOLDER_ID）
 *   CALENDAR_ID     : 照合に使うカレンダーID（未設定ならメインのカレンダー）
 *   CLAUDE_MODEL    : AIのモデル（未設定なら DEFAULT_CLAUDE_MODEL）
 */

const DEFAULT_ROOT_FOLDER_ID = '1Xn5dU9KPJWiRGyxQIpYZ31782x6Rd0vw'; // 「きっずふぁむ　領収書」（すべての領収書）
const DEFAULT_FACILITY_FOLDER_ID = '1MSUVtTHhgqSOksjuoxc1eB7JXDl-5KQQ'; // 「きっずふぁむ ＞ 施設利用料　領収書」（レッスン室だけ・2か所目の保存先）
// AIのモデル（スクリプトプロパティ CLAUDE_MODEL で変更可。読み取り精度を最優先したい場合は claude-opus-5-5）
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5';
const CATEGORIES = ['レッスン室', '交通費', '駐車場代', '備品代', 'その他'];
// よく使う施設（名前の統一とカレンダー照合に使用）。ここにない施設も自動で集計表に追加されます
// keywords: 書類の施設名から判定する言葉 / cal: カレンダーの予定名から判定する言葉（上から順に判定）
const FACILITIES = [
  { name: '大槌町城山公園体育館', keywords: ['城山'], cal: ['城山', '体育館'] },
  { name: '大槌町中央公民館', keywords: ['中央公民館'], cal: ['公民館'] },
  { name: '文化交流センターおしゃっち', keywords: ['文化交流センター', 'おしゃっち', 'オシャッチ'], cal: ['おしゃっち', 'オシャッチ', '大槌'] },
  { name: '釜石市民ホールTETTO', keywords: ['釜石市民ホール', 'TETTO', 'テット'], cal: ['TETTO', 'テット', '釜石'] },
];
// 以前の名前 → 新しい名前（保存済みデータの修正用）
const OLD_NAMES = { '大槌町文化交流センター': '文化交流センターおしゃっち', '釜石市民ホール': '釜石市民ホールTETTO' };

/** 施設名を統一する（書類の文字・AIの答えから） */
function canonicalFacility_(text) {
  const t = String(text || '').toUpperCase();
  for (let i = 0; i < FACILITIES.length; i++) {
    if (FACILITIES[i].keywords.some(function (k) { return t.indexOf(k.toUpperCase()) >= 0; })) return FACILITIES[i].name;
  }
  // 以前に自動で追加した施設（表記ゆれも同じ施設にまとめる）
  const n = normPayee_(text).toUpperCase();
  if (n.length >= 3) {
    const learned = learnedFacilities_();
    for (let j = 0; j < learned.length; j++) {
      const m = normPayee_(learned[j]).toUpperCase();
      if (m && (n.indexOf(m) >= 0 || m.indexOf(n) >= 0)) return learned[j];
    }
  }
  return null;
}

/* 新しい施設の自動登録（スクリプトプロパティ LEARNED_FACILITIES に保存） */
function learnedFacilities_() {
  try { return JSON.parse(prop_('LEARNED_FACILITIES') || '[]'); } catch (e) { return []; }
}
function addLearnedFacility_(name) {
  name = String(name || '').trim();
  if (!name) return;
  if (FACILITIES.some(function (f) { return f.name === name; })) return;
  const list = learnedFacilities_();
  if (list.indexOf(name) >= 0) return;
  list.push(name);
  PropertiesService.getScriptProperties().setProperty('LEARNED_FACILITIES', JSON.stringify(list));
}
/** アプリの候補・集計表に出す施設の一覧（よく使う4施設＋自動で追加された施設） */
function allFacilityNames_() {
  return FACILITIES.map(function (f) { return f.name; }).concat(learnedFacilities_());
}
const MONTH_ORDER = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3];
const HEADER = ['No', '支払日', '種類', '支払先', '内容', '金額(税込)', 'うち消費税', '宛名', '番号', '写真', '備考', '登録日時', 'ファイルID', '登録ID'];
const COL = { no: 1, date: 2, category: 3, payee: 4, detail: 5, amount: 6, tax: 7, addressee: 8, number: 9, photo: 10, note: 11, created: 12, fileId: 13, clientId: 14 };
const DATA_START = 5;
const SUMMARY_SHEET = '年間集計';

/**
 * 保存先（帳簿）の設定
 *  main     : すべての領収書 →「きっずふぁむ　領収書 / 2026年度 / 10月」＋「2026年度_経費一覧」
 *  facility : レッスン室の領収書だけ →「施設利用料　領収書 / 2026年度 / 10月」＋「2026年度_施設利用料一覧」
 */
const BOOKS = {
  main: { id: 'main', rootProp: 'ROOT_FOLDER_ID', rootDefault: DEFAULT_ROOT_FOLDER_ID, propPrefix: 'YEAR_', ssSuffix: '_経費一覧', label: '経費', categories: CATEGORIES },
  facility: { id: 'facility', rootProp: 'FACILITY_FOLDER_ID', rootDefault: DEFAULT_FACILITY_FOLDER_ID, propPrefix: 'FYEAR_', ssSuffix: '_施設利用料一覧', label: '施設利用料', categories: ['レッスン室'] },
};

/* ============================== Web API ============================== */

function doGet() {
  return json_({ ok: true, app: 'kidsfam-receipt', message: 'POSTで呼び出してください' });
}

function doPost(e) {
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const token = prop_('APP_TOKEN');
    if (!token || req.token !== token) return json_({ ok: false, error: '合言葉（トークン）が違います。アプリの設定を確認してください。', code: 'auth' });

    switch (req.action) {
      case 'ping': return json_(Object.assign({ ok: true }, info_()));
      case 'analyze': return json_({ ok: true, result: analyzeReceipt_(req.image) });
      case 'save': return json_(save_(req));
      case 'checkDuplicate': return json_({ ok: true, duplicates: findDuplicates_(normalizeRecord_(req.record)) });
      case 'recent': return json_({ ok: true, items: recent_(req.limit || 30) });
      case 'calendar': return json_({ ok: true, items: calendarCheck_(req.from, req.to) });
      default: return json_({ ok: false, error: '不明な操作: ' + req.action });
    }
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function prop_(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

/* ============================== 初期設定 ============================== */

/** 最初に一度だけエディタから実行してください（権限の承認＋今年度のフォルダ・シート作成） */
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('APP_TOKEN')) {
    props.setProperty('APP_TOKEN', Utilities.getUuid().replace(/-/g, '').slice(0, 16));
  }
  const fy = fiscalYearOf_(today_());
  const ctx = yearContext_(fy);
  CalendarApp.getDefaultCalendar(); // カレンダー権限の承認用
  installYearTrigger_();
  if (!props.getProperty('CLAUDE_API_KEY')) console.warn('CLAUDE_API_KEY が未設定です。スクリプトプロパティに追加してください。');
  console.log('合言葉（APP_TOKEN）: ' + props.getProperty('APP_TOKEN'));
  console.log(fy + '年度スプレッドシート: ' + ctx.ss.getUrl());
  console.log(fy + '年度フォルダ: ' + ctx.folder.getUrl());
  const fctx = yearContext_(fy, 'facility');
  console.log(fy + '年度 施設利用料スプレッドシート: ' + fctx.ss.getUrl());
  console.log(fy + '年度 施設利用料フォルダ: ' + fctx.folder.getUrl());
}

/** 毎月1日の朝に autoCreateYear を自動実行する設定（setup で登録） */
function installYearTrigger_() {
  const exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'autoCreateYear'; });
  if (!exists) ScriptApp.newTrigger('autoCreateYear').timeBased().onMonthDay(1).atHour(5).create();
}

/** 自動実行：今年度のフォルダ・スプレッドシートがなければ作る（4月1日に新年度分ができます）。3月には来年度分も先に作ります */
function autoCreateYear() {
  const t = today_();
  const fy = fiscalYearOf_(t);
  Object.keys(BOOKS).forEach(function (b) {
    yearContext_(fy, b);
    if (parseDate_(t).m === 3) yearContext_(fy + 1, b);
  });
}

/** 来年度分を前もって作りたいときに実行（通常は保存時・毎月1日に自動作成されます） */
function setupNextYear() {
  const fy = fiscalYearOf_(today_()) + 1;
  Object.keys(BOOKS).forEach(function (b) { console.log(yearContext_(fy, b).ss.getUrl()); });
}

function info_() {
  const fy = fiscalYearOf_(today_());
  const ctx = yearContext_(fy);
  const fctx = yearContext_(fy, 'facility');
  return {
    fiscalYear: fy,
    spreadsheetUrl: ctx.ss.getUrl(),
    folderUrl: ctx.folder.getUrl(),
    facilitySpreadsheetUrl: fctx.ss.getUrl(),
    facilityFolderUrl: fctx.folder.getUrl(),
    hasApiKey: !!prop_('CLAUDE_API_KEY'),
    facilities: allFacilityNames_(),
  };
}

/* ============================== 日付・年度 ============================== */

function today_() {
  return Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
}

function parseDate_(s) {
  const m = String(s || '').match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
  if (!m) throw new Error('支払日の形式が正しくありません: ' + s);
  return { y: +m[1], m: +m[2], d: +m[3] };
}

function fiscalYearOf_(dateStr) {
  const p = parseDate_(dateStr);
  return p.m >= 4 ? p.y : p.y - 1;
}

function pad2_(n) { return ('0' + n).slice(-2); }
/** 月フォルダの名前：「2026年4月」「2027年1月」のように年も入れる（fy は年度） */
function monthFolderName_(fy, m) { return (m >= 4 ? fy : fy + 1) + '年' + m + '月'; }

/**
 * 年度フォルダの中の月フォルダを取得（なければ作る）
 * 以前の名前（「4月」だけ）のフォルダがあれば、新しい名前に付け替えて使う（中の写真はそのまま）
 */
function monthFolder_(yearFolder, fy, m) {
  const name = monthFolderName_(fy, m);
  const it = yearFolder.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  const old = yearFolder.getFoldersByName(m + '月');
  if (old.hasNext()) { const f = old.next(); f.setName(name); return f; }
  return yearFolder.createFolder(name);
}

/** 【一度だけ実行】今ある月フォルダの名前を「2026年4月」形式に変える（2か所の保存先とも） */
function renameMonthFolders() {
  const props = PropertiesService.getScriptProperties().getProperties();
  let n = 0;
  Object.keys(BOOKS).forEach(function (b) {
    const book = BOOKS[b];
    Object.keys(props).forEach(function (k) {
      const m = k.match(new RegExp('^' + book.propPrefix + '(\\d{4})$'));
      if (!m) return;
      const fy = +m[1];
      const ctx = yearContext_(fy, b);
      MONTH_ORDER.forEach(function (mo) {
        const before = ctx.folder.getFoldersByName(mo + '月').hasNext();
        monthFolder_(ctx.folder, fy, mo);
        if (before) n++;
      });
    });
  });
  console.log('月フォルダの名前を変えました: ' + n + ' 個');
}
function monthSheetName_(m) { return pad2_(m) + '月'; }
function slashDate_(dateStr) { const p = parseDate_(dateStr); return p.y + '/' + pad2_(p.m) + '/' + pad2_(p.d); }

/* ============================== フォルダ・スプレッドシート ============================== */

function rootFolder_(book) {
  book = book || BOOKS.main;
  return DriveApp.getFolderById(prop_(book.rootProp) || book.rootDefault);
}

function findOrCreateFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

const yearCache_ = {};
function yearContext_(fy, bookId) {
  const book = BOOKS[bookId || 'main'];
  const ck = book.id + fy;
  if (yearCache_[ck]) return yearCache_[ck];
  const props = PropertiesService.getScriptProperties();
  const key = book.propPrefix + fy;
  let folder, ss;
  const cached = props.getProperty(key);
  if (cached) {
    try {
      const c = JSON.parse(cached);
      folder = DriveApp.getFolderById(c.folderId);
      ss = SpreadsheetApp.openById(c.ssId);
    } catch (e) { folder = null; ss = null; }
  }
  if (!folder || !ss) {
    folder = findOrCreateFolder_(rootFolder_(book), fy + '年度');
    MONTH_ORDER.forEach(function (m) { monthFolder_(folder, fy, m); });
    const name = fy + '年度' + book.ssSuffix;
    const files = folder.getFilesByName(name);
    let file = null;
    while (files.hasNext()) { const f = files.next(); if (f.getMimeType() === MimeType.GOOGLE_SHEETS) { file = f; break; } }
    if (file) {
      ss = SpreadsheetApp.openById(file.getId());
    } else {
      ss = SpreadsheetApp.create(name);
      DriveApp.getFileById(ss.getId()).moveTo(folder);
    }
    props.setProperty(key, JSON.stringify({ folderId: folder.getId(), ssId: ss.getId() }));
  }
  ensureStructure_(ss, fy, book);
  yearCache_[ck] = { fy: fy, folder: folder, ss: ss, book: book };
  return yearCache_[ck];
}

function ensureStructure_(ss, fy, book) {
  book = book || BOOKS.main;
  const cats = book.categories;
  const colL = function (i) { return String.fromCharCode(66 + i); }; // 0→B
  if (ss.getSheetByName(SUMMARY_SHEET)) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    if (ss.getSheetByName(SUMMARY_SHEET)) return;
    ss.setSpreadsheetTimeZone('Asia/Tokyo');
    const initial = ss.getSheets();

    MONTH_ORDER.forEach(function (m, i) {
      const sh = ss.insertSheet(monthSheetName_(m), i);
      const calYear = m >= 4 ? fy : fy + 1;
      sh.getRange('A1').setValue(fy + '年度　' + calYear + '年' + m + '月　' + book.label + '一覧（きっずふぁむ）').setFontSize(14).setFontWeight('bold');
      sh.getRange('A2:B2').setValues([['月合計', '=SUM(F' + DATA_START + ':F)']]);
      sh.getRange('A2:B2').setFontWeight('bold');
      sh.getRange('B2').setNumberFormat('#,##0"円"');
      sh.getRange('D2:E2').setValues([['件数', '=COUNTA(B' + DATA_START + ':B)']]);
      sh.getRange(4, 1, 1, HEADER.length).setValues([HEADER]).setFontWeight('bold').setBackground('#fde7ef');
      sh.setFrozenRows(4);
      sh.getRange(DATA_START, COL.date, 1000, 1).setNumberFormat('yyyy/mm/dd');
      sh.getRange(DATA_START, COL.amount, 1000, 2).setNumberFormat('#,##0');
      sh.getRange(DATA_START, COL.number, 1000, 1).setNumberFormat('@');
      sh.getRange(DATA_START, COL.created, 1000, 1).setNumberFormat('yyyy/mm/dd hh:mm');
      [40, 95, 80, 190, 120, 90, 80, 150, 100, 60, 200, 120].forEach(function (w, c) { sh.setColumnWidth(c + 1, w); });
      sh.hideColumns(COL.fileId, 2);
    });

    const sum = ss.insertSheet(SUMMARY_SHEET, 0);
    sum.getRange('A1').setValue(fy + '年度（' + fy + '年4月〜' + (fy + 1) + '年3月）　' + book.label + ' 年間集計（きっずふぁむ）').setFontSize(14).setFontWeight('bold');
    const head = ['月'].concat(cats, ['合計', '件数']);
    sum.getRange(3, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#fde7ef');
    const rows = MONTH_ORDER.map(function (m, i) {
      const sn = "'" + monthSheetName_(m) + "'!";
      const r = 4 + i;
      const cells = [m + '月'];
      cats.forEach(function (_, ci) {
        cells.push('=SUMIF(' + sn + '$C$' + DATA_START + ':$C,' + colL(ci) + '$3,' + sn + '$F$' + DATA_START + ':$F)');
      });
      cells.push('=SUM(B' + r + ':' + colL(cats.length - 1) + r + ')');
      cells.push('=COUNTA(' + sn + '$B$' + DATA_START + ':$B)');
      return cells;
    });
    sum.getRange(4, 1, 12, head.length).setValues(rows);
    const totalRow = ['年度合計'];
    for (let c = 0; c < head.length - 1; c++) { const L = colL(c); totalRow.push('=SUM(' + L + '4:' + L + '15)'); }
    sum.getRange(16, 1, 1, head.length).setValues([totalRow]).setFontWeight('bold').setBackground('#fff4c2');
    sum.getRange(4, 2, 13, head.length - 2).setNumberFormat('#,##0"円"');

    // 施設別（レッスン室）
    const fHead = ['レッスン室 施設別'].concat(MONTH_ORDER.map(function (m) { return m + '月'; }), ['合計']);
    sum.getRange(19, 1, 1, fHead.length).setValues([fHead]).setFontWeight('bold').setBackground('#e3f2fd');
    const fRows = allFacilityNames_().map(function (fname, fi) {
      const r = 20 + fi;
      const cells = [fname];
      MONTH_ORDER.forEach(function (m) {
        const sn = "'" + monthSheetName_(m) + "'!";
        cells.push('=SUMIFS(' + sn + '$F$' + DATA_START + ':$F,' + sn + '$C$' + DATA_START + ':$C,"レッスン室",' + sn + '$D$' + DATA_START + ':$D,$A' + r + ')');
      });
      cells.push('=SUM(B' + r + ':M' + r + ')');
      return cells;
    });
    sum.getRange(20, 1, fRows.length, fHead.length).setValues(fRows);
    sum.getRange(20, 2, fRows.length, fHead.length - 1).setNumberFormat('#,##0"円"');
    sum.setColumnWidth(1, 190);
    sum.setFrozenRows(3);

    initial.forEach(function (s) { if (!s.getName().match(/^\d\d月$/) && s.getName() !== SUMMARY_SHEET) ss.deleteSheet(s); });
  } finally {
    lock.releaseLock();
  }
}

/* ============================== 保存 ============================== */

function normalizeRecord_(r) {
  r = r || {};
  const amount = Math.round(Number(String(r.amount == null ? '' : r.amount).replace(/[^\d.-]/g, '')));
  if (!amount || amount <= 0) throw new Error('金額が入力されていません');
  const tax = Math.round(Number(String(r.tax == null ? '' : r.tax).replace(/[^\d.-]/g, ''))) || 0;
  const date = String(r.date || '').replace(/\//g, '-');
  parseDate_(date);
  const category = CATEGORIES.indexOf(r.category) >= 0 ? r.category : 'その他';
  let payee = String(r.payee || '').trim();
  if (!payee) throw new Error('支払先が入力されていません');
  payee = OLD_NAMES[payee] || canonicalFacility_(payee) || payee;
  return {
    date: date, category: category, payee: payee,
    detail: String(r.detail || '').trim(), amount: amount, tax: tax,
    addressee: String(r.addressee || '').trim(), number: String(r.number || '').trim(),
    note: String(r.note || '').trim(),
  };
}

function normNumber_(s) { return String(s || '').replace(/[\s　\-‐ー－No.№:：#]/gi, '').toUpperCase(); }
function normPayee_(s) { return String(s || '').replace(/[\s　（）()]/g, ''); }

function save_(req) {
  const rec = normalizeRecord_(req.record);
  if (!req.image) throw new Error('写真がありません');
  const clientId = String(req.clientId || '');
  const p = parseDate_(rec.date);
  const fy = fiscalYearOf_(rec.date);
  const ctx = yearContext_(fy); // ロックの前に年度フォルダ・シートを用意しておく
  const fctx = BOOKS.facility.categories.indexOf(rec.category) >= 0 ? yearContext_(fy, 'facility') : null;

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const rows = allRows_(fy); // 1回だけ読み込んで、送信済みチェックと重複チェックの両方に使う
    if (clientId) {
      const existing = rows.filter(function (r) { return r.clientId === clientId; })[0];
      if (existing) return { ok: true, alreadySaved: true, fileName: existing.date + ' ' + existing.payee, fileUrl: existing.fileUrl };
    }
    if (!req.force) {
      const dups = findDuplicates_(rec, rows);
      if (dups.length) return { ok: true, duplicate: true, duplicates: dups };
    }

    const monthFolder = monthFolder_(ctx.folder, fy, p.m);
    const baseName = [rec.date, rec.category, safeName_(rec.payee), rec.amount + '円'].join('_');
    let fileName = baseName + '.jpg';
    for (let i = 2; monthFolder.getFilesByName(fileName).hasNext(); i++) fileName = baseName + '_' + i + '.jpg';
    const blob = Utilities.newBlob(Utilities.base64Decode(String(req.image).replace(/^data:image\/\w+;base64,/, '')), 'image/jpeg', fileName);
    const file = monthFolder.createFile(blob);
    file.setDescription([rec.date, rec.category, rec.payee, rec.detail, rec.amount + '円', rec.number].join(' / '));

    const sh = ctx.ss.getSheetByName(monthSheetName_(p.m));
    appendRecordRow_(sh, rec, file, clientId, new Date());
    sortAndNumber_(sh);
    if (rec.category === 'レッスン室') { addLearnedFacility_(rec.payee); ensureFacilityRow_(ctx.ss, rec.payee); }
    // 2か所目（施設利用料フォルダ）にも保存。失敗しても1か所目の保存は成功扱いにする
    if (fctx) {
      try { mirrorToFacility_(fctx, rec, file, clientId || ('file:' + file.getId()), new Date(), true); }
      catch (e) { console.error('施設利用料フォルダへの保存に失敗: ' + (e && e.stack || e)); }
    }
    SpreadsheetApp.flush();
    return { ok: true, saved: true, fileName: fileName, fileUrl: file.getUrl(), spreadsheetUrl: ctx.ss.getUrl(), sheet: sh.getName() };
  } finally {
    lock.releaseLock();
  }
}

/** 月のシートに1行追加する */
function appendRecordRow_(sh, rec, file, id, created) {
  const p = parseDate_(rec.date);
  const row = Math.max(sh.getLastRow(), DATA_START - 1) + 1;
  sh.getRange(row, 1, 1, HEADER.length).setValues([[
    '', new Date(p.y, p.m - 1, p.d), rec.category, rec.payee, rec.detail, rec.amount, rec.tax || '',
    rec.addressee, rec.number, '=HYPERLINK("' + file.getUrl() + '","写真")', rec.note, created || new Date(), file.getId(), id || '',
  ]]);
}

/**
 * 施設利用料フォルダ（2か所目）へ写真をコピーし、施設利用料一覧に1行追加する
 * id が同じ行がすでにあれば何もしない（二重コピー防止）
 */
function mirrorToFacility_(fctx, rec, file, id, created, sortNow) {
  const p = parseDate_(rec.date);
  const sh = fctx.ss.getSheetByName(monthSheetName_(p.m));
  if (id && sh.getLastRow() >= DATA_START) {
    const ids = sh.getRange(DATA_START, COL.clientId, sh.getLastRow() - DATA_START + 1, 1).getValues();
    if (ids.some(function (r) { return r[0] === id; })) return false;
  }
  const folder = monthFolder_(fctx.folder, fctx.fy, p.m);
  const copy = file.makeCopy(file.getName(), folder);
  copy.setDescription(file.getDescription() || '');
  appendRecordRow_(sh, rec, copy, id, created);
  if (sortNow) { sortAndNumber_(sh); ensureFacilityRow_(fctx.ss, rec.payee); }
  return true;
}

/**
 * 【一度だけ実行】これまでに保存したレッスン室の領収書を、施設利用料フォルダにもコピーする
 * （何度実行しても、コピー済みのものは二重にコピーされません）
 */
function copyPastToFacilityFolder() {
  const fy = fiscalYearOf_(today_());
  let copied = 0, skipped = 0, failed = 0;
  [fy - 1, fy].forEach(function (y) {
    const key = BOOKS.main.propPrefix + y;
    if (y !== fy && !prop_(key)) return; // 前年度のデータがなければ飛ばす
    const ctx = yearContext_(y);
    const fctx = yearContext_(y, 'facility');
    MONTH_ORDER.forEach(function (m) {
      const sh = ctx.ss.getSheetByName(monthSheetName_(m));
      if (!sh || sh.getLastRow() < DATA_START) return;
      const n = sh.getLastRow() - DATA_START + 1;
      const rng = sh.getRange(DATA_START, 1, n, HEADER.length);
      const vals = rng.getValues(), disp = rng.getDisplayValues();
      let added = false;
      for (let i = 0; i < n; i++) {
        const v = vals[i];
        if (BOOKS.facility.categories.indexOf(v[COL.category - 1]) < 0 || !v[COL.fileId - 1]) continue;
        const rec = {
          date: disp[i][COL.date - 1].replace(/\//g, '-'), category: v[COL.category - 1], payee: String(v[COL.payee - 1]),
          detail: v[COL.detail - 1], amount: v[COL.amount - 1], tax: v[COL.tax - 1], addressee: v[COL.addressee - 1],
          number: String(v[COL.number - 1] || ''), note: v[COL.note - 1],
        };
        const id = v[COL.clientId - 1] || ('file:' + v[COL.fileId - 1]);
        try {
          const file = DriveApp.getFileById(v[COL.fileId - 1]);
          const created = v[COL.created - 1] instanceof Date ? v[COL.created - 1] : new Date();
          if (mirrorToFacility_(fctx, rec, file, id, created, false)) { copied++; added = true; } else skipped++;
        } catch (e) { failed++; console.warn('コピーできませんでした: ' + rec.date + ' ' + rec.payee + ' / ' + e); }
      }
      if (added) sortAndNumber_(fctx.ss.getSheetByName(monthSheetName_(m)));
    });
    rebuildFacilityRows_(fctx.ss, y, 'facility');
  });
  SpreadsheetApp.flush();
  console.log('施設利用料フォルダへコピー: ' + copied + ' 件 / コピー済みで飛ばした: ' + skipped + ' 件' + (failed ? ' / 失敗: ' + failed + ' 件' : ''));
}

function safeName_(s) {
  return String(s).replace(/[\\\/:*?"<>|\s　]/g, '').slice(0, 40) || '不明';
}

function sortAndNumber_(sh) {
  const last = sh.getLastRow();
  if (last < DATA_START) return;
  const n = last - DATA_START + 1;
  sh.getRange(DATA_START, 1, n, HEADER.length).sort([{ column: COL.date, ascending: true }, { column: COL.created, ascending: true }]);
  const nums = [];
  for (let i = 1; i <= n; i++) nums.push([i]);
  sh.getRange(DATA_START, COL.no, n, 1).setValues(nums);
}

function readRows_(sh) {
  const last = sh.getLastRow();
  if (last < DATA_START) return [];
  const rng = sh.getRange(DATA_START, 1, last - DATA_START + 1, HEADER.length);
  const disp = rng.getDisplayValues();
  const formulas = rng.getFormulas();
  return disp.map(function (r, i) {
    const link = (formulas[i][COL.photo - 1].match(/HYPERLINK\("([^"]+)"/) || [])[1] || '';
    return {
      sheet: sh.getName(), row: DATA_START + i,
      date: r[COL.date - 1].replace(/\//g, '-'), category: r[COL.category - 1], payee: r[COL.payee - 1],
      detail: r[COL.detail - 1], amount: Number(String(r[COL.amount - 1]).replace(/[^\d]/g, '')) || 0,
      number: r[COL.number - 1], fileUrl: link, fileId: r[COL.fileId - 1], clientId: r[COL.clientId - 1], created: r[COL.created - 1],
    };
  }).filter(function (x) { return x.date; });
}

function allRows_(fy, bookId) {
  const ctx = yearContext_(fy, bookId);
  let rows = [];
  MONTH_ORDER.forEach(function (m) {
    const sh = ctx.ss.getSheetByName(monthSheetName_(m));
    if (sh) rows = rows.concat(readRows_(sh));
  });
  return rows;
}

/**
 * 【一度だけ実行】保存済みのデータを新しい施設名に直す
 *  - スプレッドシートの「支払先」
 *  - Googleドライブの写真の名前
 *  - 年間集計の「レッスン室 施設別」の行
 */
function fixFacilityNames() {
  // 以前「大槌町文化交流センター」と誤って保存されていた写真（中身を確認済み）
  const OVERRIDE = {
    '12fwTvFD5x7E1wZJB9xzdTVG9b8isQLZo': '大槌町城山公園体育館',
    '1xK8ZnmdwJrr8Dpg-axIUFr6vLy3Q7BUN': '大槌町城山公園体育館',
    '1UAVlCO-BcFCK1klCH7zke-hZc4V4fLi3': '大槌町城山公園体育館',
    '1pZFrtisC4XmJjbLhePWsrd-W_XiJBy8x': '大槌町中央公民館',
    '1Kaaxiis2zm-xZL66hVRflYkm5EfN5g3f': '大槌町中央公民館',
  };
  const fy = fiscalYearOf_(today_());
  const ctx = yearContext_(fy);
  let fixedRows = 0, renamed = 0;
  MONTH_ORDER.forEach(function (m) {
    const sh = ctx.ss.getSheetByName(monthSheetName_(m));
    if (!sh || sh.getLastRow() < DATA_START) return;
    const n = sh.getLastRow() - DATA_START + 1;
    const rng = sh.getRange(DATA_START, 1, n, HEADER.length);
    const vals = rng.getValues(), disp = rng.getDisplayValues();
    for (let i = 0; i < n; i++) {
      const fileId = vals[i][COL.fileId - 1];
      const old = String(vals[i][COL.payee - 1] || '');
      if (!old) continue;
      const nw = OVERRIDE[fileId] || OLD_NAMES[old] || canonicalFacility_(old) || old;
      if (nw !== old) { sh.getRange(DATA_START + i, COL.payee).setValue(nw); fixedRows++; }
      if (!fileId) continue;
      try {
        const f = DriveApp.getFileById(fileId);
        const date = disp[i][COL.date - 1].replace(/\//g, '-');
        const amount = Number(String(disp[i][COL.amount - 1]).replace(/[^\d]/g, '')) || 0;
        const name = [date, vals[i][COL.category - 1], safeName_(nw), amount + '円'].join('_') + '.jpg';
        if (f.getName() !== name) { f.setName(name); renamed++; }
        f.setDescription([date, vals[i][COL.category - 1], nw, vals[i][COL.detail - 1], amount + '円', vals[i][COL.number - 1]].join(' / '));
      } catch (e) { console.warn('写真が見つかりません: ' + fileId); }
    }
  });
  rebuildFacilityRows_(ctx.ss, fy);
  SpreadsheetApp.flush();
  console.log('支払先を直した行: ' + fixedRows + ' 件 / 名前を変えた写真: ' + renamed + ' 件 / 施設別の表を作り直しました');
}

/** 年間集計の「レッスン室 施設別」を作り直す（よく使う施設＋データにある他の施設） */
function rebuildFacilityRows_(ss, fy, bookId) {
  const sum = ss.getSheetByName(SUMMARY_SHEET);
  if (!sum) return;
  const last = sum.getLastRow();
  if (last >= 20) sum.getRange(20, 1, last - 19, 14).clearContent();
  allFacilityNames_().forEach(function (n) { ensureFacilityRow_(ss, n); });
  allRows_(fy, bookId).forEach(function (r) { if (r.category === 'レッスン室') ensureFacilityRow_(ss, r.payee); });
}

/** 年間集計の「レッスン室 施設別」に、まだない施設の行を自動で追加する */
function ensureFacilityRow_(ss, payee) {
  const sum = ss.getSheetByName(SUMMARY_SHEET);
  if (!sum || !payee) return;
  const FIRST = 20;
  const last = Math.max(sum.getLastRow(), FIRST - 1);
  const names = last >= FIRST ? sum.getRange(FIRST, 1, last - FIRST + 1, 1).getValues().map(function (r) { return normPayee_(r[0]); }) : [];
  if (names.indexOf(normPayee_(payee)) >= 0) return;
  const r = last + 1;
  const cells = [payee];
  MONTH_ORDER.forEach(function (m) {
    const sn = "'" + monthSheetName_(m) + "'!";
    cells.push('=SUMIFS(' + sn + '$F$' + DATA_START + ':$F,' + sn + '$C$' + DATA_START + ':$C,"レッスン室",' + sn + '$D$' + DATA_START + ':$D,$A' + r + ')');
  });
  cells.push('=SUM(B' + r + ':M' + r + ')');
  sum.getRange(r, 1, 1, cells.length).setValues([cells]);
  sum.getRange(r, 2, 1, cells.length - 1).setNumberFormat('#,##0"円"');
}

/** 二重登録チェック：①番号＋支払先が同じ ②支払日＋支払先＋金額が同じ */
function findDuplicates_(rec, rows) {
  const fy = fiscalYearOf_(rec.date);
  const num = normNumber_(rec.number);
  const payee = normPayee_(rec.payee);
  const out = [];
  (rows || allRows_(fy)).forEach(function (r) {
    const samePayee = normPayee_(r.payee) === payee;
    let reason = '';
    if (num && num.length >= 3 && normNumber_(r.number) === num && samePayee) reason = '番号が同じ（' + r.number + '）';
    else if (r.date === rec.date && r.amount === rec.amount && samePayee) reason = '支払日・支払先・金額が同じ';
    if (reason) out.push({ reason: reason, date: r.date, payee: r.payee, detail: r.detail, amount: r.amount, number: r.number, fileUrl: r.fileUrl, sheet: r.sheet });
  });
  return out;
}

function recent_(limit) {
  const fy = fiscalYearOf_(today_());
  let rows = allRows_(fy);
  const p = parseDate_(today_());
  if (p.m === 4 || p.m === 5) rows = rows.concat(allRows_(fy - 1)); // 年度の変わり目は前年度分も表示
  rows.sort(function (a, b) { return a.created < b.created ? 1 : -1; });
  return rows.slice(0, limit);
}

/* ============================== カレンダー照合 ============================== */

function facilityFromTitle_(title) {
  const t = String(title || '');
  if (!/sara/i.test(t)) return null;
  // 自動で追加された施設：予定名に施設名がそのまま入っていれば判定（よく使う4施設より先に見る）
  const T = normPayee_(t).toUpperCase();
  const learned = learnedFacilities_();
  for (let j = 0; j < learned.length; j++) {
    const full = normPayee_(learned[j]).toUpperCase();
    if (full.length >= 3 && T.indexOf(full) >= 0) return learned[j];
  }
  for (let i = 0; i < FACILITIES.length; i++) {
    const f = FACILITIES[i];
    if (f.cal.some(function (k) { return t.toUpperCase().indexOf(k.toUpperCase()) >= 0; })) return f.name;
  }
  return null;
}

function calendarCheck_(from, to) {
  const todayStr = today_();
  to = to || todayStr;
  from = from || (fiscalYearOf_(todayStr) + '-04-01');
  const pf = parseDate_(from), pt = parseDate_(to);
  const start = new Date(pf.y, pf.m - 1, pf.d, 0, 0, 0);
  const end = new Date(pt.y, pt.m - 1, pt.d, 23, 59, 59);
  const calId = prop_('CALENDAR_ID');
  const cal = calId ? CalendarApp.getCalendarById(calId) : CalendarApp.getDefaultCalendar();

  // レッスン予定を「日付×施設」でまとめる
  const lessons = {};
  cal.getEvents(start, end).forEach(function (ev) {
    const fac = facilityFromTitle_(ev.getTitle());
    if (!fac) return;
    const d = Utilities.formatDate(ev.getStartTime(), 'Asia/Tokyo', 'yyyy-MM-dd');
    const key = d + '|' + fac;
    if (!lessons[key]) lessons[key] = { date: d, facility: fac, titles: [], time: Utilities.formatDate(ev.getStartTime(), 'Asia/Tokyo', 'HH:mm') };
    lessons[key].titles.push(ev.getTitle());
  });

  // 期間内のレッスン室の領収書
  let receipts = [];
  for (let fy = fiscalYearOf_(from); fy <= fiscalYearOf_(to); fy++) receipts = receipts.concat(allRows_(fy));
  receipts = receipts.filter(function (r) { return r.category === 'レッスン室'; });

  const used = {};
  const items = Object.keys(lessons).sort().map(function (k) {
    const l = lessons[k];
    const exact = receipts.filter(function (r) { return r.date === l.date && normPayee_(r.payee) === normPayee_(l.facility); });
    if (exact.length) { exact.forEach(function (r) { used[r.sheet + r.row] = true; }); return Object.assign(l, { status: 'ok', receipt: exact[0] }); }
    return l;
  });
  // 同じ日になければ ±7日以内の未使用の領収書を探す
  items.forEach(function (l) {
    if (l.status) return;
    const t = parseDate_(l.date);
    const lt = new Date(t.y, t.m - 1, t.d).getTime();
    const near = receipts.filter(function (r) {
      if (used[r.sheet + r.row] || normPayee_(r.payee) !== normPayee_(l.facility)) return false;
      const rp = parseDate_(r.date);
      return Math.abs(new Date(rp.y, rp.m - 1, rp.d).getTime() - lt) <= 7 * 86400000;
    });
    if (near.length) { used[near[0].sheet + near[0].row] = true; l.status = 'near'; l.receipt = near[0]; }
    else l.status = 'missing';
  });
  return items;
}

/* ============================== AI 読み取り（Claude API） ============================== */

const RECEIPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_receipt', 'payment_date', 'category', 'payee', 'detail', 'amount', 'tax', 'addressee', 'number', 'notes'],
  properties: {
    is_receipt: { type: 'boolean', description: '領収書・レシート・施設利用許可書など支払いの書類なら true' },
    payment_date: { type: 'string', description: '支払日 YYYY-MM-DD（西暦）。読めなければ空文字' },
    category: { type: 'string', enum: CATEGORIES },
    payee: { type: 'string', description: '支払先（施設名・店名）' },
    detail: { type: 'string', description: '内容（部屋名・品名など、短く）' },
    amount: { type: 'integer', description: '支払総額（税込、円）。読めなければ 0' },
    tax: { type: 'integer', description: 'うち消費税（円）。記載がなければ 0' },
    addressee: { type: 'string', description: '宛名' },
    number: { type: 'string', description: 'この書類固有の番号（領収書No.・申請受付番号など）' },
    notes: { type: 'string', description: '読み取りに自信がない項目や注意点（日本語、なければ空文字）' },
  },
};

function receiptPrompt_() {
  return [
    'あなたは日本の領収書を読み取る経理アシスタントです。画像から次の項目を読み取り、JSONで返してください。',
    '今日の日付: ' + today_(),
    '',
    '# 支払日（payment_date）',
    '- 実際にお金を支払った日を西暦 YYYY-MM-DD で返す。',
    '- 和暦は西暦に変換する（令和N年 = 2018+N 年。例: 令和8年 = 2026年）。',
    '- 「決済」欄の日付、領収印（丸い日付印。例「-8.10.-2」は令和8年10月2日）、「上記のとおり領収しました」の日付を優先する。',
    '- 施設利用許可書の右上にある発行日や、利用日は支払日ではない（決済日・領収日がない場合のみ利用日を使い、notes にその旨を書く）。',
    '',
    '# 金額（amount / tax）',
    '- 税込の支払総額。「合計」欄があればそれを使う（例: 施設利用料700円＋消費税70円＝合計770円 → amount=770, tax=70）。',
    '- 手書きの場合は桁の枠をよく見て読む（例: 万・千・百・十・円の枠に「¥1000」→ 1000）。',
    '',
    '# 番号（number）',
    '- その書類だけの番号を入れる: 領収書の「No.」、施設利用許可書の「申請受付番号」など。',
    '- 「利用者登録番号」は毎回同じ番号なので使わない。',
    '',
    '# 支払先（payee）と種類（category）',
    '- よく使う施設は4つ。書類の種類で見分け、必ずこの名前にする（「大槌町」と書いてあっても施設は別々なので注意）:',
    '  1. 小さい緑色の「納入通知書兼領収書」（大槌町長、領収印に「文化交流センター」）→ payee「文化交流センターおしゃっち」、detail は摘要（例「レッスン室」）',
    '  2. 「大槌町城山公園体育館使用許可書」→ payee「大槌町城山公園体育館」、detail は使用場所（例「アリーナ全面」「アリーナ半面」）',
    '  3. 「大槌町中央公民館使用許可書」→ payee「大槌町中央公民館」、detail は使用場所（例「大会議室」）',
    '  4. 「施設利用許可書」（釜石市民ホール・TETTO・釜石市民ホール指定管理者）→ payee「釜石市民ホールTETTO」、detail は利用施設（例「スタジオA」）',
    (function () {
      const l = learnedFacilities_();
      return l.length ? '- 以前に登録した施設: ' + l.join('、') + '。同じ施設の書類なら、必ずこの名前をそのまま使う。' : '';
    })(),
    '- 使用許可書（城山公園体育館・中央公民館）の支払日は、許可した日付（「令和○年○月○日 …館長」の日付）または受付印の日付。使用日時ではない。',
    '- 上記以外の施設（市民会館・公民館・体育館・貸しスタジオ・貸し会議室など）は、書類に書かれた正式な施設名を payee に、部屋名を detail に入れる。',
    '- 種類: レッスン室（施設・部屋・スタジオの利用料。初めての施設でもレッスン室）/ 交通費（電車・バス・タクシー・高速代・ガソリン）/ 駐車場代 / 備品代（物品の購入）/ その他。',
    '',
    '# 宛名（addressee）',
    '- 「株式会社キッズピース」「きっずふぁむ」「益子翔太」などの宛名をそのまま書く（どれでも問題ない）。',
    '',
    '読めない項目は空文字（数値は0）にし、推測した項目や不確かな項目は notes に日本語で短く書いてください。',
  ].join('\n');
}

function analyzeReceipt_(imageB64) {
  const key = prop_('CLAUDE_API_KEY');
  if (!key) throw new Error('Claude APIキーが設定されていません（スクリプトプロパティ CLAUDE_API_KEY）');
  if (!imageB64) throw new Error('写真がありません');
  const data = String(imageB64).replace(/^data:image\/\w+;base64,/, '');

  const model = prop_('CLAUDE_MODEL') || DEFAULT_CLAUDE_MODEL;
  const body = {
    model: model,
    max_tokens: 16000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: RECEIPT_SCHEMA } },
    fallbacks: 'default',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: data } },
        { type: 'text', text: receiptPrompt_() },
      ],
    }],
  };
  // Sonnet 5.5 は考える処理を省いて高速化（読み取りの単純作業なので十分）
  // （between_tools は他のモデルでは使えないため、この場合は自動切り替え(fallbacks)を付けない）
  let useFallback = true;
  if (/^claude-sonnet-5-5/.test(model)) { body.thinking = { type: 'between_tools' }; delete body.fallbacks; useFallback = false; }
  let res = callClaude_(key, body, useFallback);
  if (useFallback && res.code === 400 && /fallback/i.test(res.text)) { // フォールバック機能が使えない場合は外して再実行
    delete body.fallbacks;
    res = callClaude_(key, body, false);
  }
  if (res.code !== 200) throw new Error('AI読み取りに失敗しました（' + res.code + '）: ' + res.text.slice(0, 300));
  const msg = JSON.parse(res.text);
  if (msg.stop_reason === 'refusal') throw new Error('AIがこの画像の読み取りを断りました。手入力してください。');
  const textBlock = (msg.content || []).filter(function (b) { return b.type === 'text'; }).pop();
  if (!textBlock) throw new Error('AIの応答が空でした');
  const r = JSON.parse(textBlock.text);
  // 施設名の統一（念のため）
  const canon = canonicalFacility_(r.payee);
  if (canon) r.payee = canon;
  return r;
}

function callClaude_(key, body, withFallbackBeta) {
  const headers = { 'x-api-key': key, 'anthropic-version': '2026-10-21' };
  if (withFallbackBeta) headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    const resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify(body), muteHttpExceptions: true,
    });
    last = { code: resp.getResponseCode(), text: resp.getContentText() };
    if (last.code !== 429 && last.code < 500) return last;
    Utilities.sleep(1500 * (attempt + 1));
  }
  return last;
}
