import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegPath from 'ffmpeg-static';
import OpenAI from 'openai';
import { conversationTurns } from './conversation.js';

const UPLOAD_DIR = path.resolve('uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const app = express();
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Migrate retired defaults even when an older Render environment overrides them.
const configuredNotesModel = process.env.NOTES_MODEL?.trim();
const notesModel = !configuredNotesModel || ['gpt-5-mini', 'gpt-5-mini-2025-08-07'].includes(configuredNotesModel)
  ? 'gpt-6.1-terra'
  : configuredNotesModel;

function audioExtension(file) {
  const original = path.extname(file.originalname || '').toLowerCase();
  if (['.m4a', '.mp3', '.wav', '.webm', '.mp4', '.mpeg', '.mpga', '.ogg', '.flac'].includes(original)) return original;
  const mime = String(file.mimetype || '').toLowerCase();
  if (mime.includes('mp4') || mime.includes('m4a')) return '.m4a';
  if (mime.includes('mpeg')) return '.mp3';
  if (mime.includes('wav')) return '.wav';
  if (mime.includes('webm')) return '.webm';
  if (mime.includes('ogg')) return '.ogg';
  if (mime.includes('flac')) return '.flac';
  return '.m4a';
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => cb(null, `${Date.now()}-${randomUUID()}${audioExtension(file)}`),
});
const upload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });
const transcriptionUpload = multer({
  storage,
  limits: { fileSize: 96 * 1024 * 1024, files: 1, fields: 8 },
}).single('audio');
const runFile = promisify(execFile);

app.use(cors());
app.use(express.json({ limit: '12mb' }));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'notz-api', jobs: true, translation: Boolean(process.env.GOOGLE_TRANSLATE_API_KEY) }));


const confirmationHeaders = {
 'Cache-Control': 'no-store',
 'Referrer-Policy': 'no-referrer',
 'X-Content-Type-Options': 'nosniff',
 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src https://nrkbhjqiagvxtcmyusne.supabase.co; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
};
app.get('/auth/confirmed', (_req,res) => {
 res.set(confirmationHeaders).sendFile(fileURLToPath(new URL('./auth-confirm.html', import.meta.url)));
});
app.get('/auth/confirm.js', (_req,res) => {
 res.set(confirmationHeaders).type('application/javascript').sendFile(fileURLToPath(new URL('./auth-confirm.js', import.meta.url)));
});

function requireKey(res) {
  if (!process.env.OPENAI_API_KEY) {
    res.status(503).send('OPENAI_API_KEY is not configured on the server.');
    return false;
  }
  return true;
}

async function withRetry(fn, attempts = 3) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await fn(); } catch (error) {
      last = error;
      const status = Number(error?.status || 0);
      const retryable = !status || status === 408 || status === 409 || status === 429 || status >= 500;
      if (!retryable || attempt === attempts) break;
      await new Promise((resolve) => setTimeout(resolve, 900 * (2 ** (attempt - 1))));
    }
  }
  throw last;
}

function normalizeLanguage(value) {
  const code = String(value || 'auto').trim().toLowerCase();
  if (code === 'auto') return 'auto';
  return /^[a-z]{2,3}$/.test(code) ? code : 'auto';
}

