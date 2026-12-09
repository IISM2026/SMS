/* =====================================================================
   rules-engine.js
   Pure, DOM-free, Firebase-free logic for the IISM Academic Manager:
   curriculum rules, class-ID normalisation, enrolment validation,
   teacher resolution, workload, exam matching / conflict detection,
   and CSV helpers.  Safe to unit-test in Node.
   ===================================================================== */

/* ---------- Constants ---------- */

export const TEACHING_ROLES = ['TEACHER', 'TEACHER AL', 'COORDINATOR', 'HEAD OF IISM AL'];

export const STREAM = {
  LOWER: 'Lower',
  SCIENCE: 'Science',
  HUMANITIES: 'Humanities'
};
export const UPPER_STREAMS = [STREAM.SCIENCE, STREAM.HUMANITIES];

/** Maps any stored or typed stream label (including the older 'Humanities/Ghazali') to the current name. */
export function normStream(v) {
  const t = String(v || '').trim();
  if (!t) return '';
  if (/humanit|ghazali/i.test(t)) return STREAM.HUMANITIES;
  if (/scien/i.test(t)) return STREAM.SCIENCE;
  if (/lower/i.test(t)) return STREAM.LOWER;
  return t;
}

/** The 27 subjects of the school sheet plus Physical Education (a whole-grade timetable subject), with their SubjectIDs. */
export const DEFAULT_SUBJECTS = [
  ['QUR', 'Quran'],
  ['IQR', "Iqra'"],
  ['THF', 'Tahfiz'],
  ['ISL', 'Islamic Studies'],
  ['IHS', 'Islamic History'],
  ['MAT', 'Mathematics'],
  ['SCI', 'Science'],
  ['ICT', 'ICT'],
  ['IEG', 'IE - Grammar'],
  ['IEL', 'IE - Listening'],
  ['IER', 'IE - Reading'],
  ['BIO', 'Biology'],
  ['CHE', 'Chemistry'],
  ['PHY', 'Physics'],
  ['EVM', 'Environmental Management'],
  ['GEO', 'Geography'],
  ['HIS', 'History'],
  ['ARA', 'Arabic Foreign Language'],
  ['MNN', 'Malay Non Native'],
  ['MNA', 'Malay Native'],
  ['FRE', 'French'],
  ['EFL', 'English First Language'],
  ['ESL', 'English Second Language'],
  ['BUS', 'Business Studies'],
  ['ACC', 'Accounting'],
  ['AMA', 'Add Math'],
  ['ART', 'Art'],
  ['PE', 'Physical Education']
];

/** Group code used by a "whole grade" assignment (for example PE: every class of the grade together). */
export const WHOLE_GRADE_GROUP = 'ALL';
export const WHOLE_GRADE_SUBJECTS = ['Physical Education'];

export const IE_SUBJECTS = ['IE - Grammar', 'IE - Listening', 'IE - Reading'];
export const IE_REMOVED = ['History', 'Arabic Foreign Language', 'Islamic History', 'English First Language', 'English Second Language'];

const LOWER_CORE = ['Islamic Studies', 'Islamic History', 'Mathematics', 'Science', 'ICT', 'Geography', 'History', 'Art'];
const UPPER_LANGUAGE = ['Arabic Foreign Language', 'Malay Non Native', 'French'];
const ENGLISH = ['English First Language', 'English Second Language'];

/* ---------- Small helpers ---------- */

