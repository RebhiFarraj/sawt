import { splitAtSilence, isSilent } from './split.js';

const $ = (id) => document.getElementById(id);
const SR = 16000;
const CORR = '_corrected';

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

// ---------- رسائل صغيرة ----------
function toast(t) {
  const el = $('toast'); el.textContent = t; el.style.display = 'block';
  clearTimeout(toast.h); toast.h = setTimeout(() => (el.style.display = 'none'), 2200);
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
      `${(l / 1048576).toFixed(0)} من ${(t / 1048576).toFixed(0)} MB`);
  } else if (pending) {
    const p = pending; pending = null;
    m.type === 'error' ? p.rej(new Error(m.message)) : p.res(m);
  }
};
function ask(msg, transfer) {
  return new Promise((res, rej) => { pending = { res, rej }; worker.postMessage(msg, transfer || []); });
}

// ---------- واجهة التقدم ----------
function showWork(msg, frac, sub) {
  $('work').style.display = 'block';
  $('workMsg').textContent = msg;
  $('workBar').style.width = Math.round((frac || 0) * 100) + '%';
  $('workSub').textContent = sub || '';
}
function hideWork() { $('work').style.display = 'none'; $('live').textContent = ''; }

let busy = false;
function setBusy(b) {
  busy = b;
  $('rec').disabled = b; $('fileIn').disabled = b; $('lang').disabled = b; $('model').disabled = b;
}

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

// ---------- التحويل ----------
async function transcribe(blob, name) {
  if (busy) return;
  setBusy(true);
  let lock = null;
  try { lock = await navigator.wakeLock?.request('screen'); } catch {}
  try {
    showWork('تجهيز الصوت...', 0);
    let audio;
    try { audio = await decode(blob); }
    catch { throw new Error('تعذّرت قراءة الملف. جرّب ملف mp3 أو m4a أو mp4.'); }

    progressFiles = {};
    showWork('تحميل النموذج...', 0);
    await ask({ type: 'load', model: $('model').value });

    const parts = splitAtSilence(audio, SR);
    const texts = [];
    const t0 = Date.now();  // وقت التحويل فقط، بدون تنزيل النموذج
    for (let i = 0; i < parts.length; i++) {
      const left = i ? ((Date.now() - t0) / i) * (parts.length - i) : 0;
      showWork('جارٍ التحويل إلى نص... أبقِ الشاشة مفتوحة', i / parts.length,
        `مقطع ${i + 1} من ${parts.length}` + (i ? ` — المتبقي تقريباً ${Math.ceil(left / 60000)} دقيقة` : ''));
      if (isSilent(parts[i])) continue;
      const seg = parts[i].slice();
      const r = await ask({ type: 'run', id: i, audio: seg, language: $('lang').value }, [seg.buffer]);
      if (r.text) { texts.push(r.text); $('live').textContent = texts.join('\n'); }
    }
    const text = texts.join('\n');
    const secs = Math.round((Date.now() - t0) / 1000);
    const file = { id: Date.now().toString(36), name: await uniqueName(name), text, corrected: null, created: Date.now() };
    await putFile(file);
    hideWork();
    await render();
    toast(`✅ تم الحفظ: ${file.name} — مدة التحويل ${secs} ثانية`);
    openEditor(file.id);
  } catch (err) {
    showWork('⚠️ ' + err.message, 0, '');
  } finally {
    try { await lock?.release(); } catch {}
    setBusy(false);
  }
}

