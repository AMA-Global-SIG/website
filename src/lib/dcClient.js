/**
 * dcClient.js — browser client for the Osaka 2027 Doctoral Consortium intake API.
 *
 * Framework-agnostic. No Astro, React, or DOM assumptions: it takes plain
 * objects and File instances, and returns plain objects. Import it from the
 * client-side <script> of the Astro pages.
 *
 * The backend is a Google Apps Script web app. Two of its quirks are handled
 * here and must not be "cleaned up" — see the comments on postJson_().
 */

// ─────────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────────

/**
 * The Apps Script /exec URL. Set PUBLIC_DC_ENDPOINT in .env — it is not a
 * secret (anyone can submit an application) but it does not belong in git.
 */
const ENDPOINT = import.meta.env.PUBLIC_DC_ENDPOINT;

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // must match CONFIG.MAX_FILE_BYTES server-side

// PDF only — must match CONFIG.ALLOWED_MIME server-side.
export const ALLOWED_MIME = ['application/pdf'];

/** Value for the <input type="file"> accept attribute. */
export const FILE_ACCEPT = '.pdf';

export const MIN_PROGRAM_YEAR = 1;
export const MAX_PROGRAM_YEAR = 7;

/** Options for the gender select. Stored in the sheet exactly as shown. */
export const GENDER_OPTIONS = ['Female', 'Male', 'Non-binary', 'Prefer not to say'];

// ─────────────────────────────────────────────────────────────
// ERROR COPY
// ─────────────────────────────────────────────────────────────

/**
 * Server error codes → sentences shown to the applicant. Never surface a raw
 * code. Anything unmapped falls back to GENERIC_ERROR.
 */
export const ERROR_MESSAGES = {
  missing_fields: 'Some required fields are still empty. Please check the highlighted fields.',
  invalid_email: 'That email address does not look valid. Please check it and try again.',
  invalid_program_year: 'Please select which year of your doctoral program you are in.',
  stipend_requires_funding_confirmation:
    'To request a stipend, please also confirm that your university cannot fund your attendance.',
  unsupported_file_type: 'Please upload PDF files only.',
  file_too_large: 'That file is larger than 10 MB. Please compress it or upload a smaller version.',
  submissions_closed: 'The submission deadline has passed and applications are now closed.',
  file_upload_failed:
    'Your details were saved but the file upload did not complete. Please contact the organizers and quote your reference number.',
  already_submitted: 'You have already completed this form. Contact the organizers if you need to change something.',
  invalid_link: 'This link is not valid. Please use the link from your acceptance email, or contact the organizers.',
  invalid_date_of_birth: 'Please enter your date of birth.',
  corrupt_upload: 'That file could not be read. Please try uploading it again.',
  network: 'We could not reach the server, so nothing was submitted. Please check your connection and try again.',
  server_error: 'Something went wrong on our side, so nothing was submitted. Please try again in a moment.',

  // Step 1 only. These say plainly that the application did NOT arrive and give
  // a fallback, because an applicant who misreads a failure as a success simply
  // never applies — the problem these messages replace.
  upload_interrupted:
    'Your application has NOT been received: the upload was interrupted before it reached us. ' +
    'Please try again. If it fails a second time, email your manuscript and cover letter to ' +
    'amaglobaldc@gmail.com and we will register your application by hand.',
  unreachable:
    'Your application has NOT been received: our application server could not be reached from your ' +
    'network. This happens on some university or company networks, with some VPNs, and in some ' +
    'countries. Please try a different network (for example a mobile hotspot), or email your ' +
    'manuscript and cover letter to amaglobaldc@gmail.com and we will register your application by hand.',
  submit_failed:
    'Your application has NOT been received because something went wrong on our side. Please try ' +
    'again in a few minutes, or email your manuscript and cover letter to amaglobaldc@gmail.com.',
};

export const GENERIC_ERROR = ERROR_MESSAGES.server_error;

export function errorMessage(code) {
  return ERROR_MESSAGES[code] || GENERIC_ERROR;
}

// ─────────────────────────────────────────────────────────────
// TRANSPORT
// ─────────────────────────────────────────────────────────────

/**
 * Apps Script cannot set custom CORS headers, so the request must qualify as a
 * CORS "simple request" to avoid a preflight.
 *
 *   DO NOT add a headers object.
 *   DO NOT set Content-Type: application/json.
 *
 * Either one triggers an OPTIONS preflight that Apps Script answers
 * incorrectly, and every submission fails with an opaque CORS error. The
 * default text/plain content type is required; the server parses the body as
 * JSON regardless.
 */
async function postJson_(payload) {
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, error: 'server_error' };
    return await res.json();
  } catch {
    return { ok: false, error: 'network' };
  }
}

