import { splitAtSilence, isSilent } from './split.js';

const $ = (id) => document.getElementById(id);
const SR = 16000;
const CORR = '_corrected';
const MODEL_CACHE = 'transformers-cache'; // اسم المخزن الذي تحفظ فيه مكتبة التحويل ملفات النماذج

// ---------- النماذج ----------
const MODELS = {
  'RebhiFarraj/sawt-dialect-small': { name: 'دقة جيدة — سريع', size: 300,
    info: 'مدرّب على اللهجات العربية، وسريع ويناسب معظم الهواتف. يُنصح به.' },
  'RebhiFarraj/sawt-dialect-turbo': { name: 'دقة عالية — أبطأ', size: 890,
    info: 'مدرّب على اللهجات وأدق بشكل واضح، لكنه أبطأ بنحو 3 مرات ويحتاج هاتفاً قوياً (ذاكرة 6GB أو أكثر).' },
  'onnx-community/whisper-small': { name: 'للفصحى والإنجليزي', size: 240,
    info: 'نموذج Whisper الأصلي، مناسب للعربية الفصحى والإنجليزية، وأضعف مع اللهجات.' },
};

// ---------- تخزين الملفات على الجهاز (IndexedDB) ----------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('sawt', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('files', { keyPath: 'id' });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function store(mode, fn) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const tx = db.transaction('files', mode);
    const req = fn(tx.objectStore('files'));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
  });
}
const allFiles = () => store('readonly', (s) => s.getAll());
const getFile = (id) => store('readonly', (s) => s.get(id));
const putFile = (f) => store('readwrite', (s) => s.put(f));
const delFile = (id) => store('readwrite', (s) => s.delete(id));

// اسم الملف للعرض فقط: علامة اتجاه غير مرئية قبل الأرقام حتى يظهر التاريخ بالترتيب الصحيح
const showName = (n) => (n + '.txt').replace(/(\d+)/g, '\u200E$1');
// صيغة العدد بالفصحى: كلمة، كلمتان، كلمات
const wordsLabel = (n) => n === 1 ? 'كلمة واحدة' : n === 2 ? 'كلمتان' : (n % 100 >= 3 && n % 100 <= 10) ? `${n} كلمات` : `${n} كلمة`;
const countWords = (t) => (t || '').split(/\s+/).filter(Boolean).length;
// التوقيت بصيغة 1:05 أو 1:02:05
function clock(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
function nowName(prefix) {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${prefix}_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}
const mb = (bytes) => `${Math.round(bytes / 1048576)}MB`;

// ---------- رسائل صغيرة ----------
function toast(t, ms = 2600) {
  const el = $('toast'); el.textContent = t; el.style.display = 'block';
  clearTimeout(toast.h); toast.h = setTimeout(() => (el.style.display = 'none'), ms);
}

// نافذة تأكيد بسيطة: تُرجع true عند الموافقة
function confirmBox(title, msg, yes) {
  return new Promise((res) => {
    $('cfT').textContent = title; $('cfMsg').textContent = msg; $('cfYes').textContent = yes;
    $('confirm').style.display = 'flex'; $('cfYes').focus();
    const done = (v) => { $('confirm').style.display = 'none'; $('cfYes').onclick = $('cfNo').onclick = null; res(v); };
    $('cfYes').onclick = () => done(true);
    $('cfNo').onclick = () => done(false);
  });
}

// ---------- النموذج (بالخلفية) ----------
const worker = new Worker('worker.js', { type: 'module' });
let pending = null;
let progressFiles = {};
worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'progress') {
    progressFiles[m.file] = m;
    let l = 0, t = 0;
    for (const f of Object.values(progressFiles)) { l += f.loaded || 0; t += f.total || 0; }
    showWork('تنزيل النموذج (مرة واحدة فقط)...', t ? l / t : 0,
      `${(l / 1048576).toFixed(0)} من ${(t / 1048576).toFixed(0)} MB — يُفضّل استخدام Wi‑Fi`);
  } else if (pending) {
    const p = pending; pending = null;
    m.type === 'error' ? p.rej(new Error(m.message)) : p.res(m);
  }
};
function ask(msg, transfer) {
  return new Promise((res, rej) => { pending = { res, rej }; worker.postMessage(msg, transfer || []); });
}

