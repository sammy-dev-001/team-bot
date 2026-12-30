// src/media_gen.js
// ─────────────────────────────────────────────────────────────────────────────
//  Zero-Dependency Media & Document Generator
//    1. Pure Node.js PDF 1.4 Builder (multi-page A4, headers, sections, bullets, code blocks)
//    2. AI Image Generator (Gemini Nano Banana 2.1 / 2 Lite / 3 + free fallback)
// ─────────────────────────────────────────────────────────────────────────────

import { GoogleGenAI } from '@google/genai';
import 'dotenv/config';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const aiClient = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

// ─── 1. Pure Node.js PDF 1.4 Generator ───────────────────────────────────────

/**
 * Sanitizes Unicode strings into PDF WinAnsi-compatible text and escapes
 * PDF literal string delimiters `(`, `)`, `\`.
 */
function toPdfSafeText(input = '') {
  const normalized = String(input || '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, ' - ')
    .replace(/\u2013/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[\u2022\u25CF\u25AA]/g, '\x95') // WinAnsi bullet
    .replace(/\u2192/g, '->')
    .replace(/\u2713|\u2705/g, '[DONE]')
    .replace(/\u26A0\uFE0F?|\uD83D\uDEA8/g, '[!]')
    // Strip remaining non-WinAnsi characters (e.g. multi-byte emojis) cleanly
    .replace(/[^\x09\x0A\x20-\x7E\x95\xA0-\xFF]/g, '')
    .trimEnd();

  return normalized;
}

function escapePdfLiteral(str = '') {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (str[i] === '\\') out += '\\\\';
    else if (str[i] === '(') out += '\\(';
    else if (str[i] === ')') out += '\\)';
    else if (code === 0x95) out += '\\225'; // octal WinAnsi bullet
    else if (code >= 0x20 && code <= 0x7e) out += str[i];
    else if (code >= 0xa0 && code <= 0xff) out += '\\' + code.toString(8).padStart(3, '0');
  }
  return out;
}

/**
 * Wraps a single paragraph into lines that fit within `maxChars`.
 */
