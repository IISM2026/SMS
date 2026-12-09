/* =====================================================================
   IISM Academic Manager  -  app.js
   Vanilla JS (ES modules) + Firebase v12 modular Web SDK (Auth + Firestore)

   ┌───────────────────────── CONFIGURATION ─────────────────────────┐
   │  firebaseConfig and ADMIN_EMAIL are defined in firebase-config.js │
   │  (kept in its own file so other standalone tools can reuse the    │
   │  same database connection).  Edit them THERE, nowhere else.       │
   │  The admin e-mail must also be written in firestore.rules.        │
   └───────────────────────────────────────────────────────────────────┘
   ===================================================================== */

import {
  ADMIN_EMAIL, IS_CONFIGURED, db, auth, googleProvider, isAdminUser,
  collection, doc, setDoc, deleteDoc, writeBatch, onSnapshot,
  signInWithPopup, signOut, onAuthStateChanged
} from './firebase-config.js';

import {
  TEACHING_ROLES, STREAM, UPPER_STREAMS, normStream, DEFAULT_SUBJECTS, IE_SUBJECTS, IE_REMOVED,
  loose, docId, uniq, natCompare, isTeachingRole, normalizeClassId, gradeOfClass, sectionOfClass,
  defaultGroupFor, requirementsFor, evaluateStudent, missingLabel, autoAssignEnrolment,
  buildContext, teachersFor, computeWorkload, studentsInList,
  toMin, examsOverlap, matchStudentsForExam, findExamConflicts, conflictsForDraft,
  examsForStudent, examsForInvigilator, compareExams, fmtDate, fmtBirth,
  toCsv, enrolmentToString,
  subjectsOfferedToGrade, papersFor, hasNoPaper, NO_PAPER_SUBJECTS,
  TT_DAYS, TT_PERIOD_NUMBERS, periodInfo, slotDocId, entryFromAssignment, entryLabel, slotsOfTeacher,
  lessonsPerDay, timetableVenueClashes, compareTimetables, WHOLE_GRADE_GROUP, WHOLE_GRADE_SUBJECTS
} from './rules-engine.js';

import {
  signInWithRedirect, getRedirectResult
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js';

import {
  updateDoc, FieldPath, deleteField, getDocs, query, orderBy, limit
} from 'https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js';

import { parseWorkbook, buildImportPlan, assignmentDocId } from './importer.js';
import { installFeatures } from './features.js';

/* =====================================================================
   1. Tiny helpers
   ===================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const COL = {
  staff: 'staff', students: 'students', classes: 'classes', subjects: 'subjects',
  assignments: 'teaching_assignments', venues: 'venues', exams: 'exam_timetable', timetable: 'timetable', settings: 'settings',
  calendar: 'calendar_events', activity: 'activity_log'
};
/** Collections that are read on demand with limit() instead of a live listener (the activity log is admin-only). */
const NO_SYNC = new Set(['activity']);
const KEY_OF = Object.fromEntries(Object.entries(COL).map(([k, v]) => [v, k]));
const ID_FIELD = { staff: 'TeacherCode', students: 'StudentID', classes: 'ClassID', subjects: 'SubjectID', venues: 'VenueID', exams: 'ExamID', assignments: null, timetable: null, settings: null, calendar: 'EventID', activity: null };
const GRADES = [7, 8, 9, 10, 11];
const ROLE_RANK = ['PRINCIPAL', 'HEAD OF IISM AL', 'COORDINATOR', 'TEACHER', 'TEACHER AL'];

function debounce(fn, ms = 160) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function download(filename, text, mime = 'text/csv;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function slug(s) { return String(s ?? '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'file'; }
const today = () => new Date().toISOString().slice(0, 10);

function toast(msg, kind = 'info', ms = 4200) {
  const t = document.createElement('div');
  t.className = `toast toast-${kind}`;
  t.textContent = msg;
  $('#toast-root').appendChild(t);
  setTimeout(() => t.classList.add('toast-out'), ms);
  setTimeout(() => t.remove(), ms + 400);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Could not load ' + src));
    document.head.appendChild(s);
  });
}

/* ---------- Modals ---------- */

const modalStack = [];

function openModal({ title, body, wide = false, footer = [], onOpen, onClose }) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `
    <div class="modal ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><h2>${esc(title)}</h2><button type="button" class="icon-btn" data-close aria-label="Close">&times;</button></div>
      <div class="modal-body">${body}</div>
      <div class="modal-foot"></div>
    </div>`;
  $('#modal-root').appendChild(wrap);
  const api = {
    el: wrap,
    body: $('.modal-body', wrap),
    close() {
      wrap.remove();
      const i = modalStack.indexOf(api);
      if (i >= 0) modalStack.splice(i, 1);
      if (onClose) onClose();
    }
  };
  const foot = $('.modal-foot', wrap);
  footer.forEach((b) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn ' + (b.kind === 'primary' ? 'btn-primary' : b.kind === 'danger' ? 'btn-danger' : '');
    btn.textContent = b.label;
    if (b.id) btn.id = b.id;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = b.onClick ? await b.onClick(api) : undefined;
        if (r !== false) api.close();
      } catch (e) {
        console.error(e);
        if (!e || !e.handled) toast(e && e.message ? e.message : String(e), 'error');
      } finally { btn.disabled = false; }
    });
    foot.appendChild(btn);
  });
  $('[data-close]', wrap).addEventListener('click', () => api.close());
  modalStack.push(api);
  if (onOpen) onOpen(api);
  const first = $('input:not([readonly]):not([type=checkbox]), select, textarea, button.btn-primary', api.body);
  if (first) first.focus();
  return api;
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalStack.length) modalStack[modalStack.length - 1].close();
});

function confirmDialog(message, { okLabel = 'Confirm', danger = false, title = 'Please confirm' } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const m = openModal({
      title,
      body: `<p class="confirm-text">${message}</p>`,
      footer: [
        { label: 'Cancel', onClick: () => { done = true; resolve(false); } },
        { label: okLabel, kind: danger ? 'danger' : 'primary', onClick: () => { done = true; resolve(true); } }
      ],
      onClose: () => { if (!done) resolve(false); }
    });
    return m;
  });
}

/* ---------- Print ---------- */

/** orientation: 'landscape' makes the browser print dialog open on A4 landscape without the user changing it. */
function printHtml(html, { orientation = 'portrait' } = {}) {
  const root = $('#print-root');
  root.innerHTML = html;
  document.body.classList.add('printing');
  let pageStyle = null;
  if (orientation === 'landscape') {
    pageStyle = document.createElement('style');
    pageStyle.textContent = '@page { size: A4 landscape; margin: 8mm; }';
    document.head.appendChild(pageStyle);
  }
  const cleanup = () => { document.body.classList.remove('printing'); root.innerHTML = ''; if (pageStyle) pageStyle.remove(); window.removeEventListener('afterprint', cleanup); };
  window.addEventListener('afterprint', cleanup);
  setTimeout(() => window.print(), 60);
}

/* =====================================================================
   2. Data layer  (Firestore, or an in-memory demo store when
      firebase-config.js still holds the placeholder values)
   ===================================================================== */

function cleanValue(v) {
  if (Array.isArray(v)) return v.map(cleanValue);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = cleanValue(x);
    return o;
  }
  return v;
}
function cleanDoc(data) {
  const o = {};
  for (const [k, x] of Object.entries(data)) {
    if (k.startsWith('_') || x === undefined) continue;
    o[k] = cleanValue(x);
  }
  return o;
}

function makeFirestoreStore() {
  return {
    mode: 'firestore',
    subscribe(colName, cb, onErr) {
      return onSnapshot(collection(db, colName), (snap) => {
        cb(snap.docs.map((d) => ({ ...d.data(), _id: d.id })), snap.metadata.fromCache);
      }, onErr);
    },
    async set(colName, id, data) { await setDoc(doc(db, colName, id), cleanDoc(data)); },
    async merge(colName, id, data) {
      const d = cleanDoc(data);
      await setDoc(doc(db, colName, id), d, { mergeFields: Object.keys(d) });
    },
    async remove(colName, id) { await deleteDoc(doc(db, colName, id)); },
    /** Change ONLY the students' EnrolledSubjects entries for one subject (teacher enrolment). ops: [{id, sub, group|null}] */
    async enrol(ops, by, pass) {
      const SIZE = 200;
      for (let i = 0; i < ops.length; i += SIZE) {
        const b = writeBatch(db);
        ops.slice(i, i + SIZE).forEach((o) => {
          const extra = by ? ['EnrolBy', by, 'TeacherPass', pass] : [];
          b.update(doc(db, COL.students, o.id), new FieldPath('EnrolledSubjects', o.sub), o.group == null ? deleteField() : o.group, ...extra);
        });
        await b.commit();
      }
    },
    /** Newest documents first, never more than n (keeps reads low). */
    async recent(colName, field, n) {
      const snap = await getDocs(query(collection(db, colName), orderBy(field, 'desc'), limit(n)));
      return snap.docs.map((d) => ({ ...d.data(), _id: d.id }));
    },
    /** ops: [{type:'set'|'merge'|'delete', col, id, data}] - chunked into batches of 400 */
    async batch(ops, onProgress) {
      const SIZE = 400;
      for (let i = 0; i < ops.length; i += SIZE) {
        const b = writeBatch(db);
        ops.slice(i, i + SIZE).forEach((op) => {
          const ref = doc(db, op.col, op.id);
          if (op.type === 'delete') b.delete(ref);
          else if (op.type === 'merge') { const d = cleanDoc(op.data); b.set(ref, d, { mergeFields: Object.keys(d) }); }
          else b.set(ref, cleanDoc(op.data));
        });
        await b.commit();
        if (onProgress) onProgress(Math.min(i + SIZE, ops.length), ops.length);
      }
    }
  };
}

function makeMemoryStore() {
  const mem = {};
  const listeners = {};
  Object.values(COL).forEach((c) => { mem[c] = new Map(); listeners[c] = new Set(); });
  const notify = (c) => {
    const docs = [...mem[c].entries()].map(([id, d]) => ({ ...JSON.parse(JSON.stringify(d)), _id: id }));
    listeners[c].forEach((cb) => cb(docs, false));
  };
  const apply = (op) => {
    if (op.type === 'delete') mem[op.col].delete(op.id);
    else if (op.type === 'merge') mem[op.col].set(op.id, { ...(mem[op.col].get(op.id) || {}), ...cleanDoc(op.data) });
    else mem[op.col].set(op.id, cleanDoc(op.data));
  };
  return {
    mode: 'memory',
    subscribe(colName, cb) {
      listeners[colName].add(cb);
      queueMicrotask(() => notify(colName));
      return () => listeners[colName].delete(cb);
    },
    async set(c, id, data) { apply({ type: 'set', col: c, id, data }); notify(c); },
    async merge(c, id, data) { apply({ type: 'merge', col: c, id, data }); notify(c); },
    async remove(c, id) { apply({ type: 'delete', col: c, id }); notify(c); },
    async enrol(ops, by) {
      ops.forEach((o) => {
        const cur = mem[COL.students].get(o.id);
        if (!cur) return;
        const e = { ...(cur.EnrolledSubjects || {}) };
        if (o.group == null) delete e[o.sub]; else e[o.sub] = o.group;
        mem[COL.students].set(o.id, { ...cur, EnrolledSubjects: e, ...(by ? { EnrolBy: by } : {}) });
      });
      notify(COL.students);
    },
    async recent(c, field, n) {
      return [...mem[c].entries()].map(([id, d]) => ({ ...JSON.parse(JSON.stringify(d)), _id: id }))
        .sort((a, b) => String(b[field]).localeCompare(String(a[field]))).slice(0, n);
    },
    async batch(ops, onProgress) {
      const cols = new Set();
      ops.forEach((o) => { apply(o); cols.add(o.col); });
      cols.forEach(notify);
      if (onProgress) onProgress(ops.length, ops.length);
    }
  };
}

const store = IS_CONFIGURED ? makeFirestoreStore() : makeMemoryStore();

/* =====================================================================
   3. Application state + derived data
   ===================================================================== */

const S = { staff: [], students: [], classes: [], subjects: [], assignments: [], venues: [], exams: [], timetable: [], settings: [], calendar: [], activity: [] };

const UI = {
  tab: 'home',
  pendingTab: null,
  user: null,
  savedTeacher: null,
  teacher: null,        // { code, pass } after a teacher signs in with their passcode
  admin: false,
  demoAdmin: false,
  loaded: new Set(),
  built: new Set(),
  stale: new Set(),
  editing: {},          // viewKey -> row id currently edited inline
  selected: new Set(),  // selected student IDs
  f: {                  // persistent filters
    students: { q: '', cls: '', grade: '', stream: '', subject: '', group: '', status: '', sort: 'class', page: 1, show: false, view: '' },
    teachers: { q: '', sort: 'code', show: false, view: 'cards' },
    mysubjects: { grade: '', subject: '', mode: 'class', group: '' },
    staff: { q: '', role: '' },
    assignments: { q: '', teacher: '', subject: '', grade: '' },
    exams: { q: '', grade: '', subject: '', date: '', venue: '' },
    audit: { mode: 'all', cls: '', grade: '', sort: 'class' },
    subjects: { grade: '', manage: false },
    timetable: { teacher: '', compare: [], mode: 'edit', cmpOnlyFree: false, bulk: [] },
    workSort: 'students'
  },
  lastError: null
};

let ver = 0;
let _ctx = null, _ctxVer = -1, _work = null, _workVer = -1, _conf = null, _confVer = -1;
const ctx = () => { if (_ctxVer !== ver) { _ctx = buildContext(S); _ctxVer = ver; } return _ctx; };
const workload = () => { if (_workVer !== ver) { _work = computeWorkload(ctx()); _workVer = ver; } return _work; };
const conflicts = () => { if (_confVer !== ver) { _conf = findExamConflicts(ctx()); _confVer = ver; } return _conf; };

const SORTERS = {
  staff: (a, b) => (ROLE_RANK.indexOf(a.Role) + 1 || 99) - (ROLE_RANK.indexOf(b.Role) + 1 || 99) || natCompare(a.Name, b.Name),
  students: (a, b) => natCompare(a.Class, b.Class) || natCompare(a.Name, b.Name),
  classes: (a, b) => natCompare(a.ClassID, b.ClassID),
  subjects: (a, b) => {
    const ia = DEFAULT_SUBJECTS.findIndex(([, n]) => n === a.Name), ib = DEFAULT_SUBJECTS.findIndex(([, n]) => n === b.Name);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || natCompare(a.Name, b.Name);
  },
  assignments: (a, b) => natCompare(a.TeacherCode, b.TeacherCode) || natCompare(a.SubjectID, b.SubjectID) || natCompare(a.Grade, b.Grade) || natCompare(a.Class || a.Group, b.Class || b.Group),
  venues: (a, b) => natCompare(a.Name, b.Name),
  timetable: (a, b) => natCompare(a.TeacherCode, b.TeacherCode) || natCompare(a.Day, b.Day) || (a.Period - b.Period),
  settings: (a, b) => natCompare(a._id, b._id),
  calendar: (a, b) => String(a.Start).localeCompare(String(b.Start)) || natCompare(a.Title, b.Title),
  exams: compareExams
};

/* ---------- admin gate ---------- */

function isAdmin() { return UI.admin; }

function requireAdmin() {
  if (!isAdmin()) {
    toast('Sign in with the admin Google account to make changes.', 'error');
    const e = new Error('Not signed in as admin'); e.handled = true; throw e;
  }
}

function explainWriteError(e) {
  console.error(e);
  const code = e && e.code ? String(e.code) : '';
  if (code.includes('permission-denied')) {
    toast(!isAdmin() && UI.teacher
      ? 'Permission denied by Firestore rules. Publish the latest firestore.rules, and check that your passcode is still your TeacherID.'
      : 'Permission denied by Firestore rules. Check ADMIN_EMAIL in firebase-config.js and firestore.rules.', 'error', 7000);
  } else if (!e || !e.handled) {
    toast('Save failed: ' + (e && e.message ? e.message : e), 'error', 7000);
  }
  if (e) e.handled = true;
}

/** Wrap a write so every admin action has the same guard + error reporting. */
async function write(fn) {
  requireAdmin();
  try { return await fn(); } catch (e) { explainWriteError(e); throw e; }
}

const saveDoc = async (key, id, data) => { const r = await write(() => store.set(COL[key], docId(id), data)); logActivity('admin.save', `Saved ${COL[key]} / ${id}`); return r; };
const mergeDoc = async (key, id, data) => { const r = await write(() => store.merge(COL[key], docId(id), data)); logActivity('admin.update', `Updated ${COL[key]} / ${id}`); return r; };
const removeDoc = async (key, id) => { const r = await write(() => store.remove(COL[key], docId(id))); logActivity('admin.delete', `Deleted ${COL[key]} / ${id}`); return r; };
const runBatch = async (ops, onProgress) => {
  const r = await write(() => store.batch(ops, onProgress));
  const cols = uniq(ops.map((o) => o.col));
  logActivity('admin.batch', `${ops.length} change(s) in ${cols.join(', ')}`);
  return r;
};

/* ---------- activity log (what each teacher and the admin did) ---------- */

let actSeq = 0;
/** One small document per action in activity_log. Only the admin can read it; the log never blocks real work. */
function logActivity(action, summary, extra = {}) {
  try {
    const admin = isAdmin();
    const by = extra.actor || (admin ? 'Admin' : UI.teacher ? UI.teacher.code : '');
    if (!by) return;
    const at = new Date().toISOString();
    const id = `${at.replace(/\D/g, '').slice(0, 17)}_${++actSeq}_${Math.random().toString(36).slice(2, 6)}`;
    const data = { Actor: by, Role: admin ? 'admin' : 'teacher', Action: action, Summary: String(summary || '').slice(0, 300), At: at };
    if (extra.teacher) data.TeacherCode = extra.teacher;
    if (!admin && UI.teacher) data.TeacherPass = UI.teacher.pass;
    Promise.resolve(store.set(COL.activity, id, data)).catch((e) => console.warn('activity log not saved', e && e.code));
  } catch (e) { /* ignored */ }
}

/* ---------- teacher passcode sign-in and teacher writes ---------- */

/* A teacher signs in with their TeacherCode and their TeacherID as the passcode. It is a light gate:
   the staff collection is publicly readable, so this keeps casual edits out but is not strong security.
   Firestore rules re-check the passcode on every teacher write and limit it to that teacher's own records. */
const TEACHER_KEY = 'iism.teacher';
const normPass = (v) => String(v == null ? '' : v).trim().toLowerCase();

function staffPasscode(code) { const s = ctx().staffByCode[code]; return s && s.TeacherID ? String(s.TeacherID) : ''; }

function checkTeacherLogin(code, typed) {
  const real = staffPasscode(code);
  return real && normPass(typed) === normPass(real) ? real : '';
}

/** The teacher sign-in is kept on the device (localStorage) until the teacher taps Sign out, so it survives closing the app.
    Choosing "Keep me signed in" off keeps it for this browser session only. */
function saveTeacherLogin(keep = true) {
  try {
    localStorage.removeItem(TEACHER_KEY); sessionStorage.removeItem(TEACHER_KEY);
    if (UI.teacher) (keep ? localStorage : sessionStorage).setItem(TEACHER_KEY, JSON.stringify({ code: UI.teacher.code, pass: UI.teacher.pass, at: Date.now() }));
  } catch (e) { /* storage blocked */ }
}

/** Reads the remembered sign-in and applies it at once, so the teacher is signed in on the first screen even before the staff list arrives. */
function loadSavedTeacher() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(TEACHER_KEY) || sessionStorage.getItem(TEACHER_KEY) || 'null'); } catch (e) { saved = null; }
  UI.savedTeacher = saved && saved.code && saved.pass ? saved : null;
  if (UI.savedTeacher) UI.teacher = { code: UI.savedTeacher.code, pass: String(UI.savedTeacher.pass) };
}

/** Runs when the staff list arrives: signs the teacher out again only if the code no longer exists or the passcode has changed. */
function verifyTeacher() {
  const saved = UI.savedTeacher;
  if (!saved || !S.staff.length) return;
  UI.savedTeacher = null;
  const known = ctx().staffByCode[saved.code];
  if (known && !checkTeacherLogin(saved.code, saved.pass)) {
    UI.teacher = null;
    try { localStorage.removeItem(TEACHER_KEY); sessionStorage.removeItem(TEACHER_KEY); } catch (e) { /* ignored */ }
    toast('Your saved sign-in is no longer valid. Please sign in again.', 'info');
  } else if (known) {
    UI.teacher = { code: saved.code, pass: staffPasscode(saved.code) };
    saveTeacherLogin(!!localStorage.getItem(TEACHER_KEY));
  }
  renderAuth();
  UI.built.forEach((v) => UI.stale.add(v));
}

function logoutTeacher() {
  UI.teacher = null;
  saveTeacherLogin();
  try { localStorage.removeItem(TEACHER_KEY); sessionStorage.removeItem(TEACHER_KEY); } catch (e) { /* ignored */ }
  renderAuth();
  UI.built.forEach((v) => UI.stale.add(v));
  refreshView(UI.tab);
}

function openTeacherLogin() {
  const staff = [...S.staff].filter((s) => s.TeacherID).sort(byCode);
  return openModal({
    title: 'Teacher sign in',
    body: `<p class="muted small">Choose your teacher code and type your teacher ID as the passcode. You can then add your own subjects, classes, groups, venues and timetable. Everything else stays view only.</p>
      <div class="form-grid">
        <div><label class="lbl" for="tl-code">Teacher code</label><select id="tl-code" class="cell-input">${options(staff.map((s) => ({ value: s.TeacherCode, label: s.TeacherCode })), '', { blank: '- choose -' })}</select></div>
        <div><label class="lbl" for="tl-pass">Passcode (your teacher ID)</label><input id="tl-pass" class="cell-input" type="password" autocomplete="off" autocapitalize="characters" placeholder="for example IIS1106"></div>
        <label class="check full"><input type="checkbox" id="tl-keep" checked> Keep me signed in on this device (until I tap Sign out)</label>
      </div>
      <p class="text-bad small" id="tl-err" hidden></p>`,
    footer: [
      { label: 'Cancel' },
      {
        label: 'Sign in', kind: 'primary',
        onClick: (api) => {
          const code = $('#tl-code', api.el).value;
          const typed = $('#tl-pass', api.el).value;
          const err = $('#tl-err', api.el);
          const real = code ? checkTeacherLogin(code, typed) : '';
          if (!real) { err.hidden = false; err.textContent = code ? 'That passcode does not match this teacher code.' : 'Choose your teacher code first.'; return false; }
          UI.teacher = { code, pass: real };
          saveTeacherLogin($('#tl-keep', api.el).checked);
          logActivity('login', `${fullName(code)} signed in`);
          renderAuth();
          UI.built.forEach((v) => UI.stale.add(v));
          toast(`Signed in as ${fullName(code)} (${code}).`, 'success');
          refreshView(UI.tab);
          return true;
        }
      }
    ],
    onOpen: (api) => {
      $('#tl-pass', api.el).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $$('.modal-foot .btn-primary', api.el)[0].click(); } });
    }
  });
}

/** Admin can change any teacher's records. A signed-in teacher can only change their own. */
const canEditAs = (code) => isAdmin() || (!!UI.teacher && !!code && UI.teacher.code === code);

function requireAs(code) {
  if (!canEditAs(code)) {
    toast(UI.teacher ? 'You can only change your own subjects and timetable.' : 'Sign in as a teacher (passcode) or as admin to make changes.', 'error');
    const e = new Error('Not allowed'); e.handled = true; throw e;
  }
}

async function writeAs(code, fn) {
  requireAs(code);
  try { return await fn(); } catch (e) { explainWriteError(e); throw e; }
}

/** Extra field the rules use to verify a teacher write. */
const passFor = (code) => (!isAdmin() && UI.teacher && UI.teacher.code === code ? { TeacherPass: UI.teacher.pass } : {});

/** Teacher-aware save / remove. Teachers cannot delete in Firestore, so a removal blanks or flags the record and the app hides it. */
function describeWrite(key, data, removed) {
  if (key === 'assignments') {
    const who = data.Class ? `class ${data.Class}` : data.Group === WHOLE_GRADE_GROUP ? `whole grade ${data.Grade}` : `grade ${data.Grade} group ${data.Group}`;
    return removed ? `Removed ${data.SubjectID} (${who})` : `Added or changed ${data.SubjectID} (${who})${data.Venue ? ' at ' + data.Venue : ''}`;
  }
  if (key === 'timetable') {
    const en = data.Entries || [];
    return en.length ? `Timetable ${data.Day} period ${data.Period}: ${uniq(en.map((e) => e.SubjectID + ' ' + (e.Class || (e.Group === WHOLE_GRADE_GROUP ? 'Gr ' + e.Grade : 'Gr ' + e.Grade + ' grp ' + e.Group)))).join(', ')}` : `Cleared timetable ${data.Day} period ${data.Period}`;
  }
  return `Changed ${COL[key]}`;
}
const logWrite = (key, code, data, removed) => logActivity(key === 'timetable' ? (removed ? 'timetable.clear' : 'timetable.save') : (removed ? 'assignment.remove' : 'assignment.save'), describeWrite(key, data, removed) + (isAdmin() ? ` for ${code}` : ''), { teacher: code });

const saveAs = async (key, code, id, data) => {
  const r = await writeAs(code, () => store.set(COL[key], docId(id), { ...data, ...passFor(code) }));
  logWrite(key, code, data, key === 'assignments' ? !!data.Removed : !(data.Entries || []).length);
  return r;
};
async function removeAs(key, code, id, softData) {
  const r = await writeAs(code, () => (isAdmin()
    ? store.remove(COL[key], docId(id))
    : store.set(COL[key], docId(id), { ...softData, ...passFor(code) })));
  logWrite(key, code, softData, true);
  return r;
}

/** Teachers enrol students in their own subjects. Only the EnrolledSubjects entry of that subject changes (see firestore.rules).
    ops: [{ id: StudentID doc id, sub: subject name, group: code | null (null = take the student out) }] */
async function enrolStudents(code, ops, summary) {
  requireAs(code);
  if (!ops.length) return;
  try {
    if (isAdmin()) await store.enrol(ops.map((o) => ({ ...o, id: docId(o.id) })), '', '');
    else await store.enrol(ops.map((o) => ({ ...o, id: docId(o.id) })), code, UI.teacher.pass);
  } catch (e) { explainWriteError(e); throw e; }
  logActivity('enrol', summary, { teacher: code });
}

/* ---------- subscriptions ---------- */

const unsubs = [];

function startSync() {
  Object.keys(COL).filter((key) => !NO_SYNC.has(key)).forEach((key) => {
    const unsub = store.subscribe(COL[key], (docs, fromCache) => {
      const list = docs.filter((d) => {
        // teachers cannot delete: they "remove" an assignment or empty a slot, and those records are hidden here
        if (key === 'assignments') return !d.Removed;
        if (key === 'timetable') return Array.isArray(d.Entries) && d.Entries.length > 0;
        return true;
      }).map((d) => {
        if (key === 'assignments') return { ...d, id: d._id };
        // Older records may still say 'Humanities/Ghazali'; show them as 'Humanities'.
        if ((key === 'students' || key === 'classes') && d.Stream) return { ...d, Stream: normStream(d.Stream) };
        return d;
      });
      list.sort(SORTERS[key]);
      S[key] = list;
      UI.loaded.add(key);
      if (key === 'staff') verifyTeacher();
      ver++;
      scheduleRender();
      setConnection(fromCache ? 'cache' : 'live');
    }, (err) => {
      console.error('Firestore listener error on', key, err);
      UI.lastError = err;
      setConnection('error', err);
    });
    unsubs.push(unsub);
  });
}

function setConnection(state, err) {
  const pill = $('#conn-pill');
  if (!pill) return;
  pill.className = 'pill';
  if (store.mode === 'memory') { pill.textContent = 'Demo (offline)'; pill.classList.add('pill-warn'); return; }
  if (state === 'error') {
    pill.textContent = err && String(err.code).includes('permission') ? 'Rules blocked read' : 'Connection error';
    pill.classList.add('pill-bad');
    return;
  }
  pill.textContent = state === 'cache' ? 'Cached data' : 'Live';
  pill.classList.add(state === 'cache' ? 'pill-warn' : 'pill-ok');
}

/* ---------- render scheduling ---------- */

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    UI.built.forEach((v) => { if (v !== UI.tab) UI.stale.add(v); });
    refreshView(UI.tab);
  });
}

function refreshView(name) {
  const v = VIEWS[name];
  if (!v) return;
  if (!UI.built.has(name)) { v.build(); UI.built.add(name); }
  if (UI.editing[name]) { UI.stale.add(name); return; }   // do not wipe a row that is being edited
  v.refresh();
  UI.stale.delete(name);
  updateAdminVisibility();
}

function endEdit(name) {
  UI.editing[name] = null;
  refreshView(name);
}

/* ---------- tabs: who sees what ---------- */

/** who: 'public' = everyone, 'teacher' = signed-in teacher (or admin), 'admin' = admin only.
    hideable = the admin can show or hide the tab for visitors and teachers in Settings. */
const TAB_DEFS = [
  { id: 'home', label: 'Home', who: 'public' },
  { id: 'dashboard', label: 'Dashboard', who: 'admin' },
  { id: 'students', label: 'Students', who: 'public', hideable: true },
  { id: 'teachers', label: 'Teachers', who: 'public', hideable: true },
  { id: 'mysubjects', label: 'My subjects', who: 'teacher', hideable: true },
  { id: 'classes', label: 'Classes', who: 'admin' },
  { id: 'subjects', label: 'Subjects', who: 'admin' },
  { id: 'timetable', label: 'Timetable', who: 'teacher', hideable: true },
  { id: 'attendance', label: 'Attendance', who: 'teacher', hideable: true },
  { id: 'calendar', label: 'Calendar', who: 'public', hideable: true },
  { id: 'exams', label: 'Exams', who: 'public', hideable: true },
  { id: 'exports', label: 'Exports', who: 'admin' },
  { id: 'audit', label: 'Audit', who: 'admin' },
  { id: 'activity', label: 'Activity log', who: 'admin' },
  { id: 'settings', label: 'Settings', who: 'admin' }
];
const tabDef = (id) => TAB_DEFS.find((t) => t.id === id);
const hiddenTabs = () => new Set(((S.settings.find((d) => d._id === 'app') || {}).HiddenTabs) || []);
const tabLabel = (t) => (t.id === 'timetable' && !isAdmin() ? 'My timetable' : t.label);

function tabAllowed(id) {
  const t = tabDef(id);
  if (!t || !VIEWS[id]) return false;
  if (isAdmin()) return id !== 'mysubjects';          // the admin edits assignments in Subjects instead
  if (t.who === 'admin') return false;
  if (t.who === 'teacher' && !UI.teacher) return false;
  return !(t.hideable && hiddenTabs().has(id));
}

function renderTabs() {
  const nav = $('#tabs');
  const list = TAB_DEFS.filter((t) => tabAllowed(t.id));
  const sig = list.map((t) => t.id + ':' + tabLabel(t)).join('|');
  if (nav.dataset.sig === sig) return;
  nav.dataset.sig = sig;
  nav.innerHTML = list.map((t) => `<button role="tab" class="tab ${t.who === 'admin' ? 'admin-only' : ''}" data-tab="${t.id}" aria-selected="${t.id === UI.tab}">${esc(tabLabel(t))}</button>`).join('');
}

function showTab(name) {
  if (!VIEWS[name]) name = 'home';
  if (!tabAllowed(name)) {
    const t = tabDef(name);
    if (t && (t.who === 'admin' || t.who === 'teacher')) UI.pendingTab = name;
    name = 'home';
  }
  UI.tab = name;
  const nav = $('#tabs');
  nav.dataset.sig = '';
  renderTabs();
  $$('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    if (on && t.scrollIntoView && t.offsetParent) { try { t.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) { /* ignored */ } }
  });
  $$('.view').forEach((v) => { v.hidden = v.dataset.view !== name; });
  if (location.hash.slice(1) !== name) history.replaceState(null, '', '#' + name);
  refreshView(name);
  window.scrollTo({ top: 0 });
}

function updateAdminVisibility() {
  document.body.classList.toggle('is-admin', isAdmin());
  document.body.classList.toggle('is-teacher', !isAdmin() && !!UI.teacher);
  renderTabs();
  if (!tabAllowed(UI.tab)) showTab('home');
  else if (UI.pendingTab && tabAllowed(UI.pendingTab)) { const t = UI.pendingTab; UI.pendingTab = null; showTab(t); }
}

/* ---------- small formatters used everywhere ---------- */

const subjectName = (sid) => (ctx().subjectById[sid] || {}).Name || sid || '';
const teacherName = (code) => (ctx().staffByCode[code] || {}).Name || '';
const teacherTag = (code) => code ? `<span class="tcode" title="${esc(teacherName(code))}">${esc(code)}</span>` : '<span class="muted">-</span>';
const studentLabel = (id) => { const s = ctx().studentById[id]; return s ? s.Name : id; };

function badge(text, kind = '', title = '') {
  return `<span class="badge ${kind ? 'badge-' + kind : ''}" ${title ? `title="${esc(title)}"` : ''}>${esc(text)}</span>`;
}

function options(list, selected, { blank = null } = {}) {
  const items = list.map((o) => (typeof o === 'object' ? o : { value: o, label: o }));
  return (blank !== null ? `<option value="">${esc(blank)}</option>` : '') +
    items.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(selected ?? '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
}

const teachingStaff = () => S.staff.filter((s) => isTeachingRole(s.Role));
const byCode = (a, b) => String(a.TeacherCode).localeCompare(String(b.TeacherCode), undefined, { sensitivity: 'base', numeric: true });
/** Dropdowns show only the short TeacherCode, sorted alphabetically. Full names are used on printed sheets and slips. */
const teacherOptions = (list = teachingStaff()) => [...list].sort(byCode).map((s) => ({ value: s.TeacherCode, label: s.TeacherCode }));
const fullName = (code) => teacherName(code) || code;
const classOptions = () => S.classes.map((c) => ({ value: c.ClassID, label: c.ClassID }));
/** Subjects offered to a grade (empty until a grade is chosen); keeps a current value selectable. */
const gradeSubjectOptions = (grade, cur) => {
  const list = grade ? offeredSubjects(grade).map((x) => ({ value: x.SubjectID, label: `${x.SubjectID} - ${x.Name}` })) : [];
  if (cur && !list.some((o) => o.value === cur)) list.push({ value: cur, label: `${cur} - ${(ctx().subjectById[cur] || {}).Name || ''}` });
  return list;
};
const gradeClassOptions = (grade) => (grade ? S.classes.filter((cl) => Number(cl.Grade) === Number(grade)).sort(SORTERS.classes) : S.classes).map((cl) => ({ value: cl.ClassID, label: cl.ClassID }));
const subjectOptions = () => S.subjects.map((s) => ({ value: s.SubjectID, label: `${s.SubjectID} - ${s.Name}` }));
/** Every venue: the listed venues plus one per class (capacity = number of students in the class unless overridden). */
const allVenues = () => ctx().allVenues;
const venueName = (id) => { const v = ctx().venueById[id]; return v ? v.Name : (id || ''); };
const venueOptions = () => allVenues().map((v) => ({ value: v.VenueID, label: `${v.Name} (${v.SeatingCapacity})` }));
/** Venue choices for a teaching assignment; keeps an older free-text value selectable. */
const assignVenueOptions = (cur) => {
  const list = allVenues().map((v) => ({ value: v.VenueID, label: v.IsClass ? `Class ${v.VenueID}` : (v.Name && v.Name !== v.VenueID ? `${v.Name} (${v.VenueID})` : v.VenueID) }));
  if (cur && !list.some((o) => o.value === cur)) list.push({ value: cur, label: cur });
  return list;
};

function bar(value, max, { warnAt = 0.9, label = '' } = {}) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  const over = max > 0 && value > max;
  const cls = over ? 'bar-over' : max > 0 && value / max >= warnAt ? 'bar-warn' : 'bar-ok';
  return `<div class="bar ${cls}" title="${esc(label || `${value} / ${max}`)}"><div class="bar-fill" style="width:${max > 0 ? pct : 0}%"></div><span class="bar-text">${value} / ${max || '?'}</span></div>`;
}

/** Delegated click handling for [data-act] buttons inside a root. */
function bindActions(root, map) {
  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t || !root.contains(t) || t.disabled) return;
    const fn = map[t.dataset.act];
    if (fn) { e.preventDefault(); fn(t, e); }
  });
}

function rowValues(rowEl) {
  const v = {};
  $$('[data-f]', rowEl).forEach((i) => {
    v[i.dataset.f] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? (i.value === '' ? null : Number(i.value)) : i.value.trim();
  });
  return v;
}

function inputHtml({ f, type = 'text', value = '', list = '', ro = false, ph = '', w = '' }) {
  if (type === 'checkbox') return `<input type="checkbox" data-f="${f}" ${value ? 'checked' : ''} ${ro ? 'disabled' : ''}>`;
  return `<input class="cell-input ${w}" type="${type}" data-f="${f}" value="${esc(value)}" ${list ? `list="${list}"` : ''} ${ro ? 'readonly' : ''} placeholder="${esc(ph)}">`;
}
function selectHtml({ f, opts, value, blank = null, w = '' }) {
  return `<select class="cell-input ${w}" data-f="${f}">${options(opts, value, { blank })}</select>`;
}

/* =====================================================================
   4. Auth
   ===================================================================== */

function renderAuth() {
  const chip = $('#user-chip');
  const inBtn = $('#btn-signin');
  const outBtn = $('#btn-signout');
  const tBtn = $('#btn-teacher');
  const google = !!(UI.user || UI.demoAdmin);
  if (google && isAdmin()) {
    const email = UI.user ? UI.user.email : 'demo@local';
    chip.hidden = false; chip.textContent = `Admin - ${email}`; chip.className = 'user-chip user-chip-admin';
    inBtn.hidden = true; tBtn.hidden = true; outBtn.hidden = false;
  } else if (UI.teacher) {
    chip.hidden = false; chip.textContent = `Teacher - ${UI.teacher.code}`; chip.className = 'user-chip';
    chip.title = fullName(UI.teacher.code);
    inBtn.hidden = true; tBtn.hidden = true; outBtn.hidden = false;
  } else if (google) {
    chip.hidden = false; chip.textContent = `${UI.user ? UI.user.email : 'demo'} (view only)`; chip.className = 'user-chip';
    inBtn.hidden = true; tBtn.hidden = false; outBtn.hidden = false;
  } else {
    chip.hidden = true; inBtn.hidden = false; tBtn.hidden = false; outBtn.hidden = true;
  }
  updateAdminVisibility();
}

