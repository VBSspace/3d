// Монтажная 3D-ссылка BVSspace (16.12.2026): модель из выгрузки Базиса «Схема сборки — выгрузка»,
// дерево модели, выбор деталей/фурнитуры/блоков, карточка: размеры, материал, кромка, пазы, присадка
// (отверстия с привязкой), крепёж и чем соединяется, фурнитура и куда ставится.
// Скорость: все детали склеены в сетки по категориям (единицы вызовов отрисовки), крепёж — InstancedMesh,
// видимость/выделение/«насквозь» — подменой индексов; перерисовка только по требованию.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

const DRACO_PATH = 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/libs/draco/gltf/';
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (x) => (Math.round(x * 10) / 10).toString().replace('.', ',');
const mm = 0.001;

const CAT = {
  carcass: { c: 0xece7de, name: 'Деталь корпуса', ghost: true },
  front: { c: 0xcfddf7, name: 'Фасад', ghost: true },
  unit: { c: 0xd3eed5, name: 'Деталь ящика', ghost: true },
  back: { c: 0xf4f2ee, name: 'Задняя стенка', ghost: true },
  counter: { c: 0x8e877e, name: 'Столешница', ghost: true },
  profile: { c: 0xb4bbc4, name: 'Профиль', ghost: false },
  hw: { c: 0xe8873a, name: 'Фурнитура', ghost: false },
  appliance: { c: 0xb9bdc3, name: 'Техника', ghost: true },
};
const FK = {
  confirmat: { c: 0xd32f2f, n: 'Конфирмат' }, dowel: { c: 0xe88080, n: 'Шкант' }, minifix: { c: 0x5b78e0, n: 'Эксцентрик' },
  shelfpin: { c: 0x8f99a6, n: 'Полкодержатель' }, hole: { c: 0x333333, n: 'Отверстие' }, other: { c: 0x7b8592, n: 'Крепёж' },
};
const SEL = 0x00b2d6;

// ---------------------------------------------------------------- сцена
const canvas = $('#cv');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setClearColor(0xf5f4f1);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, 0.02, 200);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = false;
controls.screenSpacePanning = true;
controls.zoomToCursor = true;
scene.add(new THREE.HemisphereLight(0xffffff, 0xd8d2c8, 1.6));
const head = new THREE.DirectionalLight(0xffffff, 1.5);
scene.add(head, head.target);

let pending = false;
function requestRender() { if (!pending) { pending = true; requestAnimationFrame(render); } }
controls.addEventListener('change', requestRender);
function render() {
  pending = false;
  head.position.copy(camera.position);
  head.target.position.copy(controls.target);
  renderer.render(scene, camera);
  placeLabels();
  placeMeas();
}
function resize() {
  const r = $('#stage').getBoundingClientRect();
  renderer.setSize(r.width, r.height, false);
  camera.aspect = r.width / Math.max(1, r.height);
  camera.updateProjectionMatrix();
  requestRender();
}
new ResizeObserver(resize).observe($('#stage'));

// ---------------------------------------------------------------- данные
let INFO, PIDS = [], PIDX = new Map(), layers = {}, fastMeshes = [], fastOf = [], boxAll = new THREE.Box3();
const S = { treeMode: 'mont', closedW: new Set(), catOff: new Set(), selKey: null, hidden: new Set(), iso: null, xray: false, sel: new Set(), selFast: new Set(), fastOn: true, holesOf: null, holeRow: -1 };

const progress = (k) => { const e = $('#load em'); if (e) e.style.width = Math.round(5 + 95 * k) + '%'; };

async function load() {
  const infoP = fetch('info.json?v=' + (window.MV || '')).then((r) => r.json());
  const loader = new GLTFLoader().setDRACOLoader(new DRACOLoader().setDecoderPath(DRACO_PATH));
  const gltf = await new Promise((res, rej) => loader.load('model.glb?v=' + (window.MV || ''), res, (e) => e.total && progress(0.8 * e.loaded / e.total), rej));
  INFO = await infoP;
  for (const p of Object.values(INFO.parts)) if (unitKey(p) && (p.cat === 'carcass' || p.cat === 'back')) p.cat = 'unit';
  progress(0.85);
  gltf.scene.updateMatrixWorld(true);
  buildLayers(gltf.scene);
  await buildFasteners(gltf);
  buildTree();
  progress(1);
  setView('iso', false);
  $('#load').style.opacity = 0;
  setTimeout(() => $('#load').remove(), 350);
  applyState();
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith('m=')) { const nd = modNode.get(h.slice(2)); if (nd) selectNode(nd, true); }
  if (h.startsWith('p=') && PIDX.has(h.slice(2))) selectPart(PIDX.get(h.slice(2)), true);
  if (h === 's' || h.startsWith('s=')) stepStart(h.slice(2));
}

// ---------------------------------------------------------------- слои (склейка)
function buildLayers(root) {
  const acc = {};
  const edgeCache = new Map();
  const v = new THREE.Vector3(), n = new THREE.Vector3(), nm = new THREE.Matrix3();
  root.traverse((o) => {
    if (!o.isMesh) return;
    const id = o.name.replace(/_\d+$/, '');
    const pr = INFO.parts[id];
    if (!pr) return;
    let pi = PIDX.get(id);
    if (pi === undefined) { pi = PIDS.length; PIDS.push(id); PIDX.set(id, pi); }
    const cat = CAT[pr.cat] ? pr.cat : 'hw';
    const L = acc[cat] || (acc[cat] = { pos: [], nrm: [], pid: [], idx: [], ranges: new Map(), epos: [], er: new Map() });
    const g = o.geometry, M = o.matrixWorld;
    nm.getNormalMatrix(M);
    const flip = M.determinant() < 0;
    const P = g.attributes.position, N = g.attributes.normal;
    const base = L.pos.length / 3;
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(M);
      L.pos.push(v.x, v.y, v.z);
      if (N) { n.fromBufferAttribute(N, i).applyMatrix3(nm).normalize(); L.nrm.push(n.x, n.y, n.z); } else L.nrm.push(0, 1, 0);
      L.pid.push(pi);
    }
    const I = g.index ? g.index.array : [...Array(P.count).keys()];
    const s0 = L.idx.length;
    for (let i = 0; i < I.length; i += 3) {
      if (flip) L.idx.push(base + I[i], base + I[i + 2], base + I[i + 1]);
      else L.idx.push(base + I[i], base + I[i + 1], base + I[i + 2]);
    }
    L.ranges.set(pi, [s0, L.idx.length - s0]);
    let eg = edgeCache.get(g.uuid);
    if (!eg) { eg = new THREE.EdgesGeometry(g, pr.cat === 'hw' || pr.cat === 'appliance' ? 40 : 25).attributes.position; edgeCache.set(g.uuid, eg); }
    const e0 = L.epos.length / 3;
    for (let i = 0; i < eg.count; i++) { v.fromBufferAttribute(eg, i).applyMatrix4(M); L.epos.push(v.x, v.y, v.z); }
    L.er.set(pi, [e0, eg.count]);
    const bb = new THREE.Box3().setFromBufferAttribute(P).applyMatrix4(M);
    boxAll.union(bb);
  });
  for (const [cat, L] of Object.entries(acc)) {
    const pos = new THREE.BufferAttribute(new Float32Array(L.pos), 3);
    const nrm = new THREE.BufferAttribute(new Float32Array(L.nrm), 3);
    const pid = new THREE.BufferAttribute(new Float32Array(L.pid), 1);
    const full = new Uint32Array(L.idx);
    const mk = (mat, ro = 0) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', pos); g.setAttribute('normal', nrm); g.setAttribute('pid', pid);
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(0), 1));
      const m = new THREE.Mesh(g, mat); m.renderOrder = ro; m.frustumCulled = false; scene.add(m); return m;
    };
    const base = { color: CAT[cat].c, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };
    const solid = mk(new THREE.MeshLambertMaterial(base));
    const sel = mk(new THREE.MeshLambertMaterial({ ...base, color: SEL, emissive: 0x003a48, transparent: false }), 2);
    const ghost = mk(new THREE.MeshLambertMaterial({ ...base, transparent: true, opacity: 0.1, depthWrite: false }), 3);
    const eattr = new THREE.BufferAttribute(new Float32Array(L.epos), 3);
    const mkL = (color, opacity) => {
      const g = new THREE.BufferGeometry(); g.setAttribute('position', eattr);
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(0), 1));
      const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity, depthWrite: opacity >= 1 }));
      l.frustumCulled = false; scene.add(l); return l;
    };
    const lines = mkL(cat === 'hw' || cat === 'profile' ? 0x5d6470 : 0x55504a, 1);
    const glines = mkL(0x8d877f, 0.22);
    glines.renderOrder = 4;
    solid.layers.enable(1); sel.layers.enable(1);
    layers[cat] = { cat, full, ranges: L.ranges, er: L.er, solid, sel, ghost, lines, glines };
  }
}

function buildIndex(L, pids, ranges, src) {
  let n = 0;
  for (const p of pids) { const r = ranges.get(p); if (r) n += r[1]; }
  const out = new Uint32Array(n);
  let k = 0;
  for (const p of pids) {
    const r = ranges.get(p); if (!r) continue;
    if (src) out.set(src.subarray(r[0], r[0] + r[1]), k);
    else for (let i = 0; i < r[1]; i += 2) { out[k + i] = r[0] + i; out[k + i + 1] = r[0] + i + 1; }
    k += r[1];
  }
  return out;
}
function setIdx(mesh, arr) {
  mesh.geometry.setIndex(new THREE.BufferAttribute(arr, 1));
  mesh.visible = arr.length > 0;
}

// ---------------------------------------------------------------- крепёж
async function buildFasteners(gltf) {
  const byType = new Map();
  INFO.fasts.forEach((f, i) => { if (!byType.has(f.t)) byType.set(f.t, []); byType.get(f.t).push(i); });
  const m = new THREE.Matrix4();
  for (const ft of INFO.ftypes) {
    const list = byType.get(ft.name) || [];
    let geo = null;
    if (ft.mesh != null) {
      try {
        const obj = await gltf.parser.getDependency('mesh', ft.mesh);
        obj.traverse((o) => { if (o.isMesh && !geo) geo = o.geometry; });
      } catch (e) { geo = null; }
    }
    if (!geo) {   // нет образца — цилиндр по оси X
      geo = new THREE.CylinderGeometry(3.5, 3.5, 1, 10).rotateZ(Math.PI / 2).translate(0.5, 0, 0);
      geo.userData.unit = true;
    }
    const kind = FK[ft.kind] ? ft.kind : 'other';
    const mat = new THREE.MeshLambertMaterial({ color: FK[kind].c });
    const im = new THREE.InstancedMesh(geo, mat, list.length);
    im.frustumCulled = false;
    list.forEach((fi, j) => {
      const f = INFO.fasts[fi];
      const X = new THREE.Vector3(...f.x), Y = new THREE.Vector3(...f.y), Z = new THREE.Vector3(...(f.z || [0, 0, 0]));
      if (!f.z) Z.crossVectors(X, Y);
      const O = new THREE.Vector3(...f.o).multiplyScalar(mm);
      m.makeBasis(X, Y, Z).setPosition(O);
      if (geo.userData.unit) {
        const L = Math.max(2, (f.l1 - f.l0)) * mm, r = 1;
        m.multiply(new THREE.Matrix4().makeTranslation(f.l0 * mm, 0, 0)).multiply(new THREE.Matrix4().makeScale(L, r * mm * 1, r * mm * 1));
      }
      im.setMatrixAt(j, m);
      im.setColorAt(j, new THREE.Color(FK[kind].c));
      fastOf[fi] = { im, j, base: m.clone() };
    });
    im.userData = { list, kind };
    scene.add(im);
    fastMeshes.push(im);
  }
}

// ---------------------------------------------------------------- состояние → индексы
const ghostCats = (cat) => CAT[cat].ghost;
function partState(pi) {
  if (S.hidden.has(pi)) return 0;
  if (S.hov === pi) return 3;
  if (S.selNode && S.sel.has(pi)) return S.iso ? 2 : 2;
  if (S.sel.has(pi)) return 3;
  if (S.iso && !S.iso.has(pi)) return 1;
  if (S.focus && !S.focus.has(pi)) return 1;
  return 2;
}
function isoBar() {
  const b = $('#isobar'); if (!b) return;
  if (!S.iso || ST.on) { b.classList.remove('show'); return; }
  let name = '';
  if (S.isoKey && GROUPS.has(S.isoKey)) name = GROUPS.get(S.isoKey).n;
  else if (S.isoKey) { const nd = nodeByKey(S.isoKey); name = nd ? nd.n : ''; }
  else if (S.iso.size === 1) { const p = INFO.parts[PIDS[[...S.iso][0]]]; name = (p.num ? p.num + ' ' : '') + p.n; }
  else name = S.iso.size + ' дет.';
  b.innerHTML = `<span>Только: <b>${esc(name)}</b><em> · номера на деталях</em></span><button data-isoall>Показать всё</button>`;
  b.classList.add('show');
}
function applyState() {
  isoBar();
  for (const L of Object.values(layers)) {
    const solid = [], sel = [], ghost = [], gl = [];
    for (const pi of L.ranges.keys()) {
      let st = partState(pi);
      if (st === 2 && S.xray && ghostCats(L.cat)) st = 1;
      if (st === 3 && S.holesOf != null) st = 2;   // показ отверстий: деталь полупрозрачная
      if (st === 2) solid.push(pi);
      else if (st === 3) sel.push(pi);
      else if (st === 1) { if (S.iso && !S.iso.has(pi)) continue; ghost.push(pi); gl.push(pi); }
    }
    setIdx(L.solid, buildIndex(L, solid, L.ranges, L.full));
    setIdx(L.sel, buildIndex(L, sel, L.ranges, L.full));
    setIdx(L.ghost, buildIndex(L, ghost, L.ranges, L.full));
    setIdx(L.lines, buildIndex(L, [...solid, ...sel], L.er, null));
    setIdx(L.glines, buildIndex(L, gl, L.er, null));
    L.ghost.material.opacity = S.holesOf != null ? 0.03 : (S.iso && !S.xray ? 0.05 : 0.12);
  }
  const zero = new THREE.Matrix4().makeScale(0, 0, 0);
  const hl = new THREE.Color(SEL);
  for (const im of fastMeshes) {
    const { list, kind } = im.userData;
    list.forEach((fi, j) => {
      const f = INFO.fasts[fi];
      const ins = (f.in || []).map((id) => PIDX.get(id)).filter((x) => x !== undefined);
      let vis = S.fastOn || S.selFast.has(fi);
      if (vis && ins.length && ins.every((pi) => S.hidden.has(pi))) vis = false;
      if (vis && S.iso && !S.selFast.has(fi) && !ins.some((pi) => S.iso.has(pi))) vis = false;
      if (vis && ST.on && !S.selFast.has(fi) && !(ins.length && ins.every((pi) => S.iso.has(pi)))) vis = false;
      if (vis && kind === 'hole' && !S.selFast.has(fi) && S.holesOf == null) vis = S.xray;
      im.setMatrixAt(j, vis ? fastOf[fi].base : zero);
      im.setColorAt(j, S.selFast.has(fi) ? hl : new THREE.Color(FK[kind].c));
    });
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
  }
  if (!S.noLbl) updateHoleMarks();
  $('#t-xray').classList.toggle('on', S.xray);
  $('#t-fast').classList.toggle('on', S.fastOn);
  $('#t-iso').classList.toggle('on', !!S.iso);
  requestRender();
}

