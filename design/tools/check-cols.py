# S08 터미널 미리보기 열 폭 검사. 생성기와 따로, 만들어진 HTML만 읽는다.
# 사용: python3 design/tools/check-cols.py design/options/S08/A.html design/options/S08/B.html design/options/S08/C.html
# 폭: 동아시아 폭 W·F = 2, 모호 폭 A = 1(기본 터미널)과 2(모호 폭을 넓게 그리는 터미널) 두 가지로 센다. 탭은 8칸 정지.
import sys, re, html, unicodedata as U, collections

def width(s, amb):
    n = 0
    for ch in s:
        if ch == '\t': n = (n // 8 + 1) * 8; continue
        e = U.east_asian_width(ch)
        n += 2 if e in 'WF' else (amb if e == 'A' else (0 if U.combining(ch) else 1))
    return n

def is_hangul(ch): return '\uac00' <= ch <= '\ud7a3'

total = collections.Counter(); fails = []; amb2 = []; align = []; inv = collections.Counter(); raw_bad = []
maxw = collections.defaultdict(int)
for path in sys.argv[1:]:
    doc = open(path, encoding='utf-8').read()
    for sec in re.finditer(r'<section class="frame" id="(\w+)".*?</section>', doc, re.S):
        sid = sec.group(1)
        for m in re.finditer(r'<figure class="term" data-cols="(\d+)"([^>]*)>.*?<pre class="tx"[^>]*>(.*?)</pre>', sec.group(0), re.S):
            cols, attrs, body = int(m.group(1)), m.group(2), m.group(3)
            total[cols] += 1
            if sid in ('s8a', 's8b'):
                # 기계 판독 출력: 로고, 굵게·흐림·시트론 표시, 표준 오류 줄, 커서가 없어야 한다
                for bad in ('<b ', 'class="d"', 'class="lg"', 'class="wm"', ' e"', ' e ', 'class="cur"', '▞', '\x1b'):
                    if bad in body: raw_bad.append(f'{path} {sid} {cols}: {bad!r}')
            text = html.unescape(re.sub(r'<[^>]+>', '', body))
            for ln in text.split('\n'):
                w1, w2 = width(ln, 1), width(ln, 2)
                maxw[cols] = max(maxw[cols], w1)
                if w1 > cols: fails.append(f'{path} {sid} {cols}열 {w1}: {ln}')
                if w2 > cols: amb2.append(f'{path} {sid} {cols}열 A=2 {w2}: {ln}')
                for i, ch in enumerate(ln):
                    if ord(ch) > 127 and not is_hangul(ch): inv[(ch, U.east_asian_width(ch))] += 1
                    if U.east_asian_width(ch) == 'A' and '  ' in ln[i + 1:].rstrip():
                        align.append(f'{path} {sid} {cols}열: {ln.strip()}')

print('터미널 수', dict(total), '| 열 수별 최대 폭(A=1)', dict(maxw))
print('N열 초과(A=1):', len(fails)); [print('  ' + f) for f in fails[:20]]
print('N열 초과(A=2로 셀 때):', len(amb2)); [print('  ' + f) for f in sorted(set(amb2))[:20]]
print('모호 폭 문자 뒤에 열 정렬(빈칸 2개 이상)이 오는 줄:', len(set(align))); [print('  ' + f) for f in sorted(set(align))[:20]]
print('기계 판독 출력의 장식·ANSI:', len(raw_bad)); [print('  ' + f) for f in raw_bad[:20]]
print('한글·ASCII 밖 문자(문자, 동아시아 폭, 개수):')
for (ch, e), n in sorted(inv.items(), key=lambda x: (x[0][1], x[0][0])): print(f'  {ch} U+{ord(ch):04X} {e} {n}')
sys.exit(1 if fails or raw_bad else 0)