function signInErrorMessage(e) {
  const code = (e && e.code) || '';
  const hints = {
    'auth/unauthorized-domain': 'This website address is not listed in Firebase > Authentication > Settings > Authorized domains. Add it (for example yourname.github.io).',
    'auth/popup-closed-by-user': 'Sign-in was cancelled before it finished.',
    'auth/operation-not-allowed': 'Google sign-in is not enabled. Firebase > Authentication > Sign-in method > Google > Enable.',
    'auth/api-key-not-valid.-please-pass-a-valid-api-key.': 'The API key in firebase-config.js is not valid.',
    'auth/invalid-api-key': 'The API key in firebase-config.js is not valid.',
    'auth/network-request-failed': 'Network error. Check the connection, or an API key restriction that blocks this site.',
    'auth/internal-error': 'Google Cloud is rejecting the request. Usually the API key referrer restriction: allow this site and https://YOUR_PROJECT_ID.firebaseapp.com/* too.',
    'auth/web-storage-unsupported': 'This browser blocks storage. Turn off private mode or allow cookies for this site.'
  };
  const detail = (e && (e.message || e.name)) ? String(e.message || e.name) : String(e || '');
  return 'Sign-in failed (' + (code || (e && e.name) || 'unknown') + '). ' + (hints[code] || detail);
}

function initAuth() {
  $('#btn-signin').addEventListener('click', async () => {
    if (store.mode === 'memory') {
      UI.demoAdmin = true; UI.admin = true; renderAuth(); refreshView(UI.tab);
      toast('Demo admin enabled. Nothing is saved - configure firebase-config.js for real use.', 'info');
      return;
    }
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      console.error(e);
      const code = (e && e.code) || '';
      // Popups are often blocked on tablets / in-app browsers: fall back to a full-page redirect.
      const FINAL = ['auth/unauthorized-domain', 'auth/operation-not-allowed', 'auth/popup-closed-by-user',
        'auth/invalid-api-key', 'auth/api-key-not-valid.-please-pass-a-valid-api-key.', 'auth/internal-error'];
      if (!FINAL.includes(code)) {
        toast('Popup sign-in failed. Switching to full-page Google sign-in...', 'info', 4000);
        try { await signInWithRedirect(auth, googleProvider); return; } catch (e2) { console.error(e2); e = e2; }
      }
      toast(signInErrorMessage(e), 'error', 12000);
    }
  });
  $('#btn-teacher').addEventListener('click', () => openTeacherLogin());
  $('#btn-theme').addEventListener('click', () => openThemePicker());
  $('#btn-signout').addEventListener('click', async () => {
    if (UI.teacher) { logoutTeacher(); if (!UI.user && !UI.demoAdmin) return; }
    if (store.mode === 'memory') { UI.demoAdmin = false; UI.admin = false; renderAuth(); refreshView(UI.tab); return; }
    await signOut(auth);
  });
  if (store.mode === 'memory') { renderAuth(); return; }
  getRedirectResult(auth).catch((e) => { console.error(e); toast(signInErrorMessage(e), 'error', 12000); });
  onAuthStateChanged(auth, (user) => {
    UI.user = user;
    UI.admin = isAdminUser(user);
    renderAuth();
    if (user && !UI.admin) toast(`Signed in as ${user.email}, which is not the admin account. View-only access.`, 'info', 6000);
    if (UI.admin) toast('Signed in as admin. Editing is unlocked.', 'success');
    UI.built.forEach((v) => UI.stale.add(v));
    refreshView(UI.tab);
  });
}

/* =====================================================================
   5. Shared admin operations (seed, import, bulk stream, auto-assign...)
   ===================================================================== */

async function autoAssignStudents(students) {
  requireAdmin();
  const c = ctx();
  const ops = [];
  let changed = 0, skipped = 0, noStream = 0;
  for (const st of students) {
    if (st.ApprovedException) { skipped++; continue; }
    const ev = c.evals[st.StudentID];
    if (ev && ev.req.mode === 'unassigned') { noStream++; continue; }
    const r = autoAssignEnrolment(st, c.classById[st.Class], c.subjectByName);
    if (r.added.length || r.removed.length) {
      ops.push({ type: 'merge', col: COL.students, id: docId(st.StudentID), data: { EnrolledSubjects: r.enrolled } });
      changed++;
    }
  }
  if (ops.length) await runBatch(ops);
  return { changed, skipped, noStream };
}

function describeAutoAssign(r) {
  const parts = [`${r.changed} student(s) updated`];
  if (r.skipped) parts.push(`${r.skipped} skipped (approved exception)`);
  if (r.noStream) parts.push(`${r.noStream} skipped (class has no stream yet)`);
  return parts.join(', ') + '.';
}

async function seedSample() {
  requireAdmin();
  let mod;
  try { mod = await import('./sample-data.js'); } catch (e) {
    toast('sample-data.js was not found next to index.html.', 'error', 6000);
    return;
  }
  const { SAMPLE, buildSampleExams } = mod;
  const ops = [];
  const add = (key, list, idOf) => list.forEach((d) => {
    const data = { ...d }; delete data.id;
    ops.push({ type: 'set', col: COL[key], id: docId(idOf(d)), data });
  });
  add('staff', SAMPLE.staff, (d) => d.TeacherCode);
  add('classes', SAMPLE.classes, (d) => d.ClassID);
  add('subjects', SAMPLE.subjects, (d) => d.SubjectID);
  add('students', SAMPLE.students, (d) => d.StudentID);
  add('assignments', SAMPLE.teaching_assignments, (d) => d.id);
  add('venues', SAMPLE.venues, (d) => d.VenueID);
  add('exams', buildSampleExams(), (d) => d.ExamID);
  add('calendar', SAMPLE.calendar_events || [], (d) => d.EventID);
  const ok = await confirmDialog(
    `Load <b>${ops.length}</b> sample documents (staff, classes, subjects, students, teaching assignments, venues, two sample exams and the 2026/27 draft school calendar)?<br>` +
    'Documents with the same IDs are overwritten; everything else is kept.', { okLabel: 'Seed sample data' });
  if (!ok) return;
  const progress = toastProgress('Seeding');
  await runBatch(ops, progress.update);
  progress.done();
  toast(`Seeded ${ops.length} documents.`, 'success');
}

function toastProgress(label) {
  const t = document.createElement('div');
  t.className = 'toast toast-info';
  $('#toast-root').appendChild(t);
  t.textContent = `${label}...`;
  return {
    update: (n, total) => { t.textContent = `${label}: ${n} / ${total}`; },
    done: () => setTimeout(() => t.remove(), 600)
  };
}

async function clearAllData() {
  requireAdmin();
  const total = Object.keys(COL).filter((k) => k !== 'activity').reduce((n, k) => n + S[k].length, 0);
  if (!total) { toast('There is nothing to delete.', 'info'); return; }
  const m = openModal({
    title: 'Delete ALL data',
    body: `<p class="confirm-text">This permanently deletes <b>${total}</b> documents from every collection (students, staff, classes, subjects, assignments, venues, exams, timetable, calendar). The activity log is kept.
      Consider downloading a backup first.</p>
      <label class="lbl" for="del-confirm">Type <b>DELETE</b> to confirm</label><input id="del-confirm" class="cell-input" autocomplete="off">`,
    footer: [
      { label: 'Download backup first', onClick: () => { downloadBackup(); return false; } },
      { label: 'Cancel' },
      {
        label: 'Delete everything', kind: 'danger',
        onClick: async () => {
          if ($('#del-confirm', m.el).value.trim() !== 'DELETE') { toast('Type DELETE to confirm.', 'error'); return false; }
          const ops = [];
          Object.keys(COL).filter((k) => k !== 'activity').forEach((k) => S[k].forEach((d) => ops.push({ type: 'delete', col: COL[k], id: d._id })));
          const p = toastProgress('Deleting');
          await runBatch(ops, p.update);
          p.done();
          toast('All data deleted.', 'success');
        }
      }
    ]
  });
}

function downloadBackup() {
  const out = {};
  Object.keys(COL).filter((k) => k !== 'activity').forEach((k) => { out[COL[k]] = S[k].map((d) => { const x = { ...d }; if (k !== 'assignments') delete x._id; else { x.id = d._id; delete x._id; } return x; }); });
  download(`iism-backup-${today()}.json`, JSON.stringify(out, null, 2), 'application/json');
}

/* ---------- Bulk class & stream assignment ---------- */

function openBulkStreamModal(preselect = []) {
  requireAdmin();
  const c = ctx();
  const classRows = S.classes.map((cl) => {
    const n = (c.studentsByClass[cl.ClassID] || []).length;
    return `<label class="check"><input type="checkbox" value="${esc(cl.ClassID)}" ${preselect.includes(cl.ClassID) ? 'checked' : ''}> <b>${esc(cl.ClassID)}</b> <small>${n} students &middot; ${esc(cl.Stream || 'no stream')}</small></label>`;
  }).join('');
  const m = openModal({
    title: 'Bulk class & stream assignment',
    wide: true,
    body: `
      <p class="muted">Pick whole classes, choose their stream and the app fills in every Core subject (group code 01, Quran uses Q1) for each student.
      Existing choices and extra subjects are kept. Students with an approved exception are never changed, and flagged Intensive English students (Grades 7-9) get the IE rule applied.</p>
      <div class="form-grid">
        <div class="full"><span class="lbl">Classes</span><div class="check-grid" id="bs-classes">${classRows}</div></div>
        <div><label class="lbl" for="bs-stream">Stream</label>
          <select id="bs-stream" class="cell-input"></select></div>
        <div class="full" id="bs-choices"></div>
        <div class="full note" id="bs-preview"></div>
      </div>`,
    footer: [
      { label: 'Cancel' },
      {
        label: 'Apply to selected classes', kind: 'primary', id: 'bs-apply',
        onClick: async () => {
          const sel = $$('#bs-classes input:checked', m.el).map((i) => i.value);
          const st = $('#bs-stream', m.el).value;
          const info = bsInfo(m);
          if (!sel.length) { toast('Select at least one class.', 'error'); return false; }
          if (info.error) { toast(info.error, 'error'); return false; }
          const choices = {};
          $$('#bs-choices select', m.el).forEach((s) => { if (s.value) choices[s.dataset.slot] = s.value; });
          const res = await applyBulkStream(sel, st, choices);
          toast(`Stream set for ${sel.length} class(es). ${describeAutoAssign(res)}`, 'success', 6000);
        }
      }
    ],
    onOpen: (api) => bsRefresh(api)
  });
  m.el.addEventListener('change', () => bsRefresh(m));
  return m;
}

function bsInfo(m) {
  const c = ctx();
  const sel = $$('#bs-classes input:checked', m.el).map((i) => i.value);
  const grades = uniq(sel.map((id) => gradeOfClass(id)));
  const lower = grades.length > 0 && grades.every((g) => g >= 7 && g <= 9);
  const upper = grades.length > 0 && grades.every((g) => g >= 10 && g <= 11);
  const error = !sel.length ? '' : (!lower && !upper ? 'Select classes of the same level (all Grades 7-9, or all Grades 10-11).' : '');
  const students = sel.flatMap((id) => c.studentsByClass[id] || []);
  return { sel, lower, upper, error, students };
}

function bsRefresh(m) {
  const info = bsInfo(m);
  const streamSel = $('#bs-stream', m.el);
  const prev = streamSel.value;
  if (info.lower) streamSel.innerHTML = options([STREAM.LOWER], STREAM.LOWER);
  else streamSel.innerHTML = options(UPPER_STREAMS, UPPER_STREAMS.includes(prev) ? prev : STREAM.SCIENCE);
  streamSel.disabled = info.lower;
  const stream = streamSel.value;

  // optional default choices for each slot
  const box = $('#bs-choices', m.el);
  const keep = {};
  $$('#bs-choices select', m.el).forEach((s) => { keep[s.dataset.slot] = s.value; });
  if (info.sel.length && !info.error) {
    const grade = gradeOfClass(info.sel[0]);
    const req = requirementsFor(grade, stream, false);
    box.innerHTML = `<span class="lbl">Optional: default choice for students who have not picked one yet</span>
      <div class="form-grid">${req.slots.map((s) => `<div><label class="lbl small">${esc(s.label)}</label>
        <select class="cell-input" data-slot="${s.id}">${options(s.options, keep[s.id] || '', { blank: '- leave empty -' })}</select></div>`).join('')}</div>`;
  } else box.innerHTML = '';

  const exc = info.students.filter((s) => s.ApprovedException).length;
  $('#bs-preview', m.el).innerHTML = !info.sel.length
    ? 'Select one or more classes.'
    : info.error ? `<span class="text-bad">${esc(info.error)}</span>`
      : `<b>${info.sel.length}</b> class(es), <b>${info.students.length}</b> student(s) will be updated${exc ? `; <b>${exc}</b> with an approved exception will keep their subjects` : ''}.`;
}

async function applyBulkStream(classIds, stream, choices) {
  requireAdmin();
  const c = ctx();
  const ops = [];
  let changed = 0, skipped = 0;
  for (const cid of classIds) {
    const cls = c.classById[cid];
    if (cls) ops.push({ type: 'merge', col: COL.classes, id: docId(cid), data: { Stream: stream } });
    for (const st of c.studentsByClass[cid] || []) {
      const data = { Stream: stream };
      if (st.ApprovedException) skipped++;
      else {
        const r = autoAssignEnrolment({ ...st, Stream: stream }, { ...(cls || {}), Stream: stream }, c.subjectByName);
        const enrolled = r.enrolled;
        for (const slot of r.req.slots) {
          const pick = choices[slot.id];
          if (pick && !slot.options.some((o) => enrolled[o] !== undefined)) {
            enrolled[pick] = defaultGroupFor(c.subjectByName[pick] || { Name: pick });
          }
        }
        data.EnrolledSubjects = enrolled;
        changed++;
      }
      ops.push({ type: 'merge', col: COL.students, id: docId(st.StudentID), data });
    }
  }
  await runBatch(ops);
  return { changed, skipped, noStream: 0 };
}

/* ---------- CSV / Excel importer UI ---------- */

async function ensureXLSX() {
  if (window.XLSX) return window.XLSX;
  await loadScript('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js');
  return window.XLSX;
}

function openImportModal() {
  requireAdmin();
  let wb = null, plan = null;
  const KINDS = [['auto', 'Auto-detect (recommended)'], ['staff', 'Staff / Teachers'], ['students', 'Students'], ['matrix', 'Student enrolment matrix (e.g. "Grade 10")'],
    ['classes', 'Classes'], ['subjects', 'Subjects'], ['assignments', 'Teaching assignments'], ['venues', 'Venues'], ['exams', 'Exam timetable']];
  const m = openModal({
    title: 'Bulk import - CSV or Excel',
    wide: true,
    body: `
      <p class="muted">Drop your school workbook (.xlsx) to import every sheet at once (Teachers, Students, Classes, Subjects, Grade 10, Assignments), or a single .csv.
      Class labels such as <code>10AG</code> are matched to <code>10G</code> automatically and teacher nicknames are resolved to TeacherCodes.</p>
      <div class="form-grid">
        <div class="full"><label class="lbl" for="imp-file">File</label><input id="imp-file" type="file" accept=".xlsx,.xls,.csv"></div>
        <div><label class="lbl" for="imp-kind">Table type (for CSV files)</label>
          <select id="imp-kind" class="cell-input">${options(KINDS.map(([v, l]) => ({ value: v, label: l })), 'auto')}</select></div>
        <div class="check-wrap"><label class="check"><input type="checkbox" id="imp-replace"> Replace mode: delete existing documents of the imported collections that are not in the file</label></div>
        <div class="full note" id="imp-preview">Choose a file to preview what will be imported.</div>
      </div>`,
    footer: [
      { label: 'Cancel' },
      {
        label: 'Import', kind: 'primary', id: 'imp-go',
        onClick: async () => {
          if (!plan || !plan.ops.length) { toast('Nothing to import yet. Choose a file first.', 'error'); return false; }
          if ($('#imp-replace', m.el).checked && plan.deletes.length) {
            const ok = await confirmDialog(`Replace mode will delete <b>${plan.deletes.length}</b> existing document(s) that are not in the file. Continue?`, { danger: true, okLabel: 'Import and delete' });
            if (!ok) return false;
          }
          const ops = [
            ...plan.ops.map((o) => ({ type: 'merge', col: o.col, id: o.id, data: o.data })),
            ...plan.deletes.map((d) => ({ type: 'delete', col: d.col, id: d.id }))
          ];
          const p = toastProgress('Importing');
          await runBatch(ops, p.update);
          p.done();
          toast(`Imported ${plan.ops.length} document(s)${plan.deletes.length ? `, deleted ${plan.deletes.length}` : ''}.`, 'success', 6000);
        }
      }
    ]
  });
  const preview = $('#imp-preview', m.el);
  const rebuild = async () => {
    if (!wb) return;
    try {
      const XLSX = await ensureXLSX();
      const parsed = parseWorkbook(XLSX, wb, $('#imp-kind', m.el).value);
      plan = buildImportPlan(parsed, { staff: S.staff, students: S.students, classes: S.classes, subjects: S.subjects, assignments: S.assignments, venues: S.venues, exams: S.exams },
        { replace: $('#imp-replace', m.el).checked });
      const rows = Object.entries(plan.summary).map(([k, n]) => `<tr><td>${esc(k)}</td><td class="num">${n}</td><td class="num">${plan.deleteSummary[k] || 0}</td></tr>`).join('');
      preview.innerHTML = `
        <div><b>Sheets found:</b> ${plan.sheets.map((s) => `${esc(s.name)} <small>(${esc(s.kind)}, ${s.rows} rows)</small>`).join(' &middot; ') || 'none'}</div>
        ${rows ? `<table class="mini-table"><thead><tr><th>Collection</th><th>Write</th><th>Delete</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="text-bad">No importable rows found.</p>'}
        ${plan.warnings.length ? `<details><summary>${plan.warnings.length} warning(s)</summary><ul class="warn-list">${plan.warnings.slice(0, 60).map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}`;
    } catch (e) {
      console.error(e);
      plan = null;
      preview.innerHTML = `<span class="text-bad">Could not read the file: ${esc(e.message || e)}</span>`;
    }
  };
  $('#imp-file', m.el).addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    preview.textContent = 'Reading file...';
    try {
      const XLSX = await ensureXLSX();
      if (/\.csv$/i.test(f.name)) wb = XLSX.read(await f.text(), { type: 'string' });
      else wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
      await rebuild();
    } catch (err) {
      preview.innerHTML = `<span class="text-bad">Could not read the file: ${esc(err.message || err)}</span>`;
    }
  });
  $('#imp-kind', m.el).addEventListener('change', rebuild);
  $('#imp-replace', m.el).addEventListener('change', rebuild);
}

/* =====================================================================
   6. Dashboard
   ===================================================================== */

function computeAlerts() {
  const c = ctx();
  const alerts = [];
  const evs = Object.values(c.evals);

  if (!S.students.length && UI.loaded.has('students')) {
    alerts.push({ kind: 'info', title: 'No data yet', detail: isAdmin() ? 'Use "Seed Sample Data" or "Import CSV / Excel" below.' : 'The administrator has not loaded any data yet.' });
    return alerts;
  }

  const missing = evs.filter((e) => e.issues.missing).length;
  if (missing) alerts.push({ kind: 'bad', title: `${missing} student(s) are missing a required subject or track choice`, detail: 'Approved exceptions are not counted.', go: ['audit', { mode: 'missing' }], label: 'Review' });

  const noStreamClasses = S.classes.filter((cl) => Number(cl.Grade) >= 10 && !cl.Stream && (c.studentsByClass[cl.ClassID] || []).length);
  if (noStreamClasses.length) alerts.push({
    kind: 'warn', title: `${noStreamClasses.length} upper-grade class(es) have no stream`,
    detail: noStreamClasses.map((x) => x.ClassID).join(', ') + ' - their subject rules cannot be checked until a stream is set.',
    go: ['classes'], label: 'Assign streams', adminAct: 'bulk'
  });

  // unmapped groups
  const unmapped = new Map();
  for (const st of S.students) {
    for (const [sn, g] of Object.entries(st.EnrolledSubjects || {})) {
      if (!c.subjectByName[sn]) { unmapped.set(`${sn} (unknown subject)`, (unmapped.get(`${sn} (unknown subject)`) || 0) + 1); continue; }
      if (!teachersFor(c, st, sn, g).length) { const k = `${sn} group ${g}`; unmapped.set(k, (unmapped.get(k) || 0) + 1); }
    }
  }
  if (unmapped.size) alerts.push({
    kind: 'warn', title: `${unmapped.size} subject group(s) have students but no teacher`,
    detail: [...unmapped.entries()].slice(0, 8).map(([k, n]) => `${k}: ${n}`).join('; ') + (unmapped.size > 8 ? ' ...' : ''),
    go: ['subjects'], label: 'Map groups'
  });

  // invalid assignments
  let badAssign = 0;
  for (const a of S.assignments) if (assignmentProblems(a).length) badAssign++;
  if (badAssign) alerts.push({ kind: 'warn', title: `${badAssign} teaching assignment(s) reference an unknown class, subject or non-teaching staff member`, go: ['subjects'], label: 'Fix' });

  const confErr = conflicts().all.filter((x) => x.severity === 'error');
  if (confErr.length) alerts.push({ kind: 'bad', title: `${confErr.length} exam scheduling conflict(s)`, detail: 'Capacity overruns, double-booked invigilators or students sitting two papers at once.', go: ['exams'], label: 'Open exams' });

  const stale = S.exams.filter((e) => examOutOfSync(e));
  if (stale.length) alerts.push({ kind: 'info', title: `${stale.length} exam(s) have student lists that no longer match enrolments`, go: ['exams'], label: 'Re-match', adminAct: 'rematch' });

  const over = S.classes.filter((cl) => Number(cl.Capacity) && (c.studentsByClass[cl.ClassID] || []).length > Number(cl.Capacity));
  if (over.length) alerts.push({ kind: 'warn', title: `${over.length} class(es) are over capacity`, detail: over.map((x) => x.ClassID).join(', '), go: ['classes'], label: 'View' });

  const extra = evs.filter((e) => e.issues.extra).length;
  if (extra) alerts.push({ kind: 'info', title: `${extra} student(s) take extra subjects`, go: ['audit', { mode: 'extra' }], label: 'View' });
  const exc = evs.filter((e) => e.issues.exception).length;
  if (exc) alerts.push({ kind: 'info', title: `${exc} student(s) have manual exceptions or override notes`, go: ['audit', { mode: 'exception' }], label: 'View' });

  if (!alerts.length) alerts.push({ kind: 'ok', title: 'No problems found', detail: 'Every student meets the curriculum rules and no scheduling conflicts exist.' });
  return alerts;
}

function dashboardBuild() {
  const root = $('#view-dashboard');
  root.innerHTML = `
    <div class="cards" id="dash-cards"></div>
    <section class="panel admin-only" id="dash-admin">
      <div class="panel-head"><h2>Admin tools</h2><span class="muted">Visible only when signed in as the admin account</span></div>
      <div class="btn-row">
        <button class="btn btn-primary" data-act="seed">Seed Sample Data</button>
        <button class="btn btn-primary" data-act="import">Import CSV / Excel</button>
        <button class="btn" data-act="bulk">Bulk class &amp; stream assignment</button>
        <button class="btn" data-act="autoall">Auto-assign Core subjects (all students)</button>
        <button class="btn" data-act="rematch">Re-match all exam lists</button>
        <button class="btn" data-act="backup">Download JSON backup</button>
        <button class="btn btn-danger" data-act="clear">Delete all data</button>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Validation alerts</h2></div>
      <div id="dash-alerts"></div>
    </section>
    <section class="panel">
      <div class="panel-head">
        <h2>Teacher workload</h2>
        <div class="inline-controls"><label for="work-sort" class="muted">Sort by</label>
          <select id="work-sort" class="cell-input"><option value="students">Students</option><option value="units">Subjects / groups</option><option value="classes">Classes</option><option value="name">Name</option></select>
          <label class="check"><input type="checkbox" id="work-all"> include non-teaching staff</label>
        </div>
      </div>
      <p class="muted small">Unique students and subject/group units are worked out from enrolments, group-to-teacher mapping and teaching assignments. Click a row for details.</p>
      <div class="table-wrap" id="dash-work"></div>
    </section>`;
  bindActions(root, {
    seed: () => seedSample().catch(() => {}),
    import: () => openImportModal(),
    bulk: () => openBulkStreamModal(),
    autoall: async () => {
      const r = await confirmDialog(`Add missing Core subjects for all <b>${S.students.length}</b> students (classes with a stream only; approved exceptions are skipped)?`, { okLabel: 'Auto-assign' });
      if (r) { try { toast(describeAutoAssign(await autoAssignStudents(S.students)), 'success', 6000); } catch (e) { /* reported */ } }
    },
    rematch: () => rematchExams(S.exams).catch(() => {}),
    backup: () => downloadBackup(),
    clear: () => clearAllData().catch(() => {}),
    alertgo: (t) => { const a = dashAlerts[Number(t.dataset.i)]; if (a && a.go) { if (a.go[1]) Object.assign(UI.f.audit, a.go[1]); showTab(a.go[0]); } },
    alertact: (t) => { const a = dashAlerts[Number(t.dataset.i)]; if (!a) return; if (a.adminAct === 'bulk') openBulkStreamModal(S.classes.filter((cl) => Number(cl.Grade) >= 10 && !cl.Stream).map((x) => x.ClassID)); if (a.adminAct === 'rematch') rematchExams(S.exams).catch(() => {}); },
    teacher: (t) => openTeacherDetail(t.dataset.code)
  });
  $('#work-sort', root).addEventListener('change', (e) => { UI.f.workSort = e.target.value; dashboardRefresh(); });
  $('#work-all', root).addEventListener('change', dashboardRefresh);
}

let dashAlerts = [];

function dashboardRefresh() {
  const c = ctx();
  const evs = Object.values(c.evals);
  const confErr = conflicts().all.filter((x) => x.severity === 'error').length;
  const issues = evs.filter((e) => e.issues.missing).length;
  $('#dash-cards').innerHTML = [
    ['Students', S.students.length, `${evs.filter((e) => e.issues.extra).length} with extras`],
    ['Staff', S.staff.length, `${teachingStaff().length} teaching roles`],
    ['Classes', S.classes.length, `${S.classes.filter((x) => Number(x.Grade) >= 10 && !x.Stream).length} without stream`],
    ['Subjects', S.subjects.length, `${S.assignments.length} teaching assignments`],
    ['Exams', S.exams.length, `${S.venues.length} venues`],
    ['Needs attention', issues + confErr, `${issues} enrolment, ${confErr} exam`]
  ].map(([l, n, s], i) => `<div class="card ${i === 5 && n ? 'card-alert' : ''}"><div class="card-n">${n}</div><div class="card-l">${l}</div><div class="card-s">${esc(s)}</div></div>`).join('');

  dashAlerts = computeAlerts();
  $('#dash-alerts').innerHTML = dashAlerts.map((a, i) => `
    <div class="alert alert-${a.kind}">
      <div class="alert-main"><b>${esc(a.title)}</b>${a.detail ? `<div class="small">${esc(a.detail)}</div>` : ''}</div>
      <div class="alert-actions">
        ${a.adminAct ? `<button class="btn btn-sm admin-only" data-act="alertact" data-i="${i}">${a.adminAct === 'bulk' ? 'Assign now' : 'Re-match now'}</button>` : ''}
        ${a.go ? `<button class="btn btn-sm" data-act="alertgo" data-i="${i}">${esc(a.label || 'Open')}</button>` : ''}
      </div>
    </div>`).join('');

  const W = workload();
  const includeAll = $('#work-all').checked;
  const inv = {};
  S.exams.forEach((e) => (e.InvigilatorTeacherCodes || []).forEach((cde) => { inv[cde] = (inv[cde] || 0) + 1; }));
  let rows = S.staff.filter((s) => includeAll || isTeachingRole(s.Role) || W[s.TeacherCode]).map((s) => {
    const w = W[s.TeacherCode];
    return { code: s.TeacherCode, name: s.Name, role: s.Role, students: w ? w.students.size : 0, units: w ? w.units.size : 0, classes: w ? w.classes.size : 0, subjects: w ? w.subjects.size : 0, inv: inv[s.TeacherCode] || 0 };
  });
  const sort = UI.f.workSort;
  rows.sort((a, b) => sort === 'name' ? natCompare(a.name, b.name) : (b[sort] - a[sort]) || natCompare(a.name, b.name));
  $('#work-sort').value = sort;
  const max = Math.max(1, ...rows.map((r) => r.students));
  $('#dash-work').innerHTML = `<table class="data"><thead><tr><th>Code</th><th>Name</th><th>Role</th><th class="num">Students</th><th class="load-col">Load</th><th class="num">Subjects / groups</th><th class="num">Classes</th><th class="num">Invigilations</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="clickable" data-act="teacher" data-code="${esc(r.code)}" tabindex="0">
      <td><b>${esc(r.code)}</b></td><td>${esc(r.name)}</td><td><small>${esc(r.role)}</small></td>
      <td class="num">${r.students}</td><td><div class="bar bar-ok"><div class="bar-fill" style="width:${Math.round((r.students / max) * 100)}%"></div></div></td>
      <td class="num">${r.units}</td><td class="num">${r.classes}</td><td class="num">${r.inv}</td></tr>`).join('') || '<tr><td colspan="8" class="empty">No staff yet.</td></tr>'}
    </tbody></table>`;
}

function openTeacherDetail(code) {
  const c = ctx();
  const w = workload()[code];
  const staff = c.staffByCode[code] || { Name: code, Role: '' };
  const entries = w ? [...w.units.entries()].sort((x, y) => natCompare(x[1].label, y[1].label)) : [];
  const duties = examsForInvigilator(c, code);
  return openModal({
    title: `${staff.Name}${staff.Name !== code ? ` (${code})` : ''}`, wide: true,
    body: `
      <p class="muted">${esc(staff.Role)} &middot; ${w ? w.students.size : 0} unique students &middot; ${entries.length} subject/group units &middot; ${w ? w.classes.size : 0} classes</p>
      <h3>Subjects taught</h3>
      <table class="data"><thead><tr><th>Subject / class or group</th><th class="num">Students</th><th></th></tr></thead><tbody>
      ${entries.map(([, u], i) => `<tr><td>${esc(u.label)}</td><td class="num">${u.students.size}</td><td class="actions"><button type="button" class="btn btn-sm" data-unit="${i}">Name list</button></td></tr>`).join('') || '<tr><td colspan="3" class="empty">No teaching units.</td></tr>'}</tbody></table>
      <h3>Exam invigilation</h3>
      <table class="data"><thead><tr><th>Date</th><th>Time</th><th>Exam</th><th>Venue</th></tr></thead><tbody>
      ${duties.map((e) => `<tr><td>${esc(fmtDate(e.Date))}</td><td>${esc(e.StartTime)}-${esc(e.EndTime)}</td><td>${esc(subjectName(e.SubjectID))} ${esc(e.PaperName)} (G${e.Grade})</td><td>${esc((c.venueById[e.VenueID] || {}).Name || e.VenueID)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No invigilation duties.</td></tr>'}</tbody></table>`,
    footer: [
      { label: 'Print schedule', kind: 'primary', onClick: () => { printHtml(teacherSheetHtml(code)); return false; } },
      { label: 'Print timetable', onClick: () => { printHtml(timetableSheetHtml([code]), { orientation: 'landscape' }); return false; } },
      { label: 'Download CSV', onClick: () => { csvTeacher(code); return false; } },
      { label: 'Close' }
    ],
    onOpen: (api) => {
      api.el.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-unit]');
        if (!b) return;
        const [, u] = entries[Number(b.dataset.unit)];
        const list = sortStudents([...u.students].map((id) => c.studentById[id]).filter(Boolean), 'class');
        printHtml(studentListSheet(list, `${staff.Name} - ${u.label}`, 'Student name list'));
      });
    }
  });
}

/* =====================================================================
   VIEWS registry (filled progressively below)
   ===================================================================== */
const VIEWS = {};
VIEWS.dashboard = { build: dashboardBuild, refresh: dashboardRefresh };

/* =====================================================================
   7. Students
   ===================================================================== */

const SUBJECT_ORDER = () => Object.fromEntries(S.subjects.map((s, i) => [s.Name, i]));

function chipsHtml(st, ev) {
  const c = ctx();
  const order = SUBJECT_ORDER();
  const names = Object.keys(st.EnrolledSubjects || {}).sort((a, b) => (order[a] ?? 99) - (order[b] ?? 99));
  return names.map((n) => {
    const sub = c.subjectByName[n];
    const g = st.EnrolledSubjects[n];
    const extra = ev.extras.includes(n);
    const teachers = teachersFor(c, st, n, g);
    const title = `${n} - group ${g}${teachers.length ? ' - ' + teachers.join(', ') : ' - no teacher mapped'}${extra ? ' - EXTRA subject' : ''}`;
    return `<span class="chip ${extra ? 'chip-extra' : ''} ${!teachers.length ? 'chip-noteacher' : ''}" title="${esc(title)}">${esc(sub ? sub.SubjectID : n)}<small>${esc(g)}</small>${extra ? '<em>Extra</em>' : ''}</span>`;
  }).join('') || '<span class="muted">none</span>';
}

function statusBadges(st, ev) {
  const out = [];
  if (ev.issues.noStream) out.push(badge('No stream', 'warn', 'Set the class stream so the subject rules can be checked'));
  if (ev.issues.missing) out.push(badge(`Missing ${ev.missing.length}`, 'bad', ev.missing.map(missingLabel).join('; ')));
  if (ev.hasException) out.push(badge(ev.missing.length ? `Exception (${ev.missing.length} waived)` : 'Exception', 'exc', st.SubjectOverrideNotes || 'Approved exception'));
  else if (ev.hasNotes) out.push(badge('Note', 'info', st.SubjectOverrideNotes));
  if (ev.extras.length) out.push(badge(`+${ev.extras.length} Extra`, 'extra', ev.extras.join(', ')));
  if (ev.ieConflicts.length) out.push(badge('IE conflict', 'warn', 'Intensive English students should not take: ' + ev.ieConflicts.join(', ')));
  if (st.IntensiveEnglish) out.push(badge('IE', 'ie', 'Intensive English'));
  if (!ev.issues.missing && !ev.issues.noStream && !ev.extras.length && !ev.hasException && !ev.hasNotes) out.push(badge('OK', 'ok'));
  return out.join(' ');
}

/* ---------- name list sorting ---------- */
const SORT_MODES = [
  ['class', 'Class, then A to Z'], ['az', 'Name A to Z'],
  ['m', 'Gender: boys first, then A to Z'], ['f', 'Gender: girls first, then A to Z'], ['id', 'Student ID']
];
const sortOptionsHtml = (cur) => options([...(String(cur).startsWith('col:') ? [['col', 'Column header (click again to reverse)']] : []), ...SORT_MODES].map(([value, label]) => ({ value: value === 'col' ? cur : value, label: 'Sort: ' + label })), cur || 'class');

/** Column-header sort of the Students table: mode = 'col:<key>:<asc|desc>'. */
const STUDENT_COLS = {
  id: (a, b) => natCompare(a.StudentID, b.StudentID),
  name: (a, b) => natCompare(a.Name, b.Name),
  gender: (a, b) => natCompare(a.Gender, b.Gender) || natCompare(a.Name, b.Name),
  class: (a, b) => natCompare(a.Class, b.Class) || natCompare(a.Name, b.Name),
  stream: (a, b) => natCompare(a.Stream, b.Stream) || natCompare(a.Class, b.Class) || natCompare(a.Name, b.Name),
  born: (a, b) => natCompare(a.BirthDate, b.BirthDate) || natCompare(a.Name, b.Name),
  ie: (a, b) => Number(!!b.IntensiveEnglish) - Number(!!a.IntensiveEnglish) || natCompare(a.Name, b.Name),
  subjects: (a, b) => Object.keys(a.EnrolledSubjects || {}).length - Object.keys(b.EnrolledSubjects || {}).length || natCompare(a.Name, b.Name),
  status: (a, b) => { const e = ctx().evals; return (Number(e[b.StudentID].issues.missing) - Number(e[a.StudentID].issues.missing)) || natCompare(a.Name, b.Name); }
};

function sortStudents(list, mode = 'class') {
  const col = String(mode).match(/^col:(\w+):(asc|desc)$/);
  if (col && STUDENT_COLS[col[1]]) {
    const k = STUDENT_COLS[col[1]];
    return [...list].sort((a, b) => (col[2] === 'desc' ? -1 : 1) * k(a, b));
  }
  const byName = (a, b) => natCompare(a.Name, b.Name);
  const byClass = (a, b) => natCompare(a.Class, b.Class);
  const rank = (s, first) => { const g = String(s.Gender || '').toUpperCase(); return g === first ? 0 : (g === 'M' || g === 'F') ? 1 : 2; };
  const cmp = {
    class: (a, b) => byClass(a, b) || byName(a, b),
    az: (a, b) => byName(a, b) || byClass(a, b),
    m: (a, b) => rank(a, 'M') - rank(b, 'M') || byClass(a, b) || byName(a, b),
    f: (a, b) => rank(a, 'F') - rank(b, 'F') || byClass(a, b) || byName(a, b),
    id: (a, b) => natCompare(a.StudentID, b.StudentID)
  }[mode] || ((a, b) => byClass(a, b) || byName(a, b));
  return [...list].sort(cmp);
}

