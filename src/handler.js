// src/handler.js
// ─────────────────────────────────────────────────────────────────────────────
//  Message Handler — wires together WhatsApp events, DB, and the AI brain.
//  Responsibilities:
//    • Auto-member registration (JID discovery)
//    • Passive message logging
//    • Deterministic Fast Slash Commands (/tasks, /deadlines, /notes, /help, etc.)
//    • Direct trigger detection (@mention, reply, /bot prefix, dynamic bot name)
//    • Organic chime-in with intelligent cooldown
//    • Multimodal media analysis (images, audio voice notes, documents)
// ─────────────────────────────────────────────────────────────────────────────

import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import 'dotenv/config';
import {
  ensureMemberExists,
  upsertMember,
  authorizeChat,
  logMessage,
  getOpenTasks,
  listTasks,
  listDeadlines,
  searchProjectNotes,
  getAllMembers,
  getMessagesSince,
  getUpcomingDeadlines,
  getTasksByMember,
  getOverdueTasks,
  getBlockedTasks,
  updateTaskStatus,
  reassignTask,
  setTaskBlockReason,
  findMemberByName,
  searchMembersBySkill,
  getMember,
  resolveMemberIdentity,
  getMessageByMsgId,
  createReminder,
  saveCodeSnippet,
  searchCodeSnippets,
  getRecentAuditLogs,
  logAudit,
  saveConversationTurn,
  saveResource,
  listResources,
  setChatChimeMode,
  getChatChimeMode,
  pauseChat,
  resumeChat,
  isChatPaused,
  isChatAuthorized,
  forgetProject,
  recordPollCreated,
  getPollByMsgId,
  recordPollVote,
  recordReaction,
  createScheduledCall,
  listScheduledCalls,
  cancelScheduledCall,
  updateScheduledCallLink,
} from './db.js';
import { askAI, generateStandupBrief, transcribeAudioWithGroq, generateRecapDigest } from './ai.js';
import {
  sendSafeMessage,
  sendPollMessage,
  voteInPoll,
  sendImageMessage,
  sendDocumentMessage,
  sendScheduledCallMessage,
} from './whatsapp.js';
import { buildPdfBuffer, generateImageBuffer } from './media_gen.js';

// ─── Organic chime-in cooldown state ─────────────────────────────────────────

const cooldown = {
  messagesSinceLastChimeIn: 0,
  lastChimeInAt: 0,
  CHIME_IN_COOLDOWN_MS: 2 * 60 * 1000, // 2 minutes
  CHIME_IN_EVERY_N_MESSAGES: 3,         // or every 3 messages
};

// ─── Per-sender rate limiter (prevents one user burning group AI quota) ────────
// Key: senderJid, Value: { count, windowStart }
const senderRateLimit = new Map();
const SENDER_WINDOW_MS = 60 * 1000;  // 1-minute rolling window
const SENDER_MAX_REQUESTS = 5;       // max 5 AI triggers per sender per minute in groups

function checkSenderRateLimit(senderJid) {
  const now = Date.now();
  const entry = senderRateLimit.get(senderJid);
  if (!entry || now - entry.windowStart > SENDER_WINDOW_MS) {
    senderRateLimit.set(senderJid, { count: 1, windowStart: now });
    return true; // allow
  }
  if (entry.count >= SENDER_MAX_REQUESTS) {
    return false; // block — too many requests this minute
  }
  entry.count++;
  return true; // allow
}

/**
 * Returns true if the organic cooldown allows another unsolicited reply.
 * Takes the group's chime_mode ('sprint', 'normal', 'quiet') into account.
 */
function canChimeIn(mode = 'normal') {
  if (mode === 'quiet') return false; // Quiet mode: zero unsolicited chime-ins

  const now = Date.now();
  const timeSinceLast = now - cooldown.lastChimeInAt;

  if (mode === 'sprint') {
    // Sprint mode: rapid responses for hackathons (1 message or 20s cooldown)
    return cooldown.messagesSinceLastChimeIn >= 1 || timeSinceLast >= 20 * 1000;
  }

  // Normal mode: 3 messages or 2 minutes
  return (
    cooldown.messagesSinceLastChimeIn >= cooldown.CHIME_IN_EVERY_N_MESSAGES ||
    timeSinceLast >= cooldown.CHIME_IN_COOLDOWN_MS
  );
}

function resetChimeIn() {
  cooldown.messagesSinceLastChimeIn = 0;
  cooldown.lastChimeInAt = Date.now();
}

// ─── Organic engagement classifier ────────────────────────────────────────────

/**
 * Lightweight heuristic: should the bot organically chime in on this message?
 * Looks for questions, technical discussion, bugs, planning, or natural cues.
 */
function shouldChimeIn(text, mode = 'normal') {
  if (!text || mode === 'quiet') return false;
  const lower = text.toLowerCase();

  // In sprint mode, any question mark or active coding question immediately triggers
  if (mode === 'sprint') {
    if (text.includes('?')) return true;
    if (/\b(how|what|why|where|when|can we|should we|anyone|who|help|review|look|check|error|bug|test|deploy|api|omo|abeg|wetin)\b/i.test(lower)) {
      return true;
    }
  }

  const technicalSignals = [
    /\b(bug|error|exception|crash|fix|broken|issue|problem|help|stuck|failing|blocker|blocked)\b/,
    /\b(api|database|schema|endpoint|deploy|server|docker|cloud|ci\/cd|backend|frontend)\b/,
    /\b(react|node|python|typescript|sql|mongodb|firebase|redis|aws|gcp|flutter|tailwind)\b/,
    /\b(how do|how can|why does|what's the best|which approach|should we|anyone know|who can)\b/,
    /\b(architecture|design|pattern|refactor|performance|optimize|structure)\b/,
    /\b(hackathon|deadline|submission|milestone|launch|release|project)\b/,
    /\b(meeting|standup|planning|sprint|scrum|kanban)\b/,
    /\?/, // Any question mark
  ];

  const casualSignals = [
    /\b(stressed|tired|overwhelmed|panic|scared|nervous|excited|cooking)\b/,
    /\b(done|finished|completed|shipped|deployed|live)\b/,
    /\b(omo|abeg|wahala|sharp|dulling|sabi|wetin|correct|japa|chop|carry go)\b/i,
    /\b(hungry|food|eat|lunch|dinner|break|rest|sleep|wake|morning|night)\b/,
    /\b(funny|joke|banter|gist|ginger|hype|dead|lol|lmao)\b/i,
    /\b(feel|feeling|mood|vibe|energy|bad|sad|happy|excited|angry|annoyed)\b/,
    /🚀|🔥|💡|😭|😅|🤯|🎉|💀|😂|🙄|😤|😪|🤦|💅/,
  ];

  const hasSignal = [...technicalSignals, ...casualSignals].some((r) => r.test(lower));
  return hasSignal;
}

/**
 * Helper to unwrap ephemeral, viewOnce, or documentWithCaption wrappers.
 */
function getUnwrappedMessage(msg) {
  let m = msg?.message;
  if (!m) return null;
  if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
  if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
  if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
  if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
  return m;
}

// ─── Message text extractor ───────────────────────────────────────────────────

/**
 * Pulls the plain text out of any Baileys message, handling all common
 * message types (text, extended text, image caption, audio, document, etc.).
 */
function extractMessageText(msg) {
  const m = getUnwrappedMessage(msg);
  if (!m) return '';

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ''
  );
}

// ─── Context & Quoted Message Extractor ───────────────────────────────────────

/**
 * Extracts contextInfo safely from any message wrapper.
 */
function getContextInfo(msg) {
  const m = getUnwrappedMessage(msg);
  if (!m) return null;
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    msg?.message?.extendedTextMessage?.contextInfo ||
    null
  );
}

/**
 * Extracts the full content and sender information of a quoted / replied-to message.
 * Supports text, captions on images/videos/docs, stickers, voice notes, and polls.
 * Falls back to looking up the message in SQLite if content is empty or omitted.
 */
export function extractQuotedMessage(msg, botIds = null) {
  const ctx = getContextInfo(msg);
  if (!ctx || !ctx.quotedMessage) return null;

  const q = ctx.quotedMessage;
  const participantJid = ctx.participant || '';
  const stanzaId = ctx.stanzaId || '';

  // Extract text or description from the quoted message
  let text = '';
  let mediaType = null;

  let isPoll = false;
  if (q.conversation) {
    text = q.conversation;
  } else if (q.extendedTextMessage?.text) {
    text = q.extendedTextMessage.text;
  } else if (q.imageMessage) {
    mediaType = 'image';
    text = q.imageMessage.caption ? `[Image with caption: "${q.imageMessage.caption}"]` : '[Image]';
  } else if (q.videoMessage) {
    mediaType = 'video';
    text = q.videoMessage.caption ? `[Video with caption: "${q.videoMessage.caption}"]` : '[Video]';
  } else if (q.documentMessage) {
    mediaType = 'document';
    const fileName = q.documentMessage.fileName || 'file';
    text = q.documentMessage.caption ? `[Document "${fileName}": "${q.documentMessage.caption}"]` : `[Document "${fileName}"]`;
  } else if (q.audioMessage) {
    mediaType = 'audio';
    text = q.audioMessage.ptt ? '[Voice Note]' : '[Audio message]';
  } else if (q.stickerMessage) {
    mediaType = 'sticker';
    text = '[Sticker]';
  } else if (q.pollCreationMessage || q.pollCreationMessageV2 || q.pollCreationMessageV3) {
    isPoll = true;
    const poll = q.pollCreationMessage || q.pollCreationMessageV2 || q.pollCreationMessageV3;
    const opts = (poll.options || []).map((o) => o.optionName).join(', ');
    text = `[Poll: "${poll.name || 'Untitled'}" — Options: ${opts}]`;
  } else if (q.buttonsResponseMessage?.selectedDisplayText) {
    text = q.buttonsResponseMessage.selectedDisplayText;
  } else if (q.listResponseMessage?.title) {
    text = q.listResponseMessage.title;
  }

  // If text is still empty, unwrap nested ephemeral or viewOnce wrappers
  if (!text) {
    const unwrapped = getUnwrappedMessage({ message: q });
    if (unwrapped) {
      text =
        unwrapped.conversation ||
        unwrapped.extendedTextMessage?.text ||
        unwrapped.imageMessage?.caption ||
        unwrapped.videoMessage?.caption ||
        unwrapped.documentMessage?.caption ||
        '';
    }
  }

  // Fallback to SQLite DB if text was not provided in the payload (common with ephemeral or large messages)
  if (!text && stanzaId) {
    const dbMsg = getMessageByMsgId(stanzaId);
    if (dbMsg?.content) {
      text = dbMsg.content;
    }
  }

  // Resolve sender name
  const botName = process.env.BOT_NAME || 'D';
  let senderName = '';
  const isBot = botIds && participantJid && (botIds.has(participantJid) || botIds.has(jidNormalizedUser(participantJid)));
  if (isBot) {
    senderName = `${botName} (you)`;
  } else if (participantJid) {
    const member = getMember(participantJid);
    senderName = member?.name || participantJid.split('@')[0];
  }

  return {
    participantJid,
    stanzaId,
    text: text.trim(),
    mediaType,
    isPoll,
    senderName: senderName || 'a teammate',
    rawQuoted: q,
  };
}

// ─── Media Attachment Extractor (Images, Audio, Video, Documents) ──────────────

/**
 * Returns media metadata if the message contains an image, audio voice note, video, or document.
 */
function getMediaAttachment(msg) {
  const m = getUnwrappedMessage(msg);
  if (!m) return null;

  // Direct media
  if (m.imageMessage) {
    return { type: 'image', mediaMsg: m.imageMessage, mimeType: m.imageMessage.mimetype || 'image/jpeg', isQuoted: false, msg };
  }
  if (m.stickerMessage) {
    return { type: 'sticker', mediaMsg: m.stickerMessage, mimeType: m.stickerMessage.mimetype || 'image/webp', isQuoted: false, msg };
  }
  if (m.videoMessage) {
    return { type: 'video', mediaMsg: m.videoMessage, mimeType: m.videoMessage.mimetype || 'video/mp4', isQuoted: false, msg };
  }
  if (m.audioMessage) {
    return { type: 'audio', mediaMsg: m.audioMessage, mimeType: m.audioMessage.mimetype || 'audio/ogg; codecs=opus', isQuoted: false, msg };
  }
  if (m.documentMessage) {
    return { type: 'document', mediaMsg: m.documentMessage, mimeType: m.documentMessage.mimetype || 'application/pdf', isQuoted: false, msg };
  }

  // Quoted media
  const ctx = getContextInfo(msg);
  const quoted = ctx?.quotedMessage;
  if (quoted?.imageMessage) {
    return { type: 'image', mediaMsg: quoted.imageMessage, mimeType: quoted.imageMessage.mimetype || 'image/jpeg', isQuoted: true, msg };
  }
  if (quoted?.stickerMessage) {
    return { type: 'sticker', mediaMsg: quoted.stickerMessage, mimeType: quoted.stickerMessage.mimetype || 'image/webp', isQuoted: true, msg };
  }
  if (quoted?.videoMessage) {
    return { type: 'video', mediaMsg: quoted.videoMessage, mimeType: quoted.videoMessage.mimetype || 'video/mp4', isQuoted: true, msg };
  }
  if (quoted?.audioMessage) {
    return { type: 'audio', mediaMsg: quoted.audioMessage, mimeType: quoted.audioMessage.mimetype || 'audio/ogg; codecs=opus', isQuoted: true, msg };
  }
  if (quoted?.documentMessage) {
    return { type: 'document', mediaMsg: quoted.documentMessage, mimeType: quoted.documentMessage.mimetype || 'application/pdf', isQuoted: true, msg };
  }

  return null;
}

// ─── Direct trigger detector ──────────────────────────────────────────────────

/**
 * Returns true if the message is directly targeting the bot:
 *  - Native WhatsApp @mention in mentionedJid (supports phone JID and LID)
 *  - Direct reply to one of the bot's messages
 *  - Explicit @bot, /bot, @D, /D, or bot's phone number tag anywhere in the message
 *  - Starts with bot name ("D ...", "Hey D ...", "D, ...")
 */
