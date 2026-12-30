// src/whatsapp.js
// ─────────────────────────────────────────────────────────────────────────────
//  WhatsApp connection layer using @whiskeysockets/baileys.
//  Handles: persistent auth, QR display, auto-reconnect, anti-ban delays,
//  native @mention injection, and group-JID discovery helper.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'crypto';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  proto,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import 'dotenv/config';

import { isMemberRegistered, getAllMembers, isChatAuthorized } from './db.js';

// ─── Globals ──────────────────────────────────────────────────────────────────

/** The active Baileys socket. Re-assigned on every reconnect. */
let sock = null;

/** Reconnection timer reference to avoid duplicate reconnection loops. */
let reconnectTimer = null;

/** Exponential backoff reconnect attempts counter. */
let reconnectAttempts = 0;
const BASE_RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60000;

/** Track IDs of messages sent by the bot socket itself to prevent self-reply loops. */
const botSentMessageIds = new Set();

/** Callbacks registered by handler.js / scheduler.js */
const messageHandlers = [];

// ─── Silent logger (pino) ────────────────────────────────────────────────────

const logger = pino({ level: 'silent' });

// ─── Helper: random delay (anti-ban) ─────────────────────────────────────────

function randomDelay(minMs = 1500, maxMs = 3000) {
  return new Promise((resolve) =>
    setTimeout(resolve, Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs)
  );
}

// ─── Helper: extract JIDs from @mention tags in text ─────────────────────────

/**
 * Scans a string for patterns like @2348012345678 and converts them to
 * full Baileys JIDs (e.g. "2348012345678@s.whatsapp.net").
 */
function extractMentionsFromText(text) {
  const regex = /@(\d{7,15})/g;
  const jids = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    jids.push(`${match[1]}@s.whatsapp.net`);
  }
  return jids;
}

// ─── Core: sendSafeMessage ────────────────────────────────────────────────────

/**
 * Anti-ban safe message sender with native WhatsApp @mention support.
 *
 * @param {object}   sockRef   - The Baileys socket (passed in so callers always
 *                               use the latest socket reference).
 * @param {string}   jid       - Target chat JID (group or individual).
 * @param {string}   text      - Message text (may contain @number tags).
 * @param {object}   [quotedMsg] - Baileys message object to quote (optional).
 * @param {string[]} [mentions]  - Extra JIDs to mention beyond those parsed
 *                                 from `text`. Accepts bare numbers or full JIDs.
 */
export async function sendSafeMessage(sockRef, jid, text, quotedMsg = null, mentions = []) {
  if (!sockRef) {
    console.error('[sendSafeMessage] Socket not available yet.');
    return;
  }

  try {
    // 1. Send composing presence so the bot "feels" human
    await sockRef.sendPresenceUpdate('composing', jid);

    // 2. Anti-ban delay
    await randomDelay(1500, 3000);

    // 3. Collect all mentions: extracted from text + explicitly passed in
    const inlineJids = extractMentionsFromText(text);
    const normalizedExtras = mentions.map((m) =>
      m.includes('@') ? m : `${m}@s.whatsapp.net`
    );
    const allMentions = [...new Set([...inlineJids, ...normalizedExtras])];

    // 4. Build message payload
    const payload = { text, mentions: allMentions };
    const sendOptions = quotedMsg ? { quoted: quotedMsg } : {};

    const sent = await sockRef.sendMessage(jid, payload, sendOptions);
    if (sent?.key?.id) {
      botSentMessageIds.add(sent.key.id);
      if (botSentMessageIds.size > 200) {
        const oldest = botSentMessageIds.values().next().value;
        botSentMessageIds.delete(oldest);
      }
    }

    // 5. Clear composing presence
    await sockRef.sendPresenceUpdate('paused', jid);
  } catch (err) {
    console.error('[sendSafeMessage] Failed to send message:', err.message);
  }
}

/**
 * Anti-ban safe image sender with caption and @mention support.
 */
