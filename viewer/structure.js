// «Структура» — только для мастера: модули → детали с номерами, номера на модели, поиск, «только этот модуль».
// Номера берутся из названий Базиса («2.1 Боковина левая», «2 Нижний …», «Поз. 1 — …»);
// где номера нет — ставятся по порядку внутри модуля и помечаются как автоматические.
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const NUM = /^(\d+(?:\.\d+)*)\.?\s+(.+)$/;
const POZ = /^Поз\.\s*(\d+)\s*[—–-]?\s*(.*)$/i;
const SERVICE = /^(Анимация|Ящик|Дверь|Направляющие|Помещение)$/i;
const NUMBERED_KINDS = new Set(['panel', 'facade']);

function parseNum(name) {
  const s = String(name || '').trim();
  let m = s.match(NUM);
  if (m) return { num: m[1], rest: m[2] };
  m = s.match(POZ);
  if (m) return { num: m[1], rest: m[2] || s };
  return null;
}
const numKey = (n) => String(n).split('.').map((x) => x.padStart(4, '0')).join('.');

/** Строит модули и детали из model.json. */
export function buildStructure(data) {
  const blocks = new Map((data.blocks || []).map((b) => [b.id, b]));
  const pathOf = (bid) => {
    const out = [];
    let b = blocks.get(bid);
    while (b) { out.unshift(b); b = blocks.get(b.parent); }
    return out;
  };
  const modules = new Map();
  const order = [];
  const getModule = (key, block, num, name) => {
    if (!modules.has(key)) {
      modules.set(key, { key, block, num, auto: false, name, parts: [], hw: new Map(), pids: new Set() });
      order.push(key);
    }
    return modules.get(key);
  };
  // блоки, в которых лежат детали напрямую
  const direct = new Set(data.parts.map((p) => p.block));
  // число вложенных пронумерованных блоков («2.1» внутри «2»)
  const subCount = new Map();
  for (const b of blocks.values()) {
    const pb = blocks.get(b.parent), a = pb && parseNum(pb.name), c = parseNum(b.name);
    if (a && c && c.num.startsWith(a.num + '.')) subCount.set(pb.id, (subCount.get(pb.id) || 0) + 1);
  }
  // крупные детали: свои и во всём поддереве блока; обёртка — своих ≤ 2, а внутри ≥ 2 блока с ≥ 2 крупными
  const ownPanels = new Map(), treePanels = new Map(), kids = new Map();
  for (const b of blocks.values()) if (blocks.has(b.parent)) {
    if (!kids.has(b.parent)) kids.set(b.parent, []);
    kids.get(b.parent).push(b.id);
  }
  // крупная деталь/изделие, а не крепёж: длина ≥ 300 (так же в схеме сборки)
  const big = (p) => Math.max(...(p.size || [0])) >= 300;
  for (const p of data.parts) {
    if (!big(p)) continue;
    ownPanels.set(p.block, (ownPanels.get(p.block) || 0) + 1);
    for (let b = blocks.get(p.block); b; b = blocks.get(b.parent)) treePanels.set(b.id, (treePanels.get(b.id) || 0) + 1);
  }
  const isWrapper = (id) => (ownPanels.get(id) || 0) <= 2 &&
    (kids.get(id) || []).filter((c) => (treePanels.get(c) || 0) >= 2).length >= 2 &&
    (kids.get(id) || []).some((c) => parseNum(blocks.get(c).name)); // «5 Ниша ПММ» → ПММ + дверь — не обёртка
  const blockIndex = new Map((data.blocks || []).map((b, i) => [b.id, i]));
  for (const p of data.parts) {
    const path = pathOf(p.block);
    // модуль — первый (сверху) блок с номером; если номеров нет — блок под корнем
    let mi = path.findIndex((b) => parseNum(b.name));
    // блок-обёртка без своих деталей («2 Прихожая» → «2.1 …» → «2.1.1 Поз. 7 …» → «2.1.1.1 Корпус …»):
    // спускаемся по вложенной нумерации до блока, где лежат детали (14.12.2026, p25)
    let nestBreak = false;
    while (mi >= 0 && mi + 1 < path.length && !direct.has(path[mi].id)) {
      const a = parseNum(path[mi].name), b = parseNum(path[mi + 1].name);
      if (!a || !b || !b.num.startsWith(a.num + '.')) { nestBreak = true; break; }
      // один вложенный блок со своими деталями («4 Посудомойка» → «4.1 Фасад») — модуль остаётся прежним
      if ((subCount.get(path[mi].id) || 0) < 2 && direct.has(path[mi + 1].id)) break;
      mi++;
    }
    // 16.12.2026 (p26): обёртки с невложенными номерами («2 Правая стена» → «1 Нижний гарнитур» → «1 Угловой шкаф»):
    // модуль — шкаф, номер «<номер обёртки>.<по порядку>» (как в схеме сборки)
    let wrapTop = null;
    if (mi >= 0 && (nestBreak || isWrapper(path[mi].id))) {
      while (mi + 1 < path.length && isWrapper(path[mi].id) && (treePanels.get(path[mi + 1].id) || 0) >= 2) { if (!wrapTop) wrapTop = path[mi]; mi++; }
    }
    let mod = mi >= 0 ? path[mi] : null;
    if (wrapTop && mod) {
      const m = getModule(mod.id, mod, null, (parseNum(mod.name) || { rest: mod.name }).rest);
      m.wrapTop = wrapTop;
    }
    if (!mod) mod = path.length > 1 ? path[1] : path[0];
    if (mod && SERVICE.test(mod.name)) mod = path[0];
    const pn = mod ? parseNum(mod.name) : null;
    const m = getModule(mod ? mod.id : '_', mod, pn ? pn.num : null, mod ? (pn ? pn.rest : mod.name) : 'Прочее');
    m.pids.add(p.id);
    if (NUMBERED_KINDS.has(p.kind)) {
      const n = parseNum(p.name);
      m.parts.push({ pid: p.id, num: n ? n.num : null, auto: !n, name: n ? n.rest : p.name, size: p.size, material: p.material, kind: p.kind });
    } else {
      const label = p.name.replace(NUM, '$2');
      const h = m.hw.get(label) || { name: label, count: 0, pids: [] };
      h.count++;
      h.pids.push(p.id);
      m.hw.set(label, h);
    }
  }
  const list = order.map((k) => modules.get(k));
  // шкафы внутри обёрток: «<номер обёртки>.<по порядку в дереве Базиса>» (16.12.2026, p26)
  const byWrap = new Map();
  for (const m of list) if (m.wrapTop) {
    if (!byWrap.has(m.wrapTop.id)) byWrap.set(m.wrapTop.id, []);
    byWrap.get(m.wrapTop.id).push(m);
  }
  for (const ms of byWrap.values()) {
    // по порядку в дереве Базиса; сами обёртки (профиль Gola, крепления) — в конце (как в схеме сборки)
    ms.sort((a, b) => (isWrapper(a.block.id) - isWrapper(b.block.id)) ||
      ((blockIndex.get(a.block.id) ?? 0) - (blockIndex.get(b.block.id) ?? 0)));
    const wn = parseNum(ms[0].wrapTop.name).num;
    ms.forEach((m, i) => { m.num = `${wn}.${i + 1}`; m.name = (parseNum(m.block.name) || { rest: m.block.name }).rest; });
  }
  // автономера модулей: после самого большого номера
  let maxMod = Math.max(0, ...list.filter((m) => m.num && /^\d+$/.test(m.num)).map((m) => +m.num));
  for (const m of list) {
    if (!m.num && m.parts.length) { m.num = String(++maxMod); m.auto = true; }
    // автономера деталей внутри модуля
    let maxK = Math.max(0, ...m.parts.filter((p) => p.num && p.num.startsWith(m.num + '.')).map((p) => +p.num.split('.')[1] || 0));
    for (const p of m.parts) if (!p.num) p.num = `${m.num}.${++maxK}`;
    m.parts.sort((a, b) => numKey(a.num).localeCompare(numKey(b.num)));
  }
  list.sort((a, b) => (a.num ? numKey(a.num) : 'zzzz').localeCompare(b.num ? numKey(b.num) : 'zzzz'));
  return list;
}

