import { FaceMaskApp } from './app.js?v=5';

window.__bootStarted = true;

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('view');
const chip = $('chip');
const chipText = $('chipText');
const overlay = $('overlay');
const overlayText = $('overlayText');
const empty = $('empty');
const statusEl = $('status');
const btnCam = $('btnCam');
const btnSwitch = $('btnSwitch');
const btnShot = $('btnShot');
const fileInput = $('fileInput');
const camInput = $('camInput');
const srcBox = $('srcBox');
const srcThumb = $('srcThumb');
const srcName = $('srcName');
const alphaIn = $('alpha');
const alphaOut = $('alphaOut');
const mirrorIn = $('mirror');
const stage = $('stage');
const permRow = $('permRow');
const permText = $('permText');
const helpBox = $('helpBox');
const bootFail = $('bootFail');

const app = new FaceMaskApp({ video, canvas });
window.__app = app;
// apply the sliders' starting values so a cached older app.js can't disagree with the UI
app.setAlpha(Number(alphaIn.value) / 100);
app.setExpand(Number($('expand').value) / 100);
app.setHairExt(Number($('hair').value) / 100);
app.setTopFill(Number($('topFill').value) / 100);
app.setEdgeBlend(Number($('edgeBlend').value) / 100);

function setStatus(msg, cls = '') {
  statusEl.textContent = msg;
  statusEl.className = 'status ' + cls;
}

function setChip(on, text) {
  chip.classList.toggle('on', !!on);
  chipText.textContent = text;
}

async function boot() {
  overlay.hidden = false;
  overlayText.textContent = 'بحمّل المحرك… أول مرة بس (حوالي ١٣ ميجا) وبعدها بيبقى محفوظ في المتصفح';
  try {
    await app.load();
  } catch (e) {
    overlayText.textContent = 'فشل تحميل المحرك: ' + (e && e.message ? e.message : e);
    setStatus('المحرك مشتغلش. جرّب تحدّث الصفحة أو متصفح تاني.', 'err');
    return;
  }
  overlay.hidden = true;
  empty.hidden = false;
  setStatus('المحرك جاهز. دوس «شغّل الكاميرا».', 'ok');
  window.__ready = true;
}

function camErrorText(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError')
    return 'الإذن مرفوض. دوس على أيقونة القفل جنب اللينك فوق ← Site settings ← Camera ← Allow، وبعدها اعمل تحديث للصفحة (F5) ودوس «شغّل الكاميرا» تاني.';
  if (n === 'NotFoundError' || n === 'DevicesNotFoundError')
    return 'مفيش كاميرا متوصلة بالجهاز أو الكاميرا متقفولة من ويندوز: Settings ← Privacy & security ← Camera ← اسمح للكاميرا وللمتصفح.';
  if (n === 'OverconstrainedError')
    return 'الكاميرا مش بتدعم الإعدادات المطلوبة. جرّب كاميرا تانية من زر «بدّل الكاميرا».';
  if (n === 'NotReadableError' || n === 'TrackStartError' || n === 'AbortError')
    return 'الكاميرا مشغولة في برنامج تاني (زوم / تيمز / OBS). اقفله وجرّب تاني.';
  return 'مش قادر أفتح الكاميرا: ' + (e && e.message ? e.message : e);
}

function setPerm(state) {
  const map = {
    granted: ['granted', 'مسموح ✓'],
    prompt: ['prompt', 'لسه ما اتسألتش — كروم هيسألك أول ما تدوس «شغّل الكاميرا»'],
    denied: ['denied', 'مرفوض — لازم تسمحه من أيقونة القفل جنب اللينك فوق'],
    unknown: ['', 'المتصفح مش بيقولي حالة الإذن'],
  };
  const m = map[state] || map.unknown;
  permRow.className = 'permRow ' + m[0];
  permText.textContent = m[1];
  if (state === 'denied') helpBox.open = true;
}

async function watchPerm() {
  if (!navigator.permissions || !navigator.permissions.query) { setPerm('unknown'); return; }
  try {
    const st = await navigator.permissions.query({ name: 'camera' });
    setPerm(st.state);
    st.onchange = () => setPerm(st.state);
  } catch { setPerm('unknown'); }
}