export async function sendImageMessage(
  sockRef,
  jid,
  imageBuffer,
  { caption = '', quotedMsg = null, mentions = [] } = {}
) {
  if (!sockRef) {
    console.error('[sendImageMessage] Socket not available yet.');
    return null;
  }
  try {
    await sockRef.sendPresenceUpdate('composing', jid);
    await randomDelay(1200, 2400);

    const inlineJids = caption ? extractMentionsFromText(caption) : [];
    const normalizedExtras = mentions.map((m) => (m.includes('@') ? m : `${m}@s.whatsapp.net`));
    const allMentions = [...new Set([...inlineJids, ...normalizedExtras])];

    const payload = {
      image: imageBuffer,
      ...(caption ? { caption } : {}),
      ...(allMentions.length ? { mentions: allMentions } : {}),
    };
    const sendOptions = quotedMsg ? { quoted: quotedMsg } : {};

    const sent = await sockRef.sendMessage(jid, payload, sendOptions);
    if (sent?.key?.id) {
      botSentMessageIds.add(sent.key.id);
      if (botSentMessageIds.size > 200) {
        const oldest = botSentMessageIds.values().next().value;
        botSentMessageIds.delete(oldest);
      }
    }
    await sockRef.sendPresenceUpdate('paused', jid);
    console.log(`[WhatsApp] 🖼️ Sent image to ${jid} (${imageBuffer.length} bytes)`);
    return sent;
  } catch (err) {
    console.error('[sendImageMessage] Failed to send image:', err.message);
    return null;
  }
}

/**
 * Anti-ban safe document / PDF sender.
 */
export async function sendDocumentMessage(
  sockRef,
  jid,
  docBuffer,
  { fileName = 'document.pdf', mimeType = 'application/pdf', caption = '', quotedMsg = null, mentions = [] } = {}
) {
  if (!sockRef) {
    console.error('[sendDocumentMessage] Socket not available yet.');
    return null;
  }
  try {
    await sockRef.sendPresenceUpdate('composing', jid);
    await randomDelay(1200, 2400);

    const inlineJids = caption ? extractMentionsFromText(caption) : [];
    const normalizedExtras = mentions.map((m) => (m.includes('@') ? m : `${m}@s.whatsapp.net`));
    const allMentions = [...new Set([...inlineJids, ...normalizedExtras])];

    const payload = {
      document: docBuffer,
      mimetype: mimeType,
      fileName: fileName.endsWith('.pdf') || fileName.includes('.') ? fileName : `${fileName}.pdf`,
      ...(caption ? { caption } : {}),
      ...(allMentions.length ? { mentions: allMentions } : {}),
    };
    const sendOptions = quotedMsg ? { quoted: quotedMsg } : {};

    const sent = await sockRef.sendMessage(jid, payload, sendOptions);
    if (sent?.key?.id) {
      botSentMessageIds.add(sent.key.id);
      if (botSentMessageIds.size > 200) {
        const oldest = botSentMessageIds.values().next().value;
        botSentMessageIds.delete(oldest);
      }
    }
    await sockRef.sendPresenceUpdate('paused', jid);
    console.log(`[WhatsApp] 📄 Sent document "${payload.fileName}" to ${jid} (${docBuffer.length} bytes)`);
    return sent;
  } catch (err) {
    console.error('[sendDocumentMessage] Failed to send document:', err.message);
    return null;
  }
}

/**
 * Requests a REAL WhatsApp Call Link (`https://call.whatsapp.com/voice/<token>` or `/video/<token>`)
 * directly from WhatsApp's servers via the native `call` IQ stanza.
 * Returns the real URL string, or `null` if the account/server declines it.
 */
export async function createWhatsAppCallLink(sockRef, { callType = 'voice', startTimeSec = null } = {}) {
  if (!sockRef || typeof sockRef.query !== 'function') return null;
  try {
    const isVideo = String(callType).toLowerCase() === 'video';
    const media = isVideo ? 'video' : 'audio';
    const linkCreateNode = {
      tag: 'link_create',
      attrs: { media },
      ...(startTimeSec ? { content: [{ tag: 'event', attrs: { start_time: String(Math.floor(startTimeSec)) } }] } : {}),
    };

    const res = await sockRef.query({
      tag: 'iq',
      attrs: {
        to: '@s.whatsapp.net',
        type: 'set',
        xmlns: 'call',
      },
      content: [linkCreateNode],
    });

    // Extract token from <link_create token="..."/>
    const contentNodes = Array.isArray(res?.content) ? res.content : [];
    const linkNode = contentNodes.find((n) => n?.tag === 'link_create') || contentNodes[0];
    const token = linkNode?.attrs?.token;
    if (token) {
      const url = `https://call.whatsapp.com/${isVideo ? 'video' : 'voice'}/${token}`;
      console.log(`[WhatsApp] 🔗 Generated REAL WhatsApp Call Link: ${url}`);
      return url;
    }
    return null;
  } catch (err) {
    console.warn('[createWhatsAppCallLink] Could not generate native WhatsApp call link:', err.message);
    return null;
  }
}

