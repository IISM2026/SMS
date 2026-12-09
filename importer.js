/* =====================================================================
   importer.js
   CSV / Excel bulk-import logic (DOM-free, Firebase-free).
   Works with a SheetJS workbook (XLSX.read(...)) so a whole multi-sheet
   school workbook - or a single CSV - can be imported in one click.

   parseWorkbook(XLSX, wb)           -> parsed tables
   buildImportPlan(parsed, existing) -> { ops, deletes, summary, warnings }
   ===================================================================== */

import {
  DEFAULT_SUBJECTS, STREAM, loose, docId, uniq, normalizeClassId, gradeOfClass, sectionOfClass,
  normalizeGroupCode, parseDateLoose, enrolmentFromString, natCompare
} from './rules-engine.js';

/* ---------- Header aliases ---------- */

const ALIASES = {
  name: 'Name', fullname: 'Name', studentname: 'Name', teachername: 'Name', staffname: 'Name',
  teacherid: 'TeacherID', staffid: 'TeacherID',
  role: 'Role', position: 'Role',
  teachercode: 'TeacherCode', code: 'TeacherCode', staffcode: 'TeacherCode',
  studentid: 'StudentID', id: 'StudentID', studentno: 'StudentID',
  gender: 'Gender', sex: 'Gender',
  class: 'Class', classid: 'ClassID', classname: 'Class',
  birthdate: 'BirthDate', dob: 'BirthDate', dateofbirth: 'BirthDate',
  grade: 'Grade', year: 'Grade',
  stream: 'Stream', section: 'Section',
  intensiveenglish: 'IntensiveEnglish', ie: 'IntensiveEnglish',
  enrolledsubjects: 'EnrolledSubjects', enrolments: 'EnrolledSubjects', enrollments: 'EnrolledSubjects', subjects: 'EnrolledSubjects',
  subjectoverridenotes: 'SubjectOverrideNotes', notes: 'Notes', note: 'Notes',
  approvedexception: 'ApprovedException', exception: 'ApprovedException',
  sporthouse: 'SportHouse', house: 'SportHouse', sportshouse: 'SportHouse', club: 'Club', clubs: 'Club', nationality: 'Nationality', citizenship: 'Nationality',
  trsname: 'HomeroomName', homeroomteacher: 'HomeroomName', homeroom: 'HomeroomName', classteacher: 'HomeroomName', teacher: 'HomeroomName',
  homeroomteachercode: 'HomeroomTeacherCode',
  capacity: 'Capacity', seatingcapacity: 'SeatingCapacity',
  subjectid: 'SubjectID', subject: 'Subject',
  group: 'Group', venue: 'Venue', venueid: 'VenueID',
  groups: 'Groups', exampapers: 'ExamPapers', papers: 'ExamPapers',
  examid: 'ExamID', papername: 'PaperName', paper: 'PaperName',
  date: 'Date', starttime: 'StartTime', endtime: 'EndTime',
  invigilatorteachercodes: 'InvigilatorTeacherCodes', invigilators: 'InvigilatorTeacherCodes',
  assignedstudentids: 'AssignedStudentIDs'
};

const canonHeader = (h) => ALIASES[loose(h)] || String(h ?? '').trim();

const asBool = (v) => {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  return ['true', 'yes', 'y', '1', 'x', 'ie'].includes(s);
};

const splitList = (v) =>
  String(v ?? '').split(/[;,|]/).map((s) => s.trim()).filter(Boolean);

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());

/* ---------- Teacher resolution ---------- */

/**
 * Resolve any reference (TeacherCode, nickname, full name, "Mu'az") to a TeacherCode.
 * Returns '' when nothing (or more than one thing) matches.
 */