// ---------------------------------------------------------------- отверстия выбранной детали
const holeGroup = new THREE.Group(); scene.add(holeGroup);
let holeLabels = [];
function updateHoleMarks() {
  holeGroup.clear();
  $('#labels').innerHTML = '';
  holeLabels = [];
  // саморезы фурнитуры по данным производителя (выбрана одна фурнитура)
  if (S.sel.size === 1) {
    const hp = INFO.parts[PIDS[[...S.sel][0]]];
    for (const [si, sc] of (hp.screws || []).entries()) {
      const n = new THREE.Vector3(...sc.n), P = new THREE.Vector3(...sc.p).multiplyScalar(mm);
      const g = new THREE.CylinderGeometry(2.2 * mm, 2.2 * mm, 22 * mm, 12);
      const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: sc.k.includes('B') ? 0x1f1d1a : SEL, depthTest: false }));
      mesh.position.copy(P).addScaledVector(n, 4 * mm);
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
      mesh.renderOrder = 9;
      holeGroup.add(mesh);
      const el = document.createElement('div');
      el.className = 'lbl';
      el.textContent = sc.d + (sc.k.includes('*') ? '*' : '');
      el.style.background = sc.k.includes('B') ? '#1f1d1ae6' : '#00a3c4';
      if (si % 2) el.style.transform = 'translate(-50%,20%)';
      $('#labels').appendChild(el);
      holeLabels.push({ el, P: P.clone().addScaledVector(n, 12 * mm) });
    }
  }
  if (S.iso && S.holesOf == null) {   // выноски с номерами деталей
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'lead';
    $('#labels').appendChild(svg);
    for (const pi of S.iso) {
      if (S.hidden.has(pi)) continue;
      const p = INFO.parts[PIDS[pi]];
      if (!p || !p.num || p.cat === 'hw' || p.cat === 'appliance') continue;
      const box = boxOfPids([pi]);
      const col = GR[grpOf(p)].fg;
      const el = document.createElement('div');
      el.className = 'lbl call' + (S.sel.has(pi) && !S.selNode ? ' on' : '') + (ST.on && !S.sel.has(pi) ? ' old' : '');
      el.textContent = p.num;
      el.style.background = col;
      el.title = p.num + ' ' + p.n;
      el.onclick = (e) => { e.stopPropagation(); selectPart(pi); };
      el.onpointerenter = () => hotPart(pi, true);
      el.onpointerleave = () => hotPart(null, true);
      $('#labels').appendChild(el);
      holeLabels.push({ el, P: box.getCenter(new THREE.Vector3()), pi, box, col, call: true, vis: true });
    }
    ancKey = '';
    // присадка под фурнитуру (направляющие, петли, планки…) — видна на модели, когда включён «Крепёж»
    if (S.fastOn) {
      const HH = [];
      for (const pi of S.iso) {
        if (S.hidden.has(pi)) continue;
        const p = INFO.parts[PIDS[pi]];
        for (const h of p.holes || []) {
          if (/^(Конфирмат|Шкант|Эксцентрик|MINIFIX)/i.test(h.t)) continue;
          let dir;
          if (h.dir) dir = new THREE.Vector3(...h.dir);
          else if (h.f != null && INFO.fasts[h.f]) dir = new THREE.Vector3(...INFO.fasts[h.f].x);
          else continue;
          HH.push({ P: new THREE.Vector3(...h.p).multiplyScalar(mm), dir: dir.normalize(), r: Math.max(2.2, h.d / 2) * mm });
        }
      }
      if (HH.length) {
        const im = new THREE.InstancedMesh(new THREE.CylinderGeometry(1, 1, 1, 14), new THREE.MeshBasicMaterial({ color: 0xe8650f }), HH.length);
        const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
        HH.forEach((H, i) => {
          q.setFromUnitVectors(up, H.dir);
          m.compose(H.P.clone().addScaledVector(H.dir, -0.6 * mm), q, new THREE.Vector3(H.r, 1.6 * mm, H.r));
          im.setMatrixAt(i, m);
        });
        im.renderOrder = 5;
        holeGroup.add(im);
      }
    }
  }
  if (S.holesOf == null) return;
  const pr = INFO.parts[PIDS[S.holesOf]];
  (pr.holes || []).forEach((h, k) => {
    let dir;
    if (h.dir) dir = new THREE.Vector3(...h.dir);            // из Базиса: направление сверления
    else { const f = INFO.fasts[h.f]; dir = new THREE.Vector3(...f.x); if (h.t.includes('корпус')) dir = new THREE.Vector3(...f.y).negate(); }
    const r = Math.max(1.2, h.d / 2) * mm, len = Math.max(1, h.h) * mm;
    const g = new THREE.CylinderGeometry(r, r, len, 18);
    const on = S.holeRow === k;
    const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: on ? SEL : (h.w.startsWith('пласть') ? 0x1f5fd1 : 0x2b2724), depthTest: false, transparent: true, opacity: 0.9 }));
    const P = new THREE.Vector3(...h.p).multiplyScalar(mm);
    mesh.position.copy(P).addScaledVector(dir, len / 2);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    mesh.renderOrder = 6;
    holeGroup.add(mesh);
    const el = document.createElement('div');
    el.className = 'lbl';
    el.textContent = 'Ø' + fmt(h.d) + (h.h ? '×' + fmt(h.h) : '');
    if (on) el.style.background = '#00a3c4';
    $('#labels').appendChild(el);
    holeLabels.push({ el, P: P.clone() });
  });
}
// ---- выноски: номер у края экрана, линия к точке на видимой части детали
const _v = new THREE.Vector3();
function scr(P, r) { _v.copy(P).project(camera); return { x: (_v.x + 1) / 2 * r.width, y: (1 - _v.y) / 2 * r.height, z: _v.z }; }
function boxRect(b, r) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (let i = 0; i < 8; i++) {
    const q = scr(new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z), r);
    x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y);
  }
  return { x0, y0, x1, y1 };
}
let ancT = 0, ancKey = '', hotPi = null;
// буфер номеров деталей: одна отрисовка вместо сотен лучей (быстро и на iPad)
const idRT = new THREE.WebGLRenderTarget(1, 1);
const idMat = new THREE.ShaderMaterial({
  vertexShader: 'attribute float pid; varying float vId; void main(){ vId = pid; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: 'varying float vId; void main(){ float id = floor(vId + 0.5) + 1.0; gl_FragColor = vec4(mod(id, 256.0) / 255.0, mod(floor(id / 256.0), 256.0) / 255.0, floor(id / 65536.0) / 255.0, 1.0); }',
});
const ID = { buf: null, w: 0, h: 0 };
function renderIds() {
  const r = canvas.getBoundingClientRect();
  const w = Math.max(64, Math.round(r.width / 2)), h = Math.max(64, Math.round(r.height / 2));
  if (idRT.width !== w || idRT.height !== h) idRT.setSize(w, h);
  const bg = scene.background, ov = scene.overrideMaterial, ml = camera.layers.mask, cc = renderer.getClearColor(new THREE.Color()), ca = renderer.getClearAlpha();
  scene.background = null; scene.overrideMaterial = idMat; camera.layers.set(1);
  renderer.setRenderTarget(idRT); renderer.setClearColor(0x000000, 1); renderer.clear(); renderer.render(scene, camera);
  if (!ID.buf || ID.buf.length !== w * h * 4) ID.buf = new Uint8Array(w * h * 4);
  renderer.readRenderTargetPixels(idRT, 0, 0, w, h, ID.buf);
  renderer.setRenderTarget(null); renderer.setClearColor(cc, ca);
  scene.background = bg; scene.overrideMaterial = ov; camera.layers.mask = ml;
  ID.w = w; ID.h = h; ID.sx = w / r.width; ID.sy = h / r.height;
}
function idAt(x, y) {   // x, y — в пикселях холста
  if (!ID.buf) return -1;
  const px = Math.floor(x * ID.sx), py = ID.h - 1 - Math.floor(y * ID.sy);
  if (px < 0 || py < 0 || px >= ID.w || py >= ID.h) return -1;
  const k = (py * ID.w + px) * 4, id = ID.buf[k] + ID.buf[k + 1] * 256 + ID.buf[k + 2] * 65536;
  return id - 1;
}
function computeAnchors() {
  const C = holeLabels.filter((L) => L.call); if (!C.length) return;
  const r = canvas.getBoundingClientRect();
  const key = camera.matrixWorld.elements.map((v) => v.toFixed(4)).join(',') + '|' + r.width + 'x' + r.height + '|' + S.hidden.size;
  if (key === ancKey) return;
  ancKey = key;
  renderIds();
  const acc = new Map(C.map((L) => [L.pi, { n: 0, x: 0, y: 0, pts: [] }]));
  const { w, h, buf } = ID;
  for (let py = 0; py < h; py += 2) for (let px = 0; px < w; px += 2) {
    const k = (py * w + px) * 4, id = buf[k] + buf[k + 1] * 256 + buf[k + 2] * 65536 - 1;
    const A = acc.get(id); if (!A) continue;
    const x = px / ID.sx, y = (h - 1 - py) / ID.sy;
    A.n++; A.x += x; A.y += y; A.pts.push(x, y);
  }
  for (const L of C) {
    const A = acc.get(L.pi);
    if (A && A.n >= 3) {
      const mx = A.x / A.n, my = A.y / A.n;
      let best = 0, bd = 1e18;
      for (let i = 0; i < A.pts.length; i += 2) { const d = (A.pts[i] - mx) ** 2 + (A.pts[i + 1] - my) ** 2; if (d < bd) { bd = d; best = i; } }
      const sx = A.pts[best], sy = A.pts[best + 1];
      ray.setFromCamera(new THREE.Vector2(sx / r.width * 2 - 1, -sy / r.height * 2 + 1), camera);
      const hit = ray.ray.intersectBox(L.box, new THREE.Vector3());
      L.P = hit || L.box.getCenter(new THREE.Vector3()); L.vis = true;
    } else { L.P = L.box.getCenter(new THREE.Vector3()); L.vis = false; }
  }
  requestRender();
}
function hotPart(pi, from3d) {
  if (hotPi === pi) return;
  hotPi = pi;
  for (const L of holeLabels) if (L.call) L.el.classList.toggle('hot', L.pi === pi);
  $('#labels').classList.toggle('dim', pi != null);
  if (from3d) { S.hov = pi; S.noLbl = true; applyState(); S.noLbl = false; }
  requestRender();
}
function layoutCallouts(r) {
  const C = holeLabels.filter((L) => L.call);
  const svg = $('#lead');
  if (!C.length || !svg) return;
  const W = r.width, H = r.height;
  let bx0 = 1e9, bx1 = -1e9;
  for (const L of C) {
    const q = scr(L.P, r); L.sx = q.x; L.sy = q.y;
    const R = boxRect(L.box, r); bx0 = Math.min(bx0, R.x0); bx1 = Math.max(bx1, R.x1);
  }
  for (const L of C) if (!L.w) L.w = L.el.offsetWidth;
  const cx = (bx0 + bx1) / 2, lw = Math.max(...C.map((L) => L.w)), gap = 30, rowH = 24;
  const lx = Math.max(8 + lw, bx0 - gap), rx = Math.min(W - 8 - lw, bx1 + gap);
  [C.filter((L) => L.sx < cx), C.filter((L) => L.sx >= cx)].forEach((G, k) => {
    G.sort((a, b) => a.sy - b.sy);
    let top = 8 + rowH / 2;
    for (const L of G) { L.y = Math.max(L.sy, top); top = L.y + rowH; }
    let bot = H - 8 - rowH / 2;
    for (let i = G.length - 1; i >= 0; i--) { const L = G[i]; if (L.y > bot) L.y = bot; bot = L.y - rowH; }
    for (const L of G) {
      L.side = k; L.x = k ? rx : lx;
      L.el.style.display = '';
      L.el.style.left = L.x + 'px'; L.el.style.top = L.y + 'px';
      L.el.style.transform = k ? 'translate(0,-50%)' : 'translate(-100%,-50%)';
      L.el.classList.toggle('hid', !L.vis);
    }
  });
  let out = '';
  for (const L of C) {
    const ex = L.side ? L.x : L.x, kx = L.side ? L.x - 14 : L.x + 14;
    const cls = (L.vis ? '' : ' hid') + (L.pi === hotPi ? ' hot' : '');
    out += `<g class="n${cls}"><path d="M${ex},${L.y}H${kx}L${L.sx.toFixed(1)},${L.sy.toFixed(1)}" stroke="${L.col}"/>` +
      `<circle cx="${L.sx.toFixed(1)}" cy="${L.sy.toFixed(1)}" r="4.2" fill="${L.vis ? L.col : '#fff'}" stroke="${L.vis ? '#fff' : L.col}"/></g>`;
  }
  svg.innerHTML = out;
}
function placeLabels() {
  if (!holeLabels.length) return;
  const r = canvas.getBoundingClientRect();
  const v = new THREE.Vector3();
  for (const { el, P, call } of holeLabels) {
    if (call) continue;
    v.copy(P).project(camera);
    el.style.display = v.z < 1 ? '' : 'none';
    el.style.left = ((v.x + 1) / 2 * r.width) + 'px';
    el.style.top = ((1 - v.y) / 2 * r.height) + 'px';
  }
  if (holeLabels.some((L) => L.call)) {
    layoutCallouts(r);
    clearTimeout(ancT); ancT = setTimeout(computeAnchors, 160);
  }
}
// наведение на деталь в 3D — подсветить её номер
let hovRaf = 0;
canvas.addEventListener('pointermove', (e) => {
  if (e.buttons || !holeLabels.some((L) => L.call) || hovRaf) return;
  hovRaf = requestAnimationFrame(() => {
    hovRaf = 0;
    const r = canvas.getBoundingClientRect(), id = idAt(e.clientX - r.left, e.clientY - r.top);
    hotPart(holeLabels.some((L) => L.call && L.pi === id) ? id : null, false);
  });
});
canvas.addEventListener('pointerleave', () => { if (hotPi != null) hotPart(null, false); });

// ---------------------------------------------------------------- дерево
let ROOT; const modNode = new Map(), nodeOfPart = new Map();
function buildTree() {
  const walk = (nd, parent) => {
    nd.parent = parent;
    for (const id of nd.p) nodeOfPart.set(id, nd);
    if (nd.mod) modNode.set(nd.mod, nd);
    nd.c.forEach((c) => walk(c, nd));
  };
  ROOT = INFO.tree;
  walk(ROOT, null);
  renderTree();
}
function allPids(nd, out = []) { nd.p.forEach((id) => { const pi = PIDX.get(id); if (pi !== undefined) out.push(pi); }); nd.c.forEach((c) => allPids(c, out)); return out; }
function allFasts(nd, out = []) { (nd.f || []).forEach((i) => out.push(i)); nd.c.forEach((c) => allFasts(c, out)); return out; }
const open = new Set();
const ICON_CR = '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>';
const ICON_EYE = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.5"/></svg>';
const ICON_EYE_OFF = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.5"/><path d="M4 4l16 16"/></svg>';
const ICON_OK = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
// отметки «модуль собран» — хранятся на этом устройстве
const DONE_KEY = 'montazh-done:' + location.pathname;
S.done = new Set(JSON.parse(localStorage.getItem(DONE_KEY) || '[]'));
function toggleDone(k) {
  if (S.done.has(k)) S.done.delete(k); else S.done.add(k);
  localStorage.setItem(DONE_KEY, JSON.stringify([...S.done]));
  renderTree();
  if (S.selNode && S.selNode.k === k) showCard(cardBlock(S.selNode));
  const ms = modsUnder(ROOT), n = ms.filter((m) => S.done.has(m.k)).length;
  toast(S.done.has(k) ? `Собран ✓ · всего ${n} из ${ms.length}` : 'Отметка снята');
}
function partLabel(id) { const p = INFO.parts[id]; return (p.num ? p.num + ' ' : '') + p.n; }
function renderTree() {
  const body = $('.tree-body');
  const q = $('#q').value.trim().toLowerCase();
  if (q) { renderSearch(body, q); return; }
  renderLegend();
  if (S.treeMode !== 'bazis') { renderMont(body); return; }
  const rows = [];
  const selPart = S.sel.size === 1 ? PIDS[[...S.sel][0]] : null;
  const rowNode = (nd, depth) => {
    const kids = nd.c.length + nd.p.length + (nd.f && nd.f.length ? 1 : 0);
    const isOpen = open.has(nd.k) || nd === ROOT;
    const pids = allPids(nd);
    const off = pids.length && pids.every((pi) => S.hidden.has(pi));
    const sel = S.selNode === nd;
    if (nd !== ROOT) {
      rows.push(`<div class="row${isOpen ? ' open' : ''}${sel ? ' sel' : ''}${off ? ' off' : ''}" data-n="${esc(nd.k)}" style="padding-left:${depth * 12}px">` +
        `<span class="cr">${kids ? ICON_CR : ''}</span><span class="nm">${esc(nd.n)}</span><span class="ct">${pids.length || ''}</span>` +
        `${eyeOf(`data-eye="${esc(nd.k)}"`, allPids(nd).length && allPids(nd).every((pi) => S.hidden.has(pi)))}</div>`);
    }
    if (!isOpen) return;
    const d = nd === ROOT ? 0 : depth + 1;
    nd.c.forEach((c) => rowNode(c, d));
    for (const id of nd.p) {
      const p = INFO.parts[id], pi = PIDX.get(id);
      const col = '#' + (CAT[p.cat] || CAT.hw).c.toString(16).padStart(6, '0');
      rows.push(`<div class="row${id === selPart ? ' sel' : ''}${S.hidden.has(pi) ? ' off' : ''}" data-p="${id}" style="padding-left:${d * 12 + 26}px">` +
        `<span class="dot" style="background:${col}"></span><span class="nm">${esc(partLabel(id))}</span>` +
        `${eyeOf(`data-eyep="${id}"`, S.hidden.has(PIDX.get(id)))}</div>`);
    }
    if (nd.f && nd.f.length) {
      rows.push(`<div class="row${S.selFastNode === nd ? ' sel' : ''}" data-f="${esc(nd.k)}" style="padding-left:${d * 12 + 26}px">` +
        `<span class="dot" style="background:#d32f2f"></span><span class="nm">Крепёж</span><span class="ct">${nd.f.length}</span></div>`);
    }
  };
  rowNode(ROOT, 0);
  body.innerHTML = rows.join('');
  const s = body.querySelector('.row.sel');
  if (s && S.scrollTree) { s.scrollIntoView({ block: 'center' }); S.scrollTree = false; }
}