/**
 * Generates a real WhatsApp Call Link (when supported by WhatsApp) for a scheduled call.
 * Note: We intentionally do NOT relay raw `scheduledCallCreationMessage` protobufs because
 * newer WhatsApp / WhatsApp Business clients render them as "Your version doesn't support it".
 */
export async function sendScheduledCallMessage(
  sockRef,
  jid,
  { title = 'Squad Call', scheduledTimestampMs, callType = 'voice', existingLink = '' } = {}
) {
  if (!sockRef) {
    console.error('[sendScheduledCallMessage] Socket not available yet.');
    return { success: false, callLink: existingLink || '' };
  }

  let callLink = existingLink || '';
  if (!callLink) {
    const startTimeSec = scheduledTimestampMs ? Math.floor(Number(scheduledTimestampMs) / 1000) : null;
    const realWaLink = await createWhatsAppCallLink(sockRef, { callType, startTimeSec });
    if (realWaLink) {
      callLink = realWaLink;
    }
  }

  return { success: true, callLink };
}

/**
 * Send a native WhatsApp poll.
 * @param {object}   sockRef         - The Baileys socket.
 * @param {string}   jid             - Target chat JID.
 * @param {string}   name            - Question / topic of the poll.
 * @param {string[]} values          - Array of poll options.
 * @param {number}   [selectableCount=1] - 1 for single-choice, >1 for multiple.
 */
export async function sendPollMessage(sockRef, jid, name, values, selectableCount = 1) {
  if (!sockRef) {
    console.error('[sendPollMessage] Socket not available yet.');
    return;
  }
  try {
    await randomDelay(1000, 2000);
    const validOptions = values.map((v) => v.trim()).filter(Boolean);
    if (validOptions.length < 2) {
      console.warn('[sendPollMessage] Polls require at least 2 options.');
      return;
    }
    const messageSecret = crypto.randomBytes(32);
    const sent = await sockRef.sendMessage(jid, {
      poll: {
        name,
        values: validOptions,
        selectableCount: Math.max(1, Math.min(selectableCount, validOptions.length)),
        messageSecret,
      },
    });
    if (sent?.key?.id) {
      botSentMessageIds.add(sent.key.id);
      if (botSentMessageIds.size > 200) {
        const oldest = botSentMessageIds.values().next().value;
        botSentMessageIds.delete(oldest);
      }
      sent._messageSecretBase64 = messageSecret.toString('base64');
    }
    console.log(`[WhatsApp] 📊 Sent native poll to ${jid}: "${name}" (${validOptions.length} options)`);
    return sent;
  } catch (err) {
    console.error('[sendPollMessage] Failed to send poll:', err.message);
    return null;
  }
}

/**
 * Encrypts a WhatsApp poll vote using the exact AES-256-GCM + HKDF/HMAC-SHA256
 * protocol verified against Baileys' `decryptPollVote`.
 */
export function encryptPollVote(selectedOptionNames, { pollCreatorJid, pollMsgId, pollEncKey, voterJid }) {
  const keyBuf = Buffer.isBuffer(pollEncKey)
    ? pollEncKey
    : pollEncKey instanceof Uint8Array
    ? Buffer.from(pollEncKey)
    : Buffer.from(String(pollEncKey), 'base64');

  const sign = Buffer.concat([
    Buffer.from(pollMsgId),
    Buffer.from(pollCreatorJid),
    Buffer.from(voterJid),
    Buffer.from('Poll Vote'),
    new Uint8Array([1]),
  ]);

  const key0 = crypto.createHmac('sha256', new Uint8Array(32)).update(keyBuf).digest();
  const encKey = crypto.createHmac('sha256', key0).update(sign).digest();
  const aad = Buffer.from(`${pollMsgId}\u0000${voterJid}`);

  const selectedOptions = (Array.isArray(selectedOptionNames) ? selectedOptionNames : [selectedOptionNames])
    .map((opt) => String(opt).trim())
    .filter(Boolean)
    .map((opt) => crypto.createHash('sha256').update(opt, 'utf8').digest());

  const plaintext = proto.Message.PollVoteMessage.encode({ selectedOptions }).finish();
  const encIv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, encIv);
  cipher.setAAD(aad);
  const encPayload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  return { encPayload, encIv };
}

