#!/usr/bin/env bash
# Шрифты Google без кириллицы во всех репозиториях (найдено 10.12.2026: OrdersFlow #35 —
# Space Grotesk в заголовках, русские буквы рисовались Inter, цифры — Space Grotesk).
# Для каждого family=… из ссылок fonts.googleapis.com в исходниках спрашивает у Google CSS
# и смотрит, есть ли подмножество /* cyrillic */. «НЕТ кириллицы» в font-family заголовков = находка.
# Плюс считает, кто вообще ходит на Google Fonts (IP посетителя в Google, лишний хост из РФ).
cd "$(dirname "$0")/../../../.." || exit 1
UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36"
for repo in */; do
  repo=${repo%/}
  hits=$(grep -rhoE "fonts\.googleapis\.com/css2?\?[^\"' )>]+" "$repo" \
    --include=*.html --include=*.css --include=*.ts --include=*.tsx --include=*.tpl --include=*.php --include=*.js \
    --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.next --exclude-dir=docs --exclude-dir=compiled 2>/dev/null | sort -u)
  [ -z "$hits" ] && { echo "$repo: Google Fonts нет"; continue; }
  fams=$(echo "$hits" | grep -oE "family=[^&]+" | sed 's/family=//; s/:.*//; s/+/ /g' | sort -u)
  echo "$repo: Google Fonts — $(echo "$hits" | wc -l) ссылок"
  while IFS= read -r fam; do
    [ -z "$fam" ] && continue
    css=$(curl -s -A "$UA" "https://fonts.googleapis.com/css2?family=${fam// /+}&display=swap")
    if [ -z "$css" ]; then echo "    $fam — не открылся"; elif echo "$css" | grep -q '/\* cyrillic \*/'; then echo "    $fam — кириллица есть";
    else echo "    $fam — НЕТ кириллицы  ← где используется: grep -rn \"$fam\" $repo"; fi
  done <<< "$fams"
done
