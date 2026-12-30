// test/smoke.mjs
// ─────────────────────────────────────────────────────────────────────────────
//  Zero-dependency smoke tests using Node's built-in test runner (`node --test`).
//  Verifies DB migrations/indexes, group isolation, LID-safe task ownership,
//  poll/reaction tracking, webhook HMAC verification, and message parsers.
// ─────────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { decryptPollVote } from '@whiskeysockets/baileys';

import db, {
  upsertMember,
  resolveMemberIdentity,
  createTask,
  getOpenTasks,
  getTasksByMember,
  deleteTask,
  addDeadline,
  listDeadlines,
  deleteDeadline,
  saveProjectNote,
  searchProjectNotes,
  saveCodeSnippet,
  searchCodeSnippets,
  recordPollCreated,
  getPollByMsgId,
  getLatestPoll,
  recordPollVote,
  getRecentVibeSummary,
  recordReaction,
  createScheduledCall,
  listScheduledCalls,
  cancelScheduledCall,
} from '../src/db.js';
import { verifyHmacSignature } from '../src/server.js';
import { encryptPollVote } from '../src/whatsapp.js';
import { buildPdfBuffer } from '../src/media_gen.js';
import { synthesizePostToolFallback } from '../src/ai.js';
import {
  parseMemberIntro,
  extractQuotedMessage,
  buildWhatsNewMessage,
  parseCallScheduleInput,
} from '../src/handler.js';

const GROUP_A = '__smoke_group_a__@g.us';
const GROUP_B = '__smoke_group_b__@g.us';
const TEST_LID = '__smoke_999111222__@lid';
const TEST_POLL_ID = '__smoke_poll_001__';

test.after(() => {
  // Clean up all synthetic smoke-test records so team_bot.db stays untouched
  db.prepare('DELETE FROM tasks WHERE group_jid IN (?, ?)').run(GROUP_A, GROUP_B);
  db.prepare('DELETE FROM deadlines WHERE group_jid IN (?, ?)').run(GROUP_A, GROUP_B);
  db.prepare('DELETE FROM project_notes WHERE group_jid IN (?, ?)').run(GROUP_A, GROUP_B);
  db.prepare('DELETE FROM code_snippets WHERE group_jid IN (?, ?)').run(GROUP_A, GROUP_B);
  db.prepare('DELETE FROM audit_log WHERE group_jid IN (?, ?)').run(GROUP_A, GROUP_B);
  db.prepare('DELETE FROM poll_votes WHERE poll_msg_id = ?').run(TEST_POLL_ID);
  db.prepare('DELETE FROM poll_events WHERE poll_msg_id = ?').run(TEST_POLL_ID);
  db.prepare('DELETE FROM reactions_log WHERE group_jid = ?').run(GROUP_A);
  db.prepare('DELETE FROM scheduled_calls WHERE group_jid IN (?, ?)').run(GROUP_A, GROUP_B);
  db.prepare('DELETE FROM team_members WHERE jid = ?').run(TEST_LID);
});

test('DB has idx_messages_msg_id index and group_jid columns', () => {
  const indexes = db.prepare(`PRAGMA index_list('messages')`).all().map((r) => r.name);
  assert.ok(indexes.includes('idx_messages_msg_id'), 'Expected idx_messages_msg_id index on messages');

  for (const table of ['tasks', 'deadlines', 'project_notes', 'code_snippets', 'audit_log']) {
    const cols = db.prepare(`PRAGMA table_info('${table}')`).all().map((c) => c.name);
    assert.ok(cols.includes('group_jid'), `Expected group_jid column on ${table}`);
  }
});

test('Group-scoped isolation keeps Group A and Group B data separate', () => {
  const tA = createTask({ title: 'Smoke Task A', group_jid: GROUP_A });
  const tB = createTask({ title: 'Smoke Task B', group_jid: GROUP_B });

  const openA = getOpenTasks(GROUP_A).map((t) => t.id);
  const openB = getOpenTasks(GROUP_B).map((t) => t.id);

  assert.ok(openA.includes(tA.id), 'Group A should see Task A');
  assert.ok(!openA.includes(tB.id), 'Group A must NOT see Task B');
  assert.ok(openB.includes(tB.id), 'Group B should see Task B');
  assert.ok(!openB.includes(tA.id), 'Group B must NOT see Task A');

  deleteTask(tA.id);
  deleteTask(tB.id);

  const dA = addDeadline({ title: 'Smoke Deadline A', due_date: '2099-01-01 12:00:00', group_jid: GROUP_A });
  const dB = addDeadline({ title: 'Smoke Deadline B', due_date: '2099-01-02 12:00:00', group_jid: GROUP_B });
  assert.ok(listDeadlines({ group_jid: GROUP_A }).some((d) => d.id === dA.id));
  assert.ok(!listDeadlines({ group_jid: GROUP_A }).some((d) => d.id === dB.id));
  deleteDeadline(dA.id);
  deleteDeadline(dB.id);

  saveProjectNote({ project_name: 'AlphaSmoke', note: 'Secret A', added_by: 'Tester', group_jid: GROUP_A });
  saveProjectNote({ project_name: 'BetaSmoke', note: 'Secret B', added_by: 'Tester', group_jid: GROUP_B });
  assert.ok(searchProjectNotes('Secret', GROUP_A).every((n) => n.note !== 'Secret B'));

  saveCodeSnippet({ title: 'SmokeSnipA', code: 'console.log(1)', added_by: 'Tester', group_jid: GROUP_A });
  saveCodeSnippet({ title: 'SmokeSnipB', code: 'console.log(2)', added_by: 'Tester', group_jid: GROUP_B });
  assert.ok(searchCodeSnippets('SmokeSnip', GROUP_A).every((s) => s.title !== 'SmokeSnipB'));
});

