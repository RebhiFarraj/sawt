// يقسم الصوت لمقاطع أقصاها ~28 ثانية، والقص يكون عند أهدأ لحظة (سكتة) عشان ما تنقطع كلمة بالنص
export function splitAtSilence(audio, sr = 16000, maxSec = 28, searchSec = 6, winSec = 0.1) {
  const parts = [];
  const maxLen = Math.floor(maxSec * sr);
  const win = Math.floor(winSec * sr);
  let start = 0;
  while (audio.length - start > maxLen) {
    const hi = start + maxLen;
    const lo = hi - Math.floor(searchSec * sr);
    let best = hi, bestE = Infinity;
    for (let p = lo; p + win <= hi; p += Math.floor(win / 2)) {
      let e = 0;
      for (let i = p; i < p + win; i++) e += audio[i] * audio[i];
      if (e < bestE) { bestE = e; best = p + Math.floor(win / 2); }
    }
    parts.push(audio.subarray(start, best));
    start = best;
  }
  if (audio.length - start > sr * 0.3) parts.push(audio.subarray(start));
  return parts;
}

// يتجاهل المقاطع الصامتة تماماً (عشان Whisper ما يخترع كلام بالصمت)
export function isSilent(seg) {
  let e = 0;
  for (let i = 0; i < seg.length; i++) e += seg[i] * seg[i];
  return Math.sqrt(e / Math.max(seg.length, 1)) < 0.004;
}