// ---------------------------------------------------------------- монтажное дерево: цвет = группа (как на 3D)
const SV = (d) => `<svg viewBox="0 0 24 24">${d}</svg>`;
const GR = {
  carcass: { n: 'Корпус', fg: '#263238', bg: '#eceff1', bd: '#b0bec5', ic: SV('<path d="M4 7l8-4 8 4v10l-8 4-8-4z"/><path d="M4 7l8 4 8-4M12 11v10"/>') },
  unit: { n: 'Ящики', fg: '#2e9e3a', bg: '#e4f4e5', bd: '#a5d8aa', ic: SV('<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M10 7.5h4M10 16.5h4"/>') },
  front: { n: 'Фасады', fg: '#1f6fe0', bg: '#e3eefd', bd: '#a8c7f5', ic: SV('<rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M15.5 12v.01" stroke-width="3"/>') },
  hw: { n: 'Фурнитура', fg: '#e8650f', bg: '#fdeadb', bd: '#f6b98a', ic: SV('<path d="M14.5 5.5a4 4 0 0 0-5 5L4 16l4 4 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-.5-.5-2.5z"/>') },
  appliance: { n: 'Техника', fg: '#6b7f8c', bg: '#eef2f4', bd: '#c2ccd2', ic: SV('<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M8 6h.01M11 6h.01"/>') },
  fast: { n: 'Крепёж', fg: '#d32f2f', bg: '#fde7e7', bd: '#f3aaaa', ic: SV('<path d="M8 3h8l-1 3H9z"/><path d="M10 6v12l2 3 2-3V6M10 9l4-1M10 12l4-1M10 15l4-1"/>') },
};
const GORDER = ['carcass', 'unit', 'front', 'hw', 'appliance'];
const grpOf = (p) => p.cat === 'unit' ? 'unit' : p.cat === 'front' ? 'front' : p.cat === 'hw' ? 'hw' : p.cat === 'appliance' ? 'appliance' : 'carcass';
function unitKey(p) {
  if (p.u) return p.u;   // ящик найден по блоку «Ящик» (сквозная нумерация деталей модуля)
  if (!p.num || !p.mod || !p.num.startsWith(p.mod + '.')) return null;
  const a = p.num.split('.'), b = p.mod.split('.');
  return a.length > b.length + 1 ? a.slice(0, -1).join('.') : null;
}
const sz2 = (p) => (p.size || []).filter((x) => x).map((x) => fmt(x)).join('×');
const HW_SHORT = [
  [/^Направляющая LEGRABOX/i, 'Направляющая'],
  [/^Основание для кухонной опоры/i, 'Основание опоры'],
  [/^Опора регулируемая/i, 'Опора'],
  [/^Крепление клипсы к цоколю/i, 'Крепление клипсы цоколя'],
  [/^Клипса к пластиковой ножке/i, 'Клипса цоколя'],
  [/ответная планка/i, 'Планка петли'],
  [/^MODUL петля/i, 'Петля MODUL'],
  [/^ONYX.*петля/i, 'Петля ONYX'],
  [/петля для узких АЛЮМ/i, 'Петля CLIP алюм. рамка'],
  [/петля/i, 'Петля CLIP'],
  [/крепление фасада EXPANDO/i, 'EXPANDO'],
  [/^Пластиковая накладка для завесы/i, 'Накладка завесы 801'],
  [/^Завеса 801/i, 'Завеса 801'],
  [/AVENTOS HL top силовой/i, 'AVENTOS HL механизм'],
  [/AVENTOS HL top рычаг/i, 'AVENTOS HL рычаг'],
  [/AVENTOS HK-XS, силовой/i, 'AVENTOS HK-XS механизм'],
  [/AVENTOS HK-XS, крепление корпуса/i, 'AVENTOS HK-XS крепл. корпуса'],
  [/AVENTOS HK-XS, крепление фасада/i, 'AVENTOS HK-XS крепл. фасада'],
  [/^Крепление для деревянных фасадов AVENTOS/i, 'AVENTOS крепл. фасада'],
  [/AVENTOS HL top заглушка/i, 'AVENTOS HL заглушка'],
  [/AVENTOS HL top компенсатор/i, 'AVENTOS HL компенсатор'],
  [/AVENTOS HL top держатель/i, 'AVENTOS HL держатель'],
  [/LEGRABOX pure царга/i, 'Царга LEGRABOX'],
  [/LEGRABOX заглушка/i, 'Заглушка LEGRABOX'],
  [/^Ручка-поводок/i, 'Ручка-поводок LEGRABOX'],
  [/^Решётка вентиляционная/i, 'Решётка вентиляционная'],
];
function shortHw(p) {
  const n = (p.n || '').replace(/\s+/g, ' ').trim();
  if (/^Сборка\d*$/.test(n) || !n) return 'Без имени · ' + sz2(p);
  let head = null;
  for (const [re, t] of HW_SHORT) if (re.test(n)) { head = t; break; }
  if (!head) { head = n.split(/[,(]/)[0].trim(); if (head.length > 30) head = head.slice(0, 28) + '…'; }
  const ex = [];
  const m = (re) => { const r = n.match(re); return r ? r[0] : null; };
  const nd = m(/НД=\d+/i); if (nd && !/опор/i.test(head)) ex.push(nd.replace(/\s/g, '').replace('НД=', ''));
  const ang = m(/\d+°/); if (ang && /Петля/.test(head)) ex.push(ang);
  const hgt = m(/высота [A-ZА-Я]\b/); if (hgt) ex.push(hgt.replace('высота ', 'выс. '));
  const h = m(/[НH]\d+/); if (h && /^Опора|^Основание/.test(head)) ex.push(h);
  if (/внутренняя/i.test(n) && /Петля/.test(head)) ex.push('вкладная');
  if (/BLUMOTION/i.test(n) && /Петля/.test(head)) ex.push('BLUMOTION');
  const side = m(/(левая|правая)/i); if (side) ex.push(side.toLowerCase());
  return head + (ex.length ? ' · ' + ex.join(' · ') : '');
}
const hasMod = (nd) => !!nd.mod || nd.c.some(hasMod);
const GROUPS = new Map();
const MD = new Map();
function modData(nd) {
  if (MD.has(nd.k)) return MD.get(nd.k);
  const d = { carcass: [], unit: new Map(), front: [], hw: new Map(), appliance: [], fasts: allFasts(nd) };
  for (const pi of allPids(nd)) {
    const id = PIDS[pi], p = INFO.parts[id], g = grpOf(p);
    if (g === 'hw') { const k = shortHw(p); if (!d.hw.has(k)) d.hw.set(k, []); d.hw.get(k).push(id); }
    else if (g === 'unit') { const k = unitKey(p) || '?'; if (!d.unit.has(k)) d.unit.set(k, []); d.unit.get(k).push(id); }
    else d[g].push(id);
  }
  const byNum = (a, b) => String(INFO.parts[a].num || 'zz').localeCompare(String(INFO.parts[b].num || 'zz'), 'ru', { numeric: true });
  d.carcass.sort(byNum); d.front.sort(byNum);
  for (const [k, ids] of d.hw) GROUPS.set('g:' + nd.k + ':' + k, { ids, kind: 'hw', n: k, nd });
  for (const [k, ids] of d.unit) {
    ids.sort(byNum);
    const txt = ids.map((i) => INFO.parts[i].n + ' ' + INFO.parts[i].blk).join(' ');
    GROUPS.set('u:' + k, { ids, kind: 'unit', n: (/полик|ящ|legrabox|царг/i.test(txt) ? 'Ящик ' : 'Узел ') + k, nd });
  }
  const fc = new Map();
  d.fasts.forEach((i) => { const t = INFO.fasts[i].t; if (/^Отверстие/i.test(t)) return; const k = t.replace(/\s+/g, ' ').split(' ')[0]; fc.set(k, (fc.get(k) || 0) + 1); });
  d.fc = fc;
  GROUPS.set('f:' + nd.k, { kind: 'fast', n: nd.n, nd, f: d.fasts });
  MD.set(nd.k, d);
  return d;
}
const icon = (g, solid) => solid ? `<span class="gi" style="background:${GR[g].fg};color:#fff;border-color:${GR[g].fg}">${GR[g].ic}</span>`
  : `<span class="gi" style="background:${GR[g].bg};color:${GR[g].fg};border-color:${GR[g].bd}">${GR[g].ic}</span>`;
const ICON_ISO = '<svg viewBox="0 0 24 24"><path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><rect x="8.5" y="8.5" width="7" height="7" rx="1"/></svg>';
const isoOf = (key) => `<span class="isob${S.iso && S.isoKey === key ? ' on' : ''}" data-iso="${esc(key)}" title="Показать только этот блок">${ICON_ISO}<i>только</i></span>`;
const eyeOf = (attr, off) => `<span class="eye${off ? ' on' : ''}" ${attr} title="${off ? 'Скрыто — показать' : 'Скрыть'}">${off ? ICON_EYE_OFF : ICON_EYE}</span>`;
function partRow(id, g, selPart) {
  const p = INFO.parts[id], pi = PIDX.get(id);
  const sel = id === selPart && !S.selKey;
  return `<div class="row mr${sel ? ' sel' : ''}${S.hidden.has(pi) ? ' off' : ''}" data-p="${id}" style="--gc:${GR[g].fg};--gb:${GR[g].bg}">${icon(g)}` +
    (p.num ? `<b class="pn">${esc(p.num)}</b>` : '') + `<span class="nm" title="${esc(p.n)}">${esc(p.n)}</span><span class="sz">${sz2(p)}</span>${eyeOf(`data-eyep="${id}"`)}</div>`;
}
function grpRow(key, g, label, cnt, extra, isOpen) {
  const G = GROUPS.get(key);
  const ids = G.ids || [];
  const off = ids.length && ids.every((i) => S.hidden.has(PIDX.get(i)));
  return `<div class="row mr${S.selKey === key ? ' sel' : ''}${off ? ' off' : ''}${isOpen ? ' open' : ''}" data-g="${esc(key)}" style="--gc:${GR[g].fg};--gb:${GR[g].bg}">${icon(g, true)}` +
    `<span class="nm" title="${esc((G.ids && G.ids[0] && INFO.parts[G.ids[0]].n) || '')}">${label}</span>${cnt > 1 ? `<b class="cnt" style="background:${GR[g].fg}">×${cnt}</b>` : ''}${extra || ''}` +
    (ids.length ? isoOf(key) + eyeOf(`data-eyeg="${esc(key)}"`) : '') + `</div>`;
}
function modCard(nd, rows, label) {
  const d = modData(nd), isOpen = open.has(nd.k);
  const pids = allPids(nd);
  const off = pids.length && pids.every((pi) => S.hidden.has(pi));
  const sel = S.selNode === nd;
  const cnt = { carcass: d.carcass.length, unit: d.unit.size, front: d.front.length, hw: [...d.hw.values()].reduce((a, v) => a + v.length, 0), appliance: d.appliance.length };
  const chips = GORDER.filter((g) => cnt[g]).map((g) => `<span class="chip2" title="${GR[g].n}" style="background:${GR[g].fg};color:#fff;border-color:${GR[g].fg}">${GR[g].ic}${cnt[g]}</span>`).join('') +
    (d.fasts.length ? `<span class="chip2" title="Крепёж" style="background:${GR.fast.fg};color:#fff;border-color:${GR.fast.fg}">${GR.fast.ic}${d.fasts.length}</span>` : '');
  const b = boxOfPids(pids), v = new THREE.Vector3(); b.getSize(v);
  const done = S.done.has(nd.k);
  rows.push(`<div class="mc${sel || (ST.on && ST.order[ST.mi] === nd) ? ' sel' : ''}${isOpen ? ' open' : ''}${off ? ' off' : ''}${done ? ' done' : ''}">` +
    `<div class="mh row" data-n="${esc(nd.k)}"><span class="cr">${ICON_CR}</span>${label ? `<b class="mn">${esc(label)}</b>` : ''}` +
    `<span class="mt"><b>${esc(label ? nd.n.replace(/^[\d.]+\s+/, '') : nd.n)}</b><small>${pids.length ? fmt(v.x / mm) + ' × ' + fmt(v.y / mm) + ' × ' + fmt(v.z / mm) : ''}</small></span>` +
    `${pids.length ? isoOf(nd.k) : ''}${eyeOf(`data-eye="${esc(nd.k)}"`, off)}</div><div class="chips2">${chips}` +
    `${label ? `<span class="dn${done ? ' on' : ''}" data-done="${esc(nd.k)}" title="${done ? 'Снять отметку' : 'Отметить: модуль собран'}">${ICON_OK}${done ? 'Собран' : 'Собрать'}</span>` : ''}</div>`);
  if (isOpen) {
    const selPart = S.sel.size === 1 ? PIDS[[...S.sel][0]] : null;
    const sec = (g, n) => rows.push(`<div class="sec2" style="--gc:${GR[g].fg};--gb:${GR[g].bg}"><span class="sl">${GR[g].ic}${GR[g].n}</span>${n ? `<b>${n}</b>` : ''}</div>`);
    if (d.carcass.length) { sec('carcass', d.carcass.length); d.carcass.forEach((id) => rows.push(partRow(id, 'carcass', selPart))); }
    if (d.unit.size) {
      sec('unit', d.unit.size);
      for (const [k, ids] of d.unit) {
        const key = 'u:' + k, uo = open.has(key);
        rows.push(grpRow(key, 'unit', `<b class="pn">${esc(k)}</b>${esc(GROUPS.get(key).n.split(' ')[0])}`, 1, `<span class="sz">${ids.length} дет.</span>`, uo));
        if (uo) { rows.push('<div class="sub">'); ids.forEach((id) => rows.push(partRow(id, 'unit', selPart))); rows.push('</div>'); }
      }
    }
    if (d.front.length) { sec('front', d.front.length); d.front.forEach((id) => rows.push(partRow(id, 'front', selPart))); }
    if (d.hw.size) {
      sec('hw', cnt.hw);
      for (const [k, ids] of d.hw) {
        const key = 'g:' + nd.k + ':' + k;
        rows.push(ids.length === 1 ? partRow(ids[0], 'hw', selPart).replace(`<span class="nm" title="${esc(INFO.parts[ids[0]].n)}">${esc(INFO.parts[ids[0]].n)}</span>`, `<span class="nm" title="${esc(INFO.parts[ids[0]].n)}">${esc(k)}</span>`)
          : grpRow(key, 'hw', esc(k), ids.length));
      }
    }
    if (d.appliance.length) { sec('appliance', d.appliance.length); d.appliance.forEach((id) => rows.push(partRow(id, 'appliance', selPart))); }
    if (d.fasts.length) {
      sec('fast', d.fasts.length);
      const txt = [...d.fc].sort((a, c) => c[1] - a[1]).map(([t, c]) => `${esc(t.toLowerCase())} ${c}`).join(' · ') || 'отверстия';
      rows.push(grpRow('f:' + nd.k, 'fast', txt, 1));
    }
  }
  rows.push('</div>');
}
function modsUnder(nd) {   // модули-карточки внутри узла
  const out = [];
  const w = (n) => { if (n !== nd && !n.c.some(hasMod)) { if (n.mod) out.push(n); return; } n.c.filter(hasMod).forEach(w); };
  w(nd); return out;
}
function renderMont(body) {
  const rows = [];
  { const ms = modsUnder(ROOT), n = ms.filter((m) => S.done.has(m.k)).length;
    rows.push(`<div class="prog"><div class="pb"><i style="width:${ms.length ? n / ms.length * 100 : 0}%"></i></div><span>Собрано <b>${n}</b> из ${ms.length}</span></div>`); }
  const walk = (nd, lvl) => {
    if (nd !== ROOT && !nd.c.some(hasMod)) { modCard(nd, rows, nd.mod); return; }
    if (nd !== ROOT) {
      const isOpen = !S.closedW.has(nd.k);
      const pids = allPids(nd);
      const off = pids.length && pids.every((pi) => S.hidden.has(pi));
      rows.push(`<div class="row wh l${Math.min(lvl, 2)}${isOpen ? ' open' : ''}${S.selNode === nd ? ' sel' : ''}${off ? ' off' : ''}" data-w="${esc(nd.k)}"><span class="cr">${ICON_CR}</span>` +
        `${nd.mod ? `<b class="wn">${esc(nd.mod)}</b>` : ''}<span class="nm">${esc(nd.mod ? nd.n.replace(/^[\d.]+\s+/, '') : nd.n)}</span>${(() => { const ms = modsUnder(nd); const n = ms.filter((m) => S.done.has(m.k)).length; return ms.length ? `<span class="prg${n === ms.length ? ' all' : ''}" title="Собрано модулей">${n}/${ms.length}</span>` : `<span class="ct">${pids.length}</span>`; })()}${isoOf(nd.k)}${eyeOf(`data-eye="${esc(nd.k)}"`, off)}</div>`);
      if (!isOpen) return;
    }
    nd.c.filter(hasMod).forEach((c) => walk(c, lvl + 1));
    const loose = nd.c.filter((c) => !hasMod(c));
    loose.forEach((c) => modCard(c, rows, null));
    if (nd.p.length && nd !== ROOT) {
      const ps = { k: nd.k + '#own', n: 'Прочее · ' + nd.n, p: nd.p, c: [], f: [], parent: nd };
      modCard(ps, rows, null);
    }
  };
  walk(ROOT, -1);
  body.innerHTML = rows.join('');
  const s = body.querySelector('.row.sel');
  if (s && S.scrollTree) { s.scrollIntoView({ block: 'center' }); S.scrollTree = false; }
}
function renderLegend() {
  const el = $('#legend'); if (!el) return;
  el.innerHTML = [...GORDER, 'fast'].map((g) => {
    const off = g === 'fast' ? !S.fastOn : S.catOff.has(g);
    return `<button class="lg${off ? ' off' : ''}" data-lg="${g}" style="--gc:${GR[g].fg};--gb:${GR[g].bg};--gd:${GR[g].bd}">${GR[g].ic}${GR[g].n}</button>`;
  }).join('');
}
function renderSearch(body, q) {
  const res = [];
  const walk = (nd) => {
    if (nd !== ROOT && nd.n.toLowerCase().includes(q)) res.push(`<div class="row" data-n="${esc(nd.k)}"><span class="cr"></span><span class="nm"><b>${esc(nd.n)}</b></span></div>`);
    for (const id of nd.p) {
      const p = INFO.parts[id];
      const hay = (partLabel(id) + ' ' + (p.art || '') + ' ' + (p.mat || '') + ' ' + (p.mod || '')).toLowerCase();
      if (hay.includes(q)) res.push(`<div class="row" data-p="${id}"><span class="cr"></span><span class="nm" style="white-space:normal;line-height:1.25;padding:4px 0">${p.mod ? `<b>${esc(p.mod)}</b> · ` : ''}${esc(partLabel(id))}</span></div>`);
    }
    nd.c.forEach(walk);
  };
  walk(ROOT);
  body.innerHTML = res.slice(0, 200).join('') || '<div class="empty" style="margin-top:20px">Ничего не найдено</div>';
}
const nodeByKey = (k) => { let f = null; const w = (nd) => { if (nd.k === k) f = nd; else nd.c.forEach(w); }; w(ROOT); return f; };
$('.tree-body').addEventListener('click', (e) => {
  const dn = e.target.closest('[data-done]');
  if (dn) { e.stopPropagation(); toggleDone(dn.dataset.done); return; }
  const row = e.target.closest('.row'); if (!row) return;
  const isb = e.target.closest('[data-iso]');
  if (isb) { isoKey(isb.dataset.iso); return; }
  const eye = e.target.closest('.eye');
  if (eye) {
    const pids = eye.dataset.eyep ? [PIDX.get(eye.dataset.eyep)] : eye.dataset.eyeg ? GROUPS.get(eye.dataset.eyeg).ids.map((i) => PIDX.get(i))
      : allPids(nodeByKey(eye.dataset.eye) || { p: [], c: [] });
    const allOff = pids.every((pi) => S.hidden.has(pi));
    pids.forEach((pi) => allOff ? S.hidden.delete(pi) : S.hidden.add(pi));
    applyState(); renderTree(); return;
  }
  if (row.dataset.p) { selectPart(PIDX.get(row.dataset.p), true); closeTreeMobile(); return; }
  if (row.dataset.f) { selectFastGroup(nodeByKey(row.dataset.f)); return; }
  if (row.dataset.w) {
    const nd = nodeByKey(row.dataset.w);
    if (e.target.closest('.cr')) { S.closedW.has(nd.k) ? S.closedW.delete(nd.k) : S.closedW.add(nd.k); renderTree(); return; }
    S.closedW.delete(nd.k); selectNode(nd, true); return;
  }
  if (row.dataset.g) {
    const key = row.dataset.g, G = GROUPS.get(key);
    if (G.kind === 'unit' && (e.target.closest('.gi') || S.selKey === key)) { open.has(key) ? open.delete(key) : open.add(key); }
    if (G.kind === 'fast') selectFastGroup({ k: key, n: G.n, f: G.f, c: [] }, key);
    else selectGroup(key);
    closeTreeMobile(); return;
  }
  const nd = nodeByKey(row.dataset.n) || (row.dataset.n.endsWith('#own') ? { k: row.dataset.n, n: 'Прочее', p: nodeByKey(row.dataset.n.slice(0, -4)).p, c: [], f: [], parent: nodeByKey(row.dataset.n.slice(0, -4)) } : null);
  if (!nd) return;
  if (S.treeMode !== 'bazis' && e.target.closest('.cr')) { open.has(nd.k) ? open.delete(nd.k) : open.add(nd.k); renderTree(); return; }
  if (e.target.closest('.cr') && (nd.c.length || nd.p.length)) { open.has(nd.k) ? open.delete(nd.k) : open.add(nd.k); renderTree(); return; }
  open.add(nd.k);
  selectNode(nd, true);
  if ($('#q').value) { $('#q').value = ''; }
  renderTree();
});
$('#q').addEventListener('input', () => { renderTree(); if (innerWidth <= 900) $('#tree').classList.add('show'); });

function revealInTree(nd) { for (let n = nd; n; n = n.parent) { open.add(n.k); S.closedW.delete(n.k); } S.scrollTree = true; }
$('#legend').addEventListener('click', (e) => {
  const b = e.target.closest('[data-lg]'); if (!b) return;
  const g = b.dataset.lg;
  if (g === 'fast') { S.fastOn = !S.fastOn; applyState(); renderTree(); return; }
  const ids = Object.entries(INFO.parts).filter(([, p]) => grpOf(p) === g).map(([k]) => PIDX.get(k)).filter((x) => x !== undefined);
  if (S.catOff.has(g)) { S.catOff.delete(g); ids.forEach((pi) => S.hidden.delete(pi)); } else { S.catOff.add(g); ids.forEach((pi) => S.hidden.add(pi)); }
  applyState(); renderTree();
});
$('#tmode').addEventListener('click', (e) => {
  const b = e.target.closest('[data-m]'); if (!b) return;
  S.treeMode = b.dataset.m;
  document.querySelectorAll('#tmode [data-m]').forEach((x) => x.classList.toggle('on', x === b));
  renderTree();
});
function isoKey(k) {
  if (S.iso && S.isoKey === k) { S.iso = null; S.isoKey = null; applyState(); renderTree(); flyTo(boxOfPids([...S.sel])); return; }
  if (GROUPS.has(k)) selectGroup(k, false);
  else {
    const nd = nodeByKey(k) || (k.endsWith('#own') ? { k, n: 'Прочее', p: nodeByKey(k.slice(0, -4)).p, c: [], f: [], parent: nodeByKey(k.slice(0, -4)) } : null);
    if (!nd) return;
    selectNode(nd, false);
  }
  if (!S.sel.size) return;
  S.iso = new Set(S.sel); S.isoKey = k;
  applyState(); renderTree(); closeTreeMobile();
  flyTo(boxOfPids([...S.sel]));
}
function selectGroup(key, fly = true) {
  const G = GROUPS.get(key);
  clearSel();
  S.selKey = key;
  const pids = G.ids.map((i) => PIDX.get(i)).filter((x) => x !== undefined);
  pids.forEach((pi) => S.sel.add(pi));
  S.focus = new Set(pids);
  G.ids.forEach((i) => { const h = INFO.parts[i].host; if (h && PIDX.has(h)) S.focus.add(PIDX.get(h)); });
  for (let n = G.nd; n; n = n.parent) { open.add(n.k); S.closedW.delete(n.k); }
  S.scrollTree = true;
  showCard(G.kind === 'hw' ? cardHw(G.ids[0]) : cardBlock({ k: key, n: G.n, p: G.ids, c: [], f: [] }));
  crumbs(G.nd);
  applyState(); renderTree();
  if (fly && pids.length) flyTo(boxOfPids(pids));
}

// ---------------------------------------------------------------- выбор
function clearSel() { S.selKey = null; S.focus = null; S.sel = new Set(); S.selFast = new Set(); S.selNode = null; S.selFastNode = null; S.holesOf = null; S.holeRow = -1; }
function selectPart(pi, fly = false) {
  clearSel();
  S.sel.add(pi);
  const id = PIDS[pi];
  revealInTree(nodeOfPart.get(id));
  { const uk = unitKey(INFO.parts[id]); if (uk) open.add('u:' + uk); }
  const p = INFO.parts[id];
  S.focus = new Set([pi]);
  if (p.host && PIDX.has(p.host)) S.focus.add(PIDX.get(p.host));
  hwOnPart(id).forEach((h) => S.focus.add(PIDX.get(h)));
  showCard(p.cat === 'hw' || p.cat === 'appliance' ? cardHw(id) : cardPart(id));
  crumbs(nodeOfPart.get(id), id);
  applyState(); renderTree();
  if (p.screws && p.screws.length) {   // фурнитура на боковине: смотрим изнутри корпуса, чуть спереди
    const n = new THREE.Vector3(...p.screws[0].n), F = new THREE.Vector3(...INFO.front).setY(0).normalize();
    flyTo(boxOfPids([pi]), n.multiplyScalar(1).addScaledVector(F, 0.45).add(new THREE.Vector3(0, 0.25, 0)));
  } else if (fly) flyTo(boxOfPids([pi]));
}
function selectNode(nd, fly = false) {
  if (ST.on && nd.mod && ST.order.includes(nd)) { stepModule(ST.order.indexOf(nd), 0); return; }
  clearSel();
  const pids = allPids(nd);
  pids.forEach((pi) => S.sel.add(pi));
  S.selNode = nd;
  S.focus = new Set(pids);
  revealInTree(nd.parent || nd);
  if (nd.mod) open.add(nd.k);
  showCard(cardBlock(nd));
  crumbs(nd);
  applyState(); renderTree();
  if (fly && pids.length) flyTo(boxOfPids(pids));
}
function selectFast(fi, fly = false) {
  clearSel();
  S.selFast.add(fi);
  showCard(cardFast(fi));
  applyState(); renderTree();
  if (fly) { const o = new THREE.Vector3(...INFO.fasts[fi].o).multiplyScalar(mm); flyTo(new THREE.Box3().setFromCenterAndSize(o, new THREE.Vector3(0.25, 0.25, 0.25))); }
}
function selectFastGroup(nd, key) {
  clearSel();
  (nd.f || []).forEach((i) => S.selFast.add(i));
  S.selFastNode = nd;
  if (key) S.selKey = key;
  showCard(cardFastGroup(nd));
  applyState(); renderTree();
}
function boxOfPids(pids) {
  const b = new THREE.Box3();
  for (const pi of pids) { const bx = INFO.parts[PIDS[pi]].box; b.expandByPoint(new THREE.Vector3(bx[0], bx[1], bx[2]).multiplyScalar(mm)); b.expandByPoint(new THREE.Vector3(bx[3], bx[4], bx[5]).multiplyScalar(mm)); }
  return b;
}
function crumbs(nd, partId) {
  const out = [];
  for (let n = nd; n && n !== ROOT; n = n.parent) out.unshift(n);
  const el = $('#crumbs');
  el.innerHTML = out.map((n) => `<button data-k="${esc(n.k)}">${esc(n.n)}</button>`).join('') + (partId ? `<button>${esc(partLabel(partId))}</button>` : '');
  el.scrollLeft = el.scrollWidth;
}
$('#crumbs').addEventListener('click', (e) => { const b = e.target.closest('button[data-k]'); if (b) selectNode(nodeByKey(b.dataset.k), true); });

// ---------------------------------------------------------------- карточки
const showCard = (html) => {
  $('.info-body').innerHTML = html;
  $('.info-body').scrollTop = 0;
  if (innerWidth <= 900) { const i = $('#info'); if (!i.classList.contains('full')) i.classList.add('peek'); }
};
const sizeStr = (s) => (s || []).filter((x) => x).map(fmt).join(' × ');
const modLink = (p) => { const nd = p.mod && modNode.get(p.mod); return nd ? `<a data-mod="${esc(p.mod)}">${esc(nd.n)}</a>` : esc(p.blk || ''); };
const partChip = (id) => `<span class="chip" data-pid="${id}">${esc(partLabel(id))}</span>`;
function hwOnPart(id) { return Object.entries(INFO.parts).filter(([, p]) => p.host === id).map(([k]) => k); }

function cardPart(id) {
  const p = INFO.parts[id];
  const holes = p.holes || [];
  const groups = new Map();
  holes.forEach((h, k) => { const key = h.t; if (!groups.has(key)) groups.set(key, []); groups.get(key).push([h, k]); });
  let tbl = '';
  for (const [t, hs] of groups) {
    tbl += `<tr><th colspan="3" style="padding-top:10px">${esc(t)} — ${hs.length} шт.</th></tr>`;
    for (const [h, k] of hs) {
      tbl += `<tr data-hole="${k}" data-f="${h.f}"${h.bad ? ' style="color:#c0392b"' : ''}><td class="hd">Ø${fmt(h.d)}${h.h ? '×' + fmt(h.h) : ''}</td><td>${esc(h.pos)}<br><small style="color:#888">${esc(h.w)}</small></td>` +
        `<td>${h.with && h.with.length ? esc(h.with.join(', ')) : ''}</td></tr>`;
    }
  }
  const eg = new Map();
  for (const e of p.edges || []) { const k = e.side + '|' + (e.t || 0); if (!eg.has(k)) eg.set(k, { side: e.side, t: e.t, l: [] }); eg.get(k).l.push(e.len); }
  const edges = [...eg.values()].map((e) => `<span>${esc(e.side)} · ${e.t ? fmt(e.t) + ' мм' : 'без кромки'}</span><span style="color:#888">${e.l.sort((a, c) => c - a).map(fmt).join(' + ')} мм</span>`).join('');
  const hw = hwOnPart(id);
  const links = (p.links || []).filter((x) => INFO.parts[x]);
  return `<div class="k-kind">${esc((CAT[p.cat] || {}).name || 'Деталь')}</div>
  <div class="k-ttl">${p.num ? `<span class="k-num">${esc(p.num)}</span>` : ''}${esc(p.n)}</div>
  <div class="k-sub">${modLink(p)}</div>
  <div class="big">${sizeStr(p.size)} мм</div>
  <div class="kv"><span>Материал</span><span>${esc(p.mat || '—')}</span>${p.matArt ? `<span>Артикул</span><span>${esc(p.matArt)}</span>` : ''}</div>
  ${edges ? `<div class="sec"><h4>Кромка</h4><div class="edges">${edges}</div>${p.edges[0] ? `<small style="color:#888">${esc(p.edges[0].mat)}</small>` : ''}</div>` : ''}
  ${p.cuts && p.cuts.length ? `<div class="sec"><h4>Пазы</h4>${[...p.cuts.reduce((m, c) => m.set(c, (m.get(c) || 0) + 1), new Map())].map(([c, n]) => esc(c) + (n > 1 ? ` — ${n} шт.` : '')).join('<br>')}</div>` : ''}
  <div class="sec"><h4>Присадка — ${holes.length} отв.</h4>${holes.length ? `<table class="h"><tr><th>Ø×глуб.</th><th>Где</th><th>С чем</th></tr>${tbl}</table>` : '<span style="color:#888">Отверстий нет</span>'}</div>
  ${links.length ? `<div class="sec"><h4>Соединяется с</h4><div class="chips">${links.map(partChip).join('')}</div></div>` : ''}
  ${hw.length ? `<div class="sec"><h4>Фурнитура на детали</h4><div class="chips">${hw.map(partChip).join('')}</div></div>` : ''}
  <div class="acts">${p.dw ? '<button class="pr dwb" data-act="dw"><svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="1"/><circle cx="8" cy="10" r="1.3"/><circle cx="16" cy="10" r="1.3"/><path d="M3 22h18M3 21v2M21 21v2"/></svg>Чертёж детали</button>' : ''}<button${p.dw ? '' : ' class="pr"'} data-act="holes">Показать отверстия</button><button data-act="iso">Только эта деталь</button><button data-act="up">Весь блок</button></div>`;
}
function cardHw(id) {
  const p = INFO.parts[id];
  const host = p.host && INFO.parts[p.host];
  const same = Object.values(INFO.parts).filter((q) => q.n === p.n && q.mod === p.mod).length;
  return `<div class="k-kind">${esc((CAT[p.cat] || {}).name || 'Фурнитура')}</div>
  <div class="k-ttl">${esc(p.n)}</div>
  <div class="k-sub">${modLink(p)}${p.blk && p.blk !== p.n ? ' · ' + esc(p.blk) : ''}</div>
  <div class="kv">${p.art ? `<span>Артикул</span><span><b>${esc(p.art)}</b></span>` : ''}<span>Габарит</span><span>${sizeStr(p.size)} мм</span>
  <span>В блоке</span><span>${same} шт.</span></div>
  ${(() => {
    const rows = [];
    for (const [pid, q] of Object.entries(INFO.parts)) (q.holes || []).forEach((h, k) => { if (h.hw === id) rows.push([pid, h, k]); });
    if (!rows.length) return '';
    return `<div class="sec"><h4>Отверстия под неё — ${rows.length} шт. (сверлит Базис)</h4><table class="h"><tr><th>Ø×глуб.</th><th>Где</th></tr>${rows.map(([pid, h, k]) =>
      `<tr data-hp="${pid}" data-hk="${k}"><td class="hd">Ø${fmt(h.d)}×${fmt(h.h)}</td><td><b>${esc(partLabel(pid))}</b><br>${esc(h.pos)}<br><small style="color:#888">${esc(h.w)}</small></td></tr>`).join('')}</table></div>`;
  })()}
  ${host ? `<div class="sec"><h4>Установка</h4><div>На детали ${partChip(p.host)}</div><div style="margin-top:6px"><b>${esc(p.mount || '')}</b></div></div>` : ''}
  ${p.screws && p.screws.length ? `<div class="sec"><h4>Саморезы в направляющую — ${p.screws.length} шт.</h4><table class="h"><tr><th>от кромки</th><th>чем</th></tr>${p.screws.map((sc) => `<tr><td class="hd">${sc.d} мм</td><td>${sc.k.includes('B') ? '<span style="display:inline-block;width:10px;height:10px;border-radius:5px;background:#1f1d1a;margin-right:6px"></span>шуруп Ø4×15 или евровинт Ø6×14,5' : '<span style="display:inline-block;width:10px;height:10px;border-radius:5px;background:#00a3c4;margin-right:6px"></span>только шуруп Ø4×15'}${sc.k.includes('*') ? ' — по желанию' : ''}</td></tr>`).join('')}</table></div>` : ''}
  ${p.note ? `<div class="note">${p.note}</div>` : ''}
  <div class="acts"><button data-act="iso">Только это</button><button data-act="up">Весь блок</button></div>`;
}
function cardBlock(nd) {
  const pids = allPids(nd);
  const b = boxOfPids(pids);
  const sz = new THREE.Vector3(); b.getSize(sz);
  const parts = [], hw = new Map();
  for (const pi of pids) {
    const id = PIDS[pi], p = INFO.parts[id];
    if (p.cat === 'hw' || p.cat === 'appliance') { const k = p.n; if (!hw.has(k)) hw.set(k, []); hw.get(k).push(id); } else parts.push(id);
  }
  const fs = allFasts(nd), fc = new Map();
  fs.forEach((i) => { const t = INFO.fasts[i].t; fc.set(t, (fc.get(t) || 0) + 1); });
  parts.sort((a, c) => String(INFO.parts[a].num || 'zz').localeCompare(String(INFO.parts[c].num || 'zz'), 'ru', { numeric: true }));
  return `<div class="k-kind">Блок</div><div class="k-ttl">${esc(nd.n)}</div>
  <div class="big">${fmt(sz.x / mm)} × ${fmt(sz.y / mm)} × ${fmt(sz.z / mm)} мм</div><div class="k-sub">габарит по осям модели</div>
  <div class="sec"><h4>Детали — ${parts.length}</h4><table class="h">${parts.map((id) => `<tr data-pid="${id}"><td class="hd">${esc(INFO.parts[id].num || '')}</td><td>${esc(INFO.parts[id].n)}</td><td style="white-space:nowrap">${sizeStr(INFO.parts[id].size)}</td></tr>`).join('')}</table></div>
  ${hw.size ? `<div class="sec"><h4>Фурнитура</h4><table class="h">${[...hw].map(([n, ids]) => `<tr data-pid="${ids[0]}"><td class="hd">${ids.length}×</td><td>${esc(n)}${INFO.parts[ids[0]].art ? `<br><small style="color:#888">${esc(INFO.parts[ids[0]].art)}</small>` : ''}</td></tr>`).join('')}</table></div>` : ''}
  ${fc.size ? `<div class="sec"><h4>Крепёж</h4><table class="h">${[...fc].map(([n, c]) => `<tr><td class="hd">${c}×</td><td>${esc(n)}</td></tr>`).join('')}</table></div>` : ''}
  <div class="acts">${nd.mod ? `<button class="donebtn${S.done.has(nd.k) ? ' on' : ''}" data-act="done">${ICON_OK}${S.done.has(nd.k) ? 'Собран — снять отметку' : 'Модуль собран'}</button>` : ''}<button class="pr" data-act="iso">Только этот блок</button><button data-act="hide">Скрыть</button></div>`;
}
function cardFast(fi) {
  const f = INFO.fasts[fi];
  const ins = (f.in || []).filter((id) => INFO.parts[id]);
  const hs = [];
  for (const id of ins) (INFO.parts[id].holes || []).forEach((h) => { if (h.f === fi) hs.push([id, h]); });
  return `<div class="k-kind">Крепёж</div><div class="k-ttl">${esc(f.t)}</div>
  <div class="kv"><span>Длина</span><span>${fmt(f.l1 - f.l0)} мм</span></div>
  ${ins.length ? `<div class="sec"><h4>Соединяет</h4><div class="chips">${ins.map(partChip).join('')}</div></div>` : ''}
  ${hs.length ? `<div class="sec"><h4>Отверстия</h4><table class="h">${hs.map(([id, h]) => `<tr data-pid="${id}"><td class="hd">Ø${fmt(h.d)}${h.h ? '×' + fmt(h.h) : ''}</td><td>${esc(partLabel(id))}<br><small style="color:#888">${esc(h.w)} · ${esc(h.pos)}</small></td></tr>`).join('')}</table></div>` : ''}`;
}
function cardFastGroup(nd) {
  const fc = new Map();
  (nd.f || []).forEach((i) => { const t = INFO.fasts[i].t; fc.set(t, (fc.get(t) || 0) + 1); });
  return `<div class="k-kind">Крепёж блока</div><div class="k-ttl">${esc(nd.n)}</div>
  <table class="h">${[...fc].map(([n, c]) => `<tr><td class="hd">${c}×</td><td>${esc(n)}</td></tr>`).join('')}</table>
  <div class="note">Крепёж подсвечен на модели. Включите «Насквозь», чтобы видеть его внутри деталей.</div>`;
}
$('.info-body').addEventListener('click', (e) => {
  const t = e.target;
  const mod = t.closest('[data-mod]'); if (mod) { selectNode(modNode.get(mod.dataset.mod), true); return; }
  const hr = t.closest('tr[data-hole]');
  if (hr) {
    S.holeRow = +hr.dataset.hole; S.holesOf = [...S.sel][0]; S.selFast = +hr.dataset.f >= 0 ? new Set([+hr.dataset.f]) : new Set();
    if (!S.iso) S.iso = new Set([S.holesOf]);
    document.querySelectorAll('tr[data-hole]').forEach((r) => r.classList.toggle('on', r === hr));
    applyState(); return;
  }
  const hp = t.closest('tr[data-hp]');
  if (hp) {   // отверстие под фурнитуру: показать на детали
    const hw = [...S.sel][0], pi = PIDX.get(hp.dataset.hp), k = +hp.dataset.hk;
    selectPart(pi, false);
    S.holesOf = pi; S.holeRow = k; S.iso = new Set([pi, hw]); S.focus = new Set([pi, hw]);
    applyState();
    const h = INFO.parts[PIDS[pi]].holes[k];
    document.querySelectorAll('tr[data-hole]').forEach((r) => r.classList.toggle('on', +r.dataset.hole === k));
    const b = new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...h.p).multiplyScalar(mm), new THREE.Vector3(0.22, 0.22, 0.22));
    flyTo(b, h.dir ? new THREE.Vector3(...h.dir).negate().add(new THREE.Vector3(0, 0.2, 0)) : undefined);
    return;
  }
  const pc = t.closest('[data-pid]'); if (pc) { selectPart(PIDX.get(pc.dataset.pid), true); return; }
  const a = t.closest('[data-act]'); if (!a) return;
  const act = a.dataset.act;
  if (act === 'holes') {
    const pi = [...S.sel][0];
    S.holesOf = S.holesOf == null ? pi : null; S.holeRow = -1;
    a.textContent = S.holesOf == null ? 'Показать отверстия' : 'Скрыть отверстия';
    if (S.holesOf != null) S.iso = new Set([pi]); else S.iso = null;
    applyState();
    const hs = INFO.parts[PIDS[pi]].holes || [];
    const fh = hs.find((h) => h.w.includes('насквозь')) || hs.find((h) => h.w.startsWith('пласть'));
    const fd = fh && (fh.dir || (INFO.fasts[fh.f] && INFO.fasts[fh.f].x));
    flyTo(boxOfPids([pi]), S.holesOf != null && fd ? new THREE.Vector3(...fd).negate().add(new THREE.Vector3(0, 0.15, 0)) : undefined);
  } else if (act === 'dw') { openDrawing(PIDS[[...S.sel][0]]); } else if (act === 'done') { if (S.selNode) toggleDone(S.selNode.k); } else if (act === 'iso') { doIso(); } else if (act === 'up') { upLevel(); } else if (act === 'hide') { doHide(); }
});