/** Apply student filters (shared by Students tab and Exports). */
function filterStudents(f) {
  const c = ctx();
  const q = (f.q || '').trim().toLowerCase();
  const out = S.students.filter((s) => {
    const ev = c.evals[s.StudentID];
    if (q && !(s.Name.toLowerCase().includes(q) || s.StudentID.toLowerCase().includes(q) || String(s.SportHouse || '').toLowerCase().includes(q) || String(s.Club || '').toLowerCase().includes(q) || String(s.Nationality || '').toLowerCase().includes(q))) return false;
    if (f.cls && s.Class !== f.cls) return false;
    if (f.grade && String(s.Grade) !== String(f.grade)) return false;
    if (f.stream && (ev.req.stream || s.Stream || '') !== f.stream) return false;
    if (f.subject) {
      const g = (s.EnrolledSubjects || {})[f.subject];
      if (g === undefined) return false;
      if (f.group && g !== f.group) return false;
    }
    switch (f.status) {
      case 'missing': if (!ev.issues.missing) return false; break;
      case 'extra': if (!ev.issues.extra) return false; break;
      case 'exception': if (!ev.issues.exception) return false; break;
      case 'ie': if (!s.IntensiveEnglish) return false; break;
      case 'nostream': if (!ev.issues.noStream) return false; break;
      case 'ok': if (ev.issues.missing || ev.issues.noStream) return false; break;
      default: break;
    }
    return true;
  });
  return sortStudents(out, f.sort);
}

function fillSelect(sel, opts, value, blank) {
  const sig = JSON.stringify([opts, blank]);
  if (sel.dataset.sig !== sig) {
    sel.innerHTML = options(opts, value, { blank });
    sel.dataset.sig = sig;
  }
  sel.value = value ?? '';
}

function groupCodesFor(subjectName) {
  const sub = ctx().subjectByName[subjectName];
  const codes = new Set(Object.keys((sub && sub.Groups) || {}));
  S.students.forEach((s) => { const g = (s.EnrolledSubjects || {})[subjectName]; if (g) codes.add(g); });
  return [...codes].sort(natCompare);
}

function studentsBuild() {
  const root = $('#view-students');
  root.innerHTML = `
    <div class="toolbar">
      <input type="search" id="st-q" class="cell-input grow" placeholder="Search name or student ID" aria-label="Search students">
      <select id="st-cls" class="cell-input" aria-label="Class"></select>
      <select id="st-grade" class="cell-input" aria-label="Grade"></select>
      <select id="st-stream" class="cell-input" aria-label="Stream"></select>
      <select id="st-subject" class="cell-input" aria-label="Subject"></select>
      <select id="st-group" class="cell-input" aria-label="Group"></select>
      <select id="st-status" class="cell-input" aria-label="Status"></select>
      <select id="st-sort" class="cell-input" aria-label="Sort names">${sortOptionsHtml(UI.f.students.sort)}</select>
    </div>
    <div class="toolbar">
      <button class="btn btn-sm" data-act="gallery" id="st-back" hidden>&larr; Gallery</button>
      <span class="muted" id="st-summary"></span><span class="spacer"></span>
      <span class="seg-btns" id="st-viewtog" role="group" aria-label="View as"><button type="button" class="btn btn-sm" data-act="setview" data-v="cards">Cards</button><button type="button" class="btn btn-sm" data-act="setview" data-v="table">Table</button></span>
      <button class="btn btn-primary admin-only" data-act="add">+ Add student</button>
      <button class="btn" data-act="csv">Download CSV</button>
      <button class="btn" data-act="print">Print list</button>
    </div>
    <div class="bulkbar admin-only" id="st-bulk" hidden>
      <b id="st-bulk-n"></b>
      <button class="btn btn-sm" data-act="bulk-add">Enrol in subject...</button>
      <button class="btn btn-sm" data-act="bulk-remove">Remove subject...</button>
      <button class="btn btn-sm" data-act="bulk-auto">Apply auto-assign rules</button>
      <button class="btn btn-sm" data-act="bulk-exc-on">Mark approved exception</button>
      <button class="btn btn-sm" data-act="bulk-exc-off">Clear exception</button>
      <button class="btn btn-sm btn-danger" data-act="bulk-del">Delete</button>
      <button class="btn btn-sm" data-act="bulk-clear">Clear selection</button>
    </div>
    <div class="table-wrap" id="st-table"></div>
    <div class="pager" id="st-pager"></div>`;
  const f = UI.f.students;
  const set = (id, key) => $(id, root).addEventListener('input', debounce((e) => { f[key] = e.target.value; f.page = 1; if (key === 'subject') f.group = ''; studentsRefresh(); }, 120));
  set('#st-q', 'q'); ['#st-cls:cls', '#st-grade:grade', '#st-stream:stream', '#st-subject:subject', '#st-group:group', '#st-status:status', '#st-sort:sort'].forEach((p) => {
    const [id, key] = p.split(':'); $(id, root).addEventListener('change', (e) => { f[key] = e.target.value; f.page = 1; if (key === 'subject') f.group = ''; studentsRefresh(); });
  });
  bindActions(root, {
    add: () => openStudentEditor(null),
    csv: () => csvStudents(filterStudents(f), 'students', null, { subject: f.subject, group: f.group, title: 'Student list' }),
    print: () => printHtml(studentListSheet(filterStudents(f), 'Student list', describeStudentFilter(f), { subject: f.subject, group: f.group })),
    edit: (t) => { UI.editing.students = t.dataset.id; studentsRefresh(true); },
    cancel: () => endEdit('students'),
    save: (t) => saveStudentInline(t.dataset.id),
    full: (t) => openStudentEditor(t.dataset.id),
    del: (t) => deleteStudents([t.dataset.id]),
    view: (t) => openStudentCard(t.dataset.id),
    showall: () => { f.show = true; f.page = 1; studentsRefresh(); },
    hidelist: () => { f.show = false; studentsRefresh(); },
    gallery: () => { Object.assign(f, { q: '', cls: '', grade: '', stream: '', subject: '', group: '', status: '', show: false, page: 1 }); studentsRefresh(); },
    galgrade: (t) => { Object.assign(f, { grade: t.dataset.grade, cls: '', page: 1 }); studentsRefresh(); },
    galclass: (t) => { Object.assign(f, { cls: t.dataset.cls, grade: '', page: 1 }); studentsRefresh(); },
    setview: (t) => { f.view = t.dataset.v; studentsRefresh(); },
    page: (t) => { f.page = Number(t.dataset.p); studentsRefresh(); },
    stusort: (t) => { const m = String(f.sort).match(/^col:(\w+):(asc|desc)$/); f.sort = `col:${t.dataset.key}:${m && m[1] === t.dataset.key && m[2] === 'asc' ? 'desc' : 'asc'}`; f.page = 1; studentsRefresh(); },
    'bulk-add': () => openBulkEnrolModal([...UI.selected], 'add'),
    'bulk-remove': () => openBulkEnrolModal([...UI.selected], 'remove'),
    'bulk-auto': async () => { const list = S.students.filter((s) => UI.selected.has(s.StudentID)); try { toast(describeAutoAssign(await autoAssignStudents(list)), 'success', 6000); } catch (e) { /* reported */ } },
    'bulk-exc-on': () => bulkException(true),
    'bulk-exc-off': () => bulkException(false),
    'bulk-del': () => deleteStudents([...UI.selected]),
    'bulk-clear': () => { UI.selected.clear(); studentsRefresh(); }
  });
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('[data-sel]')) { if (t.checked) UI.selected.add(t.dataset.id); else UI.selected.delete(t.dataset.id); updateBulkBar(); }
    if (t.matches('#st-selall')) {
      const ids = filterStudents(UI.f.students).map((s) => s.StudentID);
      ids.forEach((id) => (t.checked ? UI.selected.add(id) : UI.selected.delete(id)));
      studentsRefresh();
    }
  });
}

function describeStudentFilter(f) {
  const bits = [];
  if (f.cls) bits.push('Class ' + f.cls);
  if (f.grade) bits.push('Grade ' + f.grade);
  if (f.stream) bits.push(f.stream);
  if (f.subject) bits.push(f.subject + (f.group ? ' group ' + f.group : ''));
  if (f.status) bits.push('status: ' + f.status);
  if (f.q) bits.push(`search "${f.q}"`);
  return bits.join(' - ') || 'All students';
}

function updateBulkBar() {
  const bar = $('#st-bulk');
  if (!bar) return;
  bar.hidden = UI.selected.size === 0;
  $('#st-bulk-n').textContent = `${UI.selected.size} selected`;
}