test('LID-safe task ownership resolves tasks via canonical member name and aliases', () => {
  upsertMember({
    jid: TEST_LID,
    name: 'Chidi Smoke',
    aliases: 'chidi-dev, c-man',
    role: 'Backend Dev',
    skills: 'Node, SQLite',
    email: 'chidi@smoke.test',
  });

  const resolved = resolveMemberIdentity(TEST_LID, 'SomeNewPushName');
  assert.equal(resolved.email, 'chidi@smoke.test');

  const task = createTask({
    title: 'Smoke Alias Task',
    assigned_to_jid: '',
    assigned_to_name: 'chidi-dev',
    group_jid: GROUP_A,
  });

  const myTasks = getTasksByMember(TEST_LID, 'SomeNewPushName', GROUP_A);
  assert.ok(myTasks.some((t) => t.id === task.id), 'Should match task assigned via alias');
  deleteTask(task.id);
});

test('Poll vote & reaction tracking persists and summarizes vibe polls', () => {
  const poll = recordPollCreated({
    group_jid: GROUP_A,
    poll_msg_id: TEST_POLL_ID,
    question: '⚡ Squad Vibe Check',
    options: ['🔥 Cooking', '🛑 Blocked'],
    poll_type: 'vibe',
  });
  assert.equal(poll.poll_type, 'vibe');
  assert.equal(getPollByMsgId(TEST_POLL_ID).question, '⚡ Squad Vibe Check');

  recordPollVote({
    group_jid: GROUP_A,
    poll_msg_id: TEST_POLL_ID,
    voter_jid: TEST_LID,
    voter_name: 'Chidi Smoke',
    selected_options: '🔥 Cooking',
  });

  const summary = getRecentVibeSummary(GROUP_A, 7);
  assert.ok(summary);
  assert.equal(summary.total_voters, 1);

  const rx = recordReaction({
    group_jid: GROUP_A,
    target_msg_id: 'msg-123',
    sender_jid: TEST_LID,
    sender_name: 'Chidi Smoke',
    emoji: '👍',
  });
  assert.equal(rx.emoji, '👍');
});

test('Webhook HMAC-SHA256 signature verification validates and rejects properly', () => {
  const secret = 'super-secret-key';
  const payload = JSON.stringify({ event: 'push', ok: true });
  const validSig = 'sha256=' + crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');

  assert.equal(verifyHmacSignature(payload, validSig, secret), true);
  assert.equal(verifyHmacSignature(payload, 'sha256=deadbeef', secret), false);
  assert.equal(verifyHmacSignature(payload, undefined, secret), false);
  assert.equal(verifyHmacSignature(payload, undefined, ''), true, 'Disabled when secret is empty');
  assert.equal(verifyHmacSignature(payload, `Bearer ${secret}`, secret, { allowPlainSecret: true }), true);
});

test('parseMemberIntro, extractQuotedMessage, and buildWhatsNewMessage work cleanly', () => {
  const intro = parseMemberIntro('Name: Tayo, Role: Frontend Dev, Stack: React, Tailwind, Email: tayo@squad.dev');
  assert.equal(intro.name, 'Tayo');
  assert.equal(intro.role, 'Frontend Dev');
  assert.equal(intro.email, 'tayo@squad.dev');

  const quoted = extractQuotedMessage({
    message: {
      extendedTextMessage: {
        text: '@D what do you think?',
        contextInfo: {
          stanzaId: 'stanza-1',
          participant: '2348012345678@s.whatsapp.net',
          quotedMessage: { conversation: 'Should we use Redis or SQLite?' },
        },
      },
    },
  });
  assert.equal(quoted.text, 'Should we use Redis or SQLite?');

  const whatsNew = buildWhatsNewMessage('D', { isReactivation: true, chatName: 'Test Squad' });
  assert.ok(whatsNew.includes('Test Squad'));
  assert.ok(whatsNew.includes('/profile'));
  assert.ok(whatsNew.includes('/myday'));
});

