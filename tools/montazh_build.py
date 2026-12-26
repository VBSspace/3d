# -*- coding: utf-8 -*-
"""Монтажная 3D-ссылка (техническая) — данные из выгрузки «Схема сборки — выгрузка» Базиса.

Запуск:  python tools/montazh_build.py <папка выгрузки> --slug p26-kukhnya-radiusnaya [--push]
Результат: <slug>/montazh/  model.glb (Draco, по узлу на деталь/фурнитуру, повторы — одна сетка)
                             info.json (дерево, детали, крепёж, отверстия, привязки)
                             index.html
Имя/адрес клиента в файлы не пишутся (правило просмотрщика).
"""
import json, math, os, re, sys, argparse, collections, subprocess
import numpy as np
import trimesh

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, r'C:\Users\User\Desktop\Схема сборки bvsspace')
from wrl2glb import GLB, decimate, build_primitive  # noqa: E402
import schema_sborki as S  # noqa: E402

UP = np.array([0, 1.0, 0])
FACADE = re.compile(r'фасад|двер', re.I)
HOLE = re.compile(r'^Отверстие', re.I)
SERVICE_BLOCK = re.compile(r'^(Конфирмат|Шкант|Эксцентрик|Отверстие)', re.I)


def nz(v):
    v = np.asarray(v, float)
    n = np.linalg.norm(v)
    return v / n if n > 1e-9 else v


def r1(x):
    return float(round(float(x), 1))


def fmt(x):
    x = round(float(x), 1)
    return ('%g' % x).replace('.', ',')


# ---------------------------------------------------------------- категории
def category(p):
    c, nm, mat = p['cls'], (p.get('name') or ''), (p.get('mat') or '')
    if c == 'TFastener':
        return 'hole' if HOLE.match(nm) else 'fast'
    if c == 'TFurnPanel':
        T = p.get('T') or 0
        if re.search(r'столешн', nm, re.I):
            return 'counter'
        if T and T <= 5:
            return 'back'
        if FACADE.search(nm) or re.search(r'эмаль|мдф|стекл', mat, re.I):
            return 'front'
        return 'carcass'
    if c == 'TExtrusionBody':
        return 'profile'
    if c in ('TImportedAsm', 'TImportedMesh'):
        return 'appliance'
    return 'hw'


def fast_kind(name):
    n = name.lower()
    if 'конфирмат' in n:
        return 'confirmat'
    if 'шкант' in n:
        return 'dowel'
    if 'minifix' in n or 'эксцентрик' in n:
        return 'minifix'
    if 'полкодерж' in n:
        return 'shelfpin'
    if HOLE.match(name):
        return 'hole'
    return 'other'


def hole_dims(name):
    """«Отверстие глухое_d3x2 мм.» → (3, 2); «сквозное_d3» → (3, None)."""
    m = re.search(r'd(\d+(?:[.,]\d+)?)(?:x(\d+(?:[.,]\d+)?))?', name or '')
    if not m:
        return None, None
    d = float(m.group(1).replace(',', '.'))
    h = float(m.group(2).replace(',', '.')) if m.group(2) else None
    return d, h



# ---------------------------------------------------------------- библиотека крепления фурнитуры (официальные данные)
BLUM_LBX = 'https://publications.blum.com/2024/catalogue/en/248/'
BLUM_LBX_MD = 'https://d2.blum.com/services/BEC003/lbx0001-md-013_md_dok_bau_$sall_$aof_$v5.pdf'
LIB = [
    # LEGRABOX, профиль корпуса 40 кг: позиции от передней кромки корпуса (Blum MD-013, каталог 2024/25 стр. 248)
    {'re': r'направляющ.*LEGRABOX.*40\s*кг.*НД=(400|450|500)', 'row': 10.0,
     'pos': [(19, 'A*'), (37, 'AB'), (69, 'AB'), (243, 'A'), (261, 'AB'), (293, 'AB')]},
    {'re': r'направляющ.*LEGRABOX.*40\s*кг.*НД=(550|600)', 'row': 10.0,
     'pos': [(19, 'A*'), (37, 'AB'), (69, 'AB'), (243, 'A'), (261, 'AB'), (293, 'AB'), (357, 'AB')]},
]
LBX_NOTE = ('<b>Крепление по Blum</b> (профиль 40 кг): позиции — от передней кромки корпуса, отступ направляющей 4 мм.<br>'
            '<b>A</b> — шуруп ДСП Ø4×15, во все отмеченные отверстия. <b>B</b> — системный винт Ø6×14,5 (661.1450.HG) — '
            'только в отверстия системы 32: 37, 69, 261, 293{x}. <b>*</b> — по желанию Blum можно заменить шурупом.<br>'
            'Номера на модели — позиции Blum (высота ряда схематично); отверстия, которые сверлит Базис, — в таблице выше. '
            '<a href="' + BLUM_LBX_MD + '" target="_blank" rel="noopener">Инструкция Blum MD-013</a> · '
            '<a href="' + BLUM_LBX + '" target="_blank" rel="noopener">каталог, стр. 248</a>')