function isDirectTrigger(msg, sock) {
  const m = getUnwrappedMessage(msg);
  const text = extractMessageText(msg).trim().toLowerCase();
  const botName = (process.env.BOT_NAME || 'D').toLowerCase();

  // 1. Gather all possible bot identifiers (normalized phone JID, raw JID, LID)
  const botNormalizedJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
  const botPhone = botNormalizedJid ? botNormalizedJid.split('@')[0] : null;
  const botLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : null;

  const botIds = new Set([
    sock?.user?.id,
    botNormalizedJid,
    botLid,
    sock?.user?.lid,
  ].filter(Boolean));

  // 2. Check contextInfo across message types (supports ephemeral/disappearing messages)
  const ctx = getContextInfo(msg);

  // 2a. Native WhatsApp @mentions
  const mentions = ctx?.mentionedJid || [];
  for (const mention of mentions) {
    const norm = jidNormalizedUser(mention);
    if (botIds.has(mention) || botIds.has(norm)) {
      return true;
    }
  }

  // 2b. Direct reply to bot's message
  if (ctx?.participant) {
    const normParticipant = jidNormalizedUser(ctx.participant);
    if (botIds.has(ctx.participant) || botIds.has(normParticipant)) {
      return true;
    }
  }

  // 2c. When replying to a previous message, trigger if the reply includes bot name or tag
  if (ctx?.quotedMessage) {
    const botWordRegex = new RegExp(`\\b@?${botName}\\b`, 'i');
    if (botWordRegex.test(text) || /\b@?bot\b/i.test(text)) {
      return true;
    }
  }

  // 3. Text triggers:
  // 3a. Phone tag inserted by WhatsApp (e.g. "@2348146829758")
  if (botPhone && text.includes(`@${botPhone}`)) {
    return true;
  }

  // 3b. Name tag anywhere in message: "@D", "@d", or "@bot"
  const atNameRegex = new RegExp(`(?:^|\\s)@${botName}\\b`, 'i');
  if (atNameRegex.test(text) || /(?:^|\s)@bot\b/i.test(text)) {
    return true;
  }

  // 3c. Message begins with bot name or salutation
  if (
    text.startsWith(`@${botName}`) ||
    text.startsWith(`/${botName}`) ||
    text.startsWith(`${botName} `) ||
    text.startsWith(`${botName},`) ||
    text.startsWith(`${botName}:`) ||
    text.startsWith(`${botName}?`) ||
    text.startsWith(`${botName}!`) ||
    text === botName ||
    text.startsWith('@bot') ||
    text.startsWith('/bot') ||
    new RegExp(`^@?${botName}[?!,.:;]*$`, 'i').test(text) ||
    new RegExp(`^(?:hey|yo|sup|hello|ask)\\s+${botName}\\b`, 'i').test(text)
  ) {
    return true;
  }

  return false;
}

/**
 * Strips leading bot invocation tags and mentions from message text for clean AI prompting.
 */
function stripTriggerPrefix(text, botPhone = null) {
  const botName = (process.env.BOT_NAME || 'D').toLowerCase();
  let cleaned = text;

  if (botPhone) {
    cleaned = cleaned.replace(new RegExp(`@${botPhone}\\b`, 'g'), '');
  }

  cleaned = cleaned
    .replace(new RegExp(`(?:^|\\s)@${botName}\\b`, 'gi'), '')
    .replace(new RegExp(`^(?:@bot|/bot|@${botName}|/${botName}|(?:hey|yo|sup|hello)\\s+${botName}|${botName})[,:]?\\s*`, 'i'), '')
    .trim();

  // If text only consisted of the trigger/mention (e.g. "@D", "D?", "@bot"), return empty string
  if (new RegExp(`^@?${botName}[?!,.:;]*$`, 'i').test(text.trim())) {
    return '';
  }

  return cleaned;
}

// ─── Multimodal Media Downloader (Image, Audio, Document) ─────────────────────

/**
 * Download a Baileys media message into a base64-encoded Buffer.
 * Returns { mimeType, base64, type } or null on failure.
 */
async function downloadMediaAsBase64(sock, mediaObj) {
  try {
    const ctx = getContextInfo(mediaObj.msg);
    const messageToDownload = mediaObj.isQuoted
      ? {
          key: {
            remoteJid: mediaObj.msg.key.remoteJid,
            id: ctx?.stanzaId,
            participant: ctx?.participant,
          },
          message: {
            [mediaObj.type === 'sticker'
              ? 'stickerMessage'
              : mediaObj.type === 'image'
              ? 'imageMessage'
              : mediaObj.type === 'video'
              ? 'videoMessage'
              : mediaObj.type === 'audio'
              ? 'audioMessage'
              : 'documentMessage']: mediaObj.mediaMsg,
          },
        }
      : mediaObj.msg;

    const buffer = await downloadMediaMessage(
      messageToDownload,
      'buffer',
      {},
      { logger: { info: () => {}, error: () => {}, warn: () => {} }, reuploadRequest: sock.updateMediaMessage }
    );

    // Clean mimeType for Gemini API (strip codecs parameter)
    let mimeType = mediaObj.mimeType || 'application/octet-stream';
    if (mimeType.includes(';')) {
      mimeType = mimeType.split(';')[0].trim();
    }

    const base64 = buffer.toString('base64');
    return { mimeType, base64, buffer, type: mediaObj.type };
  } catch (err) {
    console.error(`[Handler] ${mediaObj.type} download failed:`, err.message);
    return null;
  }
}

// ─── Automated Resource & Link Vault Extractor ───────────────────────────────

/**
 * Automatically extracts URLs and saves project resources into the vault.
 */