/**
 * Cast a real native WhatsApp vote in a poll using its saved `messageSecret`.
 */
export async function voteInPoll(
  sockRef,
  { groupJid, pollMsgId, pollCreatorJid, pollFromMe = false, pollEncKeyBase64, selectedOptions }
) {
  if (!sockRef) {
    console.error('[voteInPoll] Socket not available yet.');
    return { success: false, error: 'Socket not ready' };
  }
  if (!pollEncKeyBase64 || !pollMsgId || !groupJid) {
    return { success: false, error: 'Missing poll encryption key or message ID' };
  }

  try {
    await randomDelay(1000, 2200);

    const voterJid = jidNormalizedUser(sockRef.user?.id || '');
    const normalizedCreator = pollFromMe
      ? voterJid
      : jidNormalizedUser(pollCreatorJid || groupJid);

    const { encPayload, encIv } = encryptPollVote(selectedOptions, {
      pollCreatorJid: normalizedCreator,
      pollMsgId,
      pollEncKey: pollEncKeyBase64,
      voterJid,
    });

    const pollCreationMessageKey = {
      remoteJid: groupJid,
      fromMe: !!pollFromMe,
      id: pollMsgId,
      ...(groupJid.endsWith('@g.us') && !pollFromMe && normalizedCreator
        ? { participant: normalizedCreator }
        : {}),
    };

    const messageContent = {
      pollUpdateMessage: {
        pollCreationMessageKey,
        vote: {
          encPayload,
          encIv,
        },
        senderTimestampMs: Date.now(),
      },
    };

    const msgId = await sockRef.relayMessage(groupJid, messageContent, {});
    if (msgId) {
      botSentMessageIds.add(msgId);
      if (botSentMessageIds.size > 200) {
        const oldest = botSentMessageIds.values().next().value;
        botSentMessageIds.delete(oldest);
      }
    }

    console.log(`[WhatsApp] 🗳️ Cast vote in poll ${pollMsgId} (${groupJid}): ${JSON.stringify(selectedOptions)}`);
    return { success: true, msgId };
  } catch (err) {
    console.error('[voteInPoll] Failed to cast poll vote:', err.message);
    return { success: false, error: err.message };
  }
}

// ─── Core: connectToWhatsApp ─────────────────────────────────────────────────

/**
 * Initialises the Baileys socket, persists auth state, shows QR if needed,
 * and wires up auto-reconnect + message routing.
 *
 * @returns {Promise<object>} Resolves with the active Baileys socket.
 */