async function transcribeAudio(file, language, previous) {
  const transcribePart = (audioPath, context) => withRetry(() => openai.audio.transcriptions.create({
    file: fs.createReadStream(audioPath),
    model: 'gpt-transcribe',
    language: language === 'auto' ? undefined : language,
    prompt: context ? `This is the next segment of one continuous recording. Use this prior ending only for continuity of names and phrasing: ${context}` : undefined,
  }));
  if (file.size < 25_000_000) return (await transcribePart(file.path, previous)).text || '';

  const directory = await fs.promises.mkdtemp(path.join(UPLOAD_DIR, 'transcribe-'));
  try {
    const split = (options, extension, timeout) => runFile(ffmpegPath, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '1',
      '-i', file.path, '-map', '0:a:0', ...options,
      '-f', 'segment', '-segment_time', '480', '-reset_timestamps', '1',
      path.join(directory, `%06d.${extension}`),
    ], { timeout });

    // Android recordings already contain compressed audio. Copy it into
    // smaller containers before falling back to a full conversion.
    let names = [];
    if (['.m4a', '.mp4'].includes(path.extname(file.path))) {
      try {
        await split(['-c:a', 'copy'], 'm4a', 15_000);
        names = (await fs.promises.readdir(directory)).sort();
        const sizes = await Promise.all(names.map(name => fs.promises.stat(path.join(directory, name))));
        if (sizes.some(part => part.size >= 25_000_000)) names = [];
      } catch (error) {
        console.warn('Could not split compressed transcription audio', error.code);
        names = [];
      }
    }
    try {
      if (!names.length) {
        await split(['-ac', '1', '-ar', '24000', '-c:a', 'libmp3lame', '-b:a', '48k'], 'mp3', 60_000);
        names = (await fs.promises.readdir(directory)).filter(name => name.endsWith('.mp3')).sort();
      }
    } catch (error) {
      console.error('Transcription audio conversion failed', error.code, error.signal, error.killed);
      if (error.code === 'ENOENT') throw new Error('NOTZ audio conversion is unavailable.');
      throw Object.assign(new Error('NOTZ could not prepare this audio part for transcription.'), { status: 422 });
    }
    const textParts = [];
    for (let offset = 0; offset < names.length; offset += 3) {
      const batch = names.slice(offset, offset + 3);
      const results = await Promise.allSettled(batch.map((name, index) =>
        transcribePart(path.join(directory, name), offset + index === 0 ? previous : '')));
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        const text = String(result.value.text || '').trim();
        if (text) textParts.push(text);
      }
    }
    return textParts.join('\n\n');
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

// Keep the response compatible with installed Android builds.
app.post('/transcribe', (req, res, next) => {
  transcriptionUpload(req, res, (error) => {
    if (!error) return next();
    if (req.aborted || res.destroyed) return;
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).send('This audio part exceeds the NOTZ upload limit of 96 MB.');
    }
    console.error('Transcription upload failed', error.message);
    const malformed = error instanceof multer.MulterError || error.message === 'Unexpected end of form';
    return res.status(malformed ? 400 : 500).send('NOTZ could not receive this audio part.');
  });
}, async (req, res) => {
  try {
    if (!requireKey(res)) return;
    if (!req.file) return res.status(400).send('Missing audio');
    const previous = String(req.body.previousContext || '').slice(-1200);
    const language = normalizeLanguage(req.body.language);
    res.json({ text: await transcribeAudio(req.file, language, previous) });
  } catch (e) {
    console.error(e);
    res.status(Number(e?.status) || 500).send(e?.message || 'Transcription failed');
  } finally {
    if (req.file?.path) fs.unlink(req.file.path, () => {});
  }
});

// Separate endpoint preserves existing plain-transcript behavior.
app.post('/conversation', upload.single('audio'), async (req,res) => {
  try {
    if (!requireKey(res)) return;
    if (!req.file) return res.status(400).send('Missing audio');
    const result = await withRetry(() => openai.audio.transcriptions.create({
      file: fs.createReadStream(req.file.path), model: 'gpt-4o-transcribe-diarize',
      response_format: 'diarized_json', chunking_strategy: 'auto',
    }));
    res.json({turns: conversationTurns(result)});
  } catch (error) {
    console.error('Conversation failed',error);
    res.status(Number(error?.status)||500).send(error?.message||'Conversation failed');
  } finally { if(req.file?.path) fs.unlink(req.file.path,()=>{}); }
});

const transcriptionJobs = new Map();

function publicTranscriptionJob(job) {
  return {
    jobId: job.jobId,
    status: job.status,
    totalParts: job.totalParts,
    uploadedParts: job.parts.filter(Boolean).length,
    completedParts: job.completedParts || 0,
    currentPart: job.currentPart || undefined,
    language: job.language || 'auto',
    transcript: job.status === 'completed' ? job.transcript : undefined,
    error: job.error,
  };
}

