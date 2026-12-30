#!/usr/bin/env bash
# Матрица «у кого из сайтов есть SEO-приём»: одно и то же, сделанное в одном
# репозитории, легко забыть в соседних. Пустая клетка = кандидат в PR.
# Сеть не нужна: grep по исходникам в /home/user/<repo>.
cd "${1:-/home/user}" || exit 1
REPOS="scanflow ProjectsFlow OrdersFlow TasksFlow HASSR-Online yesbeatru"
declare -A PAT=(
  [Clean-param]='Clean-param'
  [Content-Signal]='Content-Signal'
  [llms.txt]='llms\.txt'
  [IndexNow]='indexnow|IndexNow'
  [RSS]='application/rss\+xml'
  [og-png]='og:image[^>]*\.png|/og/[^"]*\.png'
  [FAQPage]='FAQPage'
  [BreadcrumbList]='BreadcrumbList'
  [hreflang]='hreflang'
  [max-img-prev]='max-image-preview'
)
printf '%-15s' ''; for r in $REPOS; do printf '%-14s' "$r"; done; echo
for k in "${!PAT[@]}"; do
  printf '%-15s' "$k"
  for r in $REPOS; do
    if git -C "$r" grep -qiE "${PAT[$k]}" -- ':!*.md' ':!*.lock' ':!package-lock.json' 2>/dev/null; then printf '%-14s' '+'; else printf '%-14s' '—'; fi
  done; echo
done
