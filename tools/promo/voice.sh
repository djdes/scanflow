#!/usr/bin/env bash
# Озвучка видеообзора одной командой: при первом запуске ставит Vosk TTS
# (venv) и русскую модель (~750 МБ) в кэш, синтезирует фразы (voice.py),
# потом распознаёт их обратно и снимает время каждого слова (align.py:
# распознаватель Vosk и маленькая модель ~45 МБ).
#
#   bash tools/promo/voice.sh
#
# Кэш — $PROMO_CACHE или ~/.cache/scanflow-promo; в git ничего не попадает.
# Модели — vosk-model-tts-ru-0.9-multi и vosk-model-small-ru-0.22, Apache 2.0.
set -euo pipefail

CACHE="${PROMO_CACHE:-$HOME/.cache/scanflow-promo}"
MODEL_NAME=vosk-model-tts-ru-0.9-multi
MODEL="${VOSK_TTS_MODEL:-$CACHE/$MODEL_NAME}"
PY="$CACHE/venv/bin/python"
mkdir -p "$CACHE"

# tokenizers 1.0 убрал tokenizers.implementations, на котором держится vosk-tts 0.3.61 — версии точные.
if [ ! -x "$PY" ] || ! "$PY" -c "import vosk_tts" 2>/dev/null; then
  echo "Ставлю vosk-tts в $CACHE/venv"
  python3 -m venv "$CACHE/venv"
  "$CACHE/venv/bin/pip" install --quiet vosk-tts==0.3.61 soundfile==0.13.1 tokenizers==0.23.3 numpy
fi

if [ ! -d "$MODEL" ]; then
  echo "Скачиваю модель $MODEL_NAME (~750 МБ)"
  curl -fL --retry 3 -o "$CACHE/$MODEL_NAME.zip" "https://alphacephei.com/vosk/models/$MODEL_NAME.zip"
  "$PY" -m zipfile -e "$CACHE/$MODEL_NAME.zip" "$CACHE"
  rm "$CACHE/$MODEL_NAME.zip"
fi

"$PY" -I "$(dirname "$0")/voice.py" --model "$MODEL"

ASR_NAME=vosk-model-small-ru-0.22
ASR_MODEL="$CACHE/asr-model/$ASR_NAME"
ASR_PY="$CACHE/asr-venv/bin/python"
if [ ! -x "$ASR_PY" ] || ! "$ASR_PY" -c "import vosk" 2>/dev/null; then
  echo "Ставлю vosk в $CACHE/asr-venv"
  python3 -m venv "$CACHE/asr-venv"
  "$CACHE/asr-venv/bin/pip" install --quiet vosk==0.3.45
fi
if [ ! -d "$ASR_MODEL" ]; then
  echo "Скачиваю модель $ASR_NAME (~45 МБ)"
  mkdir -p "$CACHE/asr-model"
  curl -fL --retry 3 -o "$CACHE/asr-model/$ASR_NAME.zip" "https://alphacephei.com/vosk/models/$ASR_NAME.zip"
  "$ASR_PY" -m zipfile -e "$CACHE/asr-model/$ASR_NAME.zip" "$CACHE/asr-model"
  rm "$CACHE/asr-model/$ASR_NAME.zip"
fi
"$ASR_PY" -I "$(dirname "$0")/align.py" --model "$ASR_MODEL"
