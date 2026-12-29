# D (Team Bot) — Suggested Improvements Roadmap

A prioritized backlog of concrete improvements, bug fixes, and quality-of-life upgrades identified in the codebase.

---

## High Priority

### 1. Group-Scoped Data Isolation (Multi-Group Readiness)
- **Status:** `[x]` Done
- **Target files:** `src/db.js`, `src/ai.js`, `src/handler.js`, `src/scheduler.js`
- **Problem:** `tasks`, `deadlines`, `project_notes`, `code_snippets`, and `audit_log` do not filter by `group_jid`. If D is added to more than one group, groups will share each other's tasks, notes, and standups.
- **Proposed fix:** Add a `group_jid` column to those tables (with safe `ALTER TABLE` migrations) and scope all queries/inserts/standups to the active chat.

### 2. Webhook Signature Verification
- **Status:** `[x]` Done
- **Target files:** `src/server.js`, `.env.example`
- **Problem:** `POST /webhook/github` and `POST /webhook/deploy` accept any unauthenticated request.
- **Proposed fix:** Add optional HMAC-SHA256 verification (`X-Hub-Signature-256`) using Node's built-in `crypto` module, configured via `GITHUB_WEBHOOK_SECRET` and `DEPLOY_WEBHOOK_SECRET`.

### 3. Missing Database Index on `messages(msg_id)`
- **Status:** `[x]` Done
- **Target files:** `src/db.js`
- **Problem:** `getMessageByMsgId()` performs a full table scan whenever someone replies to an older message and D falls back to SQLite for the quoted content.
- **Proposed fix:** Add:
  ```sql
  CREATE INDEX IF NOT EXISTS idx_messages_msg_id ON messages(msg_id);
  ```

---

## Medium Priority

### 4. `/reminders` & `/cancelreminder` Commands
- **Status:** `[ ]` Pending
- **Target files:** `src/handler.js`, `src/db.js`
- **Problem:** Users can create reminders with `/remind`, and `listUserReminders()` already exists in `src/db.js`, but there is no slash command to view or cancel pending reminders.
- **Proposed fix:** Add `/reminders` (list pending reminders for the sender) and `/cancelreminder #ID` (delete/cancel a pending reminder).

### 5. Task Management Gaps (`/edittask`, `/deletetask`, Duplicate Prevention)
- **Status:** `[ ]` Pending
- **Target files:** `src/handler.js`, `src/db.js`
- **Problem:** Fast commands exist for `/done`, `/progress`, `/block`, and `/assign`, but mistaken tasks cannot be deleted or edited (title/due date) without going through the AI.
- **Proposed fix:** Add `/deletetask #ID` (or `/deltask #ID`) and `/edittask #ID ...` fast commands, plus basic duplicate-title checks when creating tasks.

### 6. `/export tasks` (Markdown / CSV Summary)
- **Status:** `[ ]` Pending
- **Target files:** `src/handler.js`, `src/db.js`
- **Problem:** No quick way to export sprint progress at the end of a cycle.
- **Proposed fix:** Add `/export tasks` (and optionally `/export tasks csv`) to output a clean summary of completed and open tasks with assignees and dates, ready to paste into Notion, Linear, Jira, or a client update.

### 7. `/profile` Command & Smarter Task Ownership (LID-Safe)
- **Status:** `[x]` Done
- **Target files:** `src/handler.js`, `src/db.js`
- **Problem:** `getTasksByMember()` falls back to matching `assigned_to_name`, which can drift if two people share a first name or someone changes their WhatsApp `pushName`. Users also have no fast way to inspect what D remembers about them.
- **Proposed fix:**
  - Add `/profile` so any member can view (and verify) their saved name, email, role, skills, bio/focus, and extra notes.
  - Improve canonical JID + alias matching for task ownership.

### 8. Poll Vote & Reaction Tracking
- **Status:** `[x]` Done
- **Target files:** `src/handler.js`, `src/db.js`, `src/scheduler.js`
- **Problem:** `reactionMessage` and `pollUpdateMessage` are currently ignored in `handleMessage()`.
- **Proposed fix:**
  - Lightweight reaction handling (e.g., reacting 👍/✅ to a task alert acknowledges it).
  - Track `/vibe` poll results so Friday's retro can summarize mid-week team energy trends.

---

## Low Priority / Quality of Life

### 9. Graceful Oversized Payload Response in Webhook Server
- **Status:** `[ ]` Pending
- **Target files:** `src/server.js`
- **Problem:** When a `POST` body exceeds 2 MB, `req.destroy()` is called abruptly without sending an HTTP response.
- **Proposed fix:** Respond with `413 Payload Too Large` (JSON) before closing the connection.

### 10. Single Source of Truth for "What's New" Changelog Text
- **Status:** `[x]` Done
- **Target files:** `src/handler.js`
- **Problem:** The changelog copy is duplicated in both `/activate` (re-activation branch) and `/whatsnew`, which makes them prone to drifting out of sync.
- **Proposed fix:** Extract a shared constant or helper function (e.g., `buildWhatsNewMessage(botName)`) used by both commands.

### 11. Lightweight Smoke Test Script
- **Status:** `[x]` Done
- **Target files:** `package.json`, `test/smoke.mjs` (new)
- **Problem:** `package.json` only has `start` and `dev` scripts — no automated sanity checks before committing.
- **Proposed fix:** Add a small zero-dependency test script covering DB schema/migrations, `parseMemberIntro`, `extractQuotedMessage`, and core command matching.
