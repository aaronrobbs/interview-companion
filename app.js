// Interview Companion — runs entirely in your browser. Plans, transcripts and your API key stay in localStorage.
const LS = { settings: 'ic.settings', plans: 'ic.plans', session: 'ic.session', last: 'ic.lastSummary', armed: 'ic.armed' };
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const uid = () => Math.random().toString(36).slice(2, 9);
const fmt = ms => { const neg = ms < 0; ms = Math.abs(ms); const s = Math.round(ms / 1000); const m = Math.floor(s / 60); const r = s % 60; return (neg ? '+' : '') + m + ':' + String(r).padStart(2, '0'); };
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms); }

let settings = Object.assign({ apiKey: '', textModel: 'gpt-4.1-mini', sttModel: 'gpt-4o-transcribe', chunkSec: 15, chime: false }, load(LS.settings, {}));
let plans = load(LS.plans, []);
let draft = null;      // plan being reviewed
let S = load(LS.session, null); // live session
let view = 'home';
let armed = load(LS.armed, null); // { title, startAt, endAt, mode, plan, armedAt }
const app = $('#app');

// ---------- plan model ----------
const PROTECT_RE = /(q\s*&\s*a|questions? for (me|us|you)|their questions|candidate questions|wrap|close|closing|next steps)/i;
function normalizePlan(p) {
  p = p || {};
  const sections = (p.sections || []).map((s, i) => ({
    id: s.id || 's' + (i + 1),
    title: String(s.title || 'Section ' + (i + 1)).trim(),
    minutes: Math.max(0, Number(s.minutes) || 0),
    objectives: arr(s.objectives),
    talkingPoints: arr(s.talkingPoints || s.talking_points),
    protected: s.protected ?? PROTECT_RE.test(s.title || ''),
    questions: (s.questions || []).map((q, j) => typeof q === 'string' ? { id: 's' + (i + 1) + 'q' + (j + 1), text: q, followUps: [] } : ({ id: q.id || 's' + (i + 1) + 'q' + (j + 1), text: String(q.text || q.question || '').trim(), followUps: arr(q.followUps || q.follow_ups) })).filter(q => q.text)
  }));
  // re-id to keep ids unique and stable
  sections.forEach((s, i) => { s.id = 's' + (i + 1); s.questions.forEach((q, j) => q.id = s.id + 'q' + (j + 1)); });
  const sum = sections.reduce((a, s) => a + s.minutes, 0);
  let total = Number(p.totalMinutes) || sum || 45;
  if (!sum && sections.length) sections.forEach(s => s.minutes = Math.round(total / sections.length));
  return { id: p.id || uid(), title: String(p.title || 'Interview').trim(), totalMinutes: total, sections, savedAt: Date.now() };
}
function arr(v) { if (!v) return []; if (Array.isArray(v)) return v.map(String).map(s => s.trim()).filter(Boolean); return String(v).split(/\n+/).map(s => s.replace(/^[-*•]\s*/, '').trim()).filter(Boolean); }
function looksLikePlan(o) { return o && Array.isArray(o.sections) && o.sections.length; }