// ---------------------------------------------------------------- инструменты
function doIso() {
  S.isoKey = null;
  if (S.iso) { S.iso = null; } else if (S.sel.size) { S.iso = new Set(S.sel); flyTo(boxOfPids([...S.sel])); } else { toast('Сначала выберите деталь или блок'); return; }
  applyState();
}
function doHide() {
  if (!S.sel.size) { toast('Сначала выберите, что скрыть'); return; }
  S.sel.forEach((pi) => S.hidden.add(pi));
  clearSel(); showCard('<div class="empty">Скрыто. «Всё» — вернуть.</div>'); applyState(); renderTree();
}
function upLevel() {
  const id = PIDS[[...S.sel][0]];
  const nd = S.selNode ? S.selNode.parent : nodeOfPart.get(id);
  if (nd && nd !== ROOT) selectNode(nd, true);
}
$('#t-iso').onclick = doIso;
$('#t-hide').onclick = doHide;
$('#t-xray').onclick = () => { S.xray = !S.xray; applyState(); };
$('#t-fast').onclick = () => { S.fastOn = !S.fastOn; applyState(); };
$('#t-all').onclick = () => { S.hidden.clear(); S.iso = null; S.isoKey = null; S.xray = false; S.holesOf = null; applyState(); renderTree(); flyTo(boxAll); };
const toast = (s) => { const t = $('#toast'); t.textContent = s; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 1800); };

