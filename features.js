/* =====================================================================
   IISM Academic Manager - extra tabs
   Attendance lists, Academic calendar, Activity log (admin) and the
   admin-only AI assistant.  Loaded by app.js:  installFeatures(api).
   ===================================================================== */

import { app } from './firebase-config.js';

/* ---------- AI assistant settings (admin only) ---------- */
/** Gemini model used by the AI assistant through Firebase AI Logic. Change it here if Google retires it.
    See https://firebase.google.com/docs/ai-logic/models for the models that are currently supported. */
const AI_MODEL = 'gemini-3.5-flash-lite';
/** Cost and read limits for the assistant. */
const AI_MAX_MESSAGES_PER_DAY = 60;     // counted on this device
const AI_MAX_ROWS_PER_ANSWER = 40;      // rows handed to the model by any single data lookup
const AI_MAX_OUTPUT_TOKENS = 1024;
const AI_MAX_TOOL_ROUNDS = 4;
const AI_FIRESTORE_LIMIT = 100;         // limit() used for the activity-log lookup
const AI_SDK = 'https://www.gstatic.com/firebasejs/12.17.1/firebase-ai.js';

/* ---------- small date helpers (local time, Monday first) ---------- */
const pad2 = (n) => String(n).padStart(2, '0');
const isoOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseIso = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); };
const addDays = (d, n) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; };
const dowMon = (d) => (d.getDay() + 6) % 7;                 // Monday = 0 ... Sunday = 6
const daysInMonth = (y, m) => new Date(y, m + 1, 0).getDate();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW3 = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DOW1 = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const fmtDay = (iso) => { const d = parseIso(iso); return `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getFullYear()}`; };
const fmtRange = (a, b) => (!b || b === a ? fmtDay(a) : `${fmtDay(a)} to ${fmtDay(b)}`);

export function installFeatures(api) {
  installAttendance(api);
  installCalendar(api);
  installActivity(api);
  installAssistant(api);
}

/* =====================================================================
   Attendance
   ===================================================================== */

/** Events of the school calendar that close the school (public holidays, term and semester breaks). */
function closedDates(api, fromIso, toIso) {
  const set = new Set();
  api.S.calendar.forEach((e) => {
    if (!(e.Holiday === true || e.Type === 'holiday' || e.Type === 'break')) return;
    let d = parseIso(e.Start);
    const end = parseIso(e.End || e.Start);
    for (let n = 0; d <= end && n < 400; n++, d = addDays(d, 1)) { const k = isoOf(d); if (k >= fromIso && k <= toIso) set.add(k); }
  });
  return set;
}