// Offline fallback parser for markdown/plain text when no API key is set.
function heuristicParse(text) {
  const lines = text.split(/\r?\n/); const sections = []; let cur = null, lastQ = null, title = '';
  const minRe = /(\d+)\s*(?:min|mins|minutes|m)\b/i;
  for (let raw of lines) {
    const line = raw.trim(); if (!line) continue;
    const indent = raw.match(/^\s*/)[0].length;
    const isHeading = /^#{1,6}\s/.test(line) || (/^[A-Z0-9].{0,80}$/.test(line) && minRe.test(line) && !/\?$/.test(line) && !/^[-*•\d]/.test(line));
    if (/^#\s/.test(line) && !title && !minRe.test(line)) { title = line.replace(/^#\s*/, ''); continue; }
    if (isHeading) { const t = line.replace(/^#+\s*/, ''); const m = t.match(minRe); cur = { title: t.replace(/[\(\[\-–—:]*\s*\d+\s*(?:min|mins|minutes|m)\b[\)\]]*/i, '').replace(/[:\-–—\s]+$/, '').trim(), minutes: m ? +m[1] : 0, objectives: [], talkingPoints: [], questions: [] }; sections.push(cur); lastQ = null; continue; }
    if (!cur) { cur = { title: 'Intro', minutes: 0, objectives: [], talkingPoints: [], questions: [] }; sections.push(cur); }
    const b = line.replace(/^([-*•]|\d+[.)])\s*/, '');
    if (/^(objective|goal)s?\s*:/i.test(b)) { cur.objectives.push(b.replace(/^[^:]+:\s*/, '')); continue; }
    if (/\?\s*$/.test(b)) { if (lastQ && indent >= 2) lastQ.followUps.push(b); else { lastQ = { text: b, followUps: [] }; cur.questions.push(lastQ); } continue; }
    if (lastQ && indent >= 2) { lastQ.followUps.push(b); continue; }
    cur.talkingPoints.push(b);
  }
  return { title: title || 'Interview', sections };
}

// ---------- OpenAI ----------
async function openaiJSON(system, user) {
  if (!settings.apiKey) throw new Error('Add your OpenAI key in Settings first.');
  const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.apiKey },
    body: JSON.stringify({ model: settings.textModel, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
  if (!r.ok) throw new Error('OpenAI ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const j = await r.json(); return JSON.parse(j.choices[0].message.content);
}
const INGEST_PROMPT = 'You convert an interviewer\'s plan (any format) into a structured run of show. Return JSON only: {"title":string,"totalMinutes":number,"sections":[{"title":string,"minutes":number,"objectives":[string],"talkingPoints":[string],"questions":[{"text":string,"followUps":[string]}],"protected":boolean}]}. Rules: keep the author\'s order and wording (light cleanup only); questions are things the interviewer will ask the candidate; follow-ups are optional probes under a question; talkingPoints are things the interviewer says (intros, framing, pitch); objectives are what the section should learn. If minutes are missing, allocate sensibly so they sum to totalMinutes (default 45 if no length is given). Mark protected=true for candidate Q&A / wrap-up time. Do not invent questions that are not in the plan.';
async function ingestText(text) {
  try { const o = JSON.parse(text); if (looksLikePlan(o)) return normalizePlan(o); } catch {}
  if (!settings.apiKey) { toast('No API key set, used the basic parser. Check sections below.'); return normalizePlan(heuristicParse(text)); }
  return normalizePlan(await openaiJSON(INGEST_PROMPT, text.slice(0, 60000)));
}
async function fileToText(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf')) {
    const pdfjs = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.worker.min.mjs';
    const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise; let out = '';
    for (let i = 1; i <= pdf.numPages; i++) { const pg = await pdf.getPage(i); const c = await pg.getTextContent(); let lastY = null; for (const it of c.items) { if (lastY !== null && Math.abs(it.transform[5] - lastY) > 2) out += '\n'; out += it.str; lastY = it.transform[5]; } out += '\n'; }
    return out;
  }
  if (name.endsWith('.docx')) { if (!window.mammoth) throw new Error('Word reader still loading, try again in a second.'); const r = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() }); return r.value; }
  return await file.text();
}

// ---------- views ----------
function render() { app.innerHTML = ''; ({ home: renderHome, review: renderReview, live: renderLive, summary: renderSummary, settings: renderSettings, armed: renderArmed })[view](); }
const hm = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const armedPending = () => armed && armed.endAt > Date.now();

function renderHome() {
  app.innerHTML = '<div class="wrap">' +
    '<div class="row"><div class="grow"><h1>Interview Companion</h1><div class="muted">Drop in this interview\'s plan. It gets turned into a run of show you can glance at, then start.</div></div><button id="gear" class="ghost">Settings</button></div>' +
    (armedPending() && !armed.armedAt ? '<div class="card"><b>Up next: ' + esc(armed.title || 'Interview') + '</b> <span class="muted">' + new Date(armed.startAt).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ', ' + hm(armed.startAt) + '–' + hm(armed.endAt) + '. ' + (armed.plan ? 'Its plan is loaded.' : 'Upload its plan below and it will start on its own.') + '</span>' + (armed.plan ? ' <button id="openarmed" class="small">Review plan</button>' : '') + ' <button id="dropArmed" class="small ghost">Dismiss</button></div>' : '') +
    (settings.apiKey ? '' : '<div class="card"><b>Add your OpenAI key</b> <span class="muted">to read any plan format and to listen live. It stays in this browser only.</span> <button id="gear2" class="small">Open settings</button></div>') +
    '<div class="card"><div id="drop" class="drop"><b>Upload plan</b><br><span>Word, PDF, Markdown, text or JSON. Click or drop a file.</span><input id="file" type="file" accept=".docx,.pdf,.md,.markdown,.txt,.json,text/*" class="hidden"></div>' +
    '<label>Or paste it</label><textarea id="paste" placeholder="Paste your plan here…"></textarea><div class="row" style="margin-top:10px"><button id="ingest" class="primary">Read plan</button><span id="busy" class="muted"></span></div></div>' +
    (plans.length ? '<div class="card"><h2>Recent plans</h2><div class="list">' + plans.map((p, i) => '<div class="item"><div class="grow"><b>' + esc(p.title) + '</b> <span class="muted">' + p.totalMinutes + ' min · ' + p.sections.length + ' sections · ' + new Date(p.savedAt).toLocaleDateString() + '</span></div><button class="small" data-open="' + i + '">Open</button><button class="small ghost" data-del="' + i + '">Remove</button></div>').join('') + '</div></div>' : '') +
    (load(LS.last, null) ? '<div class="card row"><div class="grow">Last interview summary is saved.</div><button id="lastsum" class="small">View</button></div>' : '') +
    '</div>';
  $('#gear').onclick = () => { view = 'settings'; render(); }; const g2 = $('#gear2'); if (g2) g2.onclick = $('#gear').onclick;
  const drop = $('#drop'), file = $('#file');
  drop.onclick = () => file.click();
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); }; drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); };
  file.onchange = () => file.files[0] && handleFile(file.files[0]);
  $('#ingest').onclick = () => { const t = $('#paste').value.trim(); if (t) doIngest(() => t); };
  app.querySelectorAll('[data-open]').forEach(b => b.onclick = () => { draft = structuredClone(plans[+b.dataset.open]); view = 'review'; render(); });
  app.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { plans.splice(+b.dataset.del, 1); save(LS.plans, plans); render(); });
  const ls = $('#lastsum'); if (ls) ls.onclick = () => { S = load(LS.last, null); view = 'summary'; render(); };
  const oa = $('#openarmed'); if (oa) oa.onclick = () => { draft = structuredClone(armed.plan); view = 'review'; render(); };
  const da = $('#dropArmed'); if (da) da.onclick = () => { armed = null; localStorage.removeItem(LS.armed); render(); };
}
function handleFile(f) { doIngest(() => fileToText(f)); }
async function doIngest(getText) {
  const busy = $('#busy'); busy.textContent = 'Reading plan…';
  try { const text = await getText(); draft = await ingestText(text); view = 'review'; render(); }
  catch (e) { busy.textContent = ''; toast(e.message, 5000); }
}