// дерево и шторка на телефоне
$('#b-tree').onclick = () => $('#tree').classList.add('show');
$('#b-tree-x').onclick = () => $('#tree').classList.remove('show');
function closeTreeMobile() { if (innerWidth <= 900) $('#tree').classList.remove('show'); }
{
  const info = $('#info'), grip = $('.grip');
  let y0 = null;
  grip.addEventListener('pointerdown', (e) => { y0 = e.clientY; grip.setPointerCapture(e.pointerId); });
  grip.addEventListener('pointerup', (e) => {
    const dy = e.clientY - (y0 ?? e.clientY); y0 = null;
    if (Math.abs(dy) < 8) info.classList.toggle('full');
    else if (dy < 0) info.classList.add('full');
    else if (info.classList.contains('full')) info.classList.remove('full');
    else info.classList.remove('peek');
  });
}

// ---------------------------------------------------------------- камера
let fly = null;
function flyTo(box, dirIn) {
  if (box.isEmpty()) return;
  const c = new THREE.Vector3(), sz = new THREE.Vector3();
  box.getCenter(c); box.getSize(sz);
  const rad = Math.max(sz.length() / 2, 0.08);
  const dist = rad / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * (camera.aspect < 1 ? 1.25 / Math.max(camera.aspect, 0.5) : 1.05);
  const dir = (dirIn || camera.position.clone().sub(controls.target)).normalize();
  const p1 = c.clone().addScaledVector(dir, dist);
  const p0 = camera.position.clone(), t0 = controls.target.clone(), st = performance.now();
  const step = () => {
    if (fly !== step) return;            // новый перелёт отменяет старый
    const k = Math.min(1, (performance.now() - st) / 380), e = 1 - Math.pow(1 - k, 3);
    camera.position.lerpVectors(p0, p1, e); controls.target.lerpVectors(t0, c, e); controls.update();
    if (k < 1) requestAnimationFrame(step); else fly = null;
  };
  fly = step;
  requestAnimationFrame(step);
}
function setView(v, anim = true) {
  const F = new THREE.Vector3(...INFO.front).setY(0).normalize();
  const U = new THREE.Vector3(0, 1, 0), R = new THREE.Vector3().crossVectors(U, F);
  let d;
  if (v === 'front') d = F.clone();
  else if (v === 'side') d = R.clone();
  else if (v === 'top') d = U.clone().addScaledVector(F, 0.02);
  else d = F.clone().addScaledVector(R, 0.7).addScaledVector(U, 0.55);
  const box = S.sel.size ? boxOfPids([...S.sel]) : boxAll;
  if (!anim) { const c = box.getCenter(new THREE.Vector3()); controls.target.copy(c); camera.position.copy(c).addScaledVector(d.normalize(), 5); }
  flyTo(box, d.normalize());
}
document.querySelectorAll('.views button').forEach((b) => b.onclick = () => setView(b.dataset.v));

// ---------------------------------------------------------------- касания: выбор
const ray = new THREE.Raycaster();
let down = null, lastTap = 0;
canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
canvas.addEventListener('pointerup', (e) => {
  if (!down) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y), dt = performance.now() - down.t;
  down = null;
  if (moved > 7 || dt > 500) return;
  const now = performance.now();
  if (now - lastTap < 320) { lastTap = 0; if (S.sel.size) flyTo(boxOfPids([...S.sel])); else if (S.selFast.size) selectFast([...S.selFast][0], true); return; }
  lastTap = now;
  if (M.ruler) { rulerTap(e.clientX, e.clientY); return; }
  pick(e.clientX, e.clientY);
});
function hitAt(x, y) {
  const r = canvas.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2((x - r.left) / r.width * 2 - 1, -(y - r.top) / r.height * 2 + 1), camera);
  const objs = [];
  for (const L of Object.values(layers)) { if (L.solid.visible) objs.push(L.solid); if (L.sel.visible) objs.push(L.sel); }
  for (const im of fastMeshes) objs.push(im);
  const hits = ray.intersectObjects(objs, false);
  for (const h of hits) {
    if (h.object.isInstancedMesh) {
      const fi = h.object.userData.list[h.instanceId];
      const m = new THREE.Matrix4(); h.object.getMatrixAt(h.instanceId, m);
      if (m.elements[0] === 0 && m.elements[5] === 0) continue;
      return { fi };
    }
    const pi = h.object.geometry.attributes.pid.getX(h.face.a);
    return { pi, point: h.point };
  }
  return null;
}
function pick(x, y) {
  let h = hitAt(x, y);
  if (!h) for (const [dx, dy] of [[8, 0], [-8, 0], [0, 8], [0, -8], [12, 12], [-12, -12], [12, -12], [-12, 12]]) { h = hitAt(x + dx, y + dy); if (h) break; }
  if (!h) { clearSel(); $('.info-body').innerHTML = '<div class="empty">Нажмите на деталь, фурнитуру или блок.</div>'; $('#crumbs').innerHTML = ''; $('#info').classList.remove('peek', 'full'); applyState(); renderTree(); return; }
  if (h.fi !== undefined) { selectFast(h.fi); return; }
  // повторный тап по выбранной детали — на уровень выше (блок)
  if (S.sel.size === 1 && S.sel.has(h.pi) && !S.selNode) { upLevel(); return; }
  if (S.selNode && S.sel.has(h.pi)) {
    const nd = S.selNode, child = nd.c.find((c) => allPids(c).includes(h.pi));
    if (child && allPids(child).length < S.sel.size) { selectNode(child); return; }
    selectPart(h.pi); return;
  }
  selectPart(h.pi);
}

load().catch((e) => { console.error(e); $('#load small').textContent = 'Не удалось загрузить модель: ' + e.message; });


