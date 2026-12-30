// src/db.js
// ─────────────────────────────────────────────────────────────────────────────
//  SQLite Database Layer — better-sqlite3 (synchronous, zero-config)
//  All tables are created on first run. Every exported function is a clean,
//  synchronous CRUD helper consumed by handler.js, ai.js, and scheduler.js.
// ─────────────────────────────────────────────────────────────────────────────

import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, '..', 'team_bot.db');

const db = new Database(DB_PATH);

// Enable WAL mode for better concurrent read performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ─── Timezone Helpers ────────────────────────────────────────────────────────

/**
 * Returns current timestamp formatted as "YYYY-MM-DD HH:MM:SS"
 * in the configured team timezone (defaults to Africa/Lagos).
 */
export function getNow() {
  const tz = process.env.TIMEZONE || 'Africa/Lagos';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());

  const p = {};
  for (const { type, value } of parts) p[type] = value;
  const hour = p.hour === '24' ? '00' : p.hour;
  return `${p.year}-${p.month}-${p.day} ${hour}:${p.minute}:${p.second}`;
}

/**
 * Returns relative timestamp in configured timezone offset by hoursDelta / daysDelta.
 */
export function getRelativeTime(hoursDelta = 0, daysDelta = 0) {
  const tz = process.env.TIMEZONE || 'Africa/Lagos';
  const target = new Date(Date.now() + hoursDelta * 3600000 + daysDelta * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(target);

  const p = {};
  for (const { type, value } of parts) p[type] = value;
  const hour = p.hour === '24' ? '00' : p.hour;
  return `${p.year}-${p.month}-${p.day} ${hour}:${p.minute}:${p.second}`;
}

// ─── Schema ──────────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS team_members (
    jid          TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    aliases      TEXT DEFAULT '',
    role         TEXT DEFAULT '',
    skills       TEXT DEFAULT '',
    bio_notes    TEXT DEFAULT '',
    email        TEXT DEFAULT '',
    extra_info   TEXT DEFAULT '',
    updated_at   TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid        TEXT DEFAULT '',
    title            TEXT NOT NULL,
    description      TEXT DEFAULT '',
    assigned_to_jid  TEXT DEFAULT '',
    assigned_to_name TEXT DEFAULT '',
    project_name     TEXT DEFAULT '',
    status           TEXT DEFAULT 'todo' CHECK(status IN ('todo','in_progress','done','blocked')),
    due_date         TEXT DEFAULT '',
    notified_24h     INTEGER DEFAULT 0,
    created_at       TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (assigned_to_jid) REFERENCES team_members(jid) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS deadlines (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid    TEXT DEFAULT '',
    title        TEXT NOT NULL,
    category     TEXT DEFAULT 'project' CHECK(category IN ('hackathon','project','event')),
    due_date     TEXT NOT NULL,
    description  TEXT DEFAULT '',
    notified_24h INTEGER DEFAULT 0,
    notified_1h  INTEGER DEFAULT 0,
    created_at   TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS project_notes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid    TEXT DEFAULT '',
    project_name TEXT NOT NULL,
    note         TEXT NOT NULL,
    added_by     TEXT DEFAULT '',
    created_at   TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid    TEXT NOT NULL,
    sender_name  TEXT DEFAULT '',
    sender_jid   TEXT DEFAULT '',
    content      TEXT DEFAULT '',
    has_media    INTEGER DEFAULT 0,
    msg_id       TEXT DEFAULT '',
    timestamp    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS daily_summaries (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid    TEXT DEFAULT '',
    date         TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    created_at   TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS reminders (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_jid       TEXT NOT NULL,
    user_name      TEXT DEFAULT '',
    target_jid     TEXT NOT NULL,
    reminder_text  TEXT NOT NULL,
    due_time       TEXT NOT NULL,
    is_sent        INTEGER DEFAULT 0,
    created_at     TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS code_snippets (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid    TEXT DEFAULT '',
    title        TEXT NOT NULL,
    language     TEXT DEFAULT 'javascript',
    code         TEXT NOT NULL,
    description  TEXT DEFAULT '',
    added_by     TEXT DEFAULT '',
    created_at   TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid     TEXT DEFAULT '',
    action        TEXT NOT NULL,
    entity_type   TEXT NOT NULL,
    entity_id     TEXT DEFAULT '',
    details       TEXT DEFAULT '',
    performed_by  TEXT DEFAULT '',
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversation_history (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_jid    TEXT NOT NULL,
    sender_jid  TEXT NOT NULL,
    role        TEXT NOT NULL CHECK(role IN ('user','model')),
    content     TEXT NOT NULL,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS authorized_chats (
    jid         TEXT PRIMARY KEY,
    name        TEXT DEFAULT '',
    chat_type   TEXT DEFAULT 'group' CHECK(chat_type IN ('group', 'dm')),
    status      TEXT DEFAULT 'active' CHECK(status IN ('active', 'paused')),
    chime_mode  TEXT DEFAULT 'normal' CHECK(chime_mode IN ('sprint', 'normal', 'quiet')),
    added_by    TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS resources (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid   TEXT NOT NULL,
    url         TEXT NOT NULL,
    title       TEXT DEFAULT '',
    category    TEXT DEFAULT 'general',
    added_by    TEXT DEFAULT '',
    sender_jid  TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS poll_events (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid        TEXT NOT NULL,
    poll_msg_id      TEXT UNIQUE NOT NULL,
    question         TEXT NOT NULL,
    options_json     TEXT DEFAULT '[]',
    poll_type        TEXT DEFAULT 'general',
    creator_jid      TEXT DEFAULT '',
    from_me          INTEGER DEFAULT 0,
    message_secret   TEXT DEFAULT '',
    selectable_count INTEGER DEFAULT 1,
    created_at       TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS poll_votes (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid        TEXT NOT NULL,
    poll_msg_id      TEXT NOT NULL,
    voter_jid        TEXT NOT NULL,
    voter_name       TEXT DEFAULT '',
    selected_options TEXT DEFAULT '',
    updated_at       TEXT DEFAULT (datetime('now')),
    UNIQUE(poll_msg_id, voter_jid)
  );

  CREATE TABLE IF NOT EXISTS reactions_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid     TEXT NOT NULL,
    target_msg_id TEXT DEFAULT '',
    sender_jid    TEXT DEFAULT '',
    sender_name   TEXT DEFAULT '',
    emoji         TEXT DEFAULT '',
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS scheduled_calls (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid        TEXT NOT NULL,
    title            TEXT NOT NULL,
    call_type        TEXT DEFAULT 'voice' CHECK(call_type IN ('voice','video')),
    scheduled_time   TEXT NOT NULL,
    scheduled_ts_ms  INTEGER DEFAULT 0,
    description      TEXT DEFAULT '',
    meeting_link     TEXT DEFAULT '',
    created_by_jid   TEXT DEFAULT '',
    created_by_name  TEXT DEFAULT '',
    status           TEXT DEFAULT 'scheduled' CHECK(status IN ('scheduled','completed','cancelled')),
    notified_15m     INTEGER DEFAULT 0,
    notified_start   INTEGER DEFAULT 0,
    created_at       TEXT DEFAULT (datetime('now'))
  );

  -- Performance Indexes
  CREATE INDEX IF NOT EXISTS idx_messages_group_time ON messages(group_jid, timestamp);
  CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
  CREATE INDEX IF NOT EXISTS idx_tasks_status_due ON tasks(status, due_date);
  CREATE INDEX IF NOT EXISTS idx_deadlines_due ON deadlines(due_date);
  CREATE INDEX IF NOT EXISTS idx_daily_summaries_date ON daily_summaries(date);
  CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due_time, is_sent);
  CREATE INDEX IF NOT EXISTS idx_snippets_title ON code_snippets(title);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_conv_chat ON conversation_history(chat_jid, created_at);
  CREATE INDEX IF NOT EXISTS idx_resources_group ON resources(group_jid, created_at);
  CREATE INDEX IF NOT EXISTS idx_resources_url ON resources(url);
  CREATE INDEX IF NOT EXISTS idx_poll_events_group ON poll_events(group_jid, created_at);
  CREATE INDEX IF NOT EXISTS idx_poll_votes_poll ON poll_votes(poll_msg_id);
  CREATE INDEX IF NOT EXISTS idx_reactions_target ON reactions_log(target_msg_id);
  CREATE INDEX IF NOT EXISTS idx_scheduled_calls_time ON scheduled_calls(status, scheduled_time);
`);

// Safe migrations for tasks, deadlines, notes, snippets, audit_log, daily_summaries, authorized_chats, team_members, messages
const tableMigrations = [
  `ALTER TABLE tasks ADD COLUMN notified_24h INTEGER DEFAULT 0;`,
  `ALTER TABLE tasks ADD COLUMN notified_due INTEGER DEFAULT 0;`,
  `ALTER TABLE tasks ADD COLUMN completed_at TEXT DEFAULT '';`,
  `ALTER TABLE tasks ADD COLUMN updated_at TEXT DEFAULT '';`,
  `ALTER TABLE tasks ADD COLUMN block_reason TEXT DEFAULT '';`,
  `ALTER TABLE tasks ADD COLUMN notified_overdue_at TEXT DEFAULT '';`,
  `ALTER TABLE tasks ADD COLUMN group_jid TEXT DEFAULT '';`,
  `ALTER TABLE deadlines ADD COLUMN group_jid TEXT DEFAULT '';`,
  `ALTER TABLE project_notes ADD COLUMN group_jid TEXT DEFAULT '';`,
  `ALTER TABLE code_snippets ADD COLUMN group_jid TEXT DEFAULT '';`,
  `ALTER TABLE audit_log ADD COLUMN group_jid TEXT DEFAULT '';`,
  `ALTER TABLE daily_summaries ADD COLUMN group_jid TEXT DEFAULT '';`,
  `ALTER TABLE authorized_chats ADD COLUMN chime_mode TEXT DEFAULT 'normal';`,
  `ALTER TABLE team_members ADD COLUMN email TEXT DEFAULT '';`,
  `ALTER TABLE team_members ADD COLUMN extra_info TEXT DEFAULT '';`,
  `ALTER TABLE messages ADD COLUMN msg_id TEXT DEFAULT '';`,
  `ALTER TABLE poll_events ADD COLUMN creator_jid TEXT DEFAULT '';`,
  `ALTER TABLE poll_events ADD COLUMN from_me INTEGER DEFAULT 0;`,
  `ALTER TABLE poll_events ADD COLUMN message_secret TEXT DEFAULT '';`,
  `ALTER TABLE poll_events ADD COLUMN selectable_count INTEGER DEFAULT 1;`,
  `CREATE INDEX IF NOT EXISTS idx_messages_msg_id ON messages(msg_id);`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_jid, status);`,
  `CREATE INDEX IF NOT EXISTS idx_deadlines_group ON deadlines(group_jid, due_date);`,
  `CREATE INDEX IF NOT EXISTS idx_notes_group ON project_notes(group_jid);`,
  `CREATE INDEX IF NOT EXISTS idx_snippets_group ON code_snippets(group_jid);`,
  `CREATE INDEX IF NOT EXISTS idx_audit_group ON audit_log(group_jid, created_at);`,
];
for (const sql of tableMigrations) {
  try { db.exec(sql); } catch (e) { /* Column already exists */ }
}

// ─── team_members ─────────────────────────────────────────────────────────────

/**
 * Insert a minimal member record if the JID doesn't already exist.
 * Used by the auto-discovery logic in handler.js.
 */
export function ensureMemberExists(jid, name) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO team_members (jid, name) VALUES (?, ?)
  `);
  stmt.run(jid, name || jid.split('@')[0]);
}

/**
 * Full upsert — merges new fields with existing data (won't overwrite
 * existing values with blanks).
 */
export function upsertMember({ jid, name, aliases, role, skills, bio_notes, email, extra_info }) {
  const existing = db.prepare('SELECT * FROM team_members WHERE jid = ?').get(jid);
  const now = getNow();
  if (existing) {
    db.prepare(`
      UPDATE team_members SET
        name       = COALESCE(NULLIF(?, ''), name),
        aliases    = COALESCE(NULLIF(?, ''), aliases),
        role       = COALESCE(NULLIF(?, ''), role),
        skills     = COALESCE(NULLIF(?, ''), skills),
        bio_notes  = COALESCE(NULLIF(?, ''), bio_notes),
        email      = COALESCE(NULLIF(?, ''), email),
        extra_info = COALESCE(NULLIF(?, ''), extra_info),
        updated_at = ?
      WHERE jid = ?
    `).run(name, aliases, role, skills, bio_notes, email, extra_info, now, jid);
  } else {
    db.prepare(`
      INSERT INTO team_members (jid, name, aliases, role, skills, bio_notes, email, extra_info, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(jid, name || jid.split('@')[0], aliases || '', role || '', skills || '', bio_notes || '', email || '', extra_info || '', now);
  }
  return db.prepare('SELECT * FROM team_members WHERE jid = ?').get(jid);
}

/** Get a single member by JID. */
export function getMember(jid) {
  return db.prepare('SELECT * FROM team_members WHERE jid = ?').get(jid);
}

/** Get all team members. */
export function getAllMembers() {
  return db.prepare('SELECT * FROM team_members ORDER BY name').all();
}

/** Find a member by name or alias (case-insensitive partial match). */
export function findMemberByName(name) {
  const lower = `%${name.toLowerCase()}%`;
  return db.prepare(`
    SELECT * FROM team_members
    WHERE lower(name) LIKE ? OR lower(aliases) LIKE ?
    LIMIT 1
  `).get(lower, lower);
}

/** Search members by skill, stack, role, or area of focus (case-insensitive). */
export function searchMembersBySkill(query) {
  if (!query) return [];
  const pattern = `%${query.toLowerCase().trim()}%`;
  return db.prepare(`
    SELECT * FROM team_members
    WHERE lower(skills) LIKE ?
       OR lower(role) LIKE ?
       OR lower(bio_notes) LIKE ?
       OR lower(extra_info) LIKE ?
    ORDER BY name ASC
  `).all(pattern, pattern, pattern, pattern);
}

/** Check if a member JID is already registered in the directory. */
export function isMemberRegistered(jid) {
  if (!jid) return false;
  const row = db.prepare('SELECT 1 FROM team_members WHERE jid = ? LIMIT 1').get(jid);
  return !!row;
}

// ─── Group-Scoping Helper ────────────────────────────────────────────────────

/**
 * Normalizes a chat JID for group-scoped tables.
 * Only group JIDs (`@g.us`) isolate shared squad data; DMs return '' (global view).
 */
function normalizeGroupScope(group_jid) {
  return group_jid && String(group_jid).endsWith('@g.us') ? String(group_jid) : '';
}

// ─── tasks ────────────────────────────────────────────────────────────────────

/** Create a new task. */
export function createTask({ title, description, assigned_to_jid, assigned_to_name, project_name, due_date, group_jid = '' }) {
  const now = getNow();
  const scope = normalizeGroupScope(group_jid);
  const safeJid = assigned_to_jid && isMemberRegistered(assigned_to_jid) ? assigned_to_jid : null;
  const info = db.prepare(`
    INSERT INTO tasks (group_jid, title, description, assigned_to_jid, assigned_to_name, project_name, due_date, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    scope,
    title,
    description || '',
    safeJid,
    assigned_to_name || '',
    project_name || '',
    due_date || '',
    now
  );
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid);
}

/** Update a task's status. Sets completed_at when marking done. */
export function updateTaskStatus(task_id, status) {
  const now = getNow();
  if (status === 'done') {
    db.prepare('UPDATE tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?').run(status, now, now, task_id);
  } else {
    db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, now, task_id);
  }
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(task_id);
}

/** Reassign a task to another team member. */
export function reassignTask(task_id, { assigned_to_jid, assigned_to_name }) {
  const safeJid = assigned_to_jid && isMemberRegistered(assigned_to_jid) ? assigned_to_jid : null;
  db.prepare(`
    UPDATE tasks SET
      assigned_to_jid = ?,
      assigned_to_name = ?
    WHERE id = ?
  `).run(safeJid, assigned_to_name || '', task_id);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(task_id);
}

/** Delete a task by ID. */
export function deleteTask(task_id) {
  const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task_id);
  if (!existing) return null;
  db.prepare('DELETE FROM tasks WHERE id = ?').run(task_id);
  return existing;
}

/** List tasks with optional filters. */
export function listTasks({ assigned_to_jid, status, project_name, group_jid } = {}) {
  const scope = normalizeGroupScope(group_jid);
  let query = 'SELECT * FROM tasks WHERE 1=1';
  const params = [];
  if (scope)           { query += " AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)"; params.push(scope); }
  if (assigned_to_jid) { query += ' AND assigned_to_jid = ?'; params.push(assigned_to_jid); }
  if (status)          { query += ' AND status = ?';          params.push(status); }
  if (project_name)    { query += ' AND lower(project_name) LIKE ?'; params.push(`%${project_name.toLowerCase()}%`); }
  query += ' ORDER BY created_at DESC';
  return db.prepare(query).all(...params);
}

/** Get all open tasks (todo / in_progress / blocked), optionally scoped to a group. */
export function getOpenTasks(group_jid = '') {
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM tasks
      WHERE status IN ('todo','in_progress','blocked')
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY due_date ASC, created_at ASC
    `).all(scope);
  }
  return db.prepare(`
    SELECT * FROM tasks WHERE status IN ('todo','in_progress','blocked') ORDER BY due_date ASC, created_at ASC
  `).all();
}

/** Get tasks due within the next N hours, filtering by notification flag. */
export function getTasksDueSoon(withinHours = 24, flagField = 'notified_24h', group_jid = '') {
  const safeFlag = flagField === 'notified_24h' ? 'notified_24h' : 'notified_24h';
  const now = getNow();
  const future = getRelativeTime(withinHours);
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM tasks
      WHERE status NOT IN ('done')
        AND due_date != ''
        AND datetime(due_date) <= datetime(?)
        AND datetime(due_date) > datetime(?)
        AND ${safeFlag} = 0
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY datetime(due_date) ASC
    `).all(future, now, scope);
  }
  return db.prepare(`
    SELECT * FROM tasks
    WHERE status NOT IN ('done')
      AND due_date != ''
      AND datetime(due_date) <= datetime(?)
      AND datetime(due_date) > datetime(?)
      AND ${safeFlag} = 0
    ORDER BY datetime(due_date) ASC
  `).all(future, now);
}

/** Mark a task's notification flag. */
export function markTaskNotified(id, flagField = 'notified_24h') {
  const safeFlag = flagField === 'notified_24h' ? 'notified_24h' : 'notified_24h';
  db.prepare(`UPDATE tasks SET ${safeFlag} = 1 WHERE id = ?`).run(id);
}

/** Get tasks that have reached or passed their due date and haven't received a due notification yet. */
export function getTasksDueNow() {
  const now = getNow();
  return db.prepare(`
    SELECT * FROM tasks
    WHERE status NOT IN ('done')
      AND due_date != ''
      AND datetime(due_date) <= datetime(?)
      AND (notified_due = 0 OR notified_due IS NULL)
    ORDER BY datetime(due_date) ASC
  `).all(now);
}

/** Mark a task as notified for its due time. */
export function markTaskDueNotified(id) {
  db.prepare(`UPDATE tasks SET notified_due = 1 WHERE id = ?`).run(id);
}

// ─── deadlines ────────────────────────────────────────────────────────────────

/** Add a new deadline. */
export function addDeadline({ title, category, due_date, description, group_jid = '' }) {
  const now = getNow();
  const scope = normalizeGroupScope(group_jid);
  const info = db.prepare(`
    INSERT INTO deadlines (group_jid, title, category, due_date, description, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(scope, title, category || 'project', due_date, description || '', now);
  return db.prepare('SELECT * FROM deadlines WHERE id = ?').get(info.lastInsertRowid);
}

/** List deadlines with optional upcoming filter and group scope. */
export function listDeadlines({ upcomingOnly = true, group_jid = '' } = {}) {
  const scope = normalizeGroupScope(group_jid);
  const params = [];
  let query = 'SELECT * FROM deadlines WHERE 1=1';
  if (scope) {
    query += " AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)";
    params.push(scope);
  }
  if (upcomingOnly) {
    query += ' AND datetime(due_date) >= datetime(?)';
    params.push(getNow());
  }
  query += ' ORDER BY datetime(due_date) ASC';
  return db.prepare(query).all(...params);
}

/** Delete a deadline by ID. */
export function deleteDeadline(id) {
  const existing = db.prepare('SELECT * FROM deadlines WHERE id = ?').get(id);
  if (!existing) return null;
  db.prepare('DELETE FROM deadlines WHERE id = ?').run(id);
  return existing;
}

/** Get all upcoming (future) deadlines ordered soonest first. */
export function getUpcomingDeadlines(group_jid = '') {
  return listDeadlines({ upcomingOnly: true, group_jid });
}

/** Get deadlines due within N hours, filtering by notification flag. */
export function getDeadlinesDueSoon(withinHours = 24, flagField = 'notified_24h', group_jid = '') {
  const validFlags = ['notified_24h', 'notified_1h'];
  const safeFlag = validFlags.includes(flagField) ? flagField : 'notified_24h';
  const now = getNow();
  const future = getRelativeTime(withinHours);
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM deadlines
      WHERE datetime(due_date) >= datetime(?)
        AND datetime(due_date) <= datetime(?)
        AND ${safeFlag} = 0
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY datetime(due_date) ASC
    `).all(now, future, scope);
  }
  return db.prepare(`
    SELECT * FROM deadlines
    WHERE datetime(due_date) >= datetime(?)
      AND datetime(due_date) <= datetime(?)
      AND ${safeFlag} = 0
    ORDER BY datetime(due_date) ASC
  `).all(now, future);
}

/** Mark a deadline's notification flag so we don't spam. */
export function markDeadlineNotified(id, flagField = 'notified_24h') {
  const validFlags = ['notified_24h', 'notified_1h'];
  const safeFlag = validFlags.includes(flagField) ? flagField : 'notified_24h';
  db.prepare(`UPDATE deadlines SET ${safeFlag} = 1 WHERE id = ?`).run(id);
}

// ─── project_notes ────────────────────────────────────────────────────────────

/** Save a project note. */
export function saveProjectNote({ project_name, note, added_by, group_jid = '' }) {
  const now = getNow();
  const scope = normalizeGroupScope(group_jid);
  const info = db.prepare(`
    INSERT INTO project_notes (group_jid, project_name, note, added_by, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(scope, project_name, note, added_by || '', now);
  return db.prepare('SELECT * FROM project_notes WHERE id = ?').get(info.lastInsertRowid);
}

/** Get all notes for a project. */
export function getProjectNotes(project_name, group_jid = '') {
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM project_notes
      WHERE lower(project_name) LIKE ?
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY created_at DESC
    `).all(`%${project_name.toLowerCase()}%`, scope);
  }
  return db.prepare(`
    SELECT * FROM project_notes WHERE lower(project_name) LIKE ? ORDER BY created_at DESC
  `).all(`%${project_name.toLowerCase()}%`);
}

/** Search project notes across projects and content. */
export function searchProjectNotes(keyword = '', group_jid = '') {
  const scope = normalizeGroupScope(group_jid);
  if (!keyword || !keyword.trim()) {
    if (scope) {
      return db.prepare(`
        SELECT * FROM project_notes
        WHERE (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
        ORDER BY created_at DESC LIMIT 20
      `).all(scope);
    }
    return db.prepare('SELECT * FROM project_notes ORDER BY created_at DESC LIMIT 20').all();
  }
  const term = `%${keyword.trim().toLowerCase()}%`;
  if (scope) {
    return db.prepare(`
      SELECT * FROM project_notes
      WHERE (lower(project_name) LIKE ? OR lower(note) LIKE ?)
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY created_at DESC
      LIMIT 20
    `).all(term, term, scope);
  }
  return db.prepare(`
    SELECT * FROM project_notes
    WHERE lower(project_name) LIKE ? OR lower(note) LIKE ?
    ORDER BY created_at DESC
    LIMIT 20
  `).all(term, term);
}

// ─── messages ─────────────────────────────────────────────────────────────────

/** Persist a group message. */
export function logMessage({ group_jid, sender_name, sender_jid, content, has_media, msg_id }) {
  const now = getNow();
  db.prepare(`
    INSERT INTO messages (group_jid, sender_name, sender_jid, content, has_media, msg_id, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(group_jid, sender_name || '', sender_jid || '', content || '', has_media ? 1 : 0, msg_id || '', now);
}

/** Retrieve a logged message by its WhatsApp message ID (stanzaId). */
export function getMessageByMsgId(msg_id) {
  if (!msg_id) return null;
  return db.prepare(`
    SELECT * FROM messages
    WHERE msg_id = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(msg_id);
}

/** Retrieve the last N messages for a group. */
export function getRecentMessages(group_jid, limit = 30) {
  return db.prepare(`
    SELECT * FROM messages
    WHERE group_jid = ?
    ORDER BY timestamp DESC
    LIMIT ?
  `).all(group_jid, limit);
}

/** Messages from the last N hours (used by the daily standup). */
export function getMessagesSince(group_jid, hoursAgo = 24) {
  const past = getRelativeTime(-hoursAgo);
  return db.prepare(`
    SELECT * FROM messages
    WHERE group_jid = ?
      AND timestamp >= ?
    ORDER BY timestamp ASC
  `).all(group_jid, past);
}

// ─── daily_summaries ──────────────────────────────────────────────────────────

/**
 * Save a daily brief summary into daily_summaries.
 * Daily summaries are stored permanently (never pruned).
 */
export function saveDailySummary({ date, summary_text, group_jid = '' }) {
  const now = getNow();
  const summaryDate = date || now.slice(0, 10);
  const scope = normalizeGroupScope(group_jid);
  const info = db.prepare(`
    INSERT INTO daily_summaries (group_jid, date, summary_text, created_at)
    VALUES (?, ?, ?, ?)
  `).run(scope, summaryDate, summary_text, now);
  return db.prepare('SELECT * FROM daily_summaries WHERE id = ?').get(info.lastInsertRowid);
}

/** Get a daily summary by date (YYYY-MM-DD). */
export function getDailySummary(date) {
  return db.prepare('SELECT * FROM daily_summaries WHERE date = ? ORDER BY id DESC LIMIT 1').get(date);
}

/** Get recent daily summaries. */
export function getRecentDailySummaries(limit = 14) {
  return db.prepare('SELECT * FROM daily_summaries ORDER BY date DESC, id DESC LIMIT ?').all(limit);
}

// ─── 90-Day Unlimited Recall / Search ─────────────────────────────────────────

/**
 * Search raw messages and daily summaries over the past 90 days.
 * Queries messages (by content, sender_name, timestamp) and daily_summaries (by summary_text, date).
 *
 * @param {object} [options]
 * @param {string} [options.keyword]       - Text to search across chat messages and daily briefs
 * @param {string} [options.sender_name]   - Filter chat messages by sender name
 * @param {number} [options.days_ago_start]- Search window start (days ago, default: 90)
 * @param {number} [options.days_ago_end]  - Search window end (days ago, default: 0)
 */
export function searchChatHistory({ keyword = '', sender_name = '', days_ago_start = 90, days_ago_end = 0 } = {}) {
  const startDays = Math.max(1, Number(days_ago_start) || 90);
  const endDays = Math.max(0, Number(days_ago_end) || 0);
  const actualStartDays = Math.max(startDays, endDays);
  const actualEndDays = Math.min(startDays, endDays);

  const startTime = getRelativeTime(0, -actualStartDays);
  const endTime = getRelativeTime(0, -actualEndDays);
  const startDate = startTime.slice(0, 10);
  const endDate = endTime.slice(0, 10);

  // 1. Search messages within 90-day window
  let messageSql = `
    SELECT id, group_jid, sender_name, sender_jid, content, timestamp
    FROM messages
    WHERE timestamp >= ? AND timestamp <= ?
  `;
  const messageParams = [startTime, endTime];

  if (keyword && keyword.trim()) {
    messageSql += ` AND lower(content) LIKE ?`;
    messageParams.push(`%${keyword.trim().toLowerCase()}%`);
  }

  if (sender_name && sender_name.trim()) {
    messageSql += ` AND lower(sender_name) LIKE ?`;
    messageParams.push(`%${sender_name.trim().toLowerCase()}%`);
  }

  messageSql += ` ORDER BY timestamp DESC LIMIT 50`;
  const messages = db.prepare(messageSql).all(...messageParams);

  // 2. Search daily_summaries
  let summarySql = `
    SELECT id, date, summary_text, created_at
    FROM daily_summaries
    WHERE date >= ? AND date <= ?
  `;
  const summaryParams = [startDate, endDate];

  if (keyword && keyword.trim()) {
    summarySql += ` AND lower(summary_text) LIKE ?`;
    summaryParams.push(`%${keyword.trim().toLowerCase()}%`);
  }

  summarySql += ` ORDER BY date DESC LIMIT 15`;
  const daily_summaries = db.prepare(summarySql).all(...summaryParams);

  return {
    time_window: {
      from: startTime,
      to: endTime,
      days_window: actualStartDays - actualEndDays,
    },
    message_count: messages.length,
    summary_count: daily_summaries.length,
    messages,
    daily_summaries,
  };
}

/**
 * Delete raw chat logs older than specified days (minimum 90 days retention).
 * Weekly cleanup only prunes raw chat logs from messages; team_members, tasks,
 * deadlines, project_notes, and daily_summaries are kept forever.
 */
export function pruneOldMessages(days = 90) {
  const retentionDays = Math.max(90, Number(days) || 90);
  const cutoff = getRelativeTime(0, -retentionDays);
  const info = db.prepare(`
    DELETE FROM messages
    WHERE timestamp < ?
  `).run(cutoff);
  return info.changes;
}

/** Set a task's block reason. */
export function setTaskBlockReason(task_id, reason) {
  const now = getNow();
  db.prepare('UPDATE tasks SET status = ?, block_reason = ?, updated_at = ? WHERE id = ?').run('blocked', reason || '', now, task_id);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(task_id);
}

/** Get all tasks currently overdue (past due_date and not done). */
export function getOverdueTasks(group_jid = '') {
  const now = getNow();
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM tasks
      WHERE status NOT IN ('done')
        AND due_date != ''
        AND datetime(due_date) < datetime(?)
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY datetime(due_date) ASC
    `).all(now, scope);
  }
  return db.prepare(`
    SELECT * FROM tasks
    WHERE status NOT IN ('done')
      AND due_date != ''
      AND datetime(due_date) < datetime(?)
    ORDER BY datetime(due_date) ASC
  `).all(now);
}

/** Get all tasks with 'blocked' status. */
export function getBlockedTasks(group_jid = '') {
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM tasks
      WHERE status = 'blocked'
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY created_at ASC
    `).all(scope);
  }
  return db.prepare(`
    SELECT * FROM tasks WHERE status = 'blocked' ORDER BY created_at ASC
  `).all();
}

/**
 * Resolve a member's canonical record (by JID first, then fallback name/alias).
 * Helps keep task ownership resilient across WhatsApp LID vs phone JIDs.
 */
export function resolveMemberIdentity(jid, fallbackName = '') {
  const byJid = jid ? getMember(jid) : null;
  if (byJid && (byJid.role || byJid.skills || byJid.email || byJid.aliases)) {
    return byJid;
  }
  const byName = fallbackName ? findMemberByName(fallbackName) : null;
  return byJid || byName || null;
}

/**
 * Get all tasks for a specific member JID, sorted by urgency.
 * Matches by JID, canonical member name, aliases, and fallback pushName (LID-safe).
 * Open tasks first (in_progress > blocked > todo), then done.
 */
export function getTasksByMember(jid, name = '', group_jid = '') {
  const scope = normalizeGroupScope(group_jid);
  const member = resolveMemberIdentity(jid, name);

  const candidateNames = new Set();
  if (name && name.trim()) candidateNames.add(name.trim().toLowerCase());
  if (member?.name && member.name.trim()) candidateNames.add(member.name.trim().toLowerCase());
  if (member?.aliases) {
    for (const alias of member.aliases.split(',')) {
      const clean = alias.trim().toLowerCase();
      if (clean) candidateNames.add(clean);
    }
  }

  const jids = new Set();
  if (jid) jids.add(jid);
  if (member?.jid) jids.add(member.jid);

  const conditions = [];
  const params = [];

  for (const j of jids) {
    conditions.push('assigned_to_jid = ?');
    params.push(j);
  }
  for (const n of candidateNames) {
    conditions.push("(assigned_to_name != '' AND LOWER(assigned_to_name) = ?)");
    params.push(n);
  }

  if (conditions.length === 0) return [];

  let sql = `SELECT * FROM tasks WHERE (${conditions.join(' OR ')})`;
  if (scope) {
    sql += " AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)";
    params.push(scope);
  }
  sql += `
    ORDER BY
      CASE status
        WHEN 'in_progress' THEN 1
        WHEN 'blocked'     THEN 2
        WHEN 'todo'        THEN 3
        WHEN 'done'        THEN 4
        ELSE 5
      END,
      CASE WHEN due_date = '' THEN 1 ELSE 0 END,
      datetime(due_date) ASC
  `;
  return db.prepare(sql).all(...params);
}

/**
 * Get member activity stats (message count + last active) for the last N days.
 * Used by accountability watchdog and velocity report.
 */
export function getMemberActivityStats(days = 7, group_jid = '') {
  const cutoff = getRelativeTime(0, -days);
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT sender_jid, sender_name,
             COUNT(*) as message_count,
             MAX(timestamp) as last_active
      FROM messages
      WHERE timestamp >= ? AND group_jid = ?
      GROUP BY sender_jid
      ORDER BY message_count DESC
    `).all(cutoff, scope);
  }
  return db.prepare(`
    SELECT sender_jid, sender_name,
           COUNT(*) as message_count,
           MAX(timestamp) as last_active
    FROM messages
    WHERE timestamp >= ?
    GROUP BY sender_jid
    ORDER BY message_count DESC
  `).all(cutoff);
}

/**
 * Get team members who have open tasks but haven't sent a message
 * in the last `inactiveDays` days. Used by accountability watchdog.
 */
export function getInactiveMembersWithTasks(inactiveDays = 2, group_jid = '') {
  const cutoff = getRelativeTime(0, -inactiveDays);
  const scope = normalizeGroupScope(group_jid);
  const assignees = scope
    ? db.prepare(`
        SELECT DISTINCT assigned_to_jid, assigned_to_name
        FROM tasks
        WHERE status NOT IN ('done')
          AND assigned_to_jid != ''
          AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      `).all(scope)
    : db.prepare(`
        SELECT DISTINCT assigned_to_jid, assigned_to_name
        FROM tasks
        WHERE status NOT IN ('done') AND assigned_to_jid != ''
      `).all();

  const inactive = [];
  for (const member of assignees) {
    const lastMsg = scope
      ? db.prepare(`
          SELECT timestamp FROM messages
          WHERE sender_jid = ? AND group_jid = ?
          ORDER BY timestamp DESC LIMIT 1
        `).get(member.assigned_to_jid, scope)
      : db.prepare(`
          SELECT timestamp FROM messages
          WHERE sender_jid = ?
          ORDER BY timestamp DESC LIMIT 1
        `).get(member.assigned_to_jid);

    const isInactive = !lastMsg || lastMsg.timestamp < cutoff;
    if (isInactive) {
      const tasks = scope
        ? db.prepare(`
            SELECT * FROM tasks
            WHERE assigned_to_jid = ?
              AND status NOT IN ('done')
              AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
          `).all(member.assigned_to_jid, scope)
        : db.prepare(`
            SELECT * FROM tasks
            WHERE assigned_to_jid = ? AND status NOT IN ('done')
          `).all(member.assigned_to_jid);
      inactive.push({
        jid: member.assigned_to_jid,
        name: member.assigned_to_name,
        tasks,
        lastActive: lastMsg?.timestamp || null,
      });
    }
  }
  return inactive;
}

/** Mark an overdue task as nudged (sets notified_overdue_at to now). */
export function markTaskOverdueNotified(task_id) {
  const now = getNow();
  db.prepare('UPDATE tasks SET notified_overdue_at = ? WHERE id = ?').run(now, task_id);
}

/**
 * Get tasks that are overdue and haven't been nudged in the last 24h.
 * Used by the accountability watchdog.
 */
export function getUnnotifiedOverdueTasks(group_jid = '') {
  const now = getNow();
  const cutoff24h = getRelativeTime(-24);
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM tasks
      WHERE status NOT IN ('done')
        AND due_date != ''
        AND datetime(due_date) < datetime(?)
        AND (notified_overdue_at = '' OR notified_overdue_at IS NULL OR datetime(notified_overdue_at) < datetime(?))
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY datetime(due_date) ASC
    `).all(now, cutoff24h, scope);
  }
  return db.prepare(`
    SELECT * FROM tasks
    WHERE status NOT IN ('done')
      AND due_date != ''
      AND datetime(due_date) < datetime(?)
      AND (notified_overdue_at = '' OR notified_overdue_at IS NULL OR datetime(notified_overdue_at) < datetime(?))
    ORDER BY datetime(due_date) ASC
  `).all(now, cutoff24h);
}

/** Get tasks completed within the last N days (uses completed_at). */
export function getCompletedTasksInRange(days = 7, group_jid = '') {
  const cutoff = getRelativeTime(0, -days);
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM tasks
      WHERE status = 'done'
        AND completed_at != ''
        AND datetime(completed_at) >= datetime(?)
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY datetime(completed_at) DESC
    `).all(cutoff, scope);
  }
  return db.prepare(`
    SELECT * FROM tasks
    WHERE status = 'done'
      AND completed_at != ''
      AND datetime(completed_at) >= datetime(?)
    ORDER BY datetime(completed_at) DESC
  `).all(cutoff);
}

/** Get tasks created within the last N days. */
export function getCreatedTasksInRange(days = 7, group_jid = '') {
  const cutoff = getRelativeTime(0, -days);
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM tasks
      WHERE datetime(created_at) >= datetime(?)
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY datetime(created_at) DESC
    `).all(cutoff, scope);
  }
  return db.prepare(`
    SELECT * FROM tasks
    WHERE datetime(created_at) >= datetime(?)
    ORDER BY datetime(created_at) DESC
  `).all(cutoff);
}

// ─── Reminders ────────────────────────────────────────────────────────────────

/**
 * Create a new one-shot reminder.
 */
export function createReminder({ user_jid, user_name, target_jid, reminder_text, due_time }) {
  const now = getNow();
  const info = db.prepare(`
    INSERT INTO reminders (user_jid, user_name, target_jid, reminder_text, due_time, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(user_jid, user_name || '', target_jid || user_jid, reminder_text, due_time, now);
  logAudit({
    action: 'CREATE',
    entity_type: 'reminder',
    entity_id: String(info.lastInsertRowid),
    details: `${reminder_text} (due: ${due_time})`,
    performed_by: user_name || user_jid,
  });
  return db.prepare('SELECT * FROM reminders WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * Get all un-sent reminders that have reached their due time.
 */
export function getDueReminders() {
  const now = getNow();
  return db.prepare(`
    SELECT * FROM reminders
    WHERE is_sent = 0
      AND datetime(due_time) <= datetime(?)
    ORDER BY datetime(due_time) ASC
  `).all(now);
}

/**
 * Mark a reminder as sent.
 */
export function markReminderSent(id) {
  db.prepare('UPDATE reminders SET is_sent = 1 WHERE id = ?').run(id);
}

/**
 * List pending reminders for a user.
 */
export function listUserReminders(user_jid) {
  const now = getNow();
  return db.prepare(`
    SELECT * FROM reminders
    WHERE user_jid = ?
      AND is_sent = 0
      AND datetime(due_time) >= datetime(?)
    ORDER BY datetime(due_time) ASC
  `).all(user_jid, now);
}

// ─── Code Snippets ────────────────────────────────────────────────────────────

/**
 * Save a code snippet with title, language, code, and optional description.
 */
export function saveCodeSnippet({ title, language = 'javascript', code, description = '', added_by = '', group_jid = '' }) {
  const now = getNow();
  const scope = normalizeGroupScope(group_jid);
  const info = db.prepare(`
    INSERT INTO code_snippets (group_jid, title, language, code, description, added_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(scope, title, language, code, description, added_by, now);
  logAudit({
    action: 'SAVE',
    entity_type: 'snippet',
    entity_id: String(info.lastInsertRowid),
    details: `${title} [${language}]`,
    performed_by: added_by,
    group_jid: scope,
  });
  return db.prepare('SELECT * FROM code_snippets WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * Search code snippets by title, description, or language.
 */
export function searchCodeSnippets(keyword = '', group_jid = '') {
  const scope = normalizeGroupScope(group_jid);
  if (!keyword || !keyword.trim()) {
    if (scope) {
      return db.prepare(`
        SELECT * FROM code_snippets
        WHERE (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
        ORDER BY created_at DESC LIMIT 10
      `).all(scope);
    }
    return db.prepare('SELECT * FROM code_snippets ORDER BY created_at DESC LIMIT 10').all();
  }
  const term = `%${keyword.trim().toLowerCase()}%`;
  if (scope) {
    return db.prepare(`
      SELECT * FROM code_snippets
      WHERE (lower(title) LIKE ? OR lower(description) LIKE ? OR lower(language) LIKE ?)
        AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY created_at DESC
      LIMIT 10
    `).all(term, term, term, scope);
  }
  return db.prepare(`
    SELECT * FROM code_snippets
    WHERE lower(title) LIKE ?
       OR lower(description) LIKE ?
       OR lower(language) LIKE ?
    ORDER BY created_at DESC
    LIMIT 10
  `).all(term, term, term);
}

/**
 * Get a specific snippet by ID.
 */
export function getCodeSnippetById(id) {
  return db.prepare('SELECT * FROM code_snippets WHERE id = ?').get(id);
}

// ─── Audit Log ────────────────────────────────────────────────────────────────

/**
 * Append an entry to the audit log.
 */
export function logAudit({ action, entity_type, entity_id = '', details = '', performed_by = '', group_jid = '' }) {
  try {
    const now = getNow();
    const scope = normalizeGroupScope(group_jid);
    db.prepare(`
      INSERT INTO audit_log (group_jid, action, entity_type, entity_id, details, performed_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(scope, action, entity_type, String(entity_id), details, performed_by, now);
  } catch (err) {
    console.error('[DB] Failed to write audit log:', err.message);
  }
}

/**
 * Get the latest N audit log entries, optionally scoped to a group.
 */
export function getRecentAuditLogs(limit = 20, group_jid = '') {
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    return db.prepare(`
      SELECT * FROM audit_log
      WHERE (group_jid = ? OR group_jid = '' OR group_jid IS NULL)
      ORDER BY id DESC
      LIMIT ?
    `).all(scope, limit);
  }
  return db.prepare(`
    SELECT * FROM audit_log
    ORDER BY id DESC
    LIMIT ?
  `).all(limit);
}

// ─── Rolling Multi-Turn Conversation Memory ───────────────────────────────────

/**
 * Save a conversation turn (user input or assistant reply).
 */
export function saveConversationTurn(chat_jid, sender_jid, role, content) {
  try {
    const now = getNow();
    db.prepare(`
      INSERT INTO conversation_history (chat_jid, sender_jid, role, content, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(chat_jid, sender_jid || '', role, content, now);

    // Keep history bounded to last 20 turns per chat to avoid infinite DB growth
    db.prepare(`
      DELETE FROM conversation_history
      WHERE id IN (
        SELECT id FROM conversation_history
        WHERE chat_jid = ?
        ORDER BY id DESC
        LIMIT -1 OFFSET 20
      )
    `).run(chat_jid);
  } catch (err) {
    console.error('[DB] Failed to save conversation turn:', err.message);
  }
}

/**
 * Get recent conversation turns for a chat (ascending order for prompting).
 */
export function getRecentConversationHistory(chat_jid, limit = 8) {
  const rows = db.prepare(`
    SELECT role, content, sender_jid, created_at
    FROM conversation_history
    WHERE chat_jid = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(chat_jid, limit);
  return rows.reverse();
}

// ─── Authorized Chats (Dynamic Registration & Activation) ─────────────────────

/**
 * Register or re-activate a group or DM in the database.
 */
export function authorizeChat({ jid, name = '', chat_type = 'group', added_by = '' }) {
  const now = getNow();
  db.prepare(`
    INSERT INTO authorized_chats (jid, name, chat_type, status, added_by, created_at)
    VALUES (?, ?, ?, 'active', ?, ?)
    ON CONFLICT(jid) DO UPDATE SET
      name = COALESCE(NULLIF(excluded.name, ''), authorized_chats.name),
      status = 'active'
  `).run(jid, name || '', chat_type, added_by || '', now);

  logAudit({
    action: 'AUTHORIZE',
    entity_type: chat_type,
    entity_id: jid,
    details: `Authorized ${chat_type} "${name || jid}"`,
    performed_by: added_by || 'system',
  });

  return db.prepare('SELECT * FROM authorized_chats WHERE jid = ?').get(jid);
}

/**
 * Deauthorize or pause a chat.
 */
export function deauthorizeChat(jid) {
  db.prepare("UPDATE authorized_chats SET status = 'paused' WHERE jid = ?").run(jid);
  logAudit({
    action: 'DEAUTHORIZE',
    entity_type: 'chat',
    entity_id: jid,
    details: 'Paused / deauthorized chat',
    performed_by: 'system',
  });
}

/**
 * Check if a chat (group or DM) is authorized to use the bot.
 */
export function isChatAuthorized(jid) {
  if (!jid) return false;
  // 1. Env configured groups
  const envGroups = (process.env.ALLOWED_GROUP_JID || '')
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);
  if (envGroups.includes(jid)) return true;

  // 2. Env configured admins
  const envAdmins = (process.env.ADMIN_JIDS || '')
    .split(',')
    .map((j) => j.trim())
    .filter(Boolean);
  const senderNum = jid.split('@')[0];
  if (envAdmins.some((a) => a === jid || a === senderNum || `${a}@s.whatsapp.net` === jid)) {
    return true;
  }

  // 3. Database registered chats (active or paused)
  const row = db.prepare("SELECT 1 FROM authorized_chats WHERE jid = ? LIMIT 1").get(jid);
  if (row) return true;

  // 4. Any registered team member is authorized for 1-on-1 DM
  if (isMemberRegistered(jid)) return true;

  return false;
}

/**
 * Get all authorized group JIDs (combining .env and SQLite database).
 */
export function getAllAuthorizedGroupJids() {
  const envGroups = (process.env.ALLOWED_GROUP_JID || '')
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);

  const dbRows = db.prepare(`
    SELECT jid FROM authorized_chats
    WHERE chat_type = 'group' AND status = 'active'
  `).all();

  const dbGroups = dbRows.map((r) => r.jid);
  return [...new Set([...envGroups, ...dbGroups])];
}

/**
 * Get all authorized chats.
 */
export function getAllAuthorizedChats() {
  return db.prepare("SELECT * FROM authorized_chats WHERE status = 'active' ORDER BY created_at DESC").all();
}

// ─── Bot Pause / Resume ───────────────────────────────────────────────────────

/**
 * Pause the bot in a specific chat (sets status = 'paused').
 * While paused, the bot ignores all messages except /resume.
 */
export function pauseChat(jid, name = '', chatType = 'group') {
  if (!jid) return;
  const existing = db.prepare('SELECT jid FROM authorized_chats WHERE jid = ?').get(jid);
  if (existing) {
    db.prepare(`UPDATE authorized_chats SET status = 'paused' WHERE jid = ?`).run(jid);
  } else {
    db.prepare(`
      INSERT INTO authorized_chats (jid, name, chat_type, status, chime_mode, created_at)
      VALUES (?, ?, ?, 'paused', 'normal', datetime('now'))
    `).run(jid, name || (jid.endsWith('@g.us') ? 'Group Chat' : 'DM'), jid.endsWith('@g.us') ? 'group' : 'dm');
  }
}

/**
 * Resume the bot in a specific chat (sets status = 'active').
 */
export function resumeChat(jid) {
  if (!jid) return;
  const existing = db.prepare('SELECT jid FROM authorized_chats WHERE jid = ?').get(jid);
  if (existing) {
    db.prepare(`UPDATE authorized_chats SET status = 'active' WHERE jid = ?`).run(jid);
  } else {
    db.prepare(`
      INSERT INTO authorized_chats (jid, name, chat_type, status, chime_mode, created_at)
      VALUES (?, ?, ?, 'active', 'normal', datetime('now'))
    `).run(jid, jid.endsWith('@g.us') ? 'Group Chat' : 'DM', jid.endsWith('@g.us') ? 'group' : 'dm');
  }
}

/**
 * Returns true if the chat is currently paused.
 */
export function isChatPaused(jid) {
  if (!jid) return false;
  const row = db.prepare(`SELECT status FROM authorized_chats WHERE jid = ?`).get(jid);
  return row?.status === 'paused';
}

// ─── Project Forget (selective memory wipe) ───────────────────────────────────

/**
 * Delete all data associated with a project name from tasks, deadlines, notes, and resources.
 * Scoped to group_jid when invoked from a group chat.
 * Returns counts of deleted records per table.
 */
export function forgetProject(projectName, group_jid = '') {
  const like = `%${projectName.trim()}%`;
  const scope = normalizeGroupScope(group_jid);
  if (scope) {
    const tasks = db.prepare(`DELETE FROM tasks WHERE lower(project_name) LIKE lower(?) AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)`).run(like, scope);
    const deadlines = db.prepare(`DELETE FROM deadlines WHERE (lower(title) LIKE lower(?) OR lower(description) LIKE lower(?)) AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)`).run(like, like, scope);
    const notes = db.prepare(`DELETE FROM project_notes WHERE lower(project_name) LIKE lower(?) AND (group_jid = ? OR group_jid = '' OR group_jid IS NULL)`).run(like, scope);
    const resources = db.prepare(`DELETE FROM resources WHERE (lower(title) LIKE lower(?) OR lower(url) LIKE lower(?)) AND group_jid = ?`).run(like, like, scope);
    return {
      tasks: tasks.changes,
      deadlines: deadlines.changes,
      notes: notes.changes,
      resources: resources.changes,
    };
  }
  const tasks    = db.prepare(`DELETE FROM tasks WHERE lower(project_name) LIKE lower(?)`).run(like);
  const deadlines = db.prepare(`DELETE FROM deadlines WHERE lower(title) LIKE lower(?) OR lower(description) LIKE lower(?)`).run(like, like);
  const notes    = db.prepare(`DELETE FROM project_notes WHERE lower(project_name) LIKE lower(?)`).run(like);
  const resources = db.prepare(`DELETE FROM resources WHERE lower(title) LIKE lower(?) OR lower(url) LIKE lower(?)`).run(like, like);
  return {
    tasks: tasks.changes,
    deadlines: deadlines.changes,
    notes: notes.changes,
    resources: resources.changes,
  };
}

// ─── Group Chime Mode (Sprint, Normal, Quiet) ────────────────────────────────

/**
 * Set the chime mode for a chat ('sprint', 'normal', 'quiet').
 */
export function setChatChimeMode(jid, mode = 'normal') {
  const validModes = ['sprint', 'normal', 'quiet'];
  const cleanMode = validModes.includes(mode?.toLowerCase()) ? mode.toLowerCase() : 'normal';
  db.prepare(`
    UPDATE authorized_chats
    SET chime_mode = ?
    WHERE jid = ?
  `).run(cleanMode, jid);
  return cleanMode;
}

/**
 * Get the chime mode for a chat. Defaults to 'normal'.
 */
export function getChatChimeMode(jid) {
  if (!jid) return 'normal';
  const row = db.prepare(`SELECT chime_mode FROM authorized_chats WHERE jid = ?`).get(jid);
  return row?.chime_mode || 'normal';
}

// ─── Resource & Link Vault ───────────────────────────────────────────────────

/**
 * Save or update a project resource link (Figma, GitHub, Live Deploy, Docs, etc.).
 */
export function saveResource({ group_jid, url, title = '', category = 'general', added_by = '', sender_jid = '' }) {
  if (!url) return null;
  const cleanUrl = url.trim();
  const existing = db.prepare('SELECT id FROM resources WHERE group_jid = ? AND url = ?').get(group_jid, cleanUrl);

  if (existing) {
    db.prepare(`
      UPDATE resources
      SET title = COALESCE(NULLIF(?, ''), title),
          category = COALESCE(NULLIF(?, ''), category),
          added_by = COALESCE(NULLIF(?, ''), added_by),
          created_at = datetime('now')
      WHERE id = ?
    `).run(title, category, added_by, existing.id);
    return db.prepare('SELECT * FROM resources WHERE id = ?').get(existing.id);
  }

  const info = db.prepare(`
    INSERT INTO resources (group_jid, url, title, category, added_by, sender_jid, created_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(group_jid, cleanUrl, title, category, added_by, sender_jid);

  logAudit({
    action: 'SAVE',
    entity_type: 'resource',
    entity_id: info.lastInsertRowid,
    details: `Added ${category} resource: ${cleanUrl} (${title})`,
    performed_by: added_by || sender_jid || 'system',
  });

  return db.prepare('SELECT * FROM resources WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * List resources with optional category filter or keyword search.
 */
export function listResources(group_jid, { category = '', search = '', limit = 30 } = {}) {
  let query = 'SELECT * FROM resources WHERE group_jid = ?';
  const params = [group_jid];

  if (category) {
    query += ' AND category = ?';
    params.push(category);
  }

  if (search) {
    query += ' AND (title LIKE ? OR url LIKE ? OR added_by LIKE ?)';
    const term = `%${search}%`;
    params.push(term, term, term);
  }

  query += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);

  return db.prepare(query).all(...params);
}

/**
 * Delete a resource by ID.
 */
export function deleteResource(id) {
  const row = db.prepare('SELECT * FROM resources WHERE id = ?').get(id);
  if (!row) return false;
  db.prepare('DELETE FROM resources WHERE id = ?').run(id);
  return true;
}

// ─── Poll Vote & Reaction Tracking ────────────────────────────────────────────

/**
 * Record a newly created poll (either created by D or received in chat)
 * along with its encryption secret so D can vote in it later.
 */
export function recordPollCreated({
  group_jid,
  poll_msg_id,
  question,
  options = [],
  poll_type = 'general',
  creator_jid = '',
  from_me = false,
  message_secret = '',
  selectable_count = 1,
}) {
  if (!poll_msg_id || !group_jid) return null;
  const now = getNow();
  const secretBase64 = Buffer.isBuffer(message_secret) || message_secret instanceof Uint8Array
    ? Buffer.from(message_secret).toString('base64')
    : String(message_secret || '');

  db.prepare(`
    INSERT INTO poll_events (
      group_jid, poll_msg_id, question, options_json, poll_type,
      creator_jid, from_me, message_secret, selectable_count, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(poll_msg_id) DO UPDATE SET
      question = COALESCE(NULLIF(excluded.question, ''), poll_events.question),
      options_json = CASE WHEN excluded.options_json != '[]' THEN excluded.options_json ELSE poll_events.options_json END,
      poll_type = COALESCE(NULLIF(excluded.poll_type, ''), poll_events.poll_type),
      creator_jid = COALESCE(NULLIF(excluded.creator_jid, ''), poll_events.creator_jid),
      from_me = COALESCE(excluded.from_me, poll_events.from_me),
      message_secret = COALESCE(NULLIF(excluded.message_secret, ''), poll_events.message_secret),
      selectable_count = COALESCE(excluded.selectable_count, poll_events.selectable_count)
  `).run(
    group_jid,
    poll_msg_id,
    question || '',
    JSON.stringify(options),
    poll_type,
    creator_jid || '',
    from_me ? 1 : 0,
    secretBase64,
    selectable_count || 1,
    now
  );
  return db.prepare('SELECT * FROM poll_events WHERE poll_msg_id = ?').get(poll_msg_id);
}

/** Look up a tracked poll by its WhatsApp message ID. */
export function getPollByMsgId(poll_msg_id) {
  if (!poll_msg_id) return null;
  return db.prepare('SELECT * FROM poll_events WHERE poll_msg_id = ?').get(poll_msg_id);
}

/** Get the most recent tracked poll in a group chat. */
export function getLatestPoll(group_jid) {
  if (!group_jid) return null;
  return db.prepare(`
    SELECT * FROM poll_events
    WHERE group_jid = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(group_jid);
}

/**
 * Upsert a member's vote on a tracked poll.
 */
export function recordPollVote({ group_jid, poll_msg_id, voter_jid, voter_name = '', selected_options = '' }) {
  if (!poll_msg_id || !voter_jid) return null;
  const now = getNow();
  const optionsText = Array.isArray(selected_options) ? selected_options.join(', ') : String(selected_options || '');
  db.prepare(`
    INSERT INTO poll_votes (group_jid, poll_msg_id, voter_jid, voter_name, selected_options, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(poll_msg_id, voter_jid) DO UPDATE SET
      voter_name = COALESCE(NULLIF(excluded.voter_name, ''), poll_votes.voter_name),
      selected_options = excluded.selected_options,
      updated_at = excluded.updated_at
  `).run(group_jid || '', poll_msg_id, voter_jid, voter_name, optionsText, now);
  return db.prepare('SELECT * FROM poll_votes WHERE poll_msg_id = ? AND voter_jid = ?').get(poll_msg_id, voter_jid);
}

/**
 * Summarize recent squad vibe check polls for a group (used in Friday retro).
 */
export function getRecentVibeSummary(group_jid, days = 7) {
  const cutoff = getRelativeTime(0, -days);
  const polls = db.prepare(`
    SELECT * FROM poll_events
    WHERE group_jid = ?
      AND poll_type = 'vibe'
      AND datetime(created_at) >= datetime(?)
    ORDER BY created_at DESC
    LIMIT 3
  `).all(group_jid, cutoff);

  if (!polls.length) return null;

  const latest = polls[0];
  const votes = db.prepare(`
    SELECT voter_jid, voter_name, selected_options, updated_at
    FROM poll_votes
    WHERE poll_msg_id = ?
  `).all(latest.poll_msg_id);

  return {
    poll_msg_id: latest.poll_msg_id,
    question: latest.question,
    created_at: latest.created_at,
    total_voters: votes.length,
    voters: votes,
  };
}

/**
 * Record an emoji reaction to a message.
 */
export function recordReaction({ group_jid, target_msg_id, sender_jid, sender_name = '', emoji = '' }) {
  if (!group_jid || !target_msg_id) return null;
  const now = getNow();
  const info = db.prepare(`
    INSERT INTO reactions_log (group_jid, target_msg_id, sender_jid, sender_name, emoji, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(group_jid, target_msg_id, sender_jid || '', sender_name || '', emoji || '', now);
  return db.prepare('SELECT * FROM reactions_log WHERE id = ?').get(info.lastInsertRowid);
}

// ─── Scheduled Calls ──────────────────────────────────────────────────────────

/**
 * Create a scheduled voice or video call.
 */
export function createScheduledCall({
  group_jid,
  title,
  call_type = 'voice',
  scheduled_time,
  scheduled_ts_ms = 0,
  description = '',
  meeting_link = '',
  created_by_jid = '',
  created_by_name = '',
}) {
  const now = getNow();
  const cleanType = String(call_type).toLowerCase() === 'video' ? 'video' : 'voice';
  const tsMs = Number(scheduled_ts_ms) || new Date(scheduled_time).getTime() || Date.now() + 30 * 60 * 1000;

  const info = db.prepare(`
    INSERT INTO scheduled_calls (
      group_jid, title, call_type, scheduled_time, scheduled_ts_ms,
      description, meeting_link, created_by_jid, created_by_name, status, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?)
  `).run(
    group_jid || '',
    title || 'Squad Call',
    cleanType,
    scheduled_time,
    tsMs,
    description || '',
    meeting_link || '',
    created_by_jid || '',
    created_by_name || '',
    now
  );

  logAudit({
    action: 'SCHEDULE_CALL',
    entity_type: 'call',
    entity_id: String(info.lastInsertRowid),
    details: `${title} [${cleanType}] @ ${scheduled_time}`,
    performed_by: created_by_name || created_by_jid,
    group_jid: group_jid || '',
  });

  return db.prepare('SELECT * FROM scheduled_calls WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * List scheduled calls for a chat (or all chats if group_jid is omitted).
 */
export function listScheduledCalls(group_jid = '', { upcomingOnly = true } = {}) {
  const params = [];
  let sql = `SELECT * FROM scheduled_calls WHERE status = 'scheduled'`;
  if (group_jid) {
    sql += ' AND group_jid = ?';
    params.push(group_jid);
  }
  if (upcomingOnly) {
    sql += ' AND datetime(scheduled_time) >= datetime(?)';
    params.push(getRelativeTime(-1)); // keep calls from the last hour visible briefly
  }
  sql += ' ORDER BY datetime(scheduled_time) ASC';
  return db.prepare(sql).all(...params);
}

/**
 * Cancel a scheduled call by ID.
 */
export function cancelScheduledCall(id, group_jid = '') {
  const existing = db.prepare('SELECT * FROM scheduled_calls WHERE id = ?').get(id);
  if (!existing) return null;
  if (group_jid && group_jid.endsWith('@g.us') && existing.group_jid && existing.group_jid !== group_jid) {
    return null;
  }
  db.prepare(`UPDATE scheduled_calls SET status = 'cancelled' WHERE id = ?`).run(id);
  return db.prepare('SELECT * FROM scheduled_calls WHERE id = ?').get(id);
}

/**
 * Get scheduled calls starting within the next 15 minutes that haven't sent a 15m heads-up.
 */
export function getCallsDueFor15MinAlert() {
  const now = getNow();
  const in15m = getRelativeTime(0.25); // 15 minutes = 0.25 hours
  return db.prepare(`
    SELECT * FROM scheduled_calls
    WHERE status = 'scheduled'
      AND notified_15m = 0
      AND notified_start = 0
      AND datetime(scheduled_time) > datetime(?)
      AND datetime(scheduled_time) <= datetime(?)
    ORDER BY datetime(scheduled_time) ASC
  `).all(now, in15m);
}

export function markCall15MinNotified(id) {
  db.prepare('UPDATE scheduled_calls SET notified_15m = 1 WHERE id = ?').run(id);
}

/**
 * Get scheduled calls whose start time has arrived and haven't fired a start alert yet.
 */
export function getCallsDueToStartNow() {
  const now = getNow();
  return db.prepare(`
    SELECT * FROM scheduled_calls
    WHERE status = 'scheduled'
      AND notified_start = 0
      AND datetime(scheduled_time) <= datetime(?)
    ORDER BY datetime(scheduled_time) ASC
  `).all(now);
}

export function markCallStarted(id) {
  db.prepare(`UPDATE scheduled_calls SET notified_start = 1, status = 'completed' WHERE id = ?`).run(id);
}

export function updateScheduledCallLink(id, meeting_link) {
  if (!id || !meeting_link) return;
  db.prepare(`UPDATE scheduled_calls SET meeting_link = ? WHERE id = ?`).run(meeting_link, id);
}

export default db;