function renderReview() {
  const p = draft; const sum = p.sections.reduce((a, s) => a + s.minutes, 0);
  app.innerHTML = '<div class="wrap"><div class="row"><div class="grow"><input id="ptitle" value="' + esc(p.title) + '" style="font-size:20px;font-weight:600"></div>' +
    '<label style="margin:0">Total min</label><input id="ptotal" type="number" min="5" value="' + p.totalMinutes + '" style="width:90px"></div>' +
    '<div class="muted" style="margin-top:6px">Sections add up to ' + sum + ' min' + (sum !== p.totalMinutes ? ' (total is ' + p.totalMinutes + ')' : '') + '. Edit anything, or just start.</div>' +
    p.sections.map((s, i) => '<div class="sec" data-i="' + i + '"><div class="head"><input class="t" value="' + esc(s.title) + '"><input class="m" type="number" min="0" value="' + s.minutes + '"><span class="muted">min</span>' +
      '<label class="pill" style="margin:0;cursor:pointer"><input type="checkbox" class="pr" ' + (s.protected ? 'checked' : '') + ' style="width:auto;margin-right:4px">protected</label>' +
      '<button class="small ghost up">↑</button><button class="small ghost dn">↓</button><button class="small ghost rm">✕</button></div>' +
      '<label>Objectives (one per line)</label><textarea class="ob" style="min-height:44px">' + esc(s.objectives.join('\n')) + '</textarea>' +
      '<label>Talking points</label><textarea class="tp" style="min-height:44px">' + esc(s.talkingPoints.join('\n')) + '</textarea>' +
      '<label>Questions (one per line; indent follow-ups with "  - ")</label><textarea class="qs">' + esc(s.questions.map(q => q.text + q.followUps.map(f => '\n  - ' + f).join('')).join('\n')) + '</textarea></div>').join('') +
    '<div class="row" style="margin-top:14px"><button id="addsec" class="small">+ Section</button><div class="grow"></div><button id="export" class="small ghost">Export JSON</button><button id="back" class="ghost">Back</button>' + (armedPending() && armed.startAt > Date.now() ? '<button id="start">Start now</button><button id="arm" class="primary">Start on its own at ' + hm(armed.startAt) + '</button>' : '<button id="start" class="primary">Start interview</button>') + '</div></div>';
  const collect = () => {
    p.title = $('#ptitle').value.trim() || 'Interview'; p.totalMinutes = Math.max(5, +$('#ptotal').value || 45);
    app.querySelectorAll('.sec').forEach(el => { const s = p.sections[+el.dataset.i];
      s.title = $('.t', el).value.trim(); s.minutes = Math.max(0, +$('.m', el).value || 0); s.protected = $('.pr', el).checked;
      s.objectives = arr($('.ob', el).value); s.talkingPoints = arr($('.tp', el).value);
      const qs = []; $('.qs', el).value.split('\n').forEach(l => { if (!l.trim()) return; if (/^\s+[-*•]?\s*/.test(l) && /^\s/.test(l) && qs.length) qs[qs.length - 1].followUps.push(l.replace(/^\s*[-*•]?\s*/, '')); else qs.push({ text: l.replace(/^[-*•]\s*/, '').trim(), followUps: [] }); });
      s.questions = qs; });
    draft = normalizePlan(p);
  };
  app.querySelectorAll('.sec').forEach(el => { const i = +el.dataset.i;
    $('.up', el).onclick = () => { collect(); if (i > 0) [draft.sections[i - 1], draft.sections[i]] = [draft.sections[i], draft.sections[i - 1]]; render(); };
    $('.dn', el).onclick = () => { collect(); if (i < draft.sections.length - 1) [draft.sections[i + 1], draft.sections[i]] = [draft.sections[i], draft.sections[i + 1]]; render(); };
    $('.rm', el).onclick = () => { collect(); draft.sections.splice(i, 1); render(); }; });
  $('#ptotal').onchange = () => { collect(); render(); };
  $('#addsec').onclick = () => { collect(); draft.sections.push({ title: 'New section', minutes: 5, objectives: [], talkingPoints: [], questions: [] }); draft = normalizePlan(draft); render(); };
  $('#export').onclick = () => { collect(); download(draft.title.replace(/\W+/g, '-') + '.json', JSON.stringify(draft, null, 2)); };
  $('#back').onclick = () => { view = 'home'; render(); };
  $('#start').onclick = () => { collect(); remember(draft); chooseMode(false, mode => beginSession(draft, mode, armedPending() && armed.startAt <= Date.now() + 15 * 60000 ? armed.endAt : null, false)); };
  const ab = $('#arm'); if (ab) ab.onclick = () => { collect(); remember(draft); chooseMode(true, mode => { armed = Object.assign(armed, { plan: draft, mode, armedAt: Date.now() }); save(LS.armed, armed); view = 'armed'; render(); }); };
}
function remember(p) { plans = [p, ...plans.filter(x => x.id !== p.id)].slice(0, 20); save(LS.plans, plans); }
function download(name, text) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name; a.click(); }