// ---------------------------------------------------------------- чертёж детали (для присадки на месте)
const DW = { id: null, tab: 'A' };
const SIDE_GEN = { 'верх': 'верхнего', 'низ': 'нижнего', 'перед': 'переднего', 'зад': 'заднего', 'право': 'правого', 'лево': 'левого' };
const GCOL = ['#e8650f', '#1f6fe0', '#2e9e3a', '#d32f2f', '#263238', '#00897b', '#8d6e63', '#c0ca33'];
const r05 = (x) => Math.round(x * 2) / 2;
function dwData(id) {
  const p = INFO.parts[id], d = p.dw, holes = p.holes || [];
  const groups = new Map();
  const HL = d.hl.map(([k, x, y, f, z]) => {
    const h = holes[k]; if (!h) return null;
    const what = h.hw && INFO.parts[h.hw] ? shortHw(INFO.parts[h.hw]) : /^Сборка\d+$/.test(h.t) ? 'держатель/царга LEGRABOX' : h.t.replace(/х/g, '×');
    const key = `${h.d}|${h.h}|${f === 't' ? 't' : ''}|${what}`;
    if (!groups.has(key)) groups.set(key, { key, d: h.d, h: h.h, thr: f === 't', what, bad: false, n: 0 });
    const g = groups.get(key); g.n++; if (h.bad) g.bad = true;
    if (!h.hw) (h.with || []).forEach((w) => { if (!/^Сборка/.test(w)) (g.to || (g.to = new Set())).add(w); });
    let e = null;
    if (f === 'e') { const dd = { l: x, r: d.W - x, b: y, t: d.H - y }; e = Object.keys(dd).reduce((a, c) => dd[c] < dd[a] ? c : a, 'l'); }
    return { k, x, y, f, z, e, h, g };
  }).filter(Boolean);
  [...groups.values()].forEach((g, i) => { g.L = String.fromCharCode(65 + i); g.c = GCOL[i % GCOL.length]; });
  return { p, d, HL, groups: [...groups.values()] };
}
function openDrawing(id) {
  DW.id = id;
  const { HL } = dwData(id);
  const ent = (q) => /вход с наружной/.test(q.h.w) ? 'B' : /вход с внутренней/.test(q.h.w) ? 'A' : null;
  const nA = HL.filter((q) => q.f === 'n' || (q.f === 't' && ent(q) !== 'B')).length, nB = HL.filter((q) => q.f === 'f' || (q.f === 't' && ent(q) !== 'A')).length, nE = HL.filter((q) => q.f === 'e').length;
  DW.tab = nA ? 'A' : nB ? 'B' : nE ? 'E' : 'A';
  $('#dw').classList.add('show');
  renderDrawing();
}
// умные координатные размеры: значения, уровни без наложений
function ordDims(vals, pos, minGap) {
  const u = [...new Set(vals.map(r05))].sort((a, b) => a - b);
  const out = [], lastAt = [];
  for (const v of u) {
    const s = pos(v);
    let lvl = 0;
    while (lastAt[lvl] !== undefined && Math.abs(s - lastAt[lvl]) < minGap && lvl < 5) lvl++;
    lastAt[lvl] = s; out.push({ v, s, lvl });
  }
  return out;
}
// размер со стрелками: от края (a) до центра отверстия (b) по оси, на уровне lv
const DFS = 13.5;                                   // размер цифр размеров
const tW = (v) => String(fmt(v)).length * DFS * 0.58 + 4;
// размерная линия: a — край (начало отсчёта), b — центр отверстия; place — куда ставить цифру
function dimLine(o, horiz, a, b, lv, val, narrow, place) {
  const A = Math.min(a, b), B = Math.max(a, b), len = B - A;
  const ar = (x, y, dir) => horiz ? `<path d="M${x} ${y}l${dir * 8} -3.2v6.4z" class="da"/>` : `<path d="M${x} ${y}l-3.2 ${dir * 8}h6.4z" class="da"/>`;
  const sh = len < 22;                     // короткий — стрелки снаружи
  const tw = tW(val);
  const P = place || dimPlace(a, b, val);
  const L0 = Math.min(sh ? A - 14 : A, P.t0 - 2), L1 = Math.max(sh ? B + 14 : B, P.t1 + 2);
  if (horiz) {
    o.push(`<path d="M${L0} ${lv}H${L1}" class="dd"/>` + ar(A, lv, sh ? -1 : 1) + ar(B, lv, sh ? 1 : -1));
    o.push(`<text x="${(P.t0 + P.t1) / 2}" y="${lv - 4}" class="dv" text-anchor="middle">${fmt(val)}</text>`);
  } else {
    o.push(`<path d="M${lv} ${L0}V${L1}" class="dd"/>` + ar(lv, A, sh ? -1 : 1) + ar(lv, B, sh ? 1 : -1));
    const ty = (P.t0 + P.t1) / 2;
    o.push(`<text x="${lv - 4}" y="${ty}" class="dv" text-anchor="middle" transform="rotate(-90 ${lv - 4} ${ty})">${fmt(val)}</text>`);
  }
}
// где стоит цифра: по центру линии, а если не влезает — за концом у отверстия (дальше от края)
function dimPlace(a, b, val) {
  const A = Math.min(a, b), B = Math.max(a, b), tw = tW(val);
  if (B - A >= tw + 18) return { t0: (A + B) / 2 - tw / 2, t1: (A + B) / 2 + tw / 2 };
  return b > a ? { t0: B + 16, t1: B + 16 + tw } : { t0: A - 16 - tw, t1: A - 16 };
}
// ряды: каждый размер — в первый ряд, где он ни с чем не пересекается
function packRows(items) {
  const rows = [];
  items.sort((p, q) => p.v - q.v).forEach((it) => {
    const s0 = Math.min(it.a, it.b, it.P.t0) - 8, s1 = Math.max(it.a, it.b, it.P.t1) + 8;
    let r = 0;
    while (rows[r] && rows[r].some(([u0, u1]) => s0 < u1 && u0 < s1)) r++;
    (rows[r] = rows[r] || []).push([s0, s1]); it.lv = r;
  });
  return rows.length;
}
// деталь всегда кладём длинной стороной горизонтально
function rotD(D) {
  const d = D.d;
  if (d.H <= d.W * 1.05) return D;
  const W = d.W, rs = { l: d.sides.b, r: d.sides.t, b: d.sides.r, t: d.sides.l };
  const segs = d.segs.map((sg) => { const p = []; for (let i = 0; i < sg.p.length; i += 2) p.push(sg.p[i + 1], W - sg.p[i]); return { ...sg, p }; });
  const HL = D.HL.map((q) => ({ ...q, x: q.y, y: W - q.x }));
  return { ...D, d: { ...d, W: d.H, H: d.W, segs, sides: rs }, HL };
}
function faceSvg(D0, side, narrow) {
  const D = rotD(D0);
  const { d, HL } = D, W = d.W, H = d.H;
  const mir = side === 'B';
  const sides = mir ? { ...d.sides, l: d.sides.r, r: d.sides.l } : d.sides;
  const X = (x) => mir ? W - x : x;
  const entry = (q) => /вход с наружной/.test(q.h.w) ? 'B' : /вход с внутренней/.test(q.h.w) ? 'A' : null;
  const hs = HL.filter((q) => (side === 'A' ? q.f === 'n' : q.f === 'f') || (q.f === 't' && (entry(q) || side) === side));
  // размеры от ближайшего угла: X — от ближнего бокового края, Y — от ближнего верха/низа
  const xg = { t: new Map(), b: new Map() }, yg = { l: new Map(), r: new Map() };
  for (const q of hs) {
    const xx = X(q.x), cx = xx <= W / 2 ? 'l' : 'r', cy = q.y <= H / 2 ? 'b' : 't';
    const dx = r05(cx === 'l' ? xx : W - xx), dy = r05(cy === 'b' ? q.y : H - q.y);
    const kx = cx + dx, ky = cy + dy;
    if (!xg[cy].has(kx)) xg[cy].set(kx, { from: cx, v: dx, hs: [] }); xg[cy].get(kx).hs.push(q);
    if (!yg[cx].has(ky)) yg[cx].set(ky, { from: cy, v: dy, hs: [] }); yg[cx].get(ky).hs.push(q);
  }
  const st = 22, VW = narrow ? 560 : 1100;
  let nT = 1, nB = 1, nL = 1, nR = 1, sc, ox, oy, VH;
  for (let it = 0; it < 3; it++) {           // масштаб зависит от числа рядов, ряды — от масштаба
    const padT = 26 + nT * st, padB = 84 + nB * st, padL = 84 + nL * st, padR = 26 + nR * st;
    const maxH = narrow ? 900 : 640;
    sc = Math.min((VW - padL - padR) / W, (maxH - padT - padB) / H);
    VH = Math.max(narrow ? 360 : 300, padT + padB + H * sc);
    ox = padL + ((VW - padL - padR) - W * sc) / 2; oy = padT + ((VH - padT - padB) - H * sc) / 2;
    const pack = (m, horiz) => packRows([...m.values()].map((g) => {
      const e = horiz ? (g.from === 'l' ? ox : ox + W * sc) : (g.from === 'b' ? oy + H * sc : oy);
      const h = horiz ? ox + (g.from === 'l' ? g.v : W - g.v) * sc : oy + (g.from === 'b' ? H - g.v : g.v) * sc;
      g.a = e; g.b = h; g.P = dimPlace(e, h, g.v); return g;
    }));
    const n = [pack(xg.t, true), pack(xg.b, true), pack(yg.l, false), pack(yg.r, false)];
    if (n[0] === nT && n[1] === nB && n[2] === nL && n[3] === nR) break;
    [nT, nB, nL, nR] = n.map((v) => Math.max(v, 0));
  }
  const px = (x) => ox + X(x) * sc, py = (y) => oy + (H - y) * sc;
  const x0 = ox, y0 = oy + H * sc, x1 = ox + W * sc;
  const o = [];
  const path = d.segs.map((sg) => { const pts = []; for (let i = 0; i < sg.p.length; i += 2) pts.push(`${px(sg.p[i]).toFixed(1)},${py(sg.p[i + 1]).toFixed(1)}`); return pts; });
  o.push(`<rect x="${ox}" y="${oy}" width="${W * sc}" height="${H * sc}" fill="#fbf9f5"/>`);
  d.segs.forEach((sg, i) => { if (sg.e) o.push(`<polyline points="${path[i].join(' ')}" fill="none" stroke="#2e9e3a" stroke-width="${sg.e >= 1.5 ? 9 : 6}" stroke-opacity=".28"/>`); });
  path.forEach((pts) => o.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="#1f1d1a" stroke-width="1.8" stroke-linejoin="round"/>`));
  // размеры X
  for (const cy of ['t', 'b']) for (const g of xg[cy].values()) {
    const lv = cy === 't' ? oy - 16 - g.lv * st : y0 + 16 + g.lv * st;
    const near = cy === 't' ? Math.min(...g.hs.map((q) => py(q.y))) : Math.max(...g.hs.map((q) => py(q.y)));
    o.push(`<path d="M${g.b} ${near + (cy === 't' ? -7 : 7)}V${lv + (cy === 't' ? -3 : 3)}" class="dl"/><path d="M${g.a} ${cy === 't' ? oy - 3 : y0 + 3}V${lv + (cy === 't' ? -3 : 3)}" class="dl"/>`);
    dimLine(o, true, g.a, g.b, lv, g.v, narrow, g.P);
  }
  // размеры Y
  for (const cx of ['l', 'r']) for (const g of yg[cx].values()) {
    const lv = cx === 'l' ? x0 - 16 - g.lv * st : x1 + 16 + g.lv * st;
    const near = cx === 'l' ? Math.min(...g.hs.map((q) => px(q.x))) : Math.max(...g.hs.map((q) => px(q.x)));
    o.push(`<path d="M${near + (cx === 'l' ? -7 : 7)} ${g.b}H${lv + (cx === 'l' ? -3 : 3)}" class="dl"/><path d="M${cx === 'l' ? x0 - 3 : x1 + 3} ${g.a}H${lv + (cx === 'l' ? -3 : 3)}" class="dl"/>`);
    dimLine(o, false, g.a, g.b, lv, g.v, narrow, g.P);
  }
  // отверстия
  const one = new Set(hs.map((q) => q.g)).size < 2;
  for (const q of hs) {
    const cx = px(q.x), cy = py(q.y), rr = Math.max(narrow ? 5.5 : 6, q.h.d / 2 * sc);
    const thr = q.f === 't';
    o.push(`<circle cx="${cx}" cy="${cy}" r="${rr}" fill="${q.g.c}"${thr ? ' stroke="#1f1d1a" stroke-width="2"' : ''}/>` + (thr ? `<circle cx="${cx}" cy="${cy}" r="2" fill="#fff"/>` : ''));
    if (one) continue;
    if (rr >= 9) o.push(`<text x="${cx}" y="${cy + 4}" class="dl2" text-anchor="middle">${q.g.L}</text>`);
    else o.push(`<text x="${cx + rr + 2}" y="${cy - rr + 1}" class="dl3" fill="${q.g.c}">${q.g.L}</text>`);
  }
  // габариты и стороны — снаружи размеров
  const gy = y0 + 22 + nB * st, gx = x0 - 22 - nL * st;
  o.push(`<path d="M${x0} ${y0 + 5}V${gy + 5}M${x1} ${y0 + 5}V${gy + 5}" class="dl"/>`); dimLine(o, true, x0, x1, gy, W, narrow);
  o.push(`<path d="M${x0 - 5} ${oy}H${gx - 5}M${x0 - 5} ${y0}H${gx - 5}" class="dl"/>`); dimLine(o, false, y0, oy, gx, H, narrow);
  o.push(`<text x="${(x0 + x1) / 2}" y="${gy + 30}" class="ds" text-anchor="middle">${sides.b}</text>`);
  o.push(`<text x="${gx - 30}" y="${(oy + y0) / 2}" class="ds" text-anchor="middle" transform="rotate(-90 ${gx - 30} ${(oy + y0) / 2})">${sides.l}</text>`);
  o.push(`<text x="${x1}" y="${gy + 30}" class="ds" text-anchor="end">${sides.r} →</text>`);
  o.push(`<text x="${gx - 18}" y="${oy - 6}" class="ds" text-anchor="middle">${sides.t} ↑</text>`);
  return { svg: `<svg viewBox="0 0 ${VW} ${VH.toFixed(0)}" xmlns="http://www.w3.org/2000/svg">${o.join('')}</svg>`, hs, sides };
}
function edgeSvg(D, narrow) {
  const { d, HL } = D, sd = d.sides;
  const es = ['t', 'b', 'l', 'r'].map((e) => ({ e, hs: HL.filter((q) => q.f === 'e' && q.e === e) })).filter((x) => x.hs.length);
  const VW = narrow ? 560 : 1200, padL = narrow ? 40 : 70, padR = narrow ? 40 : 70;
  const T = d.T, kT = (narrow ? 44 : 56) / T;
  const out = [];
  for (const { e, hs } of es) {
    const len = e === 'l' || e === 'r' ? d.H : d.W;
    const along = (q) => e === 'l' || e === 'r' ? q.y : q.x;
    const fromS = e === 'l' || e === 'r' ? sd.b : sd.l, toS = e === 'l' || e === 'r' ? sd.t : sd.r;
    const nl0 = (() => { const a = new Set(), c = new Set(); hs.forEach((q) => { const v = along(q); (v <= len / 2 ? a : c).add(r05(v <= len / 2 ? v : len - v)); }); return (len * Math.min((VW - padL - padR) / len, narrow ? 1.8 : 2.5) < 360) ? a.size + c.size : Math.max(a.size, c.size); })();
    const sc = Math.min((VW - padL - padR) / len, narrow ? 1.8 : 2.5), th = T * kT, oy = 64 + nl0 * 22, ox = padL;
    const o = [];
    o.push(`<rect x="${ox}" y="${oy}" width="${len * sc}" height="${th}" fill="#fbf9f5" stroke="#1f1d1a" stroke-width="2.2"/>`);
    o.push(`<text x="${ox}" y="18" class="ds">торец «${sd[e]}» · смотрим на торец</text>`);
    o.push(`<text x="${ox - 8}" y="${oy + 12}" class="dn" text-anchor="end">А</text><text x="${ox - 8}" y="${oy + th}" class="dn" text-anchor="end">Б</text>`);
    const L = new Map(), R = new Map();
    for (const q of hs) { const v = along(q), fl = v <= len / 2, dv = r05(fl ? v : len - v), m = fl ? L : R; if (!m.has(dv)) m.set(dv, { v: dv, fl }); }
    const shortE = len * sc < 360;
    [L, R].forEach((m, j) => [...m.values()].sort((p, q) => p.v - q.v).forEach((g, i) => { g.lv = i + (shortE && j === 1 ? L.size : 0); }));
    for (const g of [...L.values(), ...R.values()]) {
      const lv = oy - 16 - g.lv * 22, hx = ox + (g.fl ? g.v : len - g.v) * sc, ex = g.fl ? ox : ox + len * sc;
      o.push(`<path d="M${hx} ${oy - 2}V${lv - 4}M${ex} ${oy - 2}V${lv - 4}" class="dl"/>`);
      dimLine(o, true, ex, hx, lv, g.v, narrow);
    }
    const nlv = Math.max(L.size, R.size);
    const zs = [...new Set(hs.map((q) => r05(q.z)))];
    for (const q of hs) {
      const cx = ox + along(q) * sc, cy = oy + q.z * kT, rr = Math.min(th / 2 - 2, Math.max(6, q.h.d / 2 * kT));
      o.push(`<circle cx="${cx}" cy="${cy}" r="${rr}" fill="${q.g.c}"/><text x="${cx}" y="${cy + 4.5}" class="dl2" text-anchor="middle">${rr >= 8 ? q.g.L : ''}</text>`);
    }
    const zt = zs.map((z) => `${fmt(z)} от стороны А`).join(', ');
    o.push(`<path d="M${ox} ${oy + th + 14}V${oy + th + 30}M${ox + len * sc} ${oy + th + 14}V${oy + th + 30}M${ox} ${oy + th + 24}H${ox + len * sc}" class="dd"/>`);
    o.push(`<text x="${ox + len * sc / 2}" y="${oy + th + 20}" class="dv" text-anchor="middle">${fmt(len)}</text>`);
    o.push(`<text x="${ox}" y="${oy + th + 50}" class="dn">слева — край «${fromS}», справа — «${toS}» · по толщине: ${zt}</text>`);
    out.push(`<svg viewBox="0 0 ${VW} ${oy + th + 62}" xmlns="http://www.w3.org/2000/svg">${o.join('')}</svg>`);
  }
  return out.join('');
}
function renderDrawing() {
  const D = dwData(DW.id), { p, d, HL, groups } = D;
  const narrow = innerWidth < 700;
  const ent = (q) => /вход с наружной/.test(q.h.w) ? 'B' : /вход с внутренней/.test(q.h.w) ? 'A' : null;
  const nA = HL.filter((q) => q.f === 'n' || (q.f === 't' && ent(q) !== 'B')).length, nB = HL.filter((q) => q.f === 'f' || (q.f === 't' && ent(q) !== 'A')).length, nE = HL.filter((q) => q.f === 'e').length;
  let body = '', hs = [], sides = d.sides, howto = '';
  if (DW.tab === 'E') {
    body = edgeSvg(D, narrow) || '<div class="empty">В торцы не сверлим</div>';
    hs = HL.filter((q) => q.f === 'e');
    howto = 'Сверлить в торец. Каждый размер — от ближайшего угла (стрелки показывают, откуда мерить) до центра отверстия.';
  } else {
    const r = faceSvg(D, DW.tab, narrow); body = r.svg; hs = r.hs; sides = r.sides;
    howto = `<b>Положить деталь стороной ${DW.tab} вверх</b> (${DW.tab === 'A' ? 'та, что смотрит внутрь корпуса' : 'наружная'}), край «${sides.b}» — внизу, «${sides.l}» — слева. ` +
      `Каждый размер — от ближайшего угла до центра отверстия: стрелки показывают, от какого края мерить.`;
  }
  const gl = groups.filter((g) => hs.some((q) => q.g === g)).map((g) => {
    const n = hs.filter((q) => q.g === g).length;
    return `<div class="dg"><span class="dgl" style="background:${g.c}">${g.L}</span><b>Ø${fmt(g.d)}${g.thr ? ' насквозь — сверлить с этой стороны' : g.h ? ' × ' + fmt(g.h) + ' мм' : ''}</b><span>${esc(g.what)}${g.to && g.to.size ? ` <small>→ ${esc([...g.to].join(', '))}</small>` : ''}</span><em>${n} шт.</em></div>`;
  }).join('');
  const tab = (t, nm, n) => `<button data-tab="${t}" class="${DW.tab === t ? 'on' : ''}${n ? '' : ' nil'}">${nm}<b>${n}</b></button>`;
  $('#dw .dw-body').innerHTML = `
    <div class="dw-head">
      <div><div class="k-kind">Чертёж детали для присадки</div>
      <div class="k-ttl">${p.num ? `<span class="k-num">${esc(p.num)}</span>` : ''}${esc(p.n)} <span class="dwsz">${sizeStr(p.size)} мм</span></div>
      <div class="dwsub">${p.mod ? 'Модуль ' + esc(p.mod) + ' · ' : ''}${esc(p.mat || '')}</div></div>
      <div class="dw-btns"><button data-dw="print">Печать</button><button data-dw="x" class="x">×</button></div>
    </div>
    <div class="dw-tabs">${tab('A', 'Сторона А · изнутри', nA)}${tab('B', 'Сторона Б · снаружи', nB)}${tab('E', 'Торцы', nE)}</div>
    <div class="dw-how">${howto}</div>
    <div class="dw-grp">${gl}</div>
    <div class="dw-svg">${body}</div>
    <div class="dw-leg"><span><i class="lg-k"></i>кромка</span><span><i class="lg-t"></i>насквозь</span><span>размеры — до центра отверстия, мм</span></div>`;
}
$('#dw').addEventListener('click', (e) => {
  const b = e.target.closest('[data-dw],[data-tab]');
  if (e.target.id === 'dw' || (b && b.dataset.dw === 'x')) { $('#dw').classList.remove('show'); return; }
  if (!b) return;
  if (b.dataset.tab) { DW.tab = b.dataset.tab; renderDrawing(); }
  if (b.dataset.dw === 'print') window.print();
});
addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#dw').classList.remove('show'); });

$('#isobar').addEventListener('click', (e) => { if (e.target.closest('[data-isoall]')) { S.iso = null; S.isoKey = null; applyState(); renderTree(); } });

// ---------------------------------------------------------------- шина верхних шкафов и рулетка
// Стены в модели не построены: стена = плоскость, к которой прижаты модули этой стены;
// края — плоскость соседней стены (угол) или крайний модуль.
const M = { lines: [], dots: [], rail: false, wall: 0, tier: 0, ruler: false, pts: [], off: +(localStorage.getItem('montazh-rail-off') || 58), items: [] };
let WALLS = null;
const mmBox = (b) => ({ x0: b.min.x / mm, x1: b.max.x / mm, y0: b.min.y / mm, y1: b.max.y / mm, z0: b.min.z / mm, z1: b.max.z / mm });
const med = (a) => { const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
function wallsInfo() {
  if (WALLS) return WALLS;
  const G = mmBox(boxAll);
  WALLS = [];
  for (const w of ROOT.c) {
    const ms = modsUnder(w).map((m) => ({ m, b: mmBox(boxOfPids(allPids(m))) })).filter((q) => isFinite(q.b.x0));
    if (ms.length < 2) continue;
    const dx = Math.abs(med(ms.map((q) => q.b.x0)) - G.x0), dz = Math.abs(med(ms.map((q) => q.b.z0)) - G.z0);
    const ax = dz <= dx ? 'z' : 'x', run = ax === 'z' ? 'x' : 'z';
    const plane = med(ms.map((q) => q.b[ax + '0']));
    // смотрим на стену из комнаты: вперёд = −ось глубины; вправо = вперёд × вверх
    const f = new THREE.Vector3(ax === 'x' ? -1 : 0, 0, ax === 'z' ? -1 : 0), rt = f.clone().cross(new THREE.Vector3(0, 1, 0));
    const rs = Math.sign(run === 'x' ? rt.x : rt.z);   // +1: «право» в сторону роста координаты
    WALLS.push({ w, ms, ax, run, plane, rs, e0: Math.min(...ms.map((q) => q.b[run + '0'])), e1: Math.max(...ms.map((q) => q.b[run + '1'])) });
  }
  for (const W of WALLS) for (const O of WALLS) if (O !== W && O.ax === W.run) {
    if (Math.abs(O.plane - W.e0) < 150) W.e0 = O.plane;
    if (Math.abs(O.plane - W.e1) < 150) W.e1 = O.plane;
  }
  const R = INFO.room;   // помещение из модели: стены и пол
  if (R) {
    const rb = { x0: R[0], y0: R[1], z0: R[2], x1: R[3], y1: R[4], z1: R[5] };
    for (const W of WALLS) {
      W.plane = Math.abs(W.plane - rb[W.ax + '0']) <= Math.abs(W.plane - rb[W.ax + '1']) ? rb[W.ax + '0'] : rb[W.ax + '1'];
      W.e0 = rb[W.run + '0']; W.e1 = rb[W.run + '1']; W.room = true;
    }
    M.floor = rb.y0;
  }
  // концы стены: угол с другой стеной или свободный край
  const letter = (W) => ((W.w.n || W.w.name || '').match(/\(([А-ЯA-Z])\)/) || [, ''])[1];
  for (const W of WALLS) {
    W.L = letter(W);
    for (const k of ['e0', 'e1']) { const O = WALLS.find((o) => o !== W && o.ax === W.run && Math.abs(o.plane - W[k]) < 2); W[k + 'w'] = O ? letter(O) || '?' : null; }
  }
  // шина: «Планка для завес» (или «шина») из модели, по ряду высот
  for (const W of WALLS) W.rails = [];
  for (const [id, p] of Object.entries(INFO.parts)) {
    if (!/планка для завес|шина/i.test((p.blk || '') + ' ' + p.n) || !p.box) continue;
    const b = { x0: p.box[0], y0: p.box[1], z0: p.box[2], x1: p.box[3], y1: p.box[4], z1: p.box[5] };
    let best = null, bd = 1e9;
    for (const W of WALLS) { const dd = Math.min(Math.abs(b[W.ax + '0'] - W.plane), Math.abs(b[W.ax + '1'] - W.plane)); if (b[W.ax + '1'] - b[W.ax + '0'] < 40 && dd < bd) { bd = dd; best = W; } }
    if (best && bd < 60) best.rails.push({ id, b, mod: p.mod });
  }
  return WALLS;
}
// от левой и правой «стены» до координаты c вдоль стены
function fromWalls(W, c0, c1) {
  const L = W.rs > 0 ? c0 - W.e0 : W.e1 - c1, R = W.rs > 0 ? W.e1 - c1 : c0 - W.e0;
  return { L: Math.round(L), R: Math.round(R) };
}
function railTiers(W) {
  if (W.rails && W.rails.length) {      // по реальным планкам из модели
    const T = new Map();
    for (const r of W.rails) { const y = (r.b.y0 + r.b.y1) / 2, k = Math.round(y / 5) * 5; if (!T.has(k)) T.set(k, []); T.get(k).push(r); }
    return [...T].sort((a, b) => a[0] - b[0]).map(([k, rs]) => {
      const y = rs.reduce((a, r) => a + (r.b.y0 + r.b.y1) / 2, 0) / rs.length;
      const pieces = rs.map((r) => [r.b[W.run + '0'], r.b[W.run + '1']]).sort((a, b) => a[0] - b[0]);
      // навесные шкафы этого ряда: висят (низ выше 1000), верх чуть выше шины и над кусками шины
      // шкафы ряда. Верх шкафа = крыша корпуса над шиной (max верх деталей корпуса в пределах 150 мм над шиной).
      // Свой шкаф — тот, в который входит планка; соседи — висящие шкафы того же верха над длинной планкой.
      const i0 = W.run === 'x' ? 0 : 2;
      const info = (q) => { const cb = carcOf(q.m), near = cb.map((b) => b[4]).filter((v) => v >= y && v <= y + 150); if (!near.length) return null;
        const top = Math.max(...near), body = cb.filter((b) => b[4] <= top + 1);
        return { q, top, y0: Math.min(...body.map((b) => b[1])), r0: Math.min(...body.map((b) => b[i0])), r1: Math.max(...body.map((b) => b[i0 + 3])) }; };
      const own = new Set(rs.map((r) => r.mod));
      const mine = W.ms.filter((q) => own.has(q.m.mod)).map(info).filter(Boolean);
      const T0 = mine.length ? Math.max(...mine.map((u) => u.top)) : null;
      const ups = mine.slice();
      if (T0 != null) for (const q of W.ms) if (!own.has(q.m.mod)) { const u = info(q);
        if (u && Math.abs(u.top - T0) < 2 && u.y0 > T0 - 1300 && pieces.some(([a, b]) => b > u.r0 + 1 && a < u.r1 - 1)) ups.push(u); }
      let c0 = pieces[0][0], c1 = Math.max(...pieces.map((p) => p[1]));
      const stub = pieces.every(([a, b]) => b - a < 200) && ups.length > 0;   // в модели только кусочки под навесами
      if (stub) { c0 = Math.min(...ups.map((u) => u.r0)); c1 = Math.max(...ups.map((u) => u.r1)); }
      return { real: true, y, yt: Math.max(...rs.map((r) => r.b.y1)), yb: Math.min(...rs.map((r) => r.b.y0)), stub,
        top: ups.length ? Math.max(...ups.map((u) => u.top)) : null, top2: ups.length ? Math.min(...ups.map((u) => u.top)) : null,
        y0: ups.length ? Math.min(...ups.map((u) => u.y0)) : null, c0, c1, pieces, qs: ups.map((u) => u.q) };
    });
  }
  return railTiersCab(W);
}
const CARC = new Map();
function carcOf(nd) {   // габариты деталей корпуса модуля (без фурнитуры, фасадов, техники)
  if (!CARC.has(nd)) CARC.set(nd, allPids(nd).map((pi) => INFO.parts[PIDS[pi]]).filter((p) => p.box && (p.cat === 'carcass' || p.cat === 'back')).map((p) => p.box));
  return CARC.get(nd);
}
function railTiersCab(W) {      // ряды верхних шкафов: группы по высоте верха
  const ups = W.ms.filter((q) => q.b.y0 > 1200 && q.b.y1 - q.b.y0 > 200);
  const T = new Map();
  for (const q of ups) { const k = Math.round(q.b.y1 / 10) * 10; if (!T.has(k)) T.set(k, []); T.get(k).push(q); }
  return [...T].sort((a, b) => a[0] - b[0]).map(([top, qs]) => ({ top, y0: Math.min(...qs.map((q) => q.b.y0)), c0: Math.min(...qs.map((q) => q.b[W.run + '0'])), c1: Math.max(...qs.map((q) => q.b[W.run + '1'])), qs }));
}
const measGroup = new THREE.Group(); scene.add(measGroup);
function wpt(W, c, y, d = 0) { // точка на стене W: координата вдоль, высота, отступ от стены
  const v = new THREE.Vector3(); v[W.run] = c; v.y = y; v[W.ax] = W.plane + d; return v.multiplyScalar(mm);
}
function addTag(P, html, cls = '') { const el = document.createElement('div'); el.className = 'mtag ' + cls; el.innerHTML = html; $('#meas').appendChild(el); M.items.push({ el, P }); return el; }
// линии и точки рисуем поверх модели в экранных координатах — всегда видны и одинаковой толщины
const hex = (c) => '#' + c.toString(16).padStart(6, '0');
function bar(A, B, color, r = 3) { M.lines.push({ A, B, c: hex(color), w: r >= 5 ? 5 : r >= 2.5 ? 3 : 1.6 }); }
function dot(P, color, r = 7) { M.dots.push({ P, c: hex(color) }); }
function drawMeas() {
  measGroup.clear(); $('#meas').innerHTML = '<svg id="msvg"></svg>'; M.items = []; M.lines = []; M.dots = [];
  if (M.rail) for (const W of wallsInfo().filter((_, i) => i === M.wall)) for (const t of railTiers(W).filter((_, i) => i === M.tier)) {
    // правило: центр шины на 58 мм ниже крыши шкафа (шина 36,5 мм); без шкафа над шиной — по планке из модели
    const y = t.top != null ? t.top - 58 : t.real ? t.y : t.top - M.off, d = 4;
    const A = wpt(W, t.c0, y, d), B = wpt(W, t.c1, y, d);
    if (t.pieces && !t.stub) t.pieces.forEach(([a, b]) => bar(wpt(W, a, y, d), wpt(W, b, y, d), 0xe8650f, 6));
    else { bar(A, B, 0xe8650f, 6); if (t.pieces) t.pieces.forEach(([a, b]) => dot(wpt(W, (a + b) / 2, y, d), 0x263238, 9)); }
    // высота от пола — вертикальная линия у левого края шины
    const cL = W.rs > 0 ? t.c0 : t.c1, cR = W.rs > 0 ? t.c1 : t.c0;
    const F = wpt(W, cL + (W.rs > 0 ? 60 : -60), 0, d), Fy = wpt(W, cL + (W.rs > 0 ? 60 : -60), y, d);
    bar(F, Fy, 0x263238, 1.6);
    const fw = fromWalls(W, t.c0, t.c1);
    const fl = M.floor || 0, h5 = (v) => { const r = Math.round(v * 2) / 2; return Number.isInteger(r) ? fmt(r) : fmt(Math.floor(r)) + ',5'; };
    addTag(F.clone().lerp(Fy, 0.5), `<b>${h5(y - fl)}</b><small>от пола до центра шины</small>`, 'h');
    const tb = ` · верх ${fmt(Math.round(y + 18.25 - fl))} · низ ${fmt(Math.round(y - 18.25 - fl))}`;
    addTag(A.clone().lerp(B, 0.5), `Шина · центр <b>${h5(y - fl)}</b> от пола${tb} · ${t.stub ? 'по ширине шкафов ' : !t.pieces || t.pieces.length < 2 ? 'длина ' : t.pieces.length + ' куска, '}${fmt(Math.round(t.c1 - t.c0))} мм` + (t.top ? ` · верх шкафов ${h5(t.top - fl)} (центр шины на ${h5(t.top - y)} ниже)` : ''), 'rail');
    if (t.stub) addTag(wpt(W, (t.c0 + t.c1) / 2, y - 120, d), `в модели планка только под навесами: ${t.pieces.map(([a, b]) => fmt(Math.round(b - a))).join(' + ')} мм`, 'lo');
    else if (t.pieces && t.pieces.length > 1) t.pieces.forEach(([a, b]) => addTag(wpt(W, (a + b) / 2, y, d), `${fmt(Math.round(b - a))}`, 'pc'));
    // от стен — горизонтальные линии на высоте шины
    const WL = wpt(W, W.rs > 0 ? W.e0 : W.e1, y, d), WR = wpt(W, W.rs > 0 ? W.e1 : W.e0, y, d);
    const endTxt = (k, side) => { const o = W[k + 'w']; return o ? `от стены ${o} (угол)` : W.room ? `от ${side} края стены ${W.L}` : `от ${side} стены`; };
    const kL = W.rs > 0 ? 'e0' : 'e1', kR = W.rs > 0 ? 'e1' : 'e0';
    if (fw.L > 0) { bar(WL, wpt(W, cL, y, d), 0x263238, 1.6); addTag(WL.clone().lerp(wpt(W, cL, y, d), 0.5), `← <b>${fmt(fw.L)}</b> ${endTxt(kL, 'левого')}`, 'w'); }
    else addTag(wpt(W, cL, y, d), `${endTxt(kL, 'левого')} <b>${fmt(fw.L)}</b>`, 'w');
    if (fw.R > 0) { bar(wpt(W, cR, y, d), WR, 0x263238, 1.6); addTag(wpt(W, cR, y, d).lerp(WR, 0.5), `<b>${fmt(fw.R)}</b> ${endTxt(kR, 'правого')} →`, 'w'); }
    else addTag(wpt(W, cR, y, d), `${endTxt(kR, 'правого')} <b>${fmt(fw.R)}</b>`, 'w');
    if (t.y0 != null) addTag(wpt(W, W.rs > 0 ? t.c0 + (t.c1 - t.c0) * 0.72 : t.c1 - (t.c1 - t.c0) * 0.72, t.y0, d), `низ шкафов <b>${fmt(Math.round(t.y0 - (M.floor || 0)))}</b> от пола`, 'lo');
  }
  // рулетка
  const P = M.pts;
  P.forEach((p) => dot(p.v, 0x00b2d6, 14));
  P.forEach((p, i) => { if (i % 2 === 0 || true) addTag(p.v, `от пола <b>${fmt(Math.round(p.v.y / mm - (M.floor || 0)))}</b>`, 'pt'); });
  for (let i = 0; i + 1 < P.length; i += 2) {
    const a = P[i].v, b = P[i + 1].v, d = b.clone().sub(a).divideScalar(mm);
    bar(a, b, 0x00b2d6, 2.5);
    const hz = Math.hypot(d.x, d.z);
    addTag(a.clone().lerp(b, 0.5), `<b>${fmt(Math.round(d.length()))}</b> мм<small>↕ ${fmt(Math.round(Math.abs(d.y)))} · ↔ ${fmt(Math.round(hz))}</small>`, 'rl');
  }
  requestRender();
}
function placeMeas() {
  if (!M.items.length) return;
  const r = canvas.getBoundingClientRect(), v = new THREE.Vector3();
  const sp = (P) => { v.copy(P).project(camera); return [((v.x + 1) / 2 * r.width).toFixed(1), ((1 - v.y) / 2 * r.height).toFixed(1)]; };
  $('#msvg').innerHTML = M.lines.map((l) => { const [x1, y1] = sp(l.A), [x2, y2] = sp(l.B); return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#fff" stroke-width="${l.w + 3}" stroke-linecap="round"/><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${l.c}" stroke-width="${l.w}" stroke-linecap="round"/>`; }).join('') +
    M.dots.map((d) => { const [x, y] = sp(d.P); return `<circle cx="${x}" cy="${y}" r="6" fill="${d.c}" stroke="#fff" stroke-width="2.5"/>`; }).join('');
  for (const { el, P } of M.items) {
    v.copy(P).project(camera);
    el.style.display = v.z < 1 ? '' : 'none';
    el.style.left = ((v.x + 1) / 2 * r.width) + 'px'; el.style.top = ((1 - v.y) / 2 * r.height) + 'px';
  }
}
function hitPart(x, y) {   // луч только по деталям (крепёж не мешает)
  const r = canvas.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2((x - r.left) / r.width * 2 - 1, -(y - r.top) / r.height * 2 + 1), camera);
  const objs = [];
  for (const L of Object.values(layers)) { if (L.solid.visible) objs.push(L.solid); if (L.sel.visible) objs.push(L.sel); }
  const h = ray.intersectObjects(objs, false)[0];
  return h ? { pi: h.object.geometry.attributes.pid.getX(h.face.a), point: h.point } : null;
}
function rulerTap(x, y) {
  let h = hitPart(x, y);
  if (!h) for (const [dx, dy] of [[10, 0], [-10, 0], [0, 10], [0, -10], [16, 16], [-16, -16], [16, -16], [-16, 16]]) { h = hitPart(x + dx, y + dy); if (h) break; }
  if (!h || !h.point) { toast('Коснитесь детали'); return; }
  let p = h.point.clone();
  // притяжка к углам детали (до 22 px)
  const r = canvas.getBoundingClientRect(), b = boxOfPids([h.pi]);
  let best = 22;
  for (let i = 0; i < 8; i++) {
    const c = new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z);
    const s = c.clone().project(camera), dd = Math.hypot((s.x + 1) / 2 * r.width - (x - r.left), (1 - s.y) / 2 * r.height - (y - r.top));
    if (dd < best) { best = dd; p = c; }
  }
  if (M.pts.length >= 2 && M.pts.length % 2 === 0) M.pts = [];
  M.pts.push({ v: p, pi: h.pi });
  mbar(); drawMeas();
}
function mbar() {
  const b = $('#mbar');
  if (M.ruler) {
    b.innerHTML = `<span>Рулетка: ${M.pts.length % 2 ? 'коснитесь второй точки' : 'коснитесь первой точки'} <em>· углы деталей притягивают</em></span><button data-m="clr">Сброс</button><button data-m="off">Готово</button>`;
  } else if (M.rail) {
    const TT = wallsInfo()[M.wall] ? railTiers(wallsInfo()[M.wall]) : [];
    b.innerHTML = `<span class="segw">${wallsInfo().map((W, i) => `<button data-w="${i}" class="${i === M.wall ? 'on' : ''}">${esc(W.w.n.replace(/^[\d.]+\s+/, ''))}</button>`).join('')}</span>` +
      (TT.length > 1 ? `<span class="segw">${TT.map((t, i) => `<button data-t="${i}" class="${i === M.tier ? 'on' : ''}">Ряд ${i + 1} · ${fmt(Math.round((t.top != null ? t.top - 58 : t.y) - (M.floor || 0)))}</button>`).join('')}</span>` : '') +
      `<span class="br"></span>` + (TT.length && TT[0].real ? `<span>шина из модели · стены — из помещения${wallsInfo()[M.wall].room ? '' : ' (нет — по крайним шкафам)'}</span>` :
      `<span>шины в модели нет: центр шины ниже верха шкафа на</span><input type="number" inputmode="numeric" value="${M.off}" step="1" min="0" max="300"><span>мм</span>`) + `<button data-m="off">Готово</button>`;
  }
  b.classList.toggle('show', M.ruler || M.rail);
}
$('#mbar').addEventListener('click', (e) => {
  const wb = e.target.closest('[data-w]');
  if (wb) { M.wall = +wb.dataset.w; M.tier = 0; mbar(); drawMeas(); railView(); return; }
  const tb = e.target.closest('[data-t]');
  if (tb) { M.tier = +tb.dataset.t; mbar(); drawMeas(); return; }
  const k = e.target.closest('[data-m]'); if (!k) return;
  if (k.dataset.m === 'clr') { M.pts = []; }
  if (k.dataset.m === 'off') { if (M.ruler) { M.ruler = false; M.pts = []; } else M.rail = false; }
  $('#t-ruler').classList.toggle('on', M.ruler); $('#t-rail').classList.toggle('on', M.rail);
  mbar(); drawMeas();
});
$('#mbar').addEventListener('input', (e) => {
  if (e.target.tagName !== 'INPUT') return;
  M.off = Math.max(0, +e.target.value || 0); localStorage.setItem('montazh-rail-off', M.off); drawMeas();
});
$('#t-ruler').onclick = () => { M.ruler = !M.ruler; if (!M.ruler) M.pts = []; else M.rail = false; $('#t-ruler').classList.toggle('on', M.ruler); $('#t-rail').classList.toggle('on', M.rail); mbar(); drawMeas(); };
$('#t-rail').onclick = () => {
  M.rail = !M.rail; if (M.rail) { M.ruler = false; M.pts = []; }
  $('#t-ruler').classList.toggle('on', M.ruler); $('#t-rail').classList.toggle('on', M.rail); mbar(); drawMeas();
  if (M.rail) railView();
};
function railView() {   // смотрим прямо на выбранную стену из комнаты
  const W = wallsInfo()[M.wall]; if (!W) return;
  const b = new THREE.Box3(); for (const q of W.ms) b.union(boxOfPids(allPids(q.m)));
  const lo = wpt(W, W.e0, 0), hi = wpt(W, W.e1, 2900); b.expandByPoint(lo); b.expandByPoint(hi);
  const dir = new THREE.Vector3(W.ax === 'x' ? 1 : 0, 0.12, W.ax === 'z' ? 1 : 0);
  flyTo(b, dir);
}