// هل النموذج منزّل على الجهاز؟
async function cachedModelFiles(model) {
  try {
    const c = await caches.open(MODEL_CACHE);
    return (await c.keys()).filter((r) => r.url.includes(`/${model}/`));
  } catch { return []; }
}
async function isModelCached(model) {
  return (await cachedModelFiles(model)).some((r) => r.url.endsWith('.onnx'));
}

// ---------- واجهة التقدم ----------
function showWork(msg, frac, sub) {
  $('work').style.display = 'block';
  $('workMsg').textContent = msg;
  $('workBar').style.width = Math.round((frac || 0) * 100) + '%';
  $('workSub').textContent = sub || '';
}
function hideWork() { $('work').style.display = 'none'; $('live').textContent = ''; $('stop').hidden = true; }

let busy = false;
function setBusy(b) {
  busy = b;
  $('rec').disabled = b; $('fileIn').disabled = b; $('fileBtn').classList.toggle('off', b);
  $('lang').disabled = b; $('model').disabled = b;
  $('dict').disabled = b && !dictOn;
  document.querySelectorAll('[data-resume]').forEach((x) => (x.disabled = b));
}

// إبقاء الشاشة مفتوحة أثناء العمل، وإعادة طلبها إذا رجع المستخدم للتطبيق
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock) { wakeLock = await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => (wakeLock = null)); }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (busy && document.visibilityState === 'visible') keepAwake(true); });

// ---------- فك الصوت لأي ملف صوت/فيديو ----------
async function decode(blob) {
  const buf = await blob.arrayBuffer();
  const ctx = new AudioContext({ sampleRate: SR });
  try {
    const ab = await ctx.decodeAudioData(buf);
    if (ab.numberOfChannels === 1) return ab.getChannelData(0);
    const out = new Float32Array(ab.length);
    for (let c = 0; c < ab.numberOfChannels; c++) {
      const d = ab.getChannelData(c);
      for (let i = 0; i < d.length; i++) out[i] += d[i] / ab.numberOfChannels;
    }
    return out;
  } finally { ctx.close(); }
}

// ---------- التحويل (مع حفظ التقدم بعد كل مقطع) ----------
// الملف يُحفظ فوراً ومعه الصوت الأصلي (job)، وبعد كل مقطع يُحفظ النص الناتج.
// إذا انقطع التحويل يبقى الملف «غير مكتمل» ويمكن متابعته من حيث توقف، وعند الاكتمال يُحذف الصوت لتوفير المساحة.
let stopReq = false, runningId = null;

async function newJob(blob, name) {
  const file = { id: Date.now().toString(36), name: await uniqueName(name), text: '', segs: [], corrected: null, created: Date.now(),
    job: { blob, next: 0, total: 0, model: $('model').value, lang: $('lang').value } };
  await putFile(file);
  await render();
  runJob(file.id);
}