export function resolveTeacherCode(raw, staff) {
  const n = loose(raw);
  if (!n) return '';
  const codes = staff.map((s) => ({ code: s.TeacherCode, k: loose(s.TeacherCode), name: loose(s.Name), tokens: String(s.Name || '').split(/\s+/).map(loose) }));
  let hit = codes.filter((c) => c.k === n);
  if (hit.length === 1) return hit[0].code;
  hit = codes.filter((c) => c.name === n);
  if (hit.length === 1) return hit[0].code;
  hit = codes.filter((c) => c.k.length >= 3 && (n.startsWith(c.k) || (n.length >= 3 && c.k.startsWith(n))));
  if (hit.length === 1) return hit[0].code;
  hit = codes.filter((c) => c.tokens.includes(n));
  if (hit.length === 1) return hit[0].code;
  return '';
}

/* ---------- Workbook parsing ---------- */

function sheetRows(XLSX, ws) {
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true, blankrows: false });
}

const KNOWN_SUBJECT_NAMES = new Set(DEFAULT_SUBJECTS.map(([, n]) => n));

function findHeaderRow(rows, mustHave) {
  for (let i = 0; i < Math.min(rows.length, 6); i++) {
    const keys = (rows[i] || []).map((c) => loose(c));
    if (mustHave.every((m) => keys.includes(m))) return i;
  }
  return -1;
}

function rowsToObjects(rows, headerIdx) {
  const headers = (rows[headerIdx] || []).map(canonHeader);
  const out = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (r.every((c) => c === null || c === '')) continue;
    const o = {};
    headers.forEach((h, c) => { if (h) o[h] = r[c] ?? null; });
    out.push(o);
  }
  return { headers, rows: out };
}

/** Decide what a table contains. */
export function detectKind(headers, sheetName = '') {
  const set = new Set(headers.map((h) => loose(h)));
  const subjCols = headers.filter((h) => KNOWN_SUBJECT_NAMES.has(String(h).trim())).length;
  if (set.has('studentid') && subjCols >= 3) return 'matrix';
  if (set.has('studentid')) return 'students';
  if (set.has('examid')) return 'exams';
  if (set.has('venueid')) return 'venues';
  if (set.has('teachercode') && set.has('subjectid')) return 'assignments';
  if (set.has('teachercode')) return 'staff';
  if (set.has('classid') || (set.has('grade') && (set.has('stream') || set.has('section')))) return 'classes';
  const sn = loose(sheetName);
  if (set.has('name') && (sn.startsWith('subject') || set.size <= 4) && !set.has('role')) return 'subjects';
  return 'unknown';
}

/**
 * Parse every sheet of a SheetJS workbook.
 * `forceKind` lets the UI override detection for single-sheet CSVs.
 */
export function parseWorkbook(XLSX, wb, forceKind) {
  const parsed = {
    staff: [], students: [], classes: [], subjects: [], assignments: [], venues: [], exams: [],
    matrices: [], warnings: [], sheets: []
  };
  for (const sheetName of wb.SheetNames) {
    const rows = sheetRows(XLSX, wb.Sheets[sheetName]);
    if (!rows.length) continue;

    // Matrix sheets (e.g. "Grade 10") have a group row above the real header row.
    let hdrIdx = findHeaderRow(rows, ['studentid', 'name']);
    if (hdrIdx < 0) hdrIdx = findHeaderRow(rows, ['teachercode']);
    if (hdrIdx < 0) hdrIdx = 0;
    const { headers, rows: objs } = rowsToObjects(rows, hdrIdx);
    const kind = forceKind && forceKind !== 'auto' ? forceKind : detectKind(headers, sheetName);
    parsed.sheets.push({ name: sheetName, kind, rows: objs.length });

    switch (kind) {
      case 'staff': parsed.staff.push(...objs); break;
      case 'students': parsed.students.push(...objs); break;
      case 'classes': parsed.classes.push(...objs); break;
      case 'assignments': parsed.assignments.push(...objs); break;
      case 'venues': parsed.venues.push(...objs); break;
      case 'exams': parsed.exams.push(...objs); break;
      case 'subjects': parsed.subjects.push(...objs); break;
      case 'matrix': {
        const groupRow = hdrIdx > 0 ? rows[hdrIdx - 1] : [];
        const rawHeaders = rows[hdrIdx];
        const groupMaps = {}; // subject -> { code: rawTeacher }
        rawHeaders.forEach((h, c) => {
          const name = str(h);
          if (!KNOWN_SUBJECT_NAMES.has(name)) return;
          const cell = groupRow && groupRow[c];
          if (!cell) return;
          String(cell).split(/\r?\n/).forEach((line) => {
            const m = line.match(/^\s*([A-Za-z0-9]+)\s*[-:\u2013]\s*(.+?)\s*$/);
            if (m) (groupMaps[name] ||= {})[normalizeGroupCode(name, m[1])] = m[2];
          });
        });
        const gm = sheetName.match(/(\d{1,2})/);
        parsed.matrices.push({ sheet: sheetName, grade: gm ? Number(gm[1]) : null, groupMaps, subjectColumns: rawHeaders.map(str).filter((h) => KNOWN_SUBJECT_NAMES.has(h)), rows: objs, rawHeaders: rawHeaders.map(str) });
        break;
      }
      default:
        parsed.warnings.push(`Sheet "${sheetName}" skipped - could not tell what it contains.`);
    }
  }
  return parsed;
}

