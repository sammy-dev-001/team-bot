# D (Team Bot) — Improvements & Roadmap

A prioritized tracker of completed upgrades, bug fixes, and remaining improvements for **D**.

---

## Completed Upgrades (`[x]`)

### 1. Group-Scoped Data Isolation (Multi-Group Readiness)
- **Status:** `[x]` Done (`3797126`)
- **Files:** `src/db.js`, `src/ai.js`, `src/handler.js`, `src/scheduler.js`
- **Summary:** Added `group_jid` columns + safe `ALTER TABLE` migrations and indexes across `tasks`, `deadlines`, `project_notes`, `code_snippets`, `audit_log`, and `daily_summaries`. Scoped group commands, AI tools, standups, accountability checks, and Friday retros per group while remaining backwards-compatible with legacy records.

### 2. Webhook Signature Verification
- **Status:** `[x]` Done (`3797126`)
- **Files:** `src/server.js`, `.env.example`
- **Summary:** Added constant-time HMAC-SHA256 verification (`verifyHmacSignature` via Node's built-in `crypto`) for `POST /webhook/github` (`GITHUB_WEBHOOK_SECRET`) and `POST /webhook/deploy` (`DEPLOY_WEBHOOK_SECRET`).

### 3. Database Index on `messages(msg_id)`
- **Status:** `[x]` Done (`3797126`)
- **Files:** `src/db.js`
- **Summary:** Added `idx_messages_msg_id` (safely applied after the `msg_id` column migration) so quoted-message SQLite fallback lookups stay instant.

### 7. `/profile` Command & Smarter Task Ownership (LID-Safe)
- **Status:** `[x]` Done (`3797126`)
- **Files:** `src/handler.js`, `src/db.js`
- **Summary:** Added `/profile` (`/me`, `/myprofile`) to inspect saved name, aliases, email, role, skills, focus, open tasks, and tag mode. Added `resolveMemberIdentity()` and alias-aware `getTasksByMember()`.

### 8. Poll Vote & Reaction Tracking
- **Status:** `[x]` Done (`3797126`)
- **Files:** `src/handler.js`, `src/db.js`, `src/whatsapp.js`, `src/scheduler.js`, `src/ai.js`
- **Summary:** Added `poll_events`, `poll_votes`, and `reactions_log` tables. Tracks `👍`/`✅` task acknowledgements in `audit_log` and feeds mid-week `/vibe` poll participation into Friday's velocity report.

### 10. Single Source of Truth for "What's New" Changelog Text
- **Status:** `[x]` Done (`3797126`)
- **Files:** `src/handler.js`
- **Summary:** Extracted `buildWhatsNewMessage()` so `/whatsnew` and `/activate` (re-activation) share one canonical changelog.

### 11. Lightweight Zero-Dependency Smoke Test Suite
- **Status:** `[x]` Done (`3797126` → expanded in `7d52222`, `2579c4c`, `6e64b5c`, `866dcac`)
- **Files:** `package.json`, `test/smoke.mjs`
- **Summary:** Added `npm test` (`node --test test/smoke.mjs`) with 10 tests covering DB migrations/indexes, group isolation, LID-safe alias ownership, poll vote encryption round-trips against Baileys, multi-page PDF generation, call schedule parsing, HMAC verification, and post-tool failover recovery.

### 12. Native WhatsApp Poll Voting
- **Status:** `[x]` Done (`7d52222`)
- **Files:** `src/db.js`, `src/whatsapp.js`, `src/ai.js`, `src/handler.js`, `src/scheduler.js`
- **Summary:** Captures incoming and bot-created polls' `messageSecret` so D can cast real encrypted `pollUpdateMessage` votes (AES-256-GCM + HMAC-SHA256) via the `vote_in_poll` AI tool when tagged on any poll posted after this update.

### 13. AI Image Generation & Sending (`/imagine`, `/image`, `/draw`)
- **Status:** `[x]` Done (`2579c4c`, upgraded in `6e64b5c`, `f0f8666`)
- **Files:** `src/media_gen.js`, `src/whatsapp.js`, `src/ai.js`, `src/handler.js`, `.env.example`
- **Summary:** Supports Gemini Nano Banana (`gemini-nano-banana-2.1`, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, `gemini-3-pro-image`, `gemini-nano-banana-3`), Imagen 4, and a `model=flux&enhance=true` fallback, triggered via `/imagine` or natural chat (`generate_image` tool).

### 14. Zero-Dependency Multi-Page PDF Creation (`/pdf`)
- **Status:** `[x]` Done (`2579c4c`, upgraded in `866dcac`)
- **Files:** `src/media_gen.js`, `src/whatsapp.js`, `src/ai.js`, `src/handler.js`
- **Summary:** Pure Node.js PDF 1.4 generator supporting A4 multi-page pagination, headers, bold headings, bullets, shaded `Courier` code blocks, and page footers. Supports `/pdf tasks`, `/pdf Title | Body`, swipe-reply `/pdf`, and natural AI `create_pdf_document` requests (with `maxOutputTokens: 4096` on Gemini).

### 15. Squad Call Scheduling & Real WhatsApp Call Links (`/call`, `/videocall`, `/calls`, `/cancelcall`)
- **Status:** `[x]` Done (`2579c4c`, upgraded in `f0f8666`)
- **Files:** `src/db.js`, `src/whatsapp.js`, `src/scheduler.js`, `src/ai.js`, `src/handler.js`
- **Summary:** Stores scheduled voice/video calls per group in `scheduled_calls`, requests real `https://call.whatsapp.com/voice/...` or `/video/...` links via WhatsApp's `call` IQ stanza (`createWhatsAppCallLink`), forbids fabricated Google Meet links, and fires automatic 15-minute heads-up + start-time alerts.

### 16. Reliability, TPM Budget & Post-Tool Failover Hardening
- **Status:** `[x]` Done (`6e64b5c`, `f0f8666`, `866dcac`)
- **Files:** `src/ai.js`, `src/handler.js`
- **Summary:** Fixed `botJid` crash blocking post-reply media dispatch; cut prompt/history token size by ~55%; fixed Groq nullable optional tool parameter schemas and text-only array-content failover; separated read-only lookup tools from mutating `ACTION_TOOLS` so rate-limited research turns fail over cleanly to Gemini instead of aborting.

---

## Remaining / Next Improvements (`[ ]`)

### Medium Priority

#### 4. `/reminders` & `/cancelreminder` Commands
- **Status:** `[ ]` Pending
- **Target files:** `src/handler.js`, `src/db.js`
- **Problem:** Users can create reminders with `/remind`, and `listUserReminders()` already exists in `src/db.js`, but there is no slash command to view or cancel pending reminders.
- **Proposed fix:** Add `/reminders` (list pending reminders for the sender) and `/cancelreminder #ID` (delete/cancel a pending reminder).

#### 5. Task Management Gaps (`/edittask`, `/deletetask`, Duplicate Prevention)
- **Status:** `[ ]` Pending
- **Target files:** `src/handler.js`, `src/db.js`
- **Problem:** Fast commands exist for `/done`, `/progress`, `/block`, and `/assign`, but mistaken tasks cannot be deleted or edited (title/due date) without going through the AI.
- **Proposed fix:** Add `/deletetask #ID` (or `/deltask #ID`) and `/edittask #ID ...` fast commands, plus basic duplicate-title checks when creating tasks.

#### 6. `/export tasks` (Markdown / CSV Summary)
- **Status:** `[ ]` Pending
- **Target files:** `src/handler.js`, `src/db.js`
- **Problem:** `/pdf tasks` exports a PDF, but there is no quick plain-text Markdown or CSV export for pasting directly into Notion, Linear, Jira, or spreadsheets.
- **Proposed fix:** Add `/export tasks` (Markdown summary) and `/export tasks csv` (downloadable `.csv` attachment via `sendDocumentMessage`).

#### 17. Incoming WhatsApp Call Auto-Responder
- **Status:** `[ ]` Pending
- **Target files:** `src/whatsapp.js`
- **Problem:** WhatsApp Web / Baileys cannot join live VoIP audio streams; if someone rings D's number, it rings out silently.
- **Proposed fix:** Listen on `sock.ev.on('call', ...)` to politely reject incoming rings (`sock.rejectCall`) and auto-reply letting the caller know they can drop a voice note or audio recording after the call for instant transcription, meeting notes, tasks, and a PDF.

#### 18. Meeting Transcript Webhook (`POST /webhook/meeting`) → Auto Minutes + PDF
- **Status:** `[ ]` Pending
- **Target files:** `src/server.js`, `src/ai.js`, `src/media_gen.js`
- **Problem:** When the squad uses Google Meet / Zoom (with Otter, Fireflies, Read.ai, or Meet transcripts), notes have to be pasted manually into WhatsApp.
- **Proposed fix:** Add an HMAC-verified `POST /webhook/meeting` endpoint that summarizes incoming call transcripts, posts key decisions & action items to the group, and drops a downloadable `Meeting_Minutes.pdf`.

#### 19. Auto-Transcribe Uploaded Audio Documents (`.mp3` / `.m4a` / `.wav`)
- **Status:** `[ ]` Pending
- **Target files:** `src/handler.js`
- **Problem:** Voice notes (`audioMessage`) auto-transcribe via Groq Whisper, but call recordings uploaded as files (`documentMessage` with `audio/*` MIME type) are currently routed as documents instead of Whisper transcription.
- **Proposed fix:** Detect `audio/*` document attachments in `getMediaAttachment()` and route them through `transcribeAudioWithGroq()` so full call recordings turn into meeting minutes + PDFs automatically.

---

### Low Priority / Quality of Life

#### 9. Graceful Oversized Payload Response in Webhook Server
- **Status:** `[ ]` Pending
- **Target files:** `src/server.js`
- **Problem:** When a `POST` body exceeds 2 MB, `req.destroy()` is called abruptly without sending an HTTP response.
- **Proposed fix:** Respond with `413 Payload Too Large` (JSON) before closing the connection.