// ---------------------------------------------------------------- сборка по шагам: модули по очереди, детали прилетают на место
const ST = { on: false, order: [], mi: 0, steps: [], si: 0, anim: null, dist: 0.4 };
const animGroup = new THREE.Group(); scene.add(animGroup);
const ANIM_MAT = new THREE.MeshLambertMaterial({ color: SEL, emissive: 0x003a48, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
const ANIM_LINE = new THREE.LineBasicMaterial({ color: 0x0b4f5e });
const layerOf = (pi) => Object.values(layers).find((L) => L.ranges.has(pi)) || null;
const pbx = (pi) => { const b = INFO.parts[PIDS[pi]].box; return { x0: b[0], y0: b[1], z0: b[2], x1: b[3], y1: b[4], z1: b[5] }; };
const ctr = (b, a) => (b[a + '0'] + b[a + '1']) / 2;

function modFrame(nd) {   // оси модуля: вдоль стены (run), глубина (ax), «вперёд» — от стены
  const pb = allPids(nd).map(pbx);
  const mb = { x0: Math.min(...pb.map((b) => b.x0)), x1: Math.max(...pb.map((b) => b.x1)), y0: Math.min(...pb.map((b) => b.y0)), y1: Math.max(...pb.map((b) => b.y1)), z0: Math.min(...pb.map((b) => b.z0)), z1: Math.max(...pb.map((b) => b.z1)) };
  const W = wallsInfo().find((w) => w.ms.some((q) => q.m === nd));
  let ax, run, fs;
  if (W) { ax = W.ax; run = W.run; fs = ctr(mb, ax) >= W.plane ? 1 : -1; }
  else { const F = INFO.front; ax = Math.abs(F[0]) > Math.abs(F[2]) ? 'x' : 'z'; run = ax === 'x' ? 'z' : 'x'; fs = Math.sign(ax === 'x' ? F[0] : F[2]) || 1; }
  const front = new THREE.Vector3(); front[ax] = fs;
  const right = front.clone().cross(new THREE.Vector3(0, 1, 0)).multiplyScalar(-1);   // вправо, если смотреть на модуль спереди
  return { W, ax, run, fs, front, right, mb };
}
// корпус на шкантах, ХДФ в пазу: первая боковина с дном → полки → ХДФ → крыша → вторая боковина (26.12.2026)
// вертикальная стойка на шкантах держит соседние горизонтали одним узлом: узел с дном идёт с дном, узел с крышей — с крышей
// возвращает Map деталь → [шаг, порядок в шаге] или null, если конструкция другая (тогда обычный порядок)
function asmPlan(nd, pids, Fr) {
  const R = Fr.run, own = new Set(pids), kind = new Map(INFO.ftypes.map((t) => [t.name, t.kind]));
  const P = (pi) => INFO.parts[PIDS[pi]], nm = (pi) => (P(pi).n || '').toLowerCase();
  const pan = pids.filter((pi) => P(pi).cat === 'carcass').map((pi) => {
    const b = pbx(pi), s = { x: b.x1 - b.x0, y: b.y1 - b.y0, z: b.z1 - b.z0 }, th = Math.min(s.x, s.y, s.z);
    return { pi, b, s, t: th === s.y ? 'h' : th === s[R] ? 'v' : 'f' };
  });
  const sides = pan.filter((q) => q.t === 'v' && /боков/.test(nm(q.pi)));
  if (sides.length !== 2) return null;
  sides.sort((a, b) => (ctr(a.b, R) - ctr(b.b, R)) * Fr.right[R]);   // первая — левая, если смотреть спереди
  const [A, B] = sides, link = new Map(), pins = new Set();
  for (const fi of allFasts(nd)) {
    const k = kind.get(INFO.fasts[fi].t), ins = (INFO.fasts[fi].in || []).map((id) => PIDX.get(id)).filter((x) => own.has(x));
    if (k === 'shelfpin') { ins.forEach((x) => pins.add(x)); continue; }
    if (k !== 'dowel' && k !== 'confirmat') continue;
    for (const a of ins) for (const b of ins) if (a !== b) { if (!link.has(a)) link.set(a, new Map()); const m = link.get(a); if (m.get(b) !== 'dowel') m.set(b, k); }
  }
  const L = (a, b) => link.get(a)?.get(b);
  const lo = Math.min(A.b[R + '1'], B.b[R + '1']) - 1, hi = Math.max(A.b[R + '0'], B.b[R + '0']) + 1;
  const mid = pan.filter((q) => q !== A && q !== B && q.b[R + '0'] >= lo && q.b[R + '1'] <= hi);
  const dow = (q) => q.t === 'h' && L(q.pi, A.pi) === 'dowel' && L(q.pi, B.pi) === 'dowel';
  const bot = mid.find((q) => /^дно/.test(nm(q.pi)) && dow(q)), top = mid.find((q) => /крыш/.test(nm(q.pi)) && dow(q));
  const backs = pids.filter((pi) => P(pi).cat === 'back');
  if (!bot || !top || !backs.length || !backs.every((pi) => pbx(pi).y1 > top.b.y0 + 1 && pbx(pi).y0 < bot.b.y1 - 1)) return null;
  const node = (q0) => { const got = new Set([q0.pi]), st = [q0.pi]; while (st.length) { const a = st.pop(); for (const q of mid) if (!got.has(q.pi) && L(a, q.pi)) { got.add(q.pi); st.push(q.pi); } } return got; };
  const nb = node(bot), nt = node(top);
  if (nb.has(top.pi)) return null;                                   // стойка во всю высоту — другой порядок
  const out = new Map();
  out.set(A.pi, ['side1', 0]);
  for (const q of mid) {
    const pi = q.pi, y = q.b.y0;
    if (nb.has(pi)) out.set(pi, ['side1', 1 + y / 1e4]);
    else if (nt.has(pi)) out.set(pi, ['top', y]);
    else if (/цокол/.test(nm(pi))) out.set(pi, ['side1', 2]);
    else if (q.t === 'h' && pins.has(pi) && !link.has(pi)) out.set(pi, ['loose', y]);
    else if (q.t === 'h') out.set(pi, ['shelf', y]);
    else if (q.t === 'v' && !link.has(pi)) out.set(pi, ['shelf', 1e5 + y]);   // накладка под петли — между полками, после них
    else return null;
  }
  backs.forEach((pi) => out.set(pi, ['back', 0]));
  out.set(B.pi, ['side2', 0]);
  const many = (g) => mid.filter((q) => g.has(q.pi)).length > 1, any = (k, f) => [...out].some(([pi, v]) => v[0] === k && f(pi));
  const pad = any('shelf', (pi) => /накладк/.test(nm(pi))), sh = any('shelf', (pi) => !/накладк/.test(nm(pi)));
  out.names = {
    side1: [1, many(nb) ? 'Дно со стойкой и полкой — узлом, на первую боковину' : 'Первая боковина и дно'],
    shelf: [2, (sh ? 'Полки на шкантах' : '') + (sh && pad ? ', ' : '') + (pad ? 'накладка под петли' : '')],
    back: [3, 'Задняя стенка ХДФ — в паз, до крыши'],
    top: [3.5, many(nt) ? 'Крыша со стойкой и полкой — узлом' : 'Крыша'],
    side2: [4, 'Вторая боковина — закрыть корпус'],
    loose: [5, 'Полки на полкодержателях'],
  };
  out.wide = Math.abs(ctr(B.b, R) - ctr(A.b, R));   // пара держателей штанги одной моделью достаёт до обеих боковин
  out.to2 = new THREE.Vector3(); out.to2[R] = Math.sign(ctr(B.b, R) - ctr(A.b, R));
  return out;
}
// шаги внутри модуля: дно → боковины → крыша → задняя стенка → полки → фурнитура → ящики → фасады → техника (корпус на шкантах — asmPlan)
function stepsOf(nd) {
  const pids = allPids(nd), own = new Set(pids), Fr = modFrame(nd), mb = Fr.mb;
  const D = { down: new THREE.Vector3(0, -1, 0), up: new THREE.Vector3(0, 1, 0), front: Fr.front, back: Fr.front.clone().negate() };
  const steps = new Map(), where = new Map(), hosted = [];
  const add = (key, ord, name, pi, dir) => {
    if (!steps.has(key)) steps.set(key, { key, ord, name, list: [] });
    let v = D[dir];
    if (dir === 'side') { const c = ctr(pbx(pi), Fr.run) - ctr(mb, Fr.run); v = new THREE.Vector3(); v[Fr.run] = Math.abs(c) < 20 ? 0 : Math.sign(c); if (!v.lengthSq()) v = D.front; }
    steps.get(key).list.push({ pi, dir: v.clone() }); where.set(pi, key);
  };
  const BASE = ['base', 1, 'Дно и опоры', 'down'], SIDES = ['sides', 2, 'Боковины, стойки, перегородки', 'side'], TOP = ['top', 3, 'Крыша и царги', 'up'],
    BACK = ['back', 4, 'Задняя стенка', 'back'], SHELF = ['shelf', 5, 'Полки', 'front'], HW = ['hw', 6, 'Фурнитура и профили', 'front'],
    FRONT = ['front', 8, 'Фасады и двери', 'front'], APP = ['app', 9, 'Техника', 'front'], APPIN = ['appin', 7.9, 'Техника (встраиваемая)', 'front'], CNT = ['cnt', 8.5, 'Столешница', 'down'];
  const put = (S0, pi) => add(S0[0], S0[1], S0[2], pi, S0[3]);
  const units = [...new Set(pids.map((pi) => INFO.parts[PIDS[pi]]).filter((p) => p.cat === 'unit').map((p) => unitKey(p) || 'u'))]
    .sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));
  // встраиваемая техника (холодильник, ПММ) — до фасадов: фасад крепится к её двери; вся техника модуля — одним шагом
  const builtIn = pids.some((pi) => { const p = INFO.parts[PIDS[pi]]; return p.cat === 'appliance' && /холодил|посудом|пмм|морозил/i.test(p.n + ' ' + (p.blk || '')); });
  const asm = INFO.asm ? asmPlan(nd, pids, Fr) : null;   // ссылки, собранные до 26.12.2026, — прежний порядок
  if (asm) {
    D.s2 = asm.to2; D.s1 = asm.to2.clone().negate();
    [...asm].sort((a, b) => a[1][1] - b[1][1]).forEach(([pi, [k]]) => { const [ord, name] = asm.names[k]; add('a:' + k, ord, name, pi, k === 'side1' && !steps.has('a:side1') ? 's1' : k === 'loose' || /накладк/i.test(INFO.parts[PIDS[pi]].n) ? 'front' : 's2'); });
  }
  for (const pi of pids) {
    if (asm && asm.has(pi)) continue;
    const p = INFO.parts[PIDS[pi]], n = (p.n || '').toLowerCase(), b = pbx(pi);
    if (p.cat === 'hw' || p.cat === 'profile') {
      if (p.host && PIDX.has(p.host) && own.has(PIDX.get(p.host))) { hosted.push([pi, PIDX.get(p.host)]); continue; }
      const uk = unitKey(p);
      if (uk && units.includes(uk)) { add('u:' + uk, 7 + units.indexOf(uk) / 100, 'Ящик ' + (units.indexOf(uk) + 1) + ' (' + uk + ')', pi, 'front'); continue; }
      put(/опор|клипс|основание/.test(n) ? BASE : HW, pi); continue;
    }
    if (p.cat === 'appliance') { put(builtIn ? APPIN : APP, pi); continue; }   // встраиваемая — до фасадов: фасад крепится к её двери
    if (p.cat === 'counter') { put(CNT, pi); continue; }
    if (p.cat === 'unit') { const uk = unitKey(p) || 'u'; add('u:' + uk, 7 + units.indexOf(uk) / 100, 'Ящик ' + (units.indexOf(uk) + 1) + (uk !== 'u' ? ' (' + uk + ')' : ''), pi, 'front'); continue; }
    const s = { x: b.x1 - b.x0, y: b.y1 - b.y0, z: b.z1 - b.z0 }, th = Math.min(s.x, s.y, s.z);
    const thinY = th === s.y && th < 45, thinRun = th === s[Fr.run] && th < 45, thinAx = th === s[Fr.ax] && th < 45;
    if (p.cat === 'front') {                                   // материал фасада: по форме, а не по имени («Фасад» бывает боковиной пенала)
      if (thinRun) put(SIDES, pi); else if (thinY) put(/царг|планк/.test(n) ? TOP : SHELF, pi); else put(FRONT, pi);
      continue;
    }
    if (/^дно/.test(n)) put(BASE, pi);
    else if (/крыш|царг/.test(n)) put(TOP, pi);
    else if (p.cat === 'back' || /задн/.test(n)) put(BACK, pi);
    else if (/полк|полик|горизонт/.test(n)) put(SHELF, pi);
    else if (/боков|стойк|перегород|вертик|фальш/.test(n) || thinRun) put(SIDES, pi);
    else if (thinY) put(b.y0 - mb.y0 < 60 ? BASE : mb.y1 - b.y1 < 60 ? TOP : SHELF, pi);
    else if (thinAx) put(Math.abs(b[Fr.ax + '0'] - mb[Fr.ax + (Fr.fs > 0 ? '0' : '1')]) < 60 ? BACK : TOP, pi);
    else put(SIDES, pi);
  }
  for (const [pi, host] of hosted) {   // фурнитура — вместе со своей деталью
    const key = where.get(host), hb = pbx(pi); if (!key || (asm && hb[Fr.run + '1'] - hb[Fr.run + '0'] > asm.wide - 40)) { put(HW, pi); continue; }
    const S0 = steps.get(key), hd = S0.list.find((x) => x.pi === host);
    S0.list.push({ pi, dir: (hd ? hd.dir : Fr.front).clone() });
  }
  const out = [...steps.values()].sort((a, b) => a.ord - b.ord);
  if (/^[\d\s.]*(добор|фальш)/i.test(nd.n)) out.forEach((s) => { s.name = s.key === 'front' ? 'Доборы и фальш-планка — подогнать по месту' : 'Планки под доборы и фальш-планку'; });
  for (const S0 of out) S0.pids = S0.list.map((x) => x.pi);
  return out;
}
// порядок модулей: сначала напольные от угла по каждой стене, потом цоколь, потом навесные снизу вверх, от угла
function moduleOrder() {
  const W = wallsInfo();
  const rows = modsUnder(ROOT).map((nd) => {
    const ps = allPids(nd).map((pi) => INFO.parts[PIDS[pi]]).filter((p) => p.box);
    const cps = ps.filter((p) => ['carcass', 'back', 'front'].includes(p.cat));
    const use = cps.length ? cps : ps;
    const y0 = use.length ? Math.min(...use.map((p) => p.box[1])) : 0;
    const wi = W.findIndex((w) => w.ms.some((q) => q.m === nd));
    let dist = 0;
    if (wi >= 0 && use.length) {
      const w = W[wi], i0 = w.run === 'x' ? 0 : 2;
      const c0 = Math.min(...use.map((p) => p.box[i0])), c1 = Math.max(...use.map((p) => p.box[i0 + 3]));
      const corner = w.e0w ? w.e0 : w.e1w ? w.e1 : (w.rs > 0 ? w.e0 : w.e1);
      dist = Math.min(Math.abs(c0 - corner), Math.abs(c1 - corner));
    }
    const stage = /^[\d\s.]*(добор|фальш)/i.test(nd.n) ? 900 : /^[\d\s.]*(двер|фасад)/i.test(nd.n) ? 901   // отдельные блоки доборов и дверей — после всех корпусов
      : /цокол/i.test(nd.n) ? 1 : y0 < 300 ? 0 : 2 + Math.round(y0 / 100);
    return { nd, stage, wi: wi < 0 ? 99 : wi, dist, nc: cps.length ? 0 : 1 };   // без корпуса (подсветка, профили) — в конце своего ряда
  });
  rows.sort((a, b) => a.stage - b.stage || a.nc - b.nc || a.wi - b.wi || a.dist - b.dist);
  return rows.map((r) => r.nd);
}

