// Photos, text files and voice messages for the chat with your own iLander
// (reconstruction/MEDIA-I18N-DESIGN.md §3–4). No inline styles: CSP forbids them,
// so waveforms are SVG shapes.
export const maxPhotos = 4,
  maxFiles = 2,
  maxFileBytes = 200 * 1024,
  minVoiceMs = 1000,
  maxVoiceMs = 120000,
  bars = 48;

export const clock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
export const fileSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

const textExtensions = /\.(txt|md|markdown|csv|tsv|json|jsonl|log|xml|yaml|yml|toml|ini|html?|css|js|mjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|sql|tex|srt|vtt)$/i;
export const looksLikeText = (file) => file.type.startsWith("text/") || textExtensions.test(file.name) || /json|xml|yaml/.test(file.type);

// Photos are shrunk to at most 1600px before upload, so they stay small enough
// to show the model. GIFs and already small pictures are sent as they are.
export async function shrinkPhoto(file, max = 1600) {
  if (file.type === "image/gif" || !window.createImageBitmap) return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size < 600 * 1024) return file;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.85));
  return blob && blob.size < file.size ? blob : file;
}

export const canRecord = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
const Recognition = () => window.SpeechRecognition || window.webkitSpeechRecognition;
export const canTranscribeInBrowser = () => !!Recognition();

// Records from the microphone. onLevel gets 0–1 about ten times a second;
// onWords gets the browser's live transcript when it can make one.
export async function startRecording({ lang, onLevel, onWords, onLimit }) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"].find((t) => MediaRecorder.isTypeSupported?.(t));
  const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  const chunks = [],
    levels = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const audio = new (window.AudioContext || window.webkitAudioContext)();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 1024;
  audio.createMediaStreamSource(stream).connect(analyser);
  const sample = new Float32Array(analyser.fftSize);
  const started = performance.now();
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(sample);
    let sum = 0;
    for (const v of sample) sum += v * v;
    // Speech sits around 0.02–0.2 RMS; lift it into a visible range.
    const level = Math.min(1, Math.sqrt(Math.sqrt(sum / sample.length)) * 1.6);
    levels.push(level);
    onLevel?.(level, performance.now() - started);
    if (performance.now() - started >= maxVoiceMs) onLimit?.();
  }, 100);
  let words = "",
    recognition = null;
  const R = Recognition();
  if (R) {
    try {
      recognition = new R();
      recognition.lang = lang;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.onresult = (e) => {
        let final = "",
          interim = "";
        for (const r of e.results) (r.isFinal ? (final += r[0].transcript) : (interim += r[0].transcript));
        words = (final + interim).trim();
        onWords?.(words);
      };
      recognition.onerror = () => {};
      recognition.start();
    } catch {
      recognition = null;
    }
  }
  recorder.start(250);
  const close = () => {
    clearInterval(timer);
    try {
      recognition?.stop();
    } catch {}
    stream.getTracks().forEach((t) => t.stop());
    audio.close().catch(() => {});
  };
  return {
    cancel() {
      recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      close();
    },
    stop() {
      return new Promise((done) => {
        const durationMs = Math.round(performance.now() - started);
        recorder.onstop = () => {
          // The last words can arrive just after stopping.
          setTimeout(() => {
            close();
            done({ blob: new Blob(chunks, { type: recorder.mimeType || type || "audio/webm" }), durationMs, waveform: summarize(levels), transcript: words });
          }, 300);
        };
        recorder.stop();
      });
    },
  };
}

// Many level samples into a fixed number of bars.
export function summarize(levels, n = bars) {
  if (!levels.length) return Array(n).fill(0.05);
  return Array.from({ length: n }, (_, i) => {
    const from = Math.floor((i * levels.length) / n),
      to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / n));
    const slice = levels.slice(from, to);
    return Math.round(Math.max(...slice) * 100) / 100;
  });
}

// Bars as SVG rectangles; bars before `played` (0–1) are highlighted.
export function waveformSVG(values, played = 0, cls = "waveform") {
  const list = values?.length ? values : Array(bars).fill(0.1);
  const w = 3,
    gap = 2,
    h = 28;
  const rects = list
    .map((v, i) => {
      const bh = Math.max(3, Math.round(Math.min(1, v) * h));
      return `<rect x="${i * (w + gap)}" y="${(h - bh) / 2}" width="${w}" height="${bh}" rx="1.5"${i / list.length < played ? ' class="played"' : ""}/>`;
    })
    .join("");
  return `<svg class="${cls}" viewBox="0 0 ${list.length * (w + gap) - gap} ${h}" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>`;
}
