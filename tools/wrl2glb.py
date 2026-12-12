# -*- coding: utf-8 -*-
"""Конвертер: .wrl из Базиса (+ .wrl стен по замеру) -> model.glb + model.json.

  python wrl2glb.py МЕБЕЛЬ.wrl [--room СТЕНЫ.wrl] --out ПАПКА [--title "Постирочная"]

model.glb  — геометрия в метрах (Y вверх), одна нода на деталь (имя ноды = id детали),
             текстуры внутри, сжатие Draco (KHR_draco_mesh_compression).
model.json — детали (имя по-русски, габарит, материал, блок), дерево блоков,
             двери (ось петель a–b, угол), выдвижные (направление, ход), помещение.
"""
import argparse
import glob
import io
import json
import math
import os
import re
import struct
import sys
import xml.etree.ElementTree as ET

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import wrl_reader  # noqa: E402
from translit import rus  # noqa: E402

BAZIS_TEX = os.path.expanduser(r'~\Documents\Bazis\Текстуры')
FRAG_DIR = os.path.expanduser(r'~\Documents\Bazis\Фрагменты')   # «… — части.json» техники: как открывается дверца (09.12.2026)
APPL_DOOR_NODE = re.compile(r'^(Lyuk|Dver[a-z]*)_(.+)$', re.I)    # «Люк <артикул>» / «Дверца <артикул>» фрагмента техники

_appl_cache = None


def appliance_doors():
    """Артикул (только буквы-цифры, нижний регистр) -> как открывается дверца прибора (из «… — части.json» фрагментов)."""
    global _appl_cache
    if _appl_cache is None:
        _appl_cache = {}
        for f in glob.glob(os.path.join(FRAG_DIR, '**', '*части.json'), recursive=True):
            try:
                j = json.load(io.open(f, encoding='utf-8-sig'))
            except Exception:
                continue
            if j.get('art') and j.get('door_axis') in ('X', 'Y'):
                _appl_cache[re.sub(r'[^0-9a-z]', '', j['art'].lower())] = {
                    'axis': j['door_axis'], 'side': j.get('door_side') or 'right',
                    'angle': float(j.get('door_angle') or 90), 'fronts': bool(j.get('fronts'))}
    return _appl_cache

SKIP_NODE = re.compile(r'^(Otverstie|Liniya_styka|Gabaritnaya_ramka|Otv\.|Zona_ustanovki)', re.I)   # «Зона установки» техники (полупрозрачные ниши/вырезы) — для мастера, не клиенту (09.12.2026)
HARDWARE = re.compile(r'^(Petlya|Podpyatnik|Opora|Ruchka|Napravlyayushch|Zashch|Zamok|Shtanga|'
                      r'Kreplenie|Konfirmat|Evrovint|Ekstsentrik|Polkoderzhatel|Ogranichitel|Dovodchik|'
                      r'Kronshteyn|Nozhka|Profil|Truba|Shtangoderzhatel|Tolkatel|Push|Tip)', re.I)
DOOR = re.compile(r'^(Dver|fasad_[LR]_|\d+(?:\.\d+)+_Fasad(?!.*(?:posudomo|PMM)))', re.I)   # fasad_L/R_… — дверь в алюм. рамке из фрагмента (12.12.2026)   # «Дверь…» или блок фасада с номером «N.k Фасад …» (порядок bvsspace: фасад, петли и ручка — в блоке; ПММ — не дверь)
SLIDE = re.compile(r'(Yashchik|Yashik|Vydvizhn|otkatn|Vykatn)', re.I)
PLATE = re.compile(r'^(Krestoobr|.*otvetnaya_planka)', re.I)
PANELISH = re.compile(r'^(Bok|Dno|Fasad|Frontal|Polk|Stoyk|Krysh|Stenk|St\._|Zadn|Peregorod|Tsokol|'
                      r'Kryshk|Gorizontal|Vertikal|Planka_fasad|Lits)', re.I)
LIGHT = re.compile(r'(FM1|svetodiod|podsvet|s_podsvetk|_LED|LED_|GOLIGHT|svetil.nik|svet_lent)', re.I)
ROOM_NODE = re.compile(r'^(Pomeshchenie|.*pomeshchenie_po_zameru)', re.I)   # блок помещения в модели: «Помещение…» или «<Объект> — помещение по замеру»
APPLIANCES = re.compile(r'^(Tekhnika|Bytovaya_tekhnika)$', re.I)

DOOR_ANGLE = 75          # градусов
SLIDE_PART = 0.8         # ход выдвижного = 80 % глубины
TEX_MAX = 2048           # пикселей по большей стороне (текстуры декоров не уменьшаются)


# ---------------------------------------------------------------- материалы

def load_catalog():
    """Каталоги Базиса (*.xml) -> {имя файла текстуры без расширения: (название, мм X, мм Y)}."""
    cat = {}
    for f in glob.glob(os.path.join(BAZIS_TEX, '**', '*.xml'), recursive=True):
        try:
            root = ET.parse(f).getroot()
        except Exception:
            continue
        for m in root.iter('Material'):
            tex = (m.findtext('Texture') or '').replace('\\', '/')
            if not tex:
                continue
            stem = os.path.splitext(os.path.basename(tex))[0]
            name = m.findtext('Name') or stem
            try:
                ox = float(m.findtext('OffsetX') or 1000) or 1000
                oy = float(m.findtext('OffsetY') or 1000) or 1000
            except ValueError:
                ox = oy = 1000
            cat.setdefault(stem.lower(), (name, ox, oy))
    return cat


def pretty_material(stem, cat):
    """«U211» -> «EGGER U211 «Миндаль бежевый»»."""
    rec = cat.get(stem.lower())
    if not rec:
        return stem
    name = rec[0]
    m = re.search(r'«[^»]+»', name)
    brand = 'EGGER' if 'EGGER' in name.upper() else ''
    for b in ('Кроношпан', 'KRONOSPAN', 'Lamarty', 'BOYARD'):
        if b.lower() in name.lower():
            brand = b
    code = stem
    return ' '.join(x for x in (brand, code, m.group(0) if m else '') if x)


def find_texture(url, wrl_dir):
    """url из .wrl («постирочная_Textures\\U211.jpg») -> путь к файлу."""
    url = url.replace('\\', '/')
    base = os.path.basename(url)
    cands = [os.path.join(wrl_dir, url)]
    for d in glob.glob(os.path.join(wrl_dir, '*_Textures')) + glob.glob(os.path.join(wrl_dir, '*', '*_Textures')):
        cands.append(os.path.join(d, base))
    for c in cands:
        if os.path.isfile(c):
            return c
    hits = glob.glob(os.path.join(BAZIS_TEX, '**', base), recursive=True)
    return hits[0] if hits else None


def jpeg_bytes(path):
    from PIL import Image
    im = Image.open(path).convert('RGB')
    w, h = im.size
    s = min(1.0, TEX_MAX / max(w, h))
    if s < 1:
        im = im.resize((max(1, int(w * s)), max(1, int(h * s))), Image.LANCZOS)
    # размеры кратные 4 не обязательны для WebGL2, но малые текстуры увеличим до 64
    if max(im.size) < 64:
        im = im.resize((64, 64), Image.NEAREST)
    buf = io.BytesIO()
    im.save(buf, 'JPEG', quality=88, optimize=True, progressive=True)
    return buf.getvalue(), im.size


def hexcolor(c):
    return '#%02x%02x%02x' % tuple(int(round(max(0, min(1, v)) * 255)) for v in c)


# ---------------------------------------------------------------- геометрия

def shape_tris(shp):
    """-> (T,3,3) координаты треугольников, мм, мировые."""
    tri = wrl_reader.triangulate(shp['ci'])
    if not len(tri):
        return np.zeros((0, 3, 3))
    idx = shp['ci'][tri]
    idx = np.clip(idx, 0, len(shp['pts']) - 1)
    return shp['pts'][idx]