async function runJob(id) {
  if (busy) return;
  const file = await getFile(id);
  if (!file || !file.job) return;
  const { model, lang } = file.job;

  // تنبيه قبل تنزيل نموذج كبير لأول مرة
  if (!(await isModelCached(model))) {
    if (!navigator.onLine) { toast('النموذج غير منزّل بعد. اتصل بالإنترنت أول مرة لتنزيله.', 4000); return; }
    const m = MODELS[model] || { name: model, size: '' };
    const ok = await confirmBox('تنزيل النموذج', `سيُنزَّل نموذج «${m.name}» بحجم ${m.size}MB تقريباً، مرة واحدة فقط، ثم يعمل بدون إنترنت. يُفضّل استخدام Wi‑Fi.`, 'تنزيل ومتابعة');
    if (!ok) { toast('الملف محفوظ في «ملفاتي»، ويمكنك متابعته لاحقاً.'); return; }
  }

  setBusy(true); stopReq = false; runningId = id;
  await keepAwake(true);
  await render();
  $('work').style.display = 'block';
  $('work').scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    showWork('تجهيز الصوت...', 0);
    let audio;
    try { audio = await decode(file.job.blob); }
    catch { throw new Error('تعذّرت قراءة الملف. جرّب ملف mp3 أو m4a أو mp4.'); }

    progressFiles = {};
    showWork('تحميل النموذج...', 0);
    await ask({ type: 'load', model });

    const parts = splitAtSilence(audio, SR);
    file.job.total = parts.length;
    $('live').textContent = file.text;
    $('stop').hidden = false; $('stop').disabled = false; $('stop').textContent = '⏸ إيقاف مؤقت (يُحفظ ما تم)';
    const t0 = Date.now(), first = file.job.next;  // وقت التحويل فقط، بدون تنزيل النموذج
    for (let i = first; i < parts.length; i++) {
      if (stopReq) break;
      const doneHere = i - first;
      const left = doneHere ? ((Date.now() - t0) / doneHere) * (parts.length - i) : 0;
      showWork('جارٍ التحويل إلى نص... أبقِ الشاشة مفتوحة', i / parts.length,
        `مقطع ${i + 1} من ${parts.length}` + (doneHere ? ` — المتبقي تقريباً ${Math.ceil(left / 60000)} دقيقة` : ''));
      if (!isSilent(parts[i])) {
        const start = parts[i].byteOffset / 4 / SR;   // بداية المقطع بالثواني
        const seg = parts[i].slice();
        const r = await ask({ type: 'run', id: i, audio: seg, language: lang }, [seg.buffer]);
        if (r.text) {
          file.segs.push({ t: start, text: r.text });
          file.text = file.segs.map((s) => s.text).join('\n');
          $('live').textContent = file.text;
          $('live').scrollTop = $('live').scrollHeight;
        }
      }
      file.job.next = i + 1;
      await putFile(file);   // حفظ التقدم بعد كل مقطع
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    if (file.job.next >= parts.length) {
      file.job = null;     // اكتمل: حذف الصوت المحفوظ
      await putFile(file);
      hideWork(); await render();
      toast(`✅ تم الحفظ: ${file.name} — مدة التحويل ${clock(secs)}`, 3500);
      openEditor(file.id);
    } else {
      hideWork(); await render();
      toast(`⏸ تم حفظ التقدم (${Math.round((file.job.next / parts.length) * 100)}%). تابع لاحقاً من «ملفاتي».`, 4000);
    }
  } catch (err) {
    $('stop').hidden = true;
    showWork('⚠️ ' + err.message, 0, 'ما تم تحويله محفوظ، ويمكنك المتابعة لاحقاً من «ملفاتي».');
    await render();
  } finally {
    runningId = null;
    await keepAwake(false);
    setBusy(false);
    await render();
  }
}
$('stop').addEventListener('click', () => { stopReq = true; $('stop').disabled = true; $('stop').textContent = 'جارٍ الإيقاف بعد المقطع الحالي...'; });

async function uniqueName(base, exceptId) {
  const names = new Set((await allFiles()).filter((f) => f.id !== exceptId).map((f) => f.name));
  if (!names.has(base)) return base;
  let i = 2; while (names.has(`${base}_${i}`)) i++;
  return `${base}_${i}`;
}

// ---------- التسجيل ----------
let rec = null, chunks = [], tick = null;
$('rec').addEventListener('click', async () => {
  if (rec && rec.state === 'recording') { rec.stop(); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { toast('يجب السماح للتطبيق باستخدام الميكروفون'); return; }
  chunks = [];
  rec = new MediaRecorder(stream);
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = () => {
    stream.getTracks().forEach((t) => t.stop());
    clearInterval(tick); $('timer').textContent = '';
    $('rec').classList.remove('on'); $('recLabel').textContent = 'سجّل'; $('rec').setAttribute('aria-label', 'ابدأ التسجيل');
    keepAwake(false);
    newJob(new Blob(chunks, { type: rec.mimeType }), nowName('تسجيل'));
  };
  rec.start(1000);
  keepAwake(true);
  $('rec').classList.add('on'); $('recLabel').textContent = 'إيقاف'; $('rec').setAttribute('aria-label', 'إيقاف التسجيل');
  const s = Date.now();
  tick = setInterval(() => { $('timer').textContent = clock((Date.now() - s) / 1000); }, 500);
});

// ---------- الإملاء المباشر عبر Google (Web Speech API في Chrome) ----------
// أدق مع اللهجات لأنه يستخدم محرّك Google، لكنه يحتاج إنترنت ويرسل الصوت إلى Google.
const SpeechRec = self.SpeechRecognition || self.webkitSpeechRecognition;
let dict = null, dictText = [], dictOn = false, dictSession = false;
if (!SpeechRec) $('dictCard').hidden = true;

function startDict() {
  dict = new SpeechRec();
  dict.lang = $('lang').value === 'english' ? 'en-US' : 'ar-JO';
  dict.continuous = false;      // جملة في كل جلسة ثم إعادة تشغيل تلقائية (يتجنب تكرار النص على Android)
  dict.interimResults = true;
  dict.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) dictText.push(r[0].transcript.trim()); else interim += r[0].transcript;
    }
    $('live').textContent = dictText.join(' ') + (interim ? ' ' + interim : '');
    $('live').scrollTop = $('live').scrollHeight;
  };
  dict.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { dictOn = false; toast('يجب السماح للتطبيق باستخدام الميكروفون'); }
    else if (e.error === 'network') { dictOn = false; toast('الإملاء الفوري يحتاج إلى اتصال بالإنترنت'); }
  };
  dict.onend = () => {
    if (dictOn) { try { dict.start(); } catch { dictOn = false; finishDict(); } }
    else finishDict();
  };
  dict.start();
}