/** Matrix rows keep the original subject column names (not aliased) - rebuild them. */
function matrixEnrolments(m, row) {
  const enrol = {};
  for (const sname of m.subjectColumns) {
    const v = row[sname];
    if (v === null || v === undefined || String(v).trim() === '') continue;
    let g = normalizeGroupCode(sname, v);
    if (['Y', 'X', 'YES', 'TRUE', '1'].includes(g)) g = normalizeGroupCode(sname, 1);
    if (g) enrol[sname] = g;
  }
  return enrol;
}

/* ---------- Plan builder ---------- */

const DEFAULT_ID_BY_NAME = Object.fromEntries(DEFAULT_SUBJECTS.map(([id, n]) => [n, id]));

function makeSubjectId(name, taken) {
  if (DEFAULT_ID_BY_NAME[name] && !taken.has(DEFAULT_ID_BY_NAME[name])) return DEFAULT_ID_BY_NAME[name];
  const base = name.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 3) || 'SUB';
  let id = base, i = 2;
  while (taken.has(id)) id = base + i++;
  return id;
}

/**
 * Turn parsed tables into Firestore operations.
 * existing = { staff, students, classes, subjects, assignments, venues, exams } (arrays of docs)
 * options  = { replace: bool }  (delete docs of imported collections that are not in the file)
 */