function studentsRefresh() {
  const root = $('#view-students');
  const f = UI.f.students;
  const c = ctx();
  fillSelect($('#st-cls', root), S.classes.map((x) => x.ClassID), f.cls, 'All classes');
  fillSelect($('#st-grade', root), GRADES.map(String), f.grade, 'All grades');
  fillSelect($('#st-stream', root), [STREAM.LOWER, ...UPPER_STREAMS], f.stream, 'All streams');
  fillSelect($('#st-subject', root), S.subjects.map((s) => s.Name), f.subject, 'All subjects');
  fillSelect($('#st-group', root), f.subject ? groupCodesFor(f.subject) : [], f.group, f.subject ? 'All groups' : 'Group (pick subject)');
  $('#st-group', root).disabled = !f.subject;
  fillSelect($('#st-status', root), [
    { value: 'missing', label: 'Missing required' }, { value: 'extra', label: 'Takes extra subjects' }, { value: 'exception', label: 'Manual exception / note' },
    { value: 'ie', label: 'Intensive English' }, { value: 'nostream', label: 'Class has no stream' }, { value: 'ok', label: 'Compliant' }], f.status, 'Any status');
  if ($('#st-q', root) !== document.activeElement) $('#st-q', root).value = f.q;
  $('#st-sort', root).innerHTML = sortOptionsHtml(f.sort);

  const hasFilter = !!(f.q.trim() || f.cls || f.grade || f.stream || f.subject || f.group || f.status);
  const hidden = !hasFilter && !f.show;
  $$('[data-act="csv"], [data-act="print"]', root).forEach((b) => { b.disabled = hidden; });
  const list = hidden ? [] : filterStudents(f);
  const PAGE = 100;
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  if (f.page > pages) f.page = pages;
  const slice = list.slice((f.page - 1) * PAGE, f.page * PAGE);
  $('#st-summary', root).innerHTML = hidden ? `${S.students.length} students` : `${list.length} of ${S.students.length} students`
    + (!hasFilter && f.show ? ' <button type="button" class="btn btn-sm" data-act="hidelist">Hide names</button>' : '');
  const editing = UI.editing.students;
  const allSel = list.length > 0 && list.every((s) => UI.selected.has(s.StudentID));
  const view = f.view || (isAdmin() ? 'table' : 'cards');
  $('#st-back', root).hidden = hidden;
  $('#st-viewtog', root).hidden = hidden;
  $$('[data-act="setview"]', root).forEach((b) => b.classList.toggle('btn-primary', b.dataset.v === view));

  const rowHtml = (s) => {
    const ev = c.evals[s.StudentID];
    const std = ev.req.standard;
    const count = `<small class="muted" title="Enrolled subjects / standard for this grade and stream">${ev.count}${std ? ' / ' + std : ''}</small>`;
    if (editing === s.StudentID) {
      return `<tr class="editing" data-id="${esc(s.StudentID)}">
        <td class="admin-only"></td><td>${esc(s.StudentID)}</td>
        <td>${inputHtml({ f: 'Name', value: s.Name, w: 'w-name' })}</td>
        <td>${selectHtml({ f: 'Gender', opts: ['M', 'F'], value: s.Gender })}</td>
        <td>${selectHtml({ f: 'Class', opts: S.classes.map((x) => x.ClassID), value: s.Class })}</td>
        <td>${esc(ev.req.stream || '-')}</td>
        <td class="admin-only">${inputHtml({ f: 'BirthDate', type: 'date', value: s.BirthDate })}</td>
        <td><label class="check"><input type="checkbox" data-f="IntensiveEnglish" ${s.IntensiveEnglish ? 'checked' : ''}> IE</label></td>
        <td>${chipsHtml(s, ev)}</td>
        <td><label class="check"><input type="checkbox" data-f="ApprovedException" ${s.ApprovedException ? 'checked' : ''}> Approved exception</label>
          ${inputHtml({ f: 'SubjectOverrideNotes', value: s.SubjectOverrideNotes || '', ph: 'Override notes' })}</td>
        <td class="actions admin-only"><button class="btn btn-sm btn-primary" data-act="save" data-id="${esc(s.StudentID)}">Save</button> <button class="btn btn-sm" data-act="cancel">Cancel</button></td></tr>`;
    }
    return `<tr data-id="${esc(s.StudentID)}" class="${ev.issues.missing ? 'row-bad' : ''}">
      <td class="admin-only"><input type="checkbox" data-sel data-id="${esc(s.StudentID)}" ${UI.selected.has(s.StudentID) ? 'checked' : ''} aria-label="Select ${esc(s.Name)}"></td>
      <td><b>${esc(s.StudentID)}</b></td><td><button type="button" class="name-link" data-act="view" data-id="${esc(s.StudentID)}" title="Open subjects and exam slip">${esc(s.Name)}</button></td><td>${esc(s.Gender)}</td><td>${esc(s.Class)}</td>
      <td><small>${esc(ev.req.stream || s.Stream || '-')}</small></td>
      <td class="admin-only"><small>${esc(fmtBirth(s.BirthDate))}</small></td>
      <td>${s.IntensiveEnglish ? badge('IE', 'ie') : ''}</td>
      <td class="chips">${chipsHtml(s, ev)} ${count}</td>
      <td>${statusBadges(s, ev)}</td>
      <td class="actions"><span class="admin-only"><button class="btn btn-sm" data-act="full" data-id="${esc(s.StudentID)}">Subjects</button>
        <button class="btn btn-sm" data-act="edit" data-id="${esc(s.StudentID)}">Edit</button>
        <button class="btn btn-sm btn-danger-ghost" data-act="del" data-id="${esc(s.StudentID)}" aria-label="Delete ${esc(s.Name)}">Delete</button></span></td></tr>`;
  };

  if (hidden) {
    const tiles = gradeList().map((g) => {
      const inGrade = S.students.filter((x) => Number(x.Grade) === g);
      const m = inGrade.filter((x) => String(x.Gender).toUpperCase() === 'M').length;
      const fe = inGrade.filter((x) => String(x.Gender).toUpperCase() === 'F').length;
      return `<div class="gal-tile"><button type="button" class="gal-main" data-act="galgrade" data-grade="${g}"><span class="gal-g">Grade ${g}</span><span class="gal-n">${inGrade.length} students</span><span class="muted small">${m} boys &middot; ${fe} girls</span></button>
        <div class="gal-classes">${gradeClasses(g).map((cl) => `<button type="button" class="chip chip-btn" data-act="galclass" data-cls="${esc(cl.ClassID)}">${esc(cl.ClassID)} <small>${(c.studentsByClass[cl.ClassID] || []).length}</small></button>`).join('')}</div></div>`;
    }).join('');
    $('#st-table', root).innerHTML = `<div class="gal-head"><h2>Students</h2><p class="muted">Choose a grade or a class. Names appear only after you choose, search, or show everyone.</p></div>
      <div class="gal-grid">${tiles}<div class="gal-tile gal-all"><button type="button" class="gal-main" data-act="showall"><span class="gal-g">All students</span><span class="gal-n">${S.students.length} students</span><span class="muted small">every grade and class</span></button></div></div>`;
    $('#st-pager', root).innerHTML = '';
    updateBulkBar();
    return;
  }
  if (view === 'cards') {
    const grouped = ['class', 'm', 'f'].includes(f.sort);
    const secs = grouped ? listSections(slice, { subject: f.subject, group: f.group }) : [{ label: '', students: slice }];
    const card = (s) => {
      const g = String(s.Gender || '').toUpperCase();
      const init = String(s.Name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
      return `<button type="button" class="stu-card" data-act="view" data-id="${esc(s.StudentID)}" title="Open subjects and exam slip"><span class="avatar av-${g === 'F' ? 'f' : 'm'}" aria-hidden="true">${esc(init)}</span>
        <span class="sc-main"><b>${esc(s.Name)}</b><small>${esc(s.StudentID)} &middot; ${esc(s.Class)}${s.IntensiveEnglish ? ' &middot; IE' : ''}</small></span>${s.SportHouse ? `<span class="badge house">${esc(s.SportHouse)}</span>` : ''}</button>`;
    };
    $('#st-table', root).innerHTML = secs.map((sec) => `${sec.label ? `<h3 class="gal-sec">${esc(sec.label)} <small class="muted">${sec.students.length}</small></h3>` : ''}<div class="card-grid">${sec.students.map(card).join('')}</div>`).join('') || '<p class="empty">No students match.</p>';
    $('#st-pager', root).innerHTML = pages > 1
      ? Array.from({ length: pages }, (_, i) => `<button class="btn btn-sm ${i + 1 === f.page ? 'btn-primary' : ''}" data-act="page" data-p="${i + 1}">${i + 1}</button>`).join('')
      : '';
    updateBulkBar();
    return;
  }
  const cur = String(f.sort).match(/^col:(\w+):(asc|desc)$/);
  const stuTh = (key, label, cls = '') => {
    const on = cur && cur[1] === key;
    return `<th class="${cls}" aria-sort="${on ? (cur[2] === 'asc' ? 'ascending' : 'descending') : 'none'}"><button type="button" class="sort-btn ${on ? 'sorted-' + cur[2] : ''}" data-act="stusort" data-key="${key}">${label}<span class="sort-ind" aria-hidden="true"></span></button></th>`;
  };
  $('#st-table', root).innerHTML = `<table class="data students-table"><thead><tr>
      <th class="admin-only"><input type="checkbox" id="st-selall" ${allSel ? 'checked' : ''} aria-label="Select all filtered"></th>
      ${stuTh('id', 'ID')}${stuTh('name', 'Name')}${stuTh('gender', 'Sex')}${stuTh('class', 'Class')}${stuTh('stream', 'Stream')}${stuTh('born', 'Born', 'admin-only')}${stuTh('ie', 'IE')}${stuTh('subjects', 'Subjects <small class="muted">(ID + group)</small>')}${stuTh('status', 'Status')}<th></th></tr></thead>
      <tbody>${slice.map(rowHtml).join('') || '<tr><td colspan="11" class="empty">No students match.</td></tr>'}</tbody></table>`;
  $('#st-pager', root).innerHTML = pages > 1
    ? Array.from({ length: pages }, (_, i) => `<button class="btn btn-sm ${i + 1 === f.page ? 'btn-primary' : ''}" data-act="page" data-p="${i + 1}">${i + 1}</button>`).join('')
    : '';
  updateBulkBar();
}

/** Callout box for one student: every subject taken, exam schedule, and the print buttons. */
function openStudentCard(sid) {
  const c = ctx();
  const st = c.studentById[sid];
  if (!st) return null;
  const ev = c.evals[sid];
  const rows = studentSubjectRows(sid);
  const exams = examsForStudent(c, sid);
  const venueOf = (e) => (c.venueById[e.VenueID] || {}).Name || e.VenueID || '';
  const missing = !ev.hasException && ev.missing.length ? `<p class="sheet-warn">Still to be chosen: ${esc(ev.missing.map(missingLabel).join('; '))}</p>` : '';
  return openModal({
    title: st.Name, wide: true,
    body: `
      <p class="muted">${esc(studentInfoLine(st, ev))}${isAdmin() && fmtBirth(st.BirthDate) ? ' - Born ' + esc(fmtBirth(st.BirthDate)) : ''}</p>
      <p>${statusBadges(st, ev)}</p>
      ${studentExtras(st).length ? `<dl class="kv-list">${studentExtras(st).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>` : ''}
      <h3>Subjects taken (${ev.count}${ev.req.standard ? ' of ' + ev.req.standard : ''})</h3>
      <table class="data"><thead><tr><th class="num">#</th><th>ID</th><th>Subject</th><th>Group</th><th>Teacher</th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr><td class="num">${i + 1}</td><td><b>${esc(r.id)}</b></td><td>${esc(r.name)}${r.extra ? ' ' + badge('Extra', 'extra') : ''}</td><td>${esc(r.group)}</td>
        <td>${r.teachers.length ? esc(r.teachers.map(fullName).join(', ')) : '<span class="muted">no teacher mapped</span>'}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No subjects enrolled.</td></tr>'}</tbody></table>
      ${missing}
      <h3>Exam schedule</h3>
      <table class="data"><thead><tr><th>Date</th><th>Time</th><th>Paper</th><th>Venue</th></tr></thead><tbody>
      ${exams.map((e) => `<tr><td>${esc(fmtDate(e.Date))}</td><td>${esc(e.StartTime)}-${esc(e.EndTime)}</td><td>${esc(examLabel(e))}</td><td>${esc(venueOf(e))}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No exams scheduled yet.</td></tr>'}</tbody></table>`,
    footer: [
      { label: 'Print exam slip', kind: 'primary', onClick: () => { printHtml(slipPagesHtml([sid])); return false; } },
      { label: 'Print subject list', onClick: () => { printHtml(studentSubjectSheetHtml(sid)); return false; } },
      { label: 'Download CSV', onClick: () => { csvStudentSheet(sid); return false; } },
      ...(isAdmin() ? [{ label: 'Edit subjects', onClick: (api) => { api.close(); openStudentEditor(sid); return false; } }] : []),
      { label: 'Close' }
    ]
  });
}

async function saveStudentInline(id) {
  const row = $(`#st-table tr[data-id="${CSS.escape(id)}"]`);
  const v = rowValues(row);
  const prev = ctx().studentById[id];
  if (!v.Name) { toast('Name is required.', 'error'); return; }
  const cls = ctx().classById[v.Class];
  const grade = gradeOfClass(v.Class);
  const data = {
    ...stripMeta(prev), Name: v.Name,
    Gender: v.Gender, Class: v.Class, Grade: grade, BirthDate: v.BirthDate || '',
    IntensiveEnglish: !!v.IntensiveEnglish, ApprovedException: !!v.ApprovedException, SubjectOverrideNotes: v.SubjectOverrideNotes || ''
  };
  data.Stream = grade >= 7 && grade <= 9 ? STREAM.LOWER : (v.Class !== prev.Class ? ((cls && cls.Stream) || '') : prev.Stream || (cls && cls.Stream) || '');
  try {
    await saveDoc('students', id, data);
    endEdit('students');
    toast('Student saved.', 'success');
    if (!prev.IntensiveEnglish && data.IntensiveEnglish && grade >= 7 && grade <= 9 && !data.ApprovedException) {
      const ok = await confirmDialog(`Apply the Intensive English rule to <b>${esc(data.Name)}</b> now? History, Arabic Foreign Language, Islamic History and English First/Second Language will be removed and IE - Grammar, Listening and Reading added.`, { okLabel: 'Apply IE rule' });
      if (ok) {
        const r = autoAssignEnrolment(data, ctx().classById[data.Class], ctx().subjectByName);
        await mergeDoc('students', id, { EnrolledSubjects: r.enrolled });
        toast('Intensive English rule applied.', 'success');
      }
    }
  } catch (e) { /* reported */ }
}

function stripMeta(o) { const x = { ...o }; Object.keys(x).forEach((k) => { if (k.startsWith('_')) delete x[k]; }); return x; }

async function deleteStudents(ids) {
  if (!ids.length) return;
  requireAdmin();
  const ok = await confirmDialog(`Delete <b>${ids.length}</b> student record(s)? They are also removed from exam seat lists the next time lists are re-matched.`, { danger: true, okLabel: 'Delete' });
  if (!ok) return;
  try {
    await runBatch(ids.map((id) => ({ type: 'delete', col: COL.students, id: docId(id) })));
    ids.forEach((id) => UI.selected.delete(id));
    toast(`${ids.length} student(s) deleted.`, 'success');
  } catch (e) { /* reported */ }
}

async function bulkException(on) {
  const ids = [...UI.selected];
  if (!ids.length) return;
  try {
    await runBatch(ids.map((id) => ({ type: 'merge', col: COL.students, id: docId(id), data: { ApprovedException: on } })));
    toast(`${ids.length} student(s) ${on ? 'marked as approved exception' : 'exception cleared'}.`, 'success');
  } catch (e) { /* reported */ }
}

function openBulkEnrolModal(ids, mode) {
  if (!ids.length) return;
  requireAdmin();
  const adding = mode === 'add';
  const m = openModal({
    title: adding ? `Enrol ${ids.length} student(s) in a subject` : `Remove a subject from ${ids.length} student(s)`,
    body: `<div class="form-grid">
      <div class="full"><label class="lbl" for="be-sub">Subject</label><select id="be-sub" class="cell-input">${options(S.subjects.map((s) => s.Name), '')}</select></div>
      ${adding ? `<div><label class="lbl" for="be-grp">Group code</label><input id="be-grp" class="cell-input" list="be-dl"><datalist id="be-dl"></datalist></div>
      <div class="check-wrap"><label class="check"><input type="checkbox" id="be-over" checked> Overwrite the group if already enrolled</label></div>` : ''}
      <div class="full note">Students with an approved exception are changed too - this is a manual action. Extra subjects are allowed and will be tagged, not blocked.</div></div>`,
    footer: [
      { label: 'Cancel' },
      {
        label: adding ? 'Enrol' : 'Remove', kind: 'primary',
        onClick: async () => {
          const sub = $('#be-sub', m.el).value;
          const grp = adding ? ($('#be-grp', m.el).value.trim() || defaultGroupFor(ctx().subjectByName[sub])) : '';
          const over = adding && $('#be-over', m.el).checked;
          const ops = [];
          for (const id of ids) {
            const st = ctx().studentById[id];
            if (!st) continue;
            const e = { ...(st.EnrolledSubjects || {}) };
            if (adding) { if (e[sub] === undefined || over) e[sub] = grp; else continue; }
            else { if (e[sub] === undefined) continue; delete e[sub]; }
            ops.push({ type: 'merge', col: COL.students, id: docId(id), data: { EnrolledSubjects: e } });
          }
          if (ops.length) await runBatch(ops);
          toast(`${ops.length} student(s) updated.`, 'success');
        }
      }
    ],
    onOpen: (api) => {
      if (!adding) return;
      const upd = () => {
        const sub = $('#be-sub', api.el).value;
        $('#be-dl', api.el).innerHTML = groupCodesFor(sub).map((g) => `<option value="${esc(g)}">`).join('');
        $('#be-grp', api.el).value = defaultGroupFor(ctx().subjectByName[sub]);
      };
      $('#be-sub', api.el).addEventListener('change', upd); upd();
    }
  });
}

/* ---------- Full student editor (subjects, manual override) ---------- */

/** Distinct values already used for a student field, offered as suggestions (houses, clubs, nationalities). */
function distinctValues(field) { return uniq(S.students.map((x) => x[field]).filter(Boolean)).sort(natCompare); }

function propRowHtml(k, v) {
  return `<div class="prop-row"><input class="cell-input" data-pk value="${esc(k)}" placeholder="Property name" aria-label="Property name"><input class="cell-input" data-pv value="${esc(v)}" placeholder="Value" aria-label="Property value"><button type="button" class="btn btn-sm btn-danger-ghost" data-rmprop aria-label="Remove property">&times;</button></div>`;
}

/** Sport house, club, nationality and any custom properties as a short line / list. */
function studentExtras(st) {
  const items = [['Sport house', st.SportHouse], ['Club', st.Club], ['Nationality', st.Nationality], ...Object.entries(st.Props || {})].filter(([, v]) => v);
  return items;
}

function openStudentEditor(id) {
  requireAdmin();
  const c = ctx();
  const isNew = !id;
  const st = isNew
    ? { StudentID: '', Name: '', Gender: 'M', Class: UI.f.students.cls || (S.classes[0] || {}).ClassID || '', Grade: null, Stream: '', IntensiveEnglish: false, BirthDate: '', SportHouse: '', Club: '', Nationality: '', Props: {}, EnrolledSubjects: {}, SubjectOverrideNotes: '', ApprovedException: false }
    : stripMeta(c.studentById[id]);
  const order = SUBJECT_ORDER();
  const allSubs = [...S.subjects.map((s) => s.Name)];
  Object.keys(st.EnrolledSubjects || {}).forEach((n) => { if (!allSubs.includes(n)) allSubs.push(n); });
  allSubs.sort((a, b) => (order[a] ?? 99) - (order[b] ?? 99));

  const enrolRows = allSubs.map((n, i) => {
    const g = (st.EnrolledSubjects || {})[n];
    const groups = groupCodesFor(n);
    return `<div class="enrol-row" data-sub="${esc(n)}">
      <label class="check"><input type="checkbox" data-en ${g !== undefined ? 'checked' : ''}> <span>${esc(n)}</span></label>
      <input class="cell-input grp" data-grp list="dl-en-${i}" value="${esc(g !== undefined ? g : defaultGroupFor(c.subjectByName[n] || { Name: n }))}" aria-label="Group for ${esc(n)}">
      <datalist id="dl-en-${i}">${groups.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      <span class="enrol-tag"></span></div>`;
  }).join('');

  let root = null;
  const m = openModal({
    title: isNew ? 'Add student' : `${st.Name} - ${st.StudentID}`,
    wide: true,
    body: `
      <div class="editor-grid">
        <div>
          <div class="form-grid">
            <div><label class="lbl" for="se-id">StudentID</label><input id="se-id" class="cell-input" value="${esc(st.StudentID)}" ${isNew ? '' : 'readonly'} placeholder="e.g. IS4418"></div>
            <div><label class="lbl" for="se-gender">Gender</label><select id="se-gender" class="cell-input">${options(['M', 'F'], st.Gender)}</select></div>
            <div class="full"><label class="lbl" for="se-name">Name</label><input id="se-name" class="cell-input" value="${esc(st.Name)}"></div>
            <div><label class="lbl" for="se-class">Class</label><select id="se-class" class="cell-input">${options(S.classes.map((x) => x.ClassID), st.Class)}</select></div>
            <div><label class="lbl" for="se-stream">Stream</label><select id="se-stream" class="cell-input"></select></div>
            <div><label class="lbl" for="se-birth">Birth date</label><input id="se-birth" type="date" class="cell-input" value="${esc(st.BirthDate || '')}"></div>
            <div class="check-wrap"><label class="check"><input type="checkbox" id="se-ie" ${st.IntensiveEnglish ? 'checked' : ''}> Intensive English (Grades 7-9)</label></div>
            <div class="full check-wrap"><label class="check"><input type="checkbox" id="se-exc" ${st.ApprovedException ? 'checked' : ''}> <b>Approved exception</b> - do not flag missing subjects, skip auto-assign</label></div>
            <div><label class="lbl" for="se-house">Sport house</label><input id="se-house" class="cell-input" list="dl-houses" value="${esc(st.SportHouse || '')}" placeholder="e.g. Red"><datalist id="dl-houses">${distinctValues('SportHouse').map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div>
            <div><label class="lbl" for="se-club">Club</label><input id="se-club" class="cell-input" list="dl-clubs" value="${esc(st.Club || '')}" placeholder="e.g. Robotics"><datalist id="dl-clubs">${distinctValues('Club').map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div>
            <div><label class="lbl" for="se-nat">Nationality</label><input id="se-nat" class="cell-input" list="dl-nats" value="${esc(st.Nationality || '')}" placeholder="e.g. Malaysian"><datalist id="dl-nats">${distinctValues('Nationality').map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div>
            <div class="full"><span class="lbl">More properties</span>
              <div id="se-props">${Object.entries(st.Props || {}).map(([k, v]) => propRowHtml(k, v)).join('')}</div>
              <button type="button" class="btn btn-sm" id="se-addprop">+ Add property</button>
              <div class="muted small">Any extra detail you want to keep for this student, for example Bus route or Allergy.</div></div>
            <div class="full"><label class="lbl" for="se-notes">Subject override notes</label><textarea id="se-notes" class="cell-input" rows="2" placeholder="Reason for the manual exception">${esc(st.SubjectOverrideNotes || '')}</textarea></div>
          </div>
          <div class="panel-sub" id="se-status"></div>
        </div>
        <div>
          <div class="btn-row"><button type="button" class="btn btn-sm" id="se-auto">Apply auto-assign rules</button><button type="button" class="btn btn-sm" id="se-clear">Clear all</button></div>
          <div class="enrol-grid" id="se-enrol">${enrolRows}</div>
        </div>
      </div>`,
    footer: [
      { label: 'Cancel' },
      {
        label: isNew ? 'Add student' : 'Save changes', kind: 'primary',
        onClick: async () => {
          const d = readDraft();
          const sid = $('#se-id', root).value.trim();
          if (!sid) { toast('StudentID is required.', 'error'); return false; }
          if (isNew && ctx().studentById[sid]) { toast(`StudentID ${sid} already exists.`, 'error'); return false; }
          if (!d.Name) { toast('Name is required.', 'error'); return false; }
          if (!d.Class) { toast('Pick a class.', 'error'); return false; }
          const data = { ...st, ...d, StudentID: sid };
          await saveDoc('students', sid, data);
          toast(isNew ? 'Student added.' : 'Student saved.', 'success');
        }
      }
    ],
    onOpen: (api) => { root = api.el; wire(api); }
  });

  function readDraft() {
    const cls = $('#se-class', root).value;
    const grade = gradeOfClass(cls);
    const enrolled = {};
    $$('.enrol-row', root).forEach((r) => {
      if ($('[data-en]', r).checked) enrolled[r.dataset.sub] = $('[data-grp]', r).value.trim() || defaultGroupFor(c.subjectByName[r.dataset.sub] || { Name: r.dataset.sub });
    });
    return {
      Name: $('#se-name', root).value.trim(), Gender: $('#se-gender', root).value, Class: cls, Grade: grade,
      Stream: grade >= 7 && grade <= 9 ? STREAM.LOWER : $('#se-stream', root).value,
      BirthDate: $('#se-birth', root).value, IntensiveEnglish: $('#se-ie', root).checked,
      SportHouse: $('#se-house', root).value.trim(), Club: $('#se-club', root).value.trim(), Nationality: $('#se-nat', root).value.trim(),
      Props: Object.fromEntries($$('.prop-row', root).map((r) => [$('[data-pk]', r).value.trim(), $('[data-pv]', r).value.trim()]).filter(([k]) => k)),
      ApprovedException: $('#se-exc', root).checked, SubjectOverrideNotes: $('#se-notes', root).value.trim(), EnrolledSubjects: enrolled
    };
  }

  function wire(api) {
    const streamSel = $('#se-stream', api.el);
    const syncStream = (reset) => {
      const cls = $('#se-class', api.el).value;
      const grade = gradeOfClass(cls);
      if (grade >= 7 && grade <= 9) { streamSel.innerHTML = options([STREAM.LOWER], STREAM.LOWER); streamSel.disabled = true; return; }
      streamSel.disabled = false;
      const cur = reset ? ((c.classById[cls] || {}).Stream || '') : (streamSel.value || st.Stream || (c.classById[cls] || {}).Stream || '');
      streamSel.innerHTML = options(UPPER_STREAMS, cur, { blank: '- not set -' });
    };
    syncStream(false);
    const live = () => {
      const d = readDraft();
      const ev = evaluateStudent({ ...st, ...d }, c.classById[d.Class]);
      const tags = {};
      ev.extras.forEach((x) => { tags[x] = 'extra'; });
      $$('.enrol-row', api.el).forEach((r) => {
        const n = r.dataset.sub;
        const tag = $('.enrol-tag', r);
        tag.innerHTML = tags[n] ? badge('Extra', 'extra') : (ev.req.core.includes(n) ? badge('Core', 'core') : '');
        r.classList.toggle('on', $('[data-en]', r).checked);
      });
      $('#se-status', api.el).innerHTML = `
        <h3>Curriculum check <small class="muted">${esc(ev.req.mode === 'unassigned' ? 'stream not set' : (ev.req.stream || '') + (ev.req.ie ? ' + Intensive English' : ''))}</small></h3>
        ${ev.req.mode === 'unassigned' ? '<p class="text-warn">Pick a stream (Science or Humanities) to check the rules for this Grade 10-11 student.</p>' : `
        <p><b>${ev.count}</b> subject(s) enrolled &middot; standard ${ev.req.standard}${ev.extras.length ? ` &middot; ${badge(ev.extras.length + ' extra', 'extra')}` : ''}${d.ApprovedException ? ' ' + badge('Exception', 'exc') : ''}</p>
        ${ev.missing.length ? `<ul class="warn-list ${d.ApprovedException ? 'muted-list' : ''}">${ev.missing.map((x) => `<li>${esc(missingLabel(x))}${x.type === 'slot' ? ` <small>(${esc(x.options.join(' / '))})</small>` : ''}</li>`).join('')}</ul>` : '<p class="text-ok">All required subjects and track choices are covered.</p>'}
        ${ev.ieConflicts.length ? `<p class="text-warn">Intensive English students should not take: ${esc(ev.ieConflicts.join(', '))}</p>` : ''}`}`;
    };
    api.el.addEventListener('input', live);
    api.el.addEventListener('change', (e) => { if (e.target.id === 'se-class') syncStream(true); live(); });
    $('#se-auto', api.el).addEventListener('click', () => {
      const d = readDraft();
      const r = autoAssignEnrolment({ ...st, ...d }, c.classById[d.Class], c.subjectByName);
      $$('.enrol-row', api.el).forEach((row) => {
        const n = row.dataset.sub;
        const on = r.enrolled[n] !== undefined;
        $('[data-en]', row).checked = on;
        if (on) $('[data-grp]', row).value = r.enrolled[n];
      });
      live();
      toast(r.req.mode === 'unassigned' ? 'Set a stream first to apply Grade 10-11 rules.' : `Added ${r.added.length}, removed ${r.removed.length} subject(s).`, 'info');
    });
    $('#se-addprop', api.el).addEventListener('click', () => {
      $('#se-props', api.el).insertAdjacentHTML('beforeend', propRowHtml('', ''));
      const rows = $$('.prop-row', api.el); const last = rows[rows.length - 1];
      if (last) $('[data-pk]', last).focus();
    });
    api.el.addEventListener('click', (e) => { const b = e.target.closest('[data-rmprop]'); if (b) { b.closest('.prop-row').remove(); live(); } });
    $('#se-clear', api.el).addEventListener('click', () => { $$('[data-en]', api.el).forEach((i) => { i.checked = false; }); live(); });
    live();
  }
}

/* =====================================================================
   8. Generic editable grid + Classes / Subjects / Staff / Teaching
   ===================================================================== */

function gridHtml({ cols, rows, key, editingId, blank, rowClass, actions, empty = 'Nothing here yet.' }) {
  const head = cols.map((c) => `<th class="${c.cls || ''} ${c.admin ? 'admin-only' : ''}">${c.h || ''}</th>`).join('') + '<th class="admin-only"></th>';
  const renderRow = (r, isNew) => {
    const editing = isNew || key(r) === editingId;
    const cells = cols.map((c) => `<td class="${c.cls || ''} ${c.admin ? 'admin-only' : ''}">${editing && c.edit ? c.edit(r, isNew) : c.cell(r, isNew)}</td>`).join('');
    const act = editing
      ? `<button class="btn btn-sm btn-primary" data-act="save" data-id="${esc(isNew ? '__new__' : key(r))}">Save</button> <button class="btn btn-sm" data-act="cancel">Cancel</button>`
      : actions(r);
    return `<tr data-id="${esc(isNew ? '__new__' : key(r))}" class="${editing ? 'editing' : (rowClass ? rowClass(r) : '')}">${cells}<td class="actions admin-only">${act}</td></tr>`;
  };
  let body = (editingId === '__new__' && blank ? renderRow(blank(), true) : '') + rows.map((r) => renderRow(r, false)).join('');
  if (!body) body = `<tr><td colspan="${cols.length + 1}" class="empty">${empty}</td></tr>`;
  return `<table class="data"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

const rowOf = (container, id) => $(`tr[data-id="${CSS.escape(id)}"]`, container);

/* ---------- Classes ---------- */

function classesBuild() {
  const root = $('#view-classes');
  root.innerHTML = `
    <div class="toolbar">
      <span class="muted" id="cl-summary"></span><span class="spacer"></span>
      <button class="btn btn-primary admin-only" data-act="bulk">Bulk class &amp; stream assignment</button>
      <button class="btn admin-only" data-act="add">+ Add class</button>
    </div>
    <p class="muted small">ClassIDs are normalised: <code>10AG</code> in a student or assignment list matches <code>10G</code> here. Grades 7-9 are always <b>Lower</b>; Grades 10-11 need a stream (Science or Humanities).</p>
    <div class="table-wrap" id="cl-table"></div>`;
  bindActions(root, {
    bulk: () => openBulkStreamModal(),
    add: () => { UI.editing.classes = '__new__'; classesRefresh(); },
    edit: (t) => { UI.editing.classes = t.dataset.id; classesRefresh(); },
    cancel: () => endEdit('classes'),
    save: (t) => saveClass(t.dataset.id),
    stream: (t) => openBulkStreamModal([t.dataset.id]),
    del: (t) => deleteClass(t.dataset.id)
  });
}

function classesRefresh() {
  const c = ctx();
  $('#cl-summary').textContent = `${S.classes.length} classes, ${S.students.length} students`;
  $('#cl-table').innerHTML = gridHtml({
    rows: S.classes, key: (r) => r.ClassID, editingId: UI.editing.classes,
    blank: () => ({ ClassID: '', ClassName: '', Grade: null, Section: '', Stream: '', HomeroomTeacherCode: '', Capacity: null }),
    empty: 'No classes yet. Use Seed Sample Data or Import.',
    cols: [
      { h: 'Class', cell: (r) => `<b>${esc(r.ClassID)}</b>`, edit: (r, n) => n ? inputHtml({ f: 'ClassID', ph: 'e.g. 10G', w: 'w-sm' }) : `<b>${esc(r.ClassID)}</b>` },
      { h: 'Class name', cell: (r) => (r.ClassName ? esc(r.ClassName) : '<span class="muted">-</span>'), edit: (r) => inputHtml({ f: 'ClassName', value: r.ClassName || '', ph: 'e.g. Ibnu Nafis', w: 'w-name' }) },
      { h: 'Grade', cell: (r) => esc(r.Grade) },
      { h: 'Section', cell: (r) => esc(r.Section || sectionOfClass(r.ClassID)) },
      {
        h: 'Stream', cell: (r) => r.Stream ? badge(r.Stream, r.Stream === STREAM.LOWER ? 'ie' : 'core') : (Number(r.Grade) >= 10 ? badge('not set', 'warn') : ''),
        edit: (r, n) => (!n && Number(r.Grade) <= 9) ? badge(STREAM.LOWER, 'ie') : selectHtml({ f: 'Stream', opts: n ? [STREAM.LOWER, ...UPPER_STREAMS] : UPPER_STREAMS, value: r.Stream, blank: n ? '- by grade -' : '- not set -' })
      },
      {
        h: 'Homeroom teacher', cell: (r) => r.HomeroomTeacherCode ? `${teacherTag(r.HomeroomTeacherCode)} <small class="muted">${esc(teacherName(r.HomeroomTeacherCode))}</small>` : '<span class="muted">-</span>',
        edit: (r) => selectHtml({ f: 'HomeroomTeacherCode', opts: teacherOptions(teachingStaff().concat(S.staff.filter((s) => s.TeacherCode === r.HomeroomTeacherCode && !isTeachingRole(s.Role)))), value: r.HomeroomTeacherCode, blank: '- none -' })
      },
      { h: 'Capacity', cls: 'num', cell: (r) => (r.Capacity ?? '-'), edit: (r) => inputHtml({ f: 'Capacity', type: 'number', value: r.Capacity ?? '', w: 'w-sm' }) },
      {
        h: 'Students', cell: (r) => { const n = (c.studentsByClass[r.ClassID] || []).length; return Number(r.Capacity) ? bar(n, Number(r.Capacity)) : `${n}`; }
      },
      {
        h: 'Needs attention', cell: (r) => {
          const list = c.studentsByClass[r.ClassID] || [];
          const m = list.filter((s) => c.evals[s.StudentID].issues.missing).length;
          return m ? badge(`${m} missing`, 'bad') : (list.length ? badge('OK', 'ok') : '');
        }
      }
    ],
    actions: (r) => `<button class="btn btn-sm" data-act="stream" data-id="${esc(r.ClassID)}">Assign stream</button>
      <button class="btn btn-sm" data-act="edit" data-id="${esc(r.ClassID)}">Edit</button>
      <button class="btn btn-sm btn-danger-ghost" data-act="del" data-id="${esc(r.ClassID)}">Delete</button>`
  });
}

async function saveClass(id) {
  const row = rowOf($('#cl-table'), id);
  const v = rowValues(row);
  const isNew = id === '__new__';
  const c = ctx();
  const cid = isNew ? normalizeClassId(v.ClassID, S.classes.map((x) => x.ClassID)) : id;
  if (!/^\d{1,2}[A-Z]+$/.test(cid)) { toast('ClassID must look like 10G or 11IN (grade + letters).', 'error'); return; }
  const grade = gradeOfClass(cid);
  if (grade < 7 || grade > 11) { toast('Grade must be between 7 and 11.', 'error'); return; }
  if (isNew && c.classById[cid]) { toast(`Class ${cid} already exists.`, 'error'); return; }
  const prev = c.classById[cid];
  const stream = grade <= 9 ? STREAM.LOWER : (v.Stream || '');
  const data = { ClassID: cid, ClassName: String(v.ClassName || '').trim().slice(0, 60), Grade: grade, Section: sectionOfClass(cid), Stream: stream, HomeroomTeacherCode: v.HomeroomTeacherCode || '', Capacity: v.Capacity === null ? null : Number(v.Capacity) };
  try {
    const ops = [{ type: 'set', col: COL.classes, id: docId(cid), data }];
    let moved = 0;
    if (prev && prev.Stream !== stream) {
      (c.studentsByClass[cid] || []).forEach((s) => { if (s.Stream !== stream) { ops.push({ type: 'merge', col: COL.students, id: docId(s.StudentID), data: { Stream: stream } }); moved++; } });
    }
    await runBatch(ops);
    endEdit('classes');
    toast(moved ? `Class saved. Stream updated for ${moved} student(s). Use "Assign stream" to also fill Core subjects.` : 'Class saved.', 'success', 5000);
  } catch (e) { /* reported */ }
}

async function deleteClass(id) {
  const n = (ctx().studentsByClass[id] || []).length;
  const ok = await confirmDialog(`Delete class <b>${esc(id)}</b>?${n ? ` It still has <b>${n}</b> student(s); their records are kept but will point to a class that no longer exists.` : ''}`, { danger: true, okLabel: 'Delete' });
  if (ok) { try { await removeDoc('classes', id); toast('Class deleted.', 'success'); } catch (e) { /* reported */ } }
}

/* ---------- Subjects ---------- */

/** Subjects offered to a grade: those in the curriculum rules, plus any already assigned or examined there. */
function offeredSubjects(grade) {
  const g = Number(grade);
  if (!g) return [];
  const names = new Set(subjectsOfferedToGrade(g));
  // A subject with its own "offered to grades" list (set in Subjects > Manage) follows that list instead of the curriculum default.
  S.subjects.forEach((sub) => {
    if (!Array.isArray(sub.OfferedGrades) || !sub.OfferedGrades.length) return;
    if (sub.OfferedGrades.map(Number).includes(g)) names.add(sub.Name); else names.delete(sub.Name);
  });
  const c = ctx();
  S.assignments.forEach((a) => {
    if (Number(a.Grade) === g || gradeOfClass(normalizeClassId(a.Class, Object.keys(c.classById))) === g) { const sub = c.subjectById[a.SubjectID]; if (sub) names.add(sub.Name); }
  });
  S.exams.forEach((e) => { if (Number(e.Grade) === g && c.subjectById[e.SubjectID]) names.add(c.subjectById[e.SubjectID].Name); });
  return S.subjects.filter((sub) => names.has(sub.Name)).sort(SORTERS.subjects);
}

const gradeClasses = (g) => S.classes.filter((cl) => Number(cl.Grade) === Number(g)).sort(SORTERS.classes);
/** Grades a subject is offered to: its own list if the admin set one, else the curriculum rules. */
const subjectGrades = (sub) => (Array.isArray(sub.OfferedGrades) && sub.OfferedGrades.length
  ? sub.OfferedGrades.map(Number).sort((a, b) => a - b)
  : GRADES.filter((x) => subjectsOfferedToGrade(x).includes(sub.Name)));
/** Classes of a grade that take a subject (all of them unless the admin restricted the subject to some classes). */
const classOffered = (sub, classId) => !sub || !Array.isArray(sub.OfferedClasses) || !sub.OfferedClasses.length || sub.OfferedClasses.includes(classId);
const subjectIsWholeGrade = (sub) => !!sub && (sub.WholeGrade === true || WHOLE_GRADE_SUBJECTS.includes(sub.Name));

function subjectsBuild() {
  const root = $('#view-subjects');
  const f = UI.f.subjects;
  root.innerHTML = `
    <div class="toolbar">
      <label class="lbl-inline" for="sj-grade"><b>Step 1</b> Grade</label>
      <select id="sj-grade" class="cell-input" aria-label="Grade"></select>
      <span class="muted" id="sj-summary"></span><span class="spacer"></span>
      <button class="btn admin-only" data-act="manage" id="sj-manage"></button>
      <button class="btn btn-primary admin-only" data-act="add" id="sj-add" hidden>+ Add subject</button>
    </div>
    <p class="muted small" id="sj-help"></p>
    <div id="sj-pe"></div>
    <div class="table-wrap" id="sj-table"></div>`;
  $('#sj-grade', root).addEventListener('change', (e) => { f.grade = e.target.value; f.manage = false; subjectsRefresh(); });
  bindActions(root, {
    add: () => openSubjectEditor(null),
    edit: (t) => openSubjectEditor(t.dataset.id),
    del: (t) => deleteSubject(t.dataset.id),
    papers: (t) => openPapersEditor(t.dataset.id, Number(f.grade)),
    assign: (t) => openSubjectAssign(t.dataset.id, Number(f.grade)),
    pickgrade: (t) => { f.grade = t.dataset.g; f.manage = false; subjectsRefresh(); },
    manage: () => { f.manage = !f.manage; subjectsRefresh(); },
    addpe: async () => {
      try { await saveDoc('subjects', 'PE', { SubjectID: 'PE', Name: 'Physical Education', Groups: {}, ExamPapers: ['Paper 1'], ExamPapersByGrade: {}, OfferedGrades: [7, 8, 9, 10, 11], OfferedClasses: [], WholeGrade: true }); toast('Physical Education (PE) added for Grades 7 to 11.', 'success'); } catch (e) { /* reported */ }
    }
  });
}

function subjectsRefresh() {
  const c = ctx();
  const f = UI.f.subjects;
  const g = Number(f.grade) || 0;
  fillSelect($('#sj-grade'), GRADES.map((x) => ({ value: String(x), label: `Grade ${x}` })), f.grade, '- choose a grade -');
  $('#sj-manage').textContent = f.manage ? 'Back to grade view' : 'Manage subject list';
  $('#sj-add').hidden = !f.manage;
  $('#sj-grade').disabled = f.manage;
  $('#sj-pe').innerHTML = isAdmin() && S.subjects.length && !S.subjects.some((x) => x.SubjectID === 'PE' || x.Name === 'Physical Education')
    ? '<div class="note">Physical Education (PE) is not in your subject list yet. <button type="button" class="btn btn-sm btn-primary" data-act="addpe">Add PE for Grades 7 to 11</button> It is a whole-grade timetable subject: assign a teacher to a grade (not to classes) and place it in the timetable.</div>' : '';

  if (f.manage) {
    const counts = {};
    S.students.forEach((s) => Object.keys(s.EnrolledSubjects || {}).forEach((n) => { counts[n] = (counts[n] || 0) + 1; }));
    $('#sj-summary').textContent = `${S.subjects.length} subjects`;
    $('#sj-help').textContent = 'The full subject list. Add, rename or delete subjects here. To assign teachers, go back to the grade view.';
    $('#sj-table').innerHTML = gridHtml({
      rows: S.subjects, key: (r) => r.SubjectID, editingId: null, empty: 'No subjects yet.',
      cols: [
        { h: 'ID', cell: (r) => `<b>${esc(r.SubjectID)}</b>` },
        { h: 'Subject', cell: (r) => esc(r.Name) },
        { h: 'Offered to grades', cell: (r) => (subjectGrades(r).map((x) => `<span class="chip">${x}</span>`).join(' ') || '<span class="muted">none</span>') + (subjectIsWholeGrade(r) ? ' <span class="chip chip-paper" title="Timetable only: taught to the whole grade, no student enrolment">whole grade</span>' : '') + (r.OfferedClasses && r.OfferedClasses.length ? ` <small class="muted" title="Only these classes">${esc(r.OfferedClasses.join(', '))}</small>` : '') },
        { h: 'Groups &rarr; teacher <small class="muted">(older, all grades)</small>', cell: (r) => Object.entries(r.Groups || {}).sort((a, b) => natCompare(a[0], b[0])).map(([k, t]) => `<span class="chip" title="${esc(teacherName(t))}">${esc(k)} &rarr; ${esc(t)}</span>`).join(' ') || '<span class="muted">-</span>' },
        { h: 'Students', cls: 'num', cell: (r) => counts[r.Name] || 0 }
      ],
      actions: (r) => `<button class="btn btn-sm" data-act="edit" data-id="${esc(r.SubjectID)}">Edit</button>
        <button class="btn btn-sm btn-danger-ghost" data-act="del" data-id="${esc(r.SubjectID)}">Delete</button>`
    });
    return;
  }

  if (!g) {
    $('#sj-summary').textContent = '';
    $('#sj-help').textContent = '';
    $('#sj-table').innerHTML = `<div class="start-prompt"><h2>Choose a grade first</h2>
      <p>Only the subjects offered to that grade will appear. Then assign each subject to a teacher, for a whole class or, if it has no class, for the grade with a group.</p>
      <div class="grade-pills">${GRADES.map((x) => `<button type="button" class="btn btn-primary" data-act="pickgrade" data-g="${x}">Grade ${x}</button>`).join('')}</div></div>`;
    return;
  }

  const list = offeredSubjects(g);
  const classes = gradeClasses(g);
  const classIds = Object.keys(c.classById);
  const nGrade = S.students.filter((s) => Number(s.Grade) === g);
  $('#sj-summary').textContent = `${list.length} subjects offered to Grade ${g}`;
  $('#sj-help').innerHTML = `Step 2: assign each subject to a teacher. <b>Whole class</b> is the default. If a subject has no class, assign it to <b>Grade ${g}</b> with a <b>group</b> code (01, 02, Q1...) and an optional venue. A whole-class teacher always takes precedence over a group teacher. Exam papers are set per grade.`;
  $('#sj-table').innerHTML = gridHtml({
    rows: list, key: (r) => r.SubjectID, editingId: null, empty: `No subjects are offered to Grade ${g}.`,
    cols: [
      { h: 'ID', cell: (r) => `<b>${esc(r.SubjectID)}</b>` },
      { h: 'Subject', cell: (r) => esc(r.Name) },
      {
        h: `Whole class <small class="muted">(Grade ${g} classes)</small>`, cell: (r) => {
          const mine = S.assignments.filter((a) => a.SubjectID === r.SubjectID && !a.Group && a.Class);
          const chips = classes.map((cl) => {
            const a = mine.find((x) => normalizeClassId(x.Class, classIds) === cl.ClassID);
            return a ? `<span class="chip" title="${esc(teacherName(a.TeacherCode))}">${esc(cl.ClassID)} &rarr; ${esc(a.TeacherCode)}</span>` : '';
          }).filter(Boolean);
          return chips.join(' ') || '<span class="muted">no class assigned</span>';
        }
      },
      {
        h: `Grade ${g} groups &rarr; teacher`, cell: (r) => {
          const mine = S.assignments.filter((a) => a.SubjectID === r.SubjectID && a.Group && Number(a.Grade) === g).sort((a, b) => natCompare(a.Group, b.Group));
          return mine.map((a) => `<span class="chip" title="${esc(teacherName(a.TeacherCode))}">${esc(a.Group === WHOLE_GRADE_GROUP ? 'whole grade' : a.Group)} &rarr; ${esc(a.TeacherCode)}${a.Venue ? ' @ ' + esc(a.Venue) : ''}</span>`).join(' ') || '<span class="muted">no groups</span>';
        }
      },
      {
        h: `Exam papers <small class="muted">(Grade ${g})</small>`, cell: (r) => {
          const ps = papersFor(r, g);
          return (ps.length ? ps.map((p) => `<span class="chip chip-paper">${esc(p)}</span>`).join(' ') : '<span class="muted">no paper</span>')
            + ` <button class="btn btn-sm admin-only" data-act="papers" data-id="${esc(r.SubjectID)}">Papers</button>`;
        }
      },
      { h: 'Students', cls: 'num', cell: (r) => nGrade.filter((s) => (s.EnrolledSubjects || {})[r.Name] !== undefined).length }
    ],
    actions: (r) => `<button class="btn btn-sm btn-primary" data-act="assign" data-id="${esc(r.SubjectID)}">Assign teacher</button>`
  });
}

/**
 * Assign a subject of ONE grade to a teacher: either to whole classes (the default) or, when a subject has
 * no class, to the grade with a group code (and an optional venue).
 */
function openSubjectAssign(subjectId, grade) {
  requireAdmin();
  const c = ctx();
  const sub = c.subjectById[subjectId];
  grade = Number(grade);
  if (!sub) return null;
  if (!grade) { toast('Choose a grade first.', 'error'); return null; }
  const classIds = Object.keys(c.classById);
  const gClasses = gradeClasses(grade);
  const inGrade = (a) => Number(a.Grade) === grade || gradeOfClass(normalizeClassId(a.Class, classIds)) === grade;
  const classAssigns = () => S.assignments.filter((a) => a.SubjectID === subjectId && !a.Group && a.Class && inGrade(a));
  const groupAssigns = () => S.assignments.filter((a) => a.SubjectID === subjectId && a.Group && Number(a.Grade) === grade);
  const teacherSel = `<select id="sa-teacher" class="cell-input">${options(teacherOptions(), '', { blank: '- choose teacher -' })}</select>`;
  const classBoxes = gClasses.filter((cl) => classOffered(sub, cl.ClassID)).map((cl) => {
    const cur = classAssigns().find((a) => normalizeClassId(a.Class, classIds) === cl.ClassID);
    const n = (c.studentsByClass[cl.ClassID] || []).length;
    return `<label class="check"><input type="checkbox" data-cls="${esc(cl.ClassID)}"> <b>${esc(cl.ClassID)}</b> <small class="muted">${n} students${cur ? ' - now ' + esc(cur.TeacherCode) : ''}</small></label>`;
  }).join('') || `<span class="muted">There are no Grade ${grade} classes yet.</span>`;
  const current = () => {
    const rows = classAssigns().sort((a, b) => natCompare(a.Class, b.Class)).map((a) => {
      const cid = normalizeClassId(a.Class, classIds);
      const enrolled = (c.studentsByClass[cid] || []).filter((x) => (x.EnrolledSubjects || {})[sub.Name] !== undefined).length;
      return `<tr><td><b>${esc(cid)}</b></td><td>Whole class</td><td>${esc(a.TeacherCode)} <small class="muted">${esc(teacherName(a.TeacherCode))}</small></td><td>${esc(a.Venue || cid)}</td><td class="num">${enrolled} / ${(c.studentsByClass[cid] || []).length}</td>
        <td class="actions"><button type="button" class="btn btn-sm btn-danger-ghost" data-rm="${esc(a.id)}">Remove</button></td></tr>`;
    }).concat(groupAssigns().sort((a, b) => natCompare(a.Group, b.Group)).map((a) =>
      `<tr><td>Grade ${esc(a.Grade)}</td><td>${a.Group === WHOLE_GRADE_GROUP ? 'Whole grade' : 'Group ' + esc(a.Group)}</td><td>${esc(a.TeacherCode)} <small class="muted">${esc(teacherName(a.TeacherCode))}</small></td><td>${esc(a.Venue || '-')}</td><td class="num">${assignmentStudentCount(a)}</td>
        <td class="actions"><button type="button" class="btn btn-sm btn-danger-ghost" data-rm="${esc(a.id)}">Remove</button></td></tr>`));
    return rows.join('') || '<tr><td colspan="6" class="empty">Nothing assigned yet.</td></tr>';
  };
  const m = openModal({
    title: `Assign ${sub.Name} - Grade ${grade}`, wide: true,
    body: `
      <h3>Current assignments (Grade ${grade})</h3>
      <table class="data"><thead><tr><th>Class / grade</th><th>Type</th><th>Teacher</th><th>Venue</th><th class="num">Enrolled</th><th></th></tr></thead><tbody id="sa-current">${current()}</tbody></table>
      <h3>New assignment</h3>
      <div class="seg" role="radiogroup" aria-label="Assignment type">
        <label class="check"><input type="radio" name="sa-mode" value="class" ${subjectIsWholeGrade(sub) ? '' : 'checked'}> Whole class (default)</label>
        <label class="check"><input type="radio" name="sa-mode" value="group"> No class: Grade ${grade} group</label>
        <label class="check"><input type="radio" name="sa-mode" value="whole" ${subjectIsWholeGrade(sub) ? 'checked' : ''}> Whole grade (every class together, for example PE)</label>
      </div>
      <div class="form-grid">
        <div class="full" id="sa-class-box"><span class="lbl">Grade ${grade} classes</span><div class="check-grid check-wrap">${classBoxes}</div>
          <label class="check"><input type="checkbox" id="sa-enrol" checked> Also enrol every student of the selected classes in ${esc(sub.Name)} (group ${esc(defaultGroupFor(sub))}); Intensive English exclusions are respected</label></div>
        <div id="sa-grade-box" hidden><span class="lbl">Grade</span><div class="grade-fixed">Grade ${grade}</div></div>
        <div id="sa-group-box" hidden><label class="lbl" for="sa-group">Group code (required)</label><input id="sa-group" class="cell-input" list="sa-groups" placeholder="01, 02, Q1"><datalist id="sa-groups">${uniq([...Object.keys(sub.Groups || {}), ...groupAssigns().map((a) => a.Group)]).map((gc) => `<option value="${esc(gc)}">`).join('')}</datalist></div>
        <div><label class="lbl" for="sa-teacher">Teacher</label>${teacherSel}</div>
        <div><label class="lbl" for="sa-venue">Venue (optional)</label><select id="sa-venue" class="cell-input">${options(assignVenueOptions(''), '', { blank: '- default (the class room) -' })}</select></div>
        <div class="full"><label class="lbl" for="sa-notes">Notes</label><input id="sa-notes" class="cell-input" placeholder="optional"></div>
        <div class="full note" id="sa-hint"></div>
      </div>`,
    footer: [
      { label: 'Close' },
      {
        label: 'Assign', kind: 'primary',
        onClick: async () => {
          const mode = $('input[name="sa-mode"]:checked', m.el).value;
          const teacher = $('#sa-teacher', m.el).value;
          const venue = $('#sa-venue', m.el).value;
          const notes = $('#sa-notes', m.el).value.trim();
          if (!teacher) { toast('Choose a teacher.', 'error'); return false; }
          const ops = [];
          if (mode === 'class') {
            const picked = $$('[data-cls]:checked', m.el).map((i) => i.dataset.cls);
            if (!picked.length) { toast('Tick at least one class.', 'error'); return false; }
            const enrol = $('#sa-enrol', m.el).checked;
            let enrolled = 0, skipped = 0;
            picked.forEach((cid) => {
              classAssigns().filter((a) => normalizeClassId(a.Class, classIds) === cid).forEach((a) => ops.push({ type: 'delete', col: COL.assignments, id: docId(a.id) }));
              const data = { TeacherCode: teacher, SubjectID: subjectId, Grade: grade, Class: cid, Group: '', Venue: venue, Notes: notes };
              ops.push({ type: 'set', col: COL.assignments, id: assignmentDocId(data), data });
              if (!enrol) return;
              (c.studentsByClass[cid] || []).forEach((st) => {
                if ((st.EnrolledSubjects || {})[sub.Name] !== undefined) return;
                if (st.IntensiveEnglish && Number(st.Grade) <= 9 && IE_REMOVED.includes(sub.Name)) { skipped++; return; }
                ops.push({ type: 'merge', col: COL.students, id: docId(st.StudentID), data: { EnrolledSubjects: { ...(st.EnrolledSubjects || {}), [sub.Name]: defaultGroupFor(sub) } } });
                enrolled++;
              });
            });
            await runBatch(ops);
            toast(`${sub.Name} assigned to ${picked.length} class(es) for ${teacher}.${enrol ? ` ${enrolled} student(s) newly enrolled${skipped ? `, ${skipped} Intensive English student(s) skipped` : ''}.` : ''}`, 'success', 6000);
            return true;
          }
          if (mode === 'whole') {
            const wd = { TeacherCode: teacher, SubjectID: subjectId, Grade: grade, Class: '', Group: WHOLE_GRADE_GROUP, Venue: venue, Notes: notes };
            await runBatch([{ type: 'set', col: COL.assignments, id: assignmentDocId(wd), data: wd }]);
            toast(`${sub.Name} assigned to the whole of Grade ${grade} for ${teacher}.`, 'success');
            return true;
          }
          const group = $('#sa-group', m.el).value.trim().toUpperCase();
          if (!group) { toast('Enter a group code.', 'error'); return false; }
          const taken = gClasses.map((cl) => cl.ClassID).filter((cid) => classAssigns().some((a) => normalizeClassId(a.Class, classIds) === cid));
          if (gClasses.length && taken.length === gClasses.length) {
            toast(`Every Grade ${grade} class already has ${sub.Name} assigned as a whole class. Remove a class assignment before adding a group.`, 'error', 7000);
            return false;
          }
          if (taken.length) {
            const go = await confirmDialog(`${taken.join(', ')} already have ${esc(sub.Name)} assigned as a whole class and keep their class teacher. This group will apply only to students in the other Grade ${grade} classes. Continue?`, { okLabel: 'Assign group' });
            if (!go) return false;
          }
          const data = { TeacherCode: teacher, SubjectID: subjectId, Grade: grade, Class: '', Group: group, Venue: venue, Notes: notes };
          await runBatch([{ type: 'set', col: COL.assignments, id: assignmentDocId(data), data }]);
          toast(`${sub.Name} group ${group} (Grade ${grade}) assigned to ${teacher}.`, 'success');
          return true;
        }
      }
    ],
    onOpen: (api) => {
      const root = api.el;
      const hint = () => {
        const mode = $('input[name="sa-mode"]:checked', root).value;
        $('#sa-class-box', root).hidden = mode !== 'class';
        $('#sa-grade-box', root).hidden = mode === 'class';
        $('#sa-group-box', root).hidden = mode !== 'group';
        if (mode === 'whole') { $('#sa-hint', root).textContent = `${sub.Name} is taught to every class of Grade ${grade} together (the timetable shows all the classes). It is a timetable item only: students are not enrolled in it and it does not change the curriculum checks.`; return; }
        if (mode === 'class') { $('#sa-hint', root).textContent = 'Whole-class assignment is the default. The teacher you choose teaches every student of the ticked classes, replacing any teacher already assigned to that class for this subject. The venue defaults to the class room.'; return; }
        const taken = gClasses.filter((cl) => classAssigns().some((a) => normalizeClassId(a.Class, classIds) === cl.ClassID)).map((cl) => cl.ClassID);
        $('#sa-hint', root).textContent = taken.length
          ? `Grade ${grade}: ${taken.join(', ')} already have a whole-class teacher and keep it. A group only applies to students in the other classes. Different groups of the same subject are told apart by their group code.`
          : `No class has ${sub.Name} assigned as a whole class, so it is assigned to Grade ${grade} and told apart by group code. Add as many groups as needed.`;
      };
      root.addEventListener('change', hint);
      hint();
      root.addEventListener('click', async (ev) => {
        const b = ev.target.closest('[data-rm]');
        if (!b) return;
        const a = S.assignments.find((x) => x.id === b.dataset.rm);
        if (!a) return;
        const ok = await confirmDialog(`Remove ${esc(a.TeacherCode)} from ${esc(sub.Name)} ${esc(a.Class || 'group ' + a.Group)}? Students stay enrolled.`, { danger: true, okLabel: 'Remove' });
        if (!ok) return;
        try { await removeDoc('assignments', a.id); toast('Assignment removed.', 'success'); setTimeout(() => { if ($('#sa-current', root)) $('#sa-current', root).innerHTML = current(); hint(); }, 80); } catch (e) { /* reported */ }
      });
    }
  });
  return m;
}

/**
 * Exam papers of one subject in one grade. Every subject has ONE paper by default (nothing to choose);
 * add extra papers and rename them here. Quran, Iqra' and Tahfiz have no paper.
 */
function openPapersEditor(subjectId, grade, onSaved, addOne = false) {
  requireAdmin();
  const sub = ctx().subjectById[subjectId];
  if (!sub || !grade) return null;
  if (hasNoPaper(sub)) {
    return openModal({ title: `${sub.Name} - Grade ${grade}`, body: `<p class="confirm-text">${esc(sub.Name)} has no exam paper, so there is nothing to add.</p>`, footer: [{ label: 'Close' }] });
  }
  const start = papersFor(sub, grade);
  const row = (name, i) => `<div class="kv-row" data-orig="${esc(name)}"><input class="cell-input p-name" value="${esc(name)}" aria-label="Paper name">${i === 0 ? '<span class="chip">default</span>' : '<button type="button" class="icon-btn" data-rm aria-label="Remove paper">&times;</button>'}</div>`;
  const m = openModal({
    title: `Exam papers - ${sub.Name}, Grade ${grade}`,
    body: `<p class="muted small">Every subject has one paper by default and it is picked automatically when you schedule an exam. Papers differ from grade to grade. Use <b>Add extra paper</b> only if Grade ${grade} sits more than one, and rename any paper below.</p>
      <div id="pp-list">${start.map(row).join('')}</div>
      <button type="button" class="btn btn-sm" id="pp-add">+ Add extra paper</button>`,
    footer: [
      { label: 'Cancel' },
      {
        label: 'Save papers', kind: 'primary',
        onClick: async () => {
          const rows = $$('#pp-list .kv-row', m.el);
          const names = uniq(rows.map((r) => $('.p-name', r).value.trim()).filter(Boolean));
          if (!names.length) { toast('Keep at least the default paper.', 'error'); return false; }
          const by = { ...(sub.ExamPapersByGrade || {}) };
          if (names.length === 1 && names[0] === 'Paper 1') delete by[String(grade)]; else by[String(grade)] = names;
          const ops = [{ type: 'merge', col: COL.subjects, id: docId(subjectId), data: { ExamPapersByGrade: by } }];
          let renamed = 0;
          rows.forEach((r) => {
            const old = r.dataset.orig, now = $('.p-name', r).value.trim();
            if (old && now && old !== now) {
              S.exams.filter((e) => e.SubjectID === subjectId && Number(e.Grade) === Number(grade) && e.PaperName === old)
                .forEach((e) => { ops.push({ type: 'merge', col: COL.exams, id: docId(e.ExamID), data: { PaperName: now } }); renamed++; });
            }
          });
          await runBatch(ops);
          toast(`Papers saved for ${sub.Name}, Grade ${grade}${renamed ? `; renamed on ${renamed} scheduled exam(s)` : ''}.`, 'success');
          if (onSaved) onSaved(names);
        }
      }
    ]
  });
  $('#pp-add', m.el).addEventListener('click', () => {
    const have = $$('#pp-list .p-name', m.el).map((i) => i.value.trim());
    let n = have.length + 1;
    while (have.includes(`Paper ${n}`)) n++;
    $('#pp-list', m.el).insertAdjacentHTML('beforeend', row(`Paper ${n}`, have.length).replace(/data-orig="[^"]*"/, 'data-orig=""'));
  });
  m.el.addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) b.closest('.kv-row').remove(); });
  if (addOne) { $('#pp-add', m.el).click(); const ins = $$('#pp-list .p-name', m.el); const last = ins[ins.length - 1]; if (last) { last.focus(); last.select(); } }
  return m;
}

function openSubjectEditor(id) {
  requireAdmin();
  const c = ctx();
  const isNew = !id;
  const sub = isNew ? { SubjectID: '', Name: '', Groups: {}, ExamPapers: ['Paper 1'] } : stripMeta(c.subjectById[id]);
  const gradesNow = isNew ? [] : subjectGrades(sub);
  const teacherSel = (val) => {
    const list = teachingStaff();
    if (val && !list.find((s) => s.TeacherCode === val)) { const x = c.staffByCode[val]; list.push(x || { TeacherCode: val, Name: 'unknown' }); }
    return `<select class="cell-input g-teacher">${options(teacherOptions(list), val, { blank: '- unassigned -' })}</select>`;
  };
  const groupRow = (code, t) => `<div class="kv-row"><input class="cell-input g-code" placeholder="Code (01, Q1)" value="${esc(code)}"> ${teacherSel(t)} <button type="button" class="icon-btn" data-rm aria-label="Remove group">&times;</button></div>`;
  const m = openModal({
    title: isNew ? 'Add subject' : `Edit ${sub.Name}`,
    wide: true,
    body: `
      <div class="form-grid">
        <div><label class="lbl" for="sj-id">SubjectID</label><input id="sj-id" class="cell-input" value="${esc(sub.SubjectID)}" ${isNew ? '' : 'readonly'} placeholder="e.g. PHY"></div>
        <div><label class="lbl" for="sj-name">Subject name</label><input id="sj-name" class="cell-input" value="${esc(sub.Name)}"></div>
        <div class="full"><span class="lbl">Offered to grades</span>
          <div class="check-grid check-wrap" id="sj-grades">${GRADES.map((g) => `<label class="check"><input type="checkbox" data-sg="${g}" ${gradesNow.includes(g) ? 'checked' : ''}> Grade ${g}</label>`).join('')}</div></div>
        <div class="full"><span class="lbl">Classes <small class="muted">(leave every class ticked to offer the subject to the whole grade)</small></span>
          <div id="sj-classes" class="sj-classes"></div></div>
        <div class="full"><label class="check"><input type="checkbox" id="sj-whole" ${subjectIsWholeGrade(sub) ? 'checked' : ''}> Whole-grade subject: taught to every class of the grade together and placed in the timetable only (for example PE). Students are not enrolled in it.</label></div>
        <div class="full"><span class="lbl">Groups (code &rarr; TeacherCode) - used only for students whose class has no whole-class assignment</span><div id="sj-groups">${Object.entries(sub.Groups || {}).sort((a, b) => natCompare(a[0], b[0])).map(([g, t]) => groupRow(g, t)).join('')}</div>
          <button type="button" class="btn btn-sm" id="sj-addg">+ Add group</button></div>
        <p class="full muted small">Exam papers are set per grade: Subjects &rarr; choose a grade &rarr; Papers. Every subject has one paper by default; Quran, Iqra' and Tahfiz have none.</p>
      </div>`,
    footer: [
      { label: 'Cancel' },
      {
        label: isNew ? 'Add subject' : 'Save subject', kind: 'primary',
        onClick: async () => {
          const sid = $('#sj-id', m.el).value.trim().toUpperCase();
          const name = $('#sj-name', m.el).value.trim();
          if (!sid || !name) { toast('SubjectID and name are required.', 'error'); return false; }
          if (isNew && (c.subjectById[sid] || c.subjectByName[name])) { toast('A subject with that ID or name already exists.', 'error'); return false; }
          if (!isNew && name !== sub.Name && c.subjectByName[name]) { toast('Another subject already uses that name.', 'error'); return false; }
          const OfferedGrades = $$('[data-sg]:checked', m.el).map((i) => Number(i.dataset.sg)).sort((a, b) => a - b);
          if (!OfferedGrades.length) { toast('Tick at least one grade this subject is offered to.', 'error'); return false; }
          const everyClass = OfferedGrades.flatMap((g) => gradeClasses(g).map((cl) => cl.ClassID));
          const tickedClasses = $$('[data-sc]:checked', m.el).map((i) => i.dataset.sc);
          const OfferedClasses = everyClass.length && everyClass.every((cid) => tickedClasses.includes(cid)) ? [] : tickedClasses.filter((cid) => everyClass.includes(cid));
          const WholeGrade = $('#sj-whole', m.el).checked;
          const Groups = {};
          $$('#sj-groups .kv-row', m.el).forEach((r) => { const code = $('.g-code', r).value.trim().toUpperCase(); if (code) Groups[code] = $('.g-teacher', r).value; });
          const ops = [{ type: 'set', col: COL.subjects, id: docId(sid), data: { SubjectID: sid, Name: name, Groups, ExamPapers: sub.ExamPapers && sub.ExamPapers.length ? sub.ExamPapers : ['Paper 1'], ExamPapersByGrade: sub.ExamPapersByGrade || {}, OfferedGrades, OfferedClasses, WholeGrade } }];
          let migrated = 0;
          if (!isNew && name !== sub.Name) {
            S.students.forEach((s) => {
              if (s.EnrolledSubjects && s.EnrolledSubjects[sub.Name] !== undefined) {
                const e = { ...s.EnrolledSubjects }; e[name] = e[sub.Name]; delete e[sub.Name];
                ops.push({ type: 'merge', col: COL.students, id: docId(s.StudentID), data: { EnrolledSubjects: e } }); migrated++;
              }
            });
          }
          await runBatch(ops);
          toast(`Subject saved${migrated ? `; renamed in ${migrated} student enrolment(s)` : ''}.`, 'success');
        }
      }
    ]
  });
  const classBoxes = () => {
    const gs = $$('[data-sg]:checked', m.el).map((i) => Number(i.dataset.sg));
    const had = new Set($$('[data-sc]:checked', m.el).map((i) => i.dataset.sc));
    const first = !$('[data-sc]', m.el);
    const restricted = Array.isArray(sub.OfferedClasses) && sub.OfferedClasses.length;
    $('#sj-classes', m.el).innerHTML = gs.length ? gs.map((g) => `<div class="sj-class-row"><b>Grade ${g}</b> ${gradeClasses(g).map((cl) => {
      const on = first ? (!restricted || sub.OfferedClasses.includes(cl.ClassID)) : (had.has(cl.ClassID) || !$('[data-sc]', m.el));
      return `<label class="check"><input type="checkbox" data-sc="${esc(cl.ClassID)}" ${on ? 'checked' : ''}> ${esc(cl.ClassID)}</label>`;
    }).join('') || '<span class="muted small">no classes yet</span>'}</div>`).join('') : '<span class="muted small">Tick a grade first.</span>';
  };
  $('#sj-grades', m.el).addEventListener('change', () => {
    // a class newly shown because its grade was just ticked starts ticked
    const before = new Set($$('[data-sc]', m.el).map((i) => i.dataset.sc));
    const keep = new Set($$('[data-sc]:checked', m.el).map((i) => i.dataset.sc));
    const gs = $$('[data-sg]:checked', m.el).map((i) => Number(i.dataset.sg));
    $('#sj-classes', m.el).innerHTML = gs.length ? gs.map((g) => `<div class="sj-class-row"><b>Grade ${g}</b> ${gradeClasses(g).map((cl) => `<label class="check"><input type="checkbox" data-sc="${esc(cl.ClassID)}" ${!before.has(cl.ClassID) || keep.has(cl.ClassID) ? 'checked' : ''}> ${esc(cl.ClassID)}</label>`).join('') || '<span class="muted small">no classes yet</span>'}</div>`).join('') : '<span class="muted small">Tick a grade first.</span>';
  });
  classBoxes();
  $('#sj-addg', m.el).addEventListener('click', () => { $('#sj-groups', m.el).insertAdjacentHTML('beforeend', groupRow('', '')); });
  m.el.addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) b.closest('.kv-row').remove(); });
}

async function deleteSubject(id) {
  const sub = ctx().subjectById[id];
  if (!sub) return;
  const enrolled = S.students.filter((s) => (s.EnrolledSubjects || {})[sub.Name] !== undefined);
  const used = S.assignments.filter((a) => a.SubjectID === id).length + S.exams.filter((e) => e.SubjectID === id).length;
  const ok = await confirmDialog(`Delete subject <b>${esc(sub.Name)}</b>?${enrolled.length ? ` It will also be removed from <b>${enrolled.length}</b> student enrolment(s).` : ''}${used ? ` ${used} teaching assignment(s)/exam(s) still reference it.` : ''}`, { danger: true, okLabel: 'Delete' });
  if (!ok) return;
  try {
    const ops = [{ type: 'delete', col: COL.subjects, id: docId(id) }];
    enrolled.forEach((s) => { const e = { ...s.EnrolledSubjects }; delete e[sub.Name]; ops.push({ type: 'merge', col: COL.students, id: docId(s.StudentID), data: { EnrolledSubjects: e } }); });
    await runBatch(ops);
    toast('Subject deleted.', 'success');
  } catch (e) { /* reported */ }
}

/* ---------- Teaching assignments (helpers; edited from the Subjects tab, or by teachers in My subjects) ---------- */

function assignmentProblems(a) {
  const c = ctx();
  const out = [];
  if (!c.subjectById[a.SubjectID]) out.push('Unknown subject');
  const t = c.staffByCode[a.TeacherCode];
  if (!t) out.push('Unknown TeacherCode'); else if (!isTeachingRole(t.Role)) out.push(`${t.Role} is not a teaching role`);
  if (a.Class) {
    const cid = normalizeClassId(a.Class, Object.keys(c.classById));
    if (!c.classById[cid]) out.push(`Unknown class ${a.Class}`);
    else if (a.Grade && gradeOfClass(cid) !== Number(a.Grade)) out.push('Grade does not match class');
  }
  if (!a.Class && !a.Group) out.push('Needs a Class or a Group');
  if (!a.Class && a.Group && !a.Grade) out.push('Group needs a Grade');
  return out;
}

function assignmentStudentCount(a) {
  const c = ctx();
  const sub = c.subjectById[a.SubjectID];
  if (!sub) return 0;
  if (a.Group === WHOLE_GRADE_GROUP) return S.students.filter((s) => Number(s.Grade) === Number(a.Grade)).length;
  if (a.Group) return S.students.filter((s) => (!a.Grade || Number(s.Grade) === Number(a.Grade)) && (s.EnrolledSubjects || {})[sub.Name] === a.Group).length;
  const cid = normalizeClassId(a.Class, Object.keys(c.classById));
  return (c.studentsByClass[cid] || []).filter((s) => (s.EnrolledSubjects || {})[sub.Name] !== undefined).length;
}

/* ---------- Teachers (public view of the workload table) ---------- */

function teachersBuild() {
  const root = $('#view-teachers');
  const f = UI.f.teachers;
  root.innerHTML = `
    <div class="toolbar">
      <input type="search" id="tc-q" class="cell-input grow" placeholder="Search teacher name or code" aria-label="Search teachers">
      <select id="tc-sort" class="cell-input" aria-label="Sort teachers">
        <option value="code">Sort: Code A to Z</option><option value="name">Sort: Name A to Z</option>
        <option value="students">Sort: Most students</option><option value="units">Sort: Most subjects / groups</option>
      </select>
      <span class="muted" id="tc-summary"></span>
      <span class="seg-btns" role="group" aria-label="View as"><button type="button" class="btn btn-sm" data-act="tcview" data-v="cards">Cards</button><button type="button" class="btn btn-sm" data-act="tcview" data-v="table">Table</button></span>
    </div>
    <p class="muted small">Click a teacher to see every subject and class or group they teach, and to print their schedule or name lists.</p>
    <div class="table-wrap" id="tc-table"></div>`;
  $('#tc-q', root).addEventListener('input', debounce((e) => { f.q = e.target.value; teachersRefresh(); }, 120));
  $('#tc-sort', root).addEventListener('change', (e) => { f.sort = e.target.value; teachersRefresh(); });
  bindActions(root, {
    teacher: (t) => openTeacherDetail(t.dataset.code),
    tcview: (t) => { f.view = t.dataset.v; teachersRefresh(); },
    showall: () => { f.show = true; teachersRefresh(); },
    hidelist: () => { f.show = false; teachersRefresh(); }
  });
}

function teachersRefresh() {
  const f = UI.f.teachers;
  const W = workload();
  const q = f.q.trim().toLowerCase();
  const inv = {};
  S.exams.forEach((e) => (e.InvigilatorTeacherCodes || []).forEach((k) => { inv[k] = (inv[k] || 0) + 1; }));
  const rows = S.staff.filter((s) => (isTeachingRole(s.Role) || (W[s.TeacherCode] && W[s.TeacherCode].units.size)) && (!q || `${s.Name} ${s.TeacherCode}`.toLowerCase().includes(q)))
    .map((s) => {
      const w = W[s.TeacherCode];
      return { code: s.TeacherCode, name: s.Name, role: s.Role, subjects: w ? [...w.subjects].sort(natCompare) : [], students: w ? w.students.size : 0, units: w ? w.units.size : 0, classes: w ? w.classes.size : 0, inv: inv[s.TeacherCode] || 0 };
    });
  rows.sort((a, b) => f.sort === 'name' ? natCompare(a.name, b.name) : f.sort === 'students' ? b.students - a.students || natCompare(a.code, b.code)
    : f.sort === 'units' ? b.units - a.units || natCompare(a.code, b.code) : byCode({ TeacherCode: a.code }, { TeacherCode: b.code }));
  if ($('#tc-q') !== document.activeElement) $('#tc-q').value = f.q;
  $('#tc-sort').value = f.sort;
  const tHidden = !q && !f.show;
  $('#tc-summary').innerHTML = tHidden ? '' : `${rows.length} teacher(s)` + (!q && f.show ? ' <button type="button" class="btn btn-sm" data-act="hidelist">Hide names</button>' : '');
  if (tHidden) {
    $('#tc-table').innerHTML = `<div class="start-prompt"><h2>Find a teacher</h2>
      <p>Names are not listed until you search. Type a name or teacher code above, or show the full list.</p>
      <button type="button" class="btn btn-primary" data-act="showall">Show all teachers</button></div>`;
    return;
  }
  $$('[data-act="tcview"]', $('#view-teachers')).forEach((b) => b.classList.toggle('btn-primary', b.dataset.v === f.view));
  if (f.view === 'cards') {
    $('#tc-table').innerHTML = `<div class="card-grid card-grid-wide">${rows.map((r) => `<button type="button" class="stu-card tc-card" data-act="teacher" data-code="${esc(r.code)}"><span class="avatar av-t" aria-hidden="true">${esc(r.code.slice(0, 3))}</span>
      <span class="sc-main"><b>${esc(r.name)}</b><small>${esc(r.code)} &middot; ${esc(r.role)}</small><small class="muted">${r.subjects.slice(0, 4).map(esc).join(', ') || 'no subjects yet'}${r.subjects.length > 4 ? ` +${r.subjects.length - 4}` : ''}</small></span><span class="badge">${r.students} students</span></button>`).join('') || '<p class="empty">No teachers match.</p>'}</div>`;
    return;
  }
  $('#tc-table').innerHTML = `<table class="data"><thead><tr><th>Code</th><th>Name</th><th>Role</th><th>Subjects</th><th class="num">Students</th><th class="num">Classes</th><th class="num">Invigilations</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="clickable" data-act="teacher" data-code="${esc(r.code)}" tabindex="0">
      <td><b>${esc(r.code)}</b></td><td><button type="button" class="name-link" data-act="teacher" data-code="${esc(r.code)}">${esc(r.name)}</button></td><td><small>${esc(r.role)}</small></td>
      <td>${r.subjects.map((n) => `<span class="chip">${esc(n)}</span>`).join(' ') || '<span class="muted">none</span>'}</td>
      <td class="num">${r.students}</td><td class="num">${r.classes}</td><td class="num">${r.inv}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No teachers match.</td></tr>'}</tbody></table>`;
}

VIEWS.students = { build: studentsBuild, refresh: studentsRefresh };
VIEWS.teachers = { build: teachersBuild, refresh: teachersRefresh };
VIEWS.classes = { build: classesBuild, refresh: classesRefresh };
VIEWS.subjects = { build: subjectsBuild, refresh: subjectsRefresh };

/* =====================================================================
   9. Exams: venues, scheduler, invigilation, conflict checks
   ===================================================================== */

const sameList = (a, b) => {
  const x = [...(a || [])].sort(), y = [...(b || [])].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

function examOutOfSync(exam) {
  if (exam.AutoMatch === false) return false;
  return !sameList(exam.AssignedStudentIDs, matchStudentsForExam(exam, ctx()));
}

/** Re-match every auto-matched exam (or the supplied list) against live enrolments. */
async function rematchExams(list = S.exams) {
  requireAdmin();
  const c = ctx();
  const ops = [];
  list.forEach((e) => {
    if (e.AutoMatch === false) return;
    const m = matchStudentsForExam(e, c);
    if (!sameList(e.AssignedStudentIDs, m)) ops.push({ type: 'merge', col: COL.exams, id: docId(e.ExamID), data: { AssignedStudentIDs: m } });
  });
  if (!ops.length) { toast('All auto-matched exams are already up to date.', 'info'); return 0; }
  await runBatch(ops);
  toast(`Student lists re-matched for ${ops.length} exam(s).`, 'success');
  return ops.length;
}

function examLabel(e) {
  // The one default paper ("Paper 1") is not repeated in the label; extra or renamed papers are.
  const sub = ctx().subjectById[e.SubjectID];
  const only = sub && papersFor(sub, e.Grade).length <= 1 && (!e.PaperName || e.PaperName === 'Paper 1');
  return `${subjectName(e.SubjectID)}${e.PaperName && !only ? ' - ' + e.PaperName : ''}`;
}

function timeRange(e) { return `${esc(e.StartTime || '')}${e.EndTime ? ' - ' + esc(e.EndTime) : ''}`; }

function newExamId(subjectId, paper, grade) {
  const n = String(paper || '').match(/(\d+)/);
  const base = `${subjectId}-${n ? 'P' + n[1] : slug(paper || 'P')}-G${grade || 'X'}`;
  let id = base, i = 2;
  while (ctx().examById[id]) id = `${base}-${i++}`;
  return id;
}

/* ---------- view ---------- */

function examsBuild() {
  const root = $('#view-exams');
  root.innerHTML = `
    <details class="panel" id="ex-venues-panel">
      <summary class="panel-head"><h2>Venues</h2><span class="panel-sub" id="vn-summary"></span></summary>
      <div class="toolbar"><span class="spacer"></span><button class="btn btn-sm admin-only" data-act="vadd">+ Add venue</button></div>
      <div class="table-wrap" id="vn-table"></div>
    </details>
    <div class="toolbar">
      <input type="search" id="ex-q" class="cell-input grow" placeholder="Search subject, paper, venue, invigilator" aria-label="Search exams">
      <select id="ex-grade" class="cell-input" aria-label="Grade"></select>
      <select id="ex-subject" class="cell-input" aria-label="Subject"></select>
      <select id="ex-date" class="cell-input" aria-label="Date"></select>
      <select id="ex-venue" class="cell-input" aria-label="Venue"></select>
      <span class="muted" id="ex-summary"></span>
      <span class="spacer"></span>
      <button class="btn admin-only" data-act="rematch">Re-match student lists</button>
      <button class="btn btn-primary admin-only" data-act="add">+ Schedule exam</button>
    </div>
    <div id="ex-list"></div>`;
  const f = UI.f.exams;
  $('#ex-q', root).addEventListener('input', debounce((e) => { f.q = e.target.value; examsRefresh(); }, 120));
  [['#ex-grade', 'grade'], ['#ex-subject', 'subject'], ['#ex-date', 'date'], ['#ex-venue', 'venue']].forEach(([id, k]) =>
    $(id, root).addEventListener('change', (e) => { f[k] = e.target.value; examsRefresh(); }));
  bindActions(root, {
    vadd: () => { UI.editing.exams = '__new__'; $('#ex-venues-panel').open = true; examsRefresh(); },
    vedit: (t) => { UI.editing.exams = t.dataset.id; examsRefresh(); },
    cancel: () => endEdit('exams'),
    save: (t) => saveVenue(t.dataset.id),
    vdel: (t) => deleteVenue(t.dataset.id),
    rematch: () => rematchExams().catch(() => {}),
    add: () => openExamEditor(null),
    edit: (t) => openExamEditor(t.dataset.id),
    dup: (t) => openExamEditor(null, t.dataset.id),
    del: (t) => deleteExam(t.dataset.id),
    seats: (t) => openExamStudents(t.dataset.id)
  });
}

function examsRefresh() {
  const f = UI.f.exams;
  const c = ctx();
  const conf = conflicts().byExam;

  /* venues */
  const nCls = allVenues().filter((v) => v.IsClass).length;
  $('#vn-summary').textContent = `${allVenues().length - nCls} venue(s) + ${nCls} class room(s)`;
  const used = {};
  S.exams.forEach((e) => { used[e.VenueID] = (used[e.VenueID] || 0) + 1; });
  $('#vn-table').innerHTML = gridHtml({
    rows: allVenues(), key: (r) => r.VenueID, editingId: UI.editing.exams,
    rowClass: (r) => (r.IsClass ? 'row-class' : ''),
    blank: () => ({ VenueID: '', Name: '', SeatingCapacity: null }),
    empty: 'No venues yet. Add the halls and rooms used for exams.',
    cols: [
      { h: 'VenueID', cell: (r) => `<b>${esc(r.VenueID)}</b>`, edit: (r, n) => n ? inputHtml({ f: 'VenueID', ph: 'e.g. HALL', w: 'w-sm' }) : `<b>${esc(r.VenueID)}</b>` },
      { h: 'Name', cell: (r) => esc(r.Name), edit: (r) => inputHtml({ f: 'Name', value: r.Name, w: 'w-name' }) },
      { h: 'Type', cell: (r) => (r.IsClass ? badge('Class', 'info', r.Virtual ? 'Capacity = number of students in the class. Edit to override.' : 'Capacity overridden') : 'Venue') },
      { h: 'Seating capacity', cls: 'num', cell: (r) => esc(r.SeatingCapacity ?? ''), edit: (r) => inputHtml({ f: 'SeatingCapacity', type: 'number', value: r.SeatingCapacity ?? '', w: 'w-sm' }) },
      { h: 'Exams', cls: 'num', cell: (r) => used[r.VenueID] || 0 }
    ],
    actions: (r) => `<button class="btn btn-sm" data-act="vedit" data-id="${esc(r.VenueID)}">Edit</button>
      ${r.Virtual ? '' : `<button class="btn btn-sm btn-danger-ghost" data-act="vdel" data-id="${esc(r.VenueID)}">${r.IsClass ? 'Reset to default' : 'Delete'}</button>`}`
  });

  /* filters */
  const dates = uniq(S.exams.map((e) => e.Date).filter(Boolean)).sort();
  fillSelect($('#ex-grade'), GRADES.map(String), f.grade, 'All grades');
  fillSelect($('#ex-subject'), subjectOptions(), f.subject, 'All subjects');
  fillSelect($('#ex-date'), dates.map((d) => ({ value: d, label: fmtDate(d) })), f.date, 'All dates');
  fillSelect($('#ex-venue'), venueOptions().map((o) => ({ value: o.value, label: o.label })), f.venue, 'All venues');
  if ($('#ex-q') !== document.activeElement) $('#ex-q').value = f.q;

  const q = f.q.trim().toLowerCase();
  const rows = S.exams.filter((e) => (!f.grade || String(e.Grade) === f.grade) && (!f.subject || e.SubjectID === f.subject) && (!f.date || e.Date === f.date) && (!f.venue || e.VenueID === f.venue)
    && (!q || `${examLabel(e)} ${e.SubjectID} ${e.VenueID} ${(c.venueById[e.VenueID] || {}).Name || ''} ${(e.InvigilatorTeacherCodes || []).join(' ')}`.toLowerCase().includes(q))).sort(compareExams);
  const errs = conflicts().all.filter((x) => x.severity === 'error').length;
  $('#ex-summary').innerHTML = `${rows.length} of ${S.exams.length} exam(s)${errs ? ` &middot; <span class="text-bad">${errs} conflict(s)</span>` : ''}`;

  if (!rows.length) { $('#ex-list').innerHTML = `<div class="empty panel">${S.exams.length ? 'No exams match the filters.' : 'No exams scheduled yet. Admins can use "+ Schedule exam".'}</div>`; return; }

  const byDate = {};
  rows.forEach((e) => { (byDate[e.Date || ''] ||= []).push(e); });
  $('#ex-list').innerHTML = Object.keys(byDate).sort().map((d) => `
    <section class="panel">
      <div class="panel-head"><h2>${d ? esc(fmtDate(d)) : 'No date set'}</h2><span class="panel-sub">${byDate[d].length} paper(s)</span></div>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Time</th><th>Subject / Paper</th><th>Grade</th><th>Venue</th><th>Enrolled / Capacity</th><th>Invigilators</th><th>Checks</th><th></th></tr></thead>
        <tbody>${byDate[d].map((e) => examRow(e, c, conf[e.ExamID] || [])).join('')}</tbody>
      </table></div>
    </section>`).join('');
}

function examRow(e, c, issues) {
  const v = c.venueById[e.VenueID];
  const n = (e.AssignedStudentIDs || []).length;
  const hard = issues.filter((i) => i.severity === 'error');
  const soft = issues.filter((i) => i.severity === 'warn');
  const info = issues.filter((i) => i.severity === 'info');
  const checks = [
    hard.length ? badge(`${hard.length} conflict${hard.length > 1 ? 's' : ''}`, 'bad') : '',
    soft.length ? badge(`${soft.length} warning${soft.length > 1 ? 's' : ''}`, 'warn') : '',
    info.length ? badge('note', 'info', info.map((i) => i.text).join(' ')) : '',
    examOutOfSync(e) ? badge('list out of date', 'warn', 'Enrolments changed since students were matched. Admins can re-match.') : '',
    !issues.length && !examOutOfSync(e) ? badge('OK', 'ok') : ''
  ].filter(Boolean).join(' ');
  const inv = (e.InvigilatorTeacherCodes || []).length
    ? (e.InvigilatorTeacherCodes || []).map((k) => `<span class="chip" title="${esc(teacherName(k))}">${esc(k)}</span>`).join(' ')
    : badge('none', 'warn');
  const detail = [...hard, ...soft].map((i) => `<li class="${i.severity === 'error' ? 'text-bad' : 'text-warn'}">${esc(i.text)}</li>`).join('');
  return `<tr class="${hard.length ? 'row-bad' : ''}">
    <td class="nowrap">${timeRange(e)}</td>
    <td><b>${esc(examLabel(e))}</b>${e.Notes ? `<div class="muted small">${esc(e.Notes)}</div>` : ''}${detail ? `<ul class="warn-list">${detail}</ul>` : ''}</td>
    <td>${esc(e.Grade ?? '')}</td>
    <td>${e.VenueID ? esc(v ? v.Name : e.VenueID) : '<span class="muted">-</span>'}</td>
    <td>${v && Number(v.SeatingCapacity) ? bar(n, Number(v.SeatingCapacity)) : `${n} student(s)`}</td>
    <td>${inv}</td>
    <td>${checks}</td>
    <td class="actions"><button class="btn btn-sm" data-act="seats" data-id="${esc(e.ExamID)}">Students</button>
      <span class="admin-only"><button class="btn btn-sm" data-act="edit" data-id="${esc(e.ExamID)}">Edit</button>
      <button class="btn btn-sm" data-act="dup" data-id="${esc(e.ExamID)}">Duplicate</button>
      <button class="btn btn-sm btn-danger-ghost" data-act="del" data-id="${esc(e.ExamID)}">Delete</button></span></td>
  </tr>`;
}

/* ---------- venue CRUD ---------- */

async function saveVenue(id) {
  const v = rowValues(rowOf($('#vn-table'), id));
  const isNew = id === '__new__';
  const vid = (isNew ? v.VenueID : id).trim();
  if (!vid || !v.Name) { toast('VenueID and Name are required.', 'error'); return; }
  if (isNew && ctx().venueById[vid]) { toast(`Venue ${vid} already exists${ctx().venueById[vid].IsClass ? ' (every class is a venue already; edit its row to change the capacity)' : ''}.`, 'error', 6000); return; }
  try {
    await saveDoc('venues', vid, { VenueID: vid, Name: v.Name, SeatingCapacity: Number(v.SeatingCapacity) || 0 });
    endEdit('exams');
    toast('Venue saved.', 'success');
  } catch (e) { /* reported */ }
}

async function deleteVenue(id) {
  const n = S.exams.filter((e) => e.VenueID === id).length;
  const isCls = !!ctx().venueById[id]?.IsClass;
  const ok = await confirmDialog(isCls ? `Reset class room <b>${esc(id)}</b> to its default (name and capacity = number of students)?` : `Delete venue <b>${esc(id)}</b>?${n ? ` ${n} exam(s) use it and will show a "venue not found" warning.` : ''}`, { danger: true, okLabel: isCls ? 'Reset' : 'Delete' });
  if (ok) { try { await removeDoc('venues', id); toast(isCls ? 'Class room reset.' : 'Venue deleted.', 'success'); } catch (e) { /* reported */ } }
}

/* ---------- exam CRUD ---------- */

async function deleteExam(id) {
  const e = ctx().examById[id];
  if (!e) return;
  const ok = await confirmDialog(`Delete exam <b>${esc(examLabel(e))}</b> (Grade ${esc(e.Grade)}, ${esc(fmtDate(e.Date))})?`, { danger: true, okLabel: 'Delete' });
  if (ok) { try { await removeDoc('exams', id); toast('Exam deleted.', 'success'); } catch (er) { /* reported */ } }
}

function openExamEditor(id, duplicateOf = null) {
  requireAdmin();
  const c = ctx();
  const src = id ? c.examById[id] : (duplicateOf ? c.examById[duplicateOf] : null);
  const isNew = !id;
  const ex = src ? JSON.parse(JSON.stringify(stripMeta(src))) : {
    ExamID: '', SubjectID: '', PaperName: '', Grade: Number(UI.f.exams.grade) || 10, Date: '', StartTime: '08:30', EndTime: '10:00', VenueID: '',
    InvigilatorTeacherCodes: [], AssignedStudentIDs: [], MatchClasses: [], MatchGroups: [], AutoMatch: true, Notes: ''
  };
  if (duplicateOf) { ex.ExamID = ''; ex.Date = ''; ex.AssignedStudentIDs = []; }
  const selClasses = new Set(ex.MatchClasses || []);
  const selGroups = new Set(ex.MatchGroups || []);
  const invSel = new Set(ex.InvigilatorTeacherCodes || []);
  // students are assigned by class first (default); group is the alternative
  let matchMode = (ex.MatchGroups || []).length && !(ex.MatchClasses || []).length ? 'group' : 'class';
  let root = null;
  let paperPick = ex.PaperName || '';
  let paperOverride = null;   // { sid, grade, names } right after the papers were edited

  /** Papers of the chosen subject in the chosen grade: one by default, none for Quran / Iqra' / Tahfiz. */
  const paperList = (sid, grade) => {
    const sub = ctx().subjectById[sid];
    if (paperOverride && paperOverride.sid === sid && paperOverride.grade === grade) return paperOverride.names;
    return sub ? papersFor(sub, grade) : [];
  };

  const body = `
    <div class="editor-grid">
      <div class="form-grid">
        <div><label class="lbl" for="ex-grade2">Grade <small class="muted">(choose first)</small></label><select id="ex-grade2" class="cell-input">${options(GRADES.map(String), String(ex.Grade))}</select></div>
        <div><label class="lbl" for="ex-sub">Subject</label><select id="ex-sub" class="cell-input"></select></div>
        <div class="full" id="ex-paperbox"></div>
        <div><label class="lbl" for="ex-date2">Date</label><input id="ex-date2" type="date" class="cell-input" value="${esc(ex.Date)}"></div>
        <div><label class="lbl" for="ex-start">Start time</label><input id="ex-start" type="time" class="cell-input" value="${esc(ex.StartTime)}"></div>
        <div><label class="lbl" for="ex-end">End time</label><input id="ex-end" type="time" class="cell-input" value="${esc(ex.EndTime)}"></div>
        <div><label class="lbl" for="ex-venue2">Venue</label><select id="ex-venue2" class="cell-input">${options(venueOptions(), ex.VenueID, { blank: '- choose venue -' })}</select></div>
        <div><label class="lbl" for="ex-id">ExamID</label><input id="ex-id" class="cell-input" value="${esc(ex.ExamID)}" ${isNew ? 'placeholder="auto"' : 'readonly'}></div>
        <div class="full"><label class="lbl" for="ex-notes">Notes</label><input id="ex-notes" class="cell-input" value="${esc(ex.Notes || '')}"></div>
        <div class="full">
          <label class="check"><input type="checkbox" id="ex-auto" ${ex.AutoMatch !== false ? 'checked' : ''}> Auto-match students from current enrolments</label>
          <div id="ex-match" class="note"></div>
        </div>
      </div>
      <div>
        <span class="lbl">Invigilators (any staff member)</span>
        <input type="search" id="ex-invq" class="cell-input" placeholder="Filter staff" aria-label="Filter invigilators">
        <div class="check-grid check-wrap" id="ex-inv"></div>
        <div id="ex-live" class="live-panel"></div>
      </div>
    </div>`;

  const m = openModal({
    title: isNew ? (duplicateOf ? 'Duplicate exam' : 'Schedule exam') : `Edit exam ${ex.ExamID}`,
    wide: true,
    body,
    footer: [
      { label: 'Cancel' },
      {
        label: isNew ? 'Schedule exam' : 'Save exam', kind: 'primary',
        onClick: async () => {
          const d = readDraft();
          if (!d.SubjectID || !d.Date || !d.StartTime || !d.EndTime) { toast('Grade, subject, date and start/end time are required.', 'error'); return false; }
          if (toMin(d.EndTime) <= toMin(d.StartTime)) { toast('End time must be after start time.', 'error'); return false; }
          const errs = conflictsForDraft(ctx(), d).filter((x) => x.severity === 'error');
          if (errs.length) {
            const go = await confirmDialog(`This exam has ${errs.length} conflict(s):<ul class="warn-list">${errs.map((x) => `<li>${esc(x.text)}</li>`).join('')}</ul>Save anyway?`, { okLabel: 'Save anyway', title: 'Scheduling conflicts' });
            if (!go) return false;
          }
          if (d.ExamID === '__draft__') d.ExamID = newExamId(d.SubjectID, d.PaperName, d.Grade);
          await saveDoc('exams', d.ExamID, d);
          toast('Exam saved.', 'success');
        }
      }
    ],
    onOpen: (api) => { root = api.el; wire(); }
  });

  function readDraft() {
    const sid = $('#ex-sub', root).value;
    const d = {
      ExamID: $('#ex-id', root).value.trim() || ex.ExamID || '',
      SubjectID: sid,
      PaperName: currentPaper(),
      Grade: Number($('#ex-grade2', root).value),
      Date: $('#ex-date2', root).value,
      StartTime: $('#ex-start', root).value,
      EndTime: $('#ex-end', root).value,
      VenueID: $('#ex-venue2', root).value,
      InvigilatorTeacherCodes: [...invSel].sort(natCompare),
      MatchClasses: matchMode === 'class' ? [...selClasses] : [],
      MatchGroups: matchMode === 'group' ? [...selGroups] : [],
      AutoMatch: $('#ex-auto', root).checked,
      Notes: $('#ex-notes', root).value.trim()
    };
    d.AssignedStudentIDs = d.AutoMatch ? matchStudentsForExam(d, ctx()) : (ex.AssignedStudentIDs || []);
    if (!d.ExamID) d.ExamID = '__draft__';
    return d;
  }

  function currentPaper() {
    const sid = $('#ex-sub', root).value;
    const list = paperList(sid, Number($('#ex-grade2', root).value));
    if (!list.length) return '';
    return list.length === 1 ? list[0] : (list.includes(paperPick) ? paperPick : list[0]);
  }

  function renderSubjects() {
    const grade = Number($('#ex-grade2', root).value);
    const list = offeredSubjects(grade);
    const cur = $('#ex-sub', root).value || ex.SubjectID;
    const opts = list.map((x) => ({ value: x.SubjectID, label: `${x.SubjectID} - ${x.Name}` }));
    if (cur && !opts.some((o) => o.value === cur) && c.subjectById[cur]) opts.push({ value: cur, label: `${cur} - ${c.subjectById[cur].Name}` });
    $('#ex-sub', root).innerHTML = options(opts, cur, { blank: `- subject offered to Grade ${grade} -` });
  }

  /** One default paper: nothing to choose. More than one: a picker. Quran / Iqra' / Tahfiz: no paper. */
  function renderPapers() {
    const sid = $('#ex-sub', root).value;
    const grade = Number($('#ex-grade2', root).value);
    const sub = ctx().subjectById[sid];
    const box = $('#ex-paperbox', root);
    if (!sub) { box.innerHTML = '<span class="lbl">Paper</span><div class="muted small">Choose a subject. Every subject has one paper by default.</div>'; return; }
    const list = paperList(sid, grade);
    if (!list.length) { box.innerHTML = `<span class="lbl">Paper</span><div class="muted small">${esc(sub.Name)} has no exam paper.</div>`; return; }
    const add = `<button type="button" class="btn btn-sm admin-only" id="ex-addpaper">+ Add extra paper</button>`;
    if (list.length === 1) { box.innerHTML = `<span class="lbl">Paper</span><div class="inline-controls"><span class="chip chip-paper">${esc(list[0])}</span><span class="muted small">default, picked automatically</span>${add}</div>`; return; }
    const cur = list.includes(paperPick) ? paperPick : list[0];
    box.innerHTML = `<label class="lbl" for="ex-paper">Paper <small class="muted">(Grade ${grade} has ${list.length})</small></label><div class="inline-controls"><select id="ex-paper" class="cell-input">${options(list, cur)}</select>${add}</div>`;
  }

  function renderMatch() {
    const sid = $('#ex-sub', root).value;
    const sub = c.subjectById[sid];
    const grade = Number($('#ex-grade2', root).value);
    const classes = S.classes.filter((cl) => Number(cl.Grade) === grade).map((cl) => cl.ClassID);
    const groups = sub ? uniq([...Object.keys(sub.Groups || {}), ...S.students.map((s) => (s.EnrolledSubjects || {})[sub.Name]).filter((g) => g !== undefined)]).sort(natCompare) : [];
    [...selClasses].forEach((x) => { if (!classes.includes(x)) selClasses.delete(x); });
    [...selGroups].forEach((x) => { if (!groups.includes(x)) selGroups.delete(x); });
    const allCls = !selClasses.size;
    $('#ex-match', root).innerHTML = `
      <div class="inline-controls"><span class="lbl">Assign students by</span>
        <label class="check"><input type="radio" name="ex-mm" data-mm="class" ${matchMode === 'class' ? 'checked' : ''}> Class <small class="muted">(default)</small></label>
        <label class="check"><input type="radio" name="ex-mm" data-mm="group" ${matchMode === 'group' ? 'checked' : ''}> Group</label></div>
      ${matchMode === 'class'
    ? `<div class="small muted">Every Grade ${grade} class is ticked by default. Untick a class to leave it out. Only students enrolled in the subject are seated.</div>
      <div class="check-grid">${classes.map((x) => `<label class="check"><input type="checkbox" data-mc="${esc(x)}" ${allCls || selClasses.has(x) ? 'checked' : ''}> ${esc(x)}</label>`).join('') || '<span class="muted">no classes for this grade</span>'}</div>`
    : `<div class="small muted">Tick the groups to seat. Leave all empty to seat every group.</div>
      <div class="check-grid">${groups.map((x) => `<label class="check"><input type="checkbox" data-mg="${esc(x)}" ${selGroups.has(x) ? 'checked' : ''}> ${esc(x)}${sub && sub.Groups && sub.Groups[x] ? ' (' + esc(sub.Groups[x]) + ')' : ''}</label>`).join('') || '<span class="muted">no groups</span>'}</div>`}`;
    $('#ex-match', root).style.display = $('#ex-auto', root).checked ? '' : 'none';
  }

  function renderInv() {
    const q = $('#ex-invq', root).value.trim().toLowerCase();
    $('#ex-inv', root).innerHTML = [...S.staff].sort(byCode).filter((s) => invSel.has(s.TeacherCode) || !q || `${s.Name} ${s.TeacherCode} ${s.Role}`.toLowerCase().includes(q))
      .map((s) => `<label class="check" title="${esc(s.Name)}"><input type="checkbox" data-inv="${esc(s.TeacherCode)}" ${invSel.has(s.TeacherCode) ? 'checked' : ''}> <b>${esc(s.TeacherCode)}</b></label>`).join('')
      || '<span class="muted">No staff.</span>';
  }

  function live() {
    const d = readDraft();
    const v = c.venueById[d.VenueID];
    const n = d.AssignedStudentIDs.length;
    const issues = d.SubjectID && d.Date ? conflictsForDraft(ctx(), d) : [];
    const staleNote = d.AutoMatch ? '' : '<div class="muted small">Manual student list in use - edit it with the Students button.</div>';
    $('#ex-live', root).innerHTML = `
      <span class="lbl">Live check</span>
      <div>${n} student(s) ${d.AutoMatch ? 'matched' : 'on the manual list'}${v ? '' : ' - choose a venue to see capacity'}</div>
      ${v && Number(v.SeatingCapacity) ? bar(n, Number(v.SeatingCapacity)) : ''}
      ${staleNote}
      ${issues.length ? `<ul class="warn-list">${issues.map((i) => `<li class="${i.severity === 'error' ? 'text-bad' : i.severity === 'warn' ? 'text-warn' : 'muted'}">${esc(i.text)}</li>`).join('')}</ul>` : '<div class="text-ok small">No conflicts detected.</div>'}`;
  }

  function wire() {
    renderSubjects(); renderPapers(); renderMatch(); renderInv(); live();
    $('#ex-sub', root).addEventListener('change', () => { paperPick = ''; renderPapers(); renderMatch(); live(); });
    $('#ex-grade2', root).addEventListener('change', () => { paperPick = ''; renderSubjects(); renderPapers(); renderMatch(); live(); });
    $('#ex-auto', root).addEventListener('change', () => { renderMatch(); live(); });
    ['#ex-date2', '#ex-start', '#ex-end', '#ex-venue2'].forEach((q) => $(q, root).addEventListener('input', live));
    $('#ex-invq', root).addEventListener('input', renderInv);
    root.addEventListener('click', (ev) => {
      if (!ev.target.closest('#ex-addpaper')) return;
      const sid = $('#ex-sub', root).value;
      const grade = Number($('#ex-grade2', root).value);
      if (!sid) { toast('Choose a subject first.', 'error'); return; }
      // open the paper list with one extra paper already added, ready to rename
      openPapersEditor(sid, grade, (names) => { paperOverride = { sid, grade, names }; paperPick = names[names.length - 1]; renderPapers(); live(); }, true);
    });
    root.addEventListener('input', (ev) => { if (ev.target.id === 'ex-paper') { paperPick = ev.target.value; live(); } });
    root.addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.inv !== undefined) { t.checked ? invSel.add(t.dataset.inv) : invSel.delete(t.dataset.inv); live(); }
      if (t.dataset.mm !== undefined) { matchMode = t.dataset.mm; renderMatch(); live(); }
      if (t.dataset.mc !== undefined) {
        const boxes = $$('[data-mc]', root);
        const on = boxes.filter((x) => x.checked).map((x) => x.dataset.mc);
        selClasses.clear();
        if (on.length && on.length < boxes.length) on.forEach((x) => selClasses.add(x));
        else if (!on.length) { boxes.forEach((x) => { x.checked = true; }); toast('At least one class stays ticked.', 'info'); }
        live();
      }
      if (t.dataset.mg !== undefined) { t.checked ? selGroups.add(t.dataset.mg) : selGroups.delete(t.dataset.mg); live(); }
    });
  }
  return m;
}