export async function connectToWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  // Remove existing listeners if previous socket exists to prevent memory leaks
  if (sock?.ev) {
    try {
      sock.ev.removeAllListeners();
    } catch (_) { }
  }

  const { version } = await fetchLatestBaileysVersion();
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info');

  sock = makeWASocket({
    version,
    logger,
    auth: state,
    printQRInTerminal: false, // we handle it ourselves below
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
  });

  // ── QR Code ────────────────────────────────────────────────────────────────

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n📱 Scan the QR code below with WhatsApp:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
      console.log(`[WhatsApp] Connection closed. Reason: ${reason}`);

      if (reason === DisconnectReason.loggedOut) {
        console.log('[WhatsApp] Logged out. Delete auth_info/ and restart.');
      } else {
        const delay = Math.min(
          Math.floor(BASE_RECONNECT_DELAY_MS * Math.pow(1.5, reconnectAttempts)),
          MAX_RECONNECT_DELAY_MS
        );
        reconnectAttempts++;
        console.log(`[WhatsApp] Reconnecting in ${Math.round(delay / 1000)}s (backoff attempt ${reconnectAttempts})…`);
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectToWhatsApp();
          }, delay);
        }
      }
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      console.log(`[WhatsApp] ✅ Connected as ${sock.user?.name || sock.user?.id}`);
    }
  });

  // ── Auth credentials persistence ───────────────────────────────────────────

  sock.ev.on('creds.update', saveCreds);

  // ── Incoming messages ──────────────────────────────────────────────────────

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      // 1. Skip status broadcasts or empty messages
      if (!msg.message || msg.key.remoteJid === 'status@broadcast') continue;

      // 2. Ignore messages sent by the bot socket itself (prevents infinite echo loops)
      if (msg.key.id && botSentMessageIds.has(msg.key.id)) {
        botSentMessageIds.delete(msg.key.id);
        continue;
      }

      // 3. Unwrap ephemeral, view-once, and caption wrappers
      const messageContent =
        msg.message.ephemeralMessage?.message ||
        msg.message.viewOnceMessage?.message ||
        msg.message.viewOnceMessageV2?.message ||
        msg.message.documentWithCaptionMessage?.message ||
        msg.message;

      const rawRemoteJid = msg.key.remoteJid;
      const remoteJid = jidNormalizedUser(rawRemoteJid);
      const isGroup = rawRemoteJid?.endsWith('@g.us') || remoteJid?.endsWith('@g.us');

      // ── Message text for command check ────────────────────────────────────
      const rawText = (
        messageContent.conversation ||
        messageContent.extendedTextMessage?.text ||
        messageContent.imageMessage?.caption ||
        messageContent.videoMessage?.caption ||
        messageContent.documentMessage?.caption ||
        ''
      ).trim().toLowerCase();
      const botName = (process.env.BOT_NAME || 'd').toLowerCase();

      const isActivationCommand =
        rawText === '/activate' ||
        rawText === '/start' ||
        rawText === '/init' ||
        rawText === '/resume' ||
        rawText === '/wake' ||
        rawText === '/unpause' ||
        rawText === 'activate' ||
        rawText === 'start' ||
        rawText === 'init' ||
        rawText === 'resume' ||
        rawText === 'wake' ||
        rawText === 'unpause' ||
        rawText.startsWith('/activate') ||
        rawText.startsWith('/start') ||
        rawText.startsWith('/init') ||
        rawText.startsWith('/resume') ||
        rawText.startsWith('/wake') ||
        rawText.startsWith('/unpause') ||
        rawText.startsWith('activate ') ||
        rawText.startsWith('start ') ||
        rawText.startsWith('resume ') ||
        rawText.startsWith('wake ') ||
        rawText.startsWith('unpause ') ||
        rawText.startsWith('@bot') ||
        rawText.startsWith('/bot') ||
        rawText.startsWith(`@${botName}`) ||
        rawText.startsWith(`/${botName}`) ||
        rawText.startsWith(`${botName} `) ||
        rawText.startsWith(`${botName},`) ||
        rawText.startsWith(`${botName}:`);

      // ── Private 1-on-1 Direct Message (DM) Support & Auth Check ────────────
      if (!isGroup) {
        const senderJid = remoteJid;
        const isAuthorized =
          isChatAuthorized(rawRemoteJid) ||
          isChatAuthorized(senderJid) ||
          isActivationCommand;

        if (!isAuthorized) {
          console.log(`[WhatsApp] ⛔ Unactivated DM ignored from ${msg.pushName || senderJid} (send /start or /activate to begin)`);
          continue;
        }

        console.log(`[WhatsApp] 💬 1-on-1 Private message from ${msg.pushName || remoteJid}`);
        for (const handler of messageHandlers) {
          try {
            await handler(sock, msg);
          } catch (err) {
            console.error('[WhatsApp] Handler error in DM:', err.message);
          }
        }
        continue;
      }

      // ── Multi-Group Chat Handling ──────────────────────────────────────────
      const isAuthorizedGroup =
        isChatAuthorized(rawRemoteJid) ||
        isChatAuthorized(remoteJid);

      if (!isAuthorizedGroup) {
        if (isActivationCommand) {
          console.log(`\n[WhatsApp] 🚀 Activation command detected from new group: ${rawRemoteJid}`);
        } else {
          // Discovery mode: log unactivated group JID for developer visibility
          console.log(`[GROUP DISCOVERY] 📋 Message from unactivated group: ${rawRemoteJid}`);
          console.log(`  ↳ To activate, send "/activate" or "@${botName} activate" directly in that group!\n`);
          continue;
        }
      }

      // Dispatch to all registered message handlers for authorized/activating groups
      for (const handler of messageHandlers) {
        try {
          await handler(sock, msg);
        } catch (err) {
          console.error('[WhatsApp] Handler error in group:', err.message);
        }
      }
    }
  });

  return sock;
}

// ─── Public: register a message handler ──────────────────────────────────────

/**
 * Register a callback that will be invoked for every allowed group message.
 * @param {Function} fn  async (sock, msg) => void
 */
export function onMessage(fn) {
  messageHandlers.push(fn);
}

/** Returns the current active socket (may be null before first connection). */
export function getSocket() {
  return sock;
}