function installAttendance(api) {
  const { S, UI, VIEWS, $, $$, esc, options, toast, bindActions, ctx, fullName, natCompare, uniq, isAdmin, printHtml, brand, sheetBrandHead, download, ensureXLSX, logActivity, slug, offeredSubjects, normalizeClassId, WHOLE_GRADE_GROUP } = api;
  const now = new Date();
  const A = {
    src: 'mine', teacher: '', assign: '', cls: '', grade: '', subject: '', section: '',
    month: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`, days: [0, 1, 2, 3, 4], skip: true, blanks: 0, tname: null
  };
  const PER_PAGE = 26;

  const aid = (a) => a.id || a._id;
  const myCode = () => (isAdmin() ? A.teacher : (UI.teacher ? UI.teacher.code : ''));
  const gradeOfStudent = (s) => Number(s.Grade);
  const byName = (a, b) => natCompare(a.Name, b.Name);

  /** Students of one section, plus the labels printed on the sheet. */
  function sectionFor({ cid, sub, grade, group, teacher }) {
    const c = ctx();
    let list = [];
    let subjectLabel = '', groupLabel = '', classLabel = '';
    if (sub) subjectLabel = sub.Name;
    if (cid) {
      classLabel = cid;
      list = S.students.filter((s) => s.Class === cid);
      if (sub) {
        const enrolled = list.filter((s) => (s.EnrolledSubjects || {})[sub.Name] !== undefined);
        if (enrolled.length) list = enrolled;
      }
    } else if (sub && group === WHOLE_GRADE_GROUP) {
      classLabel = `Grade ${grade}`; groupLabel = 'Whole grade';
      list = S.students.filter((s) => gradeOfStudent(s) === Number(grade));
    } else if (sub && group) {
      classLabel = `Grade ${grade}`; groupLabel = group;
      list = S.students.filter((s) => gradeOfStudent(s) === Number(grade) && (s.EnrolledSubjects || {})[sub.Name] === group);
    }
    if (!teacher && sub) {
      const a = S.assignments.find((x) => x.SubjectID === sub.SubjectID && Number(x.Grade) === Number(grade) && (cid ? normalizeClassId(x.Class, Object.keys(c.classById)) === cid : x.Group === group));
      if (a) teacher = a.TeacherCode;
    }
    return { classLabel, subjectLabel, groupLabel, teacher: teacher || '', students: list.sort(byName) };
  }

  function sections() {
    const c = ctx();
    if (A.src === 'class') {
      return A.cls ? [sectionFor({ cid: A.cls, teacher: '' })] : [];
    }
    if (A.src === 'mine') {
      const a = S.assignments.find((x) => aid(x) === A.assign);
      if (!a) return [];
      const sub = c.subjectById[a.SubjectID];
      if (!sub) return [];
      const cid = a.Class ? normalizeClassId(a.Class, Object.keys(c.classById)) : '';
      return [sectionFor({ cid, sub, grade: a.Grade, group: a.Group, teacher: a.TeacherCode })];
    }
    const sub = c.subjectById[A.subject];
    if (!A.grade || !sub) return [];
    const codes = uniq(S.students.filter((s) => gradeOfStudent(s) === Number(A.grade) && (s.EnrolledSubjects || {})[sub.Name] !== undefined).map((s) => s.EnrolledSubjects[sub.Name])).sort(natCompare);
    const classes = uniq(S.students.filter((s) => gradeOfStudent(s) === Number(A.grade) && (s.EnrolledSubjects || {})[sub.Name] !== undefined).map((s) => s.Class)).sort(natCompare);
    if (A.section.startsWith('c:')) return [sectionFor({ cid: A.section.slice(2), sub, grade: A.grade })];
    if (A.section.startsWith('g:')) return [sectionFor({ sub, grade: A.grade, group: A.section.slice(2) })];
    if (A.section === 'allc') return classes.map((cid) => sectionFor({ cid, sub, grade: A.grade }));
    if (A.section === 'allg') return codes.map((g) => sectionFor({ sub, grade: A.grade, group: g }));
    return [];
  }

  function sectionChoices() {
    const sub = ctx().subjectById[A.subject];
    if (!A.grade || !sub) return [];
    const enrolled = S.students.filter((s) => gradeOfStudent(s) === Number(A.grade) && (s.EnrolledSubjects || {})[sub.Name] !== undefined);
    const codes = uniq(enrolled.map((s) => s.EnrolledSubjects[sub.Name])).sort(natCompare);
    const classes = uniq(enrolled.map((s) => s.Class)).sort(natCompare);
    const out = [];
    if (classes.length) out.push({ value: 'allc', label: 'Every class, one page each' }, ...classes.map((x) => ({ value: 'c:' + x, label: 'Class ' + x })));
    if (codes.length) out.push({ value: 'allg', label: 'Every group, one page each' }, ...codes.map((x) => ({ value: 'g:' + x, label: 'Group ' + x })));
    return out;
  }

  /** The dates printed as columns. */
  function dateColumns() {
    const [y, m] = A.month.split('-').map(Number);
    if (!y || !m) return [];
    const last = daysInMonth(y, m - 1);
    const first = `${y}-${pad2(m)}-01`, end = `${y}-${pad2(m)}-${pad2(last)}`;
    const closed = A.skip ? closedDates(api, first, end) : new Set();
    const out = [];
    for (let d = 1; d <= last; d++) {
      const dt = new Date(y, m - 1, d);
      if (!A.days.includes(dowMon(dt))) continue;
      if (closed.has(isoOf(dt))) continue;
      out.push({ n: d, w: DOW3[dowMon(dt)] });
    }
    for (let i = 0; i < Number(A.blanks || 0); i++) out.push({ n: '', w: '' });
    return out;
  }

  const monthTitle = () => { const [y, m] = A.month.split('-').map(Number); return y ? `${MONTHS[m - 1]} ${y}` : ''; };
  const teacherLine = (sec) => (A.tname !== null ? A.tname : (sec.teacher ? fullName(sec.teacher) : (UI.teacher ? fullName(UI.teacher.code) : '')));

  function sheetsHtml() {
    const cols = dateColumns();
    const secs = sections().filter((s) => s.students.length);
    const pages = [];
    secs.forEach((sec) => {
      const multiClass = uniq(sec.students.map((s) => s.Class)).length > 1;
      const chunks = [];
      for (let i = 0; i < sec.students.length; i += PER_PAGE) chunks.push(sec.students.slice(i, i + PER_PAGE));
      chunks.forEach((chunk, ci) => {
        pages.push({ sec, chunk, ci, of: chunks.length, multiClass, start: ci * PER_PAGE });
      });
    });
    const dateCols = cols.length || 1;
    return pages.map((p, pi) => {
      const { sec, chunk, multiClass } = p;
      const head = sheetBrandHead(`<div class="att-title">ATTENDANCE LIST</div><div class="att-month">${esc(monthTitle())}</div>`);
      const info = `<div class="att-info">
        <span><b>Class</b> ${esc(sec.classLabel || '-')}</span>
        ${sec.subjectLabel ? `<span><b>Subject</b> ${esc(sec.subjectLabel)}</span>` : ''}
        ${sec.groupLabel ? `<span><b>Group</b> ${esc(sec.groupLabel)}</span>` : ''}
        <span><b>Teacher</b> ${esc(teacherLine(sec) || '____________________')}</span>
        <span><b>Students</b> ${sec.students.length}</span></div>`;
      const th = (t, cls = '') => `<th class="${cls}" rowspan="2">${t}</th>`;
      const dayHead1 = cols.length ? cols.map((c) => `<th class="att-d">${esc(c.n)}</th>`).join('') : '<th class="att-d"></th>';
      const dayHead2 = cols.length ? cols.map((c) => `<th class="att-d att-w">${esc(c.w)}</th>`).join('') : '<th class="att-d att-w"></th>';
      const rows = chunk.map((s, i) => `<tr><td class="att-n">${p.start + i + 1}</td><td class="att-id">${esc(s.StudentID)}</td><td class="att-name">${esc(s.Name)}</td>${multiClass ? `<td class="att-cl">${esc(s.Class)}</td>` : ''}${Array.from({ length: dateCols }, () => '<td></td>').join('')}<td></td></tr>`).join('');
      const empty = Array.from({ length: Math.max(0, 0) }, () => '').join('');
      return `<section class="sheet att-sheet">${head}${info}
        <table class="att-table"><colgroup><col class="att-c-n"><col class="att-c-id"><col class="att-c-name">${multiClass ? '<col class="att-c-cl">' : ''}${Array.from({ length: dateCols }, () => '<col>').join('')}<col class="att-c-tot"></colgroup>
        <thead><tr>${th('No.')}${th('Student ID')}${th('Name', 'att-name')}${multiClass ? th('Class') : ''}${dayHead1}${th('Total')}</tr><tr>${dayHead2}</tr></thead>
        <tbody>${rows}${empty}</tbody></table>
        <div class="att-foot"><span>Present: / &nbsp; Absent: A &nbsp; Late: L &nbsp; Excused: E</span><span>Teacher signature: ____________________ &nbsp; Date: ____________</span><span>Page ${pi + 1} of ${pages.length}</span></div></section>`;
    }).join('');
  }

  function build() {
    const root = $('#view-attendance');
    root.innerHTML = `<div class="panel"><h2>Attendance list</h2>
      <p class="muted small">Choose a class, one of your subjects, or any subject group. Pick the month and the weekdays and the sheet fills in the dates, skipping holidays and breaks from the Calendar tab. Print it to PDF or download it as Excel.</p>
      <div id="at-controls"></div></div>
      <div class="panel"><div class="toolbar"><b id="at-sum"></b><span class="spacer"></span>
        <button type="button" class="btn btn-primary" data-act="pdf">Print / save as PDF</button>
        <button type="button" class="btn" data-act="xlsx">Download Excel</button></div>
      <div class="table-wrap" id="at-preview"></div></div>`;
    root.addEventListener('change', (e) => {
      const t = e.target;
      if (t.name === 'at-src') { A.src = t.value; A.assign = ''; refresh(); }
      else if (t.id === 'at-teacher') { A.teacher = t.value; A.assign = ''; A.tname = null; refresh(); }
      else if (t.id === 'at-assign') { A.assign = t.value; A.tname = null; refresh(); }
      else if (t.id === 'at-cls') { A.cls = t.value; A.tname = null; refresh(); }
      else if (t.id === 'at-grade') { A.grade = t.value; A.subject = ''; A.section = ''; refresh(); }
      else if (t.id === 'at-subject') { A.subject = t.value; A.section = ''; refresh(); }
      else if (t.id === 'at-section') { A.section = t.value; A.tname = null; refresh(); }
      else if (t.id === 'at-month') { A.month = t.value || A.month; refresh(); }
      else if (t.id === 'at-skip') { A.skip = t.checked; refresh(); }
      else if (t.id === 'at-blanks') { A.blanks = Math.max(0, Math.min(10, Number(t.value) || 0)); refresh(); }
      else if (t.dataset && t.dataset.atDay !== undefined) { A.days = $$('[data-at-day]:checked', root).map((i) => Number(i.dataset.atDay)); refresh(); }
    });
    root.addEventListener('input', (e) => { if (e.target.id === 'at-tname') { A.tname = e.target.value; } });
    bindActions(root, {
      pdf: () => {
        const html = sheetsHtml();
        if (!html) { toast('Choose a class, group or subject with students first.', 'info'); return; }
        logActivity('attendance.print', `Attendance sheet ${summaryText()}`);
        printHtml(html, { orientation: 'landscape' });
      },
      xlsx: () => exportXlsx()
    });
  }

  const summaryText = () => sections().map((s) => [s.classLabel, s.subjectLabel, s.groupLabel].filter(Boolean).join(' ')).join('; ') + ' ' + monthTitle();

  function mineOptions() {
    const code = myCode();
    return S.assignments.filter((a) => a.TeacherCode === code).sort((x, y) => natCompare(x.SubjectID, y.SubjectID) || natCompare(x.Grade, y.Grade) || natCompare(x.Class || x.Group, y.Class || y.Group))
      .map((a) => ({ value: aid(a), label: `${a.SubjectID} - ${a.Class ? 'Class ' + a.Class : a.Group === WHOLE_GRADE_GROUP ? 'Grade ' + a.Grade + ' whole grade' : 'Grade ' + a.Grade + ' group ' + a.Group}` }));
  }

  function refresh() {
    const root = $('#view-attendance');
    if (!root || !$('#at-controls', root)) return;
    const c = ctx();
    if (!isAdmin() && !UI.teacher) {
      $('#at-controls', root).innerHTML = '<p class="muted">Teacher sign in is needed to make attendance lists.</p>';
      $('#at-preview', root).innerHTML = ''; $('#at-sum', root).textContent = '';
      return;
    }
    if (A.src === 'mine' && !isAdmin() && !mineOptions().length && S.classes.length) { /* still allowed: the other two ways below */ }
    const teachers = S.staff.filter((s) => c && s.TeacherCode).map((s) => ({ value: s.TeacherCode, label: s.TeacherCode })).sort((a, b) => natCompare(a.label, b.label));
    const grades = api.gradeList();
    const subs = A.grade ? offeredSubjects(A.grade) : [];
    let pick = '';
    if (A.src === 'mine') {
      pick = `${isAdmin() ? `<div><label class="lbl" for="at-teacher">Teacher</label><select id="at-teacher" class="cell-input">${options(teachers, A.teacher, { blank: 'Choose teacher' })}</select></div>` : ''}
        <div><label class="lbl" for="at-assign">My subject</label><select id="at-assign" class="cell-input">${options(mineOptions(), A.assign, { blank: mineOptions().length ? 'Choose subject and class or group' : 'No subject added yet' })}</select></div>`;
    } else if (A.src === 'class') {
      pick = `<div><label class="lbl" for="at-cls">Class</label><select id="at-cls" class="cell-input">${options(S.classes.map((x) => x.ClassID).sort(natCompare), A.cls, { blank: 'Choose class' })}</select></div>`;
    } else {
      pick = `<div><label class="lbl" for="at-grade">Grade</label><select id="at-grade" class="cell-input">${options(grades, A.grade, { blank: 'Choose grade' })}</select></div>
        <div><label class="lbl" for="at-subject">Subject</label><select id="at-subject" class="cell-input" ${A.grade ? '' : 'disabled'}>${options(subs.map((x) => ({ value: x.SubjectID, label: `${x.SubjectID} - ${x.Name}` })), A.subject, { blank: 'Choose subject' })}</select></div>
        <div><label class="lbl" for="at-section">Class or group</label><select id="at-section" class="cell-input" ${A.subject ? '' : 'disabled'}>${options(sectionChoices(), A.section, { blank: 'Choose class or group' })}</select></div>`;
    }
    const secs = sections();
    const tn = A.tname !== null ? A.tname : (secs[0] ? teacherLine(secs[0]) : '');
    const active = document.activeElement && document.activeElement.id;
    $('#at-controls', root).innerHTML = `
      <div class="btn-row"><span class="lbl">Make the list from</span>
        <label class="check"><input type="radio" name="at-src" value="mine" ${A.src === 'mine' ? 'checked' : ''}> My subjects</label>
        <label class="check"><input type="radio" name="at-src" value="class" ${A.src === 'class' ? 'checked' : ''}> A class</label>
        <label class="check"><input type="radio" name="at-src" value="subject" ${A.src === 'subject' ? 'checked' : ''}> A subject, class or group</label></div>
      <div class="form-grid">${pick}
        <div><label class="lbl" for="at-month">Month</label><input type="month" id="at-month" class="cell-input" value="${esc(A.month)}"></div>
        <div><label class="lbl" for="at-tname">Teacher name on the sheet</label><input id="at-tname" class="cell-input" value="${esc(tn)}" placeholder="Teacher name"></div>
        <div class="full"><span class="lbl">Days of the week</span><div class="check-grid check-wrap">${DOW3.map((d, i) => `<label class="check"><input type="checkbox" data-at-day="${i}" ${A.days.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}
          <label class="check"><input type="checkbox" id="at-skip" ${A.skip ? 'checked' : ''}> Skip holidays and breaks in the Calendar tab</label>
          <label class="check">Extra blank columns <input type="number" id="at-blanks" class="cell-input num-in" min="0" max="10" value="${Number(A.blanks) || 0}"></label></div></div>
      </div>`;
    if (active && $('#' + active, root)) { const el = $('#' + active, root); if (el.focus) el.focus(); }
    const cols = dateColumns();
    const total = secs.reduce((n, s) => n + s.students.length, 0);
    $('#at-sum', root).textContent = secs.length ? `${total} student(s) on ${secs.length} sheet(s), ${cols.length} date column(s)` : 'Nothing chosen yet';
    const first = secs.find((s) => s.students.length);
    $('#at-preview', root).innerHTML = first ? previewHtml(first, cols) : '<p class="empty">Choose a class, one of your subjects or a group to preview the attendance sheet.</p>';
  }

  function previewHtml(sec, cols) {
    const multi = uniq(sec.students.map((s) => s.Class)).length > 1;
    const rows = sec.students.slice(0, 8).map((s, i) => `<tr><td>${i + 1}</td><td>${esc(s.StudentID)}</td><td>${esc(s.Name)}</td>${multi ? `<td>${esc(s.Class)}</td>` : ''}${cols.map(() => '<td></td>').join('')}<td></td></tr>`).join('');
    return `<p class="muted small">Preview of the first sheet: ${esc([sec.classLabel, sec.subjectLabel, sec.groupLabel].filter(Boolean).join(' / '))} (first 8 of ${sec.students.length} students).</p>
      <table class="data att-prev"><thead><tr><th>No.</th><th>Student ID</th><th>Name</th>${multi ? '<th>Class</th>' : ''}${cols.map((c) => `<th>${esc(c.n)}<br><small>${esc(c.w)}</small></th>`).join('')}<th>Total</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  async function exportXlsx() {
    const secs = sections().filter((s) => s.students.length);
    if (!secs.length) { toast('Choose a class, group or subject with students first.', 'info'); return; }
    let X;
    try { X = await ensureXLSX(); } catch (e) { toast('The Excel library could not be loaded. Check the internet connection.', 'error'); return; }
    const cols = dateColumns();
    const wb = X.utils.book_new();
    const used = new Set();
    const b = brand();
    secs.forEach((sec) => {
      const multi = uniq(sec.students.map((s) => s.Class)).length > 1;
      const fixed = multi ? 4 : 3;
      const dc = cols.length || 1;
      const width = fixed + dc + 1;
      const aoa = [
        [b.name], ['ATTENDANCE LIST - ' + monthTitle()],
        ['Class', sec.classLabel, '', sec.subjectLabel ? 'Subject' : '', sec.subjectLabel, '', sec.groupLabel ? 'Group' : '', sec.groupLabel],
        ['Teacher', teacherLine(sec)], [],
        ['No.', 'Student ID', 'Name', ...(multi ? ['Class'] : []), ...(cols.length ? cols.map((c) => c.n) : ['']), 'Total'],
        ['', '', '', ...(multi ? [''] : []), ...(cols.length ? cols.map((c) => c.w) : ['']), '']
      ];
      sec.students.forEach((s, i) => aoa.push([i + 1, s.StudentID, s.Name, ...(multi ? [s.Class] : []), ...Array.from({ length: dc }, () => ''), '']));
      aoa.push([], ['Present: /   Absent: A   Late: L   Excused: E'], ['Teacher signature: ____________________', '', '', 'Date: ____________']);
      const ws = X.utils.aoa_to_sheet(aoa);
      ws['!cols'] = [{ wch: 5 }, { wch: 10 }, { wch: 34 }, ...(multi ? [{ wch: 7 }] : []), ...Array.from({ length: dc }, () => ({ wch: 4.5 })), { wch: 8 }];
      ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: Math.max(5, width - 1) } }, { s: { r: 1, c: 0 }, e: { r: 1, c: Math.max(5, width - 1) } }];
      ws['!pageSetup'] = { orientation: 'landscape', paperSize: 9, fitToWidth: 1, fitToHeight: 0 };
      ws['!sheetPr'] = { pageSetUpPr: { fitToPage: true } };
      let name = [sec.classLabel, sec.subjectLabel, sec.groupLabel].filter(Boolean).join(' ').replace(/[\\/?*[\]:]/g, '-').slice(0, 28) || 'Attendance';
      let k = 2; const base = name;
      while (used.has(name.toLowerCase())) name = `${base.slice(0, 26)} ${k++}`;
      used.add(name.toLowerCase());
      X.utils.book_append_sheet(wb, ws, name);
    });
    X.writeFile(wb, `attendance-${slug(summaryText())}.xlsx`);
    logActivity('attendance.export', `Attendance Excel ${summaryText()}`);
  }

  VIEWS.attendance = { build, refresh };
}

/* =====================================================================
   Academic calendar
   ===================================================================== */

const CAL_TYPES = {
  holiday: { label: 'Public holiday', color: '#ffe94d' },
  term: { label: 'Beginning of term', color: '#f48fb1' },
  mtp: { label: 'MTP', color: '#4dd0e1' },
  exam: { label: 'Exam related period', color: '#90caf9' },
  break: { label: 'Term or semester break', color: '#a5d6a7' },
  sports: { label: 'Sports', color: '#ef5350' },
  award: { label: 'Awards day', color: '#ffb74d' },
  event: { label: 'Other event', color: '#ce93d8' }
};
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const hex6 = (c) => { const h = String(c || '').trim(); if (!HEX.test(h)) return ''; return h.length === 4 ? '#' + [...h.slice(1)].map((x) => x + x).join('') : h.toLowerCase(); };
const inkOn = (c) => { const h = hex6(c) || '#cccccc'; const r = parseInt(h.slice(1, 3), 16), g = parseInt(h.slice(3, 5), 16), b = parseInt(h.slice(5, 7), 16); return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55 ? '#111111' : '#ffffff'; };
const typeOf = (e) => (CAL_TYPES[e.Type] ? e.Type : 'event');
const colorOf = (e) => hex6(e.Color) || CAL_TYPES[typeOf(e)].color;
const isHolidayEv = (e) => e.Holiday === true || e.Type === 'holiday';
const timeLabel = (e) => (e.AllDay === false && e.StartTime ? `${e.StartTime}${e.EndTime ? '-' + e.EndTime : ''}` : '');

/* ---- reading CSV and ICS files ---- */

function parseCsvText(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',' || ch === ';' || ch === '\t') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

function looseDate(v, mdy = false) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (m) { const a = Number(m[1]), b = Number(m[2]); const [d, mo] = mdy ? [b, a] : [a, b]; if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return `${m[3]}-${pad2(mo)}-${pad2(d)}`; }
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const t = Date.parse(s);
  if (!Number.isNaN(t)) { const d = new Date(t); return isoOf(d); }
  return '';
}
function looseTime(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*([ap]m)?$/i);
  if (!m) return '';
  let h = Number(m[1]);
  if (m[3]) { const pm = m[3].toLowerCase() === 'pm'; if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  return h > 23 ? '' : `${pad2(h)}:${m[2]}`;
}
const guessType = (title, hint = '') => {
  const t = `${hint} ${title}`.toLowerCase();
  if (CAL_TYPES[String(hint).toLowerCase().trim()]) return String(hint).toLowerCase().trim();
  const byLabel = Object.entries(CAL_TYPES).find(([, v]) => v.label.toLowerCase() === String(hint).toLowerCase().trim());
  if (byLabel) return byLabel[0];
  if (/holiday|cuti|hari raya|deepavali|christmas|merdeka|malaysia day|maulidur|awal muharram|eid|labour day|agong|nuzul/.test(t)) return 'holiday';
  if (/exam|assessment|test week|finals?|revision/.test(t)) return 'exam';
  if (/break|vacation|inset|planning/.test(t)) return 'break';
  if (/sports?|carnival/.test(t)) return 'sports';
  if (/award/.test(t)) return 'award';
  if (/mtp|meet the parent/.test(t)) return 'mtp';
  if (/term \d|begins|semester \d/.test(t)) return 'term';
  return 'event';
};

function eventsFromCsv(text) {
  const rows = parseCsvText(text);
  if (rows.length < 2) return { events: [], note: 'The file has no rows.' };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const pick = (...names) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; } return -1; };
  const iT = pick('title', 'event', 'name', 'subject', 'summary'), iS = pick('start', 'start date', 'date', 'from'), iE = pick('end', 'end date', 'to', 'until');
  const iST = pick('start time', 'starttime', 'time'), iET = pick('end time', 'endtime'), iTy = pick('type', 'category', 'categories'), iC = pick('colour', 'color');
  const iH = pick('holiday', 'is holiday'), iN = pick('notes', 'description', 'details'), iAD = pick('all day', 'all day event', 'allday');
  if (iT < 0 || iS < 0) return { events: [], note: 'The first row must name at least a Title column and a Start (date) column.' };
  const mdy = head.includes('all day event') && head.includes('subject');       // Google Calendar export uses month/day/year
  const out = [];
  let bad = 0;
  rows.slice(1).forEach((r) => {
    const title = (r[iT] || '').trim();
    const start = looseDate(r[iS], mdy);
    if (!title || !start) { bad++; return; }
    let end = iE >= 0 ? looseDate(r[iE], mdy) : '';
    if (!end || end < start) end = start;
    const st = iST >= 0 ? looseTime(r[iST]) : '', et = iET >= 0 ? looseTime(r[iET]) : '';
    const adCell = iAD >= 0 ? String(r[iAD] || '').trim().toLowerCase() : '';
    const allDay = adCell ? !/^(false|no|0|n)$/.test(adCell) : !st;
    const type = guessType(title, iTy >= 0 ? r[iTy] : '');
    const holiday = iH >= 0 && String(r[iH] || '').trim() ? /^(true|yes|1|y)$/i.test(String(r[iH]).trim()) : type === 'holiday';
    out.push({ Title: title, Start: start, End: end, AllDay: allDay || !st, StartTime: allDay ? '' : st, EndTime: allDay ? '' : et, Type: type, Color: iC >= 0 ? hex6(r[iC]) : '', Notes: iN >= 0 ? String(r[iN] || '').trim() : '', Holiday: holiday });
  });
  return { events: out, note: bad ? `${bad} row(s) without a title or readable date were skipped.` : '' };
}

function eventsFromIcs(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const unesc = (v) => String(v || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();
  const out = [];
  let cur = null, simplified = 0;
  const readDt = (key, val) => {
    const dateOnly = /VALUE=DATE(?!-)/i.test(key) || /^\d{8}$/.test(val);
    const m = String(val).match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
    if (!m) return null;
    if (dateOnly || m[4] === undefined) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: '', dateOnly: true };
    let d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
    if (m[7]) d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])));
    return { date: isoOf(d), time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`, dateOnly: false };
  };
  lines.forEach((ln) => {
    if (/^BEGIN:VEVENT/i.test(ln)) { cur = {}; return; }
    if (/^END:VEVENT/i.test(ln)) {
      if (cur && cur.title && cur.s) {
        let start = cur.s.date, end = start, allDay = cur.s.dateOnly, st = cur.s.time, et = '';
        if (cur.e) {
          if (cur.e.dateOnly) { end = isoOf(addDays(parseIso(cur.e.date), -1)); if (end < start) end = start; } else { end = cur.e.date; et = cur.e.time; }
        }
        const base = { Title: unesc(cur.title), Start: start, End: end, AllDay: allDay, StartTime: allDay ? '' : st, EndTime: allDay ? '' : et, Type: guessType(unesc(cur.title), unesc(cur.cat)), Color: '', Notes: unesc(cur.desc), Holiday: false };
        base.Holiday = base.Type === 'holiday';
        const rule = cur.rrule ? Object.fromEntries(cur.rrule.split(';').map((p) => p.split('='))) : null;
        if (rule && rule.FREQ) {
          if (rule.BYDAY || rule.BYMONTHDAY || rule.BYMONTH) simplified++;
          const step = Math.max(1, Number(rule.INTERVAL) || 1);
          const lenDays = Math.round((parseIso(end) - parseIso(start)) / 86400000);
          const until = rule.UNTIL ? looseDate(rule.UNTIL.slice(0, 8)) : '';
          const max = rule.COUNT ? Math.min(400, Number(rule.COUNT)) : 400;
          const horizon = isoOf(addDays(parseIso(start), 366 * 3));
          for (let n = 0; n < max; n++) {
            const d0 = parseIso(start);
            let d = d0;
            if (rule.FREQ === 'DAILY') d = addDays(d0, n * step);
            else if (rule.FREQ === 'WEEKLY') d = addDays(d0, n * step * 7);
            else if (rule.FREQ === 'MONTHLY') d = new Date(d0.getFullYear(), d0.getMonth() + n * step, d0.getDate());
            else if (rule.FREQ === 'YEARLY') d = new Date(d0.getFullYear() + n * step, d0.getMonth(), d0.getDate());
            else break;
            const k = isoOf(d);
            if ((until && k > until) || (!rule.COUNT && !until && k > horizon)) break;
            out.push({ ...base, Start: k, End: isoOf(addDays(d, lenDays)) });
          }
        } else out.push(base);
      }
      cur = null; return;
    }
    if (!cur) return;
    const i = ln.indexOf(':');
    if (i < 0) return;
    const key = ln.slice(0, i), val = ln.slice(i + 1);
    const name = key.split(';')[0].toUpperCase();
    if (name === 'SUMMARY') cur.title = val;
    else if (name === 'DTSTART') cur.s = readDt(key, val);
    else if (name === 'DTEND') cur.e = readDt(key, val);
    else if (name === 'DESCRIPTION') cur.desc = val;
    else if (name === 'CATEGORIES') cur.cat = val.split(',')[0];
    else if (name === 'RRULE') cur.rrule = val;
  });
  return { events: out, note: simplified ? `${simplified} repeating event(s) use rules this tool simplifies (it repeats them from the start date).` : '' };
}

function installCalendar(api) {
  const { S, UI, VIEWS, $, $$, esc, options, openModal, confirmDialog, toast, bindActions, download, slug, natCompare, isAdmin, saveDoc, removeDoc, runBatch, printHtml, brand, sheetBrandHead, logActivity, requireAdmin, COL } = api;
  const nowD = new Date();
  const C = { view: 'month', anchor: isoOf(nowD), yearMode: 'school', hidden: new Set() };
  const todayIso = () => isoOf(new Date());

  const evs = () => S.calendar.filter((e) => e.Start && !C.hidden.has(typeOf(e))).sort((a, b) => String(a.Start).localeCompare(String(b.Start)) || String(a.StartTime || '').localeCompare(String(b.StartTime || '')) || natCompare(a.Title, b.Title));
  const evsOn = (iso, list) => list.filter((e) => e.Start <= iso && iso <= (e.End || e.Start));
  const evById = (id) => S.calendar.find((e) => e.EventID === id || e._id === id);
  const monday = (iso) => { const d = parseIso(iso); return addDays(d, -dowMon(d)); };
  const yearStart = () => {
    const d = parseIso(C.anchor);
    if (C.yearMode === 'calendar') return new Date(d.getFullYear(), 0, 1);
    return new Date(d.getMonth() >= 7 ? d.getFullYear() : d.getFullYear() - 1, 7, 1);
  };
  const label = () => {
    const d = parseIso(C.anchor);
    if (C.view === 'month') return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
    if (C.view === 'week') { const a = monday(C.anchor), b = addDays(a, 6); return `${fmtDay(isoOf(a))} to ${fmtDay(isoOf(b))}`; }
    const s = yearStart();
    return C.yearMode === 'calendar' ? `${s.getFullYear()}` : `School year ${s.getFullYear()}/${String(s.getFullYear() + 1).slice(2)}`;
  };

  const chip = (e, print) => {
    const bg = colorOf(e);
    return `<button type="button" class="cal-chip" data-act="ev" data-id="${esc(e.EventID || e._id)}" style="background:${bg};color:${inkOn(bg)}" title="${esc(e.Title + (timeLabel(e) ? ' ' + timeLabel(e) : ''))}">${e.AllDay === false && e.StartTime ? `<small>${esc(e.StartTime)}</small> ` : ''}${esc(e.Title)}</button>`.replace(print ? '' : '\u0000', '');
  };

  function monthHtml(y, m, list, print) {
    const first = new Date(y, m, 1);
    const start = addDays(first, -dowMon(first));
    const weeks = Math.ceil((dowMon(first) + daysInMonth(y, m)) / 7);
    const maxChips = print ? 4 : 3;
    let cells = '';
    for (let i = 0; i < weeks * 7; i++) {
      const d = addDays(start, i), k = isoOf(d);
      const on = evsOn(k, list);
      const hol = on.some(isHolidayEv);
      const shown = on.slice(0, maxChips);
      cells += `<div class="cal-cell ${d.getMonth() !== m ? 'cal-out' : ''} ${dowMon(d) >= 5 ? 'cal-we' : ''} ${hol ? 'cal-hol' : ''} ${k === todayIso() ? 'cal-today' : ''}" data-act="day" data-date="${k}"><span class="cal-num">${d.getDate()}</span><div class="cal-evs">${shown.map((e) => chip(e, print)).join('')}${on.length > shown.length ? `<span class="cal-more">+${on.length - shown.length} more</span>` : ''}</div></div>`;
    }
    return `<div class="cal-month"><div class="cal-dow">${DOW3.map((d) => `<span>${d}</span>`).join('')}</div><div class="cal-grid" style="--rows:${weeks}">${cells}</div></div>`;
  }

  function weekHtml(list) {
    const a = monday(C.anchor);
    return `<div class="cal-week">${Array.from({ length: 7 }, (_, i) => {
      const d = addDays(a, i), k = isoOf(d), on = evsOn(k, list);
      return `<div class="cal-wcol ${dowMon(d) >= 5 ? 'cal-we' : ''} ${on.some(isHolidayEv) ? 'cal-hol' : ''} ${k === todayIso() ? 'cal-today' : ''}"><button type="button" class="cal-whead" data-act="day" data-date="${k}"><b>${DOW3[i]}</b> ${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}</button>
        <div class="cal-wbody">${on.map((e) => { const bg = colorOf(e); return `<button type="button" class="cal-card" data-act="ev" data-id="${esc(e.EventID || e._id)}" style="border-left-color:${bg};background:${bg}33"><b>${esc(e.Title)}</b>${timeLabel(e) ? `<span>${esc(timeLabel(e))}</span>` : '<span>All day</span>'}${e.Notes ? `<small>${esc(e.Notes.slice(0, 90))}</small>` : ''}</button>`; }).join('') || '<span class="muted small">No events</span>'}</div></div>`;
    }).join('')}</div>`;
  }

  function yearHtml(list, print) {
    const s = yearStart();
    const minis = Array.from({ length: 12 }, (_, i) => {
      const y = new Date(s.getFullYear(), s.getMonth() + i, 1).getFullYear(), m = new Date(s.getFullYear(), s.getMonth() + i, 1).getMonth();
      const first = new Date(y, m, 1);
      let cells = DOW1.map((d) => `<span class="cy-h">${d}</span>`).join('') + '<span></span>'.repeat(dowMon(first));
      for (let d = 1; d <= daysInMonth(y, m); d++) {
        const k = `${y}-${pad2(m + 1)}-${pad2(d)}`;
        const on = evsOn(k, list);
        const top = on.find(isHolidayEv) || on[0];
        const bg = top ? colorOf(top) : '';
        cells += `<button type="button" class="cy-d ${top ? 'cy-on' : ''} ${dowMon(new Date(y, m, d)) >= 5 ? 'cy-we' : ''} ${k === todayIso() ? 'cy-today' : ''}" data-act="day" data-date="${k}" ${top ? `style="background:${bg};color:${inkOn(bg)}" title="${esc(on.map((e) => e.Title).join(' / '))}"` : ''}>${d}</button>`;
      }
      return `<div class="cy-m"><button type="button" class="cy-title" data-act="openmonth" data-date="${y}-${pad2(m + 1)}-01">${MONTHS[m]} ${y}</button><div class="cy-grid">${cells}</div></div>`;
    }).join('');
    return `<div class="cal-year ${print ? 'cal-year-print' : ''}">${minis}</div>`;
  }

  function listHtml(list, from, to) {
    const rows = list.filter((e) => (e.End || e.Start) >= from && e.Start <= to);
    if (!rows.length) return '<p class="muted small">No events in this period.</p>';
    return `<table class="data cal-list"><thead><tr><th>Dates</th><th>Event</th><th>Type</th><th>Time</th></tr></thead><tbody>${rows.map((e) => `<tr data-act="ev" data-id="${esc(e.EventID || e._id)}"><td class="nowrap">${esc(fmtRange(e.Start, e.End))}</td><td><span class="cal-dot" style="background:${colorOf(e)}"></span>${esc(e.Title)}${isHolidayEv(e) ? ' <span class="badge badge-warn">holiday</span>' : ''}</td><td>${esc(CAL_TYPES[typeOf(e)].label)}</td><td>${esc(timeLabel(e) || (e.AllDay === false ? '' : 'All day'))}</td></tr>`).join('')}</tbody></table>`;
  }

  const legendHtml = () => `<div class="cal-legend">${Object.entries(CAL_TYPES).map(([k, v]) => `<label class="check cal-leg"><input type="checkbox" data-cal-type="${k}" ${C.hidden.has(k) ? '' : 'checked'}><span class="cal-sw" style="background:${v.color}"></span>${esc(v.label)}</label>`).join('')}</div>`;
  const legendPrint = () => `<div class="cal-legend cal-legend-print">${Object.entries(CAL_TYPES).map(([k, v]) => `<span class="cal-leg"><span class="cal-sw" style="background:${v.color}"></span>${esc(v.label)}</span>`).join('')}</div>`;

  function body(print) {
    const list = evs();
    const d = parseIso(C.anchor);
    if (C.view === 'month') return monthHtml(d.getFullYear(), d.getMonth(), list, print);
    if (C.view === 'week') return weekHtml(list);
    return yearHtml(list, print);
  }

  function build() {
    const root = $('#view-calendar');
    root.innerHTML = `<div class="panel cal-panel">
      <div class="toolbar cal-bar"><button type="button" class="btn" data-act="prev" aria-label="Previous">&lsaquo;</button><button type="button" class="btn" data-act="today">Today</button><button type="button" class="btn" data-act="next" aria-label="Next">&rsaquo;</button>
        <h2 class="cal-label" id="cal-label"></h2><span class="spacer"></span>
        <div class="cal-seg" role="tablist" aria-label="Calendar view">${['week', 'month', 'year'].map((v) => `<button type="button" class="btn" data-act="view" data-v="${v}" role="tab">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</div></div>
      <div class="toolbar"><label class="check" id="cal-ym-wrap" hidden><input type="checkbox" id="cal-ym"> Show January to December instead of the school year</label><span class="spacer"></span>
        <button type="button" class="btn btn-primary admin-only" data-act="add">+ Add event</button>
        <button type="button" class="btn admin-only" data-act="import">Import CSV / ICS</button>
        <button type="button" class="btn" data-act="pdf">Print / PDF</button>
        <button type="button" class="btn" data-act="png">Image (PNG)</button>
        <button type="button" class="btn" data-act="csv">CSV</button>
        <button type="button" class="btn" data-act="ics">ICS</button></div>
      ${legendHtml()}
      <div id="cal-empty"></div>
      <div id="cal-body"></div>
      <div id="cal-list"></div></div>`;
    root.addEventListener('change', (e) => {
      if (e.target.id === 'cal-ym') { C.yearMode = e.target.checked ? 'calendar' : 'school'; refresh(); }
      const t = e.target.closest('[data-cal-type]');
      if (t) { if (t.checked) C.hidden.delete(t.dataset.calType); else C.hidden.add(t.dataset.calType); refresh(); }
    });
    bindActions(root, {
      prev: () => step(-1), next: () => step(1), today: () => { C.anchor = todayIso(); refresh(); },
      view: (b) => { C.view = b.dataset.v; refresh(); },
      day: (b) => openDay(b.dataset.date),
      openmonth: (b) => { C.anchor = b.dataset.date; C.view = 'month'; refresh(); },
      ev: (b) => openEvent(b.dataset.id),
      add: () => openEditor(null, C.view === 'month' || C.view === 'week' ? C.anchor : todayIso()),
      import: () => openImport(),
      pdf: () => printCal(),
      png: () => exportPng(),
      csv: () => exportCsv(),
      ics: () => exportIcs(),
      loaddraft: () => loadDraft()
    });
  }

  function step(n) {
    const d = parseIso(C.anchor);
    if (C.view === 'month') C.anchor = isoOf(new Date(d.getFullYear(), d.getMonth() + n, 1));
    else if (C.view === 'week') C.anchor = isoOf(addDays(d, 7 * n));
    else C.anchor = isoOf(new Date(d.getFullYear() + n, d.getMonth(), 1));
    refresh();
  }

  function refresh() {
    const root = $('#view-calendar');
    if (!root || !$('#cal-body', root)) return;
    $('#cal-label', root).textContent = label();
    $$('[data-act="view"]', root).forEach((b) => { const on = b.dataset.v === C.view; b.classList.toggle('btn-primary', on); b.setAttribute('aria-selected', String(on)); });
    $('#cal-ym-wrap', root).hidden = C.view !== 'year';
    $('#cal-ym', root).checked = C.yearMode === 'calendar';
    $('#cal-body', root).innerHTML = body(false);
    const list = evs();
    if (C.view === 'year') { const s = yearStart(); $('#cal-list', root).innerHTML = `<h3 class="tt-h3">Events in this year</h3>${listHtml(list, isoOf(s), isoOf(new Date(s.getFullYear() + 1, s.getMonth(), 0)))}`; }
    else if (C.view === 'month') { const d = parseIso(C.anchor); $('#cal-list', root).innerHTML = `<h3 class="tt-h3">Events this month</h3>${listHtml(list, isoOf(new Date(d.getFullYear(), d.getMonth(), 1)), isoOf(new Date(d.getFullYear(), d.getMonth() + 1, 0)))}`; }
    else $('#cal-list', root).innerHTML = '';
    $('#cal-empty', root).innerHTML = !S.calendar.length ? `<div class="note">The calendar has no events yet. ${isAdmin() ? '<button type="button" class="btn btn-sm btn-primary" data-act="loaddraft">Load the 2026/27 draft school calendar</button> or add events and import a CSV or ICS file above.' : 'The admin can add events here.'}</div>` : '';
  }

  /* ---- reading and editing events ---- */

  function openDay(iso) {
    const list = evsOn(iso, S.calendar.filter((e) => e.Start));
    if (!list.length) { if (isAdmin()) openEditor(null, iso); return; }
    const m = openModal({
      title: fmtDay(iso),
      body: `<div class="cal-daylist">${list.map((e) => `<button type="button" class="cal-card" data-ev="${esc(e.EventID || e._id)}" style="border-left-color:${colorOf(e)};background:${colorOf(e)}33"><b>${esc(e.Title)}</b><span>${esc(fmtRange(e.Start, e.End))}${timeLabel(e) ? ' &middot; ' + esc(timeLabel(e)) : ''}</span>${e.Notes ? `<small>${esc(e.Notes)}</small>` : ''}</button>`).join('')}</div>`,
      footer: [{ label: 'Close' }, ...(isAdmin() ? [{ label: '+ Add event on this day', kind: 'primary', onClick: () => { setTimeout(() => openEditor(null, iso), 0); } }] : [])],
      onOpen: (a) => a.el.addEventListener('click', (ev) => { const b = ev.target.closest('[data-ev]'); if (!b) return; a.close(); openEvent(b.dataset.ev); })
    });
    return m;
  }

  function openEvent(id) {
    const e = evById(id);
    if (!e) return;
    if (isAdmin()) { openEditor(e); return; }
    openModal({
      title: e.Title,
      body: `<p><span class="cal-dot" style="background:${colorOf(e)}"></span><b>${esc(CAL_TYPES[typeOf(e)].label)}</b>${isHolidayEv(e) ? ' &middot; holiday' : ''}</p><p>${esc(fmtRange(e.Start, e.End))}${timeLabel(e) ? ' &middot; ' + esc(timeLabel(e)) : ' &middot; all day'}</p>${e.Notes ? `<p>${esc(e.Notes)}</p>` : ''}`,
      footer: [{ label: 'Close' }]
    });
  }

  function newId(title, start) { return `${slug(title).toLowerCase().slice(0, 40)}-${start}-${Math.random().toString(36).slice(2, 6)}`; }

  function openEditor(e, startIso) {
    requireAdmin();
    const isNew = !e;
    const ev = e ? { ...e } : { Title: '', Start: startIso || todayIso(), End: startIso || todayIso(), AllDay: true, StartTime: '', EndTime: '', Type: 'event', Color: '', Notes: '', Holiday: false };
    const m = openModal({
      title: isNew ? 'Add event' : 'Edit event',
      body: `<div class="form-grid">
        <div class="full"><label class="lbl" for="ce-title">Title</label><input id="ce-title" class="cell-input" value="${esc(ev.Title)}"></div>
        <div><label class="lbl" for="ce-start">Start day</label><input type="date" id="ce-start" class="cell-input" value="${esc(ev.Start)}"></div>
        <div><label class="lbl" for="ce-end">End day</label><input type="date" id="ce-end" class="cell-input" value="${esc(ev.End || ev.Start)}"></div>
        <div class="full"><label class="check"><input type="checkbox" id="ce-all" ${ev.AllDay !== false ? 'checked' : ''}> All day</label></div>
        <div><label class="lbl" for="ce-st">Start time</label><input type="time" id="ce-st" class="cell-input" value="${esc(ev.StartTime || '')}"></div>
        <div><label class="lbl" for="ce-et">End time</label><input type="time" id="ce-et" class="cell-input" value="${esc(ev.EndTime || '')}"></div>
        <div><label class="lbl" for="ce-type">Type</label><select id="ce-type" class="cell-input">${options(Object.entries(CAL_TYPES).map(([k, v]) => ({ value: k, label: v.label })), typeOf(ev))}</select></div>
        <div><label class="lbl" for="ce-color">Colour</label><input type="color" id="ce-color" class="cell-input color-in" value="${esc(colorOf(ev))}"></div>
        <div class="full"><label class="check"><input type="checkbox" id="ce-hol" ${isHolidayEv(ev) ? 'checked' : ''}> Holiday: no school (attendance lists skip this day)</label></div>
        <div class="full"><label class="lbl" for="ce-notes">Notes</label><textarea id="ce-notes" class="cell-input" rows="3">${esc(ev.Notes || '')}</textarea></div></div>`,
      footer: [
        ...(isNew ? [] : [{ label: 'Delete', kind: 'danger', onClick: async () => {
          const ok = await confirmDialog(`Delete <b>${esc(ev.Title)}</b> from the calendar?`, { danger: true, okLabel: 'Delete' });
          if (!ok) return false;
          await removeDoc('calendar', ev.EventID || ev._id);
          logActivity('calendar.delete', `Deleted calendar event ${ev.Title}`);
          toast('Event deleted.', 'success');
        } }]),
        { label: 'Cancel' },
        {
          label: 'Save event', kind: 'primary',
          onClick: async (a) => {
            const r = a.el;
            const title = $('#ce-title', r).value.trim();
            const start = $('#ce-start', r).value, end = $('#ce-end', r).value || start;
            const all = $('#ce-all', r).checked;
            const st = $('#ce-st', r).value, et = $('#ce-et', r).value;
            if (!title) { toast('Enter a title.', 'error'); return false; }
            if (!start) { toast('Choose the start day.', 'error'); return false; }
            if (end < start) { toast('The end day is before the start day.', 'error'); return false; }
            if (!all && end === start && st && et && et <= st) { toast('The end time must be after the start time.', 'error'); return false; }
            const type = $('#ce-type', r).value;
            const color = $('#ce-color', r).value;
            const EventID = ev.EventID || ev._id || newId(title, start);
            await saveDoc('calendar', EventID, { EventID, Title: title, Start: start, End: end, AllDay: all, StartTime: all ? '' : st, EndTime: all ? '' : et, Type: type, Color: color.toLowerCase() === CAL_TYPES[type].color ? '' : color, Notes: $('#ce-notes', r).value.trim(), Holiday: $('#ce-hol', r).checked });
            logActivity('calendar.save', `${isNew ? 'Added' : 'Changed'} calendar event ${title} (${fmtRange(start, end)})`);
            toast('Event saved.', 'success');
          }
        }
      ],
      onOpen: (a) => {
        const r = a.el;
        const sync = () => { const off = $('#ce-all', r).checked; $('#ce-st', r).disabled = off; $('#ce-et', r).disabled = off; };
        $('#ce-all', r).addEventListener('change', sync); sync();
        $('#ce-start', r).addEventListener('change', () => { if ($('#ce-end', r).value < $('#ce-start', r).value) $('#ce-end', r).value = $('#ce-start', r).value; });
        $('#ce-type', r).addEventListener('change', () => { const t = $('#ce-type', r).value; $('#ce-color', r).value = CAL_TYPES[t].color; $('#ce-hol', r).checked = t === 'holiday'; });
      }
    });
    return m;
  }

  async function loadDraft() {
    requireAdmin();
    let mod;
    try { mod = await import('./sample-data.js'); } catch (err) { toast('sample-data.js was not found next to index.html.', 'error'); return; }
    const list = (mod.SAMPLE && mod.SAMPLE.calendar_events) || [];
    if (!list.length) { toast('The draft calendar is not in sample-data.js.', 'error'); return; }
    const ok = await confirmDialog(`Load the <b>${list.length}</b> events of the draft 2026/27 school calendar? They were typed from the calendar PDF, so please check the dates. Events with the same ID are replaced.`, { okLabel: 'Load calendar' });
    if (!ok) return;
    await runBatch(list.map((d) => ({ type: 'set', col: COL.calendar, id: d.EventID, data: { ...d } })));
    logActivity('calendar.load', `Loaded ${list.length} draft calendar events`);
    toast(`${list.length} events loaded.`, 'success');
  }

  /* ---- import ---- */

  function openImport() {
    requireAdmin();
    let found = [];
    const m = openModal({
      title: 'Import events from CSV or ICS', wide: true,
      body: `<p class="muted small">Use a .csv file (columns: Title, Start, End, Start Time, End Time, Type, Colour, Holiday, Notes; only Title and Start are needed; dates as 2026-12-09 or 09/12/2026) or an .ics file exported from Google Calendar, Outlook or Apple Calendar.</p>
        <div class="form-grid"><div class="full"><label class="lbl" for="ci-file">File</label><input type="file" id="ci-file" accept=".csv,.ics,.txt,text/csv,text/calendar"></div>
        <div class="full"><label class="check"><input type="radio" name="ci-mode" value="add" checked> Add to the existing events (same title and date replaces the old one)</label>
          <label class="check"><input type="radio" name="ci-mode" value="replace"> Replace every existing event with this file</label></div>
        <div class="full note" id="ci-prev">Choose a file to preview it.</div></div>`,
      footer: [{ label: 'Cancel' }, {
        label: 'Import', kind: 'primary',
        onClick: async (a) => {
          if (!found.length) { toast('Choose a file with events first.', 'error'); return false; }
          const replace = $('input[name="ci-mode"]:checked', a.el).value === 'replace';
          const seen = new Map();
          const ops = [];
          const keep = new Set();
          found.forEach((e) => {
            let id = `${slug(e.Title).toLowerCase().slice(0, 40)}-${e.Start}`;
            const n = seen.get(id) || 0; seen.set(id, n + 1);
            if (n) id += `-${n + 1}`;
            keep.add(id);
            ops.push({ type: 'set', col: COL.calendar, id, data: { EventID: id, ...e, Color: e.Color || '' } });
          });
          if (replace) S.calendar.forEach((e) => { if (!keep.has(e._id)) ops.push({ type: 'delete', col: COL.calendar, id: e._id }); });
          await runBatch(ops);
          logActivity('calendar.import', `Imported ${found.length} calendar event(s)${replace ? ' (replaced all)' : ''}`);
          toast(`${found.length} event(s) imported.`, 'success');
        }
      }],
      onOpen: (a) => {
        $('#ci-file', a.el).addEventListener('change', async (ev) => {
          const f = ev.target.files && ev.target.files[0];
          if (!f) return;
          const text = await f.text();
          const res = /\.ics$/i.test(f.name) || /BEGIN:VCALENDAR/i.test(text.slice(0, 200)) ? eventsFromIcs(text) : eventsFromCsv(text);
          found = res.events;
          $('#ci-prev', a.el).innerHTML = found.length
            ? `<b>${found.length}</b> event(s) found. ${esc(res.note)}<ul class="plain">${found.slice(0, 6).map((e) => `<li>${esc(fmtRange(e.Start, e.End))}: ${esc(e.Title)} <span class="muted">(${esc(CAL_TYPES[e.Type].label)})</span></li>`).join('')}${found.length > 6 ? `<li class="muted">and ${found.length - 6} more</li>` : ''}</ul>`
            : `No events could be read. ${esc(res.note)}`;
        });
      }
    });
    return m;
  }

  /* ---- export ---- */

  function exportCsv() {
    const rows = S.calendar.slice().sort((a, b) => String(a.Start).localeCompare(String(b.Start))).map((e) => [e.Title, e.Start, e.End || e.Start, e.StartTime || '', e.EndTime || '', typeOf(e), colorOf(e), isHolidayEv(e) ? 'true' : 'false', e.Notes || '']);
    download(`iism-calendar-${api.today()}.csv`, api.toCsv(['Title', 'Start', 'End', 'Start Time', 'End Time', 'Type', 'Colour', 'Holiday', 'Notes'], rows));
    logActivity('calendar.export', 'Exported the calendar as CSV');
  }

  function exportIcs() {
    const esc2 = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    const dt = (iso, time) => iso.replace(/-/g, '') + (time ? 'T' + time.replace(':', '') + '00' : '');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
    const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//IISM Academic Manager//Calendar//EN', 'CALSCALE:GREGORIAN'];
    S.calendar.slice().sort((a, b) => String(a.Start).localeCompare(String(b.Start))).forEach((e) => {
      const timed = e.AllDay === false && e.StartTime;
      out.push('BEGIN:VEVENT', `UID:${(e.EventID || e._id)}@iism-academic-manager`, `DTSTAMP:${stamp}`, `SUMMARY:${esc2(e.Title)}`);
      if (timed) { out.push(`DTSTART:${dt(e.Start, e.StartTime)}`, `DTEND:${dt(e.End || e.Start, e.EndTime || e.StartTime)}`); }
      else { out.push(`DTSTART;VALUE=DATE:${dt(e.Start)}`, `DTEND;VALUE=DATE:${dt(isoOf(addDays(parseIso(e.End || e.Start), 1)))}`); }
      if (e.Notes) out.push(`DESCRIPTION:${esc2(e.Notes)}`);
      out.push(`CATEGORIES:${esc2(CAL_TYPES[typeOf(e)].label)}`, 'END:VEVENT');
    });
    out.push('END:VCALENDAR');
    download(`iism-calendar-${api.today()}.ics`, out.join('\r\n'), 'text/calendar;charset=utf-8');
    logActivity('calendar.export', 'Exported the calendar as ICS');
  }

  function printCal() {
    const head = sheetBrandHead(`<div class="att-title">ACADEMIC CALENDAR</div><div class="att-month">${esc(label())}</div>`);
    let html;
    if (C.view === 'year') {
      const s = yearStart();
      html = `<section class="sheet cal-sheet">${head}${body(true)}${legendPrint()}</section><section class="sheet cal-sheet">${head}<h3 class="cal-print-h">Events, ${esc(label())}</h3><div class="cal-list-cols">${listHtml(evs(), isoOf(s), isoOf(new Date(s.getFullYear() + 1, s.getMonth(), 0)))}</div></section>`;
    } else html = `<section class="sheet cal-sheet">${head}${body(true)}${legendPrint()}</section>`;
    logActivity('calendar.print', `Printed the calendar (${C.view}, ${label()})`);
    printHtml(html, { orientation: 'landscape' });
  }

  async function exportPng() {
    const W = 2400, H = 1697;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    g.textBaseline = 'alphabetic';
    const fit = (t, w) => { let s = String(t); if (g.measureText(s).width <= w) return s; while (s.length > 1 && g.measureText(s + '...').width > w) s = s.slice(0, -1); return s + '...'; };
    const b = brand();
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = b.logo; });
      const k = Math.min(150 / img.width, 150 / img.height);
      g.drawImage(img, 40, 30, img.width * k, img.height * k);
    } catch (err) { /* logo is optional in the picture */ }
    g.fillStyle = '#000'; g.textAlign = 'center';
    g.font = '700 46px Arial'; g.fillText(b.name.replace(/\s*\(.*$/, ''), W / 2, 80);
    g.font = '400 34px Arial'; g.fillText((b.name.match(/\(.*\)/) || [''])[0], W / 2, 124);
    g.font = '700 40px Arial'; g.fillText(`Academic Calendar - ${label()}`, W / 2, 180);
    g.textAlign = 'left';
    const list = evs();
    const top = 215, bottom = H - 90, left = 40, right = W - 40;
    const chipTxt = (e) => (e.AllDay === false && e.StartTime ? e.StartTime + ' ' : '') + e.Title;
    if (C.view === 'month') {
      const d = parseIso(C.anchor), y = d.getFullYear(), m = d.getMonth();
      const first = new Date(y, m, 1), start = addDays(first, -dowMon(first));
      const weeks = Math.ceil((dowMon(first) + daysInMonth(y, m)) / 7);
      const cw = (right - left) / 7, hh = 44, ch = (bottom - top - hh) / weeks;
      g.font = '700 26px Arial';
      DOW3.forEach((n, i) => { g.fillStyle = '#0f5f5a'; g.fillRect(left + i * cw, top, cw, hh); g.fillStyle = '#fff'; g.textAlign = 'center'; g.fillText(n, left + i * cw + cw / 2, top + 31); });
      g.textAlign = 'left';
      for (let i = 0; i < weeks * 7; i++) {
        const dd = addDays(start, i), k = isoOf(dd), x = left + (i % 7) * cw, yy = top + hh + Math.floor(i / 7) * ch;
        const on = evsOn(k, list);
        g.fillStyle = on.some(isHolidayEv) ? '#fff7b3' : dowMon(dd) >= 5 ? '#f3f5f5' : '#fff';
        g.fillRect(x, yy, cw, ch);
        g.strokeStyle = '#666'; g.lineWidth = 1.5; g.strokeRect(x, yy, cw, ch);
        g.fillStyle = dd.getMonth() === m ? '#000' : '#999'; g.font = '700 26px Arial'; g.fillText(String(dd.getDate()), x + 8, yy + 30);
        const slots = Math.max(1, Math.floor((ch - 40) / 30));
        on.slice(0, slots).forEach((e, j) => {
          const bg = colorOf(e);
          g.fillStyle = bg; g.fillRect(x + 6, yy + 40 + j * 30, cw - 12, 27);
          g.fillStyle = inkOn(bg); g.font = '400 20px Arial'; g.fillText(fit(chipTxt(e), cw - 24), x + 12, yy + 61 + j * 30);
        });
        if (on.length > slots) { g.fillStyle = '#444'; g.font = '400 18px Arial'; g.fillText(`+${on.length - slots} more`, x + cw - 100, yy + 28); }
      }
    } else if (C.view === 'week') {
      const a = monday(C.anchor), cw = (right - left) / 7;
      for (let i = 0; i < 7; i++) {
        const dd = addDays(a, i), k = isoOf(dd), x = left + i * cw, on = evsOn(k, list);
        g.fillStyle = '#0f5f5a'; g.fillRect(x, top, cw, 50);
        g.fillStyle = '#fff'; g.font = '700 26px Arial'; g.textAlign = 'center'; g.fillText(`${DOW3[i]} ${dd.getDate()} ${MONTHS[dd.getMonth()].slice(0, 3)}`, x + cw / 2, top + 34); g.textAlign = 'left';
        g.fillStyle = on.some(isHolidayEv) ? '#fff7b3' : i >= 5 ? '#f3f5f5' : '#fff';
        g.fillRect(x, top + 50, cw, bottom - top - 50); g.strokeStyle = '#666'; g.strokeRect(x, top, cw, bottom - top);
        let yy = top + 62;
        on.forEach((e) => {
          if (yy > bottom - 80) return;
          const bg = colorOf(e);
          g.fillStyle = bg; g.fillRect(x + 8, yy, cw - 16, 76);
          g.fillStyle = inkOn(bg); g.font = '700 22px Arial'; g.fillText(fit(e.Title, cw - 36), x + 16, yy + 30);
          g.font = '400 19px Arial'; g.fillText(fit(timeLabel(e) || 'All day', cw - 36), x + 16, yy + 58);
          yy += 86;
        });
      }
    } else {
      const s = yearStart(), cols = 4, rows = 3, gw = (right - left) / cols, gh = (bottom - top) / rows;
      for (let i = 0; i < 12; i++) {
        const mm = new Date(s.getFullYear(), s.getMonth() + i, 1), y = mm.getFullYear(), m = mm.getMonth();
        const x = left + (i % cols) * gw + 14, yy = top + Math.floor(i / cols) * gh, w = gw - 28;
        g.fillStyle = '#0f5f5a'; g.fillRect(x, yy, w, 36);
        g.fillStyle = '#fff'; g.font = '700 24px Arial'; g.textAlign = 'center'; g.fillText(`${MONTHS[m]} ${y}`, x + w / 2, yy + 26);
        const cw = w / 7, rh = (gh - 60) / 7;
        g.fillStyle = '#333'; g.font = '700 18px Arial';
        DOW1.forEach((n, j) => g.fillText(n, x + j * cw + cw / 2, yy + 56));
        const f0 = dowMon(new Date(y, m, 1));
        for (let d = 1; d <= daysInMonth(y, m); d++) {
          const idx = f0 + d - 1, cx = x + (idx % 7) * cw, cy = yy + 64 + (Math.floor(idx / 7)) * rh;
          const k = `${y}-${pad2(m + 1)}-${pad2(d)}`, on = evsOn(k, list), top2 = on.find(isHolidayEv) || on[0];
          if (top2) { g.fillStyle = colorOf(top2); g.fillRect(cx + 2, cy, cw - 4, rh - 3); g.fillStyle = inkOn(colorOf(top2)); } else g.fillStyle = idx % 7 >= 5 ? '#999' : '#000';
          g.font = '400 20px Arial'; g.fillText(String(d), cx + cw / 2, cy + rh / 2 + 6);
        }
        g.textAlign = 'left';
      }
    }
    g.textAlign = 'left';
    let lx = 40;
    g.font = '400 22px Arial';
    Object.values(CAL_TYPES).forEach((t) => {
      g.fillStyle = t.color; g.fillRect(lx, H - 62, 30, 30); g.strokeStyle = '#666'; g.lineWidth = 1; g.strokeRect(lx, H - 62, 30, 30);
      g.fillStyle = '#000'; g.fillText(t.label, lx + 40, H - 39);
      lx += 40 + g.measureText(t.label).width + 40;
    });
    cv.toBlob((blob) => {
      if (!blob) { toast('The picture could not be made.', 'error'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `iism-calendar-${C.view}-${C.anchor}.png`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      logActivity('calendar.export', `Saved the calendar (${C.view}) as an image`);
    }, 'image/png');
  }

  VIEWS.calendar = { build, refresh };
  void UI;
}

/* =====================================================================
   Activity log (admin): what each teacher and the admin did
   ===================================================================== */

function installActivity(api) {
  const { S, VIEWS, COL, store, $, $$, esc, options, toast, bindActions, download, natCompare, uniq, isAdmin, confirmDialog, runBatch, fullName, logActivity } = api;
  const L = { rows: [], loaded: false, loading: false, n: 100, actor: '', kind: '', q: '', err: '' };
  const KINDS = [['', 'Everything'], ['assignment', 'Subjects added or removed'], ['enrol', 'Students enrolled'], ['timetable', 'Timetable'], ['attendance', 'Attendance'], ['calendar', 'Calendar'], ['admin', 'Admin changes']];
  const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso) : `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

  async function load() {
    if (!isAdmin() || L.loading) return;
    L.loading = true; L.err = '';
    paint();
    try { L.rows = await store.recent(COL.activity, 'At', L.n); L.loaded = true; } catch (e) { L.err = e && e.code === 'permission-denied' ? 'The database rules refused this read. Publish the latest firestore.rules.' : 'The log could not be loaded: ' + (e && e.message ? e.message : e); }
    L.loading = false;
    paint();
  }

  function filtered() {
    return L.rows.filter((r) => (!L.actor || r.Actor === L.actor) && (!L.kind || String(r.Action).startsWith(L.kind)) && (!L.q || `${r.Summary} ${r.Actor} ${r.Action}`.toLowerCase().includes(L.q.toLowerCase())));
  }

  function build() {
    const root = $('#view-activity');
    root.innerHTML = `<div class="panel"><h2>Activity log</h2>
      <p class="muted small">A short note is saved each time a teacher or the admin changes something. To keep database reads low, the log is loaded only when you press Load, and only the newest entries up to the number you choose.</p>
      <div class="toolbar"><label class="lbl-inline" for="ac-n">Newest</label><select id="ac-n" class="cell-input">${options([50, 100, 300].map((n) => ({ value: n, label: `${n} entries` })), L.n)}</select>
        <button type="button" class="btn btn-primary" data-act="load">Load / refresh</button><span class="spacer"></span>
        <button type="button" class="btn" data-act="csv">Download CSV</button><button type="button" class="btn btn-danger-ghost" data-act="clear">Delete shown entries</button></div>
      <div id="ac-body"></div></div>`;
    root.addEventListener('change', (e) => {
      if (e.target.id === 'ac-n') L.n = Number(e.target.value);
      else if (e.target.id === 'ac-actor') { L.actor = e.target.value; paint(); }
      else if (e.target.id === 'ac-kind') { L.kind = e.target.value; paint(); }
    });
    root.addEventListener('input', (e) => { if (e.target.id === 'ac-q') { L.q = e.target.value; paintList(); } });
    bindActions(root, {
      load: () => load(),
      csv: () => { download(`iism-activity-${api.today()}.csv`, api.toCsv(['Time', 'Who', 'Action', 'Summary'], filtered().map((r) => [r.At, r.Actor, r.Action, r.Summary]))); },
      clear: async () => {
        const rows = filtered();
        if (!rows.length) { toast('Nothing to delete.', 'info'); return; }
        const ok = await confirmDialog(`Delete the <b>${rows.length}</b> log entries currently shown? This cannot be undone.`, { danger: true, okLabel: 'Delete entries' });
        if (!ok) return;
        await runBatch(rows.map((r) => ({ type: 'delete', col: COL.activity, id: r._id })));
        L.rows = L.rows.filter((r) => !rows.includes(r));
        paint();
        toast('Entries deleted.', 'success');
      }
    });
  }

  function paintList() {
    const box = $('#ac-list');
    if (!box) return;
    const rows = filtered();
    box.innerHTML = `<table class="data"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>What</th></tr></thead><tbody>${rows.map((r) => `<tr><td class="nowrap">${esc(when(r.At))}</td><td><b>${esc(r.Actor)}</b>${r.Role === 'teacher' ? ` <small class="muted">${esc(fullName(r.Actor))}</small>` : ''}</td><td><span class="chip">${esc(r.Action)}</span></td><td>${esc(r.Summary)}${r.TeacherCode && r.TeacherCode !== r.Actor ? ` <small class="muted">for ${esc(r.TeacherCode)}</small>` : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No entries match.</td></tr>'}</tbody></table>`;
  }

  function paint() {
    const body = $('#ac-body');
    if (!body) return;
    if (L.err) { body.innerHTML = `<p class="text-bad">${esc(L.err)}</p>`; return; }
    if (L.loading) { body.innerHTML = '<p class="muted">Loading...</p>'; return; }
    if (!L.loaded) { body.innerHTML = '<p class="empty">Press Load to read the newest log entries.</p>'; return; }
    const actors = uniq(L.rows.map((r) => r.Actor)).sort(natCompare);
    const sum = actors.map((a) => {
      const mine = L.rows.filter((r) => r.Actor === a);
      const by = (k) => mine.filter((r) => String(r.Action).startsWith(k)).length;
      return { a, n: mine.length, last: mine[0] ? mine[0].At : '', asg: by('assignment'), enrol: by('enrol'), tt: by('timetable'), att: by('attendance'), other: mine.length - by('assignment') - by('enrol') - by('timetable') - by('attendance') };
    }).sort((x, y) => y.n - x.n);
    body.innerHTML = `<h3 class="tt-h3">Summary by person <span class="muted small">(${L.rows.length} newest entries, ${when(L.rows.length ? L.rows[L.rows.length - 1].At : '')} onward)</span></h3>
      <div class="table-wrap"><table class="data"><thead><tr><th>Who</th><th class="num">Actions</th><th class="num">Subjects</th><th class="num">Enrolments</th><th class="num">Timetable</th><th class="num">Attendance</th><th class="num">Other</th><th>Last active</th></tr></thead><tbody>${sum.map((r) => `<tr><td><b>${esc(r.a)}</b> <small class="muted">${r.a === 'Admin' ? '' : esc(fullName(r.a))}</small></td><td class="num">${r.n}</td><td class="num">${r.asg}</td><td class="num">${r.enrol}</td><td class="num">${r.tt}</td><td class="num">${r.att}</td><td class="num">${r.other}</td><td class="nowrap">${esc(when(r.last))}</td></tr>`).join('') || '<tr><td colspan="8" class="empty">No activity recorded yet.</td></tr>'}</tbody></table></div>
      <h3 class="tt-h3">Details</h3>
      <div class="toolbar"><select id="ac-actor" class="cell-input" aria-label="Person">${options(actors, L.actor, { blank: 'Everyone' })}</select>
        <select id="ac-kind" class="cell-input" aria-label="Kind">${options(KINDS.map(([v, l]) => ({ value: v, label: l })), L.kind)}</select>
        <input type="search" id="ac-q" class="cell-input grow" placeholder="Search the log" value="${esc(L.q)}"></div>
      <div class="table-wrap" id="ac-list"></div>`;
    paintList();
  }

  VIEWS.activity = { build, refresh: () => { if (isAdmin() && !L.loaded && !L.loading && !L.err) paint(); else if (!isAdmin()) { L.rows = []; L.loaded = false; } } };
  void S; void $$; void logActivity;
}

/* =====================================================================
   AI assistant (admin only) - Firebase AI Logic + Gemini
   The model never sees the whole database. It can only call the small
   look-up functions below, and each returns at most AI_MAX_ROWS_PER_ANSWER rows
   from data already loaded in the app (the only extra database read is the
   activity log, fetched with limit()).
   ===================================================================== */

function installAssistant(api) {
  const { S, COL, store, $, esc, isAdmin, ctx, fullName, subjectName, natCompare, uniq, IS_CONFIGURED, toast } = api;
  let box = null, session = null, sdk = null, busy = false;

  const dayKey = () => `iism.ai.${new Date().toISOString().slice(0, 10)}`;
  const used = () => Number(localStorage.getItem(dayKey()) || 0);
  const bump = () => { try { localStorage.setItem(dayKey(), String(used() + 1)); } catch (e) { /* ignored */ } };
  const cap = (rows, extra = {}) => ({ total: rows.length, shown: Math.min(rows.length, AI_MAX_ROWS_PER_ANSWER), rows: rows.slice(0, AI_MAX_ROWS_PER_ANSWER), ...extra });
  const stu = (s) => ({ id: s.StudentID, name: s.Name, class: s.Class, grade: s.Grade, ie: !!s.IntensiveEnglish });
  const lc = (v) => String(v == null ? '' : v).toLowerCase();

  const TOOLS = {
    school_summary: () => {
      const byGrade = {};
      S.students.forEach((s) => { byGrade[s.Grade] = (byGrade[s.Grade] || 0) + 1; });
      const ev = Object.values(ctx().evals || {});
      return { students: S.students.length, studentsByGrade: byGrade, staff: S.staff.length, classes: S.classes.length, subjects: S.subjects.length, teachingAssignments: S.assignments.length, exams: S.exams.length, calendarEvents: S.calendar.length, studentsMissingRequiredSubjects: ev.filter((e) => e.issues && e.issues.missing).length, studentsWithExtraSubjects: ev.filter((e) => e.issues && e.issues.extra).length, studentsWithExceptions: ev.filter((e) => e.issues && e.issues.exception).length };
    },
    find_students: ({ name = '', grade = 0, class_id = '', subject = '', group = '' } = {}) => {
      let list = S.students;
      if (name) list = list.filter((s) => lc(s.Name).includes(lc(name)) || lc(s.StudentID) === lc(name));
      if (grade) list = list.filter((s) => Number(s.Grade) === Number(grade));
      if (class_id) list = list.filter((s) => lc(s.Class) === lc(class_id));
      if (subject) {
        const sub = S.subjects.find((x) => lc(x.SubjectID) === lc(subject) || lc(x.Name) === lc(subject));
        const sn = sub ? sub.Name : subject;
        list = list.filter((s) => (s.EnrolledSubjects || {})[sn] !== undefined && (!group || (s.EnrolledSubjects || {})[sn] === group));
      }
      return cap(list.sort((a, b) => natCompare(a.Name, b.Name)).map(stu));
    },
    student_detail: ({ student_id = '' } = {}) => {
      const s = S.students.find((x) => lc(x.StudentID) === lc(student_id) || lc(x.Name) === lc(student_id));
      if (!s) return { error: 'No such student.' };
      const e = (ctx().evals || {})[s.StudentID] || {};
      return { ...stu(s), stream: s.Stream, enrolledSubjects: s.EnrolledSubjects || {}, missing: (e.missing || []).map((m) => m.label), extra: e.extras || [], exception: !!s.ApprovedException, notes: s.SubjectOverrideNotes || '' };
    },
    enrolment_issues: ({ kind = 'missing', grade = 0 } = {}) => {
      const rows = S.students.filter((s) => (!grade || Number(s.Grade) === Number(grade))).map((s) => ({ s, e: (ctx().evals || {})[s.StudentID] || {} }))
        .filter(({ e }) => e.issues && (kind === 'extra' ? e.issues.extra : kind === 'exception' ? e.issues.exception : e.issues.missing))
        .map(({ s, e }) => ({ ...stu(s), missing: (e.missing || []).map((m) => m.label), extra: e.extras || [] }));
      return cap(rows, { kind });
    },
    teacher_workload: ({ teacher = '' } = {}) => {
      const t = S.staff.find((x) => lc(x.TeacherCode) === lc(teacher) || lc(x.Name).includes(lc(teacher)));
      if (!t) return { error: 'No such teacher.' };
      const asg = S.assignments.filter((a) => a.TeacherCode === t.TeacherCode).map((a) => ({ subject: subjectName(a.SubjectID), grade: a.Grade, class: a.Class || '', group: a.Group || '', venue: a.Venue || '', students: api.ctx && api.assignmentStudentCount ? api.assignmentStudentCount(a) : undefined }));
      const slots = S.timetable.filter((x) => x.TeacherCode === t.TeacherCode && (x.Entries || []).length).length;
      return { code: t.TeacherCode, name: t.Name, role: t.Role, assignments: asg.slice(0, AI_MAX_ROWS_PER_ANSWER), assignmentCount: asg.length, timetableSlotsFilled: slots };
    },
    list_assignments: ({ subject = '', grade = 0, teacher = '' } = {}) => {
      let list = S.assignments;
      if (subject) list = list.filter((a) => lc(a.SubjectID) === lc(subject) || lc(subjectName(a.SubjectID)).includes(lc(subject)));
      if (grade) list = list.filter((a) => Number(a.Grade) === Number(grade));
      if (teacher) list = list.filter((a) => lc(a.TeacherCode) === lc(teacher));
      return cap(list.map((a) => ({ teacher: a.TeacherCode, subject: subjectName(a.SubjectID), grade: a.Grade, class: a.Class || '', group: a.Group || '', venue: a.Venue || '' })));
    },
    exam_schedule: ({ grade = 0, subject = '', date = '' } = {}) => {
      let list = S.exams;
      if (grade) list = list.filter((x) => Number(x.Grade) === Number(grade));
      if (subject) list = list.filter((x) => lc(x.SubjectID) === lc(subject) || lc(subjectName(x.SubjectID)).includes(lc(subject)));
      if (date) list = list.filter((x) => x.Date === date);
      return cap(list.slice().sort((a, b) => String(a.Date).localeCompare(String(b.Date)) || String(a.StartTime).localeCompare(String(b.StartTime))).map((x) => ({ subject: subjectName(x.SubjectID), paper: x.PaperName, grade: x.Grade, date: x.Date, start: x.StartTime, end: x.EndTime, venue: x.VenueID, invigilators: (x.InvigilatorTeacherCodes || []).join(', '), students: (x.AssignedStudentIDs || []).length })));
    },
    calendar_events: ({ from = '', to = '' } = {}) => {
      let list = S.calendar;
      if (from) list = list.filter((e) => (e.End || e.Start) >= from);
      if (to) list = list.filter((e) => e.Start <= to);
      return cap(list.slice().sort((a, b) => String(a.Start).localeCompare(String(b.Start))).map((e) => ({ title: e.Title, start: e.Start, end: e.End || e.Start, type: e.Type, holiday: isHolidayEv(e) })));
    },
    recent_activity: async ({ actor = '', max = 30 } = {}) => {
      const n = Math.max(1, Math.min(Number(max) || 30, AI_FIRESTORE_LIMIT));
      const rows = await store.recent(COL.activity, 'At', n);
      return cap(rows.filter((r) => !actor || lc(r.Actor) === lc(actor)).map((r) => ({ at: r.At, who: r.Actor, action: r.Action, summary: r.Summary })));
    }
  };

  function declarations(S2) {
    const { Schema } = sdk;
    const str = (d) => Schema.string({ description: d });
    const num = (d) => Schema.integer({ description: d });
    const obj = (props, optional) => Schema.object({ properties: props, optionalProperties: optional || Object.keys(props) });
    return [{
      functionDeclarations: [
        { name: 'school_summary', description: 'Counts of students, staff, classes, subjects, assignments, exams and calendar events, plus enrolment health totals.' },
        { name: 'find_students', description: 'Find students by name or ID, grade, class, subject and group. Returns a total and at most 40 rows.', parameters: obj({ name: str('Part of the name or the exact StudentID'), grade: num('Grade 7 to 11'), class_id: str('Class such as 10F'), subject: str('Subject name or ID such as Mathematics or MAT'), group: str('Group code such as 01') }) },
        { name: 'student_detail', description: 'Everything about one student: subjects, missing and extra subjects, exception.', parameters: obj({ student_id: str('StudentID or exact name') }, []) },
        { name: 'enrolment_issues', description: 'Students missing required subjects, taking extra subjects, or with approved exceptions.', parameters: obj({ kind: str('missing, extra or exception'), grade: num('Grade 7 to 11') }) },
        { name: 'teacher_workload', description: 'Subjects, classes, groups and timetable usage of one teacher.', parameters: obj({ teacher: str('TeacherCode or part of the name') }, []) },
        { name: 'list_assignments', description: 'Teaching assignments filtered by subject, grade or teacher.', parameters: obj({ subject: str('Subject name or ID'), grade: num('Grade 7 to 11'), teacher: str('TeacherCode') }) },
        { name: 'exam_schedule', description: 'Exam papers filtered by grade, subject or date (YYYY-MM-DD).', parameters: obj({ grade: num('Grade 7 to 11'), subject: str('Subject name or ID'), date: str('YYYY-MM-DD') }) },
        { name: 'calendar_events', description: 'School calendar events between two dates (YYYY-MM-DD).', parameters: obj({ from: str('First day'), to: str('Last day') }) },
        { name: 'recent_activity', description: 'The newest entries of the activity log (what teachers and the admin did).', parameters: obj({ actor: str('TeacherCode or Admin'), max: num('How many entries, up to 100') }) }
      ]
    }];
    void S2;
  }

  const SYSTEM = `You are the data assistant of the IISM Academic Manager, a school management app for International Islamic School Malaysia (Secondary). Answer only from the look-up functions. Never invent students, teachers or numbers. Use short answers, use plain text without markdown tables, and say when a result was cut off at 40 rows so the admin can narrow the question. Today is ${new Date().toISOString().slice(0, 10)}. Student names and IDs are school records: share them only with the admin who asks.`;

  async function ensureSession() {
    if (session) return session;
    sdk = await import(AI_SDK);
    const ai = sdk.getAI(app, { backend: new sdk.GoogleAIBackend() });
    const model = sdk.getGenerativeModel(ai, { model: AI_MODEL, systemInstruction: SYSTEM, tools: declarations(), generationConfig: { maxOutputTokens: AI_MAX_OUTPUT_TOKENS, temperature: 0.2 } });
    session = model.startChat();
    return session;
  }

  function addMsg(who, text) {
    const list = $('#ai-msgs', box);
    const d = document.createElement('div');
    d.className = `ai-msg ai-${who}`;
    d.textContent = text;
    list.appendChild(d);
    list.scrollTop = list.scrollHeight;
    return d;
  }

  async function ask(text) {
    if (busy) return;
    if (!IS_CONFIGURED) { addMsg('bot', 'The assistant needs the real Firebase connection. It is switched off in demo mode.'); return; }
    if (used() >= AI_MAX_MESSAGES_PER_DAY) { addMsg('bot', `The daily limit of ${AI_MAX_MESSAGES_PER_DAY} questions on this device is used up. Raise AI_MAX_MESSAGES_PER_DAY in features.js if you need more.`); return; }
    busy = true;
    addMsg('me', text);
    const wait = addMsg('bot', 'Thinking...');
    $('#ai-send', box).disabled = true;
    try {
      const chat = await ensureSession();
      bump();
      let res = await chat.sendMessage(text);
      for (let round = 0; round < AI_MAX_TOOL_ROUNDS; round++) {
        const calls = res.response.functionCalls ? res.response.functionCalls() : [];
        if (!calls || !calls.length) break;
        const parts = [];
        for (const c of calls) {
          let out;
          try { out = TOOLS[c.name] ? await TOOLS[c.name](c.args || {}) : { error: 'Unknown function.' }; } catch (e) { out = { error: String(e && e.message ? e.message : e) }; }
          parts.push({ functionResponse: { name: c.name, response: { result: out } } });
        }
        res = await chat.sendMessage(parts);
      }
      wait.textContent = res.response.text() || 'I could not find an answer to that.';
      $('#ai-msgs', box).scrollTop = 1e9;
    } catch (e) {
      session = null;
      const msg = String(e && e.message ? e.message : e);
      wait.textContent = /quota|429|rate/i.test(msg) ? 'The AI quota is used up for now. Try again later or check the Firebase AI Logic quota.' :
        /permission|403|API has not been used|disabled|not enabled/i.test(msg) ? 'Firebase AI Logic is not switched on for this project. Open the Firebase console, go to AI Logic and press Get started, then try again.' :
        /not found|404|deprecated/i.test(msg) ? `The model ${AI_MODEL} was not accepted. Change AI_MODEL at the top of features.js to a model listed in the Firebase AI Logic documentation.` :
        'The assistant could not answer: ' + msg.slice(0, 200);
    }
    busy = false;
    $('#ai-send', box).disabled = false;
  }

  function mount() {
    if (box) return;
    box = document.createElement('div');
    box.id = 'ai-box';
    box.className = 'ai-box';
    box.innerHTML = `<button type="button" class="ai-fab" id="ai-fab" aria-expanded="false" aria-controls="ai-panel">Ask AI</button>
      <div class="ai-panel" id="ai-panel" hidden role="dialog" aria-label="AI assistant">
        <div class="ai-head"><b>AI assistant</b><span class="muted small">admin only</span><button type="button" class="icon-btn" id="ai-x" aria-label="Close">&times;</button></div>
        <div class="ai-msgs" id="ai-msgs" aria-live="polite"></div>
        <div class="ai-chips">${['Summarise the school', 'Who is missing required subjects?', 'What did teachers do this week?', 'Exams in the next 14 days'].map((q) => `<button type="button" class="chip ai-q">${esc(q)}</button>`).join('')}</div>
        <form class="ai-form" id="ai-form"><input id="ai-in" class="cell-input" placeholder="Ask about students, teachers, exams..." autocomplete="off" maxlength="400"><button type="submit" class="btn btn-primary" id="ai-send">Send</button></form>
        <div class="ai-note muted small">Answers come from the data loaded in the app, at most ${AI_MAX_ROWS_PER_ANSWER} rows per look-up. Check important facts. ${AI_MAX_MESSAGES_PER_DAY} questions a day on this device.</div>
      </div>`;
    document.body.appendChild(box);
    const panel = $('#ai-panel', box), fab = $('#ai-fab', box);
    const toggle = (open) => { panel.hidden = !open; fab.setAttribute('aria-expanded', String(open)); if (open) { if (!$('#ai-msgs', box).children.length) addMsg('bot', IS_CONFIGURED ? 'Ask me about students, subject assignments, exams, the calendar or what teachers have done. I read only the data already in the app.' : 'The assistant is switched off in demo mode because it needs the Firebase connection.'); $('#ai-in', box).focus(); } };
    fab.addEventListener('click', () => toggle(panel.hidden));
    $('#ai-x', box).addEventListener('click', () => toggle(false));
    $('#ai-form', box).addEventListener('submit', (e) => { e.preventDefault(); const i = $('#ai-in', box); const t = i.value.trim(); if (!t) return; i.value = ''; ask(t); });
    box.addEventListener('click', (e) => { const q = e.target.closest('.ai-q'); if (q) ask(q.textContent); });
  }

  const sync = () => {
    if (isAdmin()) mount();
    if (box) box.hidden = !isAdmin();
    if (box && !isAdmin()) session = null;
  };
  setInterval(sync, 1200);
  sync();
  void toast; void fullName; void uniq;
}