async function uniqueName(base) {
  const names = new Set((await allFiles()).map((f) => f.name));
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
    $('rec').classList.remove('on'); $('recLabel').textContent = 'سجّل';
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const name = `تسجيل_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
    transcribe(new Blob(chunks, { type: rec.mimeType }), name);
  };
  rec.start(1000);
  $('rec').classList.add('on'); $('recLabel').textContent = 'إيقاف';
  const s = Date.now();
  tick = setInterval(() => {
    const t = Math.floor((Date.now() - s) / 1000);
    $('timer').textContent = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  }, 500);
});

// ---------- الإملاء المباشر عبر Google (Web Speech API في Chrome) ----------
// أدق مع اللهجات لأنه يستخدم محرّك Google، لكنه يحتاج إنترنت ويرسل الصوت إلى Google.
const SpeechRec = self.SpeechRecognition || self.webkitSpeechRecognition;
let dict = null, dictText = [], dictOn = false, dictLock = null, dictSession = false;
if (!SpeechRec) { $('dict').style.display = 'none'; $('dictNote').style.display = 'none'; }

function nowName(prefix) {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${prefix}_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}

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
  };
  dict.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { dictOn = false; toast('يجب السماح للتطبيق باستخدام الميكروفون'); }
    else if (e.error === 'network') { dictOn = false; toast('الإملاء المباشر يحتاج إلى اتصال بالإنترنت'); }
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
  try { await dictLock?.release(); } catch {}
  $('dict').textContent = 'إملاء مباشر بدقة Google';
  setBusy(false);
  const text = dictText.join(' ').trim();
  if (!text) { hideWork(); toast('لم يُلتقط أي كلام'); return; }
  const file = { id: Date.now().toString(36), name: await uniqueName(nowName('إملاء')), text, corrected: null, created: Date.now() };
  await putFile(file);
  hideWork();
  await render();
  toast('✅ تم الحفظ: ' + file.name);
  openEditor(file.id);
}

$('dict').addEventListener('click', async () => {
  if (dictOn) { dictOn = false; dict.stop(); return; }
  if (busy) return;
  dictText = []; dictOn = true; dictSession = true;
  setBusy(true);
  $('dict').textContent = 'إيقاف الإملاء';
  showWork('🎙️ الإملاء جارٍ... تكلّم الآن', 0, 'اضغط «إيقاف الإملاء» عند الانتهاء');
  try { dictLock = await navigator.wakeLock?.request('screen'); } catch {}
  try { startDict(); } catch { dictOn = false; finishDict(); }
});

// ---------- رفع ملف ----------
$('fileIn').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) transcribe(f, f.name.replace(/\.[^.]+$/, ''));
});

// ---------- قائمة الملفات ----------
async function render() {
  const files = (await allFiles()).sort((a, b) => b.created - a.created);
  $('empty').style.display = files.length ? 'none' : 'block';
  const list = $('list');
  list.textContent = '';
  for (const f of files) {
    const row = document.createElement('div'); row.className = 'item';
    const t = document.createElement('div'); t.className = 't';
    const b = document.createElement('b');
    b.dir = 'ltr'; b.style.textAlign = 'right';
    const nm = document.createElement('bdi'); nm.textContent = showName(f.name).replace(/\.txt$/, ''); b.append(nm);
    if (f.corrected != null) { const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = 'مصحح'; b.append(tag); }
    const s = document.createElement('span'); s.className = 'soft';
    s.textContent = new Date(f.created).toLocaleString('ar') + ' · ' + wordsLabel(f.text.split(/\s+/).filter(Boolean).length);
    t.append(b, s);
    const btn = document.createElement('button'); btn.type = 'button'; btn.textContent = 'فتح / تصحيح';
    btn.onclick = () => openEditor(f.id);
    row.append(t, btn); list.append(row);
  }
}

// ---------- شاشة التصحيح ----------
let cur = null;
async function openEditor(id) {
  cur = await getFile(id);
  if (!cur) return;
  $('edName').textContent = showName(cur.name);
  $('edOrig').value = cur.text;
  $('edCorr').value = cur.corrected ?? cur.text;
  $('ed').style.display = 'block';
  $('edCorr').focus();
}
$('edClose').onclick = () => { $('ed').style.display = 'none'; cur = null; };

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
  if (act === 'copyC') copy(cText);
  if (act === 'dlC') download(cName, cText);
  if (act === 'shareC') share(cName, cText);
  if (act === 'save') {
    cur.corrected = cText; await putFile(cur); await render();
    toast('✅ تم حفظ ' + cName + '.txt — والأصلي لم يتغيّر');
  }
  if (act === 'del') {
    if (e.target.dataset.sure !== '1') { e.target.dataset.sure = '1'; e.target.textContent = 'هل أنت متأكد؟ اضغط مرة أخرى للحذف'; return; }
    await delFile(cur.id); $('ed').style.display = 'none'; cur = null; await render(); toast('تم الحذف');
  }
});

// ---------- وصف النماذج ----------
const MODEL_INFO = {
  'sawt-dialect-small': 'مدرّب على اللهجات العربية، وسريع ويناسب معظم الهواتف. يُنصح به.',
  'sawt-dialect-turbo': 'مدرّب على اللهجات وأدق بشكل واضح، لكنه أبطأ بنحو 3 مرات ويحتاج هاتفاً قوياً (ذاكرة 6GB أو أكثر).',
  'whisper-small': 'نموذج Whisper الأصلي، مناسب للعربية الفصحى والإنجليزية، وأضعف مع اللهجات.',
};
function showModelInfo() { $('modelInfo').textContent = MODEL_INFO[$('model').value.split('/').pop()] || ''; }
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
  $('net').textContent = navigator.onLine ? '' : 'أنت غير متصل بالإنترنت — يعمل التطبيق إذا كان النموذج منزّلاً مسبقاً.';
}
addEventListener('online', netNote); addEventListener('offline', netNote); netNote();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(() => {
    // إعادة تحميل مرة وحدة عشان يشتغل التحويل بكل أنوية المعالج (أسرع)
    if (!self.crossOriginIsolated && !sessionStorage.getItem('sawt_reloaded')) {
      navigator.serviceWorker.ready.then(() => { sessionStorage.setItem('sawt_reloaded', '1'); location.reload(); });
    }
  });
}

// طلب تخزين دائم حتى لا يحذف المتصفح الملفات أو النموذج عند امتلاء الذاكرة
try { navigator.storage?.persist?.(); } catch {}

showModelInfo();

render();