app.post('/transcription-jobs', (req, res) => {
  if (!requireKey(res)) return;
  const totalParts = Math.max(1, Math.min(100, Number(req.body?.totalParts || 0)));
  if (!Number.isFinite(totalParts) || totalParts < 1) return res.status(400).send('totalParts must be at least 1.');
  const jobId = randomUUID();
  const job = {
    jobId,
    recordingId: String(req.body?.recordingId || ''),
    title: String(req.body?.title || 'Recording'),
    language: normalizeLanguage(req.body?.language),
    totalParts,
    parts: new Array(totalParts),
    completedParts: 0,
    currentPart: 0,
    status: 'uploading',
    started: false,
    createdAt: Date.now(),
  };
  transcriptionJobs.set(jobId, job);
  res.status(201).json(publicTranscriptionJob(job));
});

app.post('/transcription-jobs/:jobId/parts/:part', upload.single('audio'), (req, res) => {
  const job = transcriptionJobs.get(req.params.jobId);
  const part = Number(req.params.part);
  if (!job || !Number.isInteger(part) || part < 1 || part > job.totalParts) {
    if (req.file?.path) fs.unlink(req.file.path, () => {});
    return res.status(404).send('Transcription job or part was not found.');
  }
  if (!req.file) return res.status(400).send('Missing audio');
  const previous = job.parts[part - 1];
  if (previous?.path && previous.path !== req.file.path) fs.unlink(previous.path, () => {});
  job.parts[part - 1] = { path: req.file.path, originalName: req.file.originalname, mime: req.file.mimetype };
  job.updatedAt = Date.now();
  const uploadedParts = job.parts.filter(Boolean).length;
  res.status(201).json({ ok: true, part, uploadedParts, totalParts: job.totalParts });
  if (uploadedParts === job.totalParts && !job.started) startTranscriptionJob(job);
});

app.get('/transcription-jobs/:jobId', (req, res) => {
  const job = transcriptionJobs.get(req.params.jobId);
  if (!job) return res.status(404).send('This transcription job is no longer available. Tap Transcribe Again to retry.');
  res.json(publicTranscriptionJob(job));
});

function startTranscriptionJob(job) {
  if (job.started) return;
  job.started = true;
  job.status = 'queued';
  setImmediate(async () => {
    const textParts = [];
    try {
      job.status = 'transcribing';
      for (let index = 0; index < job.parts.length; index += 1) {
        job.currentPart = index + 1;
        const previous = textParts.length ? textParts[textParts.length - 1].slice(-1200) : '';
        const result = await withRetry(() => openai.audio.transcriptions.create({
          file: fs.createReadStream(job.parts[index].path),
          model: 'gpt-transcribe',
          language: job.language === 'auto' ? undefined : job.language,
          prompt: previous ? `This is segment ${index + 1} of one continuous recording. Use this prior ending only for continuity of names and phrasing: ${previous}` : undefined,
        }));
        textParts.push(String(result.text || '').trim());
        job.completedParts = index + 1;
      }
      job.transcript = textParts.filter(Boolean).join('\n\n');
      job.status = 'completed';
      job.currentPart = 0;
      job.completedAt = Date.now();
    } catch (error) {
      console.error('Background transcription failed', error);
      job.status = 'error';
      job.error = error?.message || 'Transcription failed.';
    } finally {
      for (const part of job.parts) if (part?.path) fs.unlink(part.path, () => {});
    }
  });
}

function parseJson(text) {
  const clean = String(text || '').trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(clean); } catch {}
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(clean.slice(start, end + 1));
  throw new Error('The organization model returned invalid JSON. Please try again.');
}

const organizationJobs = new Map();
const allowedModes = new Set(['study-notes', 'detailed-outline', 'simple-outline', 'summary', 'key-points', 'qa-review', 'references', 'detailed-notes', 'outline', 'flashcards']);