function renderSettings() {
  app.innerHTML = '<div class="wrap"><h1>Settings</h1><div class="card">' +
    '<label>OpenAI API key (stored only in this browser)</label><input id="k" type="password" value="' + esc(settings.apiKey) + '" placeholder="sk-…">' +
    '<label>Model for reading plans and tracking coverage</label><input id="tm" value="' + esc(settings.textModel) + '">' +
    '<label>Transcription model</label><input id="sm" value="' + esc(settings.sttModel) + '">' +
    '<label>Transcribe every (seconds)</label><input id="cs" type="number" min="8" max="60" value="' + settings.chunkSec + '">' +
    '<label class="row" style="color:var(--text)"><input id="ch" type="checkbox" style="width:auto" ' + (settings.chime ? 'checked' : '') + '> Soft chime when a section\'s time is up</label>' +
    '<div class="row" style="margin-top:14px"><button id="test" class="small">Test key</button><span id="tres" class="muted"></span><div class="grow"></div><button id="cancel" class="ghost">Back</button><button id="sv" class="primary">Save</button></div></div>' +
    '<p class="muted">Nothing here is sent anywhere except straight to OpenAI when you read a plan or listen live. Plans and transcripts are kept in this browser\'s storage.</p></div>';
  const read = () => ({ apiKey: $('#k').value.trim(), textModel: $('#tm').value.trim() || 'gpt-4.1-mini', sttModel: $('#sm').value.trim() || 'gpt-4o-transcribe', chunkSec: Math.min(60, Math.max(8, +$('#cs').value || 15)), chime: $('#ch').checked });
  $('#sv').onclick = () => { settings = read(); save(LS.settings, settings); toast('Saved'); view = S && !S.endedAt ? 'live' : 'home'; render(); };
  $('#cancel').onclick = () => { view = S && !S.endedAt ? 'live' : 'home'; render(); };
  $('#test').onclick = async () => { const s = read(); $('#tres').textContent = 'Checking…'; try { const r = await fetch('https://api.openai.com/v1/models/' + encodeURIComponent(s.textModel), { headers: { Authorization: 'Bearer ' + s.apiKey } }); $('#tres').textContent = r.ok ? 'Key works.' : 'Failed (' + r.status + ')'; } catch (e) { $('#tres').textContent = 'Failed: ' + e.message; } };
}