/* ---------- seated student list ---------- */

function openExamStudents(id) {
  const c = ctx();
  const e = c.examById[id];
  if (!e) return;
  let list = [...(e.AssignedStudentIDs || [])];
  let manual = false;
  const v = c.venueById[e.VenueID];
  const title = `${examLabel(e)} - Grade ${e.Grade}`;
  const sub = `${fmtDate(e.Date)} ${e.StartTime || ''}-${e.EndTime || ''}${v ? ' - ' + v.Name : ''}`;
  let root = null;
  let sortMode = 'class';
  const rows = () => list.map((sid) => c.studentById[sid]).filter(Boolean);
  const sorted = () => sortStudents(rows(), sortMode);
  const draw = () => {
    const sts = sorted();
    const group = (s) => (s.EnrolledSubjects || {})[(c.subjectById[e.SubjectID] || {}).Name] ?? '';
    $('#es-count', root).innerHTML = v && Number(v.SeatingCapacity) ? bar(list.length, Number(v.SeatingCapacity)) : `${list.length} student(s)`;
    $('#es-body', root).innerHTML = sts.map((s, i) => `<tr><td class="num">${i + 1}</td><td>${esc(s.StudentID)}</td><td>${esc(s.Name)}</td><td>${esc(s.Class)}</td><td>${esc(group(s))}</td>
      <td class="admin-only"><button class="btn btn-sm btn-danger-ghost" data-rm="${esc(s.StudentID)}">Remove</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">No students seated.</td></tr>';
    $('#es-manual', root).hidden = !manual;
    updateAdminVisibility();
  };
  const m = openModal({
    title: `Students - ${title}`,
    wide: true,
    body: `
      <p class="muted">${esc(sub)}</p>
      <div id="es-count"></div>
      <div class="toolbar"><select id="es-sort" class="cell-input" aria-label="Sort names">${sortOptionsHtml('class')}</select></div>
      <div class="alert alert-info admin-only" id="es-manual" hidden>Unsaved manual changes. Saving switches off auto-match for this exam; use Re-match to restore it.</div>
      <div class="toolbar admin-only">
        <input id="es-add" class="cell-input grow" list="dl-es" placeholder="Add a student by ID or name">
        <datalist id="dl-es">${S.students.map((s) => `<option value="${esc(s.StudentID)}">${esc(s.Name)} (${esc(s.Class)})</option>`).join('')}</datalist>
        <button class="btn btn-sm" id="es-addbtn">Add</button>
        <button class="btn btn-sm" id="es-rematch">Re-match from enrolments</button>
      </div>
      <div class="table-wrap"><table class="data"><thead><tr><th class="num">#</th><th>StudentID</th><th>Name</th><th>Class</th><th>Group</th><th class="admin-only"></th></tr></thead><tbody id="es-body"></tbody></table></div>
      <div class="es-inv"><h3>Invigilation</h3>${(e.InvigilatorTeacherCodes || []).length ? `<ul class="inv-list">${[...e.InvigilatorTeacherCodes].sort(natCompare).map((k) => `<li><b>${esc(fullName(k))}</b> <span class="muted">${esc(k)}</span></li>`).join('')}</ul>` : '<p class="muted">No invigilators assigned yet.</p>'}</div>`,
    footer: [
      { label: 'Print list', onClick: () => { printHtml(studentListSheet(sorted(), title, sub, { invigilators: e.InvigilatorTeacherCodes || [] })); return false; } },
      { label: 'CSV', onClick: () => { csvStudents(sorted(), `exam-students-${slug(id)}`, null, { title, invigilators: e.InvigilatorTeacherCodes || [] }); return false; } },
      { label: 'Close' },
      { label: 'Save list', kind: 'primary', id: 'es-save', onClick: async () => {
        if (!isAdmin()) { toast('Sign in as admin to edit.', 'error'); return false; }
        if (!manual) return true;
        await mergeDoc('exams', id, { AssignedStudentIDs: list, AutoMatch: false });
        toast('Student list saved (auto-match off).', 'success');
      } }
    ],
    onOpen: (api) => {
      root = api.el;
      draw();
      $('#es-sort', root).addEventListener('change', (ev) => { sortMode = ev.target.value; draw(); });
      $('#es-body', root).addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-rm]');
        if (b) { list = list.filter((x) => x !== b.dataset.rm); manual = true; draw(); }
      });
      $('#es-addbtn', root).addEventListener('click', () => {
        const val = $('#es-add', root).value.trim();
        const s = c.studentById[val] || S.students.find((x) => x.Name.toLowerCase() === val.toLowerCase());
        if (!s) { toast('Student not found.', 'error'); return; }
        if (!list.includes(s.StudentID)) { list.push(s.StudentID); manual = true; }
        $('#es-add', root).value = '';
        draw();
      });
      $('#es-rematch', root).addEventListener('click', async () => {
        list = matchStudentsForExam(e, c); manual = false;
        try { await mergeDoc('exams', id, { AssignedStudentIDs: list, AutoMatch: true }); toast('List re-matched and saved.', 'success'); } catch (er) { /* reported */ }
        draw();
      });
    }
  });
  return m;
}

VIEWS.exams = { build: examsBuild, refresh: examsRefresh };

/* =====================================================================
   9b. Teaching timetable (periods x days), compare, print
   ===================================================================== */

const tm = (hhmm) => String(hhmm || '').replace(/^0/, '').replace(':', ':');
const timeSpan = (info) => (info.start ? `${tm(info.start)} - ${tm(info.end)}` : '');
const slotKey = (day, p) => `${day}${p}`;

/** Slot colours: pastel presets plus any custom colour. Text colour is chosen for contrast. */
const SLOT_COLORS = ['#ffd6d6', '#ffe3c2', '#fff3bf', '#d8f5c9', '#c9f0e6', '#cfe8ff', '#dcd6ff', '#f6d6f2', '#e5e0d8', '#bfe3a8'];
const validColor = (c) => /^#[0-9a-fA-F]{6}$/.test(String(c || ''));
function textOn(hex) {
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#1b2a2a' : '#ffffff';
}
const slotStyle = (slot) => (slot && validColor(slot.Color) ? `style="background:${slot.Color};color:${textOn(slot.Color)}"` : '');

/** Teachers who can appear in the timetable: teaching staff, anyone with an assignment, anyone already placed. */
function ttTeachers() {
  const codes = new Set(teachingStaff().map((s) => s.TeacherCode));
  S.assignments.forEach((a) => codes.add(a.TeacherCode));
  S.timetable.forEach((t) => codes.add(t.TeacherCode));
  return [...codes].filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
}

/** What a teacher is assigned to teach (the Subjects / Teaching assignments), each with its default venue. */
function ttUnits(code) {
  const c = ctx();
  const ids = Object.keys(c.classById);
  return S.assignments.filter((a) => a.TeacherCode === code).map((a) => ({ a, e: entryFromAssignment(a, ids) }))
    .sort((x, y) => natCompare(x.e.SubjectID, y.e.SubjectID) || natCompare(x.e.Grade, y.e.Grade) || natCompare(x.e.Class || x.e.Group, y.e.Class || y.e.Group));
}

const ttVenueLabel = (id) => { const v = ctx().venueById[id]; return v && !v.IsClass ? v.Name : (id || ''); };
const isWholeGrade = (e) => !e.Class && e.Group === WHOLE_GRADE_GROUP;
const ttWho = (e) => (e.Class ? e.Class : isWholeGrade(e) ? `Gr ${e.Grade || '?'} (all)` : `Gr ${e.Grade || '?'}${e.Group ? ' grp ' + e.Group : ''}`);
/** Longer wording for lists and pickers. */
const ttWhoLong = (e) => (e.Class ? `Class ${e.Class}` : isWholeGrade(e) ? `Grade ${e.Grade || '?'} (whole grade)` : `Grade ${e.Grade || '?'} group ${e.Group}`);
/** On the printed sheet a whole-grade lesson lists every class of the grade, like the school sheet (9F/9G/9R). */
const ttWhoPrint = (e) => (isWholeGrade(e) ? (gradeClasses(e.Grade).map((cl) => cl.ClassID).join('/') || `Gr ${e.Grade}`) : ttWho(e));

/** The three lines of a cell, as in the school's printed timetable: venue, classes (bold), subject codes. */
function ttCellParts(slot) {
  const en = (slot && slot.Entries) || [];
  const venues = uniq(en.map((e) => (e.Venue && e.Venue !== e.Class ? ttVenueLabel(e.Venue) : '')).filter(Boolean));
  const classes = uniq(en.map(ttWho));
  const subjects = uniq(en.map((e) => e.SubjectID));
  return { venues, classes, subjects };
}

function ttClashSet(code) {
  const out = new Map();
  timetableVenueClashes(S.timetable).forEach((cl) => { if (cl.teachers.includes(code)) out.set(cl.slot, cl); });
  return out;
}

/** The timetable grid. editable = clickable buttons; otherwise plain cells (print). */
function ttGridHtml(code, { editable = false } = {}) {
  const map = slotsOfTeacher(S.timetable, code);
  const per = lessonsPerDay(map);
  const clash = editable ? ttClashSet(code) : new Map();
  const ids = new Set(S.assignments.filter((a) => a.TeacherCode === code).map((a) => a.id));
  const head = TT_PERIOD_NUMBERS.map((n) => {
    const i = periodInfo('Mo', n);
    return `<th scope="col"><div class="tt-pn">${n}</div><div class="tt-pt">${esc(timeSpan(i))}</div><div class="tt-pd">${i.mins} min</div></th>`;
  }).join('');
  const rows = TT_DAYS.map((d) => {
    const cells = TT_PERIOD_NUMBERS.map((n) => {
      const info = periodInfo(d.id, n);
      const base = periodInfo('Mo', n);
      const own = info.start !== base.start || info.end !== base.end;
      const tline = own && info.kind !== 'none' ? `<span class="tt-own">${esc(timeSpan(info))}</span>` : '';
      if (info.kind === 'none') return '<td class="tt-cell tt-none" aria-label="No school"></td>';
      if (info.kind === 'break') return `<td class="tt-cell tt-break"><span class="tt-brk">Break</span>${tline}</td>`;
      const slot = map[slotKey(d.id, n)];
      const filled = slot && (slot.Entries || []).length;
      const p = ttCellParts(slot);
      const orphan = filled && slot.Entries.some((e) => e.AssignmentId && !ids.has(e.AssignmentId));
      const cl = clash.get(slotKey(d.id, n));
      const inner = filled
        ? `<span class="tt-v">${esc(p.venues.join(', '))}</span><span class="tt-c">${esc(p.classes.join(' / '))}</span><span class="tt-s">${esc(p.subjects.join(' / '))}</span>${tline}`
        : `<span class="tt-plus" aria-hidden="true">${editable ? '+' : ''}</span>${tline}`;
      const colored = filled && slot && validColor(slot.Color);
      const cls = `tt-cell ${filled ? 'tt-filled' : 'tt-empty'} ${colored ? 'tt-colored' : ''} ${orphan ? 'tt-orphan' : ''} ${cl ? 'tt-clash' : ''}`;
      const title = cl ? `Venue ${cl.venue} is also used by ${cl.teachers.filter((t) => t !== code).join(', ')} in this period` : orphan ? 'An assignment placed here has since been removed' : '';
      return editable
        ? `<td class="${cls}" ${colored ? slotStyle(slot) : ''}><button type="button" class="tt-slot" data-act="slot" data-day="${d.id}" data-p="${n}" title="${esc(title)}" aria-label="${esc(d.name + ' period ' + n + (filled ? ': ' + p.subjects.join(', ') + ' ' + p.classes.join(', ') : ': empty'))}">${inner}</button></td>`
        : `<td class="${cls}" ${colored ? slotStyle(slot) : ''}>${inner}</td>`;
    }).join('');
    return `<tr><th scope="row" class="tt-day"><span class="tt-day-s">${d.id}</span><span class="tt-day-f">${d.name}</span></th>${cells}<td class="tt-sum">${per[d.id] || 0}</td></tr>`;
  }).join('');
  return `<table class="tt-grid"><thead><tr><th class="tt-corner"></th>${head}<th scope="col" class="tt-sumh">Sum of lessons</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** School name, sub line and logo for printed sheets (admin can upload the logo in Settings). */
const DEFAULT_SCHOOL = 'INTERNATIONAL ISLAMIC SCHOOL MALAYSIA (SECONDARY)';
const DEFAULT_SCHOOL_SUB = 'IIUM SCHOOLS SDN BHD, KL, WILAYAH PERSEKUTUAN';
function brand() {
  const b = S.settings.find((d) => d._id === 'branding') || {};
  return { logo: b.LogoDataUrl || 'icons/icon-192.png', hasLogo: !!b.LogoDataUrl, name: b.SchoolName || DEFAULT_SCHOOL, sub: b.SchoolSub !== undefined ? b.SchoolSub : DEFAULT_SCHOOL_SUB };
}
/** School name on two lines, the bracket part (SECONDARY) goes to the second line. */
const brandNameHtml = (name) => esc(name).replace(/\s*\(/, '<br>(');
/** Shared sheet header: logo top left, school name centred, short title / name on the right. */
function sheetBrandHead(rightHtml = '') {
  const b = brand();
  return `<header class="ttp-head"><div class="ttp-logo"><img src="${esc(b.logo)}" alt="School logo">${b.sub ? `<small>${esc(b.sub)}</small>` : ''}</div>
    <div class="ttp-title">${brandNameHtml(b.name)}</div><div class="ttp-right">${rightHtml}</div></header>`;
}

/** The printed grid: fixed column widths and fixed row heights so every border lines up whatever is placed in a slot. */
function ttPrintTable(code) {
  const map = slotsOfTeacher(S.timetable, code);
  const per = lessonsPerDay(map);
  const head = TT_PERIOD_NUMBERS.map((n) => { const i = periodInfo('Mo', n); return `<th scope="col"><span class="ttp-pn">${n}</span><span class="ttp-pt">${esc(timeSpan(i))}</span></th>`; }).join('');
  const rows = TT_DAYS.map((d) => {
    const cells = TT_PERIOD_NUMBERS.map((n) => {
      const info = periodInfo(d.id, n);
      const base = periodInfo('Mo', n);
      const own = info.start !== base.start || info.end !== base.end;
      const slot = map[slotKey(d.id, n)];
      const en = (slot && slot.Entries) || [];
      if (info.kind === 'none' || info.kind === 'break' || !en.length) {
        return `<td><div class="ttp-in">${own && info.kind === 'lesson' ? `<span class="ttp-own">${esc(timeSpan(info))}</span>` : ''}</div></td>`;
      }
      const venues = uniq(en.map((e) => ttVenueLabel(e.Venue || e.Class)).filter(Boolean));
      const classes = uniq(en.map(ttWhoPrint));
      const subjects = uniq(en.map((e) => e.SubjectID));
      const colored = validColor(slot.Color) ? `style="background:${slot.Color}"` : '';
      return `<td ${colored}><div class="ttp-in"><span class="ttp-v">${esc(venues.join(', '))}</span><span class="ttp-c">${esc(classes.join(' / '))}</span><span class="ttp-s">${esc(subjects.join('/'))}${own ? ' ' + esc(timeSpan(info)) : ''}</span></div></td>`;
    }).join('');
    return `<tr><th scope="row" class="ttp-day">${d.id === 'Mo' ? 'Mo' : d.id === 'Tu' ? 'Tu' : d.id}</th>${cells}<td class="ttp-sum">${per[d.id] || 0}</td></tr>`;
  }).join('');
  return `<table class="ttp"><colgroup><col class="ttp-c0">${TT_PERIOD_NUMBERS.map(() => '<col>').join('')}<col class="ttp-c1"></colgroup>
    <thead><tr><th></th>${head}<th scope="col" class="ttp-sumh">Sum of lessons</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** Printable timetable sheets: one A4 landscape page per teacher, laid out like the school's own timetable. */
function timetableSheetHtml(codes) {
  const stamp = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
  return codes.map((code) => `<section class="sheet tt-sheet">
      ${sheetBrandHead(`<span class="ttp-teacher" title="${esc(fullName(code))}">${esc(code)}</span>`)}
      ${ttPrintTable(code)}
      <footer class="ttp-foot"><span>Timetable generated: ${esc(stamp)}</span><span>IISM Academic Manager</span></footer>
    </section>`).join('');
}

/* ---------- view ---------- */

function timetableBuild() {
  const root = $('#view-timetable');
  const f = UI.f.timetable;
  root.innerHTML = `
    <div class="toolbar tt-modes" role="tablist" aria-label="Timetable mode">
      <button type="button" class="btn" data-act="mode" data-mode="edit" role="tab">Teacher timetable</button>
      <button type="button" class="btn" data-act="mode" data-mode="compare" role="tab">Compare teachers</button>
      <span class="spacer"></span>
      <button type="button" class="btn admin-only" data-act="bulk">Bulk print...</button>
    </div>
    <div id="tt-edit">
      <div class="toolbar">
        <label class="lbl-inline" for="tt-teacher"><b>Teacher</b></label>
        <select id="tt-teacher" class="cell-input" aria-label="Teacher"></select>
        <span class="muted" id="tt-summary"></span><span class="spacer"></span>
        <button type="button" class="btn" data-act="print">Print timetable</button>
        <button type="button" class="btn btn-danger-ghost" data-act="clearall">Clear this timetable</button>
      </div>
      <p class="muted small" id="tt-help"></p>
      <div class="tt-wrap" id="tt-grid"></div>
      <h3 class="tt-h3">Assigned subjects <span class="muted small" id="tt-check-sum"></span></h3>
      <div class="table-wrap" id="tt-check"></div>
    </div>
    <div id="tt-compare" hidden>
      <p class="muted small">Tick up to five teachers to see which periods all of them are free. A teacher with no lessons placed yet counts as free.</p>
      <div class="check-grid check-wrap tt-pick" id="tt-pick"></div>
      <div class="toolbar"><label class="check"><input type="checkbox" id="tt-onlyfree"> Highlight only slots where everyone is free</label><span class="spacer"></span><span class="muted" id="tt-cmp-sum"></span></div>
      <div class="tt-wrap" id="tt-cmp-grid"></div>
      <div id="tt-cmp-list"></div>
    </div>`;
  $('#tt-teacher', root).addEventListener('change', (e) => { f.teacher = e.target.value; timetableRefresh(); });
  $('#tt-onlyfree', root).addEventListener('change', (e) => { f.cmpOnlyFree = e.target.checked; timetableRefresh(); });
  $('#tt-pick', root).addEventListener('change', (e) => {
    const t = e.target.closest('[data-cmp]');
    if (!t) return;
    const set = new Set(f.compare);
    if (t.checked) { if (set.size >= 5) { t.checked = false; toast('You can compare up to five teachers.', 'info'); return; } set.add(t.dataset.cmp); } else set.delete(t.dataset.cmp);
    f.compare = [...set];
    timetableRefresh();
  });
  bindActions(root, {
    mode: (t) => { f.mode = t.dataset.mode; timetableRefresh(); },
    slot: (t) => { if (!f.teacher) return; openSlotPicker(f.teacher, t.dataset.day, Number(t.dataset.p)); },
    print: () => { if (!f.teacher) { toast('Choose a teacher first.', 'info'); return; } printHtml(timetableSheetHtml([f.teacher]), { orientation: 'landscape' }); },
    bulk: () => openBulkPrint(),
    clearall: () => clearTeacherTimetable(f.teacher)
  });
}

function timetableRefresh() {
  const root = $('#view-timetable');
  const f = UI.f.timetable;
  const teachers = ttTeachers();
  $$('[data-act="mode"]', root).forEach((b) => { const on = b.dataset.mode === f.mode; b.classList.toggle('btn-primary', on); b.setAttribute('aria-selected', String(on)); });
  $('#tt-edit', root).hidden = f.mode !== 'edit';
  $('#tt-compare', root).hidden = f.mode !== 'compare';
  if (f.mode === 'compare') { ttCompareRefresh(teachers); return; }

  const lock = !isAdmin() && UI.teacher ? UI.teacher.code : '';
  if (lock) f.teacher = lock;
  fillSelect($('#tt-teacher', root), (lock ? [lock] : teachers).map((t) => ({ value: t, label: t })), f.teacher, lock ? null : '- choose a teacher -');
  $('#tt-teacher', root).disabled = !!lock;
  $('#tt-help', root).textContent = lock
    ? 'Click a slot to fill it with one of your subjects, change the venue, and pick a colour for the slot. Add subjects first in the My subjects tab. Click a filled slot to change or clear it.'
    : 'Choose a teacher, then click a slot to fill it with one of the subjects assigned to that teacher (class or grade group, and venue). Click a filled slot to change, colour or clear it.';
  const gridEl = $('#tt-grid', root), checkEl = $('#tt-check', root);
  if (!f.teacher) {
    $('#tt-summary', root).textContent = `${teachers.length} teachers`;
    gridEl.innerHTML = `<div class="start-prompt"><h2>Choose a teacher</h2><p>A blank timetable appears. Click any slot to fill it with a subject assigned to that teacher.</p></div>`;
    checkEl.innerHTML = '';
    $('#tt-check-sum', root).textContent = '';
    $$('[data-act="print"],[data-act="clearall"]', root).forEach((b) => { b.disabled = true; });
    return;
  }
  $$('[data-act="print"],[data-act="clearall"]', root).forEach((b) => { b.disabled = false; });
  const code = f.teacher;
  const map = slotsOfTeacher(S.timetable, code);
  const lessons = Object.values(map).filter((s) => (s.Entries || []).length).length;
  $('#tt-summary', root).innerHTML = `<b>${esc(fullName(code))}</b> &middot; ${lessons} lesson(s) placed`;
  gridEl.innerHTML = ttGridHtml(code, { editable: canEditAs(code) });

  /* the assigned subjects, with whether each is in the timetable yet */
  const units = ttUnits(code);
  const placed = {};
  Object.values(map).forEach((s) => (s.Entries || []).forEach((e) => { (placed[e.AssignmentId] ||= []).push(slotKey(s.Day, s.Period)); }));
  const done = units.filter((u) => (placed[u.a.id] || []).length).length;
  $('#tt-check-sum', root).innerHTML = units.length
    ? `${done} of ${units.length} inserted ${done === units.length ? badge('All placed', 'ok') : badge(`${units.length - done} not placed yet`, 'warn')}`
    : '';
  const orphans = Object.values(map).flatMap((s) => (s.Entries || []).filter((e) => e.AssignmentId && !units.some((u) => u.a.id === e.AssignmentId)).map((e) => `${slotKey(s.Day, s.Period)} ${e.SubjectID} ${ttWho(e)}`));
  checkEl.innerHTML = `<table class="data"><thead><tr><th>Subject</th><th>Class / grade group</th><th>Venue</th><th class="num">Students</th><th class="num">Periods</th><th>Placed in</th><th>Status</th></tr></thead><tbody>
    ${units.map(({ a, e }) => {
      const at = placed[a.id] || [];
      return `<tr class="${at.length ? '' : 'row-warn'}"><td><b>${esc(e.SubjectID)}</b> <small class="muted">${esc(subjectName(e.SubjectID))}</small></td><td>${esc(ttWhoLong(e))}</td>
        <td>${esc(e.Venue ? ttVenueLabel(e.Venue) || e.Venue : '-')}</td><td class="num">${assignmentStudentCount(a)}</td><td class="num">${at.length}</td>
        <td>${at.map((k) => `<span class="chip">${esc(k)}</span>`).join(' ') || '<span class="muted">-</span>'}</td>
        <td>${at.length ? badge('In timetable', 'ok') : badge('Not placed', 'warn')}</td></tr>`;
    }).join('') || `<tr><td colspan="7" class="empty">${esc(code)} has no subjects assigned yet. ${UI.teacher ? 'Add them in the My subjects tab.' : 'Assign them in the Subjects tab.'}</td></tr>`}</tbody></table>
    ${orphans.length ? `<p class="text-warn small">Placed in the timetable but no longer assigned: ${esc(orphans.join('; '))}. Open the slot to remove it.</p>` : ''}`;
}

/* ---------- fill a slot ---------- */

function openSlotPicker(code, day, period) {
  requireAs(code);
  const info = periodInfo(day, period);
  const dayName = (TT_DAYS.find((d) => d.id === day) || {}).name || day;
  const id = slotDocId(code, day, period);
  const existing = S.timetable.find((s) => s._id === id);
  const have = new Map(((existing && existing.Entries) || []).map((e) => [e.AssignmentId, e]));
  const units = ttUnits(code);
  const placedCount = {};
  S.timetable.filter((s) => s.TeacherCode === code).forEach((s) => (s.Entries || []).forEach((e) => { placedCount[e.AssignmentId] = (placedCount[e.AssignmentId] || 0) + 1; }));
  const orphan = [...have.values()].filter((e) => !units.some((u) => u.a.id === e.AssignmentId));
  const others = S.timetable.filter((s) => s.Day === day && s.Period === period && s.TeacherCode !== code);
  let slotColor = existing && validColor(existing.Color) ? existing.Color : '';
  const rowHtml = (key, label, sub, venue, checked, extra = '') => `<div class="tt-pick-row ${checked ? 'on' : ''}" data-key="${esc(key)}">
      <label class="check tt-pick-main"><input type="checkbox" data-pick="${esc(key)}" ${checked ? 'checked' : ''}> <span><b>${label}</b><small class="muted"> ${sub}</small></span></label>
      <select class="cell-input tt-venue" data-venue="${esc(key)}" aria-label="Venue">${options(assignVenueOptions(venue), venue, { blank: '- no venue -' })}</select>${extra}
      <div class="tt-warn small text-warn" data-warn="${esc(key)}"></div></div>`;
  const body = `
    <p class="muted">${esc(dayName)} &middot; period ${period} &middot; ${esc(timeSpan(info))} (${info.mins} min)</p>
    ${units.length || orphan.length ? `<p class="muted small">Tick every subject taught in this slot. Tick more than one when classes are combined or taught side by side. Change the venue if needed.</p>` : ''}
    <div id="tt-picks">
      ${units.map(({ a, e }) => {
        const cur = have.get(a.id);
        const n = placedCount[a.id] || 0;
        return rowHtml(a.id, `${esc(e.SubjectID)} - ${esc(e.Class ? e.Class : ttWhoLong(e))}`, `${esc(subjectName(e.SubjectID))} &middot; ${n ? `in ${n} period(s)` : 'not placed yet'}`, cur ? cur.Venue : e.Venue, !!cur);
      }).join('')}
      ${orphan.map((e) => rowHtml(e.AssignmentId, `${esc(e.SubjectID)} - ${esc(ttWho(e))}`, '(assignment no longer exists - untick to remove)', e.Venue, true)).join('')}
      ${units.length || orphan.length ? '' : `<p class="empty">${esc(fullName(code))} has no subjects assigned yet. ${UI.teacher ? 'Add them in the My subjects tab first.' : 'Assign them in the Subjects tab first.'}</p>`}
    </div>
    <div class="tt-color-box"><span class="lbl">Slot colour</span>
      <div class="swatch-row" id="tt-swatches"><button type="button" class="swatch swatch-none" data-color="" title="No colour" aria-label="No colour">none</button>${SLOT_COLORS.map((c) => `<button type="button" class="swatch" data-color="${c}" style="background:${c}" aria-label="Colour ${c}"></button>`).join('')}<input type="color" id="tt-color-custom" class="color-input" value="${validColor(slotColor) ? slotColor : '#cfe8ff'}" aria-label="Custom colour"></div></div>`;
  const m = openModal({
    title: `${fullName(code)} - ${day} period ${period}`, wide: true, body,
    footer: [
      { label: 'Cancel' },
      ...(existing ? [{ label: 'Clear slot', kind: 'danger', onClick: async () => { await ttClearSlot(code, id, day, period); toast('Slot cleared.', 'success'); } }] : []),
      {
        label: 'Save slot', kind: 'primary',
        onClick: async () => {
          const entries = [];
          $$('.tt-pick-row', m.el).forEach((r) => {
            const key = r.dataset.key;
            if (!$('[data-pick]', r).checked) return;
            const venue = $('[data-venue]', r).value;
            const u = units.find((x) => x.a.id === key);
            const base = u ? u.e : have.get(key);
            if (base) entries.push({ ...base, AssignmentId: key, Venue: venue });
          });
          if (!entries.length) {
            if (existing) { await ttClearSlot(code, id, day, period); toast('Slot cleared.', 'success'); }
            return;
          }
          await saveAs('timetable', code, id, { TeacherCode: code, Day: day, Period: period, Entries: entries, Color: slotColor });
          toast(`${day} period ${period} saved.`, 'success');
        }
      }
    ],
    onOpen: (api) => {
      const root = api.el;
      const check = () => {
        $$('.tt-pick-row', root).forEach((r) => {
          const on = $('[data-pick]', r).checked;
          r.classList.toggle('on', on);
          const v = $('[data-venue]', r).value;
          const clash = on && v ? others.filter((s) => (s.Entries || []).some((e) => e.Venue === v)).map((s) => s.TeacherCode) : [];
          $('[data-warn]', r).textContent = clash.length ? `${ttVenueLabel(v) || v} is also used by ${uniq(clash).join(', ')} in this period.` : '';
        });
      };
      root.addEventListener('change', check);
      const mark = () => $$('#tt-swatches .swatch', root).forEach((b) => b.classList.toggle('on', b.dataset.color === slotColor));
      root.addEventListener('click', (e) => { const b = e.target.closest('#tt-swatches [data-color]'); if (!b) return; slotColor = b.dataset.color; mark(); });
      $('#tt-color-custom', root).addEventListener('input', (e) => { slotColor = e.target.value; mark(); });
      mark();
      check();
    }
  });
  return m;
}

const ttClearSlot = (code, id, day, period) => removeAs('timetable', code, id, { TeacherCode: code, Day: day, Period: period, Entries: [] });

async function clearTeacherTimetable(code) {
  if (!code) return;
  const mine = S.timetable.filter((s) => s.TeacherCode === code);
  if (!mine.length) { toast('This timetable is already empty.', 'info'); return; }
  const ok = await confirmDialog(`Clear all ${mine.length} filled slot(s) of <b>${esc(fullName(code))}</b>? The teaching assignments stay.`, { danger: true, okLabel: 'Clear timetable' });
  if (!ok) return;
  try {
    await writeAs(code, () => store.batch(mine.map((s) => (isAdmin()
      ? { type: 'delete', col: COL.timetable, id: s._id }
      : { type: 'set', col: COL.timetable, id: s._id, data: { TeacherCode: code, Day: s.Day, Period: s.Period, Entries: [], ...passFor(code) } }))));
    logActivity('timetable.clear', `Cleared the whole timetable (${mine.length} slot(s))${isAdmin() ? ' of ' + code : ''}`, { teacher: code });
    toast('Timetable cleared.', 'success');
  } catch (e) { /* reported */ }
}

/* ---------- bulk print ---------- */

function openBulkPrint() {
  const teachers = ttTeachers();
  const count = (code) => Object.values(slotsOfTeacher(S.timetable, code)).filter((s) => (s.Entries || []).length).length;
  const m = openModal({
    title: 'Print timetables', wide: true,
    body: `<p class="muted small">One A4 landscape page per teacher. Tick the teachers to print.</p>
      <div class="toolbar"><button type="button" class="btn btn-sm" data-sel="all">Select all</button><button type="button" class="btn btn-sm" data-sel="filled">Only with lessons</button><button type="button" class="btn btn-sm" data-sel="none">None</button><span class="spacer"></span><span class="muted" id="bp-n"></span></div>
      <div class="check-grid check-wrap tt-bulk">${teachers.map((t) => `<label class="check" title="${esc(fullName(t))}"><input type="checkbox" data-bp="${esc(t)}" ${UI.f.timetable.bulk.includes(t) ? 'checked' : ''}> <b>${esc(t)}</b> <small class="muted">${count(t)}</small></label>`).join('')}</div>`,
    footer: [
      { label: 'Cancel' },
      {
        label: 'Print selected', kind: 'primary',
        onClick: () => {
          const sel = $$('[data-bp]:checked', m.el).map((i) => i.dataset.bp);
          if (!sel.length) { toast('Tick at least one teacher.', 'error'); return false; }
          UI.f.timetable.bulk = sel;
          setTimeout(() => printHtml(timetableSheetHtml(sel), { orientation: 'landscape' }), 50);
          return true;
        }
      }
    ],
    onOpen: (api) => {
      const root = api.el;
      const n = () => { $('#bp-n', root).textContent = `${$$('[data-bp]:checked', root).length} selected`; };
      root.addEventListener('change', n);
      root.addEventListener('click', (e) => {
        const b = e.target.closest('[data-sel]');
        if (!b) return;
        $$('[data-bp]', root).forEach((i) => { i.checked = b.dataset.sel === 'all' || (b.dataset.sel === 'filled' && count(i.dataset.bp) > 0); });
        n();
      });
      n();
    }
  });
  return m;
}

/* ---------- compare up to five teachers ---------- */

function ttCompareRefresh(teachers) {
  const root = $('#view-timetable');
  const f = UI.f.timetable;
  f.compare = f.compare.filter((c) => teachers.includes(c));
  const full = f.compare.length >= 5;
  $('#tt-pick', root).innerHTML = teachers.map((t) => `<label class="check" title="${esc(fullName(t))}"><input type="checkbox" data-cmp="${esc(t)}" ${f.compare.includes(t) ? 'checked' : ''} ${full && !f.compare.includes(t) ? 'disabled' : ''}> <b>${esc(t)}</b></label>`).join('');
  $('#tt-onlyfree', root).checked = f.cmpOnlyFree;
  const codes = f.compare;
  const out = $('#tt-cmp-grid', root), list = $('#tt-cmp-list', root);
  if (codes.length < 2) {
    $('#tt-cmp-sum', root).textContent = `${codes.length} of 5 chosen`;
    out.innerHTML = `<div class="start-prompt"><h2>Choose two to five teachers</h2><p>The free periods they share will be highlighted.</p></div>`;
    list.innerHTML = '';
    return;
  }
  const res = compareTimetables(S.timetable, codes);
  const empty = codes.filter((c) => !S.timetable.some((s) => s.TeacherCode === c && (s.Entries || []).length));
  const allFree = Object.entries(res).filter(([, r]) => r.all).map(([k]) => k);
  $('#tt-cmp-sum', root).innerHTML = `${codes.length} of 5 chosen &middot; <b>${allFree.length}</b> slot(s) where everyone is free`;
  const head = TT_PERIOD_NUMBERS.map((n) => { const i = periodInfo('Mo', n); return `<th scope="col"><div class="tt-pn">${n}</div><div class="tt-pt">${esc(timeSpan(i))}</div></th>`; }).join('');
  const rows = TT_DAYS.map((d) => `<tr><th scope="row" class="tt-day"><span class="tt-day-s">${d.id}</span><span class="tt-day-f">${d.name}</span></th>${TT_PERIOD_NUMBERS.map((n) => {
    const info = periodInfo(d.id, n);
    if (info.kind === 'none') return '<td class="tt-cell tt-none"></td>';
    if (info.kind === 'break') return '<td class="tt-cell tt-break"><span class="tt-brk">Break</span></td>';
    const r = res[slotKey(d.id, n)];
    const dim = f.cmpOnlyFree && !r.all;
    const own = `<span class="tt-own">${esc(timeSpan(info))}</span>`;
    if (r.all) return `<td class="tt-cell tt-allfree"><span class="tt-free-t">All free</span>${d.id === 'Fr' ? own : ''}</td>`;
    return `<td class="tt-cell tt-part ${dim ? 'tt-dim' : ''}"><span class="tt-free-n">${r.free.length} / ${codes.length} free</span><span class="tt-busy">busy: ${esc(r.busy.join(', '))}</span>${d.id === 'Fr' ? own : ''}</td>`;
  }).join('')}</tr>`).join('');
  out.innerHTML = `<table class="tt-grid tt-cmp"><thead><tr><th class="tt-corner"></th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  list.innerHTML = `${empty.length ? `<p class="text-warn small">${esc(empty.join(', '))} ${empty.length === 1 ? 'has' : 'have'} no lessons placed yet, so ${empty.length === 1 ? 'counts' : 'count'} as free everywhere.</p>` : ''}
    <h3 class="tt-h3">Slots where all ${codes.length} teachers are free</h3>
    <div>${allFree.map((k) => { const d = TT_DAYS.find((x) => x.id === k.slice(0, 2)); const n = Number(k.slice(2)); const i = periodInfo(d.id, n); return `<span class="chip chip-free" title="${esc(d.name)} ${esc(timeSpan(i))}">${esc(d.id)} P${n} <small>${esc(timeSpan(i))}</small></span>`; }).join(' ') || '<span class="muted">No slot is free for all of them.</span>'}</div>`;
}

VIEWS.timetable = { build: timetableBuild, refresh: timetableRefresh };

/* =====================================================================
   10. Printable sheets and CSV exports
   ===================================================================== */

const SCHOOL = 'IISM';
const printedOn = () => new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
const byClassName = (a, b) => natCompare(a.Class, b.Class) || natCompare(a.Name, b.Name);

function sheetHead(title, subtitle) {
  return `<header class="sheet-head"><div><div class="sheet-school">${SCHOOL}</div><h1>${esc(title)}</h1>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div><div class="sheet-date">Printed ${esc(printedOn())}</div></header>`;
}

function simpleTable(headers, rows, { numbered = false, emptyText = 'Nothing to show.' } = {}) {
  const head = (numbered ? '<th class="num">#</th>' : '') + headers.map((h) => `<th>${esc(h)}</th>`).join('');
  const body = rows.map((r, i) => `<tr>${numbered ? `<td class="num">${i + 1}</td>` : ''}${r.map((v) => `<td>${v === null || v === undefined ? '' : v}</td>`).join('')}</tr>`).join('')
    || `<tr><td colspan="${headers.length + (numbered ? 1 : 0)}" class="empty">${esc(emptyText)}</td></tr>`;
  return `<table class="sheet-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/* ---------- student lists ---------- */

/**
 * Split a name list into sections so every class (or, when a subject is chosen without a group,
 * every group) gets its own header, count and numbering.
 */
function listSections(list, { subject = '', group = '' } = {}) {
  const byGroup = !!subject && !group;
  const map = new Map();
  list.forEach((s) => {
    const key = byGroup ? String((s.EnrolledSubjects || {})[subject] ?? '') : String(s.Class || '');
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(s);
  });
  const keys = [...map.keys()].sort(natCompare);
  if (!keys.length) return [{ key: '', label: '', students: [] }];
  return keys.map((k) => ({ key: k, label: byGroup ? `${subject} - group ${k || '?'}` : `Class ${k || '?'}`, students: map.get(k) }));
}

/** Invigilator names, printed below a name list: full names with a signature box. */
function invigilationBlockHtml(codes) {
  const list = uniq(codes || []).sort(natCompare);
  const rows = list.length
    ? list.map((k) => [esc(fullName(k)), esc(k), ''])
    : [['', '', ''], ['', '', '']];
  return `<div class="sheet-inv"><h2>Invigilation</h2>${simpleTable(['Invigilator', 'Code', 'Signature'], rows)}</div>`;
}

function studentListSheet(list, title, subtitle, opts = {}) {
  const extra = opts.extra;
  const headers = ['StudentID', 'Name', 'Gender', 'Class', ...(extra ? [extra.header] : []), 'Signature'];
  const sections = listSections(list, opts);
  return sections.map((sec) => {
    const rows = sec.students.map((s) => [esc(s.StudentID), esc(s.Name), esc(s.Gender), esc(s.Class), ...(extra ? [esc(extra.map[s.StudentID] || '')] : []), '']);
    return `<section class="sheet">${sheetHead(title, [subtitle, sec.label].filter(Boolean).join(' - '))}<p class="sheet-meta">${sec.students.length} student(s)${sections.length > 1 ? ` in ${esc(sec.label)} (${list.length} in total)` : ''}</p>${simpleTable(headers, rows, { numbered: true, emptyText: 'No students match.' })}${opts.invigilators ? invigilationBlockHtml(opts.invigilators) : ''}</section>`;
  }).join('');
}

/** CSV with the header row repeated for every class / group, each introduced by its own title row. */
function csvStudents(list, filename = 'students', extra = null, opts = {}) {
  const c = ctx();
  const headers = ['StudentID', 'Name', 'Gender', 'Class', 'Grade', 'Stream', 'IntensiveEnglish', ...(isAdmin() ? ['BirthDate'] : []), 'SportHouse', 'Club', 'Nationality', 'EnrolledSubjects', ...(extra ? [extra.header] : [])];
  const toRow = (s) => [s.StudentID, s.Name, s.Gender, s.Class, s.Grade, (c.evals[s.StudentID] && c.evals[s.StudentID].req.stream) || s.Stream || '', s.IntensiveEnglish ? 'Yes' : '',
    ...(isAdmin() ? [fmtBirth(s.BirthDate)] : []), s.SportHouse || '', s.Club || '', s.Nationality || '', enrolmentToString(s.EnrolledSubjects), ...(extra ? [extra.map[s.StudentID] || ''] : [])];
  const sections = listSections(list, opts);
  const blocks = sections.map((sec) => {
    const title = toCsv([[opts.title, sec.label].filter(Boolean).join(' - ') || 'Student list'], []);
    const table = toCsv(headers, sec.students.map(toRow)).replace(/^\uFEFF/, '');
    const inv = opts.invigilators ? '\r\n' + toCsv(['Invigilator', 'Code'], uniq(opts.invigilators).sort(natCompare).map((k) => [fullName(k), k])).replace(/^\uFEFF/, '') : '';
    return title.replace(/^\uFEFF/, '') + '\r\n' + table + inv;
  });
  download(`${filename}-${today()}.csv`, '\uFEFF' + blocks.join('\r\n\r\n'));
}

/* ---------- teacher sheet ---------- */

function teacherUnits(code) {
  const c = ctx();
  const w = workload()[code];
  if (!w) return [];
  const venues = {};
  S.assignments.filter((a) => a.TeacherCode === code && a.Venue).forEach((a) => {
    const cls = normalizeClassId(a.Class, Object.keys(c.classById));
    venues[a.Group ? `${a.SubjectID}|G${a.Grade}|${a.Group}` : `${a.SubjectID}|C${cls}`] = a.Venue;
  });
  return [...w.units.entries()].map(([key, u]) => ({ label: u.label, students: u.students.size, venue: venues[key] || '' })).sort((a, b) => natCompare(a.label, b.label));
}

function teacherSheetHtml(code) {
  const c = ctx();
  const st = c.staffByCode[code] || { Name: code, Role: '' };
  const w = workload()[code];
  const units = teacherUnits(code);
  const duties = examsForInvigilator(c, code);
  const teach = simpleTable(['Subject / group', 'Students', 'Venue'], units.map((u) => [esc(u.label), u.students, esc(u.venue)]), { emptyText: 'No teaching allocation recorded.' });
  const inv = simpleTable(['Date', 'Time', 'Exam', 'Grade', 'Venue', 'Students'], duties.map((e) => [esc(fmtDate(e.Date)), `${esc(e.StartTime)} - ${esc(e.EndTime)}`, esc(examLabel(e)), esc(e.Grade),
    esc((c.venueById[e.VenueID] || {}).Name || e.VenueID || ''), (e.AssignedStudentIDs || []).length]), { emptyText: 'No invigilation duties.' });
  return `<section class="sheet">${sheetHead(`${st.Name} (${code})`, `${st.Role}${st.TeacherID ? ' - ' + st.TeacherID : ''}`)}
    <p class="sheet-meta">${w ? w.students.size : 0} unique students &middot; ${units.length} subject/group units &middot; ${w ? w.classes.size : 0} classes</p>
    <h2>Teaching allocation</h2>${teach}
    <h2>Exam invigilation schedule</h2>${inv}</section>`;
}

function csvTeacher(code) {
  const c = ctx();
  const rows = [];
  teacherUnits(code).forEach((u) => rows.push(['Teaching', u.label, '', u.students, u.venue, '', '']));
  examsForInvigilator(c, code).forEach((e) => rows.push(['Invigilation', examLabel(e), e.Grade, (e.AssignedStudentIDs || []).length, (c.venueById[e.VenueID] || {}).Name || e.VenueID || '', e.Date, `${e.StartTime}-${e.EndTime}`]));
  download(`teacher-${slug(code)}-${today()}.csv`, toCsv(['Type', 'Detail', 'Grade', 'Students', 'Venue', 'Date', 'Time'], rows));
}

/* ---------- student subject list + exam slip ---------- */

function studentSubjectRows(sid) {
  const c = ctx();
  const st = c.studentById[sid];
  if (!st) return [];
  const ev = c.evals[sid];
  const order = SUBJECT_ORDER();
  return Object.keys(st.EnrolledSubjects || {}).sort((a, b) => (order[a] ?? 99) - (order[b] ?? 99)).map((n) => {
    const g = st.EnrolledSubjects[n];
    const sub = c.subjectByName[n];
    return { name: n, id: sub ? sub.SubjectID : '', group: g, teachers: teachersFor(c, st, n, g), extra: ev.extras.includes(n) };
  });
}

function studentInfoLine(st, ev) {
  return [`ID ${st.StudentID}`, `Class ${st.Class}`, `Grade ${st.Grade}`, ev.req.stream || st.Stream || '', st.IntensiveEnglish ? 'Intensive English' : ''].filter(Boolean).join(' - ');
}

function studentSubjectSheetHtml(sid) {
  const c = ctx();
  const st = c.studentById[sid];
  if (!st) return '';
  const ev = c.evals[sid];
  const rows = studentSubjectRows(sid).map((r) => [esc(r.id), esc(r.name) + (r.extra ? ' <span class="tag-extra">Extra</span>' : ''), esc(r.group), esc(r.teachers.map(fullName).join(', '))]);
  const missing = !ev.hasException && ev.missing.length ? `<p class="sheet-warn">Still to be chosen: ${esc(ev.missing.map(missingLabel).join('; '))}</p>` : '';
  return `<section class="sheet">${sheetHead(`Subject list - ${st.Name}`, studentInfoLine(st, ev))}
    <p class="sheet-meta">${ev.count} subject(s)${ev.extras.length ? `, including ${ev.extras.length} extra` : ''}</p>
    ${simpleTable(['ID', 'Subject', 'Group', 'Teacher'], rows, { numbered: true, emptyText: 'No subjects enrolled.' })}${missing}</section>`;
}

function slipHtml(sid) {
  const c = ctx();
  const st = c.studentById[sid];
  if (!st) return '';
  const exams = examsForStudent(c, sid);
  const shortDate = (iso) => { const d = new Date(iso + 'T00:00:00'); return Number.isNaN(d.getTime()) ? esc(iso) : esc(d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })); };
  const rows = exams.map((e) => {
    const inv = (e.InvigilatorTeacherCodes || []).map(fullName).join(', ');
    return [`${shortDate(e.Date)}<div class="slip-inv">${esc(e.StartTime)}-${esc(e.EndTime)}</div>`, esc(examLabel(e)),
      esc((c.venueById[e.VenueID] || {}).Name || e.VenueID || '') + (inv ? `<div class="slip-inv">Invigilator: ${esc(inv)}</div>` : '')];
  });
  return `<article class="slip">
    <div class="slip-head"><span class="sheet-school">${SCHOOL}</span><span>Personal exam slip</span></div>
    <h3>${esc(st.Name)}</h3><p class="slip-meta">${esc(studentInfoLine(st, c.evals[sid]))}</p>
    ${simpleTable(['Date and time', 'Paper', 'Venue and invigilator'], rows, { emptyText: 'No exams scheduled yet.' })}
  </article>`;
}

function slipPagesHtml(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 4) out.push(`<section class="slip-page">${ids.slice(i, i + 4).map(slipHtml).join('')}</section>`);
  return out.join('') || '<p>No students.</p>';
}

function csvStudentSheet(sid) {
  const c = ctx();
  const st = c.studentById[sid];
  if (!st) return;
  const rows = studentSubjectRows(sid).map((r) => ['Subject', r.name + (r.extra ? ' (Extra)' : ''), r.group, r.teachers.map(fullName).join('; '), '', '']);
  examsForStudent(c, sid).forEach((e) => rows.push(['Exam', examLabel(e), '', '', e.Date, `${e.StartTime}-${e.EndTime} ${(c.venueById[e.VenueID] || {}).Name || e.VenueID || ''}`]));
  download(`student-${slug(sid)}-${today()}.csv`, toCsv(['Type', 'Subject / exam', 'Group', 'Teacher', 'Date', 'Time / venue'], rows));
}

/* =====================================================================
   11. Exports view
   ===================================================================== */

const EX = { list: { cls: '', grade: '', subject: '', group: '', venue: '', exam: '', sort: 'class' }, teacher: '', student: '', batch: { kind: 'class', value: '' } };
const PREVIEW_LIMIT = 300;

function resolveStudent(val) {
  const v = String(val || '').trim();
  if (!v) return null;
  const c = ctx();
  return c.studentById[v] || c.studentById[v.toUpperCase()] || S.students.find((s) => s.Name.toLowerCase() === v.toLowerCase()) || null;
}

function exportList() {
  const f = EX.list;
  let list = filterStudents({ cls: f.cls, grade: f.grade, subject: f.subject, group: f.group, stream: '', status: '', q: '', sort: f.sort });
  let extra = null;
  const bits = [];
  if (f.cls) bits.push('Class ' + f.cls);
  if (f.grade) bits.push('Grade ' + f.grade);
  if (f.subject) bits.push(f.subject + (f.group ? ' group ' + f.group : ''));
  if (f.venue || f.exam) {
    const exams = S.exams.filter((e) => (!f.venue || e.VenueID === f.venue) && (!f.exam || e.ExamID === f.exam));
    const map = {};
    const short = (e) => { const n = String(e.PaperName || '').match(/(\d+)/); const d = new Date(e.Date + 'T00:00:00'); return `${e.SubjectID}${n ? ' P' + n[1] : ''} ${Number.isNaN(d.getTime()) ? e.Date : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${e.StartTime || ''}`.trim(); };
    exams.forEach((e) => (e.AssignedStudentIDs || []).forEach((id) => { (map[id] ||= []).push(short(e)); }));
    list = list.filter((s) => map[s.StudentID]);
    extra = f.exam ? null : { header: 'Exams', map: Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v.join('; ')])) };
    if (f.venue) bits.push('Venue ' + ((ctx().venueById[f.venue] || {}).Name || f.venue));
    if (f.exam) { const e = ctx().examById[f.exam]; if (e) bits.push(`${examLabel(e)} G${e.Grade}`); }
  }
  // exam lists carry the invigilators' names below the names
  let invigilators;
  if (f.venue || f.exam) invigilators = uniq(S.exams.filter((e) => (!f.venue || e.VenueID === f.venue) && (!f.exam || e.ExamID === f.exam)).flatMap((e) => e.InvigilatorTeacherCodes || []));
  return { list, extra, invigilators, subject: f.subject, group: f.group, title: 'Student list', subtitle: bits.join(' - ') || 'All students' };
}

function batchStudentIds() {
  const c = ctx();
  const { kind, value } = EX.batch;
  if (!value) return [];
  let ids = [];
  if (kind === 'class') ids = (c.studentsByClass[value] || []).map((s) => s.StudentID);
  if (kind === 'venue') ids = uniq(S.exams.filter((e) => e.VenueID === value).flatMap((e) => e.AssignedStudentIDs || []));
  if (kind === 'exam') ids = (c.examById[value] || {}).AssignedStudentIDs || [];
  return ids.map((id) => c.studentById[id]).filter(Boolean).sort(byClassName).map((s) => s.StudentID);
}

function exportsBuild() {
  const root = $('#view-exports');
  root.innerHTML = `
    <section class="panel" id="xa">
      <div class="panel-head"><h2>Student name lists</h2><span class="panel-sub">Filter by class, subject, group or exam venue</span></div>
      <div class="form-grid">
        <div><label class="lbl" for="xa-cls">Class</label><select id="xa-cls" class="cell-input"></select></div>
        <div><label class="lbl" for="xa-grade">Grade</label><select id="xa-grade" class="cell-input"></select></div>
        <div><label class="lbl" for="xa-subject">Subject</label><select id="xa-subject" class="cell-input"></select></div>
        <div><label class="lbl" for="xa-group">Group</label><select id="xa-group" class="cell-input"></select></div>
        <div><label class="lbl" for="xa-venue">Exam venue</label><select id="xa-venue" class="cell-input"></select></div>
        <div><label class="lbl" for="xa-exam">Exam</label><select id="xa-exam" class="cell-input"></select></div>
        <div><label class="lbl" for="xa-sort">Sort names</label><select id="xa-sort" class="cell-input">${sortOptionsHtml(EX.list.sort)}</select></div>
      </div>
      <div class="btn-row"><button class="btn btn-primary" data-act="xa-print">Print / PDF</button><button class="btn" data-act="xa-csv">Download CSV</button><span class="muted" id="xa-info"></span></div>
      <div class="preview" id="xa-prev"></div>
    </section>

    <section class="panel" id="xb">
      <div class="panel-head"><h2>Teacher timetable and invigilation schedule</h2><span class="panel-sub">Teaching allocation and exam duties by TeacherCode</span></div>
      <div class="form-grid"><div><label class="lbl" for="xb-teacher">Teacher</label><select id="xb-teacher" class="cell-input"></select></div></div>
      <div class="btn-row"><button class="btn btn-primary" data-act="xb-print">Print / PDF</button><button class="btn" data-act="xb-csv">Download CSV</button><button class="btn" data-act="xb-all">Print all teachers</button></div>
      <div class="preview" id="xb-prev"></div>
    </section>

    <section class="panel" id="xc">
      <div class="panel-head"><h2>Student subject list and exam slip</h2><span class="panel-sub">By StudentID, or in batches of four slips per A4 page</span></div>
      <div class="form-grid">
        <div class="full"><label class="lbl" for="xc-student">Student (ID or name)</label><input id="xc-student" class="cell-input" list="dl-xc" placeholder="e.g. IS4418" autocomplete="off"><datalist id="dl-xc"></datalist></div>
      </div>
      <div class="btn-row"><button class="btn btn-primary" data-act="xc-slip">Print exam slip</button><button class="btn" data-act="xc-subjects">Print subject list</button><button class="btn" data-act="xc-csv">Download CSV</button></div>
      <div class="preview" id="xc-prev"></div>
      <h3>Batch printing</h3>
      <div class="form-grid">
        <div><label class="lbl" for="xc-kind">Scope</label><select id="xc-kind" class="cell-input"><option value="class">Class</option><option value="venue">Exam venue</option><option value="exam">Exam</option></select></div>
        <div><label class="lbl" for="xc-value">Choose</label><select id="xc-value" class="cell-input"></select></div>
      </div>
      <div class="btn-row"><button class="btn" data-act="xc-bslips">Print exam slips (4 per page)</button><button class="btn" data-act="xc-bsubjects">Print subject lists</button><span class="muted" id="xc-binfo"></span></div>
    </section>`;

  const f = EX.list;
  [['#xa-cls', 'cls'], ['#xa-grade', 'grade'], ['#xa-subject', 'subject'], ['#xa-group', 'group'], ['#xa-venue', 'venue'], ['#xa-exam', 'exam'], ['#xa-sort', 'sort']].forEach(([id, k]) =>
    $(id, root).addEventListener('change', (e) => { f[k] = e.target.value; if (k === 'subject') f.group = ''; exportsRefresh(); }));
  $('#xb-teacher', root).addEventListener('change', (e) => { EX.teacher = e.target.value; exportsRefresh(); });
  $('#xc-student', root).addEventListener('input', debounce((e) => { EX.student = e.target.value; exportsRefresh(); }, 150));
  $('#xc-kind', root).addEventListener('change', (e) => { EX.batch.kind = e.target.value; EX.batch.value = ''; exportsRefresh(); });
  $('#xc-value', root).addEventListener('change', (e) => { EX.batch.value = e.target.value; exportsRefresh(); });

  bindActions(root, {
    'xa-print': () => { const x = exportList(); printHtml(studentListSheet(x.list, x.title, x.subtitle, { extra: x.extra, subject: x.subject, group: x.group, invigilators: x.invigilators })); },
    'xa-csv': () => { const x = exportList(); csvStudents(x.list, 'student-list', x.extra, { subject: x.subject, group: x.group, invigilators: x.invigilators, title: x.title }); },
    'xb-print': () => { if (EX.teacher) printHtml(teacherSheetHtml(EX.teacher)); else toast('Choose a teacher first.', 'error'); },
    'xb-csv': () => { if (EX.teacher) csvTeacher(EX.teacher); else toast('Choose a teacher first.', 'error'); },
    'xb-all': () => {
      const W = workload();
      const codes = S.staff.map((s) => s.TeacherCode).filter((k) => (W[k] && W[k].units.size) || examsForInvigilator(ctx(), k).length);
      if (!codes.length) { toast('No teaching or invigilation data yet.', 'info'); return; }
      printHtml(codes.map(teacherSheetHtml).join(''));
    },
    'xc-slip': () => { const s = resolveStudent(EX.student); if (s) printHtml(slipPagesHtml([s.StudentID])); else toast('Enter a valid StudentID first.', 'error'); },
    'xc-subjects': () => { const s = resolveStudent(EX.student); if (s) printHtml(studentSubjectSheetHtml(s.StudentID)); else toast('Enter a valid StudentID first.', 'error'); },
    'xc-csv': () => { const s = resolveStudent(EX.student); if (s) csvStudentSheet(s.StudentID); else toast('Enter a valid StudentID first.', 'error'); },
    'xc-bslips': () => { const ids = batchStudentIds(); if (ids.length) printHtml(slipPagesHtml(ids)); else toast('Choose a class, venue or exam with students.', 'error'); },
    'xc-bsubjects': () => { const ids = batchStudentIds(); if (ids.length) printHtml(ids.map(studentSubjectSheetHtml).join('')); else toast('Choose a class, venue or exam with students.', 'error'); }
  });
}

function exportsRefresh() {
  const f = EX.list;
  const c = ctx();
  if (UI.exportsPreset) {
    const p = UI.exportsPreset; UI.exportsPreset = null;
    if (p.student) { EX.student = p.student; setTimeout(() => $('#xc') && $('#xc').scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }
  }
  /* A */
  fillSelect($('#xa-cls'), S.classes.map((x) => x.ClassID), f.cls, 'All classes');
  fillSelect($('#xa-grade'), GRADES.map(String), f.grade, 'All grades');
  fillSelect($('#xa-subject'), S.subjects.map((s) => s.Name), f.subject, 'All subjects');
  fillSelect($('#xa-group'), f.subject ? groupCodesFor(f.subject) : [], f.group, f.subject ? 'All groups' : 'Choose a subject');
  fillSelect($('#xa-venue'), allVenues().map((v) => ({ value: v.VenueID, label: v.Name })), f.venue, 'Any / none');
  fillSelect($('#xa-exam'), [...S.exams].sort(compareExams).map((e) => ({ value: e.ExamID, label: `${examLabel(e)} - G${e.Grade} - ${e.Date}` })), f.exam, 'Any / none');
  const x = exportList();
  $('#xa-info').textContent = `${x.list.length} student(s) - ${x.subtitle}`;
  $('#xa-prev').innerHTML = studentListSheet(x.list.slice(0, PREVIEW_LIMIT), x.title, x.subtitle, { extra: x.extra, subject: x.subject, group: x.group, invigilators: x.invigilators }) + (x.list.length > PREVIEW_LIMIT ? `<p class="muted small">Preview shows the first ${PREVIEW_LIMIT}; print and CSV include all ${x.list.length}.</p>` : '');

  /* B */
  fillSelect($('#xb-teacher'), teacherOptions(S.staff), EX.teacher, 'Choose a teacher');
  $('#xb-prev').innerHTML = EX.teacher ? teacherSheetHtml(EX.teacher) : '<p class="muted">Choose a teacher to preview the sheet.</p>';

  /* C */
  const dl = $('#dl-xc');
  if (dl.dataset.n !== String(S.students.length)) { dl.innerHTML = S.students.map((s) => `<option value="${esc(s.StudentID)}">${esc(s.Name)} (${esc(s.Class)})</option>`).join(''); dl.dataset.n = String(S.students.length); }
  if ($('#xc-student') !== document.activeElement) $('#xc-student').value = EX.student;
  const st = resolveStudent(EX.student);
  $('#xc-prev').innerHTML = st ? `<div class="slip-preview">${slipHtml(st.StudentID)}</div>${studentSubjectSheetHtml(st.StudentID)}` : '<p class="muted">Enter a StudentID to preview the subject list and exam slip.</p>';
  $('#xc-kind').value = EX.batch.kind;
  const bopts = EX.batch.kind === 'class' ? S.classes.map((x2) => x2.ClassID)
    : EX.batch.kind === 'venue' ? allVenues().map((v) => ({ value: v.VenueID, label: v.Name }))
      : [...S.exams].sort(compareExams).map((e) => ({ value: e.ExamID, label: `${examLabel(e)} - G${e.Grade} - ${e.Date}` }));
  fillSelect($('#xc-value'), bopts, EX.batch.value, '- choose -');
  const n = batchStudentIds().length;
  $('#xc-binfo').textContent = EX.batch.value ? `${n} student(s) in scope` : '';
}

VIEWS.exports = { build: exportsBuild, refresh: exportsRefresh };

/* =====================================================================
   12. Audit and cross-check
   ===================================================================== */

const AUDIT_MODES = [
  ['all', 'All issues'], ['missing', 'Missing required subjects'], ['extra', 'Taking extra subjects'], ['exception', 'Manual exceptions'], ['nostream', 'No stream set']
];
const AUD = { A: { kind: 'subject', value: '' }, B: { kind: 'subject', value: '' }, sort: 'class' };
const KIND_LABEL = { teacher: 'Teacher', subject: 'Subject', group: 'Subject + Group', class: 'Class', exam: 'Exam' };

function auditRows() {
  const f = UI.f.audit;
  const c = ctx();
  const rows = S.students.filter((s) => (!f.cls || s.Class === f.cls) && (!f.grade || String(s.Grade) === f.grade)).filter((s) => {
    const i = c.evals[s.StudentID].issues;
    switch (f.mode) {
      case 'missing': return i.missing;
      case 'extra': return i.extra;
      case 'exception': return i.exception;
      case 'nostream': return i.noStream;
      default: return i.missing || i.extra || i.exception || i.noStream || i.ieConflict;
    }
  });
  return sortStudents(rows, f.sort);
}

function auditDetail(s) {
  const ev = ctx().evals[s.StudentID];
  const parts = [];
  if (ev.issues.noStream) parts.push('No stream set for this class');
  if (ev.missing.length) parts.push(`${ev.hasException ? 'Waived' : 'Missing'}: ${ev.missing.map(missingLabel).join('; ')}`);
  if (ev.extras.length) parts.push(`Extra: ${ev.extras.join(', ')}`);
  if (ev.ieConflicts.length) parts.push(`IE conflict: ${ev.ieConflicts.join(', ')}`);
  if (ev.hasException) parts.push('Approved exception');
  if (ev.hasNotes) parts.push(`Note: ${s.SubjectOverrideNotes}`);
  return parts;
}

function auditBuild() {
  const root = $('#view-audit');
  root.innerHTML = `
    <section class="panel" id="au-health">
      <div class="panel-head"><h2>Enrollment health report</h2><span class="panel-sub">Check every student against the curriculum rules</span></div>
      <div class="btn-row" id="au-modes" role="group" aria-label="Report type"></div>
      <div class="toolbar">
        <select id="au-cls" class="cell-input" aria-label="Class"></select>
        <select id="au-grade" class="cell-input" aria-label="Grade"></select>
        <select id="au-sort" class="cell-input" aria-label="Sort names">${sortOptionsHtml(UI.f.audit.sort)}</select>
        <span class="muted" id="au-summary"></span><span class="spacer"></span>
        <button class="btn" data-act="au-print">Print / PDF</button><button class="btn" data-act="au-csv">Download CSV</button>
      </div>
      <div class="table-wrap" id="au-table"></div>
    </section>

    <section class="panel" id="au-compare">
      <div class="panel-head"><h2>Two-list comparison</h2><span class="panel-sub">See who is in both lists, and who is in only one</span></div>
      <div class="compare-grid">
        <div class="compare-pick"><h3>List A</h3><select id="cmp-A-kind" class="cell-input" aria-label="List A type"></select><select id="cmp-A-value" class="cell-input" aria-label="List A value"></select></div>
        <div class="compare-pick"><h3>List B</h3><select id="cmp-B-kind" class="cell-input" aria-label="List B type"></select><select id="cmp-B-value" class="cell-input" aria-label="List B value"></select></div>
      </div>
      <div class="toolbar"><select id="cmp-sort" class="cell-input" aria-label="Sort names">${sortOptionsHtml('class')}</select></div>
      <div id="cmp-result"></div>
    </section>`;
  const f = UI.f.audit;
  $('#au-cls', root).addEventListener('change', (e) => { f.cls = e.target.value; auditRefresh(); });
  $('#au-grade', root).addEventListener('change', (e) => { f.grade = e.target.value; auditRefresh(); });
  $('#au-sort', root).addEventListener('change', (e) => { f.sort = e.target.value; auditRefresh(); });
  $('#cmp-sort', root).addEventListener('change', (e) => { AUD.sort = e.target.value; auditRefresh(); });
  ['A', 'B'].forEach((k) => {
    $(`#cmp-${k}-kind`, root).addEventListener('change', (e) => { AUD[k].kind = e.target.value; AUD[k].value = ''; auditRefresh(); });
    $(`#cmp-${k}-value`, root).addEventListener('change', (e) => { AUD[k].value = e.target.value; auditRefresh(); });
  });
  bindActions(root, {
    mode: (t) => { f.mode = t.dataset.mode; f.all = false; auditRefresh(); },
    'au-all': () => { f.all = true; auditRefresh(); },
    'au-print': () => {
      const rows = auditRows();
      const c = ctx();
      printHtml(`<section class="sheet">${sheetHead('Enrollment health report', `${AUDIT_MODES.find((m) => m[0] === f.mode)[1]}${f.cls ? ' - Class ' + f.cls : ''}${f.grade ? ' - Grade ' + f.grade : ''}`)}
        <p class="sheet-meta">${rows.length} student(s)</p>
        ${simpleTable(['StudentID', 'Name', 'Class', 'Subjects', 'Details'], rows.map((s) => [esc(s.StudentID), esc(s.Name), esc(s.Class), c.evals[s.StudentID].count, esc(auditDetail(s).join(' | '))]), { numbered: true, emptyText: 'No students found.' })}</section>`);
    },
    'au-csv': () => {
      const c = ctx();
      download(`enrollment-health-${f.mode}-${today()}.csv`, toCsv(['StudentID', 'Name', 'Class', 'Grade', 'Stream', 'SubjectCount', 'Missing', 'Extra', 'ApprovedException', 'Notes'],
        auditRows().map((s) => { const ev = c.evals[s.StudentID]; return [s.StudentID, s.Name, s.Class, s.Grade, ev.req.stream || s.Stream || '', ev.count, ev.missing.map(missingLabel).join('; '), ev.extras.join('; '), ev.hasException ? 'Yes' : '', s.SubjectOverrideNotes || '']; })));
    },
    open: (t) => openStudentEditor(t.dataset.id),
    'cmp-csv': () => compareCsv(),
    'cmp-print': () => comparePrint()
  });
}

function compareOptions(kind) {
  const c = ctx();
  switch (kind) {
    case 'teacher': return teacherOptions(S.staff.filter((s) => isTeachingRole(s.Role) || workload()[s.TeacherCode]));
    case 'subject': return S.subjects.map((s) => ({ value: s.Name, label: s.Name }));
    case 'group': return S.subjects.flatMap((s) => groupCodesFor(s.Name).map((g) => ({ value: `${s.Name}||${g}`, label: `${s.Name} - group ${g}${s.Groups && s.Groups[g] ? ' (' + s.Groups[g] + ')' : ''}` })));
    case 'class': return S.classes.map((x) => ({ value: x.ClassID, label: x.ClassID }));
    case 'exam': return [...S.exams].sort(compareExams).map((e) => ({ value: e.ExamID, label: `${examLabel(e)} - G${e.Grade} - ${e.Date}` }));
    default: return [];
  }
}

function listIds(def) {
  if (!def.value) return null;
  if (def.kind === 'exam') return new Set((ctx().examById[def.value] || {}).AssignedStudentIDs || []);
  return new Set(studentsInList(ctx(), def));
}

function listLabel(def) {
  const o = compareOptions(def.kind).find((x) => x.value === def.value);
  return `${KIND_LABEL[def.kind]}: ${o ? o.label : def.value}`;
}

function compareSets() {
  const a = listIds(AUD.A), b = listIds(AUD.B);
  if (!a || !b) return null;
  const c = ctx();
  const sortIds = (ids) => sortStudents(ids.map((id) => c.studentById[id]).filter(Boolean), AUD.sort);
  return {
    a: sortIds([...a]), b: sortIds([...b]),
    both: sortIds([...a].filter((x) => b.has(x))),
    onlyA: sortIds([...a].filter((x) => !b.has(x))),
    onlyB: sortIds([...b].filter((x) => !a.has(x)))
  };
}

function compareCsv() {
  const r = compareSets();
  if (!r) return;
  const rows = [];
  r.both.forEach((s) => rows.push(['In both', s.StudentID, s.Name, s.Class]));
  r.onlyA.forEach((s) => rows.push(['List A only', s.StudentID, s.Name, s.Class]));
  r.onlyB.forEach((s) => rows.push(['List B only', s.StudentID, s.Name, s.Class]));
  download(`comparison-${today()}.csv`, toCsv(['Result', 'StudentID', 'Name', 'Class'], rows));
}

function comparePrint() {
  const r = compareSets();
  if (!r) return;
  const sec = (title, list) => `<h2>${esc(title)} (${list.length})</h2>${simpleTable(['StudentID', 'Name', 'Class'], list.map((s) => [esc(s.StudentID), esc(s.Name), esc(s.Class)]), { numbered: true, emptyText: 'None.' })}`;
  printHtml(`<section class="sheet">${sheetHead('Two-list comparison', `A = ${listLabel(AUD.A)}  |  B = ${listLabel(AUD.B)}`)}
    <p class="sheet-meta">A: ${r.a.length} &middot; B: ${r.b.length} &middot; both: ${r.both.length} &middot; A only: ${r.onlyA.length} &middot; B only: ${r.onlyB.length}</p>
    ${sec('In both lists', r.both)}${sec('List A only', r.onlyA)}${sec('List B only', r.onlyB)}</section>`);
}

function auditRefresh() {
  const f = UI.f.audit;
  const c = ctx();
  /* health */
  const counts = {};
  AUDIT_MODES.forEach(([m]) => { const keep = f.mode; f.mode = m; counts[m] = auditRows().length; f.mode = keep; });
  $('#au-modes').innerHTML = AUDIT_MODES.map(([m, label]) => `<button class="btn ${f.mode === m ? 'btn-primary' : ''}" data-act="mode" data-mode="${m}" aria-pressed="${f.mode === m}">${esc(label)} <span class="badge">${counts[m]}</span></button>`).join('');
  fillSelect($('#au-cls'), S.classes.map((x) => x.ClassID), f.cls, 'All classes');
  fillSelect($('#au-grade'), GRADES.map(String), f.grade, 'All grades');
  const rows = auditRows();
  $('#au-summary').textContent = `${rows.length} student(s)`;
  $('#au-table').innerHTML = `<table class="data"><thead><tr><th>Student</th><th>Class</th><th>Stream</th><th class="num">Subjects</th><th>Details</th><th class="admin-only"></th></tr></thead><tbody>
    ${(f.all ? rows : rows.slice(0, 200)).map((s) => {
      const ev = c.evals[s.StudentID];
      const chips = [
        ev.issues.noStream ? badge('No stream', 'warn') : '',
        ev.missing.length ? badge(ev.hasException ? `${ev.missing.length} waived` : `Missing ${ev.missing.length}`, ev.hasException ? 'exc' : 'bad') : '',
        ev.extras.length ? badge(`+${ev.extras.length} Extra`, 'extra') : '',
        ev.hasException ? badge('Exception', 'exc') : '',
        ev.ieConflicts.length ? badge('IE conflict', 'warn') : ''
      ].join(' ');
      return `<tr><td><b>${esc(s.Name)}</b> <small class="muted">${esc(s.StudentID)}</small></td><td>${esc(s.Class)}</td><td>${esc(ev.req.stream || s.Stream || '')}</td><td class="num">${ev.count}${ev.req.standard ? ' / ' + ev.req.standard : ''}</td>
        <td>${chips}<div class="muted small">${esc(auditDetail(s).join(' | '))}</div></td>
        <td class="actions admin-only"><button class="btn btn-sm" data-act="open" data-id="${esc(s.StudentID)}">Open</button></td></tr>`;
    }).join('') || '<tr><td colspan="6" class="empty">No students in this report. Everything checks out.</td></tr>'}</tbody></table>
    ${rows.length > 200 && !f.all ? `<div class="btn-row"><span class="muted">Showing the first 200 of ${rows.length}. Print and CSV include all.</span><button class="btn btn-sm" data-act="au-all">Show all</button></div>` : ''}`;

  /* compare */
  ['A', 'B'].forEach((k) => {
    fillSelect($(`#cmp-${k}-kind`), Object.entries(KIND_LABEL).map(([v, l]) => ({ value: v, label: l })), AUD[k].kind, null);
    fillSelect($(`#cmp-${k}-value`), compareOptions(AUD[k].kind), AUD[k].value, '- choose -');
  });
  const r = compareSets();
  if (!r) { $('#cmp-result').innerHTML = '<p class="muted">Choose a value in both lists to compare.</p>'; return; }
  const listBox = (title, list, cls) => `<details class="cmp-box ${cls}" ${list.length && list.length <= 60 ? 'open' : ''}><summary><b>${list.length}</b> ${esc(title)}</summary>
    <table class="mini-table"><tbody>${list.map((s) => `<tr><td>${esc(s.StudentID)}</td><td>${esc(s.Name)}</td><td>${esc(s.Class)}</td></tr>`).join('') || '<tr><td class="muted">None</td></tr>'}</tbody></table></details>`;
  $('#cmp-result').innerHTML = `
    <div class="cards">
      <div class="card"><div class="card-n">${r.a.length}</div><div class="card-l">List A total</div></div>
      <div class="card"><div class="card-n">${r.b.length}</div><div class="card-l">List B total</div></div>
      <div class="card"><div class="card-n">${r.both.length}</div><div class="card-l">In both</div></div>
      <div class="card"><div class="card-n">${r.onlyA.length}</div><div class="card-l">A only</div></div>
      <div class="card"><div class="card-n">${r.onlyB.length}</div><div class="card-l">B only</div></div>
    </div>
    <p class="muted small">A = ${esc(listLabel(AUD.A))}<br>B = ${esc(listLabel(AUD.B))}</p>
    <div class="btn-row"><button class="btn" data-act="cmp-print">Print / PDF</button><button class="btn" data-act="cmp-csv">Download CSV</button></div>
    <div class="compare-lists">${listBox('students in both lists', r.both, 'cmp-both')}${listBox('students in List A only', r.onlyA, 'cmp-a')}${listBox('students in List B only', r.onlyB, 'cmp-b')}</div>`;
}

VIEWS.audit = { build: auditBuild, refresh: auditRefresh };

/* =====================================================================
   13. Bootstrap
   ===================================================================== */

async function loadDemoData() {
  try {
    const { SAMPLE, buildSampleExams } = await import('./sample-data.js');
    const ops = [];
    const add = (key, list, idOf) => list.forEach((d) => { const data = { ...d }; delete data.id; ops.push({ type: 'set', col: COL[key], id: docId(idOf(d)), data }); });
    add('staff', SAMPLE.staff, (d) => d.TeacherCode);
    add('classes', SAMPLE.classes, (d) => d.ClassID);
    add('subjects', SAMPLE.subjects, (d) => d.SubjectID);
    add('students', SAMPLE.students, (d) => d.StudentID);
    add('assignments', SAMPLE.teaching_assignments, (d) => d.id);
    add('venues', SAMPLE.venues, (d) => d.VenueID);
    add('exams', buildSampleExams(), (d) => d.ExamID);
    add('calendar', SAMPLE.calendar_events || [], (d) => d.EventID);
    await store.batch(ops);
  } catch (e) {
    console.error(e);
    toast('Could not load sample-data.js for the demo.', 'error');
  }
}

/* =====================================================================
   Installable app (PWA) and phone / tablet table layout
   ===================================================================== */

let deferredInstall = null;

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function initPwa() {
  const btn = $('#btn-install');
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isStandalone()) document.body.classList.add('is-standalone');

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker not registered:', e));
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    if (btn && !isStandalone()) btn.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    if (btn) btn.hidden = true;
    toast('IISM Academic Manager is installed.', 'success');
  });
  // iPhone and iPad have no install prompt: show the button and explain the manual steps.
  if (ios && !isStandalone() && btn) btn.hidden = false;

  if (btn) {
    btn.addEventListener('click', async () => {
      if (deferredInstall) {
        deferredInstall.prompt();
        try { await deferredInstall.userChoice; } catch (e) { /* ignored */ }
        deferredInstall = null;
        btn.hidden = true;
        return;
      }
      openModal({
        title: 'Install on this device',
        body: ios
          ? '<ol><li>Tap the <b>Share</b> button in Safari.</li><li>Choose <b>Add to Home Screen</b>.</li><li>Tap <b>Add</b>. The IISM icon then opens the app full screen.</li></ol>'
          : '<p>Open the browser menu and choose <b>Install app</b> or <b>Add to Home screen</b>.</p>',
        footer: [{ label: 'Close' }]
      });
    });
  }
}