function modeInstructions(mode) {
  const instructions = {
    'study-notes': 'Create polished study notes similar to a well-organized study handout. Start with the theme, then use numbered major sections. Include important scriptures/references, the speaker’s examples, main ideas, practical application, and concise key takeaways. Keep the progression easy to study later.',
    'detailed-outline': 'Create a detailed hierarchical outline. Use numbered major headings and clearly labeled subpoints (A., B., 1., 2., a., b. where helpful). Preserve supporting details, examples, references, transitions, and conclusions from the transcript.',
    'simple-outline': 'Create a simple outline with major headings and short supporting bullet points. Keep it clean, uncluttered, and easy to scan quickly.',
    summary: 'Create a concise but substantial summary of the full recording, followed by the most important conclusions and takeaways.',
    'key-points': 'Extract the strongest key points, memorable ideas, references, examples, conclusions, and action items without unnecessary detail.',
    'qa-review': 'Create useful review questions with accurate answers drawn only from the transcript. Group related questions into logical sections and include a short summary of what each section reinforces.',
    references: 'Extract scriptures, quotations, named sources, publications, people, dates, or other references that are explicitly mentioned. For each one, explain the point it supported in the talk. Do not invent missing citation details.',
    'detailed-notes': 'Create thorough chronological notes that follow the transcript from beginning to end, preserving the speaker’s progression and important details.',
    outline: 'Create a clean hierarchical outline with major headings, subpoints, supporting details, and references. Make the structure easy to scan.',
    flashcards: 'Create useful question-and-answer flashcards for review. Group related cards into logical sections.',
  };
  return instructions[mode] || instructions['study-notes'];
}

function normalizeDocument(value, fallbackTitle, mode) {
  const sections = Array.isArray(value?.sections) ? value.sections.map((section) => ({
    heading: String(section?.heading || 'Section'),
    body: section?.body ? String(section.body) : '',
    items: Array.isArray(section?.items) ? section.items.map(String).filter(Boolean) : [],
    qa: Array.isArray(section?.qa) ? section.qa.map((x) => ({ question: String(x?.question || ''), answer: String(x?.answer || '') })).filter((x) => x.question || x.answer) : [],
  })) : [];
  return {
    title: String(value?.title || fallbackTitle || 'Notz'),
    mode,
    summary: String(value?.summary || ''),
    sections,
  };
}

app.post('/organization-jobs', (req, res) => {
  if (!requireKey(res)) return;
  const transcript = String(req.body?.transcript || '');
  const title = String(req.body?.title || 'Untitled');
  const mode = allowedModes.has(req.body?.mode) ? req.body.mode : 'study-notes';
  if (!transcript.trim()) return res.status(400).send('Transcript required');
  const jobId = randomUUID();
  const job = { jobId, status: 'queued', title, transcript, mode, createdAt: Date.now() };
  organizationJobs.set(jobId, job);
  res.status(202).json({ jobId, status: job.status, mode });
  setImmediate(() => processOrganizationJob(job));
});

app.get('/organization-jobs/:jobId', (req, res) => {
  const job = organizationJobs.get(req.params.jobId);
  if (!job) return res.status(404).send('This organization job is no longer available. Please create it again.');
  res.json({ jobId: job.jobId, status: job.status, mode: job.mode, document: job.status === 'completed' ? job.document : undefined, error: job.error });
});

async function processOrganizationJob(job) {
  try {
    job.status = 'organizing';
    const response = await withRetry(() => openai.responses.create({
      model: notesModel,
      input: [
        {
          role: 'system',
          content: `Organize the supplied transcript accurately. Never invent a quote, scripture, source, person, date, or factual detail not supported by the transcript. ${modeInstructions(job.mode)} Return ONLY one valid JSON object with these exact keys: title (string), summary (string), sections (array). Each section must have heading (string), body (string), items (array of strings), qa (array of objects with question and answer strings).`,
        },
        { role: 'user', content: `Title: ${job.title}\nOrganization mode: ${job.mode}\n\nTranscript:\n${job.transcript}` },
      ],
    }));
    job.document = normalizeDocument(parseJson(response.output_text), job.title, job.mode);
    job.status = 'completed';
  } catch (error) {
    console.error('Background organization failed', error);
    job.status = 'error';
    job.error = error?.message || 'Organization failed.';
  } finally {
    delete job.transcript;
  }
}