function stopAnim() {
  if (ST.anim) { cancelAnimationFrame(ST.anim.raf); ST.anim = null; }
  animGroup.clear();
}
function animIn(list, done) {
  stopAnim();
  const items = [], dur = 700, stagger = Math.min(170, 1600 / Math.max(1, list.length));
  list.forEach(({ pi, dir }, i) => {
    const L = layerOf(pi); if (!L) return;
    const r = L.ranges.get(pi), g = new THREE.BufferGeometry();
    g.setAttribute('position', L.solid.geometry.attributes.position); g.setAttribute('normal', L.solid.geometry.attributes.normal);
    g.setIndex(new THREE.BufferAttribute(L.full.slice(r[0], r[0] + r[1]), 1));
    const grp = new THREE.Group(), m = new THREE.Mesh(g, ANIM_MAT); m.frustumCulled = false; grp.add(m);
    const er = L.er.get(pi);
    if (er) {
      const lg = new THREE.BufferGeometry(); lg.setAttribute('position', L.lines.geometry.attributes.position);
      const ix = new Uint32Array(er[1]); for (let k = 0; k < er[1]; k++) ix[k] = er[0] + k;
      lg.setIndex(new THREE.BufferAttribute(ix, 1));
      const l = new THREE.LineSegments(lg, ANIM_LINE); l.frustumCulled = false; grp.add(l);
    }
    grp.visible = false; animGroup.add(grp);
    items.push({ grp, dir, delay: i * stagger });
  });
  const t0 = performance.now();
  const tick = () => {
    const now = performance.now(); let left = false;
    for (const it of items) {
      const k = Math.max(0, Math.min(1, (now - t0 - it.delay) / dur)), e = 1 - Math.pow(1 - k, 3);
      it.grp.visible = now >= t0 + it.delay;
      it.grp.position.copy(it.dir).multiplyScalar(ST.dist * (1 - e));
      if (k < 1) left = true;
    }
    requestRender();
    if (left) ST.anim.raf = requestAnimationFrame(tick);
    else { ST.anim = null; animGroup.clear(); done(); }
  };
  ST.anim = { raf: requestAnimationFrame(tick) };
}
function stepPlaced(si) { const set = new Set(); for (let i = 0; i < si; i++) ST.steps[i].pids.forEach((pi) => set.add(pi)); return set; }
function stepShow(animate = true) {
  stopAnim();
  const cur = ST.steps[ST.si];
  clearSel();
  S.iso = stepPlaced(ST.si); S.isoKey = null; S.xray = false;
  applyState();
  stepUI();
  const fin = () => { cur.pids.forEach((pi) => S.iso.add(pi)); S.sel = new Set(cur.pids); applyState(); renderTree(); stepUI(); };
  if (animate) animIn(cur.list, fin); else fin();
}
function stepModule(mi, si = 0, animate = true) {
  ST.mi = Math.max(0, Math.min(ST.order.length - 1, mi));
  const nd = ST.order[ST.mi];
  ST.steps = stepsOf(nd);
  ST.si = si < 0 ? ST.steps.length - 1 : Math.min(si, ST.steps.length - 1);
  const all = allPids(nd), body = all.filter((pi) => ['carcass', 'back', 'front', 'unit'].includes(INFO.parts[PIDS[pi]].cat));   // кадр — по корпусу, без длинных планок
  const Fr = modFrame(nd), b = boxOfPids(body.length ? body : all), sz = new THREE.Vector3(); b.getSize(sz);
  ST.dist = Math.max(0.25, Math.max(sz.x, sz.y, sz.z) * 0.55);
  for (let n = nd.parent; n; n = n.parent) { open.add(n.k); S.closedW.delete(n.k); }
  open.add(nd.k); S.scrollTree = true;
  crumbs(nd);
  flyTo(b, Fr.front.clone().add(new THREE.Vector3(0, 0.55, 0)).addScaledVector(Fr.right, 0.5));
  history.replaceState(null, '', '#s=' + (nd.mod || ''));
  stepShow(animate);
}
function stepNext() {
  if (ST.anim) { stepShow(false); return; }      // идёт анимация — сразу поставить на место
  if (ST.si < ST.steps.length - 1) { ST.si++; stepShow(); return; }
  const nd = ST.order[ST.mi];
  if (!S.done.has(nd.k)) toggleDone(nd.k);
  if (ST.mi < ST.order.length - 1) stepModule(ST.mi + 1, 0);
  else toast('Все модули собраны ✓');
}
function stepPrev() {
  if (ST.si > 0) { ST.si--; stepShow(false); return; }
  if (ST.mi > 0) stepModule(ST.mi - 1, -1, false);
}
function stepStart(mod) {
  if (M.rail || M.ruler) { M.rail = M.ruler = false; M.pts = []; $('#t-rail').classList.remove('on'); $('#t-ruler').classList.remove('on'); mbar(); drawMeas(); }
  ST.on = true; ST.order = moduleOrder();
  $('#t-steps').classList.add('on'); $('#app').classList.add('steps');
  let mi = ST.order.findIndex((nd) => nd.mod === mod);
  if (mi < 0) mi = Math.max(0, ST.order.findIndex((nd) => !S.done.has(nd.k)));
  stepModule(mi, 0);
}
function stepStop() {
  stopAnim();
  ST.on = false; $('#t-steps').classList.remove('on'); $('#app').classList.remove('steps');
  $('#stepbar').classList.remove('show');
  clearSel(); S.iso = null; S.isoKey = null;
  history.replaceState(null, '', location.pathname + location.search);
  showCard('<div class="empty">Нажмите на деталь, фурнитуру или блок —<br>здесь будет всё о ней.</div>');
  applyState(); renderTree(); flyTo(boxAll);
}
function stepUI() {
  const nd = ST.order[ST.mi], cur = ST.steps[ST.si], last = ST.si === ST.steps.length - 1;
  const bar = $('#stepbar');
  bar.innerHTML = `<span class="sb-m" title="${esc(nd.n)}"><b>${ST.mi + 1}/${ST.order.length}</b> ${esc(nd.n)}</span>` +
    `<span class="sb-s">Шаг ${ST.si + 1}/${ST.steps.length}: <b>${esc(cur.name)}</b></span>` +
    `<button data-st="prev" title="Назад (←)">◀</button><button data-st="again" title="Показать ещё раз">⟲</button>` +
    `<button data-st="next" class="pr" title="Далее (→)">${ST.anim ? 'Поставить ▶' : last ? (ST.mi < ST.order.length - 1 ? 'Собран ✓ Дальше ▶' : 'Собран ✓') : 'Далее ▶'}</button>` +
    `<button data-st="exit" title="Выйти (Esc)">✕</button>`;
  bar.classList.add('show');
  // карточка справа: детали шага, крепёж шага, шаги и порядок модулей
  const placedAfter = new Set([...stepPlaced(ST.si), ...cur.pids]), placedBefore = stepPlaced(ST.si);
  const fc = new Map();
  for (const fi of allFasts(nd)) {
    const ins = (INFO.fasts[fi].in || []).map((id) => PIDX.get(id)).filter((x) => x !== undefined);
    if (ins.length && ins.every((pi) => placedAfter.has(pi)) && !ins.every((pi) => placedBefore.has(pi))) { const t = INFO.fasts[fi].t; fc.set(t, (fc.get(t) || 0) + 1); }
  }
  const parts = cur.pids.filter((pi) => !['hw', 'appliance', 'profile'].includes(INFO.parts[PIDS[pi]].cat))
    .sort((a, b) => String(INFO.parts[PIDS[a]].num || 'zz').localeCompare(String(INFO.parts[PIDS[b]].num || 'zz'), 'ru', { numeric: true }));
  const hw = new Map();
  cur.pids.filter((pi) => ['hw', 'appliance', 'profile'].includes(INFO.parts[PIDS[pi]].cat)).forEach((pi) => { const p = INFO.parts[PIDS[pi]], k = (!p.n || /^Сборка\d*$/.test(p.n)) ? (p.blk || p.n || '—') : p.n; hw.set(k, (hw.get(k) || 0) + 1); });
  showCard(`<div class="k-kind">Сборка по шагам · модуль ${ST.mi + 1} из ${ST.order.length}</div><div class="k-ttl">${esc(nd.n)}</div>
  <div class="stl">${ST.steps.map((x, i) => `<button data-sj="${i}" class="${i === ST.si ? 'on' : i < ST.si ? 'ok' : ''}"><i>${i + 1}</i>${esc(x.name)}</button>`).join('')}</div>
  ${parts.length ? `<div class="sec"><h4>Детали шага — ${parts.length}</h4><table class="h">${parts.map((pi) => { const p = INFO.parts[PIDS[pi]]; return `<tr data-sp="${pi}"><td class="hd">${esc(p.num || '')}</td><td>${esc(p.n)}</td><td style="white-space:nowrap">${sizeStr(p.size)}</td></tr>`; }).join('')}</table></div>` : ''}
  ${hw.size ? `<div class="sec"><h4>Фурнитура шага</h4><table class="h">${[...hw].map(([n, c]) => `<tr><td class="hd">${c}×</td><td>${esc(n)}</td></tr>`).join('')}</table></div>` : ''}
  ${fc.size ? `<div class="sec"><h4>Крепёж шага</h4><table class="h">${[...fc].map(([n, c]) => `<tr><td class="hd">${c}×</td><td>${esc(n)}</td></tr>`).join('')}</table></div>` : ''}
  <div class="sec"><h4>Порядок модулей</h4><div class="mol">${ST.order.map((m, i) => `<button data-mj="${i}" class="${i === ST.mi ? 'on' : ''}${S.done.has(m.k) ? ' ok' : ''}"><i>${i + 1}</i>${esc(m.n)}${S.done.has(m.k) ? ' ✓' : ''}</button>`).join('')}</div></div>`);
}
$('#stepbar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-st]'); if (!b) return;
  const a = b.dataset.st;
  if (a === 'next') stepNext(); else if (a === 'prev') stepPrev(); else if (a === 'again') stepShow(true); else if (a === 'exit') stepStop();
});
$('#info').addEventListener('click', (e) => {
  if (!ST.on) return;
  const sj = e.target.closest('[data-sj]'), mj = e.target.closest('[data-mj]'), sp = e.target.closest('[data-sp]');
  if (sj) { e.stopPropagation(); ST.si = +sj.dataset.sj; stepShow(true); }
  else if (mj) { e.stopPropagation(); stepModule(+mj.dataset.mj, 0); }
  else if (sp) { e.stopPropagation(); hotPart(+sp.dataset.sp, true); }
}, true);
addEventListener('keydown', (e) => {
  if (!ST.on || e.target.matches('input,textarea')) return;
  if (e.key === 'ArrowRight') stepNext(); else if (e.key === 'ArrowLeft') stepPrev(); else if (e.key === 'Escape') stepStop();
});
$('#t-steps').onclick = () => { if (ST.on) stepStop(); else stepStart(); };

// ---------------------------------------------------------------- панели: скрыть/показать (планшет), пустая карточка не занимает место
const PANE_KEY = 'montazh-panes';
const PN = Object.assign({ tree: true, info: true }, JSON.parse(localStorage.getItem(PANE_KEY) || '{}'));
function panes() {
  const app = $('#app');
  app.classList.toggle('noTree', !PN.tree);
  const empty = !!$('.info-body > .empty') && $('.info-body').children.length === 1;
  app.classList.toggle('noInfo', !PN.info || empty);
  $('#p-tree').classList.toggle('on', PN.tree); $('#p-info').classList.toggle('on', PN.info);
  localStorage.setItem(PANE_KEY, JSON.stringify(PN));
  requestAnimationFrame(() => { resize(); requestRender(); });
}
$('#p-tree').onclick = () => { PN.tree = !PN.tree; panes(); };
$('#p-info').onclick = () => { PN.info = !PN.info; panes(); };
new MutationObserver(() => panes()).observe($('.info-body'), { childList: true });
panes();