// ---------- live session ----------
function chooseMode(arming, cb) {
  const m = document.createElement('div'); m.className = 'modal';
  m.innerHTML = '<div class="box"><h2>' + (arming ? 'Set it to start on its own' : 'Before you start') + '</h2><p class="muted">If you turn on listening, audio is sent to OpenAI for transcription. Let the candidate know the conversation is being transcribed.' + (arming ? ' Leave this tab open; it starts at ' + hm(armed.startAt) + '.' : '') + '</p>' +
    '<button class="opt" data-m="mic"><b>In person or desktop app</b><span>Listens through your mic.</span></button>' +
    '<button class="opt" data-m="tab"><b>Video call in a browser tab</b><span>' + (arming ? 'Starts on your mic; one click on "Add call audio" brings in the other side (browsers require that click).' : 'You\'ll pick the Meet/Zoom tab and tick "Share tab audio". Your mic is added too.') + '</span></button>' +
    '<button class="opt" data-m="none"><b>No listening</b><span>Timers and checklist only. Tap a dot to mark a question.</span></button>' +
    '<div class="row" style="margin-top:12px"><div class="grow"></div><button class="ghost" data-m="cancel">Cancel</button></div></div>';
  document.body.appendChild(m);
  m.querySelectorAll('[data-m]').forEach(b => b.onclick = async () => { const mode = b.dataset.m; m.remove(); if (mode === 'cancel') return;
    if (mode !== 'none' && !settings.apiKey) toast('Add your OpenAI key in Settings to listen. Going without listening.', 4000);
    const useMode = settings.apiKey ? mode : 'none';
    if (arming && useMode !== 'none') { try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop()); } catch { toast('Mic permission was blocked, so it will start without listening.', 5000); } }
    cb(useMode); });
}
function beginSession(plan, mode, endAt, auto) {
  const total = endAt ? Math.max(5 * 60000, endAt - Date.now()) : plan.totalMinutes * 60000;
  S = { plan, mode, totalMs: total, startedAt: Date.now(), paused: false, pausedTotal: 0, pausedAt: null, cur: 0, log: [{ i: 0, at: 0 }], statuses: {}, followUps: [], transcript: [], endedAt: null, lastPending: null, needTab: false, armedStart: armed && armed.startAt };
  persist(); view = 'live'; render(); if (S.mode !== 'none') startListening(auto);
}
let armTick = null;
function renderArmed() {
  if (!armed || !armed.plan) { view = 'home'; return render(); }
  app.innerHTML = '<div class="wrap" style="text-align:center;padding-top:16vh"><div class="muted">Starts on its own at</div><div style="font-size:72px;font-weight:650">' + hm(armed.startAt) + '</div>' +
    '<h1 style="margin-top:8px">' + esc(armed.plan.title || armed.title) + '</h1><div class="muted" id="armIn"></div>' +
    '<div class="muted" style="margin-top:6px">' + ({ mic: 'Listening on your mic', tab: 'Listening on your mic, plus call audio when you click once', none: 'Not listening' })[armed.mode] + ' · ends ' + hm(armed.endAt) + ' · keep this tab open</div>' +
    '<div class="row" style="justify-content:center;margin-top:24px"><button id="aReview" class="ghost">Edit plan</button><button id="aCancel" class="ghost">Cancel</button><button id="aNow" class="primary">Start now</button></div></div>';
  $('#aReview').onclick = () => { armed.armedAt = null; save(LS.armed, armed); draft = structuredClone(armed.plan); view = 'review'; render(); };
  $('#aCancel').onclick = () => { armed.armedAt = null; save(LS.armed, armed); view = 'home'; render(); };
  $('#aNow').onclick = () => fireArmed(false);
  const upd = () => { if (view !== 'armed') return; const ms = armed.startAt - Date.now(); if (ms <= 0) return fireArmed(true); const m = Math.ceil(ms / 60000); $('#armIn').textContent = 'in ' + (m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m + ' min'); };
  upd(); clearInterval(armTick); armTick = setInterval(upd, 1000);
}
function fireArmed(auto) { clearInterval(armTick); const a = armed; armed = Object.assign(a, { armedAt: null, started: true }); save(LS.armed, armed); beginSession(a.plan, a.mode, a.endAt, auto); }
const persist = () => save(LS.session, S);
const now = () => S.paused ? S.pausedAt - S.startedAt - S.pausedTotal : Date.now() - S.startedAt - S.pausedTotal; // elapsed ms
function spentBy(i) { const t = now(); let ms = 0; S.log.forEach((e, k) => { const end = k + 1 < S.log.length ? S.log[k + 1].at : t; if (e.i === i) ms += end - e.at; }); return ms; }
function budgets() {
  const P = S.plan, t = now(), totalMs = S.totalMs || P.totalMinutes * 60000, remainingTotal = totalMs - t, k = totalMs / (P.totalMinutes * 60000 || totalMs);
  const secs = P.sections; const cur = S.cur;
  const protectedAhead = secs.reduce((a, s, i) => a + (i > cur && s.protected ? s.minutes * 60000 : 0), 0);
  const flex = secs.map((s, i) => (i >= cur && !(s.protected && i !== cur)) ? s.minutes * 60000 : 0);
  const flexSum = flex.reduce((a, b) => a + b, 0) || 1;
  const spentCur = spentBy(cur);
  const avail = Math.max(0, remainingTotal + spentCur - protectedAhead);
  const scale = avail / flexSum;
  const curBudget = secs[cur].protected && cur === secs.length - 1 ? Math.max(spentCur + Math.max(0, remainingTotal), 1) : flex[cur] * scale;
  const plannedStartCur = secs.slice(0, cur).reduce((a, s) => a + s.minutes * 60000, 0) * k;
  const curStartActual = t - spentCur; // approx
  return { t, remainingTotal, curBudget, spentCur, curRemaining: curBudget - spentCur, scale, pace: curStartActual - plannedStartCur };
}
function setSection(i, why) {
  if (i === S.cur || i < 0 || i >= S.plan.sections.length) return;
  S.cur = i; S.log.push({ i, at: now() }); persist(); renderLive(); if (why) toast(why);
}
let tick = null;
function renderLive() {
  if (view !== 'live') return;
  const P = S.plan, s = P.sections[S.cur], nxt = P.sections[S.cur + 1];
  const qs = P.sections.flatMap(x => x.questions); const done = qs.filter(q => (S.statuses[q.id]?.status) === 'covered').length;
  const fus = S.followUps.filter(f => !f.sectionId || f.sectionId === s.id).slice(-3).reverse();
  app.innerHTML = '<div class="live">' +
    '<div class="topbar"><div class="clock"><div class="lbl">Interview left</div><div class="big" id="tTotal"></div></div>' +
    '<div class="clock" id="cSec"><div class="lbl">This section</div><div class="mid" id="tSec"></div></div>' +
    '<div class="pace" id="pace"></div><div class="grow"></div><div class="status" id="lst"></div></div>' +
    '<div class="timeline" id="tl">' + P.sections.map((x, i) => '<div class="seg ' + (i === S.cur ? 'cur ' : '') + (x.protected ? 'prot' : '') + '" data-i="' + i + '" style="flex:' + Math.max(x.minutes, 1) + '" title="' + esc(x.title) + ' · ' + x.minutes + ' min"><div class="fill" data-f="' + i + '"></div><span>' + esc(x.title) + '</span></div>').join('') + '<div class="now" id="now"></div></div>' +
    '<div class="current card" style="margin-top:0"><h2>' + esc(s.title) + '</h2>' + (s.objectives.length ? '<div class="objs">' + s.objectives.map(esc).join(' · ') + '</div>' : '') +
      '<div style="margin-top:10px">' + (s.questions.length ? s.questions.map(q => { const st = S.statuses[q.id] || {}; return '<div class="q ' + (st.status || '') + '"><div class="dot" data-q="' + q.id + '" title="Tap to change"></div><div><div class="txt">' + esc(q.text) + '</div>' + (q.followUps.length && st.status !== 'covered' ? '<div class="fu">↳ ' + q.followUps.map(esc).join(' · ') + '</div>' : '') + (st.evidence ? '<div class="ev">' + esc(st.evidence) + '</div>' : '') + '</div></div>'; }).join('') : '<div class="muted">No questions in this section.</div>') + '</div></div>' +
    '<div class="side">' +
      (s.talkingPoints.length ? '<div class="card"><h3>Talking points</h3><ul class="tp">' + s.talkingPoints.map(t => '<li>' + esc(t) + '</li>').join('') + '</ul></div>' : '') +
      (fus.length ? '<div class="card"><h3>Possible follow-ups</h3><div class="sugg">' + fus.map(f => '<div>' + esc(f.text) + '</div>').join('') + '</div></div>' : '') +
      (nxt ? '<div class="card"><h3>Up next · ' + nxt.minutes + ' min</h3><b>' + esc(nxt.title) + '</b>' + (nxt.questions[0] ? '<div class="muted" style="margin-top:4px">' + esc(nxt.questions[0].text) + '</div>' : '') + '</div>' : '') +
      '<div class="card"><h3>Coverage</h3><div style="font-size:22px">' + done + ' / ' + qs.length + '</div><div class="muted">questions covered</div>' + otherOpen() + '</div>' +
    '</div>' +
    '<div class="ctrl"><button class="small" id="prev">←</button><button class="small" id="next">→</button><button class="small" id="pause">' + (S.paused ? 'Resume' : 'Pause') + '</button><button class="small" id="set">⚙</button><button class="small" id="end">End</button></div></div>';
  app.querySelectorAll('.seg').forEach(el => el.onclick = () => setSection(+el.dataset.i));
  app.querySelectorAll('.dot').forEach(el => el.onclick = () => { const id = el.dataset.q; const order = ['', 'partial', 'covered']; const st = S.statuses[id] || { status: '' }; const nx = order[(order.indexOf(st.status || '') + 1) % 3]; S.statuses[id] = { status: nx, locked: true, evidence: '' }; persist(); renderLive(); });
  $('#prev').onclick = () => setSection(S.cur - 1); $('#next').onclick = () => setSection(S.cur + 1);
  $('#pause').onclick = () => { if (S.paused) { S.pausedTotal += Date.now() - S.pausedAt; S.paused = false; } else { S.paused = true; S.pausedAt = Date.now(); } persist(); renderLive(); };
  $('#set').onclick = () => { view = 'settings'; render(); };
  $('#end').onclick = endInterview;
  updateClock();
  if (!tick) tick = setInterval(updateClock, 500);
}
function otherOpen() {
  const P = S.plan; const earlier = P.sections.slice(0, S.cur).flatMap(x => x.questions).filter(q => (S.statuses[q.id]?.status || '') !== 'covered');
  if (!earlier.length) return '';
  return '<div class="muted" style="margin-top:10px;font-size:13px">Still open from earlier:</div>' + earlier.slice(0, 3).map(q => '<div style="font-size:13px;margin-top:4px">• ' + esc(q.text) + '</div>').join('');
}
let chimed = {};
function updateClock() {
  if (view !== 'live' || !S || S.endedAt) return;
  const b = budgets(), P = S.plan;
  $('#tTotal').textContent = fmt(Math.max(0, b.remainingTotal)) + (b.remainingTotal < 0 ? ' (over ' + fmt(-b.remainingTotal).replace('+', '') + ')' : '');
  const c = $('#cSec'); $('#tSec').textContent = b.curRemaining >= 0 ? fmt(b.curRemaining) : 'over ' + fmt(-b.curRemaining).replace('+', '');
  c.className = 'clock' + (b.curRemaining < 0 ? ' over' : b.curRemaining < 60000 ? ' warn' : '');
  const p = $('#pace'), mins = Math.round(b.pace / 60000);
  p.className = 'pace' + (mins > 1 ? ' behind' : mins < -1 ? ' ahead' : '');
  const prot = P.sections.filter((s, i) => i > S.cur && s.protected).reduce((a, s) => a + s.minutes, 0);
  p.textContent = (mins > 1 ? mins + ' min behind plan' : mins < -1 ? -mins + ' min ahead' : 'On pace') + (prot && mins > 1 ? ' · ' + prot + ' min held for ' + P.sections.filter((s, i) => i > S.cur && s.protected).map(s => s.title).join(', ') : '');
  const totalMs = S.totalMs || P.totalMinutes * 60000; $('#now').style.left = Math.min(100, b.t / totalMs * 100) + '%';
  P.sections.forEach((s, i) => { const f = app.querySelector('[data-f="' + i + '"]'); if (f) f.style.transform = 'scaleX(' + Math.min(1, spentBy(i) / Math.max(1, s.minutes * 60000)) + ')'; });
  const l = $('#lst'); if (l) { const html = (S.mode === 'none' ? 'Not listening' : listenStatus) + (S.needTab ? ' <button class="small" id="addtab">Add call audio</button>' : ''); if (l._h !== html) { l.innerHTML = html; l._h = html; const at = $('#addtab'); if (at) at.onclick = addTabAudio; } }
  if (b.curRemaining < 0 && !chimed[S.cur]) { chimed[S.cur] = 1; if (settings.chime) chime(); }
  // Without listening, move on by the clock (unless it's the last section).
  if (S.mode === 'none' && !S.paused && b.curRemaining < -30000 && S.cur < P.sections.length - 1) setSection(S.cur + 1, 'Moved on to ' + P.sections[S.cur + 1].title);
  // With listening, fall back to the clock if the model hasn't moved us and we're well over.
  if (S.mode !== 'none' && !S.paused && b.curRemaining < -180000 && S.cur < P.sections.length - 1 && lastAnalysisSection === P.sections[S.cur].id && Date.now() - lastAnalysisAt > 90000) setSection(S.cur + 1);
}
function chime() { try { const a = new AudioContext(), o = a.createOscillator(), g = a.createGain(); o.frequency.value = 660; g.gain.setValueAtTime(0.0001, a.currentTime); g.gain.exponentialRampToValueAtTime(0.08, a.currentTime + 0.05); g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + 0.9); o.connect(g).connect(a.destination); o.start(); o.stop(a.currentTime + 1); } catch {} }