def molding_tris(shp, wall_z=0.0, depth=15.0):
    """Молдинг на стене (плоские полосы из замера) -> объёмный ступенчатый профиль:
    основание 60 % глубины + валик по центру. Треугольники, мм."""
    ci = list(shp['ci']); P = np.asarray(shp['pts'], float)
    polys, cur = [], []
    for i in ci:
        if i < 0:
            if len(cur) >= 3: polys.append(cur)
            cur = []
        else:
            cur.append(int(i))
    if len(cur) >= 3: polys.append(cur)
    out, seen = [], set()
    for q in polys:
        a, b = P[q].min(0), P[q].max(0)
        wx, wy = b[0] - a[0], b[1] - a[1]
        if wx < 1 or wy < 1:
            continue
        for inset, d in ((0.0, depth * 0.6), (0.3, depth)):
            if wx < wy:
                xa, xb, ya, yb = a[0] + wx * inset, b[0] - wx * inset, a[1], b[1]
            else:
                xa, xb, ya, yb = a[0], b[0], a[1] + wy * inset, b[1] - wy * inset
            k = tuple(int(round(v)) for v in (xa, xb, ya, yb, d))
            if k in seen:
                continue
            seen.add(k)
            z0, z1 = wall_z, wall_z + d
            v = np.array([[xa, ya, z0], [xb, ya, z0], [xb, yb, z0], [xa, yb, z0],
                          [xa, ya, z1], [xb, ya, z1], [xb, yb, z1], [xa, yb, z1]])
            for f in ((4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (1, 2, 6), (1, 6, 5),
                      (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)):
                out.append(v[list(f)])
    return np.array(out) if out else np.zeros((0, 3, 3))


def decimate(T, cell):
    """Кластеризация вершин: сетка cell мм, вырожденные треугольники отбрасываются."""
    if cell <= 0 or not len(T):
        return T
    P = T.reshape(-1, 3)
    q = np.round(P / cell).astype(np.int64)
    _, inv, cnt = np.unique(q, axis=0, return_inverse=True, return_counts=True)
    inv = inv.reshape(-1)
    sums = np.zeros((cnt.size, 3))
    np.add.at(sums, inv, P)
    C = sums / cnt[:, None]
    I = inv.reshape(-1, 3)
    ok = (I[:, 0] != I[:, 1]) & (I[:, 1] != I[:, 2]) & (I[:, 0] != I[:, 2])
    I = I[ok]
    # убрать дубликаты треугольников
    key = np.sort(I, axis=1)
    _, first = np.unique(key, axis=0, return_index=True)
    I = I[np.sort(first)]
    return C[I]


def face_normals(T):
    n = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
    a = np.linalg.norm(n, axis=1)
    return n, a


def relief_normals(fn, a, k=3.0, lo=0.5, hi=25.0, cap=40.0):
    """Фрезеровка фасада: пологие скосы (несколько градусов к лицу) почти не видны на экране.
    Усиливаем наклон их нормалей в k раз (только для света, геометрия не меняется),
    чтобы клиент видел форму профиля — скос, валик, поле."""
    D = fn[int(np.argmax(a))]                      # нормаль самой большой грани = лицо/тыл фасада
    c = fn @ D
    s = np.where(c < 0, -1.0, 1.0)
    Ds = D[None, :] * s[:, None]                   # лицо или тыл — по стороне грани
    cc = np.abs(c)
    th = np.degrees(np.arccos(np.clip(cc, -1, 1)))
    m = (th > lo) & (th < hi)
    if not m.any():
        return fn
    t = fn[m] - Ds[m] * cc[m][:, None]
    t /= np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-12)
    th2 = np.radians(np.minimum(th[m] * k, cap))
    out = fn.copy()
    out[m] = Ds[m] * np.cos(th2)[:, None] + t * np.sin(th2)[:, None]
    return out


def build_primitive(T, Minv, uvinfo, crease_deg=35.0, relief=False):
    """Треугольники (мм) -> индексированная сетка (м): pos, nrm, uv|None, idx."""
    n, a = face_normals(T)
    keep = a > 1e-6
    T, n, a = T[keep], n[keep], a[keep]
    if not len(T):
        return None
    fn = n / a[:, None]
    fn_geo = fn
    if relief:
        fn = relief_normals(fn, a)
        n = fn * a[:, None]
        crease_deg = min(crease_deg, 10.0)
    P = T.reshape(-1, 3)
    # сглаживание нормалей с порогом излома
    key = np.round(P * 100).astype(np.int64)
    _, pid = np.unique(key, axis=0, return_inverse=True)
    pid = pid.reshape(-1)
    # Сглаживание только между гранями, близкими по направлению (угол < crease_deg).
    # Раньше в точке складывались все грани — стенки фрезеровки наклоняли нормаль
    # лицевой плоскости, и на фасаде шли косые полосы света.
    cf = np.repeat(fn, 3, axis=0)                  # нормаль своей грани у каждого угла
    nw = np.repeat(n, 3, axis=0)                   # нормаль, взвешенная площадью
    cosc = math.cos(math.radians(crease_deg))
    acc = nw.copy()
    order = np.argsort(pid, kind='stable')
    sp = pid[order]
    d = 1
    while d < len(order):
        same = sp[d:] == sp[:-d]
        if not same.any():
            break
        i, j = order[:-d][same], order[d:][same]
        ok = (cf[i] * cf[j]).sum(1) > cosc
        np.add.at(acc, i[ok], nw[j[ok]])
        np.add.at(acc, j[ok], nw[i[ok]])
        d += 1
    N = acc / np.maximum(np.linalg.norm(acc, axis=1, keepdims=True), 1e-12)
    UV = None
    if uvinfo is not None:
        W, H, grain = uvinfo
        L = np.c_[P, np.ones(len(P))] @ Minv.T
        L = L[:, :3]
        ln = fn_geo @ Minv[:3, :3].T
        dom = np.argmax(np.abs(ln), axis=1)
        dom = np.repeat(dom, 3)
        UV = np.zeros((len(P), 2))
        for k in range(3):
            m = dom == k
            if not m.any():
                continue
            others = [i for i in range(3) if i != k]
            if grain in others:
                va = grain
                ua = others[0] if others[1] == grain else others[1]
            else:
                ua, va = others
            UV[m, 0] = L[m, ua] / W
            UV[m, 1] = L[m, va] / H
    # склейка одинаковых вершин
    cols = [np.round(P * 100), np.round(N * 1000)]
    if UV is not None:
        cols.append(np.round(UV * 4096))
    K = np.hstack(cols).astype(np.int64)
    _, uniq, inv = np.unique(K, axis=0, return_index=True, return_inverse=True)
    inv = inv.reshape(-1)
    pos = (P[uniq] / 1000.0).astype(np.float32)
    nrm = N[uniq].astype(np.float32)
    uv = UV[uniq].astype(np.float32) if UV is not None else None
    idx = inv.astype(np.uint32)
    return pos, nrm, uv, idx


# ---------------------------------------------------------------- GLB