async function getJson_(params, timeoutMs = 0) {
  const ctrl = timeoutMs && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const url = ENDPOINT + '?' + new URLSearchParams(params).toString();
    const res = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
    if (!res.ok) return { ok: false, error: 'server_error' };
    return await res.json();
  } catch {
    return { ok: false, error: 'network' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────
// STEP 1 TRANSPORT — timeouts, retry, diagnostics
// ─────────────────────────────────────────────────────────────

/**
 * Hard ceiling for the big Step 1 upload, upload and processing together.
 * Generous on purpose: two 10 MB PDFs are ~27 MB once encoded, which takes
 * minutes on a slow connection, and aborting a healthy upload is worse than
 * waiting. Without any ceiling a dead connection just hangs forever.
 *
 * Upload progress is NOT available here: listening to upload progress (via
 * XMLHttpRequest.upload) forces the same CORS preflight described above. The
 * page shows elapsed time instead.
 */
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const SIGNAL_TIMEOUT_MS = 15 * 1000;
const RETRY_DELAY_MS = 3000;

function newAttemptId_() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

/** Small diagnostic GET. Resolves true if it made the full round trip. */
async function signal_(params) {
  const res = await getJson_({ ...params, ua: navigator.userAgent.slice(0, 200) }, SIGNAL_TIMEOUT_MS);
  return !!res.ok;
}

/** The big POST, with a ceiling. Returns the server JSON or { ok:false, error, reason }. */
async function postStep1_(bodyText) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timer = ctrl
    ? setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, UPLOAD_TIMEOUT_MS)
    : null;
  try {
    // Same rule as postJson_: no headers object, no Content-Type.
    const res = await fetch(ENDPOINT, { method: 'POST', body: bodyText, ...(ctrl ? { signal: ctrl.signal } : {}) });
    if (!res.ok) return { ok: false, error: 'submit_failed', reason: 'http_' + res.status };
    try {
      return await res.json();
    } catch {
      // Apps Script answers a crash or timeout with an HTML page, not JSON.
      return { ok: false, error: 'submit_failed', reason: 'bad_response' };
    }
  } catch {
    return { ok: false, error: 'network', reason: timedOut ? 'timeout' : 'connection_lost' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────
// FILE HANDLING
// ─────────────────────────────────────────────────────────────

/** Reads a File into a bare base64 string (no data: prefix). */
export function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

/**
 * Client-side gate so the applicant learns about a bad file immediately rather
 * than after a multi-megabyte upload. The server re-checks both conditions.
 * Returns null when valid, or an error code.
 */
export function checkFile(file) {
  if (!file) return 'missing_file';
  if (file.size > MAX_FILE_BYTES) return 'file_too_large';

  // A few browsers report an empty type, so fall back to the extension.
  if (file.type && !ALLOWED_MIME.includes(file.type)) return 'unsupported_file_type';
  if (!file.type && !/\.pdf$/i.test(file.name)) return 'unsupported_file_type';

  return null;
}

function mimeFor_() {
  // checkFile() has already rejected anything that isn't a PDF.
  return 'application/pdf';
}

async function filePayload_(file) {
  return { mime_type: mimeFor_(), data: await toBase64(file) };
}

// ─────────────────────────────────────────────────────────────
// CLIENT-SIDE VALIDATION
// ─────────────────────────────────────────────────────────────

const REQUIRED_STEP1 = [
  'first_name',
  'last_name',
  'email',
  'university',
  'university_country',
  'citizenship',
  'gender',
  'program_year',
  'supervisor',
];

/**
 * Mirrors the server rules so the applicant gets inline feedback before any
 * upload happens. Returns { field: errorCode } — empty object means valid.
 *
 * `form` is the plain-object form state; `files` is
 * { manuscript: File, cover_letter: File }.
 */
export function validateStep1(form, files) {
  const errors = {};

  REQUIRED_STEP1.forEach((f) => {
    if (!String(form[f] ?? '').trim()) errors[f] = 'required';
  });

  if (form.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(form.email).trim())) {
    errors.email = 'invalid_email';
  }

  const year = parseInt(form.program_year, 10);
  if (form.program_year && !(year >= MIN_PROGRAM_YEAR && year <= MAX_PROGRAM_YEAR)) {
    errors.program_year = 'invalid_program_year';
  }

  // The funding confirmation is only required when a stipend is requested.
  if (form.stipend_requested && !form.stipend_no_uni_funding) {
    errors.stipend_no_uni_funding = 'stipend_requires_funding_confirmation';
  }

  const m = checkFile(files.manuscript);
  if (m) errors.manuscript = m;
  const c = checkFile(files.cover_letter);
  if (c) errors.cover_letter = c;

  return errors;
}

export function validateStep2(form) {
  const errors = {};

  ['passport_name', 'nationality', 'date_of_birth'].forEach((f) => {
    if (!String(form[f] ?? '').trim()) errors[f] = 'required';
  });

  if (form.date_of_birth && !/^\d{4}-\d{2}-\d{2}$/.test(String(form.date_of_birth))) {
    errors.date_of_birth = 'invalid_date_of_birth';
  }

  return errors;
}

// ─────────────────────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────────────────────

/**
 * Submits the initial application.
 *
 *   const res = await submitStep1(form, { manuscript, cover_letter }, setPhase);
 *   res.ok  → { ok: true, submission_id: 'DC27-0001' }
 *   !res.ok → { ok: false, error: 'file_too_large', fields?: [...] }
 *
 * `onProgress(phase, info)` is called with 'encoding', 'uploading' (info = size
 * in MB), 'checking' and 'retrying' so the UI can say what is happening.
 *
 * Failure handling, in order:
 *  1. A tiny 'attempt' signal goes out first. It almost always gets through, so
 *     the log tab shows attempts even when the upload itself never arrives, and
 *     it tells us whether Google is reachable from this network at all.
 *  2. If the upload connection drops, ask the server whether this attempt
 *     landed anyway (it often has: the script ran, only the reply was lost).
 *  3. If not, retry once with the same attempt ID. The server returns the
 *     original reference for a repeated ID, so a retry can never create a
 *     second row or a second email.
 *  4. Still failing: report the reason to the log and show an explicit
 *     "NOT received" message with an email fallback.
 */
export async function submitStep1(form, files, onProgress = () => {}) {
  const errors = validateStep1(form, files);
  if (Object.keys(errors).length) {
    return { ok: false, error: 'missing_fields', fieldErrors: errors };
  }

  const attemptId = newAttemptId_();
  const startedAt = Date.now();
  const rawMb = ((files.manuscript.size + files.cover_letter.size) / (1024 * 1024)).toFixed(1);
  const reachable = signal_({ action: 'attempt', a: attemptId, mb: rawMb });

  onProgress('encoding');
  let manuscript, cover_letter;
  try {
    manuscript = await filePayload_(files.manuscript);
    cover_letter = await filePayload_(files.cover_letter);
  } catch {
    return { ok: false, error: 'corrupt_upload' };
  }

  const bodyText = JSON.stringify({
    action: 'step1',
    attempt_id: attemptId,
    first_name: String(form.first_name).trim(),
    last_name: String(form.last_name).trim(),
    email: String(form.email).trim(),
    university: String(form.university).trim(),
    university_country: form.university_country,
    citizenship: form.citizenship,
    gender: form.gender,
    program_year: parseInt(form.program_year, 10),
    supervisor: String(form.supervisor).trim(),
    stipend_requested: !!form.stipend_requested,
    stipend_no_uni_funding: !!form.stipend_no_uni_funding,
    // Anti-bot fields. They must be listed here explicitly: this object is a
    // whitelist, and anything left out never reaches the server. Dropping them
    // made every real application arrive flagged "no_timestamp".
    dc_ref_code: String(form.dc_ref_code || ''),
    rendered_at: form.rendered_at || '',
    manuscript,
    cover_letter,
    user_agent: navigator.userAgent,
  });

  onProgress('uploading', (bodyText.length / (1024 * 1024)).toFixed(1));
  let result = await postStep1_(bodyText);

  if (!result.ok && result.error === 'network') {
    onProgress('checking');
    const status = await getJson_({ action: 'status', a: attemptId }, SIGNAL_TIMEOUT_MS);
    if (status.ok && status.found) {
      result = { ok: true, submission_id: status.submission_id };
    } else if (result.reason !== 'timeout') {
      onProgress('retrying');
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      result = await postStep1_(bodyText);
    }
  }

  if (!result.ok && (result.error === 'network' || result.error === 'submit_failed')) {
    const wasReachable = await reachable;
    signal_({
      action: 'client_error',
      a: attemptId,
      mb: rawMb,
      reason: result.reason || result.error,
      secs: Math.round((Date.now() - startedAt) / 1000),
      reach: wasReachable ? 'yes' : 'no',
    });
    if (result.error === 'network') {
      result = { ...result, error: wasReachable ? 'upload_interrupted' : 'unreachable' };
    }
  }

  onProgress('done');
  return result;
}

/**
 * Validates a Step 2 invitation token.
 * ok  → { ok: true, first_name, submission_id, already_submitted }
 * !ok → { ok: false, error: 'invalid_link' }
 *
 * The server returns invalid_link for every failure reason — bad token,
 * rejected applicant, decision not yet made — so that nobody can infer their
 * outcome from this endpoint. Do not try to give a more specific message.
 */
export async function validateToken(token) {
  if (!token) return { ok: false, error: 'invalid_link' };
  return getJson_({ action: 'validate', t: token });
}

/** Submits the post-acceptance details. */
export async function submitStep2(token, form) {
  const errors = validateStep2(form);
  if (Object.keys(errors).length) {
    return { ok: false, error: 'missing_fields', fieldErrors: errors };
  }

  return postJson_({
    action: 'step2',
    t: token,
    passport_name: String(form.passport_name).trim(),
    nationality: form.nationality,
    date_of_birth: String(form.date_of_birth).trim(),
    user_agent: navigator.userAgent,
  });
}

/** Health check, useful while wiring things up. */
export async function ping() {
  return getJson_({ action: 'ping' });
}