/** Copies each column heading onto its cells so tables can turn into stacked cards on phones. */
function labelTables(root = document) {
  $$('table.data', root).forEach((tbl) => {
    if (tbl.dataset.lbl === String(tbl.rows.length)) return;
    const heads = [...tbl.querySelectorAll('thead th')].map((th) => (th.textContent || '').replace(/\s+/g, ' ').trim());
    tbl.querySelectorAll('tbody tr').forEach((tr) => {
      const cells = [...tr.children];
      if (cells.length === 1 && cells[0].colSpan > 1) return;
      cells.forEach((td, i) => { if (heads[i]) td.setAttribute('data-label', heads[i]); });
    });
    tbl.dataset.lbl = String(tbl.rows.length);
  });
}

/* ---------- click-to-sort column headers on every list ---------- */

const SORT_STATE = {};   // container id -> { label, dir }
const SORTABLE_IN = new Set(['dash-work', 'cl-table', 'sj-table', 'sf-table', 'as-table', 'tc-table', 'vn-table', 'au-table', 'tt-check']);

function sortCellValue(td) {
  if (!td) return '';
  const v = td.dataset.sort !== undefined ? td.dataset.sort : td.textContent;
  return String(v).replace(/\s+/g, ' ').trim();
}

function applySort(tbl, label, dir) {
  const heads = [...tbl.querySelectorAll('thead th')];
  const idx = heads.findIndex((th) => th.dataset.sortLabel === label);
  const body = tbl.tBodies[0];
  if (idx < 0 || !body) return;
  const rows = [...body.rows];
  if (rows.length < 2 || (rows.length === 1 && rows[0].cells.length === 1)) return;
  const pinned = rows.filter((r) => r.classList.contains('editing'));
  const rest = rows.filter((r) => !r.classList.contains('editing') && r.cells.length > idx);
  const isNum = (v) => /^-?\d+(\.\d+)?$/.test(v);
  rest.sort((ra, rb) => {
    const a = sortCellValue(ra.cells[idx]), b = sortCellValue(rb.cells[idx]);
    if (a === '' && b !== '') return 1;
    if (b === '' && a !== '') return -1;
    const r = isNum(a) && isNum(b) ? Number(a) - Number(b) : natCompare(a, b);
    return dir === 'desc' ? -r : r;
  });
  [...pinned, ...rest].forEach((r) => body.appendChild(r));
}