// ---------- listening ----------
let micStream = null, listenStatus = '', streams = [], mixCtx = null, recStream = null, recTimer = null, recorder = null, analyzing = false, sinceAnalysis = 0, lastAnalysisSection = null, lastAnalysisAt = 0;
async function startListening(auto) {
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); streams.push(mic); micStream = mic;
    recStream = mic; listenStatus = '<span class="on">● Listening</span>'; cycleRecorder();
    if (S.mode === 'tab') { if (auto) { S.needTab = true; persist(); } else await addTabAudio(); }
  } catch (e) { listenStatus = '<span class="err">Listening off: ' + esc(e.message) + '</span>'; }
}
async function addTabAudio() {
  try {
    const tab = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, selfBrowserSurface: 'exclude' });
    if (!tab.getAudioTracks().length) { tab.getTracks().forEach(t => t.stop()); toast('No tab audio came through. Try again and tick "Share tab audio".', 6000); return; }
    streams.push(tab); mixCtx = new AudioContext(); await mixCtx.resume(); const dest = mixCtx.createMediaStreamDestination();
    if (micStream) mixCtx.createMediaStreamSource(micStream).connect(dest);
    mixCtx.createMediaStreamSource(new MediaStream(tab.getAudioTracks())).connect(dest);
    recStream = dest.stream; S.needTab = false; persist(); toast('Call audio added');
  } catch (e) { toast('Call audio not added: ' + e.message, 5000); }
}
function cycleRecorder() {
  if (!recStream || S.endedAt) return;
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  const r = new MediaRecorder(new MediaStream(recStream.getAudioTracks()), { mimeType: mime }); const parts = []; const startedAt = now();
  r.ondataavailable = e => e.data.size && parts.push(e.data);
  r.onstop = () => { const blob = new Blob(parts, { type: 'audio/webm' }); if (!S.paused && blob.size > 2000) transcribe(blob, startedAt); };
  r.start(); recorder = r;
  recTimer = setTimeout(() => { try { r.stop(); } catch {} cycleRecorder(); }, settings.chunkSec * 1000);
}
async function transcribe(blob, at) {
  try {
    const fd = new FormData(); fd.append('file', blob, 'chunk.webm'); fd.append('model', settings.sttModel);
    const vocab = S.plan.sections.map(s => s.title).join(', '); fd.append('prompt', 'Job interview. Topics: ' + vocab.slice(0, 600));
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + settings.apiKey }, body: fd });
    if (!r.ok) throw new Error('transcription ' + r.status);
    const j = await r.json(); const text = (j.text || '').trim();
    if (text) { S.transcript.push({ at, text }); persist(); sinceAnalysis++; }
    listenStatus = '<span class="on">● Listening</span>';
    if (sinceAnalysis >= 2) analyze();
  } catch (e) { listenStatus = '<span class="err">● ' + esc(e.message) + '</span>'; }
}
const ANALYZE_PROMPT = 'You track a live job interview against the interviewer\'s plan. Given the plan (sections with ids, questions with ids), current statuses and the recent transcript (interviewer and candidate mixed, no speaker labels), return JSON: {"currentSectionId":string,"questions":[{"id":string,"status":"partial"|"covered","evidence":string}],"followUps":[{"sectionId":string,"text":string}]}. A question is covered when the interviewer asked it (any paraphrase) and the candidate answered it substantively, OR the candidate addressed it organically without being asked. Partial = asked or touched on but the answer was thin or cut off. Only list questions whose status should change upward. evidence: max 12 words on what was said. currentSectionId: the plan section the conversation is in now. followUps: 0-2 short, specific probes the interviewer could ask next, grounded in what the candidate just said. Be conservative.';
async function analyze() {
  if (analyzing) return; analyzing = true; sinceAnalysis = 0;
  try {
    const P = S.plan; let tx = S.transcript.map(x => '[' + fmt(x.at) + '] ' + x.text).join('\n'); if (tx.length > 14000) tx = '…' + tx.slice(-14000);
    const planTxt = P.sections.map(s => s.id + ' ' + s.title + ' (' + s.minutes + ' min)\n' + s.questions.map(q => '  ' + q.id + ': ' + q.text + ' [' + (S.statuses[q.id]?.status || 'unanswered') + ']').join('\n')).join('\n');
    const out = await openaiJSON(ANALYZE_PROMPT, 'PLAN\n' + planTxt + '\n\nCURRENT SECTION: ' + P.sections[S.cur].id + '\n\nTRANSCRIPT\n' + tx);
    const rank = { '': 0, partial: 1, covered: 2 };
    (out.questions || []).forEach(q => { const st = S.statuses[q.id]; if (st?.locked) return; if (!qExists(q.id)) return; if (rank[q.status] > rank[st?.status || '']) S.statuses[q.id] = { status: q.status, evidence: q.evidence || '' }; });
    (out.followUps || []).forEach(f => f.text && S.followUps.push({ sectionId: f.sectionId, text: f.text, at: now() }));
    S.followUps = S.followUps.slice(-12);
    lastAnalysisAt = Date.now(); lastAnalysisSection = out.currentSectionId;
    const idx = P.sections.findIndex(s => s.id === out.currentSectionId);
    if (idx > S.cur) setSection(idx);                         // move forward right away
    else if (idx >= 0 && idx < S.cur) { if (S.lastPending === idx) setSection(idx); S.lastPending = idx; } // move back only if seen twice
    else S.lastPending = null;
    persist(); renderLive();
  } catch (e) { listenStatus = '<span class="err">● ' + esc(e.message) + '</span>'; }
  analyzing = false;
}
const qExists = id => S.plan.sections.some(s => s.questions.some(q => q.id === id));
function stopListening() { clearTimeout(recTimer); try { recorder && recorder.state !== 'inactive' && recorder.stop(); } catch {} streams.forEach(s => s.getTracks().forEach(t => t.stop())); streams = []; recStream = null; try { mixCtx && mixCtx.close(); } catch {} }