async function finishDict() {
  if (!dictSession) return;  // يمنع الحفظ مرتين إذا وصل حدث الانتهاء أكثر من مرة
  dictSession = false;
  await keepAwake(false);
  $('dict').textContent = 'ابدأ الإملاء'; $('dict').classList.remove('main');
  setBusy(false);
  const text = dictText.join(' ').trim();
  if (!text) { hideWork(); toast('لم يُلتقط أي كلام'); return; }
  const file = { id: Date.now().toString(36), name: await uniqueName(nowName('إملاء')), text, segs: [], corrected: null, created: Date.now(), job: null };
  await putFile(file);
  hideWork();
  await render();
  toast('✅ تم الحفظ: ' + file.name);
  openEditor(file.id);
}

$('dict').addEventListener('click', async () => {
  if (dictOn) { dictOn = false; dict.stop(); return; }
  if (busy) return;
  if (!navigator.onLine) { toast('الإملاء الفوري يحتاج إلى اتصال بالإنترنت'); return; }
  dictText = []; dictOn = true; dictSession = true;
  setBusy(true);
  $('dict').textContent = '⏹ إنهاء الإملاء وحفظ النص'; $('dict').classList.add('main');
  showWork('🎙️ الإملاء جارٍ... تكلّم الآن', 0, 'اضغط «إنهاء الإملاء» عند الانتهاء');
  $('work').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  await keepAwake(true);
  try { startDict(); } catch { dictOn = false; finishDict(); }
});

// ---------- رفع ملف ----------
$('fileIn').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) newJob(f, f.name.replace(/\.[^.]+$/, ''));
});

// ---------- قائمة الملفات والبحث ----------
async function render() {
  const files = (await allFiles()).sort((a, b) => b.created - a.created);
  const q = $('q').value.trim().toLowerCase();
  const shown = q ? files.filter((f) => (f.name + '\n' + f.text + '\n' + (f.corrected || '')).toLowerCase().includes(q)) : files;
  $('empty').style.display = files.length ? 'none' : 'block';
  $('q').hidden = files.length < 2 && !q;
  $('noMatch').hidden = !(q && !shown.length);
  $('count').textContent = files.length ? `${files.length}` : '';
  const list = $('list');
  list.textContent = '';
  for (const f of shown) {
    const row = document.createElement('div'); row.className = 'item';
    const t = document.createElement('div'); t.className = 't';
    const b = document.createElement('b');
    b.dir = 'ltr'; b.style.textAlign = 'right';
    const nm = document.createElement('bdi'); nm.textContent = showName(f.name).replace(/\.txt$/, ''); b.append(nm);
    if (f.job) {
      const tag = document.createElement('span'); tag.className = 'tag part';
      tag.textContent = f.id === runningId ? 'جارٍ التحويل...' : f.job.total ? `غير مكتمل ${Math.round((f.job.next / f.job.total) * 100)}%` : 'لم يُحوَّل بعد';
      b.append(tag);
    } else if (f.corrected != null) { const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = 'مصحح'; b.append(tag); }
    const s = document.createElement('span'); s.className = 'soft';
    s.textContent = new Date(f.created).toLocaleString('ar') + ' · ' + wordsLabel(countWords(f.corrected ?? f.text));
    t.append(b, s);
    const acts = document.createElement('div'); acts.className = 'acts';
    if (f.job && f.id !== runningId) {
      const go = document.createElement('button'); go.type = 'button'; go.className = 'main small'; go.textContent = '▶ متابعة';
      go.dataset.resume = f.id; go.disabled = busy;
      go.onclick = () => runJob(f.id);
      acts.append(go);
    }
    const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'small'; btn.textContent = 'فتح / تصحيح';
    btn.onclick = () => openEditor(f.id);
    acts.append(btn);
    row.append(t, acts); list.append(row);
  }
}
$('q').addEventListener('input', render);