async function startCamera() {
  if (location.protocol === 'file:') {
    if (bootFail) bootFail.hidden = false;
    setStatus('الصفحة مفتوحة من ملف على جهازك، وكروم بيمنع الكاميرا في الحالة دي. افتح اللينك من النت.', 'err');
    return;
  }
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus('المتصفح مش بيسمح بالكاميرا على الصفحة دي. لازم تفتحها من لينك https.', 'err');
    return;
  }
  setStatus('بستأذن الكاميرا… لو كروم سأل، دوس Allow / السماح.');
  try {
    await app.startCamera();
  } catch (e) {
    setStatus(camErrorText(e), 'err');
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError') {
      helpBox.open = true;
      setPerm('denied');
    }
    return;
  }
  setPerm('granted');
  empty.hidden = true;
  setChip(true, 'الكاميرا شغالة');
  btnCam.textContent = 'اقفل الكاميرا';
  btnShot.disabled = false;
  setStatus(app.srcImage ? 'التركيب شغال — حرّك وشك.' : 'الكاميرا شغالة. ارفع صورة عشان تركّبها.', app.srcImage ? 'ok' : '');
  const cams = await app.listCameras();
  btnSwitch.hidden = cams.length < 2;
}

function stopCamera() {
  app.stopCamera();
  setChip(false, 'الكاميرا مقفولة');
  btnCam.textContent = 'شغّل الكاميرا';
  btnShot.disabled = true;
  btnSwitch.hidden = true;
  empty.hidden = false;
  setStatus('الكاميرا اتقفلت.');
}

btnCam.addEventListener('click', () => (app.running ? stopCamera() : startCamera()));

btnSwitch.addEventListener('click', async () => {
  const cams = await app.listCameras();
  if (cams.length < 2) return;
  const idx = cams.findIndex((c) => c.deviceId === app.deviceId);
  app.deviceId = cams[(idx + 1) % cams.length].deviceId;
  app.stopCamera();
  try { await app.startCamera(); setStatus('اتبدّلت الكاميرا.'); }
  catch (e) { setStatus(camErrorText(e), 'err'); }
});

async function usePhotoFile(file) {
  if (!file) return;
  setStatus('بحلّل الصورة…');
  try {
    const r = await app.setSourceFromFile(file);
    if (!r.ok) {
      setStatus('مفيش وش واضح في الصورة دي. جرّب صورة وشها واضح ومش بعيد.', 'err');
      return;
    }
    srcThumb.src = URL.createObjectURL(file);
    srcName.textContent = file.name || 'صورة';
    srcBox.hidden = false;
    suggestFromFace(app.faceMetrics);
    setStatus(app.running ? 'التركيب شغال — حرّك وشك.' : 'الصورة جاهزة. شغّل الكاميرا.', 'ok');
  } catch (e) {
    setStatus('مش قادر أقرا الصورة دي: ' + (e && e.message ? e.message : e), 'err');
  }
}

fileInput.addEventListener('change', (e) => usePhotoFile(e.target.files[0]));
camInput.addEventListener('change', (e) => usePhotoFile(e.target.files[0]));

$('btnClearSrc').addEventListener('click', () => {
  app.clearSource();
  srcBox.hidden = true;
  srcThumb.removeAttribute('src');
  setStatus(app.running ? 'الكاميرا شغالة من غير تركيب.' : 'لسه ما بدأتش.');
});

alphaIn.addEventListener('input', () => {
  const v = Number(alphaIn.value);
  app.setAlpha(v / 100);
  alphaOut.textContent = v + '%';
});

mirrorIn.addEventListener('change', () => app.setMirror(mirrorIn.checked));
const expandIn = $('expand');
const expandOut = $('expandOut');
expandIn.addEventListener('input', () => {
  const v = Number(expandIn.value);
  app.setExpand(v / 100);
  expandOut.textContent = v + '%';
});
const edgeIn = $('edgeBlend');
const edgeOut = $('edgeBlendOut');
edgeIn.addEventListener('input', () => {
  const v = Number(edgeIn.value);
  app.setEdgeBlend(v / 100);
  edgeOut.textContent = v + '%';
});
const topFillIn = $('topFill');
const topFillOut = $('topFillOut');
topFillIn.addEventListener('input', () => {
  const v = Number(topFillIn.value);
  app.setTopFill(v / 100);
  topFillOut.textContent = v + '%';
});
const hairIn = $('hair');
const hairOut = $('hairOut');
hairIn.addEventListener('input', () => {
  const v = Number(hairIn.value);
  app.setHairExt(v / 100);
  hairOut.textContent = v + '%';
});
$('matchLight').addEventListener('change', (e) => app.setMatchLight(e.target.checked));
$('transparentBg').addEventListener('change', (e) => {
  app.setTransparent(e.target.checked);
  stage.classList.toggle('transparent', e.target.checked);
});

