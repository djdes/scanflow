---
name: improvement-routine
description: Порядок плановой рутины «тренды GitHub → предложения по улучшению» по всем репозиториям djdes (scanflow, ProjectsFlow, OrdersFlow, yesbeatru, TasksFlow, HASSR-Online). Журнал уже сделанного (ledger.mjs), чек-лист идей по визуалу, SEO и финансам, правила, что трогать нельзя, и формат письма владельцу. Использовать в начале каждого захода этой рутины, до поиска трендов.
---

# Рутина «тренды GitHub → предложения»

Владелец получает письмо с PR и сам решает: мерджить или удалить ветку.
**Эта рутина PR не сливает** (в отличие от рутины визуальных багов из CLAUDE.md,
у которой своё правило «сливать до и после»).

## 0. Подготовка (1–2 мин)

```bash
cd /home/user
for d in */; do (cd "$d" && git fetch --all --prune -q && echo "$d $(git rev-list --left-right --count HEAD...origin/main 2>/dev/null)"); done
node scanflow/.claude/skills/improvement-routine/ledger.mjs --days 30
```

Затем в scanflow на ветке дня — `bash .claude/skills/improvement-routine/merge-routine-prs.sh`: все открытые PR этой
рутины вливаются в неё, и владелец сливает один PR вместо стопки конфликтующих (см. п. 5, 12.12).

`ledger.mjs` — журнал: открытые PR (ждут решения владельца) и закрытые/слитые за
период, без Dependabot. **Не предлагай то, что уже есть в журнале** — ни открытым,
ни слитым, ни закрытым (закрытый = владелец отказался).

Если в среде нет `node_modules` — `bash scanflow/.claude/skills/improvement-routine/env-setup.sh`
(его же стоит поставить в Setup script облачной среды, см. ниже).

## 1. Тренды

```bash
gh api -X GET search/repositories -f q="created:>$(date -d '-30 days' +%F) stars:>300" -f sort=stars -f per_page=30 \
  --jq '.items[]|"\(.full_name) ★\(.stargazers_count) \(.description)"'
gh api -X GET search/repositories -f q="topic:seo pushed:>$(date -d '-14 days' +%F) stars:>200" -f sort=stars -f per_page=10 --jq '.items[]|.full_name'
gh api -X GET search/repositories -f q="topic:claude-skills stars:>100" -f sort=updated -f per_page=10 --jq '.items[]|.full_name'
```

Бери только то, что реально применимо к стеку (Node/Express/React/vanilla JS, PHP/Smarty
у yesbeatru). Абстрактный хайп (инференс моделей, игры, CAD) — мимо.

## 2. Выбор: приоритет — визуал, SEO, финансы

Один-два PR за заход, но законченных: тест, `tsc`/lint, сниппет «до/после» в описании.
Каждый PR — в своём репозитории, в его назначенной ветке `claude/*`.

### Уже сделано (не повторять)