test('Poll vote encryption round-trips cleanly with Baileys decryptPollVote and DB secret storage', () => {
  const secret = crypto.randomBytes(32);
  const pollCreatorJid = '2348012345678@s.whatsapp.net';
  const voterJid = '2348099999999@s.whatsapp.net';

  recordPollCreated({
    group_jid: GROUP_A,
    poll_msg_id: TEST_POLL_ID,
    question: 'DB Choice?',
    options: ['PostgreSQL', 'SQLite'],
    poll_type: 'general',
    creator_jid: pollCreatorJid,
    from_me: false,
    message_secret: secret,
    selectable_count: 1,
  });

  const latest = getLatestPoll(GROUP_A);
  assert.equal(latest.poll_msg_id, TEST_POLL_ID);
  assert.equal(latest.message_secret, secret.toString('base64'));

  const encrypted = encryptPollVote(['PostgreSQL'], {
    pollCreatorJid,
    pollMsgId: TEST_POLL_ID,
    pollEncKey: latest.message_secret,
    voterJid,
  });

  const decrypted = decryptPollVote(encrypted, {
    pollCreatorJid,
    pollMsgId: TEST_POLL_ID,
    pollEncKey: secret,
    voterJid,
  });

  const expectedHash = crypto.createHash('sha256').update('PostgreSQL', 'utf8').digest();
  assert.equal(decrypted.selectedOptions.length, 1);
  assert.deepEqual(Buffer.from(decrypted.selectedOptions[0]), expectedHash);
});

test('Zero-dependency PDF builder generates valid multi-page PDF 1.4 buffers', () => {
  const longSection = Array.from({ length: 90 }, (_, i) => `- Task item #${i + 1}: Implement payment webhook handler`).join('\n');
  const pdf = buildPdfBuffer({
    title: 'Sprint 12 Architecture & PRD',
    subtitle: 'Prepared by D',
    sections: [
      { heading: 'Overview', content: 'Clean zero-dependency PDF generation.\n```js\nconst ok = true;\n```' },
      { heading: 'Backlog Items', content: longSection },
    ],
  });

  assert.ok(Buffer.isBuffer(pdf) && pdf.length > 1500);
  const str = pdf.toString('latin1');
  assert.ok(str.startsWith('%PDF-1.4\n'), 'Must start with PDF 1.4 header');
  assert.ok(str.includes('/Count 2') || str.includes('/Count 3'), 'Must paginate long content across multiple pages');
  assert.ok(str.includes('Sprint 12 Architecture & PRD'));
  assert.ok(str.trimEnd().endsWith('%%EOF'), 'Must end with %%EOF trailer');
});

test('Call scheduling parser and DB lifecycle create, list, and cancel calls cleanly', () => {
  const rel = parseCallScheduleInput('in 45 mins Backend Sync https://meet.google.com/xyz-abcd');
  assert.ok(rel);
  assert.equal(rel.title, 'Backend Sync');
  assert.equal(rel.meetingLink, 'https://meet.google.com/xyz-abcd');
  assert.ok(rel.timestampMs > Date.now() + 40 * 60 * 1000);

  const tmr = parseCallScheduleInput('tomorrow 4:30pm Demo Rehearsal');
  assert.ok(tmr);
  assert.equal(tmr.title, 'Demo Rehearsal');

  const created = createScheduledCall({
    group_jid: GROUP_A,
    title: rel.title,
    call_type: 'video',
    scheduled_time: rel.scheduledTime,
    scheduled_ts_ms: rel.timestampMs,
    meeting_link: rel.meetingLink,
    created_by_name: 'Sammy',
  });
  assert.equal(created.call_type, 'video');
  assert.equal(created.status, 'scheduled');

  const listA = listScheduledCalls(GROUP_A);
  const listB = listScheduledCalls(GROUP_B);
  assert.ok(listA.some((c) => c.id === created.id));
  assert.ok(!listB.some((c) => c.id === created.id), 'Scheduled calls must stay isolated per group');

  const cancelled = cancelScheduledCall(created.id, GROUP_A);
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(!listScheduledCalls(GROUP_A).some((c) => c.id === created.id));
});

test('Post-tool fallback preserves queued images/PDFs/calls instead of emitting glitch message', () => {
  const imgFallback = synthesizePostToolFallback({
    finalText: '',
    executedTools: [{ name: 'generate_image', args: { prompt: 'logo' }, result: { success: true } }],
    generatedImages: [{ prompt: 'logo', caption: 'Squad logo' }],
  });
  assert.equal(imgFallback, '', 'Self-captioned image should not emit glitch text');

  const callFallback = synthesizePostToolFallback({
    finalText: '',
    executedTools: [{ name: 'schedule_call', args: {}, result: { success: true } }],
    scheduledCalls: [{ title: 'Team Sync', callType: 'voice', scheduledTime: '2026-12-30 11:30:00' }],
  });
  assert.ok(callFallback.includes('Team Sync') && !callFallback.includes('glitched'));

  const readOnlyFallback = synthesizePostToolFallback({
    finalText: '',
    executedTools: [{ name: 'search_chat_history', args: { keyword: 'hackathon' }, result: { messages: [] } }],
  });
  assert.ok(!readOnlyFallback.includes('Action completed'), 'Read-only lookup must not falsely claim Action completed');
});