// ---------- شاشة التصحيح ----------
let cur = null;
async function openEditor(id) {
  cur = await getFile(id);
  if (!cur) return;
  $('edName').textContent = showName(cur.name);
  $('renameBox').style.display = 'none';
  $('edPartial').hidden = !cur.job;
  $('edOrig').value = cur.text;
  $('edCorr').value = cur.corrected ?? cur.text;
  $('copyT').hidden = !(cur.segs && cur.segs.length);
  const del = document.querySelector('[data-act="del"]'); del.dataset.sure = ''; del.textContent = 'حذف الملف';
  $('ed').style.display = 'block';
  $('ed').scrollTop = 0;
  history.pushState({ ed: 1 }, '');   // زر الرجوع في الهاتف يغلق الشاشة بدل الخروج من التطبيق
}
function closeEditor() { $('ed').style.display = 'none'; cur = null; render(); }
$('edClose').onclick = () => { if (history.state && history.state.ed) history.back(); else closeEditor(); };
addEventListener('popstate', () => { if ($('ed').style.display === 'block') closeEditor(); });

$('renameBtn').onclick = () => {
  const box = $('renameBox'); const open = box.style.display !== 'flex';
  box.style.display = open ? 'flex' : 'none';
  if (open) { $('renameIn').value = cur.name; $('renameIn').focus(); }
};
async function doRename() {
  const v = $('renameIn').value.replace(/[\\/:*?"<>|]/g, ' ').trim();
  if (!v || !cur) return;
  cur.name = await uniqueName(v, cur.id);
  await putFile(cur);
  $('edName').textContent = showName(cur.name);
  $('renameBox').style.display = 'none';
  toast('تمت إعادة التسمية');
}
$('renameOk').onclick = doRename;
$('renameIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') doRename(); });

const timed = (f) => (f.segs || []).map((s) => `[${clock(s.t)}] ${s.text}`).join('\n');
function txtFile(name, text) { return new File([text], name + '.txt', { type: 'text/plain;charset=utf-8' }); }
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(txtFile(name, text)); a.download = name + '.txt';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function share(name, text) {
  const f = txtFile(name, text);
  try {
    if (navigator.canShare?.({ files: [f] })) await navigator.share({ files: [f], title: name });
    else await navigator.share({ title: name, text });
  } catch (e) { if (e.name !== 'AbortError') toast('المشاركة غير مدعومة هنا، استخدم زر التنزيل'); }
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('تم النسخ ✓'); } catch { toast('تعذّر النسخ'); }
}

document.querySelector('#ed').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act || !cur) return;
  const cName = cur.name + CORR, cText = $('edCorr').value;
  if (act === 'copyO') copy(cur.text);
  if (act === 'dlO') download(cur.name, cur.text);
  if (act === 'shareO') share(cur.name, cur.text);
  if (act === 'copyT') copy(timed(cur));
  if (act === 'copyC') copy(cText);
  if (act === 'dlC') download(cName, cText);
  if (act === 'shareC') share(cName, cText);
  if (act === 'save') {
    cur.corrected = cText; await putFile(cur);
    toast('✅ تم حفظ ' + cName + '.txt — والأصلي لم يتغيّر');
  }
  if (act === 'del') {
    const b = e.target.closest('[data-act]');
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'هل أنت متأكد؟ اضغط مرة أخرى للحذف'; return; }
    await delFile(cur.id);
    if (history.state && history.state.ed) history.back(); else closeEditor();
    toast('تم الحذف');
  }
});

