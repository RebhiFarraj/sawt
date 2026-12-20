// يشتغل بالخلفية: يحمّل نموذج Whisper ويحوّل مقاطع الصوت لنص، كله على الجهاز
// مكتبة Transformers.js 4.3.2 (مفتوحة المصدر) محفوظة داخل التطبيق نفسه
import { pipeline, env } from './transformers.bundle.mjs';

env.allowLocalModels = false;
env.useBrowserCache = true; // النموذج يتخزن بالجهاز بعد أول تنزيل، وبعدها يشتغل بدون نت
// محرك ONNX Runtime (نسخة أصغر من 25MB عشان تنرفع على GitHub من التلفون)
env.backends.onnx.wasm.wasmPaths = {
  mjs: new URL('./ort-wasm-simd-threaded.mjs', self.location.href).href,
  wasm: new URL('./ort-wasm-simd-threaded.wasm', self.location.href).href,
};

let asr = null;
let loadedModel = null;

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      if (asr && loadedModel === msg.model) { self.postMessage({ type: 'ready' }); return; }
      asr = null;
      asr = await pipeline('automatic-speech-recognition', msg.model, {
        dtype: 'q8',
        device: 'wasm',
        progress_callback: (p) => {
          if (p.status === 'progress') {
            self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
          }
        },
      });
      loadedModel = msg.model;
      self.postMessage({ type: 'ready' });
    }

    if (msg.type === 'unload') {   // عند حذف نموذج من الهاتف
      try { await asr?.dispose?.(); } catch {}
      asr = null; loadedModel = null;
      return;
    }

    if (msg.type === 'run') {
      const out = await asr(msg.audio, {
        language: msg.language,
        task: 'transcribe',
        max_new_tokens: 220,       // حد معقول لمقطع ~28 ثانية
        no_repeat_ngram_size: 6,   // يمنع النموذج يعلق ويكرر نفس الجملة
      });
      self.postMessage({ type: 'result', id: msg.id, text: (out.text || '').trim() });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: String(err && err.message || err) });
  }
};
