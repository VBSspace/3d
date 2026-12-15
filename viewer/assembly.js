// «Сборка по шагам» (15.12.2026) — анимация сборки изделия по модулям, как в NWA:
// корпус → задняя стенка → полки и фурнитура → ящики → двери и фасады. Шаги строятся сами из model.json
// и геометрии (без новой выгрузки). Ссылка #a — открыть сборку, #a=<номер блока> — с этого блока (QR в схеме сборки).
import * as THREE from 'three';
import { buildStructure } from './structure.js';

const ROOM = /^\s*(\d+(\.\d+)*\s+)?(помещени|стены\b|комнат|размеры)/i;
const AX = ['x', 'y', 'z'];
const ease = (t) => 1 - Math.pow(1 - t, 3);
const STEP_NAMES = { corpus: 'Корпус', back: 'Задняя стенка, царги', shelf: 'Полки и перегородки', drawer: 'Ящики', door: 'Двери и фасады', parts: 'Детали', hw: 'Фурнитура' };
const STEP_ORDER = ['corpus', 'parts', 'back', 'shelf', 'drawer', 'door'];

export function initAssembly(ctx) {
  const { S, camera, controls, el, esc, toast, flyTo, closePops } = ctx;
  const blocks = new Map((S.data.blocks || []).map((b) => [b.id, b]));
  const roomCache = new Map();
  const isRoomBlock = (bid) => {
    if (roomCache.has(bid)) return roomCache.get(bid);
    let r = false;
    for (let b = blocks.get(bid); b && !r; b = blocks.get(b.parent)) r = ROOM.test(b.name);
    roomCache.set(bid, r);
    return r;
  };
  // узел детали (верхний объект с её pid) и её сетки
  const node = new Map();
  S.root.traverse((o) => { const pid = o.userData.pid; if (pid && !node.has(pid)) node.set(pid, o); });
  const meshes = new Map();
  for (const m of S.partMeshes) {
    const pid = m.userData.pid;
    if (!meshes.has(pid)) meshes.set(pid, []);
    meshes.get(pid).push(m);
  }
  const moverById = new Map(S.movers.map((m) => [m.id, m]));
  const topMover = (pid) => {
    let mv = S.moverOfPart.get(pid);
    while (mv && mv.parent && moverById.has(mv.parent)) mv = moverById.get(mv.parent);
    return mv || null;
  };

  // ---------- шаги
  let steps = null, roomPids = new Set(), allPids = [];
  const base = new Map();      // pid → исходная позиция узла

  function closeMovers() {
    for (const m of S.movers) {
      m.t = 0; m.target = 0;
      if (m.type === 'door') m.obj.quaternion.identity(); else m.obj.position.set(0, 0, 0);
    }
    S.root.updateMatrixWorld(true);
  }
  function globalFront() {
    const e = S.data.eye;
    const v = e ? new THREE.Vector3(e.pos[0] - e.target[0], 0, e.pos[2] - e.target[2]) : new THREE.Vector3(0, 0, 1);
    return Math.abs(v.x) > Math.abs(v.z) ? new THREE.Vector3(Math.sign(v.x), 0, 0) : new THREE.Vector3(0, 0, Math.sign(v.z) || 1);
  }

  function build() {
    closeMovers();
    const mods = buildStructure(S.data);
    const info = new Map();    // pid → {num,name,size}
    for (const m of mods) {
      for (const p of m.parts) info.set(p.pid, { num: p.num, name: p.name, size: p.size });
      for (const h of m.hw.values()) for (const pid of h.pids) info.set(pid, { num: null, name: h.name });
    }
    const gFront = globalFront();
    const out = [];
    for (const m of mods) {
      const pids = [...m.pids].filter((pid) => node.has(pid));
      const room = pids.filter((pid) => isRoomBlock(S.parts.get(pid)?.block));
      room.forEach((pid) => roomPids.add(pid));
      const own = pids.filter((pid) => !roomPids.has(pid));
      if (!own.length) continue;
      const box = new Map();
      const mbox = new THREE.Box3();
      for (const pid of own) { const b = new THREE.Box3().setFromObject(node.get(pid)); box.set(pid, b); mbox.union(b); }
      const mc = mbox.getCenter(new THREE.Vector3()), ms = mbox.getSize(new THREE.Vector3());
      const D = THREE.MathUtils.clamp(Math.max(ms.x, ms.y, ms.z) * 0.55, 0.3, 0.9);
      // «перёд» модуля: нормали фасадов (вес — площадь), знак — от центра модуля; иначе — ящики; иначе — общий
      const fv = new THREE.Vector3();
      for (const pid of own) {
        const kind = S.parts.get(pid)?.kind;
        const mv = topMover(pid);
        if (kind !== 'facade' && !(mv && mv.type === 'slide')) continue;
        const b = box.get(pid), s = b.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3());
        if (mv && mv.type === 'slide' && kind !== 'facade') { fv.addScaledVector(new THREE.Vector3(...mv.dir), 0.05); continue; }
        const t = s.x <= s.y && s.x <= s.z ? 'x' : s.z <= s.y ? 'z' : null;
        if (!t) continue;
        const area = (t === 'x' ? s.y * s.z : s.x * s.y);
        fv[t] += Math.sign(c[t] - mc[t] || 1) * area;
      }
      let front = gFront.clone();
      if (fv.lengthSq() > 1e-9) front = Math.abs(fv.x) > Math.abs(fv.z) ? new THREE.Vector3(Math.sign(fv.x), 0, 0) : new THREE.Vector3(0, 0, Math.sign(fv.z));
      const fa = Math.abs(front.x) > 0.5 ? 'x' : 'z';
      const sa = fa === 'x' ? 'z' : 'x';
      const rel = (c, a) => (ms[a] > 0.002 ? (c[a] - mc[a]) / (ms[a] / 2) : 0);

      const groups = { corpus: [], back: [], shelf: [], drawer: new Map(), door: new Map(), parts: [] };
      const stepOf = new Map();
      const hw = [];
      const panels = own.filter((pid) => S.parts.get(pid)?.kind === 'panel' && !topMover(pid));
      // модуль без корпуса (стеновые панели, зеркало) — один шаг «Детали»
      const hasCorpus = panels.some((pid) => { const s = box.get(pid).getSize(new THREE.Vector3()); return s.y > 0.25 && (s.x < 0.03 || s.z < 0.03); })
        && panels.some((pid) => box.get(pid).getSize(new THREE.Vector3()).y < 0.03);
      for (const pid of own) {
        const kind = S.parts.get(pid)?.kind;
        const b = box.get(pid), s = b.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3());
        const mv = topMover(pid);
        if (mv) {
          const g = groups[mv.type === 'slide' ? 'drawer' : 'door'];
          if (!g.has(mv.id)) g.set(mv.id, { pids: [], mv });
          g.get(mv.id).pids.push(pid);
          stepOf.set(pid, mv.type === 'slide' ? 'drawer' : 'door');
          continue;
        }
        if (kind === 'facade') {
          groups.door.set(pid, { pids: [pid] });
          stepOf.set(pid, 'door');
          continue;
        }
        if (kind !== 'panel') { hw.push(pid); continue; }
        if (!hasCorpus) { groups.parts.push({ pid, c, kind: 'parts' }); stepOf.set(pid, 'parts'); continue; }
        const thin = s.x <= s.y && s.x <= s.z ? 'x' : s.y <= s.z ? 'y' : 'z';
        let g, k;
        if (thin === 'y') {
          const ry = rel(c, 'y');
          if (ry > 0.85) { g = 'corpus'; k = 'top'; } else if (ry < -0.8) { g = 'corpus'; k = 'bottom'; } else { g = 'shelf'; k = 'shelf'; }
        } else if (thin === fa) {
          const rf = rel(c, fa) * (front[fa] || 1);
          if (rf < -0.6) { g = 'back'; k = 'back'; } else { g = 'corpus'; k = 'rail'; }
        } else {
          g = Math.abs(rel(c, sa)) > 0.8 ? 'corpus' : 'shelf';
          k = g === 'corpus' ? 'side' : 'part';
        }
        groups[g].push({ pid, c, kind: k });
        stepOf.set(pid, g);
      }
      // фурнитура вне дверей и ящиков — к ближайшей детали модуля (тот же шаг)
      const hosts = own.filter((pid) => stepOf.has(pid));
      const hwBy = new Map();
      for (const pid of hw) {
        const c = box.get(pid).getCenter(new THREE.Vector3());
        let best = null, bd = Infinity;
        for (const h of hosts) { const d = box.get(h).distanceToPoint(c); if (d < bd) { bd = d; best = h; } }
        const st = best ? stepOf.get(best) : 'corpus';
        if (!hwBy.has(st)) hwBy.set(st, []);
        hwBy.get(st).push(pid);
      }
      const up = new THREE.Vector3(0, 1, 0);
      const sideV = (c) => { const v = new THREE.Vector3(); v[sa] = Math.sign(c[sa] - mc[sa]) || 1; return v; };
      const KORD = { bottom: 0, side: 1, rail: 2, top: 3 };
      const name = `${m.num ? m.num + ' ' : ''}${m.name}`;
      for (const st of STEP_ORDER) {
        const items = [];
        if (st === 'corpus' || st === 'shelf' || st === 'back' || st === 'parts') {
          let list = groups[st];
          if (st === 'corpus') list.sort((a, b) => (KORD[a.kind] - KORD[b.kind]) || (a.c[sa] - b.c[sa]));
          else if (st === 'parts') list.sort((a, b) => (a.c.y - b.c.y) || (a.c[sa] - b.c[sa]));
          else list.sort((a, b) => (a.c.y - b.c.y));
          for (const p of list) {
            let off;
            if (p.kind === 'side') off = sideV(p.c).multiplyScalar(D);
            else if (p.kind === 'top') off = up.clone().multiplyScalar(D);
            else if (p.kind === 'back') off = front.clone().multiplyScalar(-D);
            else off = front.clone().multiplyScalar(D);
            items.push({ pids: [p.pid], off });
          }
        } else {
          const list = [...groups[st].values()].map((g) => {
            const b = new THREE.Box3(); g.pids.forEach((pid) => b.union(box.get(pid)));
            return { ...g, c: b.getCenter(new THREE.Vector3()) };
          });
          list.sort((a, b) => st === 'drawer' ? (a.c.y - b.c.y) : (a.c[sa] * (front[fa] || 1) - b.c[sa] * (front[fa] || 1)));
          for (const g of list) {
            const dist = g.mv && g.mv.type === 'slide' ? Math.max(D, (g.mv.dist || 0) * 0.001 + 0.15) : D;
            items.push({ pids: g.pids, off: front.clone().multiplyScalar(dist) });
          }
        }
        const extra = hwBy.get(st) || [];
        if (extra.length) items.push({ pids: extra, off: front.clone().multiplyScalar(Math.min(D, 0.25)), hw: true });
        if (!items.length) continue;
        // модуль из одной фурнитуры (опоры, ручки) — шаг «Фурнитура»; одинаковые подряд — одним шагом
        const label = hosts.length ? STEP_NAMES[st] : STEP_NAMES.hw;
        const title = `${name} — ${label}`;
        const prev = out[out.length - 1];
        if (prev && prev.title === title) { prev.items.push(...items); prev.box.union(mbox); continue; }
        out.push({ module: m, title, short: label, items, box: mbox.clone() });
      }
    }
    for (const s of out) {
      s.pids = s.items.flatMap((i) => i.pids);
      // состав шага: детали с номерами, фурнитура — списком ×N
      const det = new Map(), hwc = new Map();
      for (const pid of s.pids) {
        const p = info.get(pid) || { name: S.parts.get(pid)?.name || pid };
        if (p.num) {
          const key = p.num + '|' + p.name + '|' + (p.size || []).join('x');
          if (det.has(key)) det.get(key).n++; else det.set(key, { ...p, n: 1 });
        } else hwc.set(p.name, (hwc.get(p.name) || 0) + 1);
      }
      s.det = [...det.values()];
      s.hw = [...hwc];
    }
    for (const pid of node.keys()) base.set(pid, node.get(pid).position.clone());
    allPids = out.flatMap((s) => s.pids);
    return out;
  }

  // ---------- состояние сцены
  const setVis = (pid, v) => { for (const m of meshes.get(pid) || []) m.visible = v; };
  let firstFly = true;
  // вид 3/4 спереди-сверху (как в схеме сборки)
  const iso = () => { const f = globalFront(); const sd = new THREE.Vector3(f.z, 0, -f.x); return f.multiplyScalar(1).addScaledVector(sd, -0.75).add(new THREE.Vector3(0, 0.7, 0)).normalize(); };
  let anim = null, saved = null, cur = -1, playing = false, playT = null, lastModule = null;

  function localOffset(pid, off) {
    const o = node.get(pid);
    const p = o.parent;
    o.position.copy(base.get(pid));
    o.updateMatrixWorld(true);
    const w = o.getWorldPosition(new THREE.Vector3()).add(off);
    return p.worldToLocal(w).sub(base.get(pid));
  }
  function placeAll(k) {
    // шаги до k — собраны, шаг k и дальше — скрыты
    finishAnim(false);
    steps.forEach((s, i) => {
      for (const pid of s.pids) { setVis(pid, i < k); node.get(pid).position.copy(base.get(pid)); }
    });
    S.shadowsDirty?.(); S.wake?.(600);
  }
  function animateStep(k) {
    const s = steps[k];
    const items = s.items.map((it, i) => ({
      ...it, delay: i * Math.min(0.32, 2.4 / s.items.length),
      locals: it.pids.map((pid) => [pid, localOffset(pid, it.off)]),
    }));
    for (const it of items) for (const [pid, lo] of it.locals) { node.get(pid).position.copy(base.get(pid)).add(lo); setVis(pid, false); }
    anim = { items, t: 0, dur: 0.7, end: items.length ? items[items.length - 1].delay + 0.7 : 0, k };
  }
  function finishAnim(snap = true) {
    if (!anim) return;
    if (snap) for (const it of anim.items) for (const [pid] of it.locals) { node.get(pid).position.copy(base.get(pid)); setVis(pid, true); }
    anim = null;
    S.shadowsDirty?.(); S.wake?.(800);
  }
  let frame = 0;
  function tick(dt) {
    if (!anim) return;
    anim.t += dt;
    for (const it of anim.items) {
      const u = (anim.t - it.delay) / anim.dur;
      if (u <= 0) continue;
      const e = ease(Math.min(1, u));
      for (const [pid, lo] of it.locals) {
        setVis(pid, true);
        node.get(pid).position.copy(base.get(pid)).addScaledVector(lo, 1 - e);
      }
    }
    if (++frame % 3 === 0) S.shadowsDirty?.();
    if (anim.t >= anim.end) {
      finishAnim();
      if (playing) playT = setTimeout(() => { if (playing) (cur < steps.length - 1 ? go(cur + 1) : stopPlay()); }, 700);
    }
  }

  // ---------- камера
  function flyToBox(b, k = 1.1, dirIn = null) {
    if (b.isEmpty()) return;
    const c = b.getCenter(new THREE.Vector3());
    const r = Math.max(b.getSize(new THREE.Vector3()).length() / 2, 0.5);   // мелкий блок (решётка, ручка) — с окружением
    const dir = dirIn || camera.position.clone().sub(controls.target).normalize();
    // вписать по узкой стороне экрана (телефон — по ширине)
    const v = THREE.MathUtils.degToRad(camera.fov / 2);
    const h = Math.atan(Math.tan(v) * camera.aspect);
    const d = (r / Math.sin(Math.min(v, h))) * k;
    c.y -= r * 0.25;    // модель чуть выше середины — над панелью
    flyTo({ pos: c.clone().addScaledVector(dir, d), target: c, fov: camera.fov }, 0.8);
  }

  // ---------- переходы
  function go(k, animate = true) {
    k = THREE.MathUtils.clamp(k, 0, steps.length - 1);
    clearTimeout(playT);
    placeAll(k);
    cur = k;
    if (animate) animateStep(k); else placeAll(k + 1);
    const s = steps[k];
    if (s.module !== lastModule) {
      lastModule = s.module;
      flyToBox(s.box, 1.1, firstFly ? iso() : null);
      firstFly = false;
    }
    render();
  }
  function stopPlay() { playing = false; clearTimeout(playT); render(); }

  // ---------- панель
  let bar = null;
  function render() {
    if (!bar || cur < 0) return;
    const s = steps[cur];
    bar.querySelector('.asm-n').textContent = `Шаг ${cur + 1} из ${steps.length}`;
    const sel = bar.querySelector('select');
    sel.value = String(cur);
    const chips = s.det.map((p) => `<span class="asm-chip"><b>${esc(p.num)}</b> ${esc(p.name)}${p.size ? ` <i>${esc(p.size.filter((x) => x).join('×'))}</i>` : ''}${p.n > 1 ? ` <i>× ${p.n}</i>` : ''}</span>`)
      .concat(s.hw.map(([n, c]) => `<span class="asm-chip hw">${esc(n.trim())}${c > 1 ? ` <i>× ${c}</i>` : ''}</span>`));
    bar.querySelector('.asm-parts').innerHTML = chips.join('');
    bar.querySelector('[data-a=prev]').disabled = cur <= 0;
    bar.querySelector('[data-a=next]').disabled = cur >= steps.length - 1;
    const pb = bar.querySelector('[data-a=play]');
    pb.textContent = playing ? '❚❚ Пауза' : '▶ Авто';
    pb.classList.toggle('on', playing);
  }
  function makeBar() {
    bar = el('div', 'asm');
    bar.id = 'asm';
    bar.innerHTML = `
      <div class="asm-top"><span class="asm-n"></span><button class="asm-x" aria-label="Выйти из сборки">×</button></div>
      <select class="asm-sel" aria-label="Шаг сборки">${steps.map((s, i) => `<option value="${i}">${i + 1}. ${esc(s.title)}</option>`).join('')}</select>
      <div class="asm-parts"></div>
      <div class="asm-btns">
        <button data-a="first" title="В начало">⏮</button>
        <button data-a="prev">◀ Назад</button>
        <button data-a="play">▶ Авто</button>
        <button data-a="next" class="main">Далее ▶</button>
      </div>`;
    bar.addEventListener('pointerdown', (e) => e.stopPropagation());
    bar.querySelector('.asm-x').onclick = close;
    bar.querySelector('select').onchange = (e) => { const k = +e.target.value; stopPlay(); lastModule = null; go(k); };
    bar.querySelector('[data-a=first]').onclick = () => { stopPlay(); go(0); };
    bar.querySelector('[data-a=prev]').onclick = () => { stopPlay(); go(cur - 1, false); };
    bar.querySelector('[data-a=next]').onclick = () => { stopPlay(); anim ? finishAnim() : go(cur + 1); };
    bar.querySelector('[data-a=play]').onclick = () => {
      if (playing) return stopPlay();
      playing = true;
      render();
      if (!anim) (cur < steps.length - 1 ? go(cur + 1) : go(0));
    };
    document.body.append(bar);
  }
  function onKey(e) {
    if (!S.asmOn || e.target.closest?.('input,textarea,select')) return;
    if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); stopPlay(); anim ? finishAnim() : go(cur + 1); }
    else if (e.key === 'ArrowLeft') { stopPlay(); go(cur - 1, false); }
    else if (e.key === 'Escape') close();
  }

  function open(num) {
    if (S.asmOn) { if (num) jumpTo(num); return; }
    closePops?.();
    document.querySelector('#struct')?.classList.remove('show');
    document.querySelector('#iso-back')?.remove();
    S.struct?.showAll?.();
    S.tour = null;
    if (!steps) steps = build(); else closeMovers();
    if (!steps.length) { toast('В модели нет деталей для сборки'); return; }
    saved = { room: S.roomGroup.visible, vis: new Map(S.partMeshes.map((m) => [m, m.visible])) };
    S.roomGroup.visible = false;
    for (const pid of roomPids) setVis(pid, false);
    // детали вне шагов (не попали в модули) — скрыть, чтобы не мешали
    const inSteps = new Set(allPids);
    for (const m of S.partMeshes) if (!inSteps.has(m.userData.pid)) m.visible = false;
    S.asmOn = true;
    document.body.classList.add('asm-on');
    if (!bar) makeBar(); else bar.hidden = false;
    addEventListener('keydown', onKey);
    lastModule = null;
    firstFly = true;
    placeAll(0);
    if (!jumpTo(num)) go(0);
    document.querySelector('#hint')?.classList.remove('show');
    toast('Сборка по шагам: «Далее» — следующий шаг', 2400);
  }
  function jumpTo(num) {
    if (!num) return false;
    let k = steps.findIndex((s) => s.module.num === num);
    if (k < 0) k = steps.findIndex((s) => s.module.num && (num.startsWith(s.module.num + '.') || s.module.num.startsWith(num + '.')));
    if (k < 0) { toast(`Блок ${num} не найден — сборка с начала`, 2500); return false; }
    stopPlay();
    lastModule = null;
    go(k);
    return true;
  }
  function close() {
    if (!S.asmOn) return;
    stopPlay();
    finishAnim(false);
    for (const [pid, p] of base) node.get(pid)?.position.copy(p);
    if (saved) { for (const [m, v] of saved.vis) m.visible = v; S.roomGroup.visible = saved.room; saved = null; }
    S.asmOn = false;
    document.body.classList.remove('asm-on');
    if (bar) bar.hidden = true;
    removeEventListener('keydown', onKey);
    if (/(?:#|&)a\b/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
    S.shadowsDirty?.(); S.wake?.(800);
  }
  return { open, close, tick, busy: () => !!anim, get steps() { return steps || (steps = build()); } };
}