btnShot.addEventListener('click', () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  app.capture('face-mask-' + stamp + '.png');
  setStatus('اتحفظت الصورة في التنزيلات.', 'ok');
});

// drag & drop a photo on the stage
['dragover', 'dragenter'].forEach((ev) => stage.addEventListener(ev, (e) => { e.preventDefault(); stage.classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) => stage.addEventListener(ev, (e) => { e.preventDefault(); stage.classList.remove('drag'); }));
stage.addEventListener('drop', (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f && f.type.startsWith('image/')) usePhotoFile(f);
});

// live status while running
setInterval(() => {
  if (!app.running) return;
  if (!app.srcImage) return;
  if (app.faces) setStatus('الوش متعرّف عليه — ' + app.fps + ' إطار/ث', 'ok');
  else setStatus('مفيش وش قدام الكاميرا.', '');
}, 1000);

// ---------- الصوت والكلام ----------
const voiceOn = $('voiceOn');
const voiceBox = $('voiceBox');
const voiceSel = $('voiceSel');
const rateIn = $('rate');
const rateOut = $('rateOut');
const pitchIn = $('pitch');
const pitchOut = $('pitchOut');
const speakText = $('speakText');
const btnTestVoice = $('btnTestVoice');
const btnSpeak = $('btnSpeak');
const voiceStatus = $('voiceStatus');

const synth = window.speechSynthesis;
let voices = [];

function fillVoices() {
  if (!synth) {
    voiceStatus.textContent = 'المتصفح ده مش بيدعم الكلام.';
    btnTestVoice.disabled = true;
    btnSpeak.disabled = true;
    return;
  }
  voices = synth.getVoices() || [];
  const ar = voices.filter((v) => (v.lang || '').toLowerCase().startsWith('ar'));
  const list = ar.length ? ar : voices;
  voiceSel.innerHTML = '';
  if (!list.length) {
    const o = document.createElement('option');
    o.textContent = 'مفيش أصوات على الجهاز';
    voiceSel.appendChild(o);
    voiceStatus.textContent = 'مفيش أصوات كلام متاحة. في ويندوز: Settings ← Time & language ← Language ← أضف Arabic واختار Speech.';
    return;
  }
  for (const v of list) {
    const o = document.createElement('option');
    o.value = v.voiceURI;
    o.textContent = v.name + ' — ' + v.lang;
    voiceSel.appendChild(o);
  }
  voiceStatus.textContent = ar.length ? 'فيه ' + ar.length + ' صوت عربي على الجهاز' : 'مفيش صوت عربي، دي الأصوات المتاحة';
  if (app.faceMetrics) suggestFromFace(app.faceMetrics);
}
if (synth) { fillVoices(); synth.onvoiceschanged = fillVoices; }

function stopSpeaking() {
  if (synth) synth.cancel();
  app.setSpeaking(false);
  btnSpeak.textContent = 'تكلم';
}

function speakNow(animate = true) {
  if (!synth) return;
  const txt = (speakText.value || '').trim();
  if (!txt) { voiceStatus.textContent = 'اكتب حاجة الأول.'; return; }
  synth.cancel();
  const u = new SpeechSynthesisUtterance(txt);
  const v = voices.find((x) => x.voiceURI === voiceSel.value);
  if (v) u.voice = v;
  u.rate = Number(rateIn.value) / 100;
  u.pitch = Number(pitchIn.value) / 100;
  u.onstart = () => { if (animate) app.setSpeaking(true); btnSpeak.textContent = 'وقف'; voiceStatus.textContent = 'بيتكلم…'; };
  u.onend = () => { stopSpeaking(); voiceStatus.textContent = ''; };
  u.onerror = () => { stopSpeaking(); voiceStatus.textContent = 'حصل خطأ في تشغيل الصوت.'; };
  synth.speak(u);
}