class GLB:
    def __init__(self, draco=True):
        self.draco = draco
        self.bin = bytearray()
        self.g = {'asset': {'version': '2.0', 'generator': 'bvsspace wrl2glb'},
                  'scene': 0, 'scenes': [{'nodes': [0]}],
                  'nodes': [{'name': 'model', 'children': []}],
                  'meshes': [], 'materials': [], 'accessors': [], 'bufferViews': [],
                  'buffers': [], 'images': [], 'textures': [], 'samplers': [
                      {'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}]}
        if draco:
            self.g['extensionsUsed'] = ['KHR_draco_mesh_compression']
            self.g['extensionsRequired'] = ['KHR_draco_mesh_compression']
        self.matidx = {}

    def view(self, data, target=None):
        while len(self.bin) % 4:
            self.bin.append(0)
        off = len(self.bin)
        self.bin += data
        bv = {'buffer': 0, 'byteOffset': off, 'byteLength': len(data)}
        if target:
            bv['target'] = target
        self.g['bufferViews'].append(bv)
        return len(self.g['bufferViews']) - 1

    def accessor(self, arr, typ, bv=True, minmax=False, ctype=5126):
        acc = {'componentType': ctype, 'count': int(arr.shape[0]), 'type': typ}
        if bv:
            target = 34963 if typ == 'SCALAR' else 34962
            acc['bufferView'] = self.view(arr.tobytes(), target)
        if minmax:
            acc['min'] = [float(x) for x in arr.min(0)]
            acc['max'] = [float(x) for x in arr.max(0)]
        self.g['accessors'].append(acc)
        return len(self.g['accessors']) - 1

    def material(self, key, spec):
        if key in self.matidx:
            return self.matidx[key]
        m = {'name': key, 'pbrMetallicRoughness': {
            'baseColorFactor': list(spec['color']) + [spec.get('opacity', 1.0)],
            'metallicFactor': spec.get('metal', 0.0), 'roughnessFactor': spec.get('rough', 0.75)}}
        if spec.get('jpeg'):
            bv = self.view(spec['jpeg'])
            self.g['images'].append({'bufferView': bv, 'mimeType': 'image/jpeg', 'name': key})
            self.g['textures'].append({'sampler': 0, 'source': len(self.g['images']) - 1})
            m['pbrMetallicRoughness']['baseColorTexture'] = {'index': len(self.g['textures']) - 1}
        if spec.get('opacity', 1.0) < 1:
            m['alphaMode'] = 'BLEND'
            m['doubleSided'] = not spec.get('single')
        self.g['materials'].append(m)
        self.matidx[key] = len(self.g['materials']) - 1
        return self.matidx[key]

    def mesh(self, name, prims):
        out = []
        for pos, nrm, uv, idx, mat in prims:
            if self.draco:
                import DracoPy
                faces = idx.reshape(-1, 3)
                kw = dict(quantization_bits=14, compression_level=7,
                          normals=nrm.astype(np.float64), normal_quantization_bits=10)
                if uv is not None:
                    kw['tex_coord'] = uv.astype(np.float64)
                    kw['tex_coord_quantization_bits'] = 12
                data = DracoPy.encode(pos.astype(np.float64), faces, **kw)
                bv = self.view(data)
                # номера атрибутов внутри Draco узнаём декодированием
                tname = {0: 'POSITION', 1: 'NORMAL', 3: 'TEXCOORD_0'}
                ids = {}
                for at in DracoPy.decode(data).attributes:
                    if at['attribute_type'] in tname:
                        ids[tname[at['attribute_type']]] = int(at['unique_id'])
                attrs = {}
                attrs['POSITION'] = self.accessor(pos, 'VEC3', bv=False, minmax=True)
                attrs['NORMAL'] = self.accessor(nrm, 'VEC3', bv=False)
                if uv is not None:
                    attrs['TEXCOORD_0'] = self.accessor(uv, 'VEC2', bv=False)
                ind = self.accessor(idx, 'SCALAR', bv=False, ctype=5125)
                out.append({'attributes': attrs, 'indices': ind, 'material': mat, 'mode': 4,
                            'extensions': {'KHR_draco_mesh_compression': {
                                'bufferView': bv, 'attributes': ids}}})
            else:
                attrs = {'POSITION': self.accessor(pos, 'VEC3', minmax=True),
                         'NORMAL': self.accessor(nrm, 'VEC3')}
                if uv is not None:
                    attrs['TEXCOORD_0'] = self.accessor(uv, 'VEC2')
                ind = self.accessor(idx, 'SCALAR', ctype=5125)
                out.append({'attributes': attrs, 'indices': ind, 'material': mat, 'mode': 4})
        self.g['meshes'].append({'name': name, 'primitives': out})
        self.g['nodes'].append({'name': name, 'mesh': len(self.g['meshes']) - 1})
        self.g['nodes'][0]['children'].append(len(self.g['nodes']) - 1)

    def save(self, path):
        while len(self.bin) % 4:
            self.bin.append(0)
        self.g['buffers'] = [{'byteLength': len(self.bin)}]
        js = json.dumps(self.g, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        while len(js) % 4:
            js += b' '
        total = 12 + 8 + len(js) + 8 + len(self.bin)
        with open(path, 'wb') as f:
            f.write(struct.pack('<III', 0x46546C67, 2, total))
            f.write(struct.pack('<II', len(js), 0x4E4F534A))
            f.write(js)
            f.write(struct.pack('<II', len(self.bin), 0x004E4942))
            f.write(self.bin)


# ---------------------------------------------------------------- разбор модели

def build(model_wrl, room_wrl, out_dir, title='', code='', draco=True, door_angle=DOOR_ANGLE,
          log=print):
    os.makedirs(out_dir, exist_ok=True)
    cat = load_catalog()
    log('Читаю', os.path.basename(model_wrl))
    sc = wrl_reader.read(model_wrl)
    nodes = sc.nodes
    wrl_dir = os.path.dirname(os.path.abspath(model_wrl))

    def children_of(uid):
        return [u for u, n in nodes.items() if n['parent'] == uid]

    # ---- 1. какие фигуры к какой детали
    parts = {}          # key -> dict(name, node_uid, shapes, kind, block_uid)
    inline_room = []    # помещение внутри модели (если нет отдельного файла стен)
    order = []
    for shp in sc.shapes:
        path = shp['path']
        if any(SKIP_NODE.match(n) for n, _ in path):
            continue
        # помещение, импортированное прямо в модель мебели: берём стены из отдельного файла
        if any(ROOM_NODE.match(n) for n, _ in path):
            if room_wrl and os.path.isfile(room_wrl):
                continue
            inline_room.append(shp)
            continue
        if not path:
            continue
        # корень «Model» не считаем
        p = [(n, u) for n, u in path if n != 'Model']
        if not p:
            continue
        kind = 'panel'
        cut = len(p)
        sub = ''
        if APPLIANCES.match(p[0][0]):
            cut = min(2, len(p))
            kind = 'appliance'
        else:
            for i, (n, u) in enumerate(p):
                # группа фурнитуры, внутри которой есть ящик/фасад/панели корпуса, — не деталь, идём глубже
                if HARDWARE.match(n) and not any(PANELISH.match(nn) or SLIDE.search(nn) or DOOR.match(nn)
                                                 for nn, _ in p[i + 1:]):
                    cut = i + 1
                    kind = 'hardware'
                    if any(PLATE.match(nn) for nn, _ in p[i + 1:]):
                        sub = 'plate'
                    break
        part_path = p[:cut]
        name_uid = part_path[-1][1]
        key = (name_uid, sub)
        if key not in parts:
            nm = part_path[-1][0]
            parts[key] = {'raw': nm, 'uid': name_uid, 'shapes': [], 'kind': kind, 'sub': sub,
                          'path': part_path}
            order.append(key)
        parts[key]['shapes'].append(shp)

    # ---- 2. материалы
    def mat_of(shp, part):
        if shp['tex']:
            stem = os.path.splitext(os.path.basename(shp['tex']))[0]
            return 'tex:' + stem
        c = shp['color']
        # поддон под мойку (алюминий/нержавейка) — светлый металл, как в жизни (09.12.2026)
        if any(re.match(r'Poddon.*(alyumin|nerzh)', nn, re.I) for nn, _ in part['path']):
            return 'steel'
        # только алюминиевый ФАСАД (рамка INTEGRO); алюминиевый поддон под мойку и пр. — свой цвет (09.12.2026)
        if any(re.search(r'IN09\d|Fasad.*alyuminiev|alyuminiev.*fasad', nn, re.I) for nn, _ in part['path']) and not (
                'stekl' in part['raw'].lower() or shp['transp'] > 0.3):
            return 'blackmetal'       # рамка алюминиевого фасада (INTEGRO чёрный) — матовый чёрный
        if c == (0.0, 1.0, 0.0):      # «зелёная» фурнитура Базиса
            raw = part['raw'].lower()
            if 'stekl' in raw or 'glass' in raw:
                return 'glass'                                            # стекло во вставке фасада
            return 'black' if ('chern' in raw or 'black' in raw or 'onyx' in raw or 'oniks' in raw or '_ons' in raw or 'terra' in raw or 'integro' in raw) else 'steel'   # оникс/терра/INTEGRO — чёрные
        # прозрачное «…стекло…» цветом (бокалы, декор) — чистое стекло, а не мутный пластик (09.12.2026)
        # бокалы/посуда: стенки двойные, много слоёв — тоньше и только лицевая сторона, иначе мутно-белые (09.12.2026)
        if shp['transp'] > 0.3 and any(re.match(r'Bokal|Stakan|Grafin|Posuda_dlya_pokaza', nn, re.I) for nn, _ in part['path']):
            return 'glassthin'
        if shp['transp'] > 0.3 and sum(c) / 3 > 0.6 and any('stekl' in nn.lower() for nn, _ in part['path']):   # тонированное (тёмное) — своим цветом
            return 'glass'
        return 'col:' + hexcolor(c) + (':t%.2f' % shp['transp'] if shp['transp'] > 0 else '')

    mat_specs = {}
    tex_files = {}

    def spec_for(mkey, shp):
        if mkey in mat_specs:
            return mat_specs[mkey]
        if mkey.startswith('tex:'):
            stem = mkey[4:]
            path = find_texture(shp['tex'], wrl_dir)
            rec = cat.get(stem.lower())
            W, H = (rec[1], rec[2]) if rec else (1000.0, 1000.0)
            spec = {'color': (1, 1, 1), 'rough': 0.7, 'W': W, 'H': H, 'label': pretty_material(stem, cat)}
            low = stem.lower()
            if 'стекл' in low or 'glass' in low or shp.get('transp', 0) > 0.3:
                # стекло (текстура «Стекло…» из Базиса) — прозрачное; «белое» — чуть плотнее
                # «Стекло белое» в Базисе = обычное прозрачное (осветлённое) — тоже чистое, не матовое
                spec = {'color': (0.9, 0.95, 0.95), 'rough': 0.02, 'opacity': 0.06, 'label': 'Стекло'}
            elif ('сталь' in low or 'steel' in low) and ('чёрн' in low or 'черн' in low or '9005' in low):
                spec.update(color=(0.015, 0.015, 0.016), metal=0.2, rough=0.5)   # чёрный металл: рамки, петли оникс, ручки
                spec.pop('W')
            elif ('сталь' in low or 'steel' in low) and ('бел' in low or '9016' in low):
                spec.update(color=(0.9, 0.9, 0.88), metal=0.3, rough=0.4)
                spec.pop('W')
            elif 'сталь' in low or 'хром' in low or 'steel' in low:
                spec.update(color=(0.78, 0.79, 0.8), metal=0.9, rough=0.3)
                spec.pop('W')
            elif path:
                spec['jpeg'], spec['px'] = jpeg_bytes(path)
                tex_files[stem] = path
            else:
                log('  нет текстуры', stem)
        elif mkey == 'steel':
            spec = {'color': (0.75, 0.76, 0.78), 'metal': 0.85, 'rough': 0.35, 'label': 'Металл'}
        elif mkey == 'glassthin':
            spec = {'color': (0.78, 0.84, 0.86), 'rough': 0.05, 'opacity': 0.03, 'single': True, 'label': 'Стекло'}
        elif mkey == 'glass':
            spec = {'color': (0.9, 0.95, 0.95), 'rough': 0.02, 'opacity': 0.06, 'label': 'Стекло'}
        elif mkey == 'blackmetal':
            spec = {'color': (0.012, 0.012, 0.013), 'rough': 0.5, 'label': 'Алюминий чёрный'}
        elif mkey == 'black':
            spec = {'color': (0.015, 0.015, 0.015), 'rough': 0.6, 'label': 'Пластик чёрный'}
        else:
            c = shp['color']
            # цвет из Базиса — sRGB; в glTF baseColorFactor — линейный (иначе тёмное выходит серым)
            lin = tuple((v / 12.92) if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c)
            spec = {'color': lin, 'rough': 0.55, 'label': ''}
            if shp['transp'] > 0:
                spec['opacity'] = round(1 - shp['transp'], 3)
        mat_specs[mkey] = spec
        return spec

    # ---- 3. блоки (именованные узлы, не являющиеся деталями)
    part_uids = {pp['uid'] for pp in parts.values()}
    used_uids = set()
    for pp in parts.values():
        for _, u in pp['path']:
            used_uids.add(u)
    block_ids = {}
    blocks = []
    for u in sorted(used_uids):
        n = nodes[u]
        if u in part_uids or n['name'] == 'Model':
            continue
        block_ids[u] = 'b%d' % (len(blocks) + 1)
        blocks.append({'id': block_ids[u], 'uid': u, 'name': rus(n['name']), 'raw': n['name']})
    for b in blocks:
        par = nodes[b['uid']]['parent']
        while par is not None and par not in block_ids:
            par = nodes[par]['parent']
        b['parent'] = block_ids.get(par)

    def block_of(pp):
        for n, u in reversed(pp['path'][:-1]):
            if u in block_ids:
                return block_ids[u]
        return None

    # ---- 4. геометрия деталей
    glb = GLB(draco=draco)
    out_parts = []
    world_min = np.full(3, np.inf)
    world_max = np.full(3, -np.inf)
    fur_min = np.full(3, np.inf)
    fur_max = np.full(3, -np.inf)
    part_bbox = {}
    pid_of_key = {}
    total_tris = 0
    for i, key in enumerate(order):
        pp = parts[key]
        pid = 'p%d' % (i + 1)
        pid_of_key[key] = pid
        M = nodes[pp['uid']]['M']
        Minv = np.linalg.inv(M)
        groups = {}
        # склейка: торец накладки в Базисе служебного зелёного цвета — показываем декором самой детали
        donor = next((s for s in pp['shapes'] if s['tex']), None) if 'skleyka' in pp['raw'].lower() else None
        for shp in pp['shapes']:
            src = donor if (donor is not None and not shp['tex'] and tuple(shp['color']) == (0.0, 1.0, 0.0)) else shp
            mk = mat_of(src, pp)
            T = shape_tris(shp)
            if len(T):
                groups.setdefault(mk, [src, []])[1].append(T)
        allT = np.concatenate([np.concatenate(v[1]) for v in groups.values()]) if groups else None
        if allT is None or not len(allT):
            continue
        P = allT.reshape(-1, 3)
        bmin, bmax = P.min(0), P.max(0)
        L = (np.c_[P, np.ones(len(P))] @ Minv.T)[:, :3]
        lsize = L.max(0) - L.min(0)
        # направление волокна (в .wrl его нет): корпус — вдоль длинной стороны,
        # фасады — вертикально, как принято в мебели
        grain = int(np.argmax(lsize))
        is_facade = pp['kind'] == 'panel' and (pp['raw'].lower().startswith('fasad') or
                                               any(DOOR.match(n) for n, _ in pp['path'][:-1]))
        if is_facade:
            up_local = np.abs(Minv[:3, :3] @ np.array([0.0, 1.0, 0.0]))   # мировая вертикаль в осях детали
            thin = int(np.argmin(lsize))
            cand = int(np.argmax(up_local))
            if cand != thin and up_local[cand] > 0.7:
                grain = cand
        diag = float(np.linalg.norm(bmax - bmin))
        ntri = len(allT)
        cell = 0.0
        if pp['kind'] == 'hardware' and ntri > 1500:
            cell = max(0.8, diag / 120)
        elif pp['kind'] == 'appliance' and ntri > 20000:
            cell = max(1.5, diag / 450)
        elif ntri > 20000:
            cell = max(1.0, diag / 400)
        prims = []
        labels = []
        for mk, (shp0, Ts) in groups.items():
            T = np.concatenate(Ts)
            if cell:
                T = decimate(T, cell)
            spec = spec_for(mk, shp0)
            uvinfo = (spec['W'], spec['H'] * (spec['px'][1] / spec['px'][0]) * (spec['W'] / spec['H']), grain) \
                if spec.get('jpeg') else None
            if uvinfo:
                # картинка покрывает W мм по ширине, высота — по пропорциям картинки
                uvinfo = (spec['W'], spec['W'] * spec['px'][1] / spec['px'][0], grain)
            relief = mk.startswith('tex:') and (pp['kind'] == 'facade' or 'Fasad' in pp['raw'] or 'Фасад' in pp['raw'])
            prim = build_primitive(T, Minv, uvinfo, relief=relief)
            if prim is None:
                continue
            total_tris += len(prim[3]) // 3
            mi = glb.material(mk, spec)
            prims.append(prim + (mi,))
            if spec.get('label'):
                labels.append(spec['label'])
        if not prims:
            continue
        glb.mesh(pid, prims)
        world_min = np.minimum(world_min, bmin)
        world_max = np.maximum(world_max, bmax)
        if pp['kind'] != 'appliance':
            fur_min = np.minimum(fur_min, bmin)
            fur_max = np.maximum(fur_max, bmax)
        part_bbox[pid] = (bmin, bmax)
        raw = pp['raw']
        name = rus(raw)
        if pp['sub'] == 'plate':
            name = 'Ответная планка петли'
        elif raw.lower().startswith('petlya'):
            name = 'Петля ' + ('Blum CLIP top BLUMOTION' if 'BLUMOTION' in raw else '').strip()
        name = re.sub(r'\s+(\d+(\.\d+)?)\s*×\s*(\d+(\.\d+)?)(\s*×\s*\d+(\.\d+)?)?$', '', name) or name
        size = sorted([int(round(v)) for v in lsize], reverse=True)
        kind = pp['kind']
        if kind == 'panel' and (raw.lower().startswith('fasad') or
                                any(DOOR.match(n) or n.lower().startswith('fasad') for n, _ in pp['path'][:-1])):
            kind = 'facade'
        out_parts.append({'id': pid, 'name': name, 'size': size, 'kind': kind,
                          'material': ', '.join(dict.fromkeys(labels)) or None,
                          'block': block_of(pp), '_key': key, '_path': pp['path']})
        if (i + 1) % 20 == 0:
            log('  деталей: %d' % (i + 1))

    # ---- 4б. подсветка: профили FM1, светодиодные ленты, штанги с подсветкой
    for p in out_parts:
        raw = parts[p['_key']]['raw']
        if not (LIGHT.search(raw) or LIGHT.search(p['name'])):
            continue
        bmin, bmax = part_bbox[p['id']]
        ext = bmax - bmin
        if ext.max() < 100:
            continue                      # не протяжённый — не лента
        ax_long, ax_thin = int(np.argmax(ext)), int(np.argmin(ext))
        ax_w = 3 - ax_long - ax_thin
        pc = (bmin + bmax) / 2
        # деталь, в паз или на которую поставлен профиль, — свет идёт от неё наружу
        host, best = None, 0.0
        for q in out_parts:
            if q is p or q['kind'] not in ('panel', 'facade'):
                continue
            qmin, qmax = part_bbox[q['id']]
            ov = np.minimum(bmax, qmax + 2) - np.maximum(bmin, qmin - 2)
            if (ov > 0).all() and np.prod(ov) > best:
                host, best = q, float(np.prod(ov))
        d = np.zeros(3)
        if host is not None:
            hc = (part_bbox[host['id']][0] + part_bbox[host['id']][1]) / 2
            d[ax_thin] = 1.0 if pc[ax_thin] >= hc[ax_thin] else -1.0
        else:
            d[1] = -1.0
        m = re.search(r'(\d{4})\s*[KК]', raw + ' ' + p['name'])
        p['kind'] = 'light'
        p['light'] = {'center': [round(float(v), 1) for v in pc], 'dir': d.tolist(), 'long': ax_long,
                      'len': round(float(ext[ax_long]), 1), 'width': round(float(ext[ax_w]), 1),
                      'depth': round(float(ext[ax_thin]), 1), 'temp': int(m.group(1)) if m else 4000}

    # ---- 5. двери и выдвижные
    front_default = np.array([0.0, 0.0, 1.0])
    movers = []
    mover_of_uid = {}

    def parts_under(uid):
        res = []
        for p in out_parts:
            if any(u == uid for _, u in p['_path']):
                res.append(p)
        return res

    def bbox_of(plist):
        mn = np.full(3, np.inf)
        mx = np.full(3, -np.inf)
        for p in plist:
            a, b = part_bbox[p['id']]
            mn = np.minimum(mn, a)
            mx = np.maximum(mx, b)
        return mn, mx

    def drawer_back(plist, mn, mx):
        """Направление «вперёд» по задней стенке ящика: от неё к центру ящика (или None)."""
        for p in plist:
            if p['kind'] in ('panel', 'facade') and re.match(r'^Зад.*ящ', p['name'], re.I):
                a, b = part_bbox[p['id']]
                e = b - a
                for ax in (0, 2):
                    if e[ax] < 30 and e[2 - ax] > 3 * e[ax]:
                        c = (mn[ax] + mx[ax]) / 2
                        pc = (a[ax] + b[ax]) / 2
                        if abs(pc - c) > 1:
                            v = np.zeros(3); v[ax] = 1.0 if pc < c else -1.0
                            return v
        return None

    def slide_dir(u, n, plist, mn, mx):
        """Куда выдвигается ящик. Если ящик стоит на направляющих — по их длинной стороне, в сторону
        лица ящика; иначе — от центра изделия к ящику; по умолчанию — вперёд (+Z)."""
        # есть задняя стенка ящика («Зад. ст. ящ.») — ящик едет от неё (04.12.2026: стенка 528×58 была
        # больше фальш-ручки, и ящик уезжал назад)
        back = drawer_back(plist, mn, mx)
        if back is not None:
            return back
        # лицо ящика — самая большая вертикальная тонкая панель; ящик едет поперёк неё, в её сторону
        best, best_area, best_ax = None, 0.0, None
        faces = [p for p in plist if 'Фасад' in p['name']]
        for p in (faces or plist):
            if p['kind'] not in ('panel', 'facade'):
                continue
            e = part_bbox[p['id']][1] - part_bbox[p['id']][0]
            for ax in (0, 2):
                if e[ax] < 30 and e[1] >= 30:
                    area = float(np.prod(np.delete(e, ax)))
                    if area > best_area:
                        best, best_area, best_ax = p, area, ax
        if best is not None:
            c = (mn[best_ax] + mx[best_ax]) / 2
            fc = (part_bbox[best['id']][0][best_ax] + part_bbox[best['id']][1][best_ax]) / 2
            if abs(fc - c) > 1:
                v = np.zeros(3); v[best_ax] = 1.0 if fc > c else -1.0
                return v
        return front_default.copy()

    # выдвижные (сначала — чтобы двери внутри знали родителя)
    def _is_slide(nm):
        # модуль «N …» (целый номер) — не ящик, даже если в названии «2 ящика»
        return bool(SLIDE.search(nm)) and not re.match(r'^\d+_', nm)

    def _slide_above(u):
        par = nodes[u]['parent']
        while par is not None:
            if _is_slide(nodes[par]['name']):
                return True
            par = nodes[par]['parent']
        return False

    for u, n in sorted(nodes.items()):
        if _is_slide(n['name']) and u not in part_uids and not _slide_above(u):   # вложенный выдвижной едет с внешним
            plist = parts_under(u)
            if not plist:
                continue
            # вложенный выдвижной внутри другого — допускается
            mn, mx = bbox_of(plist)
            if not any('Фасад' in p['name'] for p in plist):
                # фасад ящика лежит рядом в изделии, а не в блоке «Ящик» — берём фасад прямо перед ящиком
                top, g = n['parent'], 0
                # вверх до модуля, но не до корня файла (в корне деталей нет — фасад не находился, 04.12.2026)
                while (top is not None and nodes[top]['parent'] is not None
                       and nodes[nodes[top]['parent']]['parent'] is not None
                       and g < 6 and not re.match(r'^\d', rus(nodes[top]['name']))):
                    top = nodes[top]['parent']; g += 1
                cand = []
                # лицо ящика может называться и «Фронтальная» — тогда только со стороны, противоположной
                # задней стенке ящика (04.12.2026, тумба стола: лицо «Фронтальная», ручка — в блоке ящика)
                bk = drawer_back(plist, mn, mx)
                for p in (parts_under(top) if top is not None else []):
                    if p in plist or p['kind'] not in ('panel', 'facade'):
                        continue
                    named = 'Фасад' in p['name']
                    if not named and not (bk is not None and p['name'].startswith('Фронтальн')):
                        continue
                    a, b = part_bbox[p['id']]
                    e = b - a
                    for ax in (0, 2):
                        o = 2 - ax
                        if not (e[ax] < 30 and a[1] >= mn[1] - 60 and b[1] <= mx[1] + 60
                                and min(b[o], mx[o]) - max(a[o], mn[o]) > 0.6 * (mx[o] - mn[o])):
                            continue
                        if named and (abs(a[ax] - mx[ax]) < 40 or abs(b[ax] - mn[ax]) < 40):
                            cand.append(p)
                        elif not named and bk[ax] != 0:
                            # у переднего края ящика (ручка может торчать дальше лица — допуск внутрь 60 мм)
                            if (bk[ax] > 0 and mx[ax] - 60 <= a[ax] <= mx[ax] + 40) or \
                                    (bk[ax] < 0 and mn[ax] - 40 <= b[ax] <= mn[ax] + 60):
                                cand.append(p)
                if cand:
                    plist = plist + [max(cand, key=lambda p: float(np.prod(part_bbox[p['id']][1] - part_bbox[p['id']][0] + 1)))]
                    mn, mx = bbox_of(plist)
            fwd = slide_dir(u, n, plist, mn, mx)
            depth = float((mx - mn) @ np.abs(fwd))
            mid = 'm%d' % (len(movers) + 1)
            mover_of_uid[u] = mid
            # лицо ящика — передняя тонкая панель
            front = [p for p in plist if p['kind'] == 'panel'
                     and (part_bbox[p['id']][1] - part_bbox[p['id']][0]) @ np.abs(fwd) < 30]
            if front:
                # самая передняя; накладная ручка-панель тоньше лица — из близких к переду берём самую большую
                far = max(float(part_bbox[p['id']][1] @ fwd) for p in front)
                near = [p for p in front if float(part_bbox[p['id']][1] @ fwd) >= far - 60]
                max(near, key=lambda p: float(np.prod(part_bbox[p['id']][1] - part_bbox[p['id']][0] + 1)))['kind'] = 'facade'
            movers.append({'id': mid, 'type': 'slide', 'name': rus(n['name']), 'uid': u,
                           'dir': fwd.tolist(), 'dist': round(depth * SLIDE_PART),
                           'parts': [p['id'] for p in plist]})

    # карго / бутылочница (Starax и т.п.): блок корзины стоит рядом с выдвижным фасадом-деталью —
    # выезжают вместе (12.12.2026: бутылочница Дарьи не выезжала)
    taken_s = {pid for m in movers for pid in m['parts']}
    for u, n in sorted(nodes.items()):
        if u in part_uids or not re.match(r'^(Butylochnits|Karg|Cargo|Tandem)', n['name'], re.I):
            continue
        plist = [p for p in parts_under(u) if p['id'] in part_bbox and p['id'] not in taken_s]
        if not plist:
            continue
        par = n['parent']
        fac = []
        if par is not None:
            fac = [p for p in parts_under(par) if p['id'] in part_bbox and p['id'] not in taken_s and p not in plist
                   and re.search(r'vydvizhn.*fasad|fasad.*(butyl|karg)', p['_path'][-1][0], re.I)]
        allp = plist + fac
        mn, mx = bbox_of(allp)
        fwd = slide_dir(u, n, allp, mn, mx)
        depth = float((mx - mn) @ np.abs(fwd))
        for p in allp:   # лицо карго — «фасад»: по нему щёлкают, чтобы выдвинуть (12.12.2026)
            if p in fac or 'Фасад' in p['name']:
                p['kind'] = 'facade'
        mid = 'm%d' % (max([int(m['id'][1:]) for m in movers] + [0]) + 1)
        mover_of_uid[u] = mid
        movers.append({'id': mid, 'type': 'slide', 'name': rus(n['name']), 'uid': u,
                       'dir': fwd.tolist(), 'dist': round(depth * SLIDE_PART),
                       'parts': [p['id'] for p in allp]})
        taken_s.update(p['id'] for p in allp)
        log('  карго: «%s» + фасад %d — выдвижной, %d мм' % (rus(n['name'])[:60], len(fac), round(depth * SLIDE_PART)))

    def is_hinge(p):
        # «Петля …» — сама деталь или блок над ней («Петля CLIP top 95° … узкая алюм. рамка», ONYX …),
        # но не ответная планка (12.12.2026)
        if p['name'].startswith('Петля'):
            return True
        names = [nn.lower() for nn, _ in p.get('_path', [])]
        if any('otvetnaya' in nn for nn in names):
            return False
        return any(nn.startswith('petlya') or 'clip_top_petlya' in nn for nn in names)

    def door_axis(u, n, plist=None):
        if plist is None:
            plist = parts_under(u)
        fac = [p for p in plist if p['kind'] in ('facade', 'panel')]
        if not fac:
            return None
        fac.sort(key=lambda p: -np.prod(np.maximum(part_bbox[p['id']][1] - part_bbox[p['id']][0], 1)))
        fmin, fmax = part_bbox[fac[0]['id']]
        ext = fmax - fmin
        nrm = int(np.argmin(ext))
        fc = (fmin + fmax) / 2
        # где «перед»: от центра блока-родителя к фасаду
        par = n['parent']
        front = front_default.copy()
        if par is not None:
            sib = parts_under(par)
            sib = [p for p in sib if p not in plist]
            if sib:
                bmn, bmx = bbox_of(sib)
                bc = (bmn + bmx) / 2
                d = fc[nrm] - bc[nrm]
                if abs(d) > 1:
                    front = np.zeros(3)
                    front[nrm] = 1.0 if d > 0 else -1.0
        if front[nrm] == 0:
            front = np.zeros(3)
            front[nrm] = 1.0
        hinges = [p for p in plist if is_hinge(p)]
        if not hinges and par is not None:
            # петли иногда лежат не в блоке двери, а рядом в изделии — берём те, что у самого фасада
            def _near(p, tol=60.0):   # 60: петля узкой алюм. рамки сидит глубже (12.12.2026)
                # центр петли — в пределах фасада по его плоскости (±5 мм) и не дальше tol по толщине:
                # так петли соседней двери того же изделия не путаются
                mn, mx = part_bbox[p['id']]
                c = (mn + mx) / 2
                for k in range(3):
                    lim = tol if k == nrm else 5.0
                    if c[k] < fmin[k] - lim or c[k] > fmax[k] + lim:
                        return False
                return True
            hinges = [p for p in parts_under(par) if p not in plist and is_hinge(p) and _near(p)]
        in_plane = [k for k in range(3) if k != nrm]
        if len(hinges) >= 1:
            hmn, hmx = bbox_of(hinges)
            # петля всегда за фасадом: «перед» — от петель к фасаду (12.12.2026, антресоль Дарьи открывалась внутрь)
            dh = fc[nrm] - (hmn[nrm] + hmx[nrm]) / 2
            if abs(dh) > 1:
                front = np.zeros(3)
                front[nrm] = 1.0 if dh > 0 else -1.0
            hext = hmx - hmn
            line = in_plane[int(np.argmax([hext[k] for k in in_plane]))]
            side = [k for k in in_plane if k != line][0]
            hmean = (hmn[side] + hmx[side]) / 2
            edge = fmax[side] if hmean > fc[side] else fmin[side]
            how = 'петли'
        else:
            up = np.array([0.0, 1.0, 0.0])
            right = np.cross(up, front)
            line = 1 if nrm != 1 else 2
            side = [k for k in in_plane if k != line][0]
            raw = n['name'].lower()
            sgn = right[side] if right[side] != 0 else 1.0
            if 'lev' in raw:
                sgn = -sgn
            edge = fmax[side] if sgn > 0 else fmin[side]
            how = 'край фасада'
        back = fmin[nrm] if front[nrm] > 0 else fmax[nrm]
        a = np.zeros(3)
        b = np.zeros(3)
        a[side] = b[side] = edge
        a[nrm] = b[nrm] = back
        a[line] = fmin[line]
        b[line] = fmax[line]
        # направление: поворот на +угол вокруг a->b уводит свободный край вперёд
        axis = (b - a) / np.linalg.norm(b - a)
        r = fc - a
        r = r - axis * (r @ axis)
        if np.cross(axis, r) @ front < 0:
            a, b = b, a
        return plist, a, b, how

    for u, n in sorted(nodes.items()):
        if DOOR.match(n['name']) and u not in part_uids:
            res = door_axis(u, n)
            if not res:
                continue
            plist, a, b, how = res
            par = n['parent']
            parent_mover = None
            while par is not None:
                if par in mover_of_uid:
                    parent_mover = mover_of_uid[par]
                    break
                par = nodes[par]['parent']
            mid = 'm%d' % (len(movers) + 1)
            movers.append({'id': mid, 'type': 'door', 'name': rus(n['name']), 'uid': u,
                           'a': [round(float(x), 1) for x in a], 'b': [round(float(x), 1) for x in b],
                           'angle': door_angle, 'by': how,
                           'parts': [p['id'] for p in plist if not (p['kind'] == 'hardware' and
                                                                    p['name'].startswith('Ответная'))],
                           'parent': parent_mover})
    # фасад посудомойки («N.k Фасад посудомойки …»): откидной вниз, ось у низа фасада (09.12.2026 — раньше не открывался).
    # Если в модели есть сама ПММ с данными фрагмента — правило «техника» ниже сцепит фасад с её дверцей
    for u, n in sorted(nodes.items()):
        if not re.match(r'^\d+(?:\.\d+)+_Fasad.*(?:posudomo|PMM)', n['name'], re.I) or u in part_uids:   # «Фасад ПММ …» тоже (12.12.2026)
            continue
        if any(m.get('uid') == u for m in movers):
            continue
        plist = [p for p in parts_under(u) if p['id'] in part_bbox]
        fac = [p for p in plist if p['kind'] in ('panel', 'facade')]
        if not fac:
            continue
        F = max(fac, key=lambda p: float(np.prod(part_bbox[p['id']][1] - part_bbox[p['id']][0] + 1)))
        fmn, fmx = part_bbox[F['id']]
        e = fmx - fmn
        nrm = 0 if e[0] < e[2] else 2
        fc = (fmn + fmx) / 2
        front = np.zeros(3); front[nrm] = 1.0
        par = n['parent']
        if par is not None:
            sib = [p for p in parts_under(par) if p not in plist and p['id'] in part_bbox]
            if sib:
                bmn, bmx = bbox_of(sib)
                if fc[nrm] < (bmn[nrm] + bmx[nrm]) / 2:
                    front[nrm] = -1.0
        o = 2 - nrm
        a = np.zeros(3); b = np.zeros(3)
        a[1] = b[1] = fmn[1]
        a[nrm] = b[nrm] = fmn[nrm] if front[nrm] > 0 else fmx[nrm]
        a[o], b[o] = fmn[o], fmx[o]
        axis = (b - a) / np.linalg.norm(b - a)
        r = fc - a
        r = r - axis * (r @ axis)
        if np.cross(axis, r) @ front < 0:
            a, b = b, a
        F['kind'] = 'facade'
        mid = 'm%d' % (max([int(m['id'][1:]) for m in movers] + [0]) + 1)
        movers.append({'id': mid, 'type': 'door', 'name': rus(n['name']), 'uid': u,
                       'a': [round(float(x), 1) for x in a], 'b': [round(float(x), 1) for x in b],
                       'angle': 90, 'by': 'ПММ: откидной вниз', 'parts': [p['id'] for p in plist], 'parent': None})
        log('  посудомойка: «%s» — откидной вниз, 90°' % rus(n['name']))
    # дверь без блока «Дверь…»: большая вертикальная панель, за которой у боковой кромки стоит петля
    # (04.12.2026, тумба стола: «Фронтальная» + «Петля» прямо в блоке тумбы — дверь не открывалась)
    taken = {pid for m in movers for pid in m['parts']}
    free_hinges = [p for p in out_parts if p['name'].startswith('Петля') and p['id'] not in taken
                   and p['id'] in part_bbox]
    for p in out_parts:
        if not free_hinges or p['id'] in taken or p['kind'] not in ('panel', 'facade') or p['id'] not in part_bbox:
            continue
        fmn, fmx = part_bbox[p['id']]
        e = fmx - fmn
        nrm = int(np.argmin(e))
        if nrm == 1 or e[nrm] > 30 or e[1] < 250 or e[2 - nrm] < 250:
            continue
        # только лицевые панели: «Фронтальная» (параллельна фасаду) или «…Фасад…»; боковины с петлями — не двери
        if not ('Фасад' in p['name'] or (p['name'].startswith('Фронтальн') and nrm == 2)):
            continue
        side = 2 - nrm
        hs = []
        for h in free_hinges:
            if h['id'] in taken:
                continue
            hmn, hmx = part_bbox[h['id']]
            hc = (hmn + hmx) / 2
            if fmn[1] - 5 <= hc[1] <= fmx[1] + 5 and fmn[side] - 5 <= hc[side] <= fmx[side] + 5 \
                    and min(abs(hc[side] - fmn[side]), abs(hc[side] - fmx[side])) < 80 \
                    and max(hmn[nrm] - fmx[nrm], fmn[nrm] - hmx[nrm], 0.0) < 60:
                hs.append(h)
        if not hs:
            continue
        par = p['_path'][-2][1] if len(p['_path']) > 1 else None
        # накладные ручки-панели на лице двери едут с дверью
        extra = []
        for q in out_parts:
            if q is p or q['id'] in taken or q in hs or q['id'] not in part_bbox or q['kind'] not in ('panel', 'facade', 'hardware'):
                continue
            qmn, qmx = part_bbox[q['id']]
            if qmn[1] >= fmn[1] - 1 and qmx[1] <= fmx[1] + 1 and qmn[side] >= fmn[side] - 1 and qmx[side] <= fmx[side] + 1 \
                    and q['name'] != 'Ответная планка петли' and \
                    ((qmn[nrm] >= fmx[nrm] - 1 and qmx[nrm] <= fmx[nrm] + 60) or (qmx[nrm] <= fmn[nrm] + 1 and qmn[nrm] >= fmn[nrm] - 60)) \
                    and np.prod(np.delete(qmx - qmn, nrm)) < 0.25 * np.prod(np.delete(e, nrm)):
                extra.append(q)
        res = door_axis(p['_path'][-1][1], {'parent': par, 'name': p['name']}, plist=[p] + hs + extra)
        if not res:
            continue
        plist, a, b, how = res
        # ручки стоят на лице — с противоположной от петель стороны; с тыльной стороны (за дверью) — не берём
        front_sign = 1.0 if (a[nrm] <= fmn[nrm] + 1) else -1.0
        plist = [q for q in plist if q is p or q in hs or
                 ((part_bbox[q['id']][0][nrm] >= fmx[nrm] - 1) if front_sign > 0 else (part_bbox[q['id']][1][nrm] <= fmn[nrm] + 1))]
        mid = 'm%d' % (len(movers) + 1)
        movers.append({'id': mid, 'type': 'door', 'name': p['name'], 'uid': p['_path'][-1][1],
                       'a': [round(float(x), 1) for x in a], 'b': [round(float(x), 1) for x in b],
                       'angle': door_angle, 'by': how,
                       'parts': [q['id'] for q in plist if not (q['kind'] == 'hardware' and q['name'].startswith('Ответная'))],
                       'parent': None})
        p['kind'] = 'facade'
        taken |= set(movers[-1]['parts'])

    # ---- 5б. дверцы встроенной техники (09.12.2026): петли и угол — из фрагмента («… — части.json»);
    # мебельный фасад, навешенный на дверцу (холодильник, ПММ), открывается вместе с ней — как в жизни
    lib = appliance_doors()
    next_id = max([int(m['id'][1:]) for m in movers] + [0]) + 1
    used_nodes = set()
    for u, n in sorted(nodes.items()):
        mm = APPL_DOOR_NODE.match(n['name'])
        if not mm or u in part_uids:
            continue
        info = lib.get(re.sub(r'[^0-9a-z]', '', mm.group(2).lower()))
        if not info or any(a in used_nodes for a in [u]):
            continue
        dparts = [p for p in parts_under(u) if p['id'] in part_bbox]
        if not dparts:
            continue
        used_nodes.add(u)
        # корпус прибора — всё в изделии техники, кроме дверцы (на 2 уровня выше узла «Люк_<арт>»)
        top = u
        for _ in range(2):
            if nodes[top]['parent'] is not None:
                top = nodes[top]['parent']
        body = [p for p in parts_under(top) if p not in dparts and p['id'] in part_bbox]
        bc = (lambda m: (m[0] + m[1]) / 2)(bbox_of(body)) if body else None
        # створки: детали «Двер…» (у холодильника их две — морозильная и холодильная)
        leaves = [p for p in dparts if p['name'].startswith('Двер')] or dparts[:1]
        leaves.sort(key=lambda p: float(part_bbox[p['id']][0][1]))
        groups = {p['id']: [p] for p in leaves}
        for p in dparts:
            if p in leaves:
                continue
            c = (part_bbox[p['id']][0] + part_bbox[p['id']][1]) / 2
            best = min(leaves, key=lambda L: 0 if part_bbox[L['id']][0][1] - 1 <= c[1] <= part_bbox[L['id']][1][1] + 1
                       else min(abs(c[1] - part_bbox[L['id']][0][1]), abs(c[1] - part_bbox[L['id']][1][1])))
            groups[best['id']].append(p)
        # крепёж фасада из фрагмента (блок «Фасад …» в изделии техники: кронштейны Vario, салазки) — едет со створкой
        # изделие техники — самый верхний узел с артикулом в имени (не весь слой)
        art_n = re.sub(r'[^0-9a-z]', '', mm.group(2).lower())
        aroot, q = u, nodes[u]['parent']
        while q is not None:
            if art_n in re.sub(r'[^0-9a-z]', '', nodes[q]['name'].lower()):
                aroot = q
            q = nodes[q]['parent']
        busy = {pid for m in movers for pid in m['parts']}
        for p in parts_under(aroot):
            if p in dparts or p['id'] in busy or p['id'] not in part_bbox:
                continue
            ups = [nn for nn, uu in p['_path']]
            if not any(re.match(r'Fasad', nn, re.I) for nn in ups[:-1]):
                continue
            c = (part_bbox[p['id']][0] + part_bbox[p['id']][1]) / 2
            best = min(leaves, key=lambda L: 0 if part_bbox[L['id']][0][1] - 60 <= c[1] <= part_bbox[L['id']][1][1] + 60
                       else min(abs(c[1] - part_bbox[L['id']][0][1]), abs(c[1] - part_bbox[L['id']][1][1])))
            groups[best['id']].append(p)
        for L in leaves:
            plist = groups[L['id']]
            lmn, lmx = part_bbox[L['id']]
            le = lmx - lmn
            nrm = 0 if le[0] < le[2] else 2
            lc = (lmn + lmx) / 2
            front = np.zeros(3)
            front[nrm] = 1.0 if (bc is None or lc[nrm] >= bc[nrm]) else -1.0
            # мебельный фасад перед створкой (перекрывает её > 50 %, зазор < 80 мм) — едет со створкой
            merged = []
            if info['fronts']:
                o = 2 - nrm
                for m in movers:
                    if m['type'] != 'door' or m.get('_appl'):
                        continue
                    fac = [P for P in out_parts if P['id'] in m['parts'] and P['kind'] in ('facade', 'panel') and P['id'] in part_bbox]
                    if not fac:
                        continue
                    F = max(fac, key=lambda P: float(np.prod(part_bbox[P['id']][1] - part_bbox[P['id']][0] + 1)))
                    fmn, fmx = part_bbox[F['id']]
                    ov = max(0.0, min(fmx[1], lmx[1]) - max(fmn[1], lmn[1])) * max(0.0, min(fmx[o], lmx[o]) - max(fmn[o], lmn[o]))
                    gap = (fmn[nrm] - lmx[nrm]) if front[nrm] > 0 else (lmn[nrm] - fmx[nrm])
                    if ov > 0.5 * le[1] * le[o] and -5 <= gap < 80:
                        merged.append(m)
            fparts = [P for P in out_parts if any(P['id'] in m['parts'] for m in merged)]
            # с фасадом — поворот у кромки фасада (снаружи не задевает соседей; дверца прибора за ним — внутри ниши)
            ff = [P for P in fparts if P['kind'] in ('facade', 'panel') and P['id'] in part_bbox]
            if ff:
                F = max(ff, key=lambda P: float(np.prod(part_bbox[P['id']][1] - part_bbox[P['id']][0] + 1)))
                lmn, lmx = part_bbox[F['id']]
                le = lmx - lmn
                lc = (lmn + lmx) / 2
            if info['axis'] == 'Y':
                side = 2 - nrm
                up = np.array([0.0, 1.0, 0.0])
                right = np.cross(up, front)
                hinge_right = info['side'] != 'left'
                how = 'техника: петли ' + ('справа' if hinge_right else 'слева')
                # ручка на фасаде показывает, где открывается: петли — с другой стороны (дверцы перевешиваются)
                hs = [P for P in fparts if P['name'].startswith('Ручк') and P['id'] in part_bbox]
                if hs:
                    hc = float(np.mean([(part_bbox[P['id']][0][side] + part_bbox[P['id']][1][side]) / 2 for P in hs]))
                    if abs(hc - lc[side]) > 0.15 * le[side]:
                        hinge_right = (hc - lc[side]) * right[side] < 0
                        how = 'техника: петли ' + ('справа' if hinge_right else 'слева') + ' (по ручке фасада)'
                sgn = right[side] if hinge_right else -right[side]
                edge = lmx[side] if sgn > 0 else lmn[side]
                a = np.zeros(3); b = np.zeros(3)
                a[side] = b[side] = edge
                a[1], b[1] = lmn[1], lmx[1]
            else:
                # откидная вниз: ось у низа створки, поперёк фасада
                side = 1
                edge = lmn[1]
                how = 'техника: откидная вниз'
                a = np.zeros(3); b = np.zeros(3)
                a[1] = b[1] = edge
                o = 2 - nrm
                a[o], b[o] = lmn[o], lmx[o]
            back = lmn[nrm] if front[nrm] > 0 else lmx[nrm]
            a[nrm] = b[nrm] = back
            axis = (b - a) / np.linalg.norm(b - a)
            r = lc - a
            r = r - axis * (r @ axis)
            if np.cross(axis, r) @ front < 0:
                a, b = b, a
            ids = [P['id'] for P in plist] + [pid for m in merged for pid in m['parts']]
            nm = L['name'] if len(leaves) > 1 else rus(n['name'])
            if merged:
                nm = ' + '.join(m['name'] for m in merged)
            movers.append({'id': 'm%d' % next_id, 'type': 'door', 'name': nm, 'uid': u,
                           'a': [round(float(x), 1) for x in a], 'b': [round(float(x), 1) for x in b],
                           'angle': int(round(info['angle'])), 'by': how, 'parts': ids, 'parent': None, '_appl': True})
            next_id += 1
            log('  техника: «%s» — %s, %d°%s' % (nm, how, info['angle'],
                                                  (', фасад едет с дверцей: ' + ', '.join(m['name'] for m in merged)) if merged else ''))
            gone = {m['id'] for m in merged}
            movers[:] = [m for m in movers if m['id'] not in gone]
    # двери, целиком попавшие в дверцу техники («Дверца» + «Дверца_<арт>» духовки), — убираем: дверцу ведёт правило выше
    appl_parts = [set(m['parts']) for m in movers if m.get('_appl')]
    movers[:] = [m for m in movers if m.get('_appl') or not (m['type'] == 'door' and any(set(m['parts']) <= s for s in appl_parts))]
    for m in movers:
        m.pop('_appl', None)

    # у выдвижного: детали, принадлежащие дверям внутри, двигаются вместе с дверью
    for m in movers:
        if m['type'] == 'slide':
            m.setdefault('parent', None)
            par = nodes[m['uid']]['parent']
            while par is not None:
                if par in mover_of_uid and mover_of_uid[par] != m['id']:
                    m['parent'] = mover_of_uid[par]
                    break
                par = nodes[par]['parent']
            inner = set()
            for d in movers:
                if d['type'] == 'door' and d.get('parent') == m['id']:
                    inner |= set(d['parts'])
            m['parts'] = [p for p in m['parts'] if p not in inner]
    for m in movers:
        m.pop('uid', None)

    # ---- 6. помещение
    room_parts = []
    room_shapes, names = [], []
    if room_wrl and os.path.isfile(room_wrl):
        log('Читаю помещение', os.path.basename(room_wrl))
        room_shapes = wrl_reader.read(room_wrl).shapes
        names = room_names(room_wrl)
    elif inline_room:
        log('Помещение взято из модели')
        room_shapes = inline_room
    if room_shapes:
        for j, shp in enumerate(room_shapes):
            T = shape_tris(shp)
            if not len(T):
                continue
            ext = T.reshape(-1, 3).max(0) - T.reshape(-1, 3).min(0)
            big = sorted(ext)
            is_wall = shp['transp'] > 0.3 or (big[0] < 30 and big[1] > 900 and big[2] > 900)
            P = T.reshape(-1, 3)
            bmin, bmax = P.min(0), P.max(0)
            c = (bmin + bmax) / 2
            nm = 'Стена' if is_wall else 'Элемент помещения'
            full = ''
            if shp.get('path'):
                full = rus(shp['path'][-1][0])
                nm = short_room_name(full) or nm
            if names:
                best = min(names, key=lambda q: float(np.sum((np.array(q[1]) - c) ** 2)))
                full = best[0]
                nm = short_room_name(best[0]) or nm
            # Элемент помещения с кодом декора мебели в имени («Фартук — плитка в декоре F206 …»)
            # показываем в этом декоре: текстура та же, что у детали мебели (столешница и т. п.).
            tex_key = None
            photo = os.path.splitext(room_wrl)[0] + ' — ' + nm + '.jpg' if room_wrl else ''
            if photo and os.path.isfile(photo):
                # фото отделки (фартук по фото с объекта): «<стены по замеру> — <Имя элемента>.jpg» рядом со стенами —
                # картинка растягивается на элемент целиком, глянец
                is_wall = False
                jb, px = jpeg_bytes(photo)
                mi = glb.material('photo:' + nm, {'color': (1, 1, 1), 'rough': 0.12, 'jpeg': jb, 'px': px,
                                                  'label': nm})
                prim = build_primitive(T, np.eye(4), None, crease_deg=20)
                if prim is not None:
                    pos = prim[0] * 1000.0
                    ext = bmax - bmin
                    hz = 0 if ext[0] >= ext[2] else 2
                    u = (pos[:, hz] - bmin[hz]) / max(ext[hz], 1e-6)
                    v = (bmax[1] - pos[:, 1]) / max(ext[1], 1e-6)
                    prim = (prim[0], prim[1], np.c_[u, v].astype(np.float32), prim[3])
                log('  помещение: «%s» — по фото %s' % (nm, os.path.basename(photo)))
                tex_key = 'photo'
            if not tex_key and full and not (shp['transp'] > 0.3):
                for k, sp in mat_specs.items():
                    if k.startswith('tex:') and sp.get('jpeg'):
                        dcode = k[4:].split()[0]     # код декора (не путать с code проекта — затирал «P18» в заголовке, 09.12.2026)
                        if len(dcode) >= 3 and re.search(r'(?<![\w])' + re.escape(dcode) + r'(?![\w])', full, re.I):
                            tex_key = k
                            break
            if not tex_key and nm.startswith('Молдинг'):
                is_wall = False
                Tm = molding_tris(shp)
                if len(Tm):
                    T = Tm
                    P = T.reshape(-1, 3); bmin, bmax = P.min(0), P.max(0)
                mi = glb.material('room_molding', {'color': (0.85, 0.82, 0.77), 'rough': 0.9, 'label': 'Молдинг'})
                prim = build_primitive(T, np.eye(4), None, crease_deg=20)
                log('  помещение: «%s» — объёмный, в цвет стены' % nm)
                tex_key = 'molding'
            if tex_key in ('photo', 'molding'):
                pass
            elif tex_key:
                is_wall = False                    # отделка на стене — элемент помещения, не сама стена
                sp = mat_specs[tex_key]
                mi = glb.material(tex_key, sp)
                long_ax = int(np.argmax(bmax - bmin))
                prim = build_primitive(T, np.eye(4), (sp['W'], sp['W'] * sp['px'][1] / sp['px'][0], long_ax), crease_deg=20)
                log('  помещение: «%s» — декор %s' % (nm, tex_key[4:]))
            else:
                mk = 'room_wall' if is_wall else 'room:' + hexcolor(shp['color'])
                spec = {'color': shp['color'], 'rough': 0.9, 'label': ''}
                if is_wall:
                    spec['opacity'] = 0.25          # 75 % прозрачности
                mi = glb.material(mk, spec)
                prim = build_primitive(T, np.eye(4), None, crease_deg=20)
            if prim is None:
                continue
            rid = 'r%d' % (j + 1)
            glb.mesh(rid, [prim + (mi,)])
            world_min = np.minimum(world_min, bmin)
            world_max = np.maximum(world_max, bmax)
            room_parts.append({'id': rid, 'name': nm, 'kind': 'wall' if is_wall else 'room',
                               'size': sorted([int(round(v)) for v in (bmax - bmin)], reverse=True),
                               'min': [round(float(v), 1) for v in bmin], 'max': [round(float(v), 1) for v in bmax]})

    # ---- 7. точка «как в жизни»: вход = сторона комнаты без стены
    eye = eye_point(room_parts, fur_min, fur_max)

    glb_path = os.path.join(out_dir, 'model.glb')
    glb.save(glb_path)

    facade_mat = None
    cnt = {}
    for p in out_parts:
        if p['kind'] == 'facade' and p['material']:
            cnt[p['material']] = cnt.get(p['material'], 0) + 1
    if cnt:
        facade_mat = max(cnt, key=cnt.get)
    facade_key = None
    for mk, sp in mat_specs.items():
        if sp.get('label') == facade_mat and mk.startswith('tex:'):
            facade_key = mk

    for p in out_parts:
        p.pop('_key', None)
        p.pop('_path', None)
    data = {
        'schema': 'bvs-viewer/1',
        'title': title,
        'code': code,
        'units': 'mm', 'up': 'Y',
        'bbox': {'min': [round(float(v), 1) for v in fur_min], 'max': [round(float(v), 1) for v in fur_max]},
        'sceneBox': {'min': [round(float(v), 1) for v in world_min], 'max': [round(float(v), 1) for v in world_max]},
        'parts': out_parts,
        'blocks': [{k: v for k, v in b.items() if k in ('id', 'name', 'parent')} for b in blocks],
        'movers': movers,
        'room': room_parts,
        'eye': eye,
        'materials': {mk: {'name': sp.get('label') or mk, 'texture': os.path.basename(tex_files.get(mk[4:], '')) or None}
                      for mk, sp in mat_specs.items()},
        'facade': {'material': facade_key, 'options': []},
    }
    with open(os.path.join(out_dir, 'model.json'), 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    log('Готово: деталей %d, дверей %d, выдвижных %d, треугольников %d, GLB %.1f МБ' % (
        len(out_parts), sum(m['type'] == 'door' for m in movers), sum(m['type'] == 'slide' for m in movers),
        total_tris, os.path.getsize(glb_path) / 1e6))
    return data, tex_files


def room_names(room_wrl):
    """Имена элементов помещения из «… — импорт помещения с именами.js» (если есть рядом)."""
    d = os.path.dirname(room_wrl)
    for js in glob.glob(os.path.join(d, '*импорт помещения*.js')):
        raw = open(js, 'rb').read()
        for enc in ('utf-8', 'cp1251'):
            try:
                txt = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        m = re.search(r'var P = (\[.*?\]);', txt, re.S)
        if m:
            try:
                return [(q['n'], q['c']) for q in json.loads(m.group(1))]
            except Exception:
                pass
    return []


def short_room_name(n):
    n = re.split(r'[\d(,;]', n)[0].strip(' —-')
    return n[:40]


def eye_point(room_parts, fmin, fmax):
    """Точка «как в жизни»: глаза на 1,6 м, в проёме входа.

    Вход = самый широкий разрыв (>= 600 мм) в измеренной стене; если разрывов нет —
    сторона комнаты без стены (обычно «за спиной» при замере).
    """
    fc = (fmin + fmax) / 2
    walls = [r for r in room_parts if r['kind'] == 'wall']
    target = np.array([fc[0], min(1250.0, fc[1]), fc[2]])
    if not walls:
        pos = np.array([fc[0], 1600.0, fmax[2] + 2200])
        return {'pos': [round(float(v)) for v in pos], 'target': [round(float(v)) for v in target]}
    rmin = np.min([r['min'] for r in walls], axis=0)
    rmax = np.max([r['max'] for r in walls], axis=0)
    # стороны: (ось нормали, 0/1 = min/max) -> список отрезков стен вдоль другой оси
    segs = {('x', 0): [], ('x', 1): [], ('z', 0): [], ('z', 1): []}
    for r in walls:
        mn, mx = np.array(r['min']), np.array(r['max'])
        ext = mx - mn
        if ext[0] < 30:
            s = ('x', 0) if abs(mn[0] - rmin[0]) < abs(mn[0] - rmax[0]) else ('x', 1)
            segs[s].append((mn[2], mx[2]))
        elif ext[2] < 30:
            s = ('z', 0) if abs(mn[2] - rmin[2]) < abs(mn[2] - rmax[2]) else ('z', 1)
            segs[s].append((mn[0], mx[0]))
    best = None
    for s, lst in segs.items():
        if s == ('z', 0):
            continue                      # за спиной мебели (у задней стены) не встаём
        along = 2 if s[0] == 'x' else 0
        lo, hi = rmin[along], rmax[along]
        if not lst:
            gap = (hi - lo, (lo + hi) / 2, False)
        else:
            lst.sort()
            gaps = []
            cur = lo
            for a, b in lst:
                if a - cur > 0:
                    gaps.append((a - cur, (a + cur) / 2))
                cur = max(cur, b)
            if hi - cur > 0:
                gaps.append((hi - cur, (hi + cur) / 2))
            if not gaps:
                continue
            g = max(gaps)
            gap = (g[0], g[1], True)
        # боковой проём годится, только если он перед мебелью
        if s[0] == 'x' and gap[1] < fmax[2]:
            continue
        # приоритет: настоящий проём в стене шириной от 600 мм
        score = (gap[2] and gap[0] >= 600, gap[0])
        if best is None or score > best[0]:
            best = (score, s, gap)
    if best is None:
        best = (None, ('z', 1), (rmax[0] - rmin[0], fc[0], False))
    _, s, gap = best
    ax = 0 if s[0] == 'x' else 2
    along = 2 if ax == 0 else 0
    pos = np.zeros(3)
    pos[1] = 1600.0
    pos[along] = gap[1]
    edge = rmax[ax] if s[1] == 1 else rmin[ax]
    pos[ax] = edge + (550 if s[1] == 1 else -550)      # стоим на пороге, чуть снаружи
    if s == ('z', 1):
        pos[2] = max(pos[2], fmax[2] + 2000)          # не ближе 2 м к фасадам
        pos[0] = fc[0]
    return {'pos': [round(float(v)) for v in pos], 'target': [round(float(v)) for v in target]}


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('model')
    ap.add_argument('--room')
    ap.add_argument('--out', required=True)
    ap.add_argument('--title', default='')
    ap.add_argument('--code', default='')
    ap.add_argument('--no-draco', action='store_true')
    a = ap.parse_args()
    build(a.model, a.room, a.out, a.title, a.code, draco=not a.no_draco)