export function buildImportPlan(parsed, existing, options = {}) {
  const warnings = [...parsed.warnings];
  const ops = []; // { col, id, data }
  const deletes = []; // { col, id }
  const touched = new Set();
  const addOp = (col, id, data) => { ops.push({ col, id: docId(id), data }); touched.add(col); };

  /* staff */
  const staffMap = new Map(existing.staff.map((s) => [s.TeacherCode, s]));
  const importedStaffCodes = new Set();
  for (const r of parsed.staff) {
    const code = str(r.TeacherCode);
    if (!code) { warnings.push(`Staff row skipped - no TeacherCode (${str(r.Name)}).`); continue; }
    const data = {
      Name: str(r.Name), TeacherID: str(r.TeacherID), Role: str(r.Role).toUpperCase(), TeacherCode: code
    };
    addOp('staff', code, data);
    importedStaffCodes.add(code);
    staffMap.set(code, { ...(staffMap.get(code) || {}), ...data });
  }
  const staffList = [...staffMap.values()];

  /* subjects */
  const subjByName = new Map(existing.subjects.map((s) => [s.Name, { ...s }]));
  const takenIds = new Set(existing.subjects.map((s) => s.SubjectID));
  const subjectNames = [];
  for (const r of parsed.subjects) if (str(r.Name)) subjectNames.push({ name: str(r.Name), id: str(r.SubjectID), row: r });
  for (const m of parsed.matrices) for (const n of m.subjectColumns) if (!subjectNames.find((x) => x.name === n)) subjectNames.push({ name: n, id: '' });
  if (!existing.subjects.length && !subjectNames.length && (parsed.students.length || parsed.matrices.length)) {
    // nothing to anchor subjects on - fall back to the school's standard subject list
    DEFAULT_SUBJECTS.forEach(([id, n]) => subjectNames.push({ name: n, id }));
  }
  for (const { name, id, row } of subjectNames) {
    let s = subjByName.get(name);
    if (!s) {
      const sid = id && !takenIds.has(id) ? id : makeSubjectId(name, takenIds);
      takenIds.add(sid);
      s = { SubjectID: sid, Name: name, Groups: {}, ExamPapers: ['Paper 1'] };
      if (name === 'Physical Education') { s.WholeGrade = true; s.OfferedGrades = [7, 8, 9, 10, 11]; }
    }
    if (row && row.Groups) s.Groups = { ...s.Groups, ...parseGroupsString(row.Groups) };
    if (row && row.ExamPapers) s.ExamPapers = splitList(row.ExamPapers);
    subjByName.set(name, s);
  }
  // group maps from matrix header rows
  for (const m of parsed.matrices) {
    for (const [sname, map] of Object.entries(m.groupMaps)) {
      const s = subjByName.get(sname);
      if (!s) continue;
      for (const [code, rawT] of Object.entries(map)) {
        const t = resolveTeacherCode(rawT, staffList);
        if (!t) { warnings.push(`Group ${code} of ${sname}: teacher "${rawT}" not found in staff list.`); continue; }
        s.Groups = { ...s.Groups, [code]: t };
      }
    }
  }
  const touchedSubjects = new Set(subjectNames.map((x) => x.name));
  for (const name of touchedSubjects) {
    const s = subjByName.get(name);
    addOp('subjects', s.SubjectID, { SubjectID: s.SubjectID, Name: s.Name, Groups: s.Groups || {}, ExamPapers: s.ExamPapers && s.ExamPapers.length ? s.ExamPapers : ['Paper 1'], ExamPapersByGrade: s.ExamPapersByGrade || {} });
  }
  const subjList = [...subjByName.values()];
  const subjectIdByName = Object.fromEntries(subjList.map((s) => [s.Name, s.SubjectID]));
  const subjectIds = new Set(subjList.map((s) => s.SubjectID));

  /* classes */
  const classMap = new Map(existing.classes.map((c) => [c.ClassID, { ...c }]));
  const knownClassIds = () => [...classMap.keys()];
  for (const r of parsed.classes) {
    const gradeRaw = r.Grade !== null && r.Grade !== undefined && r.Grade !== '' ? Number(r.Grade) : null;
    let idRaw = str(r.ClassID);
    const streamCol = str(r.Stream);
    const streamIsName = /science|humanit|ghazali|lower/i.test(streamCol);
    const section = str(r.Section) || (!streamIsName ? streamCol : '');
    if (!idRaw && gradeRaw && section) idRaw = `${gradeRaw}${section}`;
    const id = normalizeClassId(idRaw);
    if (!id) { warnings.push('Class row skipped - no ClassID.'); continue; }
    const grade = gradeRaw || gradeOfClass(id);
    let stream = grade >= 7 && grade <= 9 ? STREAM.LOWER : '';
    if (streamIsName && grade >= 10) stream = /science/i.test(streamCol) ? STREAM.SCIENCE : /humanit|ghazali/i.test(streamCol) ? STREAM.HUMANITIES : '';
    const prev = classMap.get(id) || {};
    let hr = str(r.HomeroomTeacherCode) || (r.HomeroomName ? resolveTeacherCode(r.HomeroomName, staffList) : '');
    if (!hr && r.HomeroomName) warnings.push(`Class ${id}: homeroom teacher "${str(r.HomeroomName)}" not found in staff list.`);
    const data = {
      ClassID: id, Grade: grade, Section: section || sectionOfClass(id),
      Stream: stream || prev.Stream || '',
      HomeroomTeacherCode: hr || prev.HomeroomTeacherCode || '',
      Capacity: r.Capacity !== null && r.Capacity !== undefined && r.Capacity !== '' ? Number(r.Capacity) : (prev.Capacity ?? null)
    };
    classMap.set(id, { ...prev, ...data });
    addOp('classes', id, data);
  }

  /* students */
  const studentMap = new Map(existing.students.map((s) => [s.StudentID, s]));
  const studentPatches = new Map(); // id -> data
  const upsertStudent = (r, enrol) => {
    const sid = str(r.StudentID);
    if (!sid) return;
    const prev = studentMap.get(sid);
    const patch = studentPatches.get(sid) || {};
    patch.StudentID = sid;
    if (str(r.Name)) patch.Name = str(r.Name);
    if (str(r.Gender)) patch.Gender = str(r.Gender).toUpperCase().startsWith('F') ? 'F' : 'M';
    const cRaw = str(r.Class) || str(r.ClassID);
    if (cRaw) {
      const cid = normalizeClassId(cRaw, knownClassIds());
      patch.Class = cid;
      patch.Grade = gradeOfClass(cid);
      if (!classMap.has(cid)) {
        const g = gradeOfClass(cid);
        classMap.set(cid, { ClassID: cid, Grade: g, Section: sectionOfClass(cid), Stream: g <= 9 ? STREAM.LOWER : '', HomeroomTeacherCode: '', Capacity: null });
        addOp('classes', cid, classMap.get(cid));
        warnings.push(`Class ${cid} was not in the class list - created automatically.`);
      }
    }
    if (r.BirthDate !== undefined && r.BirthDate !== null && r.BirthDate !== '') patch.BirthDate = parseDateLoose(r.BirthDate);
    if (r.IntensiveEnglish !== undefined && r.IntensiveEnglish !== null && r.IntensiveEnglish !== '') patch.IntensiveEnglish = asBool(r.IntensiveEnglish);
    if (r.ApprovedException !== undefined && r.ApprovedException !== null && r.ApprovedException !== '') patch.ApprovedException = asBool(r.ApprovedException);
    if (r.SubjectOverrideNotes !== undefined && r.SubjectOverrideNotes !== null) patch.SubjectOverrideNotes = str(r.SubjectOverrideNotes);
    ['SportHouse', 'Club', 'Nationality'].forEach((k) => { if (str(r[k])) patch[k] = str(r[k]); });
    if (str(r.Stream) && /science|humanit|ghazali/i.test(str(r.Stream))) {
      patch.Stream = /science/i.test(str(r.Stream)) ? STREAM.SCIENCE : STREAM.HUMANITIES;
    }
    if (enrol) patch.EnrolledSubjects = enrol;
    else if (r.EnrolledSubjects) patch.EnrolledSubjects = enrolmentFromString(r.EnrolledSubjects);
    studentPatches.set(sid, patch);
  };
  parsed.students.forEach((r) => upsertStudent(r, null));
  for (const m of parsed.matrices) m.rows.forEach((r) => upsertStudent(r, matrixEnrolments(m, r)));

  for (const [sid, patch] of studentPatches) {
    const prev = studentMap.get(sid);
    const cls = classMap.get(patch.Class || (prev && prev.Class));
    const grade = patch.Grade ?? (prev && prev.Grade) ?? (cls && cls.Grade) ?? null;
    let data;
    if (prev) {
      data = { ...patch };
    } else {
      data = {
        Name: '', Gender: 'M', Class: '', Grade: grade, Stream: '', IntensiveEnglish: false, BirthDate: '',
        EnrolledSubjects: {}, SubjectOverrideNotes: '', ApprovedException: false, ...patch
      };
    }
    // stream follows the class
    if (grade >= 7 && grade <= 9) data.Stream = STREAM.LOWER;
    else if (!data.Stream && cls && cls.Stream && !(prev && prev.Stream)) data.Stream = cls.Stream;
    // drop enrolment entries for unknown subjects (keep them but warn)
    if (data.EnrolledSubjects) {
      for (const k of Object.keys(data.EnrolledSubjects)) {
        if (!subjectIdByName[k]) warnings.push(`Student ${sid}: unknown subject "${k}" kept as typed.`);
      }
    }
    addOp('students', sid, data);
  }

  /* assignments */
  const classIds = knownClassIds();
  for (const r of parsed.assignments) {
    const t = resolveTeacherCode(r.TeacherCode, staffList) || str(r.TeacherCode);
    let sid = str(r.SubjectID);
    if (!subjectIds.has(sid) && subjectIdByName[sid]) sid = subjectIdByName[sid];
    if (!t || !sid) { warnings.push('Assignment row skipped - missing TeacherCode or SubjectID.'); continue; }
    const subjName = (subjList.find((s) => s.SubjectID === sid) || {}).Name || '';
    const cls = r.Class ? normalizeClassId(r.Class, classIds) : '';
    const grade = r.Grade !== null && r.Grade !== undefined && r.Grade !== '' ? Number(r.Grade) : (gradeOfClass(cls) || null);
    const group = r.Group !== null && r.Group !== undefined && r.Group !== '' ? normalizeGroupCode(subjName, r.Group) : '';
    const data = { TeacherCode: t, SubjectID: sid, Grade: grade, Class: cls, Group: group, Venue: str(r.Venue), Notes: str(r.Notes) };
    addOp('teaching_assignments', assignmentDocId(data), data);
  }

  /* venues */
  for (const r of parsed.venues) {
    const id = str(r.VenueID);
    if (!id) continue;
    addOp('venues', id, { VenueID: id, Name: str(r.Name) || id, SeatingCapacity: Number(r.SeatingCapacity ?? r.Capacity ?? 0) || 0 });
  }

  /* exams */
  for (const r of parsed.exams) {
    const id = str(r.ExamID);
    if (!id) continue;
    let sid = str(r.SubjectID);
    if (!subjectIds.has(sid) && subjectIdByName[sid]) sid = subjectIdByName[sid];
    addOp('exam_timetable', id, {
      ExamID: id, SubjectID: sid, PaperName: str(r.PaperName), Grade: Number(r.Grade) || null,
      Date: parseDateLoose(r.Date), StartTime: str(r.StartTime), EndTime: str(r.EndTime), VenueID: str(r.VenueID),
      InvigilatorTeacherCodes: splitList(r.InvigilatorTeacherCodes), AssignedStudentIDs: splitList(r.AssignedStudentIDs),
      MatchClasses: [], MatchGroups: [], AutoMatch: true, Notes: str(r.Notes)
    });
  }

  /* replace mode */
  if (options.replace) {
    const sets = {};
    ops.forEach((o) => (sets[o.col] ||= new Set()).add(o.id));
    const ex = { staff: existing.staff, students: existing.students, classes: existing.classes, subjects: existing.subjects,
      teaching_assignments: existing.assignments, venues: existing.venues, exam_timetable: existing.exams };
    const idOf = { staff: (d) => d.TeacherCode, students: (d) => d.StudentID, classes: (d) => d.ClassID, subjects: (d) => d.SubjectID,
      teaching_assignments: (d) => d.id, venues: (d) => d.VenueID, exam_timetable: (d) => d.ExamID };
    for (const col of touched) {
      for (const d of ex[col] || []) {
        const id = docId(idOf[col](d));
        if (!sets[col].has(id)) deletes.push({ col, id });
      }
    }
  }

  const summary = {};
  ops.forEach((o) => { summary[o.col] = (summary[o.col] || 0) + 1; });
  const deleteSummary = {};
  deletes.forEach((o) => { deleteSummary[o.col] = (deleteSummary[o.col] || 0) + 1; });
  return { ops, deletes, summary, deleteSummary, warnings: uniq(warnings), sheets: parsed.sheets };
}

/** Deterministic document ID for a teaching assignment (makes re-imports idempotent). */
export function assignmentDocId(a) {
  return `${a.TeacherCode}_${a.SubjectID}_${a.Grade || 'x'}_${a.Class || 'g'}_${a.Group || 'c'}`.replace(/[^A-Za-z0-9_\-']/g, '-');
}

function parseGroupsString(v) {
  const out = {};
  String(v || '').split(/[;|\n]/).forEach((part) => {
    const m = part.match(/^\s*([A-Za-z0-9]+)\s*[-:=]\s*(.+?)\s*$/);
    if (m) out[m[1].toUpperCase()] = m[2];
  });
  return out;
}

/** Sort helper reused by the sample-data generator. */
export const sortById = (arr, key) => arr.sort((a, b) => natCompare(a[key], b[key]));