/** Loose key: lower-case, alphanumerics only. */
export const loose = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Safe Firestore document ID. */
export const docId = (s) => String(s ?? '').trim().replace(/\//g, '_').replace(/^\.+$/, '_');

export const uniq = (arr) => [...new Set(arr)];

export const natCompare = (a, b) =>
  String(a ?? '').localeCompare(String(b ?? ''), undefined, { numeric: true, sensitivity: 'base' });

export function isTeachingRole(role) {
  return TEACHING_ROLES.includes(String(role || '').trim().toUpperCase());
}

/* ---------- Class-ID normalisation ---------- */

/**
 * Normalise any class label to the canonical ClassID used in the class list.
 * "10AG" -> "10G", "10 ag" -> "10G", "10-IK" -> "10IK".
 * `knownIds` (optional iterable) lets us pick whichever variant really exists.
 */
export function normalizeClassId(raw, knownIds) {
  let s = String(raw ?? '').toUpperCase().replace(/[\s\-_/.]/g, '');
  if (!s) return '';
  const known = knownIds ? new Set(knownIds) : null;
  if (known && known.has(s)) return s;
  const m = s.match(/^(\d{1,2})([A-Z]+)$/);
  if (!m) return s;
  const [, g, sec] = m;
  const variants = [s];
  if (sec.length > 1 && sec[0] === 'A') variants.push(g + sec.slice(1)); // 10AG -> 10G
  variants.push(g + 'A' + sec); // 10G -> 10AG (to match an "A"-style class list)
  if (known) {
    for (const v of variants) if (known.has(v)) return v;
  }
  // No class list to consult: canonical form drops the "Al-" A prefix on single-letter sections.
  if (/^A[A-Z]$/.test(sec)) return g + sec.slice(1);
  return s;
}

export function gradeOfClass(classId) {
  const m = String(classId ?? '').match(/^(\d{1,2})/);
  return m ? Number(m[1]) : null;
}

export function sectionOfClass(classId) {
  const m = String(classId ?? '').match(/^\d{1,2}(.*)$/);
  return m ? m[1] : '';
}

/* ---------- Group codes ---------- */

const QURAN_FAMILY = ['Quran'];

/** Normalise a group code: 1 -> "01"; for Quran 1 -> "Q1"; "q2" -> "Q2". */
export function normalizeGroupCode(subjectName, v) {
  if (v === null || v === undefined) return '';
  let s = String(v).trim();
  if (!s) return '';
  if (/^\d+(\.0+)?$/.test(s)) {
    const n = parseInt(s, 10);
    return QURAN_FAMILY.includes(subjectName) ? 'Q' + n : String(n).padStart(2, '0');
  }
  return s.toUpperCase();
}

/** Default group code used by auto-assign for a subject. */
export function defaultGroupFor(subject) {
  const keys = Object.keys((subject && subject.Groups) || {});
  if (keys.includes('01')) return '01';
  if (subject && QURAN_FAMILY.includes(subject.Name)) return keys.includes('Q1') ? 'Q1' : (keys[0] || 'Q1');
  return keys[0] || '01';
}

/* ---------- Curriculum requirements ---------- */

/**
 * Return the requirement set for a student.
 * { mode: 'lower'|'science'|'humanities'|'unassigned'|'none',
 *   core: [subject...], slots: [{id,label,options:[...]}], standard: n, ie: bool }
 */
export function requirementsFor(grade, stream, ie = false) {
  grade = Number(grade);
  if (grade >= 7 && grade <= 9) {
    let core = [...LOWER_CORE];
    let slots = [
      { id: 'quran', label: 'Quran Track', options: ['Quran', "Iqra'", 'Tahfiz'] },
      { id: 'language', label: 'Language Track', options: ['Arabic Foreign Language', 'Malay Non Native', 'Malay Native', 'French'] },
      { id: 'english', label: 'English Track', options: [...ENGLISH] }
    ];
    if (ie) {
      core = core.filter((s) => !IE_REMOVED.includes(s)).concat(IE_SUBJECTS);
      slots = slots
        .filter((s) => s.id !== 'english')
        .map((s) => ({ ...s, options: s.options.filter((o) => !IE_REMOVED.includes(o)) }));
    }
    return { mode: 'lower', stream: STREAM.LOWER, core, slots, standard: core.length + slots.length, ie: !!ie };
  }
  if (grade >= 10 && grade <= 11) {
    if (stream === STREAM.SCIENCE) {
      const core = ['Quran', 'Islamic Studies', 'Mathematics', 'ICT', 'Biology', 'Chemistry', 'Physics'];
      const slots = [
        { id: 'language', label: 'Language', options: [...UPPER_LANGUAGE] },
        { id: 'english', label: 'English', options: [...ENGLISH] },
        { id: 'elective', label: 'Elective', options: ['Business Studies', 'Add Math', 'Art'] }
      ];
      return { mode: 'science', stream, core, slots, standard: core.length + slots.length, ie: false };
    }
    if (stream === STREAM.HUMANITIES) {
      const core = ['Quran', 'Islamic Studies', 'Mathematics', 'ICT', 'Environmental Management'];
      const slots = [
        { id: 'language', label: 'Language', options: [...UPPER_LANGUAGE] },
        { id: 'english', label: 'English', options: [...ENGLISH] },
        { id: 'elective1', label: 'Elective Slot 1', options: ['Geography', 'Business Studies', 'Add Math', 'Art'] },
        { id: 'elective2', label: 'Elective Slot 2', options: ['History', 'Accounting'] }
      ];
      return { mode: 'humanities', stream, core, slots, standard: core.length + slots.length, ie: false };
    }
    return { mode: 'unassigned', stream: '', core: [], slots: [], standard: 0, ie: false };
  }
  return { mode: 'none', stream: '', core: [], slots: [], standard: 0, ie: false };
}

/**
 * Subjects the school offers to a grade, taken from the curriculum rules above:
 * Grades 7-9 = standard core + every track choice (+ the Intensive English subjects);
 * Grades 10-11 = everything in the Science and Humanities streams.
 * Returns subject NAMES in the school's standard order.
 */
export function subjectsOfferedToGrade(grade) {
  grade = Number(grade);
  const names = new Set();
  const take = (req) => { req.core.forEach((n) => names.add(n)); req.slots.forEach((sl) => sl.options.forEach((n) => names.add(n))); };
  if (grade >= 7 && grade <= 9) {
    take(requirementsFor(grade, STREAM.LOWER, false));
    IE_SUBJECTS.forEach((n) => names.add(n));
  } else if (grade >= 10 && grade <= 11) {
    take(requirementsFor(grade, STREAM.SCIENCE));
    take(requirementsFor(grade, STREAM.HUMANITIES));
  }
  const order = DEFAULT_SUBJECTS.map(([, n]) => n);
  return [...names].sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
}

/* ---------- Exam papers (different for every grade) ---------- */

/** Subjects that have no exam paper at all. */
export const NO_PAPER_SUBJECTS = ['Quran', "Iqra'", 'Tahfiz'];
export const hasNoPaper = (sub) => !!sub && NO_PAPER_SUBJECTS.some((n) => loose(n) === loose(sub.Name));

/**
 * Exam papers of a subject in one grade.
 *  - Quran, Iqra' and Tahfiz: none (unless a paper was added on purpose).
 *  - Default: ONE paper, chosen automatically.
 *  - Extra papers are stored per grade in subject.ExamPapersByGrade = { "10": ["Paper 1", "Paper 2"] }.
 *  - Older data: a flat ExamPapers list with several papers is read as the Grade 10-11 papers.
 */
export function papersFor(sub, grade) {
  if (!sub) return [];
  const by = sub.ExamPapersByGrade || {};
  const own = by[String(Number(grade))];
  if (Array.isArray(own) && own.length) return own.filter(Boolean);
  if (hasNoPaper(sub)) return [];
  const legacy = (sub.ExamPapers || []).filter(Boolean);
  if (legacy.length > 1 && Number(grade) >= 10) return legacy;
  return ['Paper 1'];
}

/** Effective stream of a student (student's own value, else class value, else Lower for 7-9). */
export function effectiveStream(student, classDoc) {
  const g = Number(student.Grade ?? gradeOfClass(student.Class));
  if (g >= 7 && g <= 9) return STREAM.LOWER;
  return normStream(student.Stream || (classDoc && classDoc.Stream) || '');
}

/**
 * Evaluate a student's enrolment against the curriculum rules.
 * Returns { req, enrolled[], count, missing[], extras[], hasException,
 *           hasNotes, issues: {missing, extra, exception, noStream, ieConflict} }
 */
export function evaluateStudent(student, classDoc) {
  const grade = Number(student.Grade ?? gradeOfClass(student.Class));
  const stream = effectiveStream(student, classDoc);
  const ie = !!student.IntensiveEnglish && grade >= 7 && grade <= 9;
  const req = requirementsFor(grade, stream, ie);
  const enrolledMap = student.EnrolledSubjects || {};
  const enrolled = Object.keys(enrolledMap);
  const has = (s) => Object.prototype.hasOwnProperty.call(enrolledMap, s);
  const used = new Set();
  const missing = [];

  for (const c of req.core) {
    if (has(c)) used.add(c);
    else missing.push({ type: 'core', label: c, options: [c] });
  }
  for (const slot of req.slots) {
    const hits = slot.options.filter(has);
    if (hits.length) used.add(hits[0]);
    else missing.push({ type: 'slot', label: slot.label, options: slot.options });
  }
  const extras = req.mode === 'unassigned' || req.mode === 'none' ? [] : enrolled.filter((s) => !used.has(s));
  const ieConflicts = ie ? enrolled.filter((s) => IE_REMOVED.includes(s)) : [];
  const hasException = student.ApprovedException === true;
  const hasNotes = !!String(student.SubjectOverrideNotes || '').trim();
  const noStream = req.mode === 'unassigned';
  const missingFlag = !hasException && missing.length > 0 && !noStream;

  return {
    req,
    enrolled,
    count: enrolled.length,
    missing,
    extras,
    ieConflicts,
    hasException,
    hasNotes,
    issues: {
      missing: missingFlag,
      extra: extras.length > 0,
      exception: hasException || hasNotes,
      noStream,
      ieConflict: ieConflicts.length > 0
    }
  };
}

/** Human readable label of a missing item. */
export function missingLabel(m) {
  return m.type === 'core' ? `Core: ${m.label}` : `${m.label} (pick 1)`;
}

/**
 * Compute the enrolment map after applying auto-assign rules to one student
 * (core subjects + Intensive English exception). Never touches choice slots.
 * Returns { enrolled, added[], removed[] }.
 */
export function autoAssignEnrolment(student, classDoc, subjectByName) {
  const grade = Number(student.Grade ?? gradeOfClass(student.Class));
  const stream = effectiveStream(student, classDoc);
  const ie = !!student.IntensiveEnglish && grade >= 7 && grade <= 9;
  const req = requirementsFor(grade, stream, ie);
  const enrolled = { ...(student.EnrolledSubjects || {}) };
  const added = [];
  const removed = [];
  if (ie) {
    for (const s of IE_REMOVED) {
      if (enrolled[s] !== undefined) { delete enrolled[s]; removed.push(s); }
    }
  }
  for (const c of req.core) {
    if (enrolled[c] === undefined) {
      enrolled[c] = defaultGroupFor(subjectByName && subjectByName[c] ? subjectByName[c] : { Name: c });
      added.push(c);
    }
  }
  return { enrolled, added, removed, req };
}

/* ---------- Derived context ---------- */

/**
 * Build lookup tables used by many views.
 * state = { staff, students, classes, subjects, assignments, venues, exams }
 */
export function buildContext(state) {
  const staffByCode = {};
  state.staff.forEach((s) => { staffByCode[s.TeacherCode] = s; });
  const classById = {};
  state.classes.forEach((c) => { classById[c.ClassID] = c; });
  const subjectById = {};
  const subjectByName = {};
  state.subjects.forEach((s) => { subjectById[s.SubjectID] = s; subjectByName[s.Name] = s; });
  const studentById = {};
  state.students.forEach((s) => { studentById[s.StudentID] = s; });
  const studentsByClass0 = {};
  state.students.forEach((s) => { (studentsByClass0[s.Class] ||= []).push(s); });
  // Every class is also a venue. Its default capacity is the number of students in the class.
  // A venue saved with the same ID (to override the capacity or name) wins.
  const venueById = {};
  state.classes.forEach((cl) => {
    const n = (studentsByClass0[cl.ClassID] || []).length;
    venueById[cl.ClassID] = { VenueID: cl.ClassID, Name: `Class ${cl.ClassID}`, SeatingCapacity: n || Number(cl.Capacity) || 0, IsClass: true, Virtual: true };
  });
  state.venues.forEach((v) => { venueById[v.VenueID] = { ...v, IsClass: !!(classById[v.VenueID]), Virtual: false }; });
  const examById = {};
  state.exams.forEach((e) => { examById[e.ExamID] = e; });

  const evals = {};
  state.students.forEach((s) => { evals[s.StudentID] = evaluateStudent(s, classById[s.Class]); });

  // index assignments
  const groupAssign = {};  // `${sid}|${grade}|${group}` -> [assign]
  const classAssign = {};  // `${sid}|${class}` -> [assign]
  state.assignments.forEach((a) => {
    const cls = normalizeClassId(a.Class, Object.keys(classById));
    if (a.Group) {
      const k = `${a.SubjectID}|${Number(a.Grade)}|${a.Group}`;
      (groupAssign[k] ||= []).push(a);
    }
    if (cls) {
      const k = `${a.SubjectID}|${cls}`;
      (classAssign[k] ||= []).push(a);
    }
  });

  const ctx = {
    state, staffByCode, classById, subjectById, subjectByName, studentById, venueById, examById, evals,
    groupAssign, classAssign
  };
  ctx.studentsByClass = studentsByClass0;
  ctx.allVenues = Object.values(venueById).sort((a, b) => natCompare(a.IsClass ? 'zz' + a.VenueID : a.Name || a.VenueID, b.IsClass ? 'zz' + b.VenueID : b.Name || b.VenueID));
  return ctx;
}

/** TeacherCodes teaching `subjectName` (group `group`) to this student. */
export function teachersFor(ctx, student, subjectName, group) {
  const subj = ctx.subjectByName[subjectName];
  if (!subj) return [];
  const out = [];
  const grade = Number(student.Grade ?? gradeOfClass(student.Class));
  // A whole-class assignment is the default and always wins. Group teachers only apply
  // to students whose class has no whole-class assignment for this subject.
  const ca = (ctx.classAssign[`${subj.SubjectID}|${student.Class}`] || []).filter((a) => !a.Group);
  if (ca.length) return uniq(ca.map((a) => a.TeacherCode).filter(Boolean));
  const ga = ctx.groupAssign[`${subj.SubjectID}|${grade}|${group}`];
  if (ga && ga.length) ga.forEach((a) => out.push(a.TeacherCode));
  else if (subj.Groups && subj.Groups[group]) out.push(subj.Groups[group]);
  return uniq(out.filter(Boolean));
}

/**
 * Workload per TeacherCode: unique students, subject/group units, classes.
 * Returns { [code]: { students:Set, units:Map(key->{label,count,students:Set}), classes:Set, subjects:Set } }
 */
export function computeWorkload(ctx) {
  const W = {};
  const get = (c) => (W[c] ||= { students: new Set(), units: new Map(), classes: new Set(), subjects: new Set() });
  const unit = (code, key, label, subject) => {
    const w = get(code);
    if (!w.units.has(key)) w.units.set(key, { label, students: new Set(), subject });
    w.subjects.add(subject);
    return w.units.get(key);
  };

  // 1) Real enrolments
  for (const st of ctx.state.students) {
    const map = st.EnrolledSubjects || {};
    for (const [sname, group] of Object.entries(map)) {
      const subj = ctx.subjectByName[sname];
      if (!subj) continue;
      const teachers = teachersFor(ctx, st, sname, group);
      const viaClass = (ctx.classAssign[`${subj.SubjectID}|${st.Class}`] || []).some((a) => !a.Group);
      for (const t of teachers) {
        const w = get(t);
        const u = viaClass
          ? unit(t, `${subj.SubjectID}|C${st.Class}`, `${sname} - class ${st.Class}`, sname)
          : unit(t, `${subj.SubjectID}|G${st.Grade}|${group}`, `${sname} - G${st.Grade} group ${group}`, sname);
        u.students.add(st.StudentID);
        w.students.add(st.StudentID);
        w.classes.add(st.Class);
      }
    }
  }
  // 2) Declared assignments (even if no students yet)
  for (const a of ctx.state.assignments) {
    const subj = ctx.subjectById[a.SubjectID];
    if (!subj || !a.TeacherCode) continue;
    const cls = normalizeClassId(a.Class, Object.keys(ctx.classById));
    const label = a.Group
      ? `${subj.Name} - G${a.Grade} group ${a.Group}`
      : `${subj.Name} - class ${cls}`;
    const key = a.Group ? `${subj.SubjectID}|G${a.Grade}|${a.Group}` : `${subj.SubjectID}|C${cls}`;
    const w = get(a.TeacherCode);
    unit(a.TeacherCode, key, label, subj.Name);
    if (cls) w.classes.add(cls);
  }
  // 3) Mapped groups with no enrolments yet
  const liveGroups = new Set();
  for (const st of ctx.state.students) {
    for (const [sname, group] of Object.entries(st.EnrolledSubjects || {})) { const sb = ctx.subjectByName[sname]; if (sb) liveGroups.add(`${sb.SubjectID}|${group}`); }
  }
  for (const subj of ctx.state.subjects) {
    for (const [group, t] of Object.entries(subj.Groups || {})) {
      if (!t || liveGroups.has(`${subj.SubjectID}|${group}`)) continue;
      const w = get(t);
      const exists = [...w.units.keys()].some((k) => k.startsWith(subj.SubjectID + '|') && k.endsWith('|' + group));
      if (!exists) unit(t, `${subj.SubjectID}|*|${group}`, `${subj.Name} - group ${group}`, subj.Name);
    }
  }
  // 4) Whole-class assignments count the class's enrolled students
  for (const a of ctx.state.assignments) {
    if (a.Group) continue;
    const subj = ctx.subjectById[a.SubjectID];
    if (!subj) continue;
    const cls = normalizeClassId(a.Class, Object.keys(ctx.classById));
    const w = get(a.TeacherCode);
    const u = w.units.get(`${subj.SubjectID}|C${cls}`);
    for (const st of ctx.studentsByClass[cls] || []) {
      if (st.EnrolledSubjects && st.EnrolledSubjects[subj.Name] !== undefined) {
        w.students.add(st.StudentID);
        if (u) u.students.add(st.StudentID);
      }
    }
    // A class unit already covered by a group unit of the same subject (same teacher) is not counted twice.
    if (u) {
      const ukey = `${subj.SubjectID}|C${cls}`;
      const covered = u.students.size > 0 && [...w.units.entries()].some(([k, x]) => k !== ukey && k.startsWith(subj.SubjectID + '|G') && [...u.students].every((id) => x.students.has(id)));
      if (covered) w.units.delete(ukey);
    }
  }
  return W;
}

/** Student IDs of a "list" definition used by the comparison tool and exports. */
export function studentsInList(ctx, def) {
  const st = ctx.state.students;
  const out = [];
  switch (def.kind) {
    case 'teacher':
      for (const s of st) {
        for (const [sn, g] of Object.entries(s.EnrolledSubjects || {})) {
          if (teachersFor(ctx, s, sn, g).includes(def.value)) { out.push(s.StudentID); break; }
        }
      }
      // whole-class assignments with no recorded enrolments are not counted
      break;
    case 'subject':
      for (const s of st) if (s.EnrolledSubjects && s.EnrolledSubjects[def.value] !== undefined) out.push(s.StudentID);
      break;
    case 'group': {
      const [sn, g] = def.value.split('||');
      for (const s of st) if (s.EnrolledSubjects && s.EnrolledSubjects[sn] === g) out.push(s.StudentID);
      break;
    }
    case 'class':
      for (const s of st) if (s.Class === def.value) out.push(s.StudentID);
      break;
    default: break;
  }
  return out;
}

/* ---------- Exams ---------- */

export const toMin = (hhmm) => {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

export function examsOverlap(a, b) {
  if (!a.Date || a.Date !== b.Date) return false;
  const as = toMin(a.StartTime), ae = toMin(a.EndTime), bs = toMin(b.StartTime), be = toMin(b.EndTime);
  if ([as, ae, bs, be].some(Number.isNaN)) return false;
  return as < be && bs < ae;
}

/** Students that should sit this exam, from live enrolments. */
export function matchStudentsForExam(exam, ctx) {
  const subj = ctx.subjectById[exam.SubjectID];
  if (!subj) return [];
  const classes = (exam.MatchClasses || []).map((c) => normalizeClassId(c, Object.keys(ctx.classById)));
  const groups = exam.MatchGroups || [];
  const out = [];
  for (const s of ctx.state.students) {
    if (exam.Grade && Number(s.Grade) !== Number(exam.Grade)) continue;
    const g = s.EnrolledSubjects ? s.EnrolledSubjects[subj.Name] : undefined;
    if (g === undefined) continue;
    if (classes.length && !classes.includes(s.Class)) continue;
    if (groups.length && !groups.includes(g)) continue;
    out.push(s.StudentID);
  }
  return out.sort(natCompare);
}

/**
 * Detect scheduling problems.
 * Returns { byExam: {ExamID: [{type, severity, text}]}, all: [...] }
 */
export function findExamConflicts(ctx) {
  const exams = ctx.state.exams;
  const byExam = {};
  const all = [];
  const push = (exam, item) => {
    (byExam[exam.ExamID] ||= []).push(item);
    all.push({ ...item, examId: exam.ExamID });
  };
  const label = (e) => `${(ctx.subjectById[e.SubjectID] || {}).Name || e.SubjectID} ${e.PaperName || ''}`.trim();

  // capacity (single exam)
  for (const e of exams) {
    const v = ctx.venueById[e.VenueID];
    const n = (e.AssignedStudentIDs || []).length;
    if (!e.VenueID) push(e, { type: 'venue', severity: 'warn', text: 'No venue selected.' });
    else if (!v) push(e, { type: 'venue', severity: 'warn', text: `Venue ${e.VenueID} not found.` });
    else if (Number(v.SeatingCapacity) && n > Number(v.SeatingCapacity)) {
      push(e, { type: 'capacity', severity: 'error', text: `${n} students exceed ${v.Name} capacity (${v.SeatingCapacity}).` });
    }
    if (toMin(e.EndTime) <= toMin(e.StartTime)) push(e, { type: 'time', severity: 'error', text: 'End time must be after start time.' });
    if (!(e.InvigilatorTeacherCodes || []).length) push(e, { type: 'invigilator', severity: 'info', text: 'No invigilator assigned.' });
  }

  // pairwise
  for (let i = 0; i < exams.length; i++) {
    for (let j = i + 1; j < exams.length; j++) {
      const a = exams[i], b = exams[j];
      if (!examsOverlap(a, b)) continue;
      // invigilators
      const shared = (a.InvigilatorTeacherCodes || []).filter((c) => (b.InvigilatorTeacherCodes || []).includes(c));
      for (const code of shared) {
        push(a, { type: 'invigilator', severity: 'error', text: `Invigilator ${code} also invigilates ${label(b)} (G${b.Grade}) at the same time.` });
        push(b, { type: 'invigilator', severity: 'error', text: `Invigilator ${code} also invigilates ${label(a)} (G${a.Grade}) at the same time.` });
      }
      // students
      const setA = new Set(a.AssignedStudentIDs || []);
      const both = (b.AssignedStudentIDs || []).filter((id) => setA.has(id));
      if (both.length) {
        const names = both.slice(0, 3).map((id) => (ctx.studentById[id] || {}).Name || id).join(', ');
        const more = both.length > 3 ? ` +${both.length - 3} more` : '';
        push(a, { type: 'student', severity: 'error', text: `${both.length} student(s) also sit ${label(b)} at the same time (${names}${more}).` });
        push(b, { type: 'student', severity: 'error', text: `${both.length} student(s) also sit ${label(a)} at the same time (${names}${more}).` });
      }
      // venue sharing
      if (a.VenueID && a.VenueID === b.VenueID) {
        const v = ctx.venueById[a.VenueID];
        const load = (a.AssignedStudentIDs || []).length + (b.AssignedStudentIDs || []).length;
        const cap = v ? Number(v.SeatingCapacity) : 0;
        const over = cap && load > cap;
        const text = `Venue ${v ? v.Name : a.VenueID} shared with ${label(b)} - combined ${load}${cap ? ' / ' + cap : ''} seats.`;
        push(a, { type: 'venue', severity: over ? 'error' : 'warn', text });
        push(b, { type: 'venue', severity: over ? 'error' : 'warn', text: `Venue ${v ? v.Name : b.VenueID} shared with ${label(a)} - combined ${load}${cap ? ' / ' + cap : ''} seats.` });
      }
    }
  }
  return { byExam, all };
}

/** Conflicts for a draft exam (not yet saved), compared against saved exams. */
export function conflictsForDraft(ctx, draft) {
  const fake = { ...ctx, state: { ...ctx.state, exams: [...ctx.state.exams.filter((e) => e.ExamID !== draft.ExamID), draft] } };
  const r = findExamConflicts(fake);
  return r.byExam[draft.ExamID] || [];
}

/** Exams where a given student is seated. */
export function examsForStudent(ctx, studentId) {
  return ctx.state.exams
    .filter((e) => (e.AssignedStudentIDs || []).includes(studentId))
    .sort(compareExams);
}

export function examsForInvigilator(ctx, code) {
  return ctx.state.exams
    .filter((e) => (e.InvigilatorTeacherCodes || []).includes(code))
    .sort(compareExams);
}

export function compareExams(a, b) {
  return natCompare(a.Date, b.Date) || natCompare(a.StartTime, b.StartTime) || natCompare(a.SubjectID, b.SubjectID);
}

/* ---------- Dates ---------- */

export function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
}

export function fmtBirth(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m && Number(m[1]) === 0) return '';
  return m ? `${m[3]}-${m[2]}-${m[1]}` : iso;
}

