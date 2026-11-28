"""Read-only integrity audit of the AERA Media workbook (aera-content-ops). Usage:
python audit_workbook.py <workbook.xlsx> > report.json   (needs openpyxl). Never writes the workbook."""
import json, re, sys
from collections import Counter, defaultdict
import openpyxl

wb = openpyxl.load_workbook(sys.argv[1], data_only=True)
def rows(name):
    ws = wb[name]; r = list(ws.iter_rows(values_only=True))
    return [dict(zip(r[0], x)) for x in r[1:] if any(c is not None for c in x)]
findings = []
def F(sev, where, msg): findings.append({"severity": sev, "where": where, "finding": msg})
d = lambda v: v.strftime('%Y-%m-%d') if hasattr(v, 'strftime') else (str(v)[:10] if v else None)

plan = rows('Контент-план'); ids = [r['ID'] for r in plan if r.get('ID')]
for i, n in Counter(ids).items():
    if n > 1: F('P0', 'Контент-план', f'duplicate ID {i}')
kinds = Counter(i[0] for i in ids)
summary = {"sheets": len(wb.sheetnames), "plan_ids": len(ids), "posts": kinds['P'], "shorts": kinds['S'], "originals": kinds['O']}
dates = sorted(d(r['Дата']) for r in plan if r.get('ID'))
summary["window"] = [dates[0], dates[-1]]
if [r for r in plan if r.get('ID') and 'VK' in str(r.get('Площадки', ''))]:
    F('P1', 'Контент-план', f"{sum('VK' in str(r.get('Площадки','')) for r in plan)} rows still list VK (owner removed VK on 28.11)")

posts = {r['ID']: r for r in rows('Посты') if r.get('ID')}
design = {r['ID']: r for r in rows('Посты — дизайн') if r.get('ID')}
plann = {r['ID']: r for r in rows('План') if r.get('ID')}
orig = {r['ID']: r for r in rows('ORIGINALS') if r.get('ID')}
econ = {r['ID'] for r in rows('Экономика') if r.get('ID')}
metrics = defaultdict(list)
for r in rows('Метрики площадок'):
    if r.get('ID'): metrics[r['ID']].append(r.get('Площадка'))
blocks = defaultdict(list)
for r in rows('30с — монтаж'):
    if r.get('ID'): blocks[r['ID']].append(r)
scenes = defaultdict(list)
for r in rows('ORIGINALS — монтаж'):
    if r.get('ID'): scenes[r['ID']].append(r)
covers = {r['ID'] for r in rows('30с — обложки и каст') if r.get('ID')}
audit7 = {r['ID']: r for r in rows('Аудит V7') if r.get('ID')}

for i in ids:
    where = {'P': [('Посты', posts), ('Посты — дизайн', design)], 'S': [('План', plann), ('30с — монтаж', blocks), ('30с — обложки и каст', covers)], 'O': [('ORIGINALS', orig), ('ORIGINALS — монтаж', scenes)]}[i[0]]
    for name, coll in where:
        if i not in coll: F('P1', name, f'{i} missing')
    if i not in econ: F('P2', 'Экономика', f'{i} missing')
    if not metrics.get(i): F('P2', 'Метрики площадок', f'{i} has no rows')
    if i not in audit7: F('P2', 'Аудит V7', f'{i} not audited in V7')
for i in set(posts) - set(ids): F('P1', 'Посты', f'{i} not in Контент-план')

# 30-second timecodes: continuous 0..30
def num(x):
    try: return float(str(x).replace(',', '.'))
    except Exception: return None
for i, bl in blocks.items():
    seg = sorted((num(b.get('Начало, с')), num(b.get('Конец, с'))) for b in bl)
    if any(a is None or b is None for a, b in seg): F('P1', '30с — монтаж', f'{i}: non-numeric timecodes'); continue
    if seg[0][0] != 0 or seg[-1][1] != 30: F('P1', '30с — монтаж', f'{i}: covers {seg[0][0]}–{seg[-1][1]} s, not 0–30')
    for (a1, b1), (a2, b2) in zip(seg, seg[1:]):
        if b1 != a2: F('P1', '30с — монтаж', f'{i}: gap/overlap {b1}→{a2}')
summary["short_blocks"] = sum(len(v) for v in blocks.values())
summary["originals_scenes"] = sum(len(v) for v in scenes.values())

# posts: length, short version, sources, product claims
words = []
for i, p in posts.items():
    text = str(p.get('Текст — редакционный черновик V7') or '')
    w = len(re.findall(r'\w+', text)); words.append(w)
    if w < 50: F('P2', 'Посты', f'{i}: full text {w} words (policy 80–180 when material allows)')
    if w > 200: F('P2', 'Посты', f'{i}: full text {w} words (> 180)')
    short = str(p.get('Короткая версия / Threads и X') or '')
    if len(short) > 280: F('P1', 'Посты', f'{i}: short version {len(short)} chars > 280 for X')
    src = str(p.get('Источник / проверка') or '')
    if not re.search(r'https?://', src): F('P1', 'Посты', f'{i}: no source URL')
    if 'AERA' in text: F('INFO', 'commercial-proof', f'{i}: product claim in text → needs proof ledger')
summary["post_words"] = {"min": min(words), "median": sorted(words)[len(words)//2], "max": max(words)}
summary["post_status"] = dict(Counter(str(p.get('Статус')) for p in posts.values()))
summary["short_status"] = dict(Counter(str(p.get('Статус')) for p in plann.values()))
summary["findings_by_severity"] = dict(Counter(f['severity'] for f in findings))
print(json.dumps({"summary": summary, "findings": findings}, ensure_ascii=False, indent=1))