# ---------------------------------------------------------------- геометрия деталей
class Panel:
    def __init__(self, p):
        fr = p['fr']
        self.p = p
        self.O = np.array(fr['o'], float)
        self.X, self.Y, self.Z = (np.array(fr[k], float) for k in ('x', 'y', 'z'))
        self.lmin, self.lmax = np.array(fr['lmin'], float), np.array(fr['lmax'], float)
        self.b0, self.b1 = np.array(p['box'][0], float), np.array(p['box'][1], float)

    def local(self, P):
        d = np.asarray(P, float) - self.O
        return np.array([d @ self.X, d @ self.Y, d @ self.Z])

    def world(self, l):
        return self.O + self.X * l[0] + self.Y * l[1] + self.Z * l[2]

    def inside(self, P, tol=0.3):
        P = np.asarray(P, float)
        if (P < self.b0 - 1).any() or (P > self.b1 + 1).any():
            return False
        l = self.local(P)
        return bool((l >= self.lmin - tol).all() and (l <= self.lmax + tol).all())


def edge_name(v, front, right):
    """Сторона по мировому направлению v: верх/низ/перед/зад/право/лево."""
    v = nz(v)
    c = {'верх': v @ UP, 'низ': -(v @ UP), 'перед': v @ front, 'зад': -(v @ front),
         'право': v @ right, 'лево': -(v @ right)}
    return max(c, key=c.get)


EDGE_GEN = {'верх': 'верхнего', 'низ': 'нижнего', 'перед': 'переднего', 'зад': 'заднего',
            'право': 'правого', 'лево': 'левого'}


def pos_text(pan, l2, front, right, from_front=False):
    """Привязка точки на детали: «50 от переднего края · 37 от нижнего»."""
    out = []
    for k, ax in ((0, pan.X), (1, pan.Y)):
        a, b = l2[k] - pan.lmin[k], pan.lmax[k] - l2[k]
        if from_front and edge_name(-ax, front, right) in ('перед', 'зад'):
            a, b = (a, 1e9) if edge_name(-ax, front, right) == 'перед' else (1e9, b)
        if a <= b:
            out.append((a, edge_name(-ax, front, right)))
        else:
            out.append((b, edge_name(ax, front, right)))
    out.sort(key=lambda t: 0 if t[1] in ('перед', 'зад') else 1)
    return ' · '.join('%s от %s' % (fmt(d), EDGE_GEN[e]) for d, e in out)


def drawing(pan, rec, cc, front, right):
    p = pan.p
    segs = S.contour_loops(p)
    if not segs:
        return None
    pc = (pan.b0 + pan.b1) / 2
    inner = cc is None or (np.asarray(cc) - pc) @ pan.Z >= 0
    mir = 1.0 if inner else -1.0
    pts = np.concatenate([np.array(sg[1], float) for sg in segs]) * np.array([mir, 1.0])
    ROTS = [np.array([[1, 0], [0, 1]]), np.array([[0, 1], [-1, 0]]), np.array([[-1, 0], [0, -1]]), np.array([[0, -1], [1, 0]])]

    def sides_of(R):
        out = {}
        for key, dv in {'l': (-1, 0), 'r': (1, 0), 'b': (0, -1), 't': (0, 1)}.items():
            lq = R.T @ np.array(dv, float)          # направление листа → локальное (с зеркалом)
            out[key] = edge_name(nz(pan.X * lq[0] * mir + pan.Y * lq[1]), front, right)
        return out
    vertical = abs(pan.Z @ UP) < 0.5
    best = None
    for k, R in enumerate(ROTS):
        sd = sides_of(R)
        q = pts @ R.T
        ext = q.max(0) - q.min(0)
        score = 0
        if vertical:
            score += 10 if sd['t'] == 'верх' else 0
            score += 2 if sd['l'] in ('перед', 'лево') and sd['r'] in ('зад', 'право') else 0
        else:
            score += 10 if sd['b'] == 'перед' else 0
            score += 2 if sd['l'] == 'лево' else 0
        score += 1 if ext[0] >= ext[1] else 0
        if best is None or score > best[0]:
            best = (score, R, sd, q.min(0), ext)
    _, R, sides, mn, ext = best
    W, H = float(ext[0]), float(ext[1])

    def L2(q):
        return R @ (np.asarray(q, float)[:2] * np.array([mir, 1.0])) - mn
    butts = {b['i']: b for b in p.get('butts') or []}
    segs_out = []
    for i, spts, arc in segs:
        flat, last = [], None
        for j, q in enumerate(spts):
            v = L2(q)
            if last is not None and j < len(spts) - 1 and np.linalg.norm(v - last) < 2.0:
                continue
            last = v
            flat += [round(float(v[0]), 1), round(float(v[1]), 1)]
        bt = butts.get(i)
        segs_out.append({'p': flat, 'e': round(float(bt.get('t') or 0.5), 1) if bt else 0})
    T = float(pan.lmax[2] - pan.lmin[2])
    zmid = (pan.lmin[2] + pan.lmax[2]) / 2
    hl = []
    for k, ho in enumerate(rec.get('holes') or []):
        if not ho.get('p'):
            continue
        l = pan.local(ho['p'])
        v = L2(l)
        w_ = ho.get('w') or ''
        if w_.startswith('торец'):
            face = 'e'
        elif 'насквозь' in w_:
            face = 't'
        else:
            face = 'n' if (l[2] > zmid) == (mir > 0) else 'f'
        za = (pan.lmax[2] - l[2]) if mir > 0 else (l[2] - pan.lmin[2])   # от стороны А (вид изнутри)
        hl.append([k, round(float(v[0]), 1), round(float(v[1]), 1), face, round(float(za), 1)])
    return {'W': round(float(W), 1), 'H': round(float(H), 1), 'T': round(T, 1), 'segs': segs_out, 'hl': hl,
            'sides': sides, 'view': 'вид изнутри корпуса' if cc is not None else 'вид с лица'}