function decodeGoogleText(value) {
  return String(value || '')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)));
}

function splitForTranslation(text, maxChars = 4500) {
  const source = String(text || '').trim();
  if (!source) return [];
  const paragraphs = source.split(/\n{2,}/);
  const chunks = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      if (current) { chunks.push(current); current = ''; }
      for (let i = 0; i < paragraph.length; i += maxChars) chunks.push(paragraph.slice(i, i + maxChars));
      continue;
    }
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > maxChars) {
      if (current) chunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

app.post('/translate', async (req, res) => {
  try {
    const apiKey = String(process.env.GOOGLE_TRANSLATE_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(503).send('Google Cloud Translation is not configured yet. Add GOOGLE_TRANSLATE_API_KEY after enabling Cloud Translation API.');
    }
    const text = String(req.body?.text || '');
    const targetLanguage = normalizeLanguage(req.body?.targetLanguage);
    const sourceLanguage = normalizeLanguage(req.body?.sourceLanguage);
    if (!text.trim()) return res.status(400).send('Transcript text is required.');
    if (targetLanguage === 'auto') return res.status(400).send('Choose a target language.');
    if (text.length > 500000) return res.status(413).send('This transcript is too large to translate in one request.');

    const chunks = splitForTranslation(text);
    const body = { q: chunks, target: targetLanguage, format: 'text' };
    if (sourceLanguage !== 'auto') body.source = sourceLanguage;

    const response = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data?.error?.message || `Google Cloud Translation returned ${response.status}.`;
      return res.status(response.status).send(message);
    }
    const translations = Array.isArray(data?.data?.translations) ? data.data.translations : [];
    if (!translations.length) return res.status(502).send('Google Cloud Translation returned no translated text.');

    res.json({
      text: translations.map((x) => decodeGoogleText(x.translatedText)).join('\n\n'),
      targetLanguage,
      detectedSourceLanguage: translations.find((x) => x.detectedSourceLanguage)?.detectedSourceLanguage,
    });
  } catch (error) {
    console.error('Translation failed', error);
    res.status(500).send(error?.message || 'Translation failed.');
  }
});

// Keep legacy endpoint available for an older installed beta.
app.post('/study-notes', async (req, res) => {
  try {
    if (!requireKey(res)) return;
    const transcript = String(req.body?.transcript || '');
    const title = String(req.body?.title || 'Untitled');
    if (!transcript) return res.status(400).send('Transcript required');
    const response = await withRetry(() => openai.responses.create({
      model: notesModel,
      input: [
        { role: 'system', content: 'Turn the supplied transcript into accurate, useful study notes. Never invent facts. Return ONLY JSON with: title, mainTheme, keyPoints, references, illustrations, application, reviewQuestions, summary.' },
        { role: 'user', content: `Title: ${title}\n\nTranscript:\n${transcript}` },
      ],
    }));
    res.json(parseJson(response.output_text));
  } catch (e) {
    console.error(e);
    res.status(Number(e?.status) || 500).send(e?.message || 'Study note generation failed');
  }
});

// Clean completed/failed in-memory jobs after 12 hours.
setInterval(() => {
  const cutoff = Date.now() - 12 * 60 * 60 * 1000;
  for (const [id, job] of transcriptionJobs) {
    if ((job.completedAt || job.createdAt) < cutoff && ['completed', 'error'].includes(job.status)) transcriptionJobs.delete(id);
  }
  for (const [id, job] of organizationJobs) {
    if (job.createdAt < cutoff && ['completed', 'error'].includes(job.status)) organizationJobs.delete(id);
  }
}, 30 * 60 * 1000).unref();

const port = Number(process.env.PORT || 8787);
app.listen(port, '0.0.0.0', () => console.log(`Notz API running on ${port}`));