| Репозиторий | Сделано |
|---|---|
| ProjectsFlow | JSON-LD главной с ценами и FAQ (#28), Dependabot (#26), soft-404 → настоящий 404 у SPA (#92) |
| OrdersFlow | og:image в PNG (#6, закрыт), цена тарифа в пререндере и JSON-LD (#11), PNG-иконки (apple-touch, favicon.ico, манифест 192/512) + `logo`/`@id` у Organization и publisher статей (#16) |
| TasksFlow | Тарифы в JSON-LD `AggregateOffer` (#12), выгода длинного срока (#15), LCP лендинга (#16), `og:image` в PNG (#17), FAQPage главной с ценой из того же `priceAnswer` (#26, ждёт решения) |
| scanflow | Dependabot (#15), gitleaks (#8), npm audit (#6, #9) — ждут решения |
| yesbeatru | проверка секретов в PR (#537), цена в микроразметке каталога числом (#708/#709, слиты 03.12) |
| HASSR-Online | главная без JS кабинета: патч склейки манифестов route groups в Next (#370, слит 04.12) |
| scanflow, OrdersFlow | `lastmod` в sitemap без «сегодня» (27.11) |
| scanflow, ProjectsFlow, TasksFlow | `Clean-param` в robots.txt — метки рекламы и `ysclid` склеиваются в Яндексе (04.12, слиты; у HASSR и OrdersFlow было) |
| ProjectsFlow, TasksFlow | RSS блога `/blog/rss.xml` + `rel=alternate` в `<head>` (ProjectsFlow #138, TasksFlow #24 — 05.12, ждут решения) |
| ProjectsFlow | `/favicon.ico` (был 404), логотип `Organization`/`publisher` — PNG 512 вместо SVG/og.png, `BreadcrumbList` у статей (06.12, #140) |
| TasksFlow | `/favicon.ico` (был 404) (06.12, #25) |
| OrdersFlow | шрифты с нашего домена вместо Google Fonts, заголовки Manrope вместо Space Grotesk без кириллицы (#35, 10.12) |
| yesbeatru | `Content-Signal` и `Clean-param` в robots.txt + `robots.txt` в списке выкладки, тест `tests/seo/robots.php` (#892 → main, #893 → prod, 12.12, ждут решения) |

Дополняй таблицу в каждом PR этого скилла — или полагайся на `ledger.mjs`.

### Ждут слияния (не повторять)

Смотри `ledger.mjs` (открытые PR). На 12.12: ProjectsFlow #138 #140 #153 #154, TasksFlow #24 #25 #26, OrdersFlow #35 #36, yesbeatru #892 #893.

### Идеи, ещё не сделанные (бери сверху, вычёркивай)

- **yesbeatru**: в `robots.txt` нет строки `Sitemap:` (карта — `/sitemap.xml`). 12.12 сверено: боевой `robots.txt`
  совпадает с `main`, в список выкладки добавлен (#892/#893). Но `sitemap.php` строит карту по `HTTP_HOST`, а
  `robots.txt` общий для всех доменов мультисайта — статичная строка `Sitemap: https://yesbeat.ru/…` отправит роботов
  чужого домена в карту yesbeat. Нужен `robots.php` по домену + правило nginx в FastPanel (выкладка его не переносит) —
  вопрос владельцу, не PR. Там же `yandex.php` пишет дату YML как `H:m` (месяц вместо
  минут) — тоже не в списке выкатки. Сначала сверка прода (`prod-drift-check`), потом PR в `main` + `prod`.

- ~~**scanflow**: JSON-LD главной и статей~~ — уже есть (`SoftwareApplication`, `FAQPage`, `BlogPosting`). Цена «0 ₽, открытая бета»
  в разметке верна, пока идёт бета: тарифы 990/4 990 ₽ переносить в `offers` — когда включится оплата.
  Осталось: RSS блога (`/blog/rss.xml`, как у OrdersFlow).
- ~~**OrdersFlow**: `Restaurant`/`Menu` JSON-LD на `/m/:slug`~~ — не делать: страница `noindex`, разметку поиск не увидит.
- **yesbeatru**: ~~`Product` + `Offer`~~ (уже есть с 10.09); осталось `ItemList` в каталоге и `MusicRecording` (BPM, длительность) в карточке трека (цена, BPM, длительность) —
  витрина в Google/Яндексе; `ItemList` в каталоге. Выкладка — двумя PR (main + prod).
- ~~**TasksFlow**: прайс-якорь «за сотрудника в месяц»~~ — владелец закрыл дважды (#21, #22), не предлагать. (`HowTo` не делать: Google убрал этот расширенный сниппет в 2023.)
- Пробелы из `seo-parity.sh` на 05.12: IndexNow у ProjectsFlow (образец — TasksFlow `server/indexnow.ts` + шаг в `deploy.yml`; у scanflow уже есть), hreflang/BreadcrumbList у ProjectsFlow. ~~RSS у ProjectsFlow и TasksFlow~~ — сделано 05.12.
  ⚠ «—» в матрице — повод проверить, а не готовая находка: 05.12 og-png у ProjectsFlow был ложным «—» (`new URL('/og.png', SITE)` не ловился шаблоном; шаблон расширен).
- **HASSR-Online**: аудит Core Web Vitals лендинга (LCP-картинка с `fetchpriority=high`, `font-display`). Сделано частично:
  JS кабинета с главной убран (#370). Осталось: HTML главной ~580 КБ (RSC-данные дублируют разметку), 6 CSS по ~440 КБ.
- ~~**yesbeatru**: `ItemList` с адресами `/products/…` в каталоге~~ — не делать: `robots.txt` закрывает `/products/`
  (`Disallow: /products/`), карточки товаров роботу недоступны. По той же причине JSON-LD `Product` на странице товара
  поиск не видит — это вопрос владельцу, а не PR.
- Финансы везде: годовая оплата со скидкой (если в биллинге есть `months: 12`) — показать экономию на лендинге.
- Визуал: прогнать скилл [`heydamir/unslop`](https://github.com/heydamir/unslop) по одной странице
  и взять только 2–3 правки, совместимые с дизайн-системой репозитория.

## 3. Что не трогать

- PR Dependabot и других ботов, PR людей и других сессий — не сливать, не закрывать, не комментировать.
- Старые PR этой рутины — только перечислить в письме «ждут решения».
- Не мержить свой PR: решение владельца. Деплой — только через `main`.
- Секреты, `.env`, прод-данные — никогда в коммит и в письмо.

## 3а. Перед PR: пересечения с теми, что ждут решения

Рутина PR не сливает, и они копятся (08.12 только от неё ждали решения 8: scanflow #71, #72; ProjectsFlow #138, #140,
#153; TasksFlow #19, #24, #25). Новый PR в те же файлы даст конфликт у того, кто сольётся вторым.

```bash
node scanflow/.claude/skills/improvement-routine/pr-overlap.mjs                      # все репозитории
node scanflow/.claude/skills/improvement-routine/pr-overlap.mjs ProjectsFlow <мои файлы>  # перед открытием PR
```

Пересечение есть — назвать его в «Рисках» PR и в письме (номер PR и файлы). В репозитории, где от рутины ждут решения
три PR и больше, новый не открывать, пока владелец не разберёт очередь: взять другой репозиторий.

Сделано 08.12: ProjectsFlow #154 — своя обложка превью (`/og/<slug>.png`) у каждой статьи журнала; пересекается с #140
и #138 в `BaseLayout.astro`. Обложки статей уже есть у TasksFlow и OrdersFlow; у scanflow и HASSR-Online — проверить.

## 4. Письмо владельцу (PushNotification = пуш + почта)

```
<routine_summary>
<главное: что за PR и зачем — одна фраза>. <ссылка>.
Что сделано: … Эффект: … Риски: … Проверки: …
Ждут решения с прошлых заходов: …
Идея для рутины: <каждый раз новая, см. п. 5>
</routine_summary>
```

## 5. Улучшение самой рутины — каждый раз новое

В конце письма одна новая идея, которой нет в этом списке; добавь её сюда же в PR.

Уже предложено: скилл с журналом (этот файл), Setup script среды (`env-setup.sh`),
правило «ботов не трогать», готовый текст промпта (`PROMPT.md`),
сверка «разметка ↔ видимая цена» на проде: `curl` главной, вытащить `offers` из JSON-LD и
числа рядом с «₽» из HTML без JS — расхождение = находка (так найден OrdersFlow #11: робот
видел «0 ₽», а разметка — 4 900–19 900 ₽ при цене 15 000).
Тренды по языку стека, а не по звёздам вообще (в общем топе — эмуляторы и хайп):
`gh api -X GET search/repositories -f q="language:PHP created:>$(date -d '-90 days' +%F) stars:>100" -f sort=stars`
(и `TypeScript`). OSS Insight trends с 01.03.2026 недоступен — не тратить на него время.
Сверка `<head>` всех боевых сайтов одной командой — `bash head-audit.sh` (рядом с этим файлом): код ответа,
canonical, типы JSON-LD и чем на самом деле отвечает `og:image`. SVG или не-картинка в `og:image` = ссылка в
Telegram/WhatsApp/VK без превью (так найден TasksFlow #17). Запускать в п. 0, до выбора идеи; единичное
«НЕ ОТКРЫЛСЯ» — сбой прокси облака, перепроверить.
Обход soft-404 по всем сайтам: `curl -o /dev/null -w '%{http_code}' https://<сайт>/no-such-page-xyz`;
200 = находка (так найден ProjectsFlow #92; scanflow, OrdersFlow и TasksFlow уже отдают 404).
Проверки боевых сайтов (и `head-audit.sh`) — с раннера GitHub Actions, а не из облачного контейнера: 21.11 из
контейнера не открылись scanflow.ru, wesetup.ru и yesbeat.ru (len=0), projectsflow.ru — через раз.
Нужен еженедельный workflow `seo-probe.yml` (curl: код главной, неизвестного пути, robots,
sitemap, llms.txt, canonical, og:image) с отчётом в summary; рутина читает итог через `actions_list`.
«Чужой» JS на публичных страницах — `bash bundle-audit.sh` (рядом): число и вес скриптов главной, флаг на файлы с
`(dashboard)`/`cabinet`/`admin` в пути (так найден HASSR-Online #370, 344 КБ кабинета на главной wesetup.ru). Модуль из
RSC-данных Next опознаётся по номеру: `grep -oE '[,{]<id>:.{0,300}'` в чанках из его списка.
Иконки — частая дыра: `apple-touch-icon` на SVG (iPhone не покажет), нет `/favicon.ico` (404), в манифесте нет PNG
192/512 (Android не предложит установить), у `Organization` нет `logo` (так найден OrdersFlow #16). Проверка по
коду, без прода: `grep -rn 'apple-touch-icon\|"icons"' --include=*.html --include=*.webmanifest --include=*.ts` во всех
репозиториях; SVG в `apple-touch-icon` или манифест без PNG = находка.
SEO-инварианты по исходникам — `bash seo-grep.sh` (рядом с этим файлом): `lastmod` = «сегодня» в sitemap,
SVG в `og:image`, `noindex`, canonical на http/localhost — grep по всем репозиториям, сеть не нужна. Запускать
в п. 0 вместе с `head-audit.sh`: 27.11 из облака не открылся ни один боевой сайт, а grep нашёл «сегодня» в
sitemap scanflow и OrdersFlow.
Сверка микроразметки в HTML-атрибутах, а не только в JSON-LD: `grep -rn 'itemprop="price"'` по шаблонам.
Если цена идёт через форматтер витрины (`convert`, `number_format`, `toLocaleString`), робот получает «1 490» или
«19,99», и валидатор отклоняет всю разметку. Так найдены yesbeatru #708/#709. Нужна проверка `is_numeric` в тесте
(`tests/seo/catalog_offer.php` — образец: настоящий форматтер, без базы).
Матрица «у кого из сайтов есть SEO-приём» — `bash seo-parity.sh` (рядом): Clean-param, Content-Signal, llms.txt, IndexNow,
RSS, PNG в og:image, FAQPage, BreadcrumbList, hreflang по исходникам всех репозиториев, сеть не нужна. Пустая клетка
там, где у соседей «+», — готовый PR с образцом под рукой (так найден Clean-param 04.12: был у HASSR и OrdersFlow,
не было у трёх других). Запускать в п. 0 вместе с `seo-grep.sh`.
Очередь идей в машинном виде — `ideas.yml` рядом (репозиторий, приём, приоритет визуал/SEO/финансы, статус `todo|pr #N|merged|rejected`, образец): рутина берёт верхнюю `todo`, письмо показывает очередь, а владелец может переставить строки прямо в GitHub — вместо прозы в «Идеи, ещё не сделанные», где вычёркивание вручную расходится с `ledger.mjs` (предложено 05.12).
Иконки из SVG без ручной работы — `node svg-icons.mjs <знак.svg> <папка>` (рядом): Chromium рисует 16/32/48/512,
`convert` собирает ICO (у ImageMagick в облаке нет SVG-делегата). Строка `favicon.ico` в `seo-parity.sh` ищет файл,
а не текст: так 06.12 найдены 404 на `/favicon.ico` у ProjectsFlow и TasksFlow. Логотип в JSON-LD — только квадратный
растр ≥112 px: `grep -rn "logo" --include=*.astro --include=*.ts | grep -E "svg|og\.png"` = находка.
«Видимое ↔ разметка» для вопросов: `head-audit.sh` теперь ругается, когда на странице есть блок «Вопросы и ответы»,
а `FAQPage` в JSON-LD нет (так найден TasksFlow #26: FAQ на главной был, разметки — только у статей блога).
Шире — правило «одна функция на текст»: ответ, который виден человеку и уходит в разметку или `/llms.txt`,
собирается одной функцией, иначе цена в сниппете разъедется с ценой на странице.
Шрифты без кириллицы — `bash font-audit.sh` (рядом): по каждой ссылке Google Fonts в исходниках спрашивает у Google CSS
и ищет подмножество `/* cyrillic */`. Шрифт без кириллицы в заголовках = в одной строке два шрифта (буквы — запасной,
цифры и латиница — сам шрифт); так найден OrdersFlow #35 (Space Grotesk). На 10.12 остались: yesbeatru `Kanit` и
`Droid Sans` (`404.html`), scanflow `Outfit` (`tools/hero-video`, не сайт) — мелочь, но первая страница yesbeatru 404 —
кандидат. Чинить — самохостингом (`@fontsource-variable`, образец — OrdersFlow `public/fonts.css` + `scripts/smoke-fonts.mts`).
Одна ветка вместо стопки PR рутины — `bash merge-routine-prs.sh` (рядом) в начале захода: вливает все открытые
PR «Рутина «тренды → предложения»» в ветку дня и объединяет конфликтующие строки SKILL.md. Каждый заход дописывает
одни и те же места (таблица, п. 5), и к 12.12 висело пять PR (#71–#76), которые после слияния любого одного
становились красными. Письмо говорит «слить один #N, остальные закрыть — вошли в него» (предложено 12.12).
Кандидаты на следующие разы: проверка сниппетов через Rich Results Test в Playwright;
ежемесячный отчёт по позициям из Яндекс.Вебмастера (нужен токен в секретах среды);
снимки «до/после» визуальных PR прямо в описании (скилл visual-check).

## Облачная среда: Setup script

claude.ai/code → настройки среды рутины → **Setup script**: вставить содержимое
`env-setup.sh` (или `bash /home/user/scanflow/.claude/skills/improvement-routine/env-setup.sh`,
если репозитории к этому моменту уже клонированы). Тогда `npm ci` не тратит время в каждом заходе.