/** Parse many date shapes to ISO yyyy-mm-dd ("" if unparsable). */
export function parseDateLoose(v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number' && Number.isFinite(v)) {
    const ms = Math.round((v - 25569) * 86400 * 1000);
    return new Date(ms).toISOString().slice(0, 10);
  }
  if (v instanceof Date) {
    const y = v.getFullYear(), m = String(v.getMonth() + 1).padStart(2, '0'), d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m && Number(m[1]) === 0) return '';
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m && Number(m[3]) === 0) return '';
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}

/* ---------- CSV ---------- */

export function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** rows: array of arrays or array of objects (with headers). */
export function toCsv(headers, rows) {
  const lines = [headers.map(csvEscape).join(',')];
  for (const r of rows) {
    const arr = Array.isArray(r) ? r : headers.map((h) => r[h]);
    lines.push(arr.map(csvEscape).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

/** "Islamic Studies:01; Quran:Q1" <-> { "Islamic Studies": "01", Quran: "Q1" } */
export function enrolmentToString(map) {
  return Object.entries(map || {}).map(([k, v]) => `${k}:${v}`).join('; ');
}

export function enrolmentFromString(s) {
  const out = {};
  const str = String(s || '').trim();
  if (!str) return out;
  if (str.startsWith('{')) {
    try { return JSON.parse(str); } catch (e) { /* fall through */ }
  }
  for (const part of str.split(/[;|]/)) {
    const i = part.lastIndexOf(':');
    if (i < 1) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/* =====================================================================
   Teaching timetable (periods x days), modelled on the school's aSc
   teacher timetables: periods 0-9, Monday to Friday.
   ===================================================================== */

export const TT_DAYS = [
  { id: 'Mo', name: 'Monday' }, { id: 'Tu', name: 'Tuesday' }, { id: 'We', name: 'Wednesday' },
  { id: 'Th', name: 'Thursday' }, { id: 'Fr', name: 'Friday' }
];

/** Monday to Thursday period times. */
const TT_BASE = [
  ['08:30', '08:45'], ['08:45', '09:45'], ['09:45', '10:45'], ['10:45', '11:15'], ['11:15', '12:15'],
  ['12:15', '13:15'], ['13:15', '14:15'], ['14:15', '15:15'], ['15:15', '16:15'], ['16:15', '16:30']
];
/** Friday is a short day with 30-minute periods. */
const TT_FRIDAY = [
  ['08:30', '08:45'], ['09:15', '09:45'], ['09:45', '10:15'], ['10:15', '10:45'], ['10:45', '11:15'],
  ['11:15', '11:45'], ['11:45', '12:15'], ['12:15', '12:45'], null, null
];
export const TT_PERIOD_NUMBERS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/**
 * Time, length and kind of one period on one day.
 * kind: 'lesson' (can be filled) | 'break' (Mon-Thu period 3, Fri period 4) | 'none' (no school, Friday 8-9)
 */
export function periodInfo(day, n) {
  const fri = day === 'Fr';
  const t = (fri ? TT_FRIDAY : TT_BASE)[n];
  if (!t) return { start: '', end: '', mins: 0, kind: 'none' };
  const mins = toMin(t[1]) - toMin(t[0]);
  const isBreak = fri ? n === 4 : n === 3;
  return { start: t[0], end: t[1], mins, kind: isBreak ? 'break' : 'lesson' };
}

export const slotDocId = (teacher, day, period) => docId(`${teacher}__${day}${period}`);

/** Stable key of a teaching assignment (the same value as its document id). */
export function entryFromAssignment(a, classIds) {
  const cls = a.Class ? normalizeClassId(a.Class, classIds) : '';
  return {
    AssignmentId: a.id || '', SubjectID: a.SubjectID, Grade: Number(a.Grade) || gradeOfClass(cls) || null,
    Class: cls, Group: a.Group || '', Venue: a.Venue || (cls || '')
  };
}

/** Short text for a timetable entry, e.g. "10G ISL" or "Gr 9 MAT grp 01". */
export function entryLabel(e) {
  const who = e.Class ? e.Class : e.Group === WHOLE_GRADE_GROUP ? `Gr ${e.Grade || '?'} (all)` : `Gr ${e.Grade || '?'}${e.Group ? ' grp ' + e.Group : ''}`;
  return `${e.SubjectID} - ${who}`;
}

/** Map `${Day}${Period}` -> slot doc for one teacher. */
export function slotsOfTeacher(slots, code) {
  const m = {};
  slots.forEach((s) => { if (s.TeacherCode === code) m[`${s.Day}${s.Period}`] = s; });
  return m;
}

/** Number of lessons (filled slots) per day. */
export function lessonsPerDay(slotMap) {
  const out = {};
  TT_DAYS.forEach((d) => { out[d.id] = 0; });
  Object.values(slotMap).forEach((s) => { if ((s.Entries || []).length) out[s.Day] = (out[s.Day] || 0) + 1; });
  return out;
}

/** Slots where 2+ different teachers use the same venue in the same period. */
export function timetableVenueClashes(slots) {
  const by = {};
  slots.forEach((s) => (s.Entries || []).forEach((e) => {
    if (!e.Venue) return;
    const k = `${s.Day}${s.Period}|${e.Venue}`;
    (by[k] ||= new Set()).add(s.TeacherCode);
  }));
  const out = [];
  Object.entries(by).forEach(([k, set]) => { if (set.size > 1) { const [slot, venue] = k.split('|'); out.push({ slot, venue, teachers: [...set].sort(natCompare) }); } });
  return out;
}

/**
 * Compare up to 5 teachers. Returns { 'Mo1': { free:[codes], busy:[codes], all: boolean } }
 * for every period that is a lesson period on that day.
 */
export function compareTimetables(slots, codes) {
  const maps = Object.fromEntries(codes.map((c) => [c, slotsOfTeacher(slots, c)]));
  const out = {};
  TT_DAYS.forEach((d) => TT_PERIOD_NUMBERS.forEach((n) => {
    if (periodInfo(d.id, n).kind !== 'lesson') return;
    const free = [], busy = [];
    codes.forEach((c) => { const s = maps[c][`${d.id}${n}`]; ((s && (s.Entries || []).length) ? busy : free).push(c); });
    out[`${d.id}${n}`] = { free, busy, all: codes.length > 0 && busy.length === 0 };
  }));
  return out;
}