# ---------------------------------------------------------------- основной разбор
def build(folder, out_dir, title):
    model = S.Model(folder)
    parts = model.parts
    byid = {p['id']: p for p in parts}
    mod_of_key = {m['key']: m for m in model.modules}

    # фронт каждого модуля
    fronts = {}
    for m in model.modules:
        prod = [p for p in m['parts'] if p['cls'] != 'TFastener']
        try:
            f = S.front_dir(model, prod) if prod else np.array([0, 0, 1.0])
        except Exception:
            f = np.array([0, 0, 1.0])
        fronts[m['key']] = nz(f)
    gfront = nz(S.front_dir(model, [p for p in parts if p['cls'] != 'TFastener']))
    # блок без задней стенки (доборы, фальш-планки, двери отдельно): перед — по нормали его фасадов, а не по габариту
    for m in model.modules:
        if any(category(p) == 'back' for p in m['parts']):
            continue
        ar = np.zeros(3)
        for p in m['parts']:
            if category(p) == 'front' and p.get('fr') and p.get('box'):
                s_ = sorted(np.array(p['box'][1], float) - np.array(p['box'][0], float))
                ar += np.abs(nz(p['fr']['z'])) * float(s_[1] * s_[2])
        if ar.sum() > 0 and nz(ar) @ np.abs(gfront) > 0.9:
            fronts[m['key']] = gfront

    mod_center = {m['key']: (np.array(m['box'][0]) + np.array(m['box'][1])) / 2 for m in model.modules if m.get('box')}

    # центр «своего» узла: ближайший блок-предок, где ≥3 деталей (ящик — центр ящика, не всего шкафа)
    by_prefix = collections.defaultdict(list)
    for q in parts:
        if q['cls'] == 'TFurnPanel' and q.get('box'):
            pth = tuple(q.get('path') or ())
            for k in range(1, len(pth) + 1):
                by_prefix[pth[:k]].append(q)
    ctx_cache = {}

    NB = collections.defaultdict(list)
    for x in parts:
        if x['cls'] != 'TFastener' and x.get('box'):
            pth = tuple(x.get('path') or ())
            for k in range(1, len(pth) + 1):
                NB[pth[:k]].append(x)

    def near_center(q):
        """Центр соседей детали (касаются её, тот же блок) — для ящиков с одинаковыми путями."""
        if not q.get('box'):
            return None
        b0, b1 = np.array(q['box'][0]) - 30, np.array(q['box'][1]) + 30
        cs = []
        for x in NB.get(tuple(q.get('path') or ()), []):
            if x is q or not x.get('box'):
                continue
            a0, a1 = np.array(x['box'][0]), np.array(x['box'][1])
            if (a1 >= b0).all() and (a0 <= b1).all():
                cs.append((a0 + a1) / 2)
        if len(cs) < 2:
            return None
        return sum(cs) / len(cs)

    def ctx_center(q):
        # фасад, стоящий лицом вперёд: изнанка всегда со стороны корпуса — даже если двери лежат отдельным блоком
        # (тогда центр блока в той же плоскости и сторона по нему не определяется)
        if category(q) == 'front' and q.get('fr') and q.get('box'):
            f = fronts.get(q.get('mod'), gfront)
            if abs(nz(q['fr']['z']) @ f) > 0.7:
                return (np.array(q['box'][0], float) + np.array(q['box'][1], float)) / 2 - f * 300
        nb = near_center(q)
        if nb is not None:
            return nb
        pth = tuple(q.get('path') or ())
        if pth in ctx_cache:
            return ctx_cache[pth]
        c = None
        while pth:
            ps = by_prefix.get(pth, [])
            if len(ps) >= 3:
                c = sum((np.array(x['box'][0]) + np.array(x['box'][1])) / 2 for x in ps) / len(ps)
                break
            pth = pth[:-1]
        ctx_cache[tuple(q.get('path') or ())] = c
        return c

    def face_side(pan, side_v):
        c = ctx_center(pan.p)
        if c is None:
            c = mod_center.get(pan.p.get('mod'))
        if c is None:
            return ''
        pc = (pan.b0 + pan.b1) / 2
        return 'внутренняя сторона' if (c - pc) @ side_v > 0 else 'наружная сторона'

    def frame_of(p):
        f = fronts.get(p.get('mod'), gfront)
        return f, nz(np.cross(UP, f))

    panels = [Panel(p) for p in parts if p['cls'] in ('TFurnPanel', 'TExtrusionBody') and p.get('fr') and p.get('box')]
    ppanel = {pan.p['id']: pan for pan in panels}

    # ---- крепёж → отверстия в деталях
    holes = collections.defaultdict(list)   # id детали → [..]
    links = collections.defaultdict(set)
    fasts = []
    ftypes = {}
    mirror_of = {}
    # образец сетки каждого типа: у парной фурнитуры (направляющие Л/П) вторая — зеркальная по своей оси X,
    # одной сеткой на обе стороны её рисовать нельзя (правая вылезает вперёд сквозь фасад)
    samples = {}
    for p in parts:
        if p['cls'] == 'TFastener' and p.get('fr') and p.get('obj'):
            samples.setdefault((p['name'] or '').strip(), p)

    def mirrored(p, smp):
        if smp is None or smp is p:
            return False
        a0, a1 = p['fr']['lmin'], p['fr']['lmax']
        b0, b1 = smp['fr']['lmin'], smp['fr']['lmax']
        return (abs(a0[0] + b1[0]) < 0.6 and abs(a1[0] + b0[0]) < 0.6 and abs(a0[0] - b0[0]) > 5
                and all(abs(a0[k] - b0[k]) < 0.6 and abs(a1[k] - b1[k]) < 0.6 for k in (1, 2)))

    for p in parts:
        if p['cls'] != 'TFastener' or not p.get('fr'):
            continue
        fr = p['fr']
        name = (p['name'] or '').strip()
        smp = samples.get(name)
        mir = mirrored(p, smp)
        if mir:
            name += ' (зеркальная)'
        kind = fast_kind(name)
        O = np.array(fr['o'], float)
        X = nz(fr['x'])
        L0, L1 = float(fr['lmin'][0]), float(fr['lmax'][0])
        if name not in ftypes:
            ftypes[name] = {'name': name, 'kind': kind, 'art': p.get('art') or ''}
            if mir:
                mirror_of[name] = smp
        rec = {'t': name, 'o': [r1(x) for x in O], 'x': [round(float(x), 4) for x in X],
               'y': [round(float(x), 4) for x in nz(fr['y'])], 'z': [round(float(x), 4) for x in nz(fr['z'])],
               'l0': r1(L0), 'l1': r1(L1),
               'mod': '/'.join(p.get('mod') or ()), 'id': p['id']}
        fasts.append(rec)
        # отрезок крепежа по деталям
        if kind == 'hole':
            d, h = hole_dims(name)
            depth = h if h else max(1.0, L1 - L0)
            seg = [(O, O + X * depth)]
            dia = d
        else:
            seg = [(O + X * L0, O + X * L1)]
            dia = None
        # точное пересечение отрезка с деталью (метод плит в локальных осях детали)
        hit = []
        for a, b in seg:
            lo, hi = np.minimum(a, b) - 1, np.maximum(a, b) + 1
            for pan in panels:
                if (hi < pan.b0).any() or (lo > pan.b1).any():
                    continue
                la, lb = pan.local(a), pan.local(b)
                dv = lb - la
                t0, t1 = 0.0, 1.0
                for k in range(3):
                    mn, mx = pan.lmin[k] - 0.05, pan.lmax[k] + 0.05
                    if abs(dv[k]) < 1e-9:
                        if la[k] < mn or la[k] > mx:
                            t0, t1 = 1.0, 0.0
                            break
                        continue
                    u0, u1 = (mn - la[k]) / dv[k], (mx - la[k]) / dv[k]
                    if u0 > u1:
                        u0, u1 = u1, u0
                    t0, t1 = max(t0, u0), min(t1, u1)
                if t1 <= t0:
                    continue
                L = float(np.linalg.norm(b - a))
                if (t1 - t0) * L < 1.0:    # касание поверхности (крепёж соседнего корпуса) — не отверстие
                    continue
                hit.append((t0, pan.p['id'], a + (b - a) * t0, a + (b - a) * t1))
        hit.sort(key=lambda h: h[0])
        hit = collections.OrderedDict((h[1], [h[2], h[3]]) for h in hit)
        ids = list(hit)
        if kind != 'hole':
            for i in ids:
                for j in ids:
                    if i != j:
                        links[i].add(j)
        rec['in'] = ids
        for k, pid in enumerate(ids):
            pan = ppanel[pid]
            pts = hit[pid]
            a, b = pts[0], pts[-1]
            depth = round(max(0.0, float(np.linalg.norm(b - a)) - 0.1) * 2) / 2
            face = abs(X @ pan.Z) > 0.7
            # вход в деталь — со стороны головы/начала крепежа
            def bd(P):
                q = pan.local(P)
                return float(min((q - pan.lmin).min(), (pan.lmax - q).min()))
            ent = a if (kind == 'confirmat' or bd(a) <= bd(b)) else b   # вход — конец на поверхности детали
            l = pan.local(ent)
            if kind == 'confirmat':
                dd = 7.0 if face else 5.0
                tname = 'Конфирмат 7×50'
            elif kind == 'dowel':
                dd = 8.0
                tname = 'Шкант 8×30'
            elif kind == 'minifix':
                dd = 8.0
                tname = 'Minifix 15 — стержень'
            elif kind == 'hole':
                dd = dia or 0
                tname = name.replace('Отверстие ', '').split('(')[0].strip()
            else:
                dd = 0
                tname = name
            f, r = frame_of(byid[pid])
            T = float(pan.lmax[2] - pan.lmin[2])
            if face and depth >= T - 0.6:
                depth = T
                side_v = pan.Z if (l[2] > (pan.lmin[2] + pan.lmax[2]) / 2) else -pan.Z
                where = 'пласть, насквозь, вход с ' + ('внутренней' if 'внутр' in face_side(pan, side_v) else 'наружной') + ' стороны'
                pos = pos_text(pan, l, f, r)
            elif face:
                side_v = pan.Z if (l[2] > (pan.lmin[2] + pan.lmax[2]) / 2) else -pan.Z
                where = 'пласть, ' + face_side(pan, side_v)
                pos = pos_text(pan, l, f, r)
            else:
                # торец: какая кромка и привязка вдоль неё
                dl = [l[0] - pan.lmin[0], pan.lmax[0] - l[0], l[1] - pan.lmin[1], pan.lmax[1] - l[1]]
                k2 = int(np.argmin(dl))
                ev = [-pan.X, pan.X, -pan.Y, pan.Y][k2]
                where = 'торец ' + {'верх': 'верхний', 'низ': 'нижний', 'перед': 'передний', 'зад': 'задний',
                                     'право': 'правый', 'лево': 'левый'}[edge_name(ev, f, r)]
                along = 1 if k2 < 2 else 0
                ax = pan.Y if along == 1 else pan.X
                a0, a1 = l[along] - pan.lmin[along], pan.lmax[along] - l[along]
                pos = ('%s от %s' % (fmt(a0), EDGE_GEN[edge_name(-ax, f, r)])) if a0 <= a1 else \
                      ('%s от %s' % (fmt(a1), EDGE_GEN[edge_name(ax, f, r)]))
                pos += ' · по центру толщины'
            if kind == 'minifix' and k == 0 and face is False:
                pass
            holes[pid].append({'t': tname, 'd': r1(dd), 'h': r1(depth), 'w': where, 'pos': pos,
                               'with': [byid[j].get('num') or byid[j].get('title') or byid[j]['name'] for j in ids if j != pid][:2],
                               'f': len(fasts) - 1, 'p': [r1(x) for x in ent]})
        if kind == 'minifix' and ids:
            # корпус эксцентрика Ø15 в пласти детали, где центр крепежа
            cam = next((pid for pid in ids if ppanel[pid].inside(O)), ids[0])
            pan = ppanel[cam]
            Yd = nz(fr['y'])
            dep = abs(float(fr['lmin'][1]))
            f, r = frame_of(byid[cam])
            l = pan.local(O)
            holes[cam].append({'t': 'Minifix 15 — корпус', 'd': 15.0, 'h': r1(dep),
                               'w': 'пласть', 'pos': pos_text(pan, l, f, r), 'with': [], 'f': len(fasts) - 1,
                               'p': [r1(x) for x in O]})

    # ---- присадка из Базиса (выгрузка v2): ровно то, что Базис сверлит в деталь (как для ЧПУ) —
    # крепёж, чашки петель, планки, метки направляющих, EXPANDO. Если есть — заменяет расчёт по крепежу.
    uid2f = {byid[r['id']].get('uid'): i for i, r in enumerate(fasts)}
    hw_by_name = collections.defaultdict(list)
    for q in parts:
        if q['cls'] not in ('TFastener', 'TFurnPanel', 'TExtrusionBody') and q.get('box'):
            hw_by_name[(q['name'] or '').strip()].append(q)

    def hw_owner(own, P):
        best, bd = None, 1e9
        for q in hw_by_name.get((own or '').strip(), []):
            c = (np.array(q['box'][0]) + np.array(q['box'][1])) / 2
            dd = float(np.linalg.norm(c - P))
            if dd < bd:
                best, bd = q, dd
        return best if bd < 400 else None

    SIDE_EDGE = {'верх': 'верхний', 'низ': 'нижний', 'перед': 'передний', 'зад': 'задний', 'право': 'правый', 'лево': 'левый'}
    n_drill = 0
    for p in parts:
        if not p.get('drill') or p['id'] not in ppanel:
            continue
        pan = ppanel[p['id']]
        f, r = frame_of(p)
        T = float(pan.lmax[2] - pan.lmin[2])
        out = []
        for h in p['drill']:
            P = np.array(h['pos'], float)
            dv = nz(h['dir'])
            l = pan.local(P)
            face = abs(dv @ pan.Z) > 0.7
            d, dep = float(h['d'] or 0), float(h['h'] or 0)
            fi = uid2f.get(h.get('fuid'))
            FN, own = (h.get('f') or '').strip(), (h.get('own') or '').strip()
            fastener = not re.match(r'(Отверстие|\d+x\d+|Вырез)', FN, re.I)
            q = None if (fi is not None and fastener) else hw_owner(own, P)
            if fastener:
                t = re.sub(r'\s+', ' ', FN).replace('х', '×')
                if q is not None:
                    t += ' — ' + (q.get('title') or q['name'])
            else:
                t = own or FN
            if face and dep >= T - 0.5:
                where = 'пласть, насквозь, вход с ' + ('внутренней' if 'внутр' in face_side(pan, -dv) else 'наружной') + ' стороны'
                pos = pos_text(pan, l, f, r)
            elif face:
                where = 'пласть, ' + face_side(pan, -dv)
                pos = pos_text(pan, l, f, r, from_front=bool(q is not None and re.search(r'направляющ', q['name'] or '', re.I)))
            else:
                where = 'торец ' + SIDE_EDGE[edge_name(-dv, f, r)]
                dl = [l[0] - pan.lmin[0], pan.lmax[0] - l[0], l[1] - pan.lmin[1], pan.lmax[1] - l[1]]
                along = 1 if int(np.argmin(dl)) < 2 else 0
                ax = pan.Y if along == 1 else pan.X
                a0, a1 = l[along] - pan.lmin[along], pan.lmax[along] - l[along]
                pos = ('%s от %s' % (fmt(a0), EDGE_GEN[edge_name(-ax, f, r)])) if a0 <= a1 else \
                      ('%s от %s' % (fmt(a1), EDGE_GEN[edge_name(ax, f, r)]))
                off = l[2] - pan.lmin[2]
                pos += ' · по центру толщины' if abs(off - T / 2) < 0.6 else ' · %s от пласти' % fmt(min(off, T - off))
            if fi is not None:
                wth = [byid[j].get('num') or byid[j].get('title') or byid[j]['name'] for j in fasts[fi].get('in', []) if j != p['id']][:2]
            elif q is not None:
                wth = [re.split(r'[,(]', q.get('title') or q['name'])[0].strip()]
            else:
                wth = []
            rec = {'t': t, 'd': r1(d), 'h': r1(dep), 'w': where, 'pos': pos, 'with': wth,
                   'f': fi if fi is not None else -1, 'p': [r1(x) for x in P], 'dir': [round(float(x), 3) for x in dv]}
            if q is not None:
                rec['hw'] = q['id']
            if h.get('ok') is False:
                rec['bad'] = True
            out.append(rec)
        holes[p['id']] = out
        n_drill += len(out)
    if n_drill:   # выгрузка с присадкой: у детали без сверления отверстий нет (расчётные по крепежу не показываем)
        for p in parts:
            if p['id'] in ppanel and not p.get('drill'):
                holes[p['id']] = []
        print('присадка из Базиса: %d отв.' % n_drill)

    # ---- фурнитура: деталь-основа и привязка
    def host_of(p):
        b0, b1 = np.array(p['box'][0]) - 1.5, np.array(p['box'][1]) + 1.5
        best, ba = None, 0
        vert = bool(re.search(r'направляющ|петл|планка', p['name'] or '', re.I))
        for pan in panels:
            if pan.p['id'] == p['id'] or pan.p['cls'] != 'TFurnPanel':
                continue
            if vert and abs(pan.Z @ UP) > 0.7:
                continue
            lo, hi = np.maximum(b0, pan.b0), np.minimum(b1, pan.b1)
            d = hi - lo
            if (d < 0).any():
                continue
            a = sorted(d)[1] * sorted(d)[2]
            if a > ba:
                best, ba = pan, a
        return best

    def hw_mount(p, pan):
        f, r = frame_of(p)
        b0, b1 = np.array(p['box'][0]), np.array(p['box'][1])
        out = []
        for k, ax in ((0, pan.X), (1, pan.Y)):
            lo = min(pan.local(b0)[k], pan.local(b1)[k])
            hi = max(pan.local(b0)[k], pan.local(b1)[k])
            a, b = lo - pan.lmin[k], pan.lmax[k] - hi
            if a <= b:
                out.append((a, edge_name(-ax, f, r)))
            else:
                out.append((b, edge_name(ax, f, r)))
            if abs(ax @ UP) > 0.7:   # по высоте — всегда от низа детали
                out[-1] = (lo - pan.lmin[k], edge_name(-ax, f, r)) if (-ax @ UP) < 0 else (pan.lmax[k] - hi, edge_name(ax, f, r))
        out.sort(key=lambda t: 0 if t[1] in ('перед', 'зад') else 1)
        return ' · '.join('%s от %s края' % (fmt(max(0, d)), EDGE_GEN[e]) for d, e in out)

    def lib_screws(p, pan, rec):
        L = next((L for L in LIB if re.search(L['re'], p['name'] or '', re.I)), None)
        if L is None:
            return
        f, r = frame_of(p)
        b0, b1 = np.array(p['box'][0], float), np.array(p['box'][1], float)
        # передняя кромка корпуса = передняя грань детали-основы
        fe = max(pan.b0 @ f, pan.b1 @ f)
        # сторона направляющей, прилегающая к детали: грань бокса, ближайшая к средней плоскости детали
        pc = (pan.b0 + pan.b1) / 2
        n = pan.Z if abs(pan.Z @ (pc - (b0 + b1) / 2)) > 0 else pan.Z
        side = 1.0 if ((b0 + b1) / 2 - pc) @ pan.Z > 0 else -1.0
        face = max(pan.b0 @ pan.Z, pan.b1 @ pan.Z) if side > 0 else min(pan.b0 @ pan.Z, pan.b1 @ pan.Z)
        y = b1[1] - L['row']
        out = []
        for d, kind in L['pos']:
            P = (b0 + b1) / 2
            P = P + f * ((fe - d) - P @ f)
            P = P + pan.Z * (face - P @ pan.Z)
            P[1] = y
            out.append({'p': [r1(x) for x in P], 'n': [round(float(x), 3) for x in pan.Z * side], 'k': kind, 'd': d})
        rec['screws'] = out
        rec['note'] = LBX_NOTE.replace('{x}', ', 357' if any(d == 357 for d, _ in L['pos']) else '')

    # ---- дерево
    nodes = {(): {'k': '', 'n': title, 'c': [], 'p': []}}
    order = []

    def node(path):
        path = tuple(path)
        if path in nodes:
            return nodes[path]
        par = node(path[:-1])
        nm = path[-1]
        m = mod_of_key.get(path)
        disp = nm
        if m and m.get('num'):
            pn = S.parse_num(nm)
            disp = '%s %s' % (m['num'], pn[1] if pn else nm)
        nd = {'k': '/'.join(path), 'n': disp, 'c': [], 'p': []}
        if m:
            nd['mod'] = m.get('num')
        nodes[path] = nd
        par['c'].append(nd)
        return nd

    fidx = {r['id']: i for i, r in enumerate(fasts)}
    info_parts = {}
    for p in parts:
        cat = category(p)
        path = list(p.get('path') or [])
        if cat in ('fast', 'hole'):
            # крепёж — в узел «Крепёж» ближайшего не-служебного блока
            while path and SERVICE_BLOCK.match(path[-1]):
                path.pop()
            nd = node(path)
            nd.setdefault('f', []).append(fidx.get(p['id']))
            continue
        nd = node(path)
        nd['p'].append(p['id'])
        f, r = frame_of(p)
        rec = {'n': p.get('title') or p['name'], 'num': p.get('num'), 'cat': cat, 'cls': p['cls'],
               'art': p.get('art') or '', 'mod': (mod_of_key.get(p.get('mod')) or {}).get('num'),
               'blk': (p.get('path') or [''])[-1]}
        b0, b1 = np.array(p['box'][0]), np.array(p['box'][1])
        rec['box'] = [r1(x) for x in list(b0) + list(b1)]
        if p['cls'] == 'TFurnPanel':
            cw, ch, T = p.get('cw') or 0, p.get('ch') or 0, p.get('T') or 0
            rec['size'] = [r1(max(cw, ch)), r1(min(cw, ch)), r1(T)]
            rec['mat'] = p.get('mat') or ''
            rec['matArt'] = p.get('matArt') or ''
            # кромка по сторонам
            pan = ppanel.get(p['id'])
            eds = []
            if pan is not None:
                cont = {e['i']: e for e in p.get('contour') or []}
                cx = (pan.lmin[0] + pan.lmax[0]) / 2
                cy = (pan.lmin[1] + pan.lmax[1]) / 2
                for bt in p.get('butts') or []:
                    e = cont.get(bt['i'])
                    if not e:
                        continue
                    mx = (np.array(e['a']) + np.array(e['b'])) / 2
                    v = pan.X * (mx[0] - cx) + pan.Y * (mx[1] - cy)
                    eds.append({'side': edge_name(v, f, r), 'len': r1(e.get('len') or 0),
                                't': bt.get('t'), 'mat': bt.get('mat') or '', 'art': bt.get('art') or ''})
            rec['edges'] = eds
            rec['cuts'] = [c.get('name') for c in p.get('cuts') or []]
            rec['holes'] = holes.get(p['id'], [])
            rec['links'] = sorted(links.get(p['id'], []))
        elif p['cls'] == 'TExtrusionBody':
            d = sorted((b1 - b0).tolist(), reverse=True)
            rec['size'] = [r1(x) for x in d]
            rec['mat'] = p.get('mat') or ''
            rec['holes'] = holes.get(p['id'], [])
        else:
            d = sorted((b1 - b0).tolist(), reverse=True)
            rec['size'] = [r1(x) for x in d]
            pan = host_of(p)
            if pan is not None:
                rec['host'] = pan.p['id']
                rec['mount'] = hw_mount(p, pan)
                lib_screws(p, pan, rec)
        info_parts[p['id']] = rec

    # чистка дерева: пустые узлы вон, сортировка по номеру
    def clean(nd):
        nd['c'] = [c for c in (clean(c) for c in nd['c']) if c]
        if 'f' in nd:
            nd['f'] = [i for i in nd['f'] if i is not None]
        if not nd['c'] and not nd['p'] and not nd.get('f'):
            return None
        nd['c'].sort(key=lambda c: (0, S.num_key(c['mod'])) if c.get('mod') else (1, ()))
        return nd
    tree = clean(nodes[()])

    # ---- геометрия → GLB
    glb = GLB(draco=True)
    COL = {'carcass': (0.91, 0.89, 0.85), 'front': (0.80, 0.84, 0.89), 'back': (0.95, 0.94, 0.92),
           'counter': (0.55, 0.52, 0.48), 'profile': (0.72, 0.74, 0.78), 'hw': (0.55, 0.58, 0.63),
           'appliance': (0.66, 0.68, 0.71), 'fast': (0.80, 0.45, 0.20)}
    mats = {k: glb.material(k, {'color': v, 'rough': 0.8, 'metal': 0.0}) for k, v in COL.items()}
    shared = {}   # (имя, n вершин) → индекс сетки (повторяющаяся фурнитура)
    tri_total = 0
    for p in parts:
        cat = category(p)
        if cat in ('fast', 'hole'):
            continue
        m = model.mesh(p)
        if m is None or not len(m.faces):
            continue
        V = np.asarray(m.vertices, float)
        F = np.asarray(m.faces)
        fr = p.get('fr')
        use_local = cat in ('hw', 'appliance') and fr is not None
        if use_local:
            O = np.array(fr['o'], float)
            R = np.stack([nz(fr['x']), nz(fr['y']), nz(fr['z'])])   # строки — оси
            VL = (V - O) @ R.T
            key = (p['name'], len(V), tuple(np.round(VL.min(0), 0)), tuple(np.round(VL.max(0), 0)))
        else:
            VL = V
            key = None
        if key is not None and key in shared:
            mi = shared[key]
        else:
            T = VL[F]
            if cat in ('hw', 'appliance') and len(F) > 1500:
                T = decimate(T, 1.2 if len(F) < 8000 else 1.6)
            if not len(T):
                continue
            pos, nrm, uv, idx = build_primitive(T, None, None, crease_deg=40)
            tri_total += len(idx) // 3
            glb.mesh(p['id'], [(pos, nrm, None, idx, mats[cat])])
            mi = len(glb.g['meshes']) - 1
            glb.g['nodes'].pop()
            glb.g['nodes'][0]['children'].pop()
            if key is not None:
                shared[key] = mi
        nd = {'name': p['id'], 'mesh': mi}
        if use_local:
            O = np.array(fr['o'], float) / 1000.0
            X, Y, Z = nz(fr['x']), nz(fr['y']), nz(fr['z'])
            nd['matrix'] = [float(X[0]), float(X[1]), float(X[2]), 0, float(Y[0]), float(Y[1]), float(Y[2]), 0,
                            float(Z[0]), float(Z[1]), float(Z[2]), 0, float(O[0]), float(O[1]), float(O[2]), 1]
        glb.g['nodes'].append(nd)
        glb.g['nodes'][0]['children'].append(len(glb.g['nodes']) - 1)

    # крепёж — по одной сетке на тип (из образца), экземпляры ставит просмотрщик
    for name, ft in ftypes.items():
        smp = mirror_of.get(name) or samples.get(name)
        ft['mesh'] = None
        if smp is None:
            continue
        m = model.mesh(smp)
        if m is None or not len(m.faces):
            continue
        fr = smp['fr']
        O = np.array(fr['o'], float)
        R = np.stack([nz(fr['x']), nz(fr['y']), nz(fr['z'])])
        T = ((np.asarray(m.vertices, float) - O) @ R.T)[np.asarray(m.faces)]
        if name in mirror_of:
            T = (T * np.array([-1.0, 1.0, 1.0]))[:, ::-1]   # зеркало + обход граней обратно наружу
        if len(T) > 600:
            T = decimate(T, 0.8)
        pos, nrm, uv, idx = build_primitive(T, None, None, crease_deg=40)
        glb.mesh('fast:' + name, [(pos, nrm, None, idx, mats['fast'])])
        glb.g['nodes'].pop()
        glb.g['nodes'][0]['children'].pop()
        ft['mesh'] = len(glb.g['meshes']) - 1
        ft['meshName'] = 'fast:' + name

    # ящики со сквозной нумерацией (1.10, 1.11 … у всех ящиков модуля одинаковые): собираем по блокам «Ящик»
    # внутри покупных направляющих — новый ящик начинается, когда номер детали повторился
    cur, cnt = {}, collections.Counter()
    for p in parts:
        pth, rec = p.get('path') or [], info_parts.get(p['id'])
        if rec is None or p['cls'] == 'TFastener' or not rec.get('mod'):
            continue
        num, m = rec.get('num') or '', rec['mod']
        if re.match(r'^ящик\b', pth[-1] if pth else '', re.I) and p['cls'] == 'TFurnPanel':
            if len(num.split('.')) != len(m.split('.')) + 1:
                continue
            if m not in cur or num in cur[m]['nums']:
                cnt[m] += 1
                cur[m] = {'u': '%s-%d' % (m, cnt[m]), 'nums': set(), 'y0': p['box'][0][1], 'y1': p['box'][1][1]}
            c = cur[m]
            c['nums'].add(num)
            c['y0'], c['y1'] = min(c['y0'], p['box'][0][1]), max(c['y1'], p['box'][1][1])
            rec['u'] = c['u']
        elif m in cur and rec['cat'] == 'hw' and re.search(r'направляющ', p['name'] or '', re.I):
            yc = (p['box'][0][1] + p['box'][1][1]) / 2
            if cur[m]['y0'] - 5 <= yc <= cur[m]['y1'] + 5:
                rec['u'] = cur[m]['u']

    # чертёж детали: контур, кромка, отверстия в координатах листа (вид изнутри, длинной стороной — горизонтально)
    for pid, rec in info_parts.items():
        pan = ppanel.get(pid)
        if pan is None:
            continue
        try:
            dw = drawing(pan, rec, ctx_center(pan.p), *frame_of(pan.p))
        except Exception as e:  # noqa: BLE001
            print('чертёж не построен:', pid, e)
            dw = None
        if dw:
            rec['dw'] = dw

    os.makedirs(out_dir, exist_ok=True)
    glb.save(os.path.join(out_dir, 'model.glb'))
    info = {'asm': 1, 'title': title, 'front': [round(float(x), 4) for x in gfront], 'tree': tree,
            'parts': info_parts, 'fasts': fasts, 'ftypes': list(ftypes.values())}
    # помещение (стены, пол) — габарит слоя «Помещение» из выгрузки
    try:
        raw = json.load(open(os.path.join(folder, 'data.json'), encoding='utf-8'))
        for b in raw.get('blocks', []):
            if re.match(r'^\s*\d*\s*Помещение', b.get('name') or '') and b.get('box'):
                (x0, y0, z0), (x1, y1, z1) = b['box']
                info['room'] = [round(x0, 1), round(y0, 1), round(z0, 1), round(x1, 1), round(y1, 1), round(z1, 1)]
                break
    except Exception as e:
        print('помещение не прочитано:', e)
    with open(os.path.join(out_dir, 'info.json'), 'w', encoding='utf-8') as f:
        json.dump(info, f, ensure_ascii=False, separators=(',', ':'))
    return len(info_parts), len(fasts), tri_total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('folder')
    ap.add_argument('--slug', required=True)
    ap.add_argument('--title', default='')
    ap.add_argument('--push', action='store_true')
    a = ap.parse_args()
    out = os.path.join(REPO, a.slug, 'montazh')
    title = a.title
    if not title:
        try:
            title = json.load(open(os.path.join(REPO, a.slug, 'model.json'), encoding='utf-8')).get('title') or a.slug
        except Exception:
            title = a.slug
    n, nf, tri = build(a.folder, out, title)
    tpl = open(os.path.join(REPO, 'montazh', 'index.tpl.html'), encoding='utf-8').read()
    v = str(int(os.path.getmtime(os.path.join(REPO, 'montazh', 'app.js'))))
    with open(os.path.join(out, 'index.html'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(tpl.replace('{{TITLE}}', title).replace('{{V}}', v))
    print('Готово: объектов %d, крепежа %d, треугольников %d, GLB %.1f МБ' % (
        n, nf, tri, os.path.getsize(os.path.join(out, 'model.glb')) / 1e6))
    if a.push:
        subprocess.run(['git', '-C', REPO, 'add', '-A'], check=True)
        subprocess.run(['git', '-C', REPO, 'commit', '-qm', 'Монтаж 3D: ' + title], check=False)
        subprocess.run(['git', '-C', REPO, 'push', '-q'], check=True)


if __name__ == '__main__':
    main()
