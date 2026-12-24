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
uniform vec2 u_res;
varying vec2 v_uv;
varying float v_a;
void main(){
  v_uv = a_uv;
  v_a = a_a;
  vec2 c = a_pos / u_res;
  gl_Position = vec4(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0);
}
`;
const FS_MESH = `
precision mediump float;
varying vec2 v_uv;
varying float v_a;
uniform sampler2D u_tex;
uniform float u_alpha;
void main(){
  vec4 c = texture2D(u_tex, v_uv);
  gl_FragColor = vec4(c.rgb, c.a * u_alpha * v_a);
}
`;

// Soft edge: fade the outer rings of the mesh so the mask blends into the face.
const FEATHER = (() => {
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
  const ring = new Int8Array(n).fill(9);
  for (const [key, c] of edgeCount) {
    if (c !== 1) continue;
    const a = Math.floor(key / 1000), b = key % 1000;
    adj[a].push(b); adj[b].push(a);
    ring[a] = 0; ring[b] = 0;
  }
  const q = [];
  for (let i = 0; i < n; i++) if (ring[i] === 0) q.push(i);
  while (q.length) {
    const v = q.shift();
    for (const w of adj[v]) if (ring[w] > ring[v] + 1) { ring[w] = ring[v] + 1; q.push(w); }
  }
  const w = [0.12, 0.5, 0.85, 1];
  return new Float32Array(Array.from({ length: n }, (_, i) => w[Math.min(3, ring[i])]));
})();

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
    this.uMesh = { pos: gl.getAttribLocation(this.pMesh, 'a_pos'), uv: gl.getAttribLocation(this.pMesh, 'a_uv'), aa: gl.getAttribLocation(this.pMesh, 'a_a'), tex: gl.getUniformLocation(this.pMesh, 'u_tex'), alpha: gl.getUniformLocation(this.pMesh, 'u_alpha'), res: gl.getUniformLocation(this.pMesh, 'u_res') };

    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 0, 1, -1, 0, 0, -1, 1, 0, 0, 1, 1, 0, 0]), gl.STATIC_DRAW);

    this.posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(NPTS * 5), gl.DYNAMIC_DRAW);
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
    this.srcName = name;
    return { ok: true, name, landmarks: lm.length };
  }

  clearSource() {
    this.srcImage = null;
    this.srcLm = null;
  }

  setAlpha(a) { this.alpha = Math.max(0, Math.min(1, a)); }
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
      this.lastLandmarks = lms;
      this.faces = lms ? 1 : 0;
      this._draw(lms);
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

    const verts = new Float32Array(NPTS * 5);
    for (let i = 0; i < NPTS; i++) {
      const l = lms[i], s = this.srcLm[i];
      verts[i * 5] = (this.mirror ? 1 - l.x : l.x) * W;
      verts[i * 5 + 1] = l.y * H;
      verts[i * 5 + 2] = s.x;
      verts[i * 5 + 3] = s.y;
      verts[i * 5 + 4] = FEATHER[i];
    }
    gl.useProgram(this.pMesh);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts);
    gl.enableVertexAttribArray(this.uMesh.pos);
    gl.vertexAttribPointer(this.uMesh.pos, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(this.uMesh.uv);
    gl.vertexAttribPointer(this.uMesh.uv, 2, gl.FLOAT, false, 20, 8);
    gl.enableVertexAttribArray(this.uMesh.aa);
    gl.vertexAttribPointer(this.uMesh.aa, 1, gl.FLOAT, false, 20, 16);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex);
    gl.uniform1i(this.uMesh.tex, 0);
    gl.uniform1f(this.uMesh.alpha, this.alpha);
    gl.uniform2f(this.uMesh.res, W, H);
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