async function endInterview() {
  if (!confirm('End the interview?')) return;
  S.endedAt = now(); S.endedWall = Date.now(); stopListening(); if (armed && armed.started) { armed = null; localStorage.removeItem(LS.armed); } clearInterval(tick); tick = null;
  if (S.mode !== 'none' && S.transcript.length) { try { listenStatus = 'Final check…'; await analyze(); } catch {} }
  persist(); save(LS.last, S); localStorage.removeItem(LS.session); view = 'summary'; render();
}

// ---------- summary ----------
function summaryMarkdown() {
  const P = S.plan; const spent = i => { let ms = 0; S.log.forEach((e, k) => { const end = k + 1 < S.log.length ? S.log[k + 1].at : S.endedAt; if (e.i === i) ms += end - e.at; }); return ms; };
  let md = '# ' + P.title + ' — ' + new Date(S.startedAt).toLocaleString() + '\n\nPlanned ' + P.totalMinutes + ' min · actual ' + Math.round(S.endedAt / 60000) + ' min\n\n## Time by section\n';
  P.sections.forEach((s, i) => md += '- ' + s.title + ': ' + Math.round(spent(i) / 60000) + ' of ' + s.minutes + ' min\n');
  md += '\n## Questions\n'; P.sections.forEach(s => s.questions.forEach(q => { const st = S.statuses[q.id]?.status || 'unanswered'; md += '- [' + (st === 'covered' ? 'x' : st === 'partial' ? '~' : ' ') + '] ' + q.text + (S.statuses[q.id]?.evidence ? ' — ' + S.statuses[q.id].evidence : '') + '\n'; }));
  return { md, spent };
}
function renderSummary() {
  if (!S) { view = 'home'; return render(); }
  const P = S.plan; const { md, spent } = summaryMarkdown();
  const all = P.sections.flatMap(s => s.questions); const st = q => S.statuses[q.id]?.status || '';
  const open = all.filter(q => st(q) !== 'covered');
  app.innerHTML = '<div class="wrap"><h1>' + esc(P.title) + '</h1><div class="muted">' + new Date(S.startedAt).toLocaleString() + ' · planned ' + P.totalMinutes + ' min · actual ' + Math.round(S.endedAt / 60000) + ' min</div>' +
    '<div class="card"><h2>Time by section</h2><table><tr><th>Section</th><th>Planned</th><th>Actual</th></tr>' + P.sections.map((s, i) => '<tr><td>' + esc(s.title) + '</td><td>' + s.minutes + ' min</td><td>' + Math.round(spent(i) / 60000) + ' min</td></tr>').join('') + '</table></div>' +
    '<div class="card"><h2>' + (all.length - open.length) + ' of ' + all.length + ' questions covered</h2>' + (open.length ? '<div class="muted">Not fully covered:</div>' + open.map(q => '<div class="q ' + st(q) + '"><div class="dot"></div><div class="txt" style="font-size:16px">' + esc(q.text) + '</div></div>').join('') : '<div class="muted">Everything was covered.</div>') + '</div>' +
    '<div class="row" style="margin-top:16px"><button id="copy" class="primary">Copy summary</button><button id="dl">Download session (JSON)</button><div class="grow"></div><button id="home" class="ghost">Done</button></div>' +
    '<p class="muted">The transcript stays in this browser. Your worker will reconcile with Granola afterward.</p></div>';
  $('#copy').onclick = async () => { await navigator.clipboard.writeText(md); toast('Copied'); };
  $('#dl').onclick = () => download(P.title.replace(/\W+/g, '-') + '-session.json', JSON.stringify(S, null, 2));
  $('#home').onclick = () => { S = null; view = 'home'; render(); };
}

