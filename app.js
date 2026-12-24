import { FaceLandmarker, FilesetResolver } from './vendor/vision_bundle.mjs';
import { FACE_TRIANGLES } from './triangles.js';

const NPTS = 468;
const MAX_W = 1280;

const VS_BG = `
attribute vec2 a_pos;
attribute vec2 a_uv;
varying vec2 v_uv;
void main(){ v_uv = a_uv; gl_Position = vec4(a_pos, 0.0, 1.0); }
`;
const FS_BG = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
void main(){ gl_FragColor = texture2D(u_tex, v_uv); }
`;
const VS_MESH = `
attribute vec2 a_pos;
attribute vec2 a_uv;
attribute float a_a;
attribute float a_e;
uniform vec2 u_res;
varying vec2 v_uv;
varying float v_a;
varying float v_e;
varying vec2 v_spos;
void main(){
  v_uv = a_uv;
  v_a = a_a;
  v_e = a_e;
  vec2 c = a_pos / u_res;
  v_spos = c;
  gl_Position = vec4(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0);
}
`;
const FS_MESH = `
precision mediump float;
varying vec2 v_uv;
varying float v_a;
varying float v_e;
varying vec2 v_spos;
uniform sampler2D u_tex;
uniform sampler2D u_mask;
uniform float u_alpha;
uniform float u_useMask;
uniform float u_mirror;
uniform vec3 u_gain;
uniform vec3 u_tint;
uniform float u_tintAmt;
void main(){
  vec4 c = texture2D(u_tex, v_uv);
  vec3 rgb = clamp(c.rgb * u_gain, 0.0, 1.0);
  // melt the outer band of the mask into the skin the camera is showing,
  // so there is no cut line where the photo ends
  float tw = clamp(v_e * u_tintAmt, 0.0, 0.9);
  rgb = mix(rgb, u_tint, tw);
  float m = 1.0;
  if (u_useMask > 0.5) {
    float mx = u_mirror > 0.5 ? 1.0 - v_spos.x : v_spos.x;
    float raw = 1.0;
    m = smoothstep(0.12, 0.88, raw);
  }
  gl_FragColor = vec4(rgb, c.a * u_alpha * v_a * m);
}
`;

// Soft edge: fade the outer rings of the mesh so the mask blends into the face.
const _RINGMESH = (() => {
  const n = NPTS;
  const edgeCount = new Map();
  for (let i = 0; i < FACE_TRIANGLES.length; i += 3) {
    const t = [FACE_TRIANGLES[i], FACE_TRIANGLES[i + 1], FACE_TRIANGLES[i + 2]];
    for (let k = 0; k < 3; k++) {
      const a = t[k], b = t[(k + 1) % 3];
      const key = a < b ? a * 1000 + b : b * 1000 + a;
      edgeCount.set(key, (edgeCount.get(key) || 0) + 1);
    }
  }
  const adj = Array.from({ length: n }, () => []);
  const ring = new Int8Array(n).fill(99);
  // adjacency over EVERY triangle edge, so the distance rings really step inward;
  // the outline (edges used by a single triangle) is ring 0
  for (const [key, c] of edgeCount) {
    const a = Math.floor(key / 1000), b = key % 1000;
    adj[a].push(b); adj[b].push(a);
    if (c === 1) { ring[a] = 0; ring[b] = 0; }
  }
  const q = [];
  for (let i = 0; i < n; i++) if (ring[i] === 0) q.push(i);
  while (q.length) {
    const v = q.shift();
    for (const w of adj[v]) if (ring[w] > ring[v] + 1) { ring[w] = ring[v] + 1; q.push(w); }
  }
  const w = [0.0, 0.5, 0.85, 1];
  const alpha = new Float32Array(Array.from({ length: n }, (_, i) => w[Math.min(3, ring[i])]));
  return { alpha, ring };
})();
const FEATHER = _RINGMESH.alpha;
const RING = _RINGMESH.ring;
// wider, smoother alpha ramp used by the edge blend (index = distance in rings from the outline)
const WIDE = [0.0, 0.12, 0.35, 0.62, 0.85, 1.0];
const wideAlpha = (i) => WIDE[Math.min(5, RING[i])];

function sh(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader error');
  return s;
}
function prog(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, sh(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link error');
  return p;
}

export class FaceMaskApp {
  constructor(opts = {}) {
    this.video = opts.video;
    this.canvas = opts.canvas;
    this.onStatus = opts.onStatus || (() => {});
    this.onState = opts.onState || (() => {});
    this.alpha = 1;
    this.expand = 0.08;
    this.hairExt = 0.0;
    this.hairBoost = 0.85;
    this.hairWide = 1.3;
    this.topFill = 0.0;
    this.topLift = 0.075;
    this.edgeBlend = 0.7;
    this.skinTint = null;
    this.autoHairline = true;
    this._hairlineLift = 0;
    this._hlFrame = 0;
    this.matchLight = true;
    this.smooth = true;
    this.speaking = false;
    this.mouthOpen = 0;
    this.mouthLevel = null;
    this.maskTex = null;
    this.maskReady = false;
    this._maskFrame = 0;
    this._prevLm = null;
    this.srcMean = null;
    this.liveMean = null;
    this._frameNo = 0;
    this.mirror = true;
    this.transparent = false;
    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this.srcImage = null;
    this.srcLm = null;
    this.faces = 0;
    this.fps = 0;
    this._frames = 0;
    this._fpsT = 0;
    this.lastLandmarks = null;
    this.deviceId = null;
    this.facing = 'user';
    this._ready = false;
  }

  async load() {
    const gl = this.canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: true });
    if (!gl) throw new Error('المتصفح مش بيدعم WebGL');
    this.gl = gl;
    this.pBg = prog(gl, VS_BG, FS_BG);
    this.pMesh = prog(gl, VS_MESH, FS_MESH);
    this.uBg = { pos: gl.getAttribLocation(this.pBg, 'a_pos'), uv: gl.getAttribLocation(this.pBg, 'a_uv'), tex: gl.getUniformLocation(this.pBg, 'u_tex') };
    this.uMesh = { pos: gl.getAttribLocation(this.pMesh, 'a_pos'), uv: gl.getAttribLocation(this.pMesh, 'a_uv'), aa: gl.getAttribLocation(this.pMesh, 'a_a'), ee: gl.getAttribLocation(this.pMesh, 'a_e'), tint: gl.getUniformLocation(this.pMesh, 'u_tint'), tintAmt: gl.getUniformLocation(this.pMesh, 'u_tintAmt'), tex: gl.getUniformLocation(this.pMesh, 'u_tex'), alpha: gl.getUniformLocation(this.pMesh, 'u_alpha'), res: gl.getUniformLocation(this.pMesh, 'u_res'), gain: gl.getUniformLocation(this.pMesh, 'u_gain'), mask: gl.getUniformLocation(this.pMesh, 'u_mask'), useMask: gl.getUniformLocation(this.pMesh, 'u_useMask'), mirror: gl.getUniformLocation(this.pMesh, 'u_mirror') };

    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 0, 1, -1, 0, 0, -1, 1, 0, 0, 1, 1, 0, 0]), gl.STATIC_DRAW);

    this.posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(NPTS * 6), gl.DYNAMIC_DRAW);
    this.idxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, FACE_TRIANGLES, gl.STATIC_DRAW);

    this.videoTex = this._makeTex();
    this.photoTex = this._makeTex();

    const fileset = await FilesetResolver.forVisionTasks('./vendor');
    const base = { modelAssetPath: './assets/face_landmarker.task', delegate: 'GPU' };
    const common = { runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false };
    try {
      this.landmarker = await FaceLandmarker.createFromOptions(fileset, { baseOptions: base, ...common });
    } catch (e) {
      this.landmarker = await FaceLandmarker.createFromOptions(fileset, { baseOptions: { ...base, delegate: 'CPU' }, ...common });
    }
    this.maskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, 1, 1, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, new Uint8Array([255]));

    this._ready = true;
    this._clear();
    return true;
  }

  _makeTex() {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    return t;
  }

  _clear() {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  async startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('المتصفح مش بيسمح بالكاميرا هنا. لازم الموقع يفتح بـ https أو localhost.');
    }
    const constraints = {
      audio: false,
      video: this.deviceId
        ? { deviceId: { exact: this.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { facingMode: this.facing, width: { ideal: 1280 }, height: { ideal: 720 } },
    };
    this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    const v = this.video;
    v.srcObject = this.stream;
    v.muted = true;
    v.playsInline = true;
    await v.play();
    await new Promise((res) => {
      if (v.videoWidth) return res();
      v.onloadedmetadata = () => res();
      setTimeout(res, 1500);
    });
    const w = v.videoWidth || 1280, h = v.videoHeight || 720;
    const scale = Math.min(1, MAX_W / w);
    this.canvas.width = Math.round(w * scale);
    this.canvas.height = Math.round(h * scale);
    this.running = true;
    this._loop();
    return { width: w, height: h };
  }

  stopCamera() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.lastLandmarks = null;
    this._prevLm = null;
    this._clear();
  }

  async listCameras() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      return all.filter((d) => d.kind === 'videoinput');
    } catch { return []; }
  }

  async _detectPhoto(img) {
    let switched = false;
    try { this.landmarker.setOptions({ runningMode: 'IMAGE' }); switched = true; } catch {}
    let res;
    try { res = this.landmarker.detect(img); }
    finally { if (switched) { try { this.landmarker.setOptions({ runningMode: 'VIDEO' }); } catch {} } }
    return res && res.faceLandmarks && res.faceLandmarks.length ? res.faceLandmarks[0] : null;
  }

  async setSourceFromUrl(url, name = 'صورة') {
    const img = await loadImage(url);
    return this.setSourceImage(img, name);
  }

  async setSourceFromFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      return await this.setSourceImage(img, file.name || 'صورة');
    } finally { URL.revokeObjectURL(url); }
  }

  async setSourceImage(img, name) {
    const lm = await this._detectPhoto(img);
    if (!lm) return { ok: false, reason: 'noface' };
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    this.srcImage = img;
    this.srcLm = lm;
    this.srcMean = this._meanOf(img, lm, img.naturalWidth || img.width, img.naturalHeight || img.height);
    this.faceMetrics = this._analyze(lm);
    this.srcName = name;
    return { ok: true, name, landmarks: lm.length };
  }

  clearSource() {
    this.srcImage = null;
    this.srcLm = null;
  }

  setAlpha(a) { this.alpha = Math.max(0, Math.min(1, a)); }
  setExpand(e) { this.expand = Math.max(0, Math.min(0.3, e)); }
  setHairExt(h) { this.hairExt = Math.max(0, Math.min(0.6, h)); }
  setAutoHairline(v) { this.autoHairline = !!v; this._hairlineLift = 0; }
  setTopFill(fill, lift) {
    this.topFill = Math.max(0, Math.min(1, fill));
    if (lift !== undefined && lift !== null) this.topLift = Math.max(0, Math.min(0.2, lift));
  }
  setEdgeBlend(v) { this.edgeBlend = Math.max(0, Math.min(1, v)); }
  setHairTune(boost, wide) { this.hairBoost = Math.max(0, Math.min(1, boost)); this.hairWide = Math.max(0, Math.min(2.5, wide)); }
  setMatchLight(v) { this.matchLight = !!v; }
  setSmooth(v) { this.smooth = !!v; this._prevLm = null; }
  setSpeaking(v) { this.speaking = !!v; if (!v) { this.mouthOpen = 0; this.mouthLevel = null; } }
  setMouth(v) { this.mouthLevel = v === null || v === undefined ? null : Math.max(0, Math.min(1, v)); }

  _meanOf(source, lm, sw, sh) {
    if (!this._tiny) {
      this._tiny = document.createElement('canvas');
      this._tiny.width = 10; this._tiny.height = 10;
      this._tinyCtx = this._tiny.getContext('2d', { willReadFrequently: true });
    }
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const p of lm) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
    const pad = 0.02;
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
    x1 = Math.min(1, x1 + pad); y1 = Math.min(1, y1 + pad);
    const rx = x0 * sw, ry = y0 * sh, rw = Math.max(2, (x1 - x0) * sw), rh = Math.max(2, (y1 - y0) * sh);
    try {
      this._tinyCtx.drawImage(source, rx, ry, rw, rh, 0, 0, 10, 10);
      const d = this._tinyCtx.getImageData(0, 0, 10, 10).data;
      let r = 0, g = 0, b = 0;
      const n = d.length / 4;
      for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
      return [r / n / 255, g / n / 255, b / n / 255];
    } catch { return null; }
  }

  // mean colour of a rectangle of the camera frame, used as the skin tone the mask edge melts into
  _rectMean(source, x0, y0, x1, y1, sw, sh) {
    if (!this._tiny) {
      this._tiny = document.createElement('canvas');
      this._tiny.width = 10; this._tiny.height = 10;
      this._tinyCtx = this._tiny.getContext('2d', { willReadFrequently: true });
    }
    const cx0 = Math.max(0, Math.min(1, x0)), cy0 = Math.max(0, Math.min(1, y0));
    const cx1 = Math.max(0, Math.min(1, x1)), cy1 = Math.max(0, Math.min(1, y1));
    const rw = (cx1 - cx0) * sw, rh = (cy1 - cy0) * sh;
    if (!(rw > 2 && rh > 2)) return null;
    try {
      this._tinyCtx.drawImage(source, cx0 * sw, cy0 * sh, rw, rh, 0, 0, 10, 10);
      const d = this._tinyCtx.getImageData(0, 0, 10, 10).data;
      let r = 0, g = 0, b = 0;
      const n = d.length / 4;
      for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
      return [r / n / 255, g / n / 255, b / n / 255];
    } catch { return null; }
  }

  // skin tone of the forehead band just below the mask's top edge (always bare skin, never hair)
  _skinMean(source, lm, sw, sh) {
    const top = lm[10], chin = lm[152];
    const faceH = Math.abs(chin.y - top.y);
    const faceW = Math.abs(lm[454].x - lm[234].x);
    if (!(faceH > 0.01) || !(faceW > 0.01)) return null;
    const x0 = top.x - faceW * 0.14, x1 = top.x + faceW * 0.14;
    const y0 = top.y + faceH * 0.03, y1 = top.y + faceH * 0.14;
    return this._rectMean(source, x0, y0, x1, y1, sw, sh);
  }

  _analyze(lm) {
    const w = Math.abs(lm[234].x - lm[454].x);
    const h = Math.abs(lm[10].y - lm[152].y) || 0.001;
    const jaw = Math.abs(lm[172].x - lm[397].x);
    const ratio = w / h;
    const jawRatio = jaw / (w || 0.001);
    return { ratio: +ratio.toFixed(3), jawRatio: +jawRatio.toFixed(3), softLean: ratio > 0.745 || jawRatio < 0.87 };
  }

  // Estimate how far above the mesh's top landmark the real hairline sits, in face heights.
  // Walks up a few columns over the forehead on a downscaled copy of the video frame and
  // stops where the skin stops being skin. Returns 0 when it cannot tell.
  _estimateHairline(lms, video) {
    if (!this._hl || !this._hlCtx) {
      this._hl = document.createElement('canvas');
      this._hl.width = 160; this._hl.height = 90;
      this._hlCtx = this._hl.getContext('2d', { willReadFrequently: true });
    }
    const W = this._hl.width, H = this._hl.height;
    try { this._hlCtx.drawImage(video, 0, 0, W, H); } catch { return 0; }
    let data;
    try { data = this._hlCtx.getImageData(0, 0, W, H).data; } catch { return 0; }
    const luma = (x, y) => {
      const i = ((y | 0) * W + (x | 0)) * 4;
      return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    };
    const top = lms[10], chin = lms[152], cL = lms[234], cR = lms[454];
    const faceH = Math.abs(chin.y - top.y);
    if (!(faceH > 0.01)) return 0;
    // skin reference: just above the middle of the brows, a little below the mesh top
    const brow = lms[9];
    const refY = (brow.y + top.y) / 2;
    const refX = (brow.x + top.x) / 2;
    let skin = 0, n = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const x = refX * W + dx, y = refY * H + dy;
      if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
      skin += luma(x, y); n++;
    }
    if (!n) return 0;
    skin /= n;
    if (skin < 25) return 0;
    const halfW = Math.abs(cR.x - cL.x) / 2;
    const cx = (cL.x + cR.x) / 2;
    const found = [];
    for (const k of [-0.45, -0.22, 0, 0.22, 0.45]) {
      const x = (cx + halfW * k) * W;
      if (x < 1 || x >= W - 1) continue;
      const y0 = Math.max(1, refY * H);
      const yStop = Math.max(1, (top.y - faceH * 0.55) * H);
      for (let y = y0; y > yStop; y -= 1) {
        if (luma(x, y) < skin * 0.62) { found.push(y / H); break; }
      }
    }
    if (found.length < 2) return 0;
    found.sort((a, b) => a - b);
    const hairY = found[Math.floor(found.length / 2)];
    const lift = (top.y - hairY) / faceH;
    return Math.max(0, Math.min(0.26, lift));
  }

  _smoothLm(lms) {
    if (!this.smooth) return lms;
    if (!this._prevLm || this._prevLm.length !== lms.length) {
      this._prevLm = lms.map((p) => ({ x: p.x, y: p.y, z: p.z }));
      return this._prevLm;
    }
    let motion = 0;
    for (let i = 0; i < lms.length; i++) motion += Math.abs(lms[i].x - this._prevLm[i].x) + Math.abs(lms[i].y - this._prevLm[i].y);
    motion /= lms.length;
    const a = motion > 0.008 ? 0.9 : 0.42;
    for (let i = 0; i < lms.length; i++) {
      this._prevLm[i].x += (lms[i].x - this._prevLm[i].x) * a;
      this._prevLm[i].y += (lms[i].y - this._prevLm[i].y) * a;
      this._prevLm[i].z += (lms[i].z - this._prevLm[i].z) * a;
    }
    return this._prevLm;
  }
  setMirror(m) { this.mirror = !!m; }
  setTransparent(t) { this.transparent = !!t; }

  _loop = () => {
    if (!this.running) return;
    const v = this.video;
    if (v.readyState >= 2) {
      let lms = null;
      try {
        const res = this.landmarker.detectForVideo(v, performance.now());
        lms = res && res.faceLandmarks && res.faceLandmarks.length ? res.faceLandmarks[0] : null;
      } catch (e) { /* keep last frame */ }
      this._frameNo++;
      if (lms) {
        lms = this._smoothLm(lms);
        const vv = this.video;
        if (this.matchLight && this._frameNo % 8 === 0) {
          const vm = this._meanOf(vv, lms, vv.videoWidth, vv.videoHeight);
          if (vm) this.liveMean = this.liveMean ? this.liveMean.map((x, i) => x * 0.6 + vm[i] * 0.4) : vm;
        }
        {
          const sk = this._skinMean(vv, lms, vv.videoWidth, vv.videoHeight);
          if (sk) this.skinTint = this.skinTint ? this.skinTint.map((x, i) => x * 0.55 + sk[i] * 0.45) : sk;
        }
      }
      this.lastLandmarks = lms;
      this.faces = lms ? 1 : 0;
      this._draw(lms);
      if (this.mouthLevel !== null) {
        this.mouthOpen = this.mouthLevel;
      } else if (this.speaking) {
        const t = performance.now() / 1000;
        this.mouthOpen = 0.25 + 0.75 * Math.abs(Math.sin(t * 8.5)) * (0.55 + 0.45 * Math.abs(Math.sin(t * 2.7 + 1)));
      } else {
        this.mouthOpen = 0;
      }
      this._frames++;
      const now = performance.now();
      if (now - this._fpsT > 700) { this.fps = Math.round((this._frames * 1000) / (now - this._fpsT)); this._frames = 0; this._fpsT = now; }
    }
    this._raf = requestAnimationFrame(this._loop);
  };

  _draw(lms) {
    const gl = this.gl, W = this.canvas.width, H = this.canvas.height;
    if (!W || !H) return;
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, this.transparent ? 0 : 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (!this.transparent && this.video.readyState >= 2) {
      gl.useProgram(this.pBg);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.enableVertexAttribArray(this.uBg.pos);
      gl.vertexAttribPointer(this.uBg.pos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(this.uBg.uv);
      gl.vertexAttribPointer(this.uBg.uv, 2, gl.FLOAT, false, 16, 8);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(this.uBg.tex, 0);
      // mirror: flip u for both triangles of the strip
      const m = this.mirror;
      const u0 = m ? 1 : 0, u1 = m ? 0 : 1;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array([
        -1, -1, u0, 1, 1, -1, u1, 1, -1, 1, u0, 0, 1, 1, u1, 0,
      ]));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disableVertexAttribArray(this.uBg.uv);
    }

    if (!lms || !this.srcLm) return;

    const verts = new Float32Array(NPTS * 6);
    let cx = 0, cy = 0, su = 0, sv = 0;
    for (let i = 0; i < NPTS; i++) {
      const l = lms[i], s = this.srcLm[i];
      cx += (this.mirror ? 1 - l.x : l.x) * W; cy += l.y * H;
      su += s.x; sv += s.y;
    }
    cx /= NPTS; cy /= NPTS; su /= NPTS; sv /= NPTS;

    // face height in screen pixels, used by the hair extension and the mouth animation
    const chinY = lms[152].y * H;
    const topY = lms[10].y * H;
    const faceH = Math.max(10, chinY - topY);

    // hair extension: pull the top edge of the mesh up over the hair.
    // The lift is capped by how much of the source photo sits above its own hairline,
    // so the mask shows the source's hair instead of smearing the image edge.
    // Two separate lifts:
    //  - hairExt pulls the top edge up over the hair and drags the source's hair texture with it;
    //  - topFill closes the small gap between the top edge of the mask and the hairline.
    //    It only moves the geometry, so the forehead stays source skin instead of pulling hair down.
    let liftFace = 0, uvLiftFace = 0, srcFH = 0.4;
    if (this.hairExt > 0.001 || this.topFill > 0.001) {
      const srcTop = this.srcLm[10].y, srcChin = this.srcLm[152].y;
      srcFH = Math.max(0.02, Math.abs(srcChin - srcTop));
      const avail = Math.max(0, srcTop - 0.012) / srcFH;
      uvLiftFace = Math.min(this.hairExt, avail);
      liftFace = uvLiftFace + this.topLift * this.topFill;
    }
    if (this.topFill > 0.001 && this.autoHairline) {
      // refresh a few times a second, then ease toward the estimate so it does not jitter
      if ((this._hlFrame++ % 6) === 0) {
        const est = this._estimateHairline(lms, this.video);
        if (est > 0) this._hairlineLift += (est - this._hairlineLift) * 0.5;
      }
      liftFace = Math.max(liftFace, Math.max(this.topLift * this.topFill, this._hairlineLift));
    }
    let alphaBoost = this.topFill * 0.9;
    if (this.hairExt > 0.001) alphaBoost = Math.max(alphaBoost, this.hairBoost);

    // jaw / mouth animation while speaking
    let mY = 0, mcx = 0, mouthW = 1;
    if (this.mouthOpen > 0.01) {
      mY = lms[14].y * H;
      mcx = (this.mirror ? 1 - lms[14].x : lms[14].x) * W;
      mouthW = Math.abs(lms[291].x - lms[61].x) * W || 1;
    }
    for (let i = 0; i < NPTS; i++) {
      const l = lms[i], s = this.srcLm[i];
      const f = 1 + this.expand * (1 - FEATHER[i]);
      const px = (this.mirror ? 1 - l.x : l.x) * W;
      const py = l.y * H;
      let vx = cx + (px - cx) * f;
      let vy = cy + (py - cy) * (1 + (f - 1) * 1.0);
      let liftUv = 0, widen = 1;
      // blend the base ramp toward the wider one: this is what dissolves the edge
      let alphaW = FEATHER[i] + (wideAlpha(i) - FEATHER[i]) * this.edgeBlend;
      if (liftFace > 0.001) {
        // u: 0 at the chin, 1 at the top of the forehead
        let u = (chinY - py) / faceH;
        u = u < 0 ? 0 : u > 1 ? 1 : u;
        let w = (u - 0.52) / 0.40;
        w = w < 0 ? 0 : w > 1 ? 1 : w;
        w = w * w * (3 - 2 * w);
        // only the outer rings of the mesh move, so the inner face keeps its mapping
        w *= 1 - FEATHER[i];
        if (w > 0.001) {
          vy -= liftFace * faceH * w;
          widen = 1 + this.hairWide * liftFace * w;
          vx = cx + (vx - cx) * widen;
          liftUv = uvLiftFace * srcFH * w;
          alphaW = alphaW + (1 - alphaW) * w * alphaBoost;
        }
      }
      if (this.mouthOpen > 0.01 && vy > mY) {
        const dy = Math.min(1, (vy - mY) / Math.max(8, chinY - mY));
        const dx = Math.abs(vx - mcx) / Math.max(10, mouthW * 0.8);
        const w = Math.max(0, 1 - dx * dx) * dy;
        vy += this.mouthOpen * 0.06 * H * w;
        vx += (vx - mcx) * 0.12 * w * this.mouthOpen;
      }
      verts[i * 6] = vx;
      verts[i * 6 + 1] = vy;
      const uf = 1 + (f - 1) * 0.12;
      verts[i * 6 + 2] = su + (s.x - su) * uf;
      verts[i * 6 + 3] = sv + (s.y - sv) * uf - liftUv;
      verts[i * 6 + 4] = alphaW;
      verts[i * 6 + 5] = Math.max(0, Math.min(1, 1 - alphaW));
    }
    gl.useProgram(this.pMesh);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts);
    gl.enableVertexAttribArray(this.uMesh.pos);
    gl.vertexAttribPointer(this.uMesh.pos, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(this.uMesh.uv);
    gl.vertexAttribPointer(this.uMesh.uv, 2, gl.FLOAT, false, 24, 8);
    gl.enableVertexAttribArray(this.uMesh.aa);
    gl.vertexAttribPointer(this.uMesh.aa, 1, gl.FLOAT, false, 24, 16);
    gl.enableVertexAttribArray(this.uMesh.ee);
    gl.vertexAttribPointer(this.uMesh.ee, 1, gl.FLOAT, false, 24, 20);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex);
    gl.uniform1i(this.uMesh.tex, 0);
    gl.uniform1f(this.uMesh.alpha, this.alpha);
    gl.uniform2f(this.uMesh.res, W, H);
    let gain = [1, 1, 1];
    if (this.matchLight && this.srcMean && this.liveMean) {
      const luma = (m) => 0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2];
      const base = Math.min(1.45, Math.max(0.7, luma(this.liveMean) / Math.max(0.05, luma(this.srcMean))));
      for (let k = 0; k < 3; k++) {
        const pc = this.liveMean[k] / Math.max(0.04, this.srcMean[k]);
        gain[k] = Math.min(1.7, Math.max(0.55, base * (1 + 0.55 * (pc - 1))));
      }
    }
    gl.uniform3f(this.uMesh.gain, gain[0], gain[1], gain[2]);
    const tint = this.skinTint || this.liveMean || [0.72, 0.55, 0.45];
    gl.uniform3f(this.uMesh.tint, tint[0], tint[1], tint[2]);
    gl.uniform1f(this.uMesh.tintAmt, this.edgeBlend * 1.25);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.uniform1i(this.uMesh.mask, 1);
    gl.uniform1f(this.uMesh.useMask, 0.0);
    gl.uniform1f(this.uMesh.mirror, this.mirror ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawElements(gl.TRIANGLES, FACE_TRIANGLES.length, gl.UNSIGNED_SHORT, 0);
    gl.disable(gl.BLEND);
  }

  // Draw one frame synchronously (used when the video is paused or for tests)
  renderOnce() {
    if (this.landmarker && this.video.readyState >= 2) {
      let lms = null;
      try {
        const res = this.landmarker.detectForVideo(this.video, performance.now());
        lms = res && res.faceLandmarks && res.faceLandmarks.length ? res.faceLandmarks[0] : null;
      } catch {}
      this._frameNo++;
      if (lms) {
        lms = this._smoothLm(lms);
        const vv = this.video;
        if (this.matchLight && this._frameNo % 8 === 0) {
          const vm = this._meanOf(vv, lms, vv.videoWidth, vv.videoHeight);
          if (vm) this.liveMean = this.liveMean ? this.liveMean.map((x, i) => x * 0.6 + vm[i] * 0.4) : vm;
        }
        {
          const sk = this._skinMean(vv, lms, vv.videoWidth, vv.videoHeight);
          if (sk) this.skinTint = this.skinTint ? this.skinTint.map((x, i) => x * 0.55 + sk[i] * 0.45) : sk;
        }
      }
      this.lastLandmarks = lms;
      this.faces = lms ? 1 : 0;
      this._draw(lms);
      return this.faces;
    }
    return 0;
  }

  capture(filename = 'face-mask.png') {
    this._draw(this.lastLandmarks);
    const url = this.canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return url;
  }

  dataUrl() {
    this._draw(this.lastLandmarks);
    return this.canvas.toDataURL('image/png');
  }
}

export function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('مش قادر أفتح الصورة'));
    img.src = src;
  });
}