export function initStructure(ctx) {
  const { S, camera, controls, renderer, el, esc, toast, flyTo, select, partObject, applyMaterials, closePops } = ctx;
  const modules = buildStructure(S.data);
  const byPid = new Map();
  for (const m of modules) {
    for (const p of m.parts) byPid.set(p.pid, { ...p, module: m });
    for (const h of m.hw.values()) for (const pid of h.pids) byPid.set(pid, { pid, num: null, name: h.name, module: m });
  }
  S.partNum = (pid) => byPid.get(pid)?.num || null;

  // ---------- панель
  const sheet = el('aside', 'sheet', '<header><b>Структура</b><button class="x" aria-label="Закрыть">×</button></header><div class="body"></div>');
  sheet.id = 'struct';
  document.body.append(sheet);
  sheet.querySelector('.x').onclick = () => sheet.classList.remove('show');
  sheet.addEventListener('pointerdown', (e) => e.stopPropagation());
  const body = sheet.querySelector('.body');
  const anyAuto = modules.some((m) => m.auto || m.parts.some((p) => p.auto));
  body.innerHTML = `
    <div class="form"><input id="st-q" placeholder="Номер или название, например 2.7" autocomplete="off"></div>
    <div class="st-tools"><button id="st-nums">Номера на модели</button><button id="st-all">Показать всё</button></div>
    <div id="st-list"></div>
    ${anyAuto ? '<p class="where">Серым — номера, поставленные автоматически (в Базисе у детали номера нет).</p>' : ''}`;
  const listEl = body.querySelector('#st-list');
  const fmtSize = (s) => (s ? s.join(' × ') : '');
  const short = (m) => (m ? m.replace(/^EGGER\s+/, '').replace(/[«»]/g, '') : '');
  function render(q = '') {
    const ql = q.trim().toLowerCase();
    listEl.innerHTML = '';
    for (const m of modules) {
      const parts = m.parts.filter((p) => !ql || p.num.startsWith(ql) || p.name.toLowerCase().includes(ql));
      const hw = [...m.hw.values()].filter((h) => !ql || h.name.toLowerCase().includes(ql));
      const modHit = !ql || (m.num || '') === ql || (m.name || '').toLowerCase().includes(ql);
      if (!parts.length && !hw.length && !modHit) continue;
      const box = el('div', 'st-mod' + (ql ? ' open' : ''));
      const head = el('div', 'st-head', `<span class="st-num${m.auto ? ' auto' : ''}">${esc(m.num || '·')}</span><span class="st-name">${esc(m.name)}</span>`);
      const only = el('button', 'st-only', S.isolated === m.key ? 'Все' : 'Только этот');
      only.onclick = (e) => { e.stopPropagation(); S.isolated === m.key ? showAll() : isolate(m); render(qEl.value); };
      const eye = el('button', 'st-only st-eye' + (hidden.has(m.key) ? ' off' : ''), hidden.has(m.key) ? 'Показать' : 'Скрыть');
      eye.onclick = (e) => { e.stopPropagation(); toggleHide(m); render(qEl.value); };
      head.append(eye, only);
      if (hidden.has(m.key)) box.classList.add('hid');
      head.onclick = () => { box.classList.toggle('open'); if (!hidden.has(m.key)) flyToBox(boxOf(S.partMeshes.filter((x) => x.visible && m.pids.has(x.userData.pid)))); };
      box.append(head);
      const ul = el('div', 'st-parts');
      for (const p of (modHit && !parts.length ? m.parts : parts)) {
        const row = el('div', 'st-row', `<span class="st-num${p.auto ? ' auto' : ''}">${esc(p.num)}</span>` +
          `<span class="st-name">${esc(p.name)}<small>${esc(fmtSize(p.size))}${p.material ? ' · ' + esc(short(p.material)) : ''}</small></span>`);
        row.onclick = () => focusPart(p.pid);
        ul.append(row);
      }
      if (hw.length) {
        const hrow = el('div', 'st-hw', '<b>Фурнитура и техника</b>');
        for (const h of hw) {
          const r = el('div', 'st-hwi', `${esc(h.name)}${h.count > 1 ? ` <span>× ${h.count}</span>` : ''}`);
          r.onclick = () => focusPart(h.pids[0]);
          hrow.append(r);
        }
        ul.append(hrow);
      }
      box.append(ul);
      listEl.append(box);
    }
    if (!listEl.children.length) listEl.innerHTML = '<div class="empty">Ничего не найдено</div>';
  }
  // ---------- скрыть / показать модуль (для монтажа)
  const hidden = new Set();
  function applyHidden() {
    for (const x of S.partMeshes) {
      const m = byPid.get(x.userData.pid)?.module;
      if (m && hidden.has(m.key)) x.visible = false;
    }
    S.shadowsDirty?.(); S.wake?.();
  }
  function toggleHide(m) {
    if (S.isolated) showAll();
    if (hidden.has(m.key)) {
      hidden.delete(m.key);
      for (const x of S.partMeshes) if (m.pids.has(x.userData.pid)) x.visible = true;
    } else hidden.add(m.key);
    applyHidden();
    refreshNums();
  }
  const qEl = body.querySelector('#st-q');
  qEl.oninput = () => render(qEl.value);
  qEl.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    const q = qEl.value.trim().toLowerCase();
    const hit = [...byPid.values()].find((p) => p.num === q) ||
      [...byPid.values()].find((p) => p.num && p.num.startsWith(q)) ||
      [...byPid.values()].find((p) => p.name.toLowerCase().includes(q));
    if (hit) focusPart(hit.pid); else toast('Не нашёл «' + qEl.value + '»');
  };
  body.querySelector('#st-all').onclick = () => { showEverything(); render(qEl.value); };
  body.querySelector('#st-nums').onclick = () => { toggleNums(); };
  render();

  // ---------- камера к детали / модулю
  function boxOf(objs) {
    const b = new THREE.Box3();
    for (const o of objs) if (o) b.expandByObject(o);
    return b;
  }
  function flyToBox(b, k = 1.6) {
    if (b.isEmpty()) return;
    const c = b.getCenter(new THREE.Vector3());
    const r = Math.max(b.getSize(new THREE.Vector3()).length() / 2, 0.12);
    const dir = camera.position.clone().sub(controls.target).normalize();
    const d = (r / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2))) * k;
    flyTo({ pos: c.clone().addScaledVector(dir, d), target: c, fov: camera.fov }, 0.8);
  }
  function focusPart(pid) {
    const info = byPid.get(pid);
    if (info && S.isolated && S.isolated !== info.module.key) showAll();
    const mesh = partObject(pid);
    if (!mesh) return;
    mesh.updateMatrixWorld(true);
    const b = boxOf([mesh]);
    flyToBox(b, 2.2);
    select({ object: mesh, point: b.getCenter(new THREE.Vector3()) });
    if (innerWidth < 640) sheet.classList.remove('show');   // на телефоне — освободить экран
  }

  // ---------- только этот модуль
  let saved = null;
  function isolate(m) {
    if (!saved) saved = { room: S.roomGroup.visible, vis: new Map(S.partMeshes.map((x) => [x, x.visible])) };
    for (const x of S.partMeshes) x.visible = m.pids.has(x.userData.pid);
    S.roomGroup.visible = false;
    S.isolated = m.key;
    S.shadowsDirty?.(); S.wake?.();
    flyToBox(boxOf(S.partMeshes.filter((x) => x.visible)));
    refreshNums();
    toast(`Показан только модуль ${m.num || ''} ${m.name}`, 1800);
  }
  function showAll() {
    if (saved) {
      for (const [x, v] of saved.vis) x.visible = v;
      S.roomGroup.visible = saved.room;
      saved = null;
    }
    S.isolated = null;
    S.shadowsDirty?.(); S.wake?.();
    refreshNums();
  }
  function showEverything() {
    showAll();
    if (hidden.size) {
      for (const x of S.partMeshes) { const m = byPid.get(x.userData.pid)?.module; if (m && hidden.has(m.key)) x.visible = true; }
      hidden.clear();
      S.shadowsDirty?.(); S.wake?.();
      refreshNums();
    }
  }

  // ---------- номера на модели
  let nums = [];
  function refreshNums() {
    for (const o of nums) { o.element.remove(); o.parent?.remove(o); }
    nums = [];
    if (!S.showNums) return;
    for (const m of modules) {
      if ((S.isolated && S.isolated !== m.key) || hidden.has(m.key)) continue;
      for (const p of m.parts) {
        const mesh = partObject(p.pid);
        if (!mesh) continue;
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        const chip = el('div', 'numchip' + (p.auto ? ' auto' : ''), esc(p.num));
        chip.title = p.name;
        chip.addEventListener('pointerdown', (e) => e.stopPropagation());
        chip.onclick = (e) => { e.stopPropagation(); focusPart(p.pid); };
        const o = new CSS2DObject(chip);
        mesh.geometry.boundingBox.getCenter(o.position);
        mesh.add(o);
        nums.push(o);
      }
    }
  }
  function toggleNums() {
    S.showNums = !S.showNums;
    refreshNums();
    body.querySelector('#st-nums').classList.toggle('on', S.showNums);
  }

  // ---------- ссылка на блок из схемы сборки: #m=2.1.2.1 (подсборка 2.1.2.1.1 → её модуль)
  function isolateNum(num) {
    let m = modules.find((x) => x.num === num);
    if (!m) m = modules.filter((x) => x.num && num.startsWith(x.num + '.')).sort((a, b) => b.num.length - a.num.length)[0];
    // номер обёртки («2» → шкафы 2.1, 2.2 …) — показать их все
    if (!m) {
      const sub = modules.filter((x) => x.num && x.num.startsWith(num + '.'));
      if (sub.length) m = { key: 'grp' + num, num, name: '', pids: new Set(sub.flatMap((x) => [...x.pids])) };
    }
    if (!m) { toast(`Блок ${num} не найден`, 2500); return false; }
    showEverything();
    isolate(m);
    return true;
  }

  return {
    isolateNum,
    clientView() { showEverything(); if (S.showNums) toggleNums(); },
    open() { closePops(); document.querySelector('#notes')?.classList.remove('show'); render(qEl.value); sheet.classList.add('show'); },
    showAll: showEverything, toggleNums,
  };
}