document.addEventListener('keydown', e => { if (view !== 'live' || /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return; if (e.key === 'ArrowRight') setSection(S.cur + 1); if (e.key === 'ArrowLeft') setSection(S.cur - 1); });
function readArmLink() {
  const m = location.hash.match(/arm=([^&]+)/); if (!m) return null;
  try { const b = m[1].replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(b + '==='.slice((b.length + 3) % 4)); const j = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)))); history.replaceState(null, '', location.pathname); return j; } catch { return null; }
}
const incoming = readArmLink();
if (incoming && incoming.startAt && incoming.endAt) {
  const same = armed && armed.startAt === incoming.startAt;
  armed = { title: incoming.title || 'Interview', startAt: incoming.startAt, endAt: incoming.endAt, mode: incoming.mode || (same ? armed.mode : null), plan: incoming.plan ? normalizePlan(incoming.plan) : (same ? armed.plan : null), armedAt: same ? armed.armedAt : null };
  save(LS.armed, armed);
}
if (armed && armed.endAt < Date.now()) { armed = null; localStorage.removeItem(LS.armed); }
if (S && !S.endedAt) { view = 'live'; if (S.mode !== 'none') { S.mode = 'none'; toast('Page reloaded, so listening stopped. Timers kept going.', 5000); persist(); } }
else if (armed && armed.plan && armed.armedAt) view = 'armed';
render();
window.__ic = { normalizePlan, heuristicParse };