function extractAndSaveResources(remoteJid, text, senderName, senderJid) {
  if (!text) return [];
  const urlRegex = /(https?:\/\/[^\s<>"'{}|\\^`]+)/gi;
  const matches = text.match(urlRegex);
  if (!matches || !matches.length) return [];

  const saved = [];
  for (const rawUrl of matches) {
    const url = rawUrl.replace(/[.,;!?]+$/, ''); // Strip trailing punctuation
    let category = 'general';
    const lower = url.toLowerCase();

    if (lower.includes('figma.com')) category = 'design';
    else if (lower.includes('github.com') || lower.includes('gitlab.com')) category = 'repo';
    else if (
      lower.includes('vercel.app') ||
      lower.includes('netlify.app') ||
      lower.includes('railway.app') ||
      lower.includes('onrender.com') ||
      lower.includes('render.com')
    )
      category = 'deployment';
    else if (lower.includes('docs.google.com') || lower.includes('notion.so') || lower.includes('coda.io'))
      category = 'doc';
    else if (lower.includes('loom.com') || lower.includes('youtube.com') || lower.includes('youtu.be'))
      category = 'video';
    else if (lower.includes('linear.app') || lower.includes('trello.com') || lower.includes('jira'))
      category = 'board';

    // Title: use surrounding text if present, or derive from domain/path
    let title = text.replace(rawUrl, '').replace(/https?:\/\/[^\s]+/g, '').trim();
    if (!title || title.length < 3) {
      try {
        const parsed = new URL(url);
        title = parsed.hostname + (parsed.pathname.length > 1 ? parsed.pathname.slice(0, 30) : '');
      } catch (_) {
        title = `${category.toUpperCase()} Link`;
      }
    }
    title = title.replace(/^[:\-\s]+|[:\-\s]+$/g, '').slice(0, 100);

    const record = saveResource({
      group_jid: remoteJid,
      url,
      title,
      category,
      added_by: senderName,
      sender_jid: senderJid,
    });
    if (record) saved.push(record);
  }
  return saved;
}

// ─── Automated Team Member Intro Parser ──────────────────────────────────────

/**
 * Heuristic extractor for member introductions.
 * Matches structured intro lines or natural language phrases like:
 * "Name: David, Role: Backend Dev, Stack: Node, Postgres"
 * or "I am Tayo, UI/UX Designer using Figma and Tailwind"
 */
export function parseMemberIntro(text) {
  if (!text || text.length < 5) return null;

  // Extract email if present anywhere in the text
  const emailMatch = text.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  const email = emailMatch ? emailMatch[1].trim() : '';

  // Format 1: Key-value pairs (Name: ..., Role: ..., Skills/Stack: ...)
  const hasIntroKeys = /(?:name|alias|role|title|skills|stack|tech)\s*[:=-]/i.test(text);
  if (hasIntroKeys) {
    const nameMatch = text.match(/(?:name|alias|nickname)\s*[:=-]\s*([^\n\r,]+)/i);
    const roleMatch = text.match(/(?:role|title|position)\s*[:=-]\s*([^\n\r,]+)/i);
    const skillsMatch = text.match(/(?:skills|stack|tech|technologies|tools)\s*[:=-]\s*([^\n\r]+)/i);
    const bioMatch = text.match(/(?:building|focus|project|working on)\s*[:=-]\s*([^\n\r]+)/i);

    if (roleMatch || skillsMatch) {
      return {
        name: nameMatch ? nameMatch[1].trim() : '',
        role: roleMatch ? roleMatch[1].trim() : '',
        skills: skillsMatch ? skillsMatch[1].trim() : '',
        bio: bioMatch ? bioMatch[1].trim() : '',
        email,
      };
    }
  }

  // Format 2: "I am [Name], [Role] working with [Skills]"
  const naturalMatch = text.match(/(?:i(?:'m| am)|my name is)\s+([A-Z][a-zA-Z0-9_-]+)(?:[,\s]+(?:a|an|the)\s+([a-zA-Z\s/]+?))?(?:(?:working with|skills in|using|stack:|tech:)\s+([^.\n]+))?/i);
  if (naturalMatch && (naturalMatch[2] || naturalMatch[3])) {
    return {
      name: naturalMatch[1].trim(),
      role: naturalMatch[2] ? naturalMatch[2].trim() : '',
      skills: naturalMatch[3] ? naturalMatch[3].trim() : '',
      bio: '',
      email,
    };
  }

  return null;
}

// ─── Natural Call Schedule Parser ────────────────────────────────────────────

/**
 * Parses natural call scheduling arguments like:
 *  - "in 30 mins Sprint Sync"
 *  - "in 2 hours Backend Review"
 *  - "tomorrow 10:30am Architecture Call"
 *  - "4:30pm Demo Prep"
 *  - "2026-12-30 16:00 Release Sync"
 * Returns `{ scheduledTime, timestampMs, title, meetingLink }` or `null`.
 */
export function parseCallScheduleInput(rawInput = '') {
  let raw = String(rawInput || '').trim();
  if (!raw) return null;

  // Extract optional meeting link (Google Meet, Zoom, Teams, etc.)
  let meetingLink = '';
  const urlMatch = raw.match(/https?:\/\/\S+/i);
  if (urlMatch) {
    meetingLink = urlMatch[0];
    raw = raw.replace(urlMatch[0], '').trim();
  }

  const formatLocal = (dateObj) => {
    const pad = (n) => String(n).padStart(2, '0');
    return (
      `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())} ` +
      `${pad(dateObj.getHours())}:${pad(dateObj.getMinutes())}:${pad(dateObj.getSeconds())}`
    );
  };

  // 1. "in X mins/hours/days [to/for] <Title>"
  const relMatch = raw.match(
    /^(?:in\s+)?(\d+)\s*(minutes|minute|mins|min|m|hours|hour|hrs|hr|h|days|day|d)\b(?:\s+(?:for|to|-|:))?\s*(.*)$/i
  );
  if (relMatch) {
    const num = parseInt(relMatch[1], 10);
    const unit = relMatch[2].toLowerCase();
    const title = (relMatch[3] || '').trim() || 'Squad Sync';
    let ms = 0;
    if (unit.startsWith('m')) ms = num * 60 * 1000;
    else if (unit.startsWith('h')) ms = num * 3600 * 1000;
    else if (unit.startsWith('d')) ms = num * 86400 * 1000;
    const target = new Date(Date.now() + ms);
    return {
      scheduledTime: formatLocal(target),
      timestampMs: target.getTime(),
      title,
      meetingLink,
    };
  }

  // 2. "YYYY-MM-DD HH:MM <Title>"
  const isoMatch = raw.match(/^(\d{4}-\d{2}-\d{2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(.*)$/);
  if (isoMatch) {
    const [, ymd, hh, mm, ss, rest] = isoMatch;
    const target = new Date(`${ymd}T${hh.padStart(2, '0')}:${mm}:${ss || '00'}`);
    if (!Number.isNaN(target.getTime())) {
      return {
        scheduledTime: formatLocal(target),
        timestampMs: target.getTime(),
        title: (rest || '').replace(/^[-:]\s*/, '').trim() || 'Squad Sync',
        meetingLink,
      };
    }
  }

  // 3. "[today|tomorrow] HH(:MM)?(am|pm) <Title>"
  const clockMatch = raw.match(/^(?:(today|tomorrow)\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(.*)$/i);
  if (clockMatch) {
    const [, dayWord, hhRaw, mmRaw, ampm, rest] = clockMatch;
    let hours = parseInt(hhRaw, 10);
    const mins = mmRaw ? parseInt(mmRaw, 10) : 0;
    if (ampm.toLowerCase() === 'pm' && hours < 12) hours += 12;
    if (ampm.toLowerCase() === 'am' && hours === 12) hours = 0;

    const target = new Date();
    target.setHours(hours, mins, 0, 0);
    if (dayWord?.toLowerCase() === 'tomorrow' || (!dayWord && target.getTime() <= Date.now())) {
      target.setDate(target.getDate() + 1);
    }

    return {
      scheduledTime: formatLocal(target),
      timestampMs: target.getTime(),
      title: (rest || '').replace(/^(?:for|to|-|:)\s*/i, '').trim() || 'Squad Sync',
      meetingLink,
    };
  }

  return null;
}

// ─── Unified "What's New" Changelog Builder (Single Source of Truth) ─────────

/**
 * Builds the canonical "What's New" / upgrade brief used by both `/whatsnew`
 * and `/activate` re-activation so both messages never drift out of sync.
 */
export function buildWhatsNewMessage(botDisplayName = 'D', { isReactivation = false, chatName = '', isDM = false } = {}) {
  const header = isReactivation
    ? (isDM
        ? `⚡ *${botDisplayName} is Back & Upgraded!* 🇳🇬✨\n━━━━━━━━━━━━━━━━━━━━━━━━━━\nHey *${chatName || 'teammate'}*! I'm re-activated and ready to roll.\n\n`
        : `⚡ *${botDisplayName} is Re-Activated & Upgraded!* 🇳🇬🚀\n━━━━━━━━━━━━━━━━━━━━━━━━━━\nWhat's good *${chatName || 'squad'}*! I'm back, refreshed, and locked in with new superpowers.\n\n`)
    : `🚀 *What's New in ${botDisplayName} 2.0* 🇳🇬✨\n━━━━━━━━━━━━━━━━━━━━━━━━━━\nHere are all the latest upgrades running in my system:\n\n`;

  const body =
    `🎨 *AI Image Generation (/imagine):*\n` +
    `• Type */imagine [prompt]* or ask "@${botDisplayName} generate an image of..." — I generate and send images right in chat!\n\n` +
    `📄 *Instant PDF Document Creation (/pdf):*\n` +
    `• */pdf tasks* exports our sprint board to PDF, or swipe-reply */pdf* to any notes/PRD (or ask me naturally) to receive a clean downloadable \`.pdf\`!\n\n` +
    `📞 *Squad Call Scheduling (/call & /videocall):*\n` +
    `• */call in 30 mins Sprint Sync* or ask "@${botDisplayName} schedule a video call for 4pm" — drops a native WhatsApp Scheduled Call card + 15-min & start-time alerts!\n\n` +
    `🗳️ *Native Poll Voting & Quote Vision:*\n` +
    `• Swipe-reply to any poll with "@${botDisplayName} vote" and I tap an option natively! Reply to any message and tag me to read quoted context.\n\n` +
    `🎥 *Video Analysis & Voice Note Meeting Recaps:*\n` +
    `• Send short demo videos (<10 MB) for feedback, or drop a voice note with "@${botDisplayName} recap this".\n\n` +
    `🌅 *Daily Focus (/myday), Profile (/profile) & Skill Matchmaker (/whois):*\n` +
    `• */myday* for your daily game plan · */profile* to check your stored details · */whois [skill]* to find squad experts.\n\n` +
    `🎛️ *Group Modes & Controls:*\n` +
    `• */mode sprint | normal | quiet* · */pause* · */resume* · */forget project [name]* · */vibe*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `_Type */help* for all shortcuts, or tag @${botDisplayName} anytime!_ 💪🔥`;

  return header + body;
}

// ─── Main handler ─────────────────────────────────────────────────────────────

/**
 * Primary message handler — registered with whatsapp.js via onMessage().
 * Called for every message in the allowed group.
 *
 * @param {object} sock - Active Baileys socket.
 * @param {object} msg  - Baileys message object.
 */
export async function handleMessage(sock, msg) {
  const m = msg.message;
  const remoteJid = msg.key.remoteJid;
  const isGroup = remoteJid?.endsWith('@g.us');
  const isDM = !isGroup;

  // Handle lightweight reaction & poll vote tracking before filtering protocol events
  if (!m) return;

  if (m.reactionMessage) {
    const senderJid = msg.key.participant || msg.key.remoteJid || msg.participant || '';
    const senderName = msg.pushName || senderJid.split('@')[0];
    const targetMsgId = m.reactionMessage.key?.id || '';
    const emoji = m.reactionMessage.text || '';
    if (emoji && targetMsgId) {
      try {
        recordReaction({
          group_jid: remoteJid || '',
          target_msg_id: targetMsgId,
          sender_jid: senderJid,
          sender_name: senderName,
          emoji,
        });
        // Quietly audit 👍 / ✅ acknowledgements on messages referencing a task #ID
        if (emoji === '👍' || emoji === '✅') {
          const targetMsg = getMessageByMsgId(targetMsgId);
          const taskMatch = targetMsg?.content?.match(/#(\d+)/);
          if (taskMatch) {
            logAudit({
              action: 'REACTION_ACK',
              entity_type: 'task',
              entity_id: taskMatch[1],
              details: `Reacted ${emoji} to task #${taskMatch[1]}`,
              performed_by: senderName,
              group_jid: remoteJid || '',
            });
          }
        }
      } catch (err) {
        console.warn('[Handler] Reaction tracking notice:', err.message);
      }
    }
    return;
  }

  if (m.pollUpdateMessage) {
    const senderJid = msg.key.participant || msg.key.remoteJid || msg.participant || '';
    const senderName = msg.pushName || senderJid.split('@')[0];
    const pollMsgId = m.pollUpdateMessage.pollCreationMessageKey?.id || '';
    if (pollMsgId && senderJid) {
      try {
        const trackedPoll = getPollByMsgId(pollMsgId);
        if (trackedPoll) {
          recordPollVote({
            group_jid: remoteJid || trackedPoll.group_jid,
            poll_msg_id: pollMsgId,
            voter_jid: senderJid,
            voter_name: senderName,
            selected_options: 'voted',
          });
        }
      } catch (err) {
        console.warn('[Handler] Poll vote tracking notice:', err.message);
      }
    }
    return;
  }

  // Ignore protocol updates and key distribution notifications
  if (m.protocolMessage || m.senderKeyDistributionMessage) {
    return;
  }

  // Capture incoming polls along with their messageSecret so D can cast native votes later
  const unwrappedForPoll = getUnwrappedMessage(msg);
  const incomingPoll =
    unwrappedForPoll?.pollCreationMessage ||
    unwrappedForPoll?.pollCreationMessageV2 ||
    unwrappedForPoll?.pollCreationMessageV3;

  if (incomingPoll && msg.key?.id) {
    try {
      const pollCreator = msg.key.participant || msg.key.remoteJid || '';
      const pollSecret =
        m.messageContextInfo?.messageSecret ||
        unwrappedForPoll?.messageContextInfo?.messageSecret ||
        '';
      const pollOptions = (incomingPoll.options || []).map((o) => o.optionName).filter(Boolean);
      recordPollCreated({
        group_jid: remoteJid || '',
        poll_msg_id: msg.key.id,
        question: incomingPoll.name || 'Poll',
        options: pollOptions,
        poll_type: 'general',
        creator_jid: pollCreator,
        from_me: !!msg.key.fromMe,
        message_secret: pollSecret,
        selectable_count: incomingPoll.selectableOptionsCount || 1,
      });
      console.log(`[Handler] 📊 Captured incoming poll "${incomingPoll.name}" (${msg.key.id}) — secret saved: ${!!pollSecret}`);
    } catch (pollCapErr) {
      console.warn('[Handler] Failed to capture incoming poll:', pollCapErr.message);
    }
    // Log the poll into message history and stop (no unsolicited reply to a bare poll)
    logMessage({
      group_jid: remoteJid,
      sender_name: msg.pushName || (msg.key.participant || remoteJid || '').split('@')[0],
      sender_jid: msg.key.participant || remoteJid || '',
      content: `[Poll: "${incomingPoll.name || 'Untitled'}"]`,
      has_media: false,
      msg_id: msg.key.id,
    });
    return;
  }

  // ── Extract sender info ──────────────────────────────────────────────────

  const senderJid =
    msg.key.participant ||
    msg.key.remoteJid ||
    msg.participant ||
    '';

  const senderName = msg.pushName || senderJid.split('@')[0];
  const text = extractMessageText(msg).trim();
  const mediaObj = getMediaAttachment(msg);
  const hasMedia = !!mediaObj;

  // If there is neither text nor media, ignore it
  if (!text && !hasMedia) {
    return;
  }

  // ── 1. Auto-register member ──────────────────────────────────────────────

  if (senderJid) {
    ensureMemberExists(senderJid, senderName);
  }

  // ── 2. Passive log ───────────────────────────────────────────────────────

  logMessage({
    group_jid: remoteJid,
    sender_name: senderName,
    sender_jid: senderJid,
    content: text || (hasMedia ? `[${mediaObj.type}]` : '[media]'),
    has_media: hasMedia,
    msg_id: msg.key?.id || '',
  });

  // ── 2b. Auto-archive project links into Vault ─────────────────────────────
  if (text) {
    extractAndSaveResources(remoteJid, text, senderName, senderJid);
  }

  // ── 2c. Pause gate — if bot is paused, only allow /resume ────────────────
  if (isChatPaused(remoteJid)) {
    const botNameLower = (process.env.BOT_NAME || 'd').toLowerCase();
    const botNormalizedJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
    const botPhone = botNormalizedJid ? botNormalizedJid.split('@')[0] : null;
    const stripped = stripTriggerPrefix(text, botPhone).toLowerCase().trim();
    const rawLower = text.toLowerCase().trim();

    const isResume =
      rawLower === '/resume' ||
      rawLower === '/wake' ||
      rawLower === '/unpause' ||
      rawLower === 'resume' ||
      rawLower === 'wake' ||
      rawLower === 'unpause' ||
      rawLower === `@bot resume` ||
      rawLower === `/bot resume` ||
      rawLower === `@${botNameLower} resume` ||
      rawLower === `/${botNameLower} resume` ||
      rawLower === `${botNameLower} resume` ||
      rawLower.startsWith('/resume') ||
      rawLower.startsWith('resume') ||
      stripped === 'resume' ||
      stripped === '/resume' ||
      stripped === 'wake' ||
      stripped === '/wake' ||
      stripped === 'unpause' ||
      stripped === '/unpause';

    if (isResume) {
      resumeChat(remoteJid);
      const botDisplayName = process.env.BOT_NAME || 'D';
      await sendSafeMessage(
        sock, remoteJid,
        `✅ *${botDisplayName} is back online!* 🚀\n_Missed me? Let's go — what did I miss?_`,
        msg
      );
    }
    // Silently ignore everything else while paused
    return;
  }

  // ── 3. Increment organic cooldown counter ────────────────────────────────

  cooldown.messagesSinceLastChimeIn++;

  // ── 4. Deterministic Fast Slash Commands (zero latency, zero AI cost) ────

  const cmd = text.toLowerCase().trim();
  const botNameLower = (process.env.BOT_NAME || 'D').toLowerCase();

  const isCommand = (name) =>
    cmd === `/${name}` ||
    cmd === `@bot ${name}` ||
    cmd === `/bot ${name}` ||
    cmd === `@${botNameLower} ${name}` ||
    cmd === `/${botNameLower} ${name}` ||
    (isDM && cmd === name);

  const isCommandWithArg = (name) =>
    cmd.startsWith(`/${name}`) ||
    cmd.startsWith(`@bot ${name}`) ||
    cmd.startsWith(`/bot ${name}`) ||
    cmd.startsWith(`@${botNameLower} ${name}`) ||
    cmd.startsWith(`/${botNameLower} ${name}`) ||
    (isDM && (cmd.startsWith(`${name} `) || cmd === name));

  // ── Activation / Onboarding Command ──────────────────────────────────────
  if (isCommand('activate') || isCommand('start') || isCommand('init')) {
    const wasAlreadyAuthorized = isChatAuthorized(remoteJid);

    let chatName = senderName;
    if (isGroup) {
      try {
        const metadata = await sock.groupMetadata(remoteJid);
        chatName = metadata?.subject || 'Tech Squad';
      } catch (_) {
        chatName = 'Tech Squad';
      }
    }

    authorizeChat({
      jid: remoteJid,
      name: chatName,
      chat_type: isGroup ? 'group' : 'dm',
      added_by: senderName,
    });

    const botDisplayName = process.env.BOT_NAME || 'D';

    if (isGroup) {
      if (wasAlreadyAuthorized) {
        const reactivationMsg = buildWhatsNewMessage(botDisplayName, {
          isReactivation: true,
          chatName,
          isDM: false,
        });
        await sendSafeMessage(sock, remoteJid, reactivationMsg, msg);
        return;
      }

      const welcome =
        `Yo squad! *${botDisplayName}* is in the building 🇳🇬🚀\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `I'm *${botDisplayName}* — your active teammate for *${chatName}*.\n` +
        `I'm here to plan with you guys, track tasks, debug issues, and make sure nobody is slacking.\n\n` +
        `👋 *Make we know who and who dey inside this space sharp sharp:*\n` +
        `Drop a quick intro (or just reply naturally):\n` +
        `• *Name / Alias*\n` +
        `• *Role* (Frontend, Backend, Mobile, UI/UX, DevOps, Lead, etc.)\n` +
        `• *Stack / Tools* (React, Node, Python, Figma, Flutter, etc.)\n` +
        `• *What you're cooking right now*\n\n` +
        `_I'll remember everyone automatically in my directory — zero stress!_ 💪\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `🛠️ *What I got you guys covered on:*\n` +
        `• ☀️ *Morning Standups:* 8:00 AM daily brief to start the day sharp.\n` +
        `• 🎯 *Accountability Check:* 2:00 PM check-in on overdue tasks & blockers (no dulling!).\n` +
        `• 📈 *Weekly Retros:* 5:00 PM every Friday to celebrate what got shipped.\n` +
        `• 🚨 *Struggle Detection:* I step in with ideas or suggestions if things get stuck.\n` +
        `• 🗳️ *Team Polls:* Instant polls to make quick decisions.\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `⚡ *Quick Shortcuts:*\n` +
        `• */tasks* — See all open squad tasks\n` +
        `• */standup* — Drop a standup brief anytime\n` +
        `• */poll "Question" "Opt 1" "Opt 2"* — Create a poll\n` +
        `• */countdown* — Check upcoming deadline clocks\n` +
        `• */done #ID* — Tick off a task when you finish\n` +
        `• */help* — See all available shortcuts\n\n` +
        `_You can tag @${botDisplayName}, reply to my messages, or just talk normally in the group — I dey listen. Let's build!_ 🚀`;

      await sendSafeMessage(sock, remoteJid, welcome, msg);
    } else {
      if (wasAlreadyAuthorized) {
        const reactivationDM = buildWhatsNewMessage(botDisplayName, {
          isReactivation: true,
          chatName: senderName,
          isDM: true,
        });
        await sendSafeMessage(sock, remoteJid, reactivationDM, msg);
        return;
      }

      const welcomeDM =
        `Hey *${senderName}*! I'm *${botDisplayName}* 🇳🇬✨\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `We're officially connected 1-on-1. Think of me as your personal partner in crime — here to bounce ideas with, organize your tasks, set reminders, debug code, or just keep you productive without the noise.\n\n` +
        `👋 *Quick check-in so I know your vibe:*\n` +
        `Tell me a little about yourself:\n` +
        `• *Role:* (Frontend, Backend, Design, Mobile, PM, etc.)\n` +
        `• *Stack / Tools:* What you love working with\n` +
        `• *Current Focus:* What you're building right now\n` +
        `_Example: "Role: Backend, Stack: Node & Postgres, Focus: Building the payment flow"_\n` +
        `↳ _I'll save your profile automatically so my help is always personalized to your style!_\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `🛠️ *What you can use me for here:*\n` +
        `• 💡 *Brainstorm & Fix Bugs:* Paste any code, error, or idea — we'll figure it out together.\n` +
        `• 📋 *Personal To-Dos:* Manage your private tasks without cluttering group chats.\n` +
        `• ⏰ *Quick Reminders:* Set reminders so you don't forget things (\`/remind in 30 mins to...\`).\n` +
        `• 💾 *Snippet Vault:* Save useful code or notes and grab them whenever you need them.\n` +
        `• ⏳ *Deadlines & Countdowns:* Keep track of sprint goals & hackathon clocks.\n` +
        `• 🎙️ *Voice Notes:* Send me voice notes if you're lazy to type — I listen!\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `⚡ *Your Quick Shortcuts:*\n` +
        `• */mytasks* (or just \`mytasks\`) — See your open tasks\n` +
        `• */done #ID* — Tick off a completed task\n` +
        `• */remind in [time] to [action]* — e.g. \`/remind in 45 mins to push code\`\n` +
        `• */snippet save <Title> \`\`\`code\`\`\`* — Save useful code\n` +
        `• */snippet [search]* — Search your saved snippets\n` +
        `• */countdown* — Live countdown to deadlines\n` +
        `• */help* — See everything I can do\n\n` +
        `_Just chat with me like a teammate. What are you working on today?_ 🚀`;

      await sendSafeMessage(sock, remoteJid, welcomeDM, msg);
    }
    return;
  }

  // ── Auto Member Intro Detection & Storage ────────────────────────────────
  const introData = parseMemberIntro(text);
  if (introData && (introData.role || introData.skills)) {
    const memberName = introData.name || senderName || senderJid.split('@')[0];
    const member = upsertMember({
      jid: senderJid,
      name: memberName,
      role: introData.role,
      skills: introData.skills,
      bio_notes: introData.bio,
      email: introData.email,
    });

    const isPhone = senderJid.endsWith('@s.whatsapp.net');
    const tag = isPhone ? `@${senderJid.split('@')[0]}` : member.name;
    const mention = isPhone ? [senderJid] : [];

    const dmTip = isDM
      ? `\n💡 *Tip:* Type */mytasks* to view your tasks, */remind in 30 mins to [action]* for reminders, or paste code here to debug anytime!`
      : '';

    const confirmMsg =
      `✅ *Profile Saved for ${tag}!* 👤\n\n` +
      `• *Name:* ${member.name}\n` +
      (member.email ? `• *Email:* ${member.email}\n` : '') +
      `• *Role:* ${member.role || 'Teammate'}\n` +
      `• *Skills:* ${member.skills || 'General Engineering'}\n` +
      (member.bio_notes ? `• *Focus:* ${member.bio_notes}\n` : '') +
      `\n_You're officially registered in the Team Directory! I'll keep your skills in mind when delegating tasks and reviewing architecture._ 🚀` +
      dmTip;

    await sendSafeMessage(sock, remoteJid, confirmMsg, msg, mention);
    return;
  }

  // Help command
  if (isCommand('help') || isCommand('commands')) {
    const botName = process.env.BOT_NAME || 'D';
    const helpText =
      `🤖 *${botName} Commands & Quick Guide*\n\n` +
      `*⚡ Fast Commands (Instant Response):*\n` +
      `• */whatsnew* — View D's latest features, upgrades & changelog\n` +
      `• */myday* — Your prioritized daily focus & game plan for today\n` +
      `• */profile* — View what D remembers about you (name, email, role, stack)\n` +
      `• */whois [skill]* — Find teammates who know a specific tech, stack or tool\n` +
      `• */activate* — Register & bring bot to life in a group or DM\n` +
      `• */tasks* — View all active open team tasks\n` +
      `• */deadlines* — View approaching project & hackathon deadlines\n` +
      `• */countdown* — Live countdown timer for all deadlines\n` +
      `• */mytasks* — Your personal task list (use in DM for privacy)\n` +
      `• */overdue* — Show all overdue tasks\n` +
      `• */blocked* — Show all blocked tasks\n` +
      `• */notes [keyword]* — Search or view saved project notes\n` +
      `• */snippet [keyword]* — Search saved code snippets & solutions\n` +
      `• */standup* — Generate an on-demand morning standup brief\n` +
      `• */recap [hours]* — Catch-up digest of what you missed (e.g. */recap 4*)\n` +
      `• */links [figma|repo|deploy|doc]* — View saved project resource vault\n` +
      `• */status* or */ping* — View bot uptime & health metrics\n` +
      `• */audit* — View recent team audit trail\n\n` +
      `*✅ Task Fast Commands:*\n` +
      `• */done #5* — Mark task #5 as done\n` +
      `• */progress #5* — Mark task #5 as in progress\n` +
      `• */block #5 [reason]* — Mark task #5 as blocked\n` +
      `• */assign #5 David* — Reassign task #5 to David\n` +
      `• */remind in 30 mins to [action]* — Set a personal reminder\n` +
      `• */poll "Question" "Opt 1" "Opt 2"* — Launch a native WhatsApp poll\n` +
      `• */vibe* — Launch a squad energy & burnout check poll\n\n` +
      `*🎨 Media, PDFs & Squad Calls:*\n` +
      `• */imagine [prompt]* — Generate & send an AI image right in chat\n` +
      `• */pdf tasks* — Export active & completed squad tasks as a PDF report\n` +
      `• */pdf [Title] | [Content]* — Create a formatted PDF (or reply */pdf* to any message)\n` +
      `• */call in 30 mins [Topic]* — Schedule a voice call (+ native WhatsApp call card)\n` +
      `• */videocall tomorrow 4pm [Topic]* — Schedule a video call\n` +
      `• */calls* — View upcoming scheduled calls (*/cancelcall #ID* to cancel)\n\n` +
      `*🎛️ Group Behaviour Modes (use /mode to check):*\n` +
      `• */mode sprint* — 🚀 *Sprint Mode*: Hyper-active! D joins every question, debate, and bug. Use during hackathons or deadline crunches.\n` +
      `• */mode normal* — ⚖️ *Normal Mode*: Balanced (default). Chimes in selectively on real blockers & questions.\n` +
      `• */mode quiet* — 🤫 *Quiet Mode*: Complete silence until you tag @${botName} directly or run a slash command. For deep focus sessions.\n\n` +
      `*🔇 Bot Control:*\n` +
      `• */pause* — Temporarily silence the bot completely (ignores all messages)\n` +
      `• */resume* — Wake the bot back up\n` +
      `• */forget project [name]* — Wipe all tasks, notes, resources & deadlines linked to a project name\n\n` +
      `*🧠 AI Assistant & Teammate:*\n` +
      `• Tag *@${botName}* or reply to any bot message to chat, debug, plan, or ask anything.\n` +
      `• Understands Nigerian English, Pidgin, sarcasm, and stickers 🎭\n` +
      `• Send voice notes 🎙️ to ask questions or assign tasks on the go.\n` +
      `• Send short videos 🎥 for analysis — demos, screen recordings, or funny clips (under 10 MB).\n` +
      `• Share flyers 📄, UI mockups 🖼️, or docs for automatic analysis.\n` +
      `• The bot will call out overdue tasks & inactive members — professionally but directly.`;
    await sendSafeMessage(sock, remoteJid, helpText, msg);
    return;
  }

  // What's new / changelog command
  if (isCommand('whatsnew') || isCommand('updates') || isCommand('changelog')) {
    const botDisplayName = process.env.BOT_NAME || 'D';
    const updatesMsg = buildWhatsNewMessage(botDisplayName, { isReactivation: false });
    await sendSafeMessage(sock, remoteJid, updatesMsg, msg);
    return;
  }

  // /profile — Inspect what D remembers about the sender (LID-safe)
  if (isCommand('profile') || isCommand('myprofile') || isCommand('me')) {
    const member = resolveMemberIdentity(senderJid, senderName);
    const myTasks = getTasksByMember(senderJid, senderName, remoteJid);
    const openCount = myTasks.filter((t) => t.status !== 'done').length;
    const isPhone = senderJid.endsWith('@s.whatsapp.net');

    const profileMsg =
      `👤 *Your Squad Profile*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Name:* ${member?.name || senderName}\n` +
      (member?.aliases ? `• *Aliases:* ${member.aliases}\n` : '') +
      `• *Email:* ${member?.email || '_Not saved yet_'}\n` +
      `• *Role:* ${member?.role || '_Not set yet_'}\n` +
      `• *Skills / Stack:* ${member?.skills || '_Not set yet_'}\n` +
      `• *Current Focus:* ${member?.bio_notes || '_Not set yet_'}\n` +
      (member?.extra_info ? `• *Extra Notes:* ${member.extra_info}\n` : '') +
      `• *Open Tasks:* ${openCount}\n` +
      `• *Tag Mode:* ${isPhone ? `@${senderJid.split('@')[0]} (Phone tag active)` : `${member?.name || senderName} (Name-only — WhatsApp privacy LID)`}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `_Want to update anything? Just tell @${process.env.BOT_NAME || 'D'} e.g. "My email is dev@company.com and I'm working on the payment API"._ 🚀`;

    await sendSafeMessage(sock, remoteJid, profileMsg, msg);
    return;
  }

  // Active tasks command
  if (isCommand('tasks')) {
    const tasks = getOpenTasks(remoteJid);
    if (tasks.length === 0) {
      await sendSafeMessage(sock, remoteJid, '🎉 *No open tasks!* The board is completely clear.', msg);
      return;
    }
    const taskLines = tasks
      .map((t) => {
        let assignee = t.assigned_to_name || 'Unassigned';
        if (t.assigned_to_jid && t.assigned_to_jid.endsWith('@s.whatsapp.net')) {
          assignee = `@${t.assigned_to_jid.split('@')[0]}`;
        }
        let due = '';
        if (t.due_date) {
          const cleanDue = t.due_date.replace('T', ' ');
          due = cleanDue.includes(':') ? ` | 📅 ${cleanDue}` : ` | 📅 ${cleanDue.slice(0, 10)}`;
        }
        const proj = t.project_name ? `[${t.project_name}] ` : '';
        return `• *#${t.id}* ${proj}*${t.title}*\n  ↳ Assignee: ${assignee} | Status: _${t.status}_${due}`;
      })
      .join('\n\n');

    const mentions = tasks
      .map((t) => t.assigned_to_jid)
      .filter((jid) => jid && jid.endsWith('@s.whatsapp.net'));
    const reply = `📋 *Active Tasks (${tasks.length})*\n\n${taskLines}\n\n_Tag @bot to assign, reassign, or update task status._`;
    await sendSafeMessage(sock, remoteJid, reply, msg, mentions);
    return;
  }

  // Upcoming deadlines command
  if (isCommand('deadlines')) {
    const deadlines = listDeadlines({ upcomingOnly: true, group_jid: remoteJid });
    if (deadlines.length === 0) {
      await sendSafeMessage(sock, remoteJid, '📅 *No upcoming deadlines recorded.*', msg);
      return;
    }
    const lines = deadlines
      .map((d) => {
        const desc = d.description ? `\n  ↳ ${d.description}` : '';
        return `• *[${d.category.toUpperCase()}] ${d.title}*\n  📅 Due: *${d.due_date}*${desc}`;
      })
      .join('\n\n');

    const reply = `⏰ *Upcoming Deadlines (${deadlines.length})*\n\n${lines}`;
    await sendSafeMessage(sock, remoteJid, reply, msg);
    return;
  }

  // Project notes command
  if (isCommandWithArg('notes')) {
    const query = text
      .replace(/^(\/notes|@bot\s+notes|\/bot\s+notes|@[a-zA-Z0-9_]+\s+notes|\/[a-zA-Z0-9_]+\s+notes)\s*/i, '')
      .trim();
    const notes = searchProjectNotes(query, remoteJid);
    if (notes.length === 0) {
      await sendSafeMessage(
        sock,
        remoteJid,
        `📝 No project notes found${query ? ` matching "${query}"` : ''}.`,
        msg
      );
      return;
    }
    const lines = notes
      .map((n) => {
        const by = n.added_by ? ` (added by ${n.added_by})` : '';
        return `• *[${n.project_name}]* ${n.note}${by}`;
      })
      .join('\n\n');

    const reply = `📝 *Project Notes${query ? ` for "${query}"` : ''}*\n\n${lines}`;
    await sendSafeMessage(sock, remoteJid, reply, msg);
    return;
  }

  // Status / Ping command
  if (isCommand('status') || isCommand('ping')) {
    const uptimeSec = Math.floor(process.uptime());
    const hours = Math.floor(uptimeSec / 3600);
    const minutes = Math.floor((uptimeSec % 3600) / 60);
    const seconds = uptimeSec % 60;
    const uptimeStr = `${hours}h ${minutes}m ${seconds}s`;

    const membersCount = getAllMembers().length;
    const openTasksCount = getOpenTasks(remoteJid).length;
    const deadlinesCount = listDeadlines({ upcomingOnly: true, group_jid: remoteJid }).length;

    const reply =
      `🤖 *${process.env.BOT_NAME || 'D'} Status & Health* 🟢\n\n` +
      `• *Status:* Online & Operational\n` +
      `• *Uptime:* ${uptimeStr}\n` +
      `• *Team Members:* ${membersCount} registered\n` +
      `• *Open Tasks:* ${openTasksCount}\n` +
      `• *Upcoming Deadlines:* ${deadlinesCount}\n` +
      `• *Timezone:* ${process.env.TIMEZONE || 'Africa/Lagos'}\n\n` +
      `_All systems green. We move! 🚀_`;
    await sendSafeMessage(sock, remoteJid, reply, msg);
    return;
  }

  // On-demand standup command
  if (isCommand('standup')) {
    await sendSafeMessage(sock, remoteJid, '⏳ _Generating on-demand standup brief… make we check the board sharp sharp._', msg);
    try {
      const last24h = getMessagesSince(remoteJid, 24);
      const openTasks = getOpenTasks(remoteJid);
      const deadlines = getUpcomingDeadlines(remoteJid);
      const brief = await generateStandupBrief(remoteJid, last24h, openTasks, deadlines);
      const mentions = openTasks.map((t) => t.assigned_to_jid).filter(Boolean);
      await sendSafeMessage(sock, remoteJid, brief, msg, mentions);
    } catch (err) {
      await sendSafeMessage(sock, remoteJid, `❌ Standup generation failed: ${err.message}`, msg);
    }
    return;
  }

  // ── Fast Task Commands ────────────────────────────────────────────────────

  // /done #ID — mark a task as done
  const doneMatch = cmd.match(/^(?:\/done|@bot done|\/bot done|@[a-z0-9_]+ done)\s+#?(\d+)$/i);
  if (doneMatch) {
    const taskId = parseInt(doneMatch[1], 10);
    const task = updateTaskStatus(taskId, 'done');
    if (!task) {
      await sendSafeMessage(sock, remoteJid, `❌ Task *#${taskId}* not found.`, msg);
    } else {
      await sendSafeMessage(
        sock, remoteJid,
        `✅ *Task #${taskId} marked as done!*\n\n*${task.title}*\n_Nice work! We move. 🚀_`,
        msg
      );
    }
    return;
  }

  // /progress #ID — mark as in_progress
  const progressMatch = cmd.match(/^(?:\/progress|@bot progress|\/bot progress|@[a-z0-9_]+ progress)\s+#?(\d+)$/i);
  if (progressMatch) {
    const taskId = parseInt(progressMatch[1], 10);
    const task = updateTaskStatus(taskId, 'in_progress');
    if (!task) {
      await sendSafeMessage(sock, remoteJid, `❌ Task *#${taskId}* not found.`, msg);
    } else {
      await sendSafeMessage(
        sock, remoteJid,
        `🔄 *Task #${taskId} is now In Progress!*\n\n*${task.title}*\n_Let's get it! 💪_`,
        msg
      );
    }
    return;
  }

  // /block #ID [reason] — mark as blocked with optional reason
  const blockMatch = text.match(/^(?:\/block|@bot block|\/bot block|@[a-z0-9_]+ block)\s+#?(\d+)(?:\s+(.+))?$/i);
  if (blockMatch) {
    const taskId = parseInt(blockMatch[1], 10);
    const reason = blockMatch[2]?.trim() || '';
    const task = setTaskBlockReason(taskId, reason);
    if (!task) {
      await sendSafeMessage(sock, remoteJid, `❌ Task *#${taskId}* not found.`, msg);
    } else {
      const reasonText = reason ? `\n🔒 *Blocker:* ${reason}` : '';
      await sendSafeMessage(
        sock, remoteJid,
        `🔴 *Task #${taskId} marked as Blocked*\n\n*${task.title}*${reasonText}\n\n_Tag @bot to get help unblocking this._`,
        msg
      );
    }
    return;
  }

  // /assign #ID [name] — reassign task to a member
  const assignFastMatch = text.match(/^(?:\/assign|@bot assign|\/bot assign|@[a-z0-9_]+ assign)\s+#?(\d+)\s+(.+)$/i);
  if (assignFastMatch) {
    const taskId = parseInt(assignFastMatch[1], 10);
    const nameQuery = assignFastMatch[2].trim();
    const foundMember = findMemberByName(nameQuery);
    if (!foundMember) {
      await sendSafeMessage(sock, remoteJid, `❌ Couldn't find a team member matching *"${nameQuery}"*. Check /tasks for current assignees or ask @bot to assign by name.`, msg);
    } else {
      const task = reassignTask(taskId, { assigned_to_jid: foundMember.jid, assigned_to_name: foundMember.name });
      if (!task) {
        await sendSafeMessage(sock, remoteJid, `❌ Task *#${taskId}* not found.`, msg);
      } else {
        const mention = foundMember.jid.endsWith('@s.whatsapp.net') ? [`${foundMember.jid}`] : [];
        const tag = foundMember.jid.endsWith('@s.whatsapp.net') ? `@${foundMember.jid.split('@')[0]}` : foundMember.name;
        await sendSafeMessage(
          sock, remoteJid,
          `🔁 *Task #${taskId} Reassigned!*\n\n*${task.title}*\n↳ Now assigned to ${tag}\n\n_${foundMember.name}, the ball is in your court. We dey count on you! 💪_`,
          msg, mention
        );
        // DM the newly assigned member
        if (foundMember.jid.endsWith('@s.whatsapp.net') && foundMember.jid !== senderJid) {
          try {
            await sendSafeMessage(
              sock, foundMember.jid,
              `👋 Hey *${foundMember.name}*!\n\nYou've been reassigned to task *#${task.id}: ${task.title}*${task.project_name ? ` (${task.project_name})` : ''}${task.due_date ? `\n📅 Due: ${task.due_date}` : ''}.\n\nDrop an update in the group when you start. Let's move! 🚀`,
              null
            );
          } catch (_) { /* DM might fail if they haven't messaged the bot */ }
        }
      }
    }
    return;
  }

  // /mytasks — personal task list (works in DM and group)
  if (isCommand('mytasks')) {
    const myJid = senderJid;
    const myTasks = getTasksByMember(myJid, senderName, remoteJid);
    if (myTasks.length === 0) {
      await sendSafeMessage(sock, remoteJid, `🎉 *No tasks assigned to you!* The board is clear for you right now.`, msg);
    } else {
      const open = myTasks.filter((t) => t.status !== 'done');
      const done = myTasks.filter((t) => t.status === 'done');
      const formatLine = (t) => {
        const icon = t.status === 'done' ? '✅' : t.status === 'blocked' ? '🔴' : t.status === 'in_progress' ? '🔄' : '⏳';
        const due = t.due_date ? ` | 📅 ${t.due_date.slice(0, 16)}` : '';
        const blocker = t.block_reason ? `\n  🔒 ${t.block_reason}` : '';
        const proj = t.project_name ? ` [${t.project_name}]` : '';
        return `${icon} *#${t.id}*${proj} ${t.title}${due}${blocker}`;
      };
      let reply = `📋 *Your Tasks, ${senderName}*\n\n`;
      if (open.length > 0) reply += `*Open (${open.length}):*\n${open.map(formatLine).join('\n')}\n\n`;
      if (done.length > 0) reply += `*Done (${done.length}):*\n${done.slice(0, 5).map(formatLine).join('\n')}`;
      reply = reply.trim();
      await sendSafeMessage(sock, remoteJid, reply, msg);
    }
    return;
  }

  // /myday — prioritized personal daily game plan (Feature 2)
  if (isCommand('myday')) {
    const myTasks = getTasksByMember(senderJid, senderName, remoteJid);
    const open = myTasks.filter((t) => t.status !== 'done');
    const overdue = open.filter((t) => t.due_date && new Date(t.due_date).getTime() < Date.now());
    const inProgress = open.filter((t) => t.status === 'in_progress');
    const blocked = open.filter((t) => t.status === 'blocked');
    const upcomingDeadlines = getUpcomingDeadlines(remoteJid).slice(0, 3);

    const tz = process.env.TIMEZONE || 'Africa/Lagos';
    const dateStr = new Intl.DateTimeFormat('en-NG', {
      timeZone: tz,
      dateStyle: 'full',
    }).format(new Date());

    if (open.length === 0) {
      const freeMsg =
        `🌅 *Daily Game Plan for ${senderName}* 🇳🇬✨\n` +
        `📅 ${dateStr}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `You have *zero open tasks* assigned to you right now! 🎉 The board is clean.\n\n` +
        `💡 *Quick Suggestions:*\n` +
        `• Check squad backlog with */tasks* to pick up unassigned items\n` +
        `• Check sprint clocks with */countdown*\n` +
        `• Focus on deep learning or architecture today!\n\n` +
        `_Need anything? Just tag @D or chat with me anytime._ 🚀`;
      await sendSafeMessage(sock, remoteJid, freeMsg, msg);
      return;
    }

    let planMsg =
      `🌅 *Your Daily Game Plan, ${senderName}* 🇳🇬🎯\n` +
      `📅 ${dateStr}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;

    if (overdue.length > 0) {
      planMsg += `🚨 *CRITICAL / OVERDUE (${overdue.length}):*\n`;
      for (const t of overdue) {
        const proj = t.project_name ? ` [${t.project_name}]` : '';
        planMsg += `• ⚠️ *#${t.id}*${proj} ${t.title} (due: ${t.due_date.slice(0, 16)})\n`;
      }
      planMsg += '\n';
    }

    if (inProgress.length > 0) {
      planMsg += `🔥 *In-Flight Focus (${inProgress.length}):*\n`;
      for (const t of inProgress) {
        const proj = t.project_name ? ` [${t.project_name}]` : '';
        planMsg += `• 🔄 *#${t.id}*${proj} ${t.title}\n`;
      }
      planMsg += '\n';
    }

    const todo = open.filter((t) => t.status === 'todo');
    if (todo.length > 0) {
      planMsg += `📋 *Up Next Today (${todo.length}):*\n`;
      for (const t of todo.slice(0, 4)) {
        const proj = t.project_name ? ` [${t.project_name}]` : '';
        const due = t.due_date ? ` (due: ${t.due_date.slice(0, 16)})` : '';
        planMsg += `• ⏳ *#${t.id}*${proj} ${t.title}${due}\n`;
      }
      if (todo.length > 4) planMsg += `  _...and ${todo.length - 4} more on your /mytasks list_\n`;
      planMsg += '\n';
    }

    if (blocked.length > 0) {
      planMsg += `🛑 *Blocked Watchlist (${blocked.length}):*\n`;
      for (const t of blocked) {
        const reason = t.block_reason ? ` — ${t.block_reason}` : '';
        planMsg += `• 🔴 *#${t.id}* ${t.title}${reason}\n`;
      }
      planMsg += '\n';
    }

    if (upcomingDeadlines.length > 0) {
      planMsg += `⏳ *Approaching Deadlines:*\n`;
      for (const d of upcomingDeadlines) {
        const diffMs = new Date(d.due_date).getTime() - Date.now();
        let remaining = '';
        if (diffMs > 0) {
          const days = Math.floor(diffMs / 86400000);
          const hrs = Math.floor((diffMs % 86400000) / 3600000);
          remaining = ` (${days}d ${hrs}h left)`;
        } else {
          remaining = ' [OVERDUE]';
        }
        planMsg += `• 📅 ${d.title}${remaining}\n`;
      }
      planMsg += '\n';
    }

    planMsg +=
      `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `💡 *D's Take:* Tackle the blockers & in-progress work first, then roll into the backlog. Lock in and let's clear this board! 💪`;

    await sendSafeMessage(sock, remoteJid, planMsg, msg);
    return;
  }

  // /whois, /skills, /who — Teammate Skill & Expert Matchmaker (Feature 4)
  if (isCommandWithArg('whois') || isCommandWithArg('skills') || isCommandWithArg('who')) {
    const rawArg = text.replace(/^(?:\/(?:whois|skills|who)|@bot (?:whois|skills|who)|\/bot (?:whois|skills|who)|@[a-zA-Z0-9_]+ (?:whois|skills|who)|(?:whois|skills|who))\s*/i, '').trim();
    if (!rawArg) {
      await sendSafeMessage(sock, remoteJid, `💡 *Usage:* */whois [technology/skill/topic]*\n_Example: \`/whois docker\`, \`/whois figma\`, \`/whois react\`_`, msg);
      return;
    }

    const matches = searchMembersBySkill(rawArg);
    if (matches.length === 0) {
      await sendSafeMessage(
        sock,
        remoteJid,
        `🔍 *No teammate found for "${rawArg}"* in our directory yet! 😅\n\n` +
        `If you or someone in the squad handles this, drop a quick intro like:\n` +
        `• *Role:* [Your Role]\n` +
        `• *Stack:* [Skills including ${rawArg}]\n` +
        `↳ _I'll save it automatically so everyone knows who to call!_ 🚀`,
        msg
      );
      return;
    }

    const lines = matches.map((m) => {
      const isPhone = m.jid && m.jid.endsWith('@s.whatsapp.net');
      const tag = isPhone ? `@${m.jid.split('@')[0]}` : m.name;
      const role = m.role ? ` | *${m.role}*` : '';
      const skills = m.skills ? `\n  🛠️ *Skills:* ${m.skills}` : '';
      const focus = m.bio_notes ? `\n  🎯 *Focus:* ${m.bio_notes}` : '';
      const email = m.email ? `\n  📧 *Email:* ${m.email}` : '';
      return `• *${m.name}* (${tag})${role}${skills}${focus}${email}`;
    }).join('\n\n');

    const mentionJids = matches
      .filter((m) => m.jid && m.jid.endsWith('@s.whatsapp.net'))
      .map((m) => m.jid);

    const reply =
      `🔍 *Squad Experts for "${rawArg}" (${matches.length})*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      lines +
      `\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `_Reach out to any of them if you need a hand or architecture review!_ 🤝`;

    await sendSafeMessage(sock, remoteJid, reply, msg, mentionJids);
    return;
  }

  // /overdue — show all overdue tasks
  if (isCommand('overdue')) {
    const overdue = getOverdueTasks(remoteJid);
    if (overdue.length === 0) {
      await sendSafeMessage(sock, remoteJid, `✅ *No overdue tasks!* Everything is on track.`, msg);
    } else {
      const lines = overdue.map((t) => {
        let assignee = t.assigned_to_name || 'Unassigned';
        if (t.assigned_to_jid?.endsWith('@s.whatsapp.net')) {
          assignee = `@${t.assigned_to_jid.split('@')[0]}`;
        }
        return `⚠️ *#${t.id}* ${t.title}\n  ↳ ${assignee} | Was due: ${t.due_date?.slice(0, 16) || 'N/A'}`;
      }).join('\n\n');
      const mentions = overdue.map((t) => t.assigned_to_jid).filter((j) => j?.endsWith('@s.whatsapp.net'));
      await sendSafeMessage(sock, remoteJid, `🚨 *Overdue Tasks (${overdue.length})*\n\n${lines}\n\n_These need attention ASAP. Let's get them sorted!_`, msg, mentions);
    }
    return;
  }

  // /blocked — show all blocked tasks
  if (isCommand('blocked')) {
    const blocked = getBlockedTasks(remoteJid);
    if (blocked.length === 0) {
      await sendSafeMessage(sock, remoteJid, `✅ *No blocked tasks right now!*`, msg);
    } else {
      const lines = blocked.map((t) => {
        let assignee = t.assigned_to_name || 'Unassigned';
        const blocker = t.block_reason ? `\n  🔒 Reason: ${t.block_reason}` : '';
        return `🔴 *#${t.id}* ${t.title}\n  ↳ ${assignee}${blocker}`;
      }).join('\n\n');
      await sendSafeMessage(sock, remoteJid, `🔴 *Blocked Tasks (${blocked.length})*\n\n${lines}\n\n_Tag @bot to help unblock any of these._`, msg);
    }
    return;
  }

  // /countdown — Live countdown timers for deadlines
  if (isCommand('countdown')) {
    const deadlines = listDeadlines({ upcomingOnly: true, group_jid: remoteJid });
    if (deadlines.length === 0) {
      await sendSafeMessage(sock, remoteJid, '📅 *No upcoming deadlines on the radar!*', msg);
      return;
    }
    const lines = deadlines.map((d) => {
      const diffMs = new Date(d.due_date).getTime() - Date.now();
      let timer = '';
      if (diffMs > 0) {
        const days = Math.floor(diffMs / 86400000);
        const hours = Math.floor((diffMs % 86400000) / 3600000);
        const mins = Math.floor((diffMs % 3600000) / 60000);
        timer = `⏳ *${days}d ${hours}h ${mins}m left*`;
      } else {
        timer = `🚨 *OVERDUE!*`;
      }
      const desc = d.description ? `\n  ↳ 📝 ${d.description}` : '';
      return `• *[${d.category.toUpperCase()}] ${d.title}*\n  ↳ 📅 Due: ${d.due_date}\n  ↳ ${timer}${desc}`;
    }).join('\n\n');

    await sendSafeMessage(sock, remoteJid, `⏳ *Deadline Radar & Live Countdowns*\n\n${lines}\n\n_Make we push sharp sharp. Time waits for no engineer! 🚀_`, msg);
    return;
  }

  // /imagine, /image, /draw — Generate and send an AI image
  if (isCommandWithArg('imagine') || isCommandWithArg('image') || isCommandWithArg('draw')) {
    const promptArg = text
      .replace(/^(?:\/(?:imagine|image|draw)|@bot\s+(?:imagine|image|draw)|\/bot\s+(?:imagine|image|draw)|@[a-zA-Z0-9_]+\s+(?:imagine|image|draw)|(?:imagine|image|draw))\s*/i, '')
      .trim();

    if (!promptArg) {
      await sendSafeMessage(
        sock,
        remoteJid,
        `🎨 *How to generate an image:*\n\n` +
        `• \`/imagine minimalist fintech app logo in emerald green and gold\`\n` +
        `• \`/imagine futuristic Lagos tech hub at sunset, digital art\`\n\n` +
        `_Or just tag @${process.env.BOT_NAME || 'D'} and ask me to draw anything!_ ✨`,
        msg
      );
      return;
    }

    await sendSafeMessage(sock, remoteJid, `🎨 _Cooking up your image sharp sharp..._`, msg);
    try {
      const { buffer } = await generateImageBuffer(promptArg);
      await sendImageMessage(sock, remoteJid, buffer, {
        caption: `🎨 *${promptArg.slice(0, 140)}*`,
        quotedMsg: msg,
      });
    } catch (imgErr) {
      await sendSafeMessage(sock, remoteJid, `❌ Could not generate image right now: ${imgErr.message}`, msg);
    }
    return;
  }

  // /pdf — Export tasks report or convert text / quoted message into a downloadable PDF
  if (isCommandWithArg('pdf')) {
    const rawArg = text
      .replace(/^(?:\/pdf|@bot\s+pdf|\/bot\s+pdf|@[a-zA-Z0-9_]+\s+pdf|pdf)\s*/i, '')
      .trim();

    const quotedForPdf = extractQuotedMessage(msg);

    // 1. /pdf tasks -> Sprint & Tasks Report PDF
    if (rawArg.toLowerCase() === 'tasks' || rawArg.toLowerCase() === 'report') {
      const allTasks = listTasks({ group_jid: remoteJid });
      const open = allTasks.filter((t) => t.status !== 'done');
      const done = allTasks.filter((t) => t.status === 'done');
      const deadlines = listDeadlines({ upcomingOnly: true, group_jid: remoteJid });

      const openContent = open.length
        ? open.map((t) => `- [#${t.id}] ${t.title} | Assignee: ${t.assigned_to_name || 'Unassigned'} | Status: ${t.status}${t.due_date ? ` | Due: ${t.due_date}` : ''}`).join('\n')
        : 'No open tasks on the board.';

      const doneContent = done.length
        ? done.slice(0, 25).map((t) => `- [#${t.id}] ${t.title} (by ${t.assigned_to_name || 'Team'})`).join('\n')
        : 'No completed tasks recorded yet.';

      const deadlineContent = deadlines.length
        ? deadlines.map((d) => `- [${d.category.toUpperCase()}] ${d.title} — Due: ${d.due_date}${d.description ? ` (${d.description})` : ''}`).join('\n')
        : 'No upcoming deadlines.';

      const pdfBuf = buildPdfBuffer({
        title: 'Squad Tasks & Sprint Report',
        subtitle: `Generated for ${senderName}  |  Open: ${open.length}  |  Completed: ${done.length}`,
        sections: [
          { heading: `Open Tasks (${open.length})`, content: openContent },
          { heading: `Upcoming Deadlines (${deadlines.length})`, content: deadlineContent },
          { heading: `Recently Completed Tasks (${done.length})`, content: doneContent },
        ],
      });

      await sendDocumentMessage(sock, remoteJid, pdfBuf, {
        fileName: `Squad_Tasks_Report_${new Date().toISOString().slice(0, 10)}.pdf`,
        caption: `📄 *Squad Tasks & Sprint Report*\n_Open: ${open.length} · Completed: ${done.length} · Deadlines: ${deadlines.length}_`,
        quotedMsg: msg,
      });
      return;
    }

    // 2. Quoted message -> PDF (e.g. swipe-reply `/pdf Meeting Notes` to any message)
    if (quotedForPdf?.text && (!rawArg || !rawArg.includes('|'))) {
      const docTitle = rawArg || `Notes from ${quotedForPdf.senderName || 'Squad'}`;
      const cleanName = `${docTitle.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'Document'}.pdf`;
      const pdfBuf = buildPdfBuffer({
        title: docTitle,
        subtitle: `Source: ${quotedForPdf.senderName || 'Chat'}  |  Exported by ${senderName}`,
        rawText: quotedForPdf.text,
      });
      await sendDocumentMessage(sock, remoteJid, pdfBuf, {
        fileName: cleanName,
        caption: `📄 *${docTitle}*`,
        quotedMsg: msg,
      });
      return;
    }

    // 3. `/pdf Title | Body` or `/pdf Body`
    if (rawArg) {
      let docTitle = 'Squad Document';
      let docBody = rawArg;
      if (rawArg.includes('|')) {
        const idx = rawArg.indexOf('|');
        docTitle = rawArg.slice(0, idx).trim() || 'Squad Document';
        docBody = rawArg.slice(idx + 1).trim();
      } else {
        const firstLine = rawArg.split('\n')[0].trim();
        if (rawArg.includes('\n') && firstLine.length <= 60) {
          docTitle = firstLine;
          docBody = rawArg.slice(firstLine.length).trim();
        }
      }

      const cleanName = `${docTitle.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'Document'}.pdf`;
      const pdfBuf = buildPdfBuffer({
        title: docTitle,
        subtitle: `Created by ${senderName}`,
        rawText: docBody,
      });

      await sendDocumentMessage(sock, remoteJid, pdfBuf, {
        fileName: cleanName,
        caption: `📄 *${docTitle}*`,
        quotedMsg: msg,
      });
      return;
    }

    await sendSafeMessage(
      sock,
      remoteJid,
      `📄 *How to create a PDF:*\n\n` +
      `• */pdf tasks* — Export our active & completed tasks report as a PDF\n` +
      `• */pdf Project Spec | Here is the overview...* — Create a custom PDF\n` +
      `• *Swipe-reply* \`/pdf [Title]\` to any message in chat to turn it into a PDF\n\n` +
      `_Or ask @${process.env.BOT_NAME || 'D'} naturally: "Write a PRD for our auth service and send it as a PDF"!_ 🚀`,
      msg
    );
    return;
  }

  // /call & /videocall — Schedule a squad voice or video call
  if (isCommandWithArg('call') || isCommandWithArg('videocall') || isCommandWithArg('schedulecall')) {
    const isVideoCmd = /^(\/videocall|@bot\s+videocall|\/bot\s+videocall|@[a-zA-Z0-9_]+\s+videocall|videocall)\b/i.test(text.trim());
    const rawArg = text
      .replace(/^(?:\/(?:videocall|schedulecall|call)|@bot\s+(?:videocall|schedulecall|call)|\/bot\s+(?:videocall|schedulecall|call)|@[a-zA-Z0-9_]+\s+(?:videocall|schedulecall|call)|(?:videocall|schedulecall|call))\s*/i, '')
      .trim();

    const parsed = parseCallScheduleInput(rawArg);
    if (!parsed) {
      await sendSafeMessage(
        sock,
        remoteJid,
        `📞 *How to schedule a squad call:*\n\n` +
        `• \`/call in 30 mins Sprint Sync\`\n` +
        `• \`/videocall tomorrow 4pm Demo Rehearsal\`\n` +
        `• \`/call 5:30pm Backend Architecture https://meet.google.com/...\`\n` +
        `• \`/calls\` — View upcoming scheduled calls\n` +
        `• \`/cancelcall #ID\` — Cancel a scheduled call\n\n` +
        `_I'll drop a native WhatsApp Call card and alert the squad 15 mins before + right at start time!_ 🚀`,
        msg
      );
      return;
    }

    const callType = isVideoCmd || /\bvideo\b/i.test(parsed.title) ? 'video' : 'voice';
    const linkRes = await sendScheduledCallMessage(sock, remoteJid, {
      title: parsed.title,
      scheduledTimestampMs: parsed.timestampMs,
      callType,
      existingLink: parsed.meetingLink,
    });
    const finalLink = linkRes?.callLink || parsed.meetingLink || '';

    const callRecord = createScheduledCall({
      group_jid: remoteJid,
      title: parsed.title,
      call_type: callType,
      scheduled_time: parsed.scheduledTime,
      scheduled_ts_ms: parsed.timestampMs,
      meeting_link: finalLink,
      created_by_jid: senderJid,
      created_by_name: senderName,
    });

    const icon = callType === 'video' ? '📹' : '📞';
    const linkLine = finalLink
      ? `\n• *Join Link:* ${finalLink}`
      : `\n• *How to join:* Tap the group ${icon} call button at the top when I ping everyone!`;
    await sendSafeMessage(
      sock,
      remoteJid,
      `${icon} *Call Scheduled (#${callRecord.id})* ✅\n\n` +
      `• *Topic:* ${callRecord.title}\n` +
      `• *Type:* ${callType === 'video' ? 'Video Call 📹' : 'Voice Call 📞'}\n` +
      `• *When:* ${callRecord.scheduled_time}${linkLine}\n` +
      `• *Host:* ${senderName}\n\n` +
      `_I'll ping everyone 15 minutes before and right when it starts!_ 🔔`,
      msg
    );
    return;
  }

  // /calls — List upcoming scheduled calls
  if (isCommand('calls')) {
    const calls = listScheduledCalls(remoteJid);
    if (calls.length === 0) {
      await sendSafeMessage(sock, remoteJid, `📞 *No upcoming calls scheduled.*\n_Use \`/call in 30 mins [Topic]\` to book one!_`, msg);
      return;
    }
    const lines = calls.map((c) => {
      const icon = c.call_type === 'video' ? '📹' : '📞';
      const link = c.meeting_link ? `\n  ↳ 🔗 ${c.meeting_link}` : '';
      return `${icon} *#${c.id} ${c.title}* (${c.call_type})\n  ↳ 🕒 ${c.scheduled_time} · by _${c.created_by_name || 'Squad'}_${link}`;
    }).join('\n\n');
    await sendSafeMessage(
      sock,
      remoteJid,
      `📅 *Upcoming Scheduled Calls (${calls.length})*\n\n${lines}\n\n_Use \`/cancelcall #ID\` to cancel a call._`,
      msg
    );
    return;
  }

  // /cancelcall #ID — Cancel a scheduled call
  const cancelCallMatch = cmd.match(/^(?:\/cancelcall|@bot cancelcall|\/bot cancelcall|@[a-z0-9_]+ cancelcall|cancelcall)\s+#?(\d+)$/i);
  if (cancelCallMatch) {
    const callId = parseInt(cancelCallMatch[1], 10);
    const cancelled = cancelScheduledCall(callId, remoteJid);
    if (!cancelled) {
      await sendSafeMessage(sock, remoteJid, `❌ Scheduled call *#${callId}* not found.`, msg);
    } else {
      await sendSafeMessage(sock, remoteJid, `🗑️ *Call #${callId} ("${cancelled.title}") cancelled.*`, msg);
    }
    return;
  }

  // /poll "Question" "Option 1" "Option 2" ...
  if (isCommandWithArg('poll')) {
    const raw = text.replace(/^(\/poll|@bot\s+poll|\/bot\s+poll|@[a-zA-Z0-9_]+\s+poll|\/[a-zA-Z0-9_]+\s+poll)\s*/i, '').trim();
    const matches = [...raw.matchAll(/"([^"]+)"|'([^']+)'/g)];
    if (matches.length >= 3) {
      const question = matches[0][1] || matches[0][2];
      const options = matches.slice(1).map((m) => (m[1] || m[2]).trim()).filter(Boolean);
      const sent = await sendPollMessage(sock, remoteJid, question, options);
      if (sent?.key?.id) {
        recordPollCreated({
          group_jid: remoteJid,
          poll_msg_id: sent.key.id,
          question,
          options,
          poll_type: 'general',
          creator_jid: sock?.user?.id ? jidNormalizedUser(sock.user.id) : '',
          from_me: true,
          message_secret: sent._messageSecretBase64 || '',
          selectable_count: 1,
        });
      }
    } else {
      await sendSafeMessage(
        sock, remoteJid,
        `💡 *How to launch a poll:*\n\n\`/poll "Question" "Option 1" "Option 2" ["Option 3"]\`\n\n_Example:_\n\`/poll "Which DB should we use?" "Supabase" "PostgreSQL" "Firebase"\``,
        msg
      );
    }
    return;
  }

  // /vibe or /vibecheck — Launch squad vibe & burnout check poll (Feature 5)
  if (isCommand('vibe') || isCommand('vibecheck')) {
    const vibeQuestion = '⚡ Squad Vibe Check: How is sprint energy looking?';
    const vibeOptions = [
      '🔥 Cooking with gas (On track)',
      '💻 Head down in the code',
      '☕ Need more coffee / energy',
      '🛑 Blocked & stressed',
      '🏖️ Chilling, tasks cleared',
    ];
    const sent = await sendPollMessage(sock, remoteJid, vibeQuestion, vibeOptions, 1);
    if (sent?.key?.id) {
      recordPollCreated({
        group_jid: remoteJid,
        poll_msg_id: sent.key.id,
        question: vibeQuestion,
        options: vibeOptions,
        poll_type: 'vibe',
        creator_jid: sock?.user?.id ? jidNormalizedUser(sock.user.id) : '',
        from_me: true,
        message_secret: sent._messageSecretBase64 || '',
        selectable_count: 1,
      });
    }
    return;
  }
  if (isCommandWithArg('remind')) {
    const raw = text.replace(/^(\/remind|@bot\s+remind|\/bot\s+remind|@[a-zA-Z0-9_]+\s+remind|\/[a-zA-Z0-9_]+\s+remind)\s*/i, '').trim();
    const match = raw.match(/^(?:in\s+)?(\d+)\s*(m|min|mins|minutes|h|hr|hrs|hours|d|day|days)\s+(?:to\s+)?(.+)$/i);
    if (match) {
      const num = parseInt(match[1], 10);
      const unit = match[2].toLowerCase();
      const reminderText = match[3].trim();
      let ms = 0;
      if (unit.startsWith('m')) ms = num * 60 * 1000;
      else if (unit.startsWith('h')) ms = num * 3600 * 1000;
      else if (unit.startsWith('d')) ms = num * 86400 * 1000;
      const targetDate = new Date(Date.now() + ms);
      const pad = (n) => String(n).padStart(2, '0');
      const dueTime = `${targetDate.getFullYear()}-${pad(targetDate.getMonth()+1)}-${pad(targetDate.getDate())} ${pad(targetDate.getHours())}:${pad(targetDate.getMinutes())}:${pad(targetDate.getSeconds())}`;

      createReminder({
        user_jid: senderJid,
        user_name: senderName,
        target_jid: isDM ? senderJid : remoteJid,
        reminder_text: reminderText,
        due_time: dueTime,
      });

      await sendSafeMessage(
        sock, remoteJid,
        `⏰ *Reminder Set!*\n\n• *Reminder:* ${reminderText}\n• *Deliver At:* ${dueTime}\n• *Destination:* ${isDM ? 'Private DM' : 'This Chat'}\n\n_I'll ping you right on time. No dulling! 🎯_`,
        msg
      );
    } else {
      await sendSafeMessage(
        sock, remoteJid,
        `💡 *How to set a reminder:*\n\n\`/remind in 30 mins to test auth webhook\`\n\`/remind in 2 hours to push commit\`\n\`/remind in 1 day to submit project\``,
        msg
      );
    }
    return;
  }

  // /snippet save [title] ```code``` OR /snippet [query]
  if (isCommandWithArg('snippet')) {
    const raw = text.replace(/^(\/snippet|@bot\s+snippet|\/bot\s+snippet|@[a-zA-Z0-9_]+\s+snippet|\/[a-zA-Z0-9_]+\s+snippet)\s*/i, '').trim();
    if (raw.toLowerCase().startsWith('save')) {
      const rest = raw.slice(4).trim();
      const codeBlockMatch = rest.match(/(?:```([a-zA-Z0-9_+#-]*)\n?([\s\S]+?)```)/);
      if (codeBlockMatch) {
        const lang = codeBlockMatch[1]?.trim() || 'javascript';
        const code = codeBlockMatch[2]?.trim();
        const title = rest.slice(0, rest.indexOf('```')).trim() || 'Code Snippet';
        const snippet = saveCodeSnippet({
          title,
          language: lang,
          code,
          added_by: senderName,
          group_jid: remoteJid,
        });
        await sendSafeMessage(
          sock, remoteJid,
          `💾 *Code Snippet Saved (#${snippet.id})*\n\n*${snippet.title}* [${snippet.language}]\n\n_Use \`/snippet ${snippet.title.split(' ')[0]}\` to retrieve it anytime._`,
          msg
        );
      } else {
        await sendSafeMessage(
          sock, remoteJid,
          '💡 *How to save a snippet:*\n`/snippet save <Title>\n```javascript\nconst x = 1;\n```\n`',
          msg
        );
      }
      return;
    }

    // Search snippets
    const results = searchCodeSnippets(raw, remoteJid);
    if (results.length === 0) {
      await sendSafeMessage(sock, remoteJid, `🔍 No code snippets found${raw ? ` matching "${raw}"` : ''}.`, msg);
    } else {
      const formatted = results.map((s) => {
        const by = s.added_by ? ` (added by ${s.added_by})` : '';
        return `📦 *#${s.id} ${s.title}* [${s.language}]${by}\n\`\`\`${s.language}\n${s.code.slice(0, 400)}${s.code.length > 400 ? '\n// ...' : ''}\`\`\``;
      }).join('\n\n');
      await sendSafeMessage(sock, remoteJid, `💻 *Code Snippets${raw ? ` for "${raw}"` : ''}*\n\n${formatted}`, msg);
    }
    return;
  }

  // /audit — view recent system audit logs
  if (isCommand('audit') || isCommand('logs')) {
    const logs = getRecentAuditLogs(10, remoteJid);
    if (logs.length === 0) {
      await sendSafeMessage(sock, remoteJid, '📋 *Audit log is currently empty.*', msg);
    } else {
      const lines = logs.map((l) => {
        return `• [${l.created_at.slice(5, 16)}] *${l.action}* ${l.entity_type} (#${l.entity_id}) by _${l.performed_by}_: ${l.details}`;
      }).join('\n');
      await sendSafeMessage(sock, remoteJid, `🛡️ *Recent Team Audit Trail (Last 10 Actions)*\n\n${lines}`, msg);
    }
    return;
  }

  // /pause — temporarily silence the bot
  if (isCommand('pause') || isCommand('sleep') || isCommand('shh')) {
    pauseChat(remoteJid, isGroup ? 'Group Chat' : senderName, isGroup ? 'group' : 'dm');
    const botName = process.env.BOT_NAME || 'D';
    await sendSafeMessage(
      sock, remoteJid,
      `🔇 *${botName} is now paused.* I'll be silent until someone runs */resume*.\n_Oya rest, I dey standby. 💤_`,
      msg
    );
    return;
  }

  // /resume — wake the bot back up (also handled in pause gate above, but kept here for when not paused)
  if (isCommand('resume') || isCommand('wake') || isCommand('unpause')) {
    resumeChat(remoteJid);
    const botName = process.env.BOT_NAME || 'D';
    await sendSafeMessage(
      sock, remoteJid,
      `✅ *${botName} is back online!* 🚀\n_Missed me? Let's go — what did I miss?_`,
      msg
    );
    return;
  }

  // /forget project [name] — wipe all data tied to a project
  if (isCommandWithArg('forget')) {
    const rawArg = text.replace(/^(?:\/forget|@bot forget|\/bot forget|@[a-z0-9_]+ forget|forget)\s*/i, '').trim();
    // Expect: /forget project <name>  OR  /forget <name>
    const projectName = rawArg.replace(/^project\s+/i, '').trim();
    if (!projectName) {
      await sendSafeMessage(
        sock, remoteJid,
        `💡 *How to wipe a project from memory:*\n\`/forget project AuthService\`\n\`/forget project Hackathon App\`\n\n_This removes all tasks, notes, deadlines, and saved links associated with that project name._`,
        msg
      );
      return;
    }
    const counts = forgetProject(projectName, remoteJid);
    const total = counts.tasks + counts.deadlines + counts.notes + counts.resources;
    if (total === 0) {
      await sendSafeMessage(
        sock, remoteJid,
        `🔍 Nothing found matching *"${projectName}"* in memory. Double-check the project name and try again.`,
        msg
      );
    } else {
      await sendSafeMessage(
        sock, remoteJid,
        `🗑️ *Project "${projectName}" wiped from memory.*\n\n` +
        `• Tasks removed: *${counts.tasks}*\n` +
        `• Deadlines removed: *${counts.deadlines}*\n` +
        `• Notes removed: *${counts.notes}*\n` +
        `• Saved links removed: *${counts.resources}*\n\n` +
        `_All done. That project no longer exists in my head. Fresh slate! 🧹_`,
        msg
      );
    }
    return;
  }

  // /mode [sprint|normal|quiet] — manage chime-in sensitivity for group
  if (isCommandWithArg('mode')) {
    const rawArg = text.replace(/^(?:\/mode|@bot mode|\/bot mode|@[a-z0-9_]+ mode|mode)\s*/i, '').trim().toLowerCase();
    if (!isGroup) {
      await sendSafeMessage(sock, remoteJid, `💡 *Chat Mode Info:*\nIn 1-on-1 private DMs, I am always active (100% response). \`/mode\` is designed for groups!`, msg);
      return;
    }

    if (!rawArg) {
      const current = getChatChimeMode(remoteJid);
      const desc = current === 'sprint'
        ? '🚀 *Sprint Mode* (Highly active: answers questions, debates, and code discussions)'
        : current === 'quiet'
        ? '🤫 *Quiet Mode* (Only speaks when directly tagged @D or when slash commands are run)'
        : '⚖️ *Normal Mode* (Balanced: chimes in selectively on bugs, blockers, and questions)';
      await sendSafeMessage(
        sock, remoteJid,
        `🎚️ *Current Group Mode:* ${desc}\n\n` +
        `*Available Modes:*\n` +
        `• \`/mode sprint\` — Lock in for hackathon/deadline sprints 🚀\n` +
        `• \`/mode normal\` — Balanced teammate chime-in (default) ⚖️\n` +
        `• \`/mode quiet\` — Tag-only mode (@D) 🤫`,
        msg
      );
      return;
    }

    if (['sprint', 'normal', 'quiet'].includes(rawArg)) {
      const updated = setChatChimeMode(remoteJid, rawArg);
      const icon = updated === 'sprint' ? '🚀' : updated === 'quiet' ? '🤫' : '⚖️';
      await sendSafeMessage(
        sock, remoteJid,
        `${icon} *Chat Mode Updated to ${updated.toUpperCase()}!*\n\n` +
        (updated === 'sprint'
          ? '_I am now locked in with the squad! I will actively participate in technical discussions and answer questions without needing to be tagged every time._'
          : updated === 'quiet'
          ? '_Silence activated. I will only respond when directly tagged @D or when commands are run._'
          : '_Back to balanced mode. I will listen passively and chime in on key technical cues or blockers._'),
        msg
      );
    } else {
      await sendSafeMessage(sock, remoteJid, `❌ Unknown mode: "${rawArg}". Use \`/mode sprint\`, \`/mode normal\`, or \`/mode quiet\`.`, msg);
    }
    return;
  }

  // /links or /vault or /resources — browse or search saved project links
  if (isCommandWithArg('links') || isCommandWithArg('vault') || isCommandWithArg('resources')) {
    const rawArg = text.replace(/^(?:\/(?:links|vault|resources)|@bot (?:links|vault|resources)|\/bot (?:links|vault|resources)|@[a-z0-9_]+ (?:links|vault|resources)|(?:links|vault|resources))\s*/i, '').trim();

    let categoryFilter = '';
    let searchFilter = rawArg;

    const knownCats = ['design', 'figma', 'repo', 'github', 'code', 'deployment', 'deploy', 'live', 'doc', 'docs', 'video', 'board'];
    if (knownCats.includes(rawArg.toLowerCase())) {
      const c = rawArg.toLowerCase();
      if (c === 'figma' || c === 'design') categoryFilter = 'design';
      else if (c === 'github' || c === 'repo' || c === 'code') categoryFilter = 'repo';
      else if (c === 'deploy' || c === 'live' || c === 'deployment') categoryFilter = 'deployment';
      else if (c === 'doc' || c === 'docs') categoryFilter = 'doc';
      else if (c === 'video') categoryFilter = 'video';
      else if (c === 'board') categoryFilter = 'board';
      searchFilter = '';
    }

    const items = listResources(remoteJid, { category: categoryFilter, search: searchFilter, limit: 15 });

    if (!items.length) {
      await sendSafeMessage(
        sock, remoteJid,
        `🔗 *Project Resource Vault*\n\n` +
        (rawArg ? `No resources found matching *"${rawArg}"*.\n\n` : `Vault is empty! Drop any Figma, GitHub, PRD, or live deployment URL in chat and I'll automatically save it.\n\n`) +
        `_Tip: Use \`/links figma\`, \`/links repo\`, or \`/links deploy\` to filter._`,
        msg
      );
    } else {
      const iconMap = {
        design: '🎨 [Design / Figma]',
        repo: '🐙 [Code Repository]',
        deployment: '🌐 [Live Deployment]',
        doc: '📄 [Document / PRD]',
        video: '🎥 [Demo Video]',
        board: '📋 [Project Board]',
        general: '🔗 [Resource]',
      };

      const lines = items.map((r, i) => {
        const cat = iconMap[r.category] || iconMap.general;
        const title = r.title ? `*${r.title}*\n` : '';
        const by = r.added_by ? ` (added by _${r.added_by}_)` : '';
        return `${i + 1}. ${cat} ${title}↳ ${r.url}${by}`;
      }).join('\n\n');

      await sendSafeMessage(
        sock, remoteJid,
        `🗂️ *Project Resource Vault (${items.length})*\n\n${lines}\n\n_All links dropped in chat are automatically archived here!_`,
        msg
      );
    }
    return;
  }

  // /recap or /digest — catch-up executive summary
  if (isCommandWithArg('recap') || isCommandWithArg('digest')) {
    const rawArg = text.replace(/^(?:\/(?:recap|digest)|@bot (?:recap|digest)|\/bot (?:recap|digest)|@[a-z0-9_]+ (?:recap|digest)|(?:recap|digest))\s*/i, '').trim();

    let hours = 24;
    const matchHours = rawArg.match(/(\d+)\s*h?/i);
    if (matchHours) {
      hours = Math.min(Math.max(parseInt(matchHours[1], 10), 1), 72);
    }

    await sendSafeMessage(sock, remoteJid, `⏳ *Generating ${hours}h catch-up digest for the squad...*`, msg);

    const messages = getMessagesSince(remoteJid, hours);
    const recap = await generateRecapDigest(remoteJid, messages, hours);

    await sendSafeMessage(sock, remoteJid, recap, msg);
    return;
  }

  // ── 5. Determine if bot should respond via AI ────────────────────────────

  const botNormalizedJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  const botPhone = botNormalizedJid ? botNormalizedJid.split('@')[0] : null;
  const botLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : null;
  const botIds = new Set([
    sock?.user?.id,
    botNormalizedJid,
    botLid,
    sock?.user?.lid,
  ].filter(Boolean));

  const chimeMode = isGroup ? getChatChimeMode(remoteJid) : 'normal';
  // In private 1-on-1 DMs, always trigger a response
  const directTrigger = isDM || isDirectTrigger(msg, sock);
  // In groups, untagged stickers do not trigger unsolicited chime-ins (to avoid spamming meme reactions)
  const orgChimeIn = !directTrigger && canChimeIn(chimeMode) && (shouldChimeIn(text, chimeMode) || (hasMedia && mediaObj.type !== 'sticker'));

  if (!directTrigger && !orgChimeIn) return;

  // ── 5b. Per-sender rate limit in groups ────────────────────────────────────
  // Prevent any single user from flooding group AI calls and burning API quota.
  if (isGroup && !checkSenderRateLimit(senderJid)) {
    console.warn(`[Handler] 🛑 Per-sender rate limit hit for ${senderName} (${senderJid}) in group ${remoteJid}. Skipping AI call.`);
    return;
  }

  // ── 6. Handle media multimodal download (image, audio, video, document) ──

  let mediaData = null;
  let voiceTranscription = null;
  if (hasMedia) {
    mediaData = await downloadMediaAsBase64(sock, mediaObj);
    if (mediaData?.type === 'audio' && mediaData?.buffer) {
      voiceTranscription = await transcribeAudioWithGroq(mediaData.buffer, mediaData.mimeType);
    }
  }

  // ── 7. Build AI prompt ───────────────────────────────────────────────────

  const quotedInfo = extractQuotedMessage(msg, botIds);
  let quotedContextBlock = '';
  if (quotedInfo && (quotedInfo.text || quotedInfo.mediaType)) {
    const quotedSender = quotedInfo.senderName || 'a teammate';
    const quotedBody = quotedInfo.text || `[${quotedInfo.mediaType}]`;
    let pollMetaLine = '';
    if (quotedInfo.isPoll && quotedInfo.stanzaId) {
      let tracked = getPollByMsgId(quotedInfo.stanzaId);
      // Fallback: if the quoted payload itself carried a messageSecret, persist it now
      const quotedSecret = quotedInfo.rawQuoted?.messageContextInfo?.messageSecret;
      if ((!tracked || !tracked.message_secret) && quotedSecret) {
        const qp =
          quotedInfo.rawQuoted?.pollCreationMessage ||
          quotedInfo.rawQuoted?.pollCreationMessageV2 ||
          quotedInfo.rawQuoted?.pollCreationMessageV3;
        tracked = recordPollCreated({
          group_jid: remoteJid || '',
          poll_msg_id: quotedInfo.stanzaId,
          question: qp?.name || 'Poll',
          options: (qp?.options || []).map((o) => o.optionName).filter(Boolean),
          poll_type: 'general',
          creator_jid: quotedInfo.participantJid || '',
          from_me: botIds.has(quotedInfo.participantJid) || botIds.has(jidNormalizedUser(quotedInfo.participantJid || '')),
          message_secret: quotedSecret,
          selectable_count: qp?.selectableOptionsCount || 1,
        });
      }
      const canVoteNatively = !!(tracked && tracked.message_secret);
      pollMetaLine = `\n[Poll ID: ${quotedInfo.stanzaId} | Native Voting Available: ${canVoteNatively ? 'YES — call vote_in_poll if asked to vote' : 'NO — poll predates native voting, share your pick in chat'}]`;
    }
    quotedContextBlock =
      `\n═════ REPLIED-TO PREVIOUS MESSAGE (from ${quotedSender}) ═════\n` +
      `"${quotedBody}"${pollMetaLine}\n` +
      `═════════════════════════════════════════════════════════════\n`;
  }

  let userContent = stripTriggerPrefix(text, botPhone);
  if (voiceTranscription) {
    userContent = `(voice note: "${voiceTranscription}")` + (userContent ? ` — Note: ${userContent}` : '');
  } else if (!userContent && mediaData) {
    if (mediaData.type === 'audio') userContent = '(sent a voice note)';
    else if (mediaData.type === 'video') userContent = '(sent a video)';
    else if (mediaData.type === 'document') userContent = '(shared a document)';
    else if (mediaData.type === 'sticker') userContent = '(sent a sticker)';
    else userContent = '(shared an image)';
  } else if (!userContent && hasMedia) {
    userContent = '(shared an attachment)';
  }

  let enrichedMessage = '';

  if (directTrigger) {
    if (quotedContextBlock) {
      const quotedSender = quotedInfo.senderName || 'a teammate';
      if (userContent) {
        enrichedMessage = isDM
          ? `[Private 1-on-1 direct chat with ${senderName}, replying to a previous message from ${quotedSender}]: "${userContent}"\n` +
            quotedContextBlock +
            `[Instructions: ${senderName} quoted the previous message above and asked you about it. Review that quoted message and address their question/request directly!]`
          : `[${senderName} says in group, replying to a previous message from ${quotedSender}]: "${userContent}"\n` +
            quotedContextBlock +
            `[Instructions: ${senderName} tagged you on the previous message above. Address their question or comment about it, taking full context of what ${quotedSender} said.]`;
      } else {
        // User quoted a message and simply tagged @D or typed D without any additional text
        enrichedMessage = isDM
          ? `[Private 1-on-1 direct chat: ${senderName} quoted a previous message from ${quotedSender} and tagged you to look at it]:\n` +
            quotedContextBlock +
            `[Instructions: ${senderName} tagged you on the quoted message above. Review it carefully, understand what was asked or discussed, and provide your expert perspective, answer, or helpful feedback as D.]`
          : `[${senderName} quoted a previous message from ${quotedSender} in the group and tagged you to look at it]:\n` +
            quotedContextBlock +
            `[Instructions: ${senderName} tagged you directly to review/answer the quoted message above from ${quotedSender}. Analyze what ${quotedSender} said, answer any question in it, resolve any doubt, or chime in with helpful input as D!]`;
      }
    } else {
      enrichedMessage = isDM
        ? `[Private 1-on-1 direct chat with ${senderName}]: ${userContent || text}`
        : `[${senderName} says in group]: ${userContent || text}`;
    }
  } else {
    // Organic chime-in
    enrichedMessage = `[ORGANIC GROUP ENGAGEMENT — You were NOT explicitly tagged. Evaluate if you should weigh in]
${senderName} said in group: "${userContent || text}"
${quotedContextBlock ? `\n(Note: ${senderName} is replying to this previous message:\n${quotedContextBlock})\n` : ''}
Decision Rules:
- READ THE MESSAGE CAREFULLY before deciding what kind of response it needs.
- This does NOT have to be about tech or coding. If someone is venting, joking, sharing something personal, talking about food, life, sports, or anything human — respond to THAT genuinely. You are a whole person in this group, not just a code bot.
- If it's a question (technical or not), a bug, a blocker, frustration, hype, banter, interesting gist, or something you can add genuine value or fun to: CHIME IN naturally as D.
- Match the energy of the message — don't be formal when someone is being casual or funny.
- Understand sarcasm and Nigerian expressions correctly. "Wow so the API crashes again 🙄" = frustration, NOT excitement.
- If it's purely a 2-person private exchange, a solo one-liner with no hook for you, or something already fully resolved: respond with ONLY the single word: SKIP
- Never say "I'm chiming in because...". Just speak directly as D.`;
  }

  if (mediaData) {
    if (mediaData.type === 'audio') {
      const isRecap =
        /\b(recap|summariz|summary|action items|meeting|decisions|minutes|notes|takeaways)\b/i.test(text || '') ||
        /\b(recap|summariz|summary|action items|meeting|decisions|minutes|notes|takeaways)\b/i.test(quotedInfo?.text || '') ||
        /\b(recap|summariz|summary|action items|meeting|decisions|minutes|notes|takeaways)\b/i.test(userContent || '');

      if (isRecap) {
        enrichedMessage += `\n\n[VOICE NOTE MEETING / CALL RECAP REQUEST — The user wants an executive meeting recap of this audio]:\nPlease format your response into a clean, executive meeting summary for the squad:\n🎯 *Key Decisions Made*\n📋 *Action Items & Assignees* (match to specific teammates if named in the audio)\n⏰ *Deadlines or Timelines Mentioned*\n💡 *Next Steps*\nAnd end by offering: "Want me to turn these action items into tasks on our board right now? Just say 'Yes, create them'!"`;
      } else {
        enrichedMessage += `\n\n[VOICE NOTE ATTACHED — Listen to the audio voice note carefully. Transcribe or address what the speaker is saying, answer their question, or execute any task assignment / deadline creation requested in the audio.]`;
      }
    } else if (mediaData.type === 'video') {
      enrichedMessage += `\n\n[VIDEO ATTACHED — Watch the video carefully. Describe or analyse what is happening in it. If it's a demo, screen recording, or walkthrough: give feedback. If there's speech or captions, respond to the content of what's being said. If it's a meme or funny clip, react naturally with appropriate banter as D.]`;
    } else if (mediaData.type === 'document') {
      enrichedMessage += `\n\n[DOCUMENT ATTACHED — Review the document carefully (e.g. PRD, specification, API docs, code). Provide insightful engineering feedback, answer questions, or extract any tasks / deadlines mentioned.]`;
    } else if (mediaData.type === 'sticker') {
      enrichedMessage += `\n\n[STICKER ATTACHED — This is a WhatsApp sticker (meme, reaction gif, cartoon, or graphic). Understand what vibe or emotion the sticker is conveying — celebration, frustration, sarcasm, boredom, hype, "I told you so", dead-laugh, clout, confusion, etc. React to it naturally and authentically like a teammate in the chat would — banter, match the energy, hype it up, or gently tease. Do NOT give a dry neutral description. If the sticker was sent in response to something, factor in that context and respond as D in the moment.]`;
    } else {
      enrichedMessage += `\n\n[IMAGE ATTACHED — Review the image carefully. If it's a hackathon flyer or event with a deadline, call add_deadline. If it's a UI mockup or architecture diagram, provide constructive engineering feedback and suggest tasks for relevant teammates based on their skills.]`;
    }
  }

  // ── 8. Call AI ───────────────────────────────────────────────────────────

  // Record user's turn in multi-turn conversation memory
  if (text || userContent || quotedInfo) {
    const quotedSummary = quotedInfo?.text
      ? ` [replying to ${quotedInfo.senderName || 'teammate'}: "${quotedInfo.text.slice(0, 100)}"]`
      : '';
    const turnText = (userContent || text || '(tagged D on replied message)') + quotedSummary;
    saveConversationTurn(remoteJid, senderJid, 'user', turnText);
  }

  let aiResult;
  try {
    aiResult = await askAI(remoteJid, enrichedMessage, mediaData, { senderJid, senderName, isDM });
  } catch (err) {
    console.error('[Handler] AI call failed:', err.message);
    if (directTrigger) {
      const isQuota =
        err.status === 429 ||
        err.code === 429 ||
        err.message?.includes('429') ||
        err.message?.includes('quota') ||
        err.message?.includes('RESOURCE_EXHAUSTED');

      if (isQuota) {
        await sendSafeMessage(
          sock,
          remoteJid,
          '⚠️ *AI Rate Limit Hit — Taking a Breath* ⏳\n\n' +
          'All available AI models hit their free-tier limits for now. Should recover in a few minutes.\n\n' +
          '💡 *Good news:* All fast commands still work 100% right now:\n' +
          '• */tasks* — View open tasks\n' +
          '• */countdown* — Deadline clocks\n' +
          '• */done #ID* — Complete a task\n' +
          '• */remind in 30 mins to [action]* — Set reminders\n' +
          '• */snippet [query]* — Code snippets\n' +
          '• */poll "Question" "Opt 1" "Opt 2"* — Launch polls\n\n' +
          '_Full AI chat will auto-resume. If it keeps happening, update your GROQ_API_KEY at console.groq.com (free tier, 14,400 requests/day)._ 🚀',
          msg
        );
      } else {
        await sendSafeMessage(sock, remoteJid, '_Omo, my brain glitched for a second 🤯 Abeg try again._', msg);
      }
    }
    return;
  }

  let aiText = typeof aiResult === 'string' ? aiResult : (aiResult?.text || '');
  const pendingDms = aiResult?.pendingDms || [];
  const polls = aiResult?.polls || [];
  const pollVotes = aiResult?.pollVotes || [];
  const generatedImages = aiResult?.generatedImages || [];
  const generatedPdfs = aiResult?.generatedPdfs || [];
  const scheduledCalls = aiResult?.scheduledCalls || [];

  // ── 9. Respect SKIP signal from organic mode ──────────────────────────────

  if (!directTrigger && aiText.trim() === 'SKIP') {
    return; // Bot decided not to chime in
  }

  // Prepend transcription header if user sent a voice note so they see it was recognized
  if (voiceTranscription && directTrigger && aiText.trim()) {
    aiText = `🎙️ _"${voiceTranscription}"_\n\n` + aiText;
  }

  // ── 10. Send response ────────────────────────────────────────────────────

  if (aiText.trim()) {
    await sendSafeMessage(sock, remoteJid, aiText, msg);

    // Save model's reply into multi-turn conversation memory (avoid saving transient error strings)
    if (!aiText.includes('my brain glitched')) {
      try {
        saveConversationTurn(remoteJid, botNormalizedJid || 'D', 'model', aiText.trim());
      } catch (memErr) {
        console.warn('[Handler] Conversation memory save notice:', memErr.message);
      }
    }

    if (!directTrigger) {
      resetChimeIn();
    }
  }

  // ── 11. Dispatch any queued native polls ─────────────────────────────────

  for (const p of polls) {
    if (p.name && p.values) {
      try {
        const sent = await sendPollMessage(sock, p.jid || remoteJid, p.name, p.values, p.selectableCount || 1);
        if (sent?.key?.id) {
          recordPollCreated({
            group_jid: p.jid || remoteJid,
            poll_msg_id: sent.key.id,
            question: p.name,
            options: p.values,
            poll_type: 'general',
            creator_jid: botNormalizedJid || '',
            from_me: true,
            message_secret: sent._messageSecretBase64 || '',
            selectable_count: p.selectableCount || 1,
          });
        }
      } catch (pollErr) {
        console.error('[Handler] Failed to dispatch native poll:', pollErr.message);
      }
    }
  }

  // ── 11b. Dispatch any queued native poll votes ───────────────────────────

  for (const v of pollVotes) {
    try {
      const res = await voteInPoll(sock, v);
      if (res.success && botNormalizedJid) {
        recordPollVote({
          group_jid: v.groupJid,
          poll_msg_id: v.pollMsgId,
          voter_jid: botNormalizedJid,
          voter_name: process.env.BOT_NAME || 'D',
          selected_options: v.selectedOptions,
        });
      }
    } catch (voteErr) {
      console.error('[Handler] Failed to cast poll vote:', voteErr.message);
    }
  }

  // ── 11c. Dispatch any AI-generated images ────────────────────────────────

  for (const imgReq of generatedImages) {
    if (imgReq.prompt) {
      try {
        const { buffer } = await generateImageBuffer(imgReq.prompt);
        await sendImageMessage(sock, imgReq.jid || remoteJid, buffer, {
          caption: imgReq.caption || `🎨 *${imgReq.prompt.slice(0, 120)}*`,
          quotedMsg: msg,
        });
      } catch (imgErr) {
        console.error('[Handler] Failed to generate/send AI image:', imgErr.message);
        await sendSafeMessage(
          sock,
          imgReq.jid || remoteJid,
          `⚠️ _Omo, image generator hit a snag (${imgErr.message}). Abeg try again shortly!_`,
          msg
        );
      }
    }
  }

  // ── 11d. Dispatch any AI-generated PDF documents ─────────────────────────

  for (const pdfReq of generatedPdfs) {
    try {
      const pdfBuf = buildPdfBuffer({
        title: pdfReq.title,
        subtitle: pdfReq.subtitle,
        sections: pdfReq.sections,
        rawText: pdfReq.rawText,
      });
      await sendDocumentMessage(sock, pdfReq.jid || remoteJid, pdfBuf, {
        fileName: pdfReq.fileName || 'Document.pdf',
        caption: pdfReq.caption || `📄 *${pdfReq.title}*`,
        quotedMsg: msg,
      });
    } catch (pdfErr) {
      console.error('[Handler] Failed to build/send PDF:', pdfErr.message);
    }
  }

  // ── 11e. Generate real WhatsApp Call Link (when supported) for AI-scheduled calls ─

  for (const sc of scheduledCalls) {
    try {
      const linkRes = await sendScheduledCallMessage(sock, sc.jid || remoteJid, {
        title: sc.title,
        scheduledTimestampMs: sc.scheduledTimestampMs,
        callType: sc.callType,
      });
      if (linkRes?.callLink) {
        if (sc.id) updateScheduledCallLink(sc.id, linkRes.callLink);
        const icon = sc.callType === 'video' ? '📹' : '📞';
        await sendSafeMessage(
          sock,
          sc.jid || remoteJid,
          `${icon} *WhatsApp Call Link for "${sc.title}":*\n${linkRes.callLink}`,
          msg
        );
      }
    } catch (callErr) {
      console.error('[Handler] Failed to generate WhatsApp call link:', callErr.message);
    }
  }

  // ── 12. Dispatch any queued private DM notifications ─────────────────────

  for (const dm of pendingDms) {
    if (dm.jid && dm.message) {
      try {
        await sendSafeMessage(sock, dm.jid, dm.message);
        console.log(`[Handler] 📨 Dispatched task DM notification to ${dm.jid}`);
      } catch (dmErr) {
        console.error('[Handler] Failed to dispatch DM notification:', dmErr.message);
      }
    }
  }
}
