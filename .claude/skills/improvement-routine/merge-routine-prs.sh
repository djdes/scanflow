#!/usr/bin/env bash
# Собрать все открытые PR рутины «тренды → предложения» в scanflow в текущую ветку.
# Каждый заход правит одни и те же строки SKILL.md (таблица «Уже сделано», п. 5), поэтому PR,
# открытые в разные дни, конфликтуют друг с другом: после слияния первого остальные красные.
# Скрипт вливает их по порядку и разрешает конфликты объединением строк (строка таблицы
# с тем же репозиторием в первой колонке не дублируется). Итог — один PR, остальные закрываются
# владельцем как «вошли в #N».
# Запуск: из корня scanflow на ветке сегодняшнего захода, до своих правок.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
union=$(mktemp); trap 'rm -f "$union"' EXIT
cat > "$union" <<'PY'
import sys,re
p=sys.argv[1]; out=[]; st=0; a=[]; b=[]
key=lambda l:(('row',m.group(1).strip()) if (m:=re.match(r'\| ([^|]+) \|',l)) else ('l',l))
for l in open(p,encoding='utf8').read().split('\n'):
    if l.startswith('<<<<<<< '): st=1; a=[]; b=[]; continue
    if st==1 and l.startswith('======='): st=2; continue
    if st==2 and l.startswith('>>>>>>> '):
        seen={key(x) for x in a}; out+=a+[x for x in b if key(x) not in seen]; st=0; continue
    (a if st==1 else b if st==2 else out).append(l)
open(p,'w',encoding='utf8').write('\n'.join(out))
PY
prs=$(gh api -X GET search/issues -f q='repo:djdes/scanflow is:pr is:open in:title "Рутина «тренды"' \
  --jq '.items|sort_by(.number)|.[].number')
for n in $prs; do
  ref=$(gh api "repos/djdes/scanflow/pulls/$n" --jq .head.ref)
  git fetch -q origin "$ref"
  if git merge --no-edit -q FETCH_HEAD >/dev/null 2>&1; then echo "#$n ($ref) — влит"; continue; fi
  for f in $(git diff --name-only --diff-filter=U); do
    case "$f" in .claude/skills/improvement-routine/*.md) python3 -I "$union" "$f"; git add "$f";;
      *) echo "#$n: конфликт в $f — не markdown, разбери руками"; git merge --abort; exit 1;; esac
  done
  git commit -q --no-edit && echo "#$n ($ref) — влит, конфликт строк объединён"
done
! grep -rn '^<<<<<<<\|^>>>>>>>' .claude/skills/improvement-routine/ || { echo "остались маркеры конфликта"; exit 1; }
