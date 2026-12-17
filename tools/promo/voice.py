"""Озвучка видео-обзора: каждая строка narration.json → свой WAV и длительности.

Синтезатор — Vosk TTS (Apache 2.0, коммерческое использование разрешено),
русская модель vosk-model-tts-ru-0.9-multi, голос из narration.json.
Модель (~750 МБ) в git не лежит: `bash tools/promo/voice.sh` сам
поставит venv и модель в ~/.cache/scanflow-promo и запустит этот скрипт.
Вручную: python voice.py --model <папка vosk-model-tts-ru-0.9-multi>.

Пишет output/promo/voice/<id>.wav и output/promo/voice/timing.json — по ним
video.mjs раскладывает сцены, субтитры и звук.
"""
import argparse
import json
import pathlib
import re

import numpy as np
import soundfile as sf
from vosk_tts import Model, Synth

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / "output/promo/voice"
SR = 22050


def tts_text(line):
    """Синтезатор не знает «ёлочек» и неразрывных пробелов."""
    text = line.get("say") or line["text"]
    text = re.sub(r"[«»“”„]", "", text).replace(" ", " ")
    return text


def trim(audio, threshold=0.012, pad=0.09):
    """Тишина по краям — прочь, оставляем 90 мс воздуха (не съесть первую «т»)."""
    loud = np.where(np.abs(audio) > threshold)[0]
    if len(loud) == 0:
        return audio
    a = max(0, loud[0] - int(pad * SR))
    b = min(len(audio), loud[-1] + int(pad * SR))
    return audio[a:b]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, help="папка vosk-model-tts-ru-0.9-multi")
    args = parser.parse_args()
    spec = json.loads((ROOT / "tools/promo/narration.json").read_text(encoding="utf-8"))
    voice = spec["voice"]
    synth = Synth(Model(model_path=args.model))
    OUT.mkdir(parents=True, exist_ok=True)
    timing = []
    for line in spec["lines"]:
        audio = synth.synth_audio(tts_text(line), speaker_id=voice["speaker"], speech_rate=voice.get("rate", 1.0))
        # synth_audio отдаёт int16.
        audio = np.asarray(audio).flatten().astype(np.float32) / 32768.0
        audio = trim(audio)
        # Одинаковая громкость строк: RMS к −20 dBFS, пик не выше −1 dBFS.
        rms = float(np.sqrt(np.mean(audio**2))) or 1.0
        audio = audio * (10 ** (-20 / 20) / rms)
        peak = float(np.abs(audio).max())
        if peak > 0.89:
            audio = audio * (0.89 / peak)
        path = OUT / f"{line['id']}.wav"
        sf.write(path, audio, SR, subtype="PCM_16")
        timing.append({"id": line["id"], "duration": round(len(audio) / SR, 3)})
        print(f"{line['id']:<10} {len(audio) / SR:5.2f} c  {line['text']}")
    (OUT / "timing.json").write_text(json.dumps({"sampleRate": SR, "lines": timing}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Итого речи: {sum(t['duration'] for t in timing):.1f} c")


if __name__ == "__main__":
    main()
