import { FaceMaskApp } from './app.js';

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

const app = new FaceMaskApp({ video, canvas });
window.__app = app;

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
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'الكاميرا مرفوضة. دوس على أيقونة الكاميرا في شريط العنوان واسمح بيها، وبعدها جرّب تاني.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'مفيش كاميرا متوصلة بالجهاز.';
  if (n === 'NotReadableError') return 'الكاميرا مشغولة في برنامج تاني (زوم / تيمز / OBS). اقفله وجرّب تاني.';
  return 'مش قادر أفتح الكاميرا: ' + (e && e.message ? e.message : e);
}

async function startCamera() {
  setStatus('بستأذن الكاميرا…');
  try {
    await app.startCamera();
  } catch (e) {
    setStatus(camErrorText(e), 'err');
    return;
  }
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

boot();