function enhanceSortable(root = document) {
  $$('table.data', root).forEach((tbl) => {
    if (tbl.dataset.sortable) return;
    const host = tbl.closest('[id]');
    if (!host || !SORTABLE_IN.has(host.id) || tbl.classList.contains('students-table')) return;
    tbl.dataset.sortable = '1';
    tbl.dataset.sortHost = host.id;
    [...tbl.querySelectorAll('thead th')].forEach((th) => {
      const label = (th.textContent || '').replace(/\s+/g, ' ').trim();
      if (!label || th.querySelector('input,button')) return;
      th.dataset.sortLabel = label;
      th.innerHTML = `<button type="button" class="sort-btn">${th.innerHTML}<span class="sort-ind" aria-hidden="true"></span></button>`;
    });
    const st = SORT_STATE[host.id];
    if (st) markSorted(tbl, st.label, st.dir);
    if (st) applySort(tbl, st.label, st.dir);
  });
}

function markSorted(tbl, label, dir) {
  $$('thead th', tbl).forEach((th) => {
    const on = th.dataset.sortLabel === label;
    th.setAttribute('aria-sort', on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
    const b = th.querySelector('.sort-btn');
    if (b) { b.classList.toggle('sorted-asc', on && dir === 'asc'); b.classList.toggle('sorted-desc', on && dir === 'desc'); }
  });
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('table.data[data-sortable] .sort-btn');
  if (!b) return;
  const th = b.closest('th'), tbl = b.closest('table');
  const key = tbl.dataset.sortHost, label = th.dataset.sortLabel;
  const prev = SORT_STATE[key];
  const dir = prev && prev.label === label && prev.dir === 'asc' ? 'desc' : 'asc';
  SORT_STATE[key] = { label, dir };
  markSorted(tbl, label, dir);
  applySort(tbl, label, dir);
});