voiceOn.addEventListener('change', () => {
  voiceBox.hidden = !voiceOn.checked;
  if (!voiceOn.checked) stopSpeaking();
  if (voiceOn.checked) fillVoices();
});
rateIn.addEventListener('input', () => { rateOut.textContent = (Number(rateIn.value) / 100).toFixed(1) + '×'; });
pitchIn.addEventListener('input', () => { pitchOut.textContent = (Number(pitchIn.value) / 100).toFixed(1); });
btnTestVoice.addEventListener('click', () => { voiceOn.checked = true; voiceBox.hidden = false; speakNow(false); });
$('btnSpeakOnly').addEventListener('click', () => { voiceOn.checked = true; voiceBox.hidden = false; speakNow(false); });
btnSpeak.addEventListener('click', () => {
  if (synth && synth.speaking) stopSpeaking();
  else speakNow();
});

// ---------- تسجيل صوتي + تحريك الفم مع الصوت الحقيقي ----------
const audioIn = $('audioFile');
const btnPlayRec = $('btnPlayRec');
const recStatus = $('recStatus');
let audioEl = null;
let audioCtx = null;
let analyser = null;
let mouthRaf = 0;

function resetAudioGraph() {
  if (mouthRaf) cancelAnimationFrame(mouthRaf);
  mouthRaf = 0;
  app.setMouth(null);
  if (audioCtx) { try { audioCtx.close(); } catch {} audioCtx = null; analyser = null; }
}

audioIn.addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  resetAudioGraph();
  if (audioEl) { try { audioEl.pause(); } catch {} }
  audioEl = new Audio(URL.createObjectURL(f));
  audioEl.onended = () => { app.setMouth(null); btnPlayRec.textContent = 'شغّل التسجيل'; };
  recStatus.textContent = 'جاهز: ' + f.name;
  btnPlayRec.disabled = false;
  btnPlayRec.textContent = 'شغّل التسجيل';
});

function mouthLoop() {
  const buf = new Uint8Array(analyser.fftSize);
  const tick = () => {
    if (!audioEl || audioEl.paused || !analyser) { app.setMouth(null); return; }
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / buf.length);
    app.setMouth(Math.min(1, rms * 7));
    mouthRaf = requestAnimationFrame(tick);
  };
  tick();
}

btnPlayRec.addEventListener('click', async () => {
  if (!audioEl) return;
  if (!audioEl.paused) {
    audioEl.pause();
    app.setMouth(null);
    btnPlayRec.textContent = 'شغّل التسجيل';
    return;
  }
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      const srcNode = audioCtx.createMediaElementSource(audioEl);
      srcNode.connect(analyser);
      analyser.connect(audioCtx.destination);
    }
    await audioCtx.resume();
    audioEl.currentTime = 0;
    await audioEl.play();
    btnPlayRec.textContent = 'وقف';
    mouthLoop();
  } catch (err) {
    recStatus.textContent = 'مش قادر أشغّل التسجيل: ' + (err && err.message ? err.message : err);
  }
});

function suggestFromFace(m) {
  const hint = $('faceHint');
  if (!m) { hint.textContent = ''; return; }
  const soft = m.softLean;
  hint.textContent = 'تحليل شكل الوش (تقدير تقريبي، مش تعرّف على شخص): ' + (soft ? 'ملامح أنعم' : 'ملامح أوسع') +
    ' — نسبة العرض للطول ' + m.ratio + '.';
  const target = soft ? 1.15 : 0.85;
  pitchIn.value = Math.round(target * 100);
  pitchOut.textContent = target.toFixed(1);
  const want = soft ? /female|هدى|سلمى|زينب|ليلى|Hoda|Salma|Zeina|Laila|Amany|Sana|Nora|ريم/i : /male|شادي|ماجد|طارق|علي|حمزة|Naayf|Maged|Tarik|Ali|Hamza|Shakir/i;
  const ar = voices.filter((v) => (v.lang || '').toLowerCase().startsWith('ar'));
  const pool = ar.length ? ar : voices;
  const pick = pool.find((v) => want.test(v.name)) || pool[0];
  if (pick) {
    voiceSel.value = pick.voiceURI;
    voiceStatus.textContent = 'اقترحت صوت ' + pick.name + ' (' + pick.lang + ') — تقدير تقريبي من شكل الوش، وتقدر تغيّره.';
  }
}

window.__voice = { speakNow, stopSpeaking, fillVoices, count: () => (voices || []).length, suggestFromFace };

boot();
watchPerm();