// ---------- المساحة والنماذج المنزّلة ----------
async function renderStorage() {
  try {
    const est = await navigator.storage?.estimate?.();
    $('usage').textContent = est ? `المساحة المستخدمة من التطبيق: ${mb(est.usage || 0)}` : '';
  } catch {}
  const box = $('mlist'); box.textContent = '';
  let any = false;
  for (const [id, m] of Object.entries(MODELS)) {
    const reqs = await cachedModelFiles(id);
    if (!reqs.some((r) => r.url.endsWith('.onnx'))) continue;
    any = true;
    let size = 0;
    const c = await caches.open(MODEL_CACHE);
    for (const r of reqs) {
      const res = await c.match(r);
      size += Number(res?.headers.get('content-length')) || 0;
    }
    const row = document.createElement('div'); row.className = 'mrow';
    const t = document.createElement('div');
    t.innerHTML = '<b></b><br><span class="soft"></span>';
    t.querySelector('b').textContent = m.name;
    t.querySelector('span').textContent = size ? mb(size) : `${m.size}MB تقريباً`;
    const del = document.createElement('button'); del.type = 'button'; del.className = 'small danger'; del.textContent = 'حذف';
    del.disabled = busy;
    del.onclick = async () => {
      if (busy) return;
      const ok = await confirmBox('حذف النموذج', `سيُحذف نموذج «${m.name}» من الهاتف. ملفاتك النصية لا تتأثر، ويُنزَّل النموذج من جديد عند الحاجة إليه.`, 'حذف');
      if (!ok) return;
      worker.postMessage({ type: 'unload' });
      for (const r of reqs) await c.delete(r);
      toast('تم حذف النموذج');
      renderStorage();
    };
    row.append(t, del); box.append(row);
  }
  if (!any) box.innerHTML = '<p class="soft">لا توجد نماذج منزّلة حالياً.</p>';
}
$('storage').addEventListener('toggle', () => { if ($('storage').open) renderStorage(); });

// ---------- مشاركة التطبيق وتثبيته ----------
const APP_URL = new URL('./', location.href).href;
$('shareApp').onclick = async () => {
  const text = 'تطبيق «صوت إلى نص»: مجاني، يحوّل الكلام والتسجيلات والمحاضرات إلى نص مكتوب، ويعمل على الهاتف بدون إنترنت.';
  try { await navigator.share({ title: 'صوت إلى نص', text, url: APP_URL }); }
  catch (e) { if (e.name !== 'AbortError') copy(text + '\n' + APP_URL); }
};
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('install').hidden = false; });
$('install').onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice.catch(() => {});
  installEvt = null; $('install').hidden = true;
};
addEventListener('appinstalled', () => { $('install').hidden = true; });

// ---------- شاشة الترحيب ----------
function showWelcome() { $('welcome').style.display = 'flex'; $('wGo').focus(); }
$('wGo').onclick = () => { $('welcome').style.display = 'none'; try { localStorage.setItem('sawt_welcomed', '1'); } catch {} };
$('helpBtn').onclick = showWelcome;
try { if (!localStorage.getItem('sawt_welcomed')) showWelcome(); } catch {}

// ---------- وصف النماذج ----------
function showModelInfo() { $('modelInfo').textContent = MODELS[$('model').value]?.info || ''; }
$('model').addEventListener('change', showModelInfo);

// ---------- حفظ الإعدادات ----------
for (const id of ['lang', 'model']) {
  try {
    const v = localStorage.getItem('sawt_' + id);
    if (v && [...$(id).options].some((o) => o.value === v)) $(id).value = v; // تجاهل اختيار قديم لم يعد موجوداً
  } catch {}
  $(id).addEventListener('change', () => { try { localStorage.setItem('sawt_' + id, $(id).value); } catch {} });
}

// ---------- العمل بدون نت ----------
function netNote() {
  $('net').textContent = navigator.onLine ? '' : '⚠️ أنت غير متصل بالإنترنت — التحويل على الهاتف يعمل إذا كان النموذج منزّلاً مسبقاً.';
}
addEventListener('online', netNote); addEventListener('offline', netNote); netNote();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(() => {
    // إعادة تحميل مرة واحدة حتى يعمل التحويل على كل أنوية المعالج (أسرع)
    if (!self.crossOriginIsolated && !sessionStorage.getItem('sawt_reloaded')) {
      navigator.serviceWorker.ready.then(() => { sessionStorage.setItem('sawt_reloaded', '1'); location.reload(); });
    }
  });
}

// طلب تخزين دائم حتى لا يحذف المتصفح الملفات أو النموذج عند امتلاء الذاكرة
try { navigator.storage?.persist?.(); } catch {}

showModelInfo();
render();
