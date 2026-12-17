"""Отметки слов в озвучке: когда в каждом WAV начинается каждое слово.

Распознаёт output/promo/voice/<id>.wav офлайн (Vosk, модель
vosk-model-small-ru-0.22, Apache 2.0) и сопоставляет услышанное со строкой
`say` из narration.json. Распознаватель ошибается («один эс» слышит как
«один из»), поэтому слова сопоставляются выравниванием по сходству букв, а
не по равенству; слову без пары время делится по длине между соседями.

Пишет output/promo/voice/words.json: для каждой строки — длительность WAV,
текст `say` и время начала каждого его слова (секунды от начала WAV). По
нему video.mjs подсвечивает слова в субтитрах и ставит касания в кадре
ровно на нужное слово. Без words.json video.mjs считает время по длине слов
(точность ±0,3 с). Запускает voice.sh после синтеза.

    python align.py --model <папка vosk-model-small-ru-0.22>
"""
import argparse
import json
import pathlib
import re
import wave

from vosk import KaldiRecognizer, Model, SetLogLevel

ROOT = pathlib.Path(__file__).resolve().parents[2]
VOICE = ROOT / "output/promo/voice"


def say_words(line):
    """Слова `say` без ударений и знаков; тире — не слово."""
    text = (line.get("say") or line["text"]).replace("+", "")
    return [w for w in (re.sub(r"[«»“”„,.:;!?]", "", t) for t in text.split()) if w and w != "—"]


def norm(w):
    return w.lower().replace("ё", "е").replace("-", "")


def sim(a, b):
    """Сходство слов 0…1 по расстоянию Левенштейна."""
    a, b = norm(a), norm(b)
    if not a or not b:
        return 0.0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return 1 - prev[-1] / max(len(a), len(b))


def align(said, heard):
    """Глобальное выравнивание (Нидлман — Вунш): индекс услышанного слова для каждого слова `say` или None."""
    gap = -0.35
    n, m = len(said), len(heard)
    score = [[0.0] * (m + 1) for _ in range(n + 1)]
    back = [[None] * (m + 1) for _ in range(n + 1)]
    for i in range(1, n + 1):
        score[i][0], back[i][0] = gap * i, "up"
    for j in range(1, m + 1):
        score[0][j], back[0][j] = gap * j, "left"
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            options = [
                (score[i - 1][j - 1] + sim(said[i - 1], heard[j - 1]["word"]) - 0.45, "diag"),
                (score[i - 1][j] + gap, "up"),
                (score[i][j - 1] + gap, "left"),
            ]
            score[i][j], back[i][j] = max(options)
    pairs = [None] * n
    i, j = n, m
    while i > 0 or j > 0:
        step = back[i][j]
        if step == "diag":
            if sim(said[i - 1], heard[j - 1]["word"]) >= 0.3:
                pairs[i - 1] = j - 1
            i, j = i - 1, j - 1
        elif step == "up":
            i -= 1
        else:
            j -= 1
    return pairs


def starts(said, heard, duration):
    """Время начала каждого слова: от пары, иначе по длине слов между соседними парами."""
    pairs = align(said, heard)
    known = {i: heard[p]["start"] for i, p in enumerate(pairs) if p is not None}
    # Пары должны идти по времени: выпавшая из порядка — без пары.
    last = -1.0
    for i in sorted(known):
        if known[i] <= last:
            del known[i]
        else:
            last = known[i]
    out = []
    i = 0
    while i < len(said):
        if i in known:
            out.append(known[i])
            i += 1
            continue
        j = i
        while j < len(said) and j not in known:
            j += 1
        a = out[-1] + 0.05 if out else 0.0
        if out and (i - 1) in known:
            end_prev = heard[pairs[i - 1]]["end"]
            a = max(a, end_prev)
        b = known[j] if j < len(said) else duration
        lengths = [len(norm(w)) + 3 for w in said[i:j]]
        total = sum(lengths) or 1
        acc = 0
        for k in range(i, j):
            out.append(round(a + (b - a) * acc / total, 3))
            acc += lengths[k - i]
        i = j
    return [round(t, 3) for t in out], sum(p is not None for p in pairs)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, help="папка vosk-model-small-ru-0.22")
    args = parser.parse_args()
    SetLogLevel(-1)
    spec = json.loads((ROOT / "tools/promo/narration.json").read_text(encoding="utf-8"))
    model = Model(args.model)
    result = {}
    for line in spec["lines"]:
        path = VOICE / f"{line['id']}.wav"
        with wave.open(str(path), "rb") as wf:
            rec = KaldiRecognizer(model, wf.getframerate())
            rec.SetWords(True)
            heard = []
            while True:
                data = wf.readframes(4000)
                if not data:
                    break
                if rec.AcceptWaveform(data):
                    heard += json.loads(rec.Result()).get("result", [])
            heard += json.loads(rec.FinalResult()).get("result", [])
            duration = wf.getnframes() / wf.getframerate()
        said = say_words(line)
        times, matched = starts(said, heard, duration)
        result[line["id"]] = {"duration": round(duration, 3), "say": line.get("say") or line["text"], "starts": times}
        print(f"{line['id']:<10} {matched}/{len(said)} слов по распознаванию: " + " ".join(f"{w}@{t:.2f}" for w, t in zip(said, times)))
    (VOICE / "words.json").write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