function initResponsive() {
  let t = null;
  const run = () => { t = null; enhanceSortable(document.body); labelTables(document.body); };
  new MutationObserver(() => { if (!t) t = setTimeout(run, 30); })
    .observe(document.body, { childList: true, subtree: true });
  run();
}

/* =====================================================================
   Theme colour (per device)
   ===================================================================== */

function openThemePicker() {
  const T = window.IISMTheme;
  if (!T) { toast('Theme colours are not available in this browser.', 'error'); return null; }
  const cur = T.get();
  return openModal({
    title: 'Your favourite colour',
    body: `<p class="muted small">Pick a colour for the whole app. It is saved on this device only, so each person can keep their own.</p>
      <div class="swatch-row" role="radiogroup" aria-label="Preset colours">${T.PRESETS.map((p) => `<button type="button" class="swatch ${p.hex.toLowerCase() === cur.toLowerCase() ? 'on' : ''}" style="background:${p.hex}" data-hex="${p.hex}" title="${esc(p.name)}" aria-label="${esc(p.name)}"></button>`).join('')}</div>
      <div class="form-grid"><div><label class="lbl" for="th-custom">Any other colour</label><input type="color" id="th-custom" class="color-input" value="${esc(cur)}"></div></div>`,
    footer: [
      { label: 'Reset to default', onClick: () => { T.set(T.DEFAULT); return true; } },
      { label: 'Done', kind: 'primary' }
    ],
    onOpen: (api) => {
      const root = api.el;
      root.addEventListener('click', (e) => {
        const b = e.target.closest('[data-hex]');
        if (!b) return;
        T.set(b.dataset.hex);
        $('#th-custom', root).value = b.dataset.hex;
        $$('.swatch', root).forEach((x) => x.classList.toggle('on', x === b));
      });
      $('#th-custom', root).addEventListener('input', (e) => { T.set(e.target.value); $$('.swatch', root).forEach((x) => x.classList.remove('on')); });
    }
  });
}

/* =====================================================================
   Home gallery
   ===================================================================== */

const ICONS = {
  students: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>',
  teachers: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>',
  mysubjects: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>',
  timetable: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 10h18M9 5v15M15 5v15"/>',
  exams: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4v2h6V4M9 11h6M9 15h4"/>',
  dashboard: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  classes: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10M10 20v-5h4v5"/>',
  subjects: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  attendance: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4v2h6V4M8.5 13l2.2 2.2L15.5 10.5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M8 14h2M12 14h2M16 14h.01M8 17.5h2"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  exports: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  audit: '<circle cx="11" cy="11" r="6"/><path d="M16 16l5 5"/>',
  settings: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  login: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'
};
const iconSvg = (k) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[k] || ''}</svg>`;

const gradeList = () => { const g = uniq(S.classes.map((c) => Number(c.Grade)).concat(S.students.map((s) => Number(s.Grade))).filter(Boolean)).sort((a, b) => a - b); return g.length ? g : [7, 8, 9, 10, 11]; };

function myTimetableCount() {
  if (!UI.teacher) return 0;
  return Object.values(slotsOfTeacher(S.timetable, UI.teacher.code)).filter((s) => (s.Entries || []).length).length;
}

function homeTileInfo(id) {
  const mine = UI.teacher ? S.assignments.filter((a) => a.TeacherCode === UI.teacher.code).length : 0;
  const info = {
    students: [`${S.students.length} students`, 'Browse by grade or class, search, open a student box and print exam slips.'],
    teachers: [`${teachingStaff().length} teachers`, 'Subjects, classes and groups each teacher handles, and their schedules.'],
    mysubjects: [`${mine} assigned to you`, 'Add your own subjects, class or group and venue.'],
    timetable: isAdmin()
      ? [`${uniq(S.timetable.map((s) => s.TeacherCode)).length} teachers placed`, 'Weekly period grids, checklist, printing and comparison.']
      : [`${myTimetableCount()} lessons placed`, 'Fill in your weekly timetable and colour each slot.'],
    attendance: ['Attendance lists', 'Pick a class, group or subject and print or export a monthly attendance sheet.'],
    calendar: [`${S.calendar.length} events`, 'Academic calendar by year, month or week, with holidays and exam periods.'],
    activity: ['Who did what', 'Summary of what each teacher and the admin changed.'],
    exams: [`${S.exams.length} exam papers`, 'Exam timetable, venues, invigilators and student lists.'],
    dashboard: ['Overview', 'Workload, validation alerts and bulk class assignment.'],
    classes: [`${S.classes.length} classes`, 'Class list, streams and homeroom teachers.'],
    subjects: [`${S.subjects.length} subjects`, 'Grade-first subject assignment to classes and groups.'],
    exports: ['Print and CSV', 'Name lists, teacher schedules, student lists and exam slips.'],
    audit: ['Health check', 'Missing or extra subjects, exceptions and list comparison.'],
    settings: ['Tabs and logo', 'Show or hide tabs, upload the school logo and name.']
  };
  return info[id] || ['', ''];
}

function homeBuild() {
  const root = $('#view-home');
  root.innerHTML = '<div id="home-body"></div>';
  bindActions(root, {
    go: (t) => showTab(t.dataset.tab),
    grade: (t) => { Object.assign(UI.f.students, { grade: t.dataset.grade, cls: '', show: true, page: 1 }); showTab('students'); },
    login: () => openTeacherLogin()
  });
}

function homeRefresh() {
  const body = $('#home-body');
  const tabs = TAB_DEFS.filter((t) => t.id !== 'home' && tabAllowed(t.id));
  const who = isAdmin() ? 'Admin' : UI.teacher ? fullName(UI.teacher.code) : '';
  const tile = (t) => { const [n, d] = homeTileInfo(t.id); return `<button type="button" class="tile ${t.who === 'admin' ? 'tile-admin' : ''}" data-act="go" data-tab="${t.id}">${iconSvg(t.id)}<span class="tile-title">${esc(tabLabel(t))}</span><span class="tile-n">${esc(n)}</span><span class="tile-d">${esc(d)}</span></button>`; };
  const pub = tabs.filter((t) => t.who !== 'admin');
  const adm = tabs.filter((t) => t.who === 'admin');
  const byGrade = gradeList().map((g) => {
    const list = S.students.filter((s) => Number(s.Grade) === g);
    return `<button type="button" class="tile tile-grade" data-act="grade" data-grade="${g}"><span class="tile-title">Grade ${g}</span><span class="tile-n">${list.length} students</span></button>`;
  }).join('');
  body.innerHTML = `
    <div class="home-hero"><h2>${who ? `Welcome, ${esc(who)}` : 'IISM Academic Manager'}</h2>
      <p class="muted">${isAdmin() ? 'You have full editing access.' : UI.teacher ? 'You can add your own subjects and fill in your own timetable. Everything else is view only.' : 'Browse students, teachers and exams. Teachers can sign in with their code and passcode to add their own subjects and timetable.'}</p></div>
    <div class="tile-grid">${pub.map(tile).join('')}${!isAdmin() && !UI.teacher ? `<button type="button" class="tile tile-login" data-act="login">${iconSvg('login')}<span class="tile-title">Teacher sign in</span><span class="tile-n">Teacher code + passcode</span><span class="tile-d">Add your subjects, class or group, venue and timetable.</span></button>` : ''}</div>
    ${tabAllowed('students') ? `<h3 class="home-h">Students by grade</h3><div class="tile-grid tile-grid-sm">${byGrade}</div>` : ''}
    ${adm.length ? `<h3 class="home-h">Administration</h3><div class="tile-grid tile-grid-sm">${adm.map(tile).join('')}</div>` : ''}`;
}

/* =====================================================================
   Settings (admin): show or hide tabs
   ===================================================================== */

function settingsBuild() {
  const root = $('#view-settings');
  root.innerHTML = '<div id="st-body"></div>';
  bindActions(root, {
    'logo-pick': () => $('#st-logo-file', root).click(),
    'logo-clear': async () => { try { await saveDoc('settings', 'branding', { LogoDataUrl: '', SchoolName: brand().name, SchoolSub: brand().sub }); toast('Logo removed. The app icon is used instead.', 'success'); } catch (e) { /* reported */ } },
    'brand-save': async () => {
      const b = brand();
      try { await saveDoc('settings', 'branding', { LogoDataUrl: b.hasLogo ? b.logo : '', SchoolName: $('#st-name', root).value.trim() || DEFAULT_SCHOOL, SchoolSub: $('#st-sub', root).value.trim() }); toast('School name saved.', 'success'); } catch (e) { /* reported */ }
    }
  });
  root.addEventListener('change', async (e) => {
    if (e.target.id === 'st-logo-file') {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const url = await resizeLogo(file);
        const b = brand();
        await saveDoc('settings', 'branding', { LogoDataUrl: url, SchoolName: b.name, SchoolSub: b.sub });
        toast('School logo saved. It now appears on timetables and attendance sheets.', 'success');
      } catch (err) { if (!err || !err.handled) toast(err && err.message ? err.message : 'That image could not be used.', 'error'); }
      return;
    }
    const cb = e.target.closest('[data-tabvis]');
    if (!cb) return;
    const hidden = hiddenTabs();
    if (cb.checked) hidden.delete(cb.dataset.tabvis); else hidden.add(cb.dataset.tabvis);
    try { await saveDoc('settings', 'app', { HiddenTabs: [...hidden].sort() }); toast('Tab visibility saved.', 'success', 2200); } catch (err) { cb.checked = !cb.checked; }
  });
}

/** Shrinks the chosen picture to at most 300 px so it fits comfortably in one database document. */
function resizeLogo(file) {
  return new Promise((resolve, reject) => {
    if (!/^image\//.test(file.type)) { reject(new Error('Choose an image file (PNG, JPG or SVG).')); return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const max = 300;
      const k = Math.min(1, max / Math.max(img.naturalWidth || max, img.naturalHeight || max));
      const w = Math.max(1, Math.round((img.naturalWidth || max) * k)), h = Math.max(1, Math.round((img.naturalHeight || max) * k));
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      let out = cv.toDataURL('image/png');
      if (out.length > 280000) out = cv.toDataURL('image/jpeg', 0.85);
      if (out.length > 290000) reject(new Error('That image is too detailed. Try a smaller or simpler logo.')); else resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That image could not be read.')); };
    img.src = url;
  });
}

function settingsRefresh() {
  const hidden = hiddenTabs();
  const b = brand();
  const rows = TAB_DEFS.filter((t) => t.hideable).map((t) => `<label class="check set-row"><input type="checkbox" data-tabvis="${t.id}" ${hidden.has(t.id) ? '' : 'checked'}>
    <span><b>${esc(t.id === 'timetable' ? 'Timetable (My timetable for teachers)' : t.label)}</b><br><small class="muted">${t.id === 'exams' ? 'Hide this while exams are being planned, then show it when the timetable is ready.' : t.who === 'teacher' ? 'Only visible to signed-in teachers.' : 'Visible to visitors and teachers.'}</small></span></label>`).join('');
  if (document.activeElement && document.activeElement.id && /^st-(name|sub)$/.test(document.activeElement.id)) return;   // do not wipe what is being typed
  $('#st-body').innerHTML = `
    <div class="panel"><h2>School logo and name</h2>
      <p class="muted small">The logo and name appear at the top of printed timetables and attendance sheets. Until you upload a logo, the app icon is used.</p>
      <div class="logo-card"><div class="logo-prev"><img src="${esc(b.logo)}" alt="Current logo"></div>
        <div class="logo-fields">
          <div class="btn-row"><button type="button" class="btn btn-primary" data-act="logo-pick">${b.hasLogo ? 'Replace logo' : 'Upload school logo'}</button>${b.hasLogo ? '<button type="button" class="btn btn-danger-ghost" data-act="logo-clear">Remove logo</button>' : ''}<input type="file" id="st-logo-file" accept="image/*" hidden></div>
          <label class="lbl" for="st-name">School name on printed sheets</label><input id="st-name" class="cell-input" value="${esc(b.name)}">
          <label class="lbl" for="st-sub">Small line under the logo</label><input id="st-sub" class="cell-input" value="${esc(b.sub)}">
          <div><button type="button" class="btn" data-act="brand-save">Save name</button></div>
        </div></div></div>
    <div class="panel"><h2>Tabs shown to visitors and teachers</h2>
      <p class="muted small">Untick a tab to hide it from everyone except you. You always see every tab. This hides the tab in the app; it is not a security setting.</p>
      <div class="set-list">${rows}</div></div>
    <div class="panel"><h2>Access summary</h2>
      <ul class="plain">
        <li><b>Visitors</b> view and search students, teachers and exams.</li>
        <li><b>Teachers</b> sign in with their teacher code and teacher ID as passcode. The sign-in is remembered on their own device until they choose Sign out. They see the same as visitors, and can add their own subjects and enrol students in them (My subjects), fill in their own timetable and make attendance lists.</li>
        <li><b>Admin</b> (Google sign-in) edits everything and sees all tabs.</li>
      </ul></div>`;
}

/* =====================================================================
   My subjects (teachers add their own teaching assignments)
   ===================================================================== */

function mySubjectsBuild() {
  const root = $('#view-mysubjects');
  const f = UI.f.mysubjects;
  root.innerHTML = '<div id="ms-body"></div>';
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'ms-grade') { f.grade = t.value; f.subject = ''; msRefresh(); }
    else if (t.id === 'ms-subject') { f.subject = t.value; const sb = ctx().subjectById[t.value]; f.mode = subjectIsWholeGrade(sb) ? 'whole' : (f.mode === 'whole' ? 'class' : f.mode); msRefresh(); }
    else if (t.name === 'ms-mode') { f.mode = t.value; msRefresh(); }
    else if (t.dataset && t.dataset.msVenue) { msSetVenue(t.dataset.msVenue, t.value); }
  });
  bindActions(root, {
    login: () => openTeacherLogin(),
    add: () => msAdd(),
    students: (b) => openEnrolModal(b.dataset.id),
    remove: (b) => msRemove(b.dataset.id)
  });
}

function msRefresh() {
  const body = $('#ms-body');
  if (!body) return;
  if (!UI.teacher && !isAdmin()) {
    body.innerHTML = `<div class="start-prompt"><h2>Teacher sign in needed</h2><p>Sign in with your teacher code and passcode to add your subjects.</p><button type="button" class="btn btn-primary" data-act="login">Teacher sign in</button></div>`;
    return;
  }
  const code = UI.teacher ? UI.teacher.code : '';
  const f = UI.f.mysubjects;
  const c = ctx();
  const mine = S.assignments.filter((a) => a.TeacherCode === code).sort((a, b) => natCompare(a.SubjectID, b.SubjectID) || natCompare(a.Grade, b.Grade) || natCompare(a.Class || a.Group, b.Class || b.Group));
  const grades = gradeList();
  const subs = f.grade ? offeredSubjects(f.grade) : [];
  const sub = subs.find((x) => x.SubjectID === f.subject);
  const classIds = Object.keys(c.classById);
  let pick = '';
  if (sub) {
    if (f.mode === 'class') {
      pick = `<div class="full"><span class="lbl">Grade ${esc(f.grade)} classes (a subject belongs to a class by default)</span><div class="check-grid check-wrap">${gradeClasses(f.grade).filter((cl) => classOffered(sub, cl.ClassID)).map((cl) => {
        const owner = S.assignments.find((a) => a.SubjectID === sub.SubjectID && a.Class && normalizeClassId(a.Class, classIds) === cl.ClassID);
        const own = owner && owner.TeacherCode === code;
        return `<label class="check ${owner ? 'muted' : ''}" title="${owner ? esc(`Taught by ${owner.TeacherCode}`) : ''}"><input type="checkbox" data-mscls="${esc(cl.ClassID)}" ${owner ? 'disabled' : ''} ${own ? 'checked' : ''}> ${esc(cl.ClassID)}${owner ? ` <small>(${own ? 'yours' : esc(owner.TeacherCode)})</small>` : ''}</label>`;
      }).join('') || '<span class="muted">No classes in this grade.</span>'}</div></div>`;
    } else if (f.mode === 'whole') {
      pick = `<div class="full note">${esc(sub.Name)} will be taught to every class of Grade ${esc(f.grade)} together and shows in the timetable as the whole grade. No students are enrolled.</div>`;
    } else {
      pick = `<div><label class="lbl" for="ms-group">Group code (for Grade ${esc(f.grade)})</label><input id="ms-group" class="cell-input" list="ms-groups" value="${esc(f.group)}" placeholder="01, 02, Q1"><datalist id="ms-groups">${groupCodesFor(sub.Name).map((g) => `<option value="${esc(g)}">`).join('')}</datalist></div>`;
    }
  }
  const active = document.activeElement && document.activeElement.id;
  body.innerHTML = `
    <div class="panel"><h2>${esc(fullName(code))} <small class="muted">${esc(code)}</small></h2>
      <p class="muted small">Add the subjects you teach. Choose the grade and subject, then either the whole class (default) or, when there is no class, a grade group with its group code. Add a venue if the lesson is not in the class room.</p>
      <div class="form-grid">
        <div><label class="lbl" for="ms-grade">Grade</label><select id="ms-grade" class="cell-input">${options(grades.map((g) => ({ value: g, label: `Grade ${g}` })), f.grade, { blank: '- choose -' })}</select></div>
        <div><label class="lbl" for="ms-subject">Subject</label><select id="ms-subject" class="cell-input" ${f.grade ? '' : 'disabled'}>${options(subs.map((x) => ({ value: x.SubjectID, label: `${x.SubjectID} - ${x.Name}` })), f.subject, { blank: f.grade ? '- choose -' : 'Choose a grade first' })}</select></div>
        ${sub ? `<div class="full seg"><label class="check"><input type="radio" name="ms-mode" value="class" ${f.mode === 'class' ? 'checked' : ''}> Whole class</label><label class="check"><input type="radio" name="ms-mode" value="group" ${f.mode === 'group' ? 'checked' : ''}> No class: grade group</label><label class="check"><input type="radio" name="ms-mode" value="whole" ${f.mode === 'whole' ? 'checked' : ''}> Whole grade (for example PE)</label></div>${pick}
        <div><label class="lbl" for="ms-venue">Venue (optional)</label><select id="ms-venue" class="cell-input">${options(assignVenueOptions(''), '', { blank: '- default (the class room) -' })}</select></div>
        <div><label class="lbl" for="ms-notes">Notes</label><input id="ms-notes" class="cell-input" placeholder="optional"></div>
        <div class="full"><button type="button" class="btn btn-primary" data-act="add">Add to my subjects</button></div>` : ''}
      </div></div>
    <div class="panel"><h2>My subjects (${mine.length})</h2>
      <div class="table-wrap"><table class="data"><thead><tr><th>Subject</th><th>Grade</th><th>Class / group</th><th>Venue</th><th class="num">Students</th><th></th></tr></thead><tbody>
      ${mine.map((a) => `<tr><td><b>${esc(a.SubjectID)}</b> <small class="muted">${esc(subjectName(a.SubjectID))}</small></td><td>${esc(a.Grade || gradeOfClass(normalizeClassId(a.Class, classIds)) || '')}</td><td>${esc(a.Class ? `Class ${a.Class}` : a.Group === WHOLE_GRADE_GROUP ? 'Whole grade' : `Group ${a.Group}`)}</td>
        <td><select class="cell-input" data-ms-venue="${esc(a.id)}" aria-label="Venue">${options(assignVenueOptions(a.Venue || ''), a.Venue || '', { blank: '- default -' })}</select></td>
        <td class="num">${assignmentStudentCount(a)}</td><td class="actions">${a.Group === WHOLE_GRADE_GROUP ? '' : `<button type="button" class="btn btn-sm" data-act="students" data-id="${esc(a.id)}">Students</button> `}<button type="button" class="btn btn-sm btn-danger-ghost" data-act="remove" data-id="${esc(a.id)}">Remove</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">You have not added any subject yet.</td></tr>'}</tbody></table></div></div>`;
  if (active && $('#' + active, body)) { const el = $('#' + active, body); if (el.focus) el.focus(); }
}

async function msAdd() {
  const code = UI.teacher && UI.teacher.code;
  if (!code) { toast('Sign in as a teacher first.', 'error'); return; }
  const f = UI.f.mysubjects;
  const c = ctx();
  const sub = c.subjectById[f.subject];
  if (!sub) { toast('Choose a grade and a subject.', 'error'); return; }
  const grade = Number(f.grade);
  const venue = $('#ms-venue').value;
  const notes = $('#ms-notes').value.trim();
  const items = [];
  if (f.mode === 'whole') {
    items.push({ TeacherCode: code, SubjectID: sub.SubjectID, Grade: grade, Class: '', Group: WHOLE_GRADE_GROUP, Venue: venue, Notes: notes });
  } else if (f.mode === 'class') {
    const picked = $$('[data-mscls]:checked:not(:disabled)', $('#ms-body')).map((i) => i.dataset.mscls);
    if (!picked.length) { toast('Tick at least one class.', 'error'); return; }
    picked.forEach((cid) => items.push({ TeacherCode: code, SubjectID: sub.SubjectID, Grade: grade, Class: cid, Group: '', Venue: venue, Notes: notes }));
  } else {
    const group = $('#ms-group').value.trim().toUpperCase();
    if (!group) { toast('Enter a group code.', 'error'); return; }
    f.group = group;
    items.push({ TeacherCode: code, SubjectID: sub.SubjectID, Grade: grade, Class: '', Group: group, Venue: venue, Notes: notes });
  }
  try {
    for (const data of items) await saveAs('assignments', code, assignmentDocId(data), data);
    toast(`${sub.Name} added: ${items.map((d) => d.Class ? d.Class : d.Group === WHOLE_GRADE_GROUP ? 'whole grade ' + d.Grade : 'group ' + d.Group).join(', ')}.`, 'success');
    f.group = '';
    msRefresh();
  } catch (e) { /* reported */ }
}

/**
 * A teacher enrols students in one of their OWN subjects. Only students of that subject's grade can be chosen
 * (a class subject: the students of that class). Students taken by another teacher's group, students of a class
 * with its own class teacher for this subject, and Intensive English students who cannot take the subject are shown but locked.
 */
function openEnrolModal(assignmentId) {
  const a = S.assignments.find((x) => x.id === assignmentId);
  const c = ctx();
  const sub = a && c.subjectById[a.SubjectID];
  if (!a || !sub) { toast('That subject was not found.', 'error'); return null; }
  requireAs(a.TeacherCode);
  const classIds = Object.keys(c.classById);
  const cid = a.Class ? normalizeClassId(a.Class, classIds) : '';
  const grade = Number(a.Grade) || gradeOfClass(cid);
  const group = a.Class ? defaultGroupFor(sub) : a.Group;
  const classTeacher = (cl) => S.assignments.find((x) => x.SubjectID === sub.SubjectID && !x.Group && x.Class && normalizeClassId(x.Class, classIds) === cl);
  const cand = S.students.filter((st) => Number(st.Grade) === grade && (!cid || st.Class === cid)).sort((x, y) => natCompare(x.Class, y.Class) || natCompare(x.Name, y.Name));
  const lock = (st) => {
    const cur = (st.EnrolledSubjects || {})[sub.Name];
    if (st.IntensiveEnglish && grade <= 9 && IE_REMOVED.includes(sub.Name)) return 'Intensive English student';
    if (!st.IntensiveEnglish && IE_SUBJECTS.includes(sub.Name)) return 'Not an Intensive English student';
    if (!classOffered(sub, st.Class)) return `${sub.Name} is not offered to ${st.Class}`;
    if (!cid) { const ct = classTeacher(st.Class); if (ct) return `Class teacher ${ct.TeacherCode}`; }
    if (cur !== undefined && cur !== group && !isAdmin()) return `Already in group ${cur}`;
    return '';
  };
  const rows = cand.map((st) => ({ st, locked: lock(st), on: (st.EnrolledSubjects || {})[sub.Name] === group }));
  const classesIn = uniq(cand.map((x) => x.Class));
  const m = openModal({
    title: `Students - ${sub.Name} ${cid ? 'class ' + cid : 'Grade ' + grade + ' group ' + group}`, wide: true,
    body: `<p class="muted small">Only Grade ${grade} students are listed${cid ? ` (class ${esc(cid)})` : ''}. Tick the students who take ${esc(sub.Name)} with you${cid ? '' : ` in group ${esc(group)}`}. Locked students are managed by the admin or another teacher.</p>
      <div class="toolbar"><input type="search" id="en-q" class="cell-input grow" placeholder="Search name or ID" aria-label="Search students">
        ${classesIn.length > 1 ? `<select id="en-cls" class="cell-input" aria-label="Class">${options(classesIn, '', { blank: 'All classes' })}</select>` : ''}
        <button type="button" class="btn btn-sm" data-en="all">Tick shown</button><button type="button" class="btn btn-sm" data-en="none">Untick shown</button>
        <span class="muted" id="en-n"></span></div>
      <div class="en-list" id="en-list">${rows.map(({ st, locked, on }) => `<label class="check en-row ${locked ? 'muted' : ''}" data-id="${esc(st.StudentID)}" data-cls="${esc(st.Class)}" data-s="${esc((st.Name + ' ' + st.StudentID).toLowerCase())}">
        <input type="checkbox" data-sid="${esc(st.StudentID)}" ${on ? 'checked' : ''} ${locked ? 'disabled' : ''}> <b>${esc(st.Name)}</b> <small class="muted">${esc(st.StudentID)} &middot; ${esc(st.Class)}${locked ? ' &middot; ' + esc(locked) : ''}</small></label>`).join('') || '<p class="empty">There are no students in this grade.</p>'}</div>`,
    footer: [
      { label: 'Cancel' },
      {
        label: 'Save students', kind: 'primary',
        onClick: async () => {
          const ops = [];
          rows.forEach(({ st, locked, on }) => {
            if (locked) return;
            const now = $(`[data-sid="${CSS.escape(st.StudentID)}"]`, m.el).checked;
            if (now && !on) ops.push({ id: st.StudentID, sub: sub.Name, group });
            else if (!now && on) ops.push({ id: st.StudentID, sub: sub.Name, group: null });
          });
          if (!ops.length) { toast('No change to save.', 'info'); return true; }
          const added = ops.filter((o) => o.group).length, removed = ops.length - added;
          await enrolStudents(a.TeacherCode, ops, `${sub.Name} ${cid ? 'class ' + cid : 'Grade ' + grade + ' group ' + group}: ${added} added, ${removed} removed`);
          toast(`${added} student(s) added, ${removed} removed.`, 'success');
          return true;
        }
      }
    ],
    onOpen: (api) => {
      const root = api.el;
      const shown = () => $$('.en-row', root).filter((r) => !r.hidden);
      const count = () => { $('#en-n', root).textContent = `${$$('[data-sid]:checked', root).length} ticked`; };
      const filter = () => {
        const q = $('#en-q', root).value.trim().toLowerCase();
        const cl = $('#en-cls', root) ? $('#en-cls', root).value : '';
        $$('.en-row', root).forEach((r) => { r.hidden = !!((q && !r.dataset.s.includes(q)) || (cl && r.dataset.cls !== cl)); });
      };
      root.addEventListener('input', (e) => { if (e.target.id === 'en-q') filter(); });
      root.addEventListener('change', (e) => { if (e.target.id === 'en-cls') filter(); count(); });
      root.addEventListener('click', (e) => {
        const b = e.target.closest('[data-en]');
        if (!b) return;
        shown().forEach((r) => { const i = $('input', r); if (!i.disabled) i.checked = b.dataset.en === 'all'; });
        count();
      });
      count();
    }
  });
  return m;
}

async function msSetVenue(id, venue) {
  const a = S.assignments.find((x) => x.id === id);
  if (!a || !UI.teacher) return;
  const data = { TeacherCode: a.TeacherCode, SubjectID: a.SubjectID, Grade: a.Grade, Class: a.Class || '', Group: a.Group || '', Venue: venue, Notes: a.Notes || '' };
  try { await saveAs('assignments', a.TeacherCode, a.id, data); toast('Venue saved.', 'success', 1800); } catch (e) { /* reported */ }
}

async function msRemove(id) {
  const a = S.assignments.find((x) => x.id === id);
  if (!a) return;
  const ok = await confirmDialog(`Remove ${esc(a.SubjectID)} ${esc(a.Class ? 'class ' + a.Class : a.Group === WHOLE_GRADE_GROUP ? 'whole grade' : 'group ' + a.Group)} from your subjects? Students stay enrolled.`, { danger: true, okLabel: 'Remove' });
  if (!ok) return;
  try {
    await removeAs('assignments', a.TeacherCode, a.id, { TeacherCode: a.TeacherCode, SubjectID: a.SubjectID, Grade: a.Grade, Class: a.Class || '', Group: a.Group || '', Venue: a.Venue || '', Notes: a.Notes || '', Removed: true });
    toast('Removed.', 'success');
    msRefresh();
  } catch (e) { /* reported */ }
}

VIEWS.home = { build: homeBuild, refresh: homeRefresh };
VIEWS.settings = { build: settingsBuild, refresh: settingsRefresh };
VIEWS.mysubjects = { build: mySubjectsBuild, refresh: msRefresh };

installFeatures({
  S, UI, COL, GRADES, VIEWS, store, IS_CONFIGURED,
  $, $$, esc, options, openModal, confirmDialog, toast, bindActions, download, slug, today, debounce,
  ctx, fullName, teacherName, subjectName, gradeClasses, gradeList, offeredSubjects, classOffered, subjectIsWholeGrade,
  natCompare, uniq, toCsv, normalizeClassId, isAdmin, saveDoc, removeDoc, runBatch, printHtml, brand, sheetBrandHead,
  ensureXLSX, loadScript, logActivity, showTab, requireAdmin, defaultGroupFor, assignmentStudentCount, WHOLE_GRADE_GROUP
});

function init() {
  $('#tabs').addEventListener('click', (e) => { const t = e.target.closest('.tab'); if (t) showTab(t.dataset.tab); });
  loadSavedTeacher();
  window.addEventListener('hashchange', () => { const h = location.hash.slice(1); if (VIEWS[h] && h !== UI.tab) showTab(h); });
  const banner = $('#demo-banner');
  if (!IS_CONFIGURED) {
    banner.hidden = false;
    banner.innerHTML = '<b>Demo mode.</b> firebase-config.js still holds the placeholder values, so data lives in this browser tab only and is lost on reload. Click Admin to try every editing tool, or Teacher sign in with a teacher code and its teacher ID as the passcode. Add your Firebase config to connect the real database.';
  }
  initAuth();
  initPwa();
  initResponsive();
  startSync();
  renderAuth();
  const first = location.hash.slice(1);
  showTab(VIEWS[first] ? first : 'home');
  if (!IS_CONFIGURED) loadDemoData();
}

init();