function wrapLine(text, maxChars = 84) {
  if (!text) return [''];
  const words = text.split(/\s+/);
  const lines = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      if (word.length > maxChars) {
        for (let i = 0; i < word.length; i += maxChars) {
          lines.push(word.slice(i, i + maxChars));
        }
      } else {
        current = word;
      }
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ' ' + word;
    } else {
      lines.push(current);
      if (word.length > maxChars) {
        for (let i = 0; i < word.length; i += maxChars) {
          const slice = word.slice(i, i + maxChars);
          if (i + maxChars >= word.length) current = slice;
          else lines.push(slice);
        }
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

/**
 * Parses markdown-like text into styled layout blocks (headings, bullets, code, body).
 */
function parseContentToBlocks(rawText = '') {
  const blocks = [];
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let inCode = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      blocks.push({ kind: 'code', text: toPdfSafeText(raw) });
      continue;
    }
    if (!trimmed) {
      blocks.push({ kind: 'spacer' });
      continue;
    }
    // Markdown or WhatsApp section headings
    const headingMatch = trimmed.match(/^(?:#{1,3}\s+|\*(.+)\*:?$)/);
    if (trimmed.startsWith('#')) {
      blocks.push({ kind: 'heading', text: toPdfSafeText(trimmed.replace(/^#{1,4}\s+/, '').replace(/\*/g, '')) });
    } else if (headingMatch && headingMatch[1] && trimmed.length < 70 && !trimmed.slice(1, -1).includes('*')) {
      blocks.push({ kind: 'heading', text: toPdfSafeText(headingMatch[1]) });
    } else if (/^[-*•]\s+/.test(trimmed)) {
      const cleanBullet = toPdfSafeText(trimmed.replace(/^[-*•]\s+/, '').replace(/\*([^*]+)\*/g, '$1'));
      blocks.push({ kind: 'bullet', text: cleanBullet });
    } else {
      const cleanBody = toPdfSafeText(trimmed.replace(/\*([^*]+)\*/g, '$1'));
      blocks.push({ kind: 'body', text: cleanBody });
    }
  }

  return blocks;
}

/**
 * Builds a complete, multi-page A4 PDF 1.4 Buffer with zero external dependencies.
 *
 * @param {object} options
 * @param {string} options.title
 * @param {string} [options.subtitle]
 * @param {string} [options.author]
 * @param {Array<{heading?: string, content?: string}>} [options.sections]
 * @param {string} [options.rawText]
 * @returns {Buffer}
 */
export function buildPdfBuffer({
  title = 'Squad Document',
  subtitle = '',
  author = `${process.env.BOT_NAME || 'D'} — Squad Assistant`,
  sections = [],
  rawText = '',
} = {}) {
  const PAGE_W = 595.28; // A4 width in pt
  const PAGE_H = 841.89; // A4 height in pt
  const MARGIN_X = 50;
  const TOP_Y = PAGE_H - 56;
  const BOTTOM_Y = 58;

  // Build unified block stream
  const allBlocks = [];
  if (Array.isArray(sections) && sections.length > 0) {
    for (const sec of sections) {
      if (sec?.heading) {
        allBlocks.push({ kind: 'heading', text: toPdfSafeText(sec.heading) });
      }
      if (sec?.content) {
        allBlocks.push(...parseContentToBlocks(sec.content));
      }
      allBlocks.push({ kind: 'spacer' });
    }
  }
  if (rawText) {
    allBlocks.push(...parseContentToBlocks(rawText));
  }
  if (allBlocks.length === 0) {
    allBlocks.push({ kind: 'body', text: 'No additional content provided.' });
  }

  // Paginate drawing commands
  const pages = [];
  let currentCmds = [];
  let cursorY = TOP_Y;

  const startNewPage = (isFirstPage = false) => {
    if (!isFirstPage) {
      pages.push(currentCmds);
      currentCmds = [];
      cursorY = TOP_Y;
    }

    if (isFirstPage) {
      // Top accent banner bar
      currentCmds.push('0.09 0.40 0.27 rg');
      currentCmds.push(`${MARGIN_X} ${PAGE_H - 42} ${PAGE_W - MARGIN_X * 2} 4 re f`);
      currentCmds.push('0 0 0 rg');

      // Document Title
      const safeTitle = toPdfSafeText(title) || 'Squad Document';
      const titleLines = wrapLine(safeTitle, 52);
      cursorY = PAGE_H - 68;
      for (const tl of titleLines) {
        currentCmds.push(`BT /F2 18 Tf ${MARGIN_X} ${cursorY.toFixed(2)} Td (${escapePdfLiteral(tl)}) Tj ET`);
        cursorY -= 23;
      }

      // Metadata / Subtitle line
      const dateStr = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const metaText = toPdfSafeText(subtitle || `Prepared by ${author}  |  ${dateStr}`);
      currentCmds.push('0.35 0.35 0.35 rg');
      currentCmds.push(`BT /F3 9.5 Tf ${MARGIN_X} ${cursorY.toFixed(2)} Td (${escapePdfLiteral(metaText)}) Tj ET`);
      currentCmds.push('0 0 0 rg');
      cursorY -= 14;

      // Divider rule
      currentCmds.push('0.80 0.80 0.80 RG 0.75 w');
      currentCmds.push(`${MARGIN_X} ${cursorY.toFixed(2)} m ${PAGE_W - MARGIN_X} ${cursorY.toFixed(2)} l S`);
      currentCmds.push('0 0 0 RG');
      cursorY -= 22;
    }
  };

  const ensureSpace = (neededPt) => {
    if (cursorY - neededPt < BOTTOM_Y) {
      startNewPage(false);
    }
  };

  startNewPage(true);

  for (const block of allBlocks) {
    if (block.kind === 'spacer') {
      cursorY -= 8;
      continue;
    }

    if (block.kind === 'heading') {
      ensureSpace(32);
      cursorY -= 6;
      const lines = wrapLine(block.text, 68);
      currentCmds.push('0.08 0.32 0.22 rg');
      for (const hl of lines) {
        ensureSpace(18);
        currentCmds.push(`BT /F2 12.5 Tf ${MARGIN_X} ${cursorY.toFixed(2)} Td (${escapePdfLiteral(hl)}) Tj ET`);
        cursorY -= 17;
      }
      currentCmds.push('0 0 0 rg');
      cursorY -= 2;
      continue;
    }

    if (block.kind === 'bullet') {
      const lines = wrapLine(block.text, 78);
      for (let i = 0; i < lines.length; i++) {
        ensureSpace(15);
        const prefix = i === 0 ? '\x95  ' : '    ';
        currentCmds.push(`BT /F1 10.5 Tf ${MARGIN_X + 6} ${cursorY.toFixed(2)} Td (${escapePdfLiteral(prefix + lines[i])}) Tj ET`);
        cursorY -= 14.5;
      }
      cursorY -= 2;
      continue;
    }

    if (block.kind === 'code') {
      const lines = wrapLine(block.text || ' ', 76);
      for (const cl of lines) {
        ensureSpace(14);
        currentCmds.push('0.95 0.96 0.97 rg');
        currentCmds.push(`${MARGIN_X} ${(cursorY - 3).toFixed(2)} ${PAGE_W - MARGIN_X * 2} 13 re f`);
        currentCmds.push('0.15 0.15 0.15 rg');
        currentCmds.push(`BT /F4 9 Tf ${MARGIN_X + 6} ${cursorY.toFixed(2)} Td (${escapePdfLiteral(cl)}) Tj ET`);
        currentCmds.push('0 0 0 rg');
        cursorY -= 13;
      }
      continue;
    }

    // Standard body paragraph
    const lines = wrapLine(block.text, 84);
    for (const bl of lines) {
      ensureSpace(15);
      currentCmds.push(`BT /F1 10.5 Tf ${MARGIN_X} ${cursorY.toFixed(2)} Td (${escapePdfLiteral(bl)}) Tj ET`);
      cursorY -= 14.5;
    }
    cursorY -= 3;
  }

  pages.push(currentCmds);

  // Add footer with page numbers to every page
  const totalPages = pages.length;
  for (let idx = 0; idx < totalPages; idx++) {
    const footerLeft = toPdfSafeText(author);
    const footerRight = `Page ${idx + 1} of ${totalPages}`;
    pages[idx].push('0.85 0.85 0.85 RG 0.5 w');
    pages[idx].push(`${MARGIN_X} 42 m ${PAGE_W - MARGIN_X} 42 l S`);
    pages[idx].push('0.45 0.45 0.45 rg');
    pages[idx].push(`BT /F1 8.5 Tf ${MARGIN_X} 28 Td (${escapePdfLiteral(footerLeft)}) Tj ET`);
    pages[idx].push(`BT /F1 8.5 Tf ${PAGE_W - MARGIN_X - 58} 28 Td (${escapePdfLiteral(footerRight)}) Tj ET`);
    pages[idx].push('0 0 0 rg');
  }

  // Assemble PDF objects:
  // 1: Catalog, 2: Pages, 3: Helvetica, 4: Helvetica-Bold, 5: Helvetica-Oblique, 6: Courier
  // Then for each page i: Page object + Content stream object
  const objects = [];
  const addObject = (body) => {
    objects.push(body);
    return objects.length; // 1-indexed object number
  };

  addObject('<< /Type /Catalog /Pages 2 0 R >>'); // 1
  addObject(''); // 2 (placeholder for Pages)
  addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'); // 3 (/F1)
  addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'); // 4 (/F2)
  addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>'); // 5 (/F3)
  addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>'); // 6 (/F4)

  const pageObjectIds = [];
  for (const cmds of pages) {
    const streamText = cmds.join('\n');
    const streamLen = Buffer.byteLength(streamText, 'latin1');
    const contentId = addObject(`<< /Length ${streamLen} >>\nstream\n${streamText}\nendstream`);
    const pageId = addObject(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> ` +
      `/Contents ${contentId} 0 R >>`
    );
    pageObjectIds.push(pageId);
  }

  const kidsRef = pageObjectIds.map((id) => `${id} 0 R`).join(' ');
  objects[1] = `<< /Type /Pages /Kids [${kidsRef}] /Count ${pageObjectIds.length} >>`;

  // Serialize with exact byte offsets
  const chunks = [];
  let offset = 0;
  const pushStr = (s) => {
    const buf = Buffer.from(s, 'latin1');
    chunks.push(buf);
    offset += buf.length;
  };

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const xrefOffsets = [0]; // object 0
  for (let i = 0; i < objects.length; i++) {
    xrefOffsets.push(offset);
    pushStr(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
  }

  const xrefStart = offset;
  pushStr(`xref\n0 ${objects.length + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i++) {
    pushStr(`${String(xrefOffsets[i]).padStart(10, '0')} 00000 n \n`);
  }

  pushStr(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  );

  return Buffer.concat(chunks);
}

// ─── 2. AI Image Generation (Gemini Nano Banana + Zero-Key Fallback) ─────────

/**
 * Recursively extracts the first base64 image block from a Gemini Interactions REST payload.
 */
function extractImageFromInteractionsPayload(data) {
  if (!data || typeof data !== 'object') return null;

  if (data.output_image?.data) {
    return {
      buffer: Buffer.from(data.output_image.data, 'base64'),
      mimeType: data.output_image.mime_type || 'image/png',
    };
  }

  const steps = data.steps || data.outputs || [];
  for (const step of steps) {
    const blocks = step?.content || step?.parts || (Array.isArray(step) ? step : [step]);
    for (const block of blocks) {
      if (block?.type === 'image' && block?.data) {
        return {
          buffer: Buffer.from(block.data, 'base64'),
          mimeType: block.mime_type || 'image/png',
        };
      }
      if (block?.inlineData?.data && block?.inlineData?.mimeType?.startsWith('image/')) {
        return {
          buffer: Buffer.from(block.inlineData.data, 'base64'),
          mimeType: block.inlineData.mimeType,
        };
      }
    }
  }

  return null;
}

/**
 * Generates an image Buffer from a text prompt.
 * Priority:
 *  1. Gemini Interactions API (`gemini-nano-banana-2.1`, `gemini-3.1-flash-lite-image`, `gemini-nano-banana-3`)
 *  2. Gemini `generateContent` image modality on `@google/genai`
 *  3. Free zero-key fallback (`image.pollinations.ai`) so deployments without paid image quota still work!
 *
 * @param {string} prompt
 * @returns {Promise<{ buffer: Buffer, mimeType: string, provider: string }>}
 */
export async function generateImageBuffer(prompt) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    throw new Error('Image prompt cannot be empty.');
  }

  const geminiImageModels = [
    process.env.GEMINI_IMAGE_MODEL,
    'gemini-nano-banana-2.1',
    'gemini-3.1-flash-image',
    'gemini-3.1-flash-lite-image',
    'gemini-3-pro-image',
    'gemini-nano-banana-3',
  ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

  // 1. Try Gemini Nano Banana models when GEMINI_API_KEY is available
  if (GEMINI_API_KEY) {
    for (const model of geminiImageModels) {
      // 1a. Official Gemini Interactions REST endpoint
      try {
        const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          headers: {
            'x-goog-api-key': GEMINI_API_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            input: [{ type: 'text', text: cleanPrompt }],
            response_modalities: ['image', 'text'],
            store: false,
          }),
          signal: AbortSignal.timeout(25000),
        });

        if (res.ok) {
          const json = await res.json();
          const extracted = extractImageFromInteractionsPayload(json);
          if (extracted?.buffer?.length > 1000) {
            console.log(`[MediaGen] 🎨 Generated image via Gemini Interactions (${model})`);
            return { ...extracted, provider: model };
          }
        } else {
          const errSnippet = (await res.text()).slice(0, 180);
          console.warn(`[MediaGen] Gemini Interactions (${model}) HTTP ${res.status}: ${errSnippet}`);
        }
      } catch (err) {
        console.warn(`[MediaGen] Interactions image call (${model}) notice:`, err.message);
      }

      // 1b. @google/genai generateContent fallback
      if (aiClient) {
        try {
          const response = await aiClient.models.generateContent({
            model,
            contents: cleanPrompt,
            config: {
              responseModalities: ['IMAGE', 'TEXT'],
            },
          });
          const parts = response?.candidates?.[0]?.content?.parts || [];
          for (const part of parts) {
            if (part?.inlineData?.data && (part.inlineData.mimeType || '').startsWith('image/')) {
              const buffer = Buffer.from(part.inlineData.data, 'base64');
              if (buffer.length > 1000) {
                console.log(`[MediaGen] 🎨 Generated image via Gemini generateContent (${model})`);
                return {
                  buffer,
                  mimeType: part.inlineData.mimeType || 'image/png',
                  provider: model,
                };
              }
            }
          }
        } catch (err) {
          console.warn(`[MediaGen] generateContent image (${model}) notice:`, err.message?.slice(0, 180));
        }
      }
    }

    // 1c. Try Imagen 4 via @google/genai generateImages if Nano Banana models were unavailable on this key
    if (aiClient && typeof aiClient.models?.generateImages === 'function') {
      for (const imagenModel of ['imagen-4.0-fast-generate-001', 'imagen-4.0-generate-001']) {
        try {
          const res = await aiClient.models.generateImages({
            model: imagenModel,
            prompt: cleanPrompt,
            config: { numberOfImages: 1, outputMimeType: 'image/png' },
          });
          const b64 = res?.generatedImages?.[0]?.image?.imageBytes;
          if (b64) {
            const buffer = Buffer.from(b64, 'base64');
            if (buffer.length > 1000) {
              console.log(`[MediaGen] 🎨 Generated image via ${imagenModel} (${buffer.length} bytes)`);
              return { buffer, mimeType: 'image/png', provider: imagenModel };
            }
          }
        } catch (err) {
          console.warn(`[MediaGen] ${imagenModel} notice:`, err.message?.slice(0, 180));
        }
      }
    }
  }

  // 2. High-quality Flux fallback via Pollinations (explicit `model=flux&enhance=true` avoids low-res placeholders)
  const seed = Math.floor(Math.random() * 1_000_000);
  const encoded = encodeURIComponent(cleanPrompt.slice(0, 450));
  const fallbackUrls = [
    `https://image.pollinations.ai/prompt/${encoded}?model=flux&enhance=true&width=1024&height=1024&nologo=true&seed=${seed}`,
    `https://gen.pollinations.ai/image/${encoded}?model=flux&enhance=true&width=1024&height=1024&nologo=true&seed=${seed}`,
  ];

  let lastStatus = 'timeout';
  for (const fallbackUrl of fallbackUrls) {
    try {
      const res = await fetch(fallbackUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; D-Squad-Assistant/2.0)' },
        signal: AbortSignal.timeout(35000),
      });
      if (!res.ok) {
        lastStatus = `HTTP ${res.status}`;
        continue;
      }
      const ctype = res.headers.get('content-type') || '';
      if (!ctype.startsWith('image/')) {
        lastStatus = `Non-image content-type (${ctype})`;
        continue;
      }
      const arrBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrBuf);
      if (buffer.length > 5000) {
        console.log(`[MediaGen] 🎨 Generated image via Flux fallback (${buffer.length} bytes)`);
        return {
          buffer,
          mimeType: ctype || 'image/jpeg',
          provider: 'pollinations-flux',
        };
      }
    } catch (fbErr) {
      lastStatus = fbErr.message;
    }
  }

  throw new Error(`Image generation unavailable (${lastStatus}). Check GEMINI_API_KEY or retry in a moment.`);
}
