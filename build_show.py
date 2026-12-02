#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把逐词 SRT + 双语 SRT 合成播放器用的 show.json。

输出内容：
  - lines[]：每句歌词（含中文翻译、整句情绪、是否 glitch 段、逐词词义情绪）
  - cues[]：逐词 progressive 时间点，指向 lines 与词下标

词义情绪用于彩色显示；glitch 段用于杂乱效果。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from word_srt import parse_srt

HAN = re.compile(r"[㐀-鿿]")

# 顺序即优先级：先匹配到的规则生效
WORD_RULES = [
    (r"\b(dream\w*)\b", "dream"),
    (r"\b(drown\w*)\b", "drowned"),
    (r"\b(choke[sd]?|suffocat\w*|pain|cracked)\b", "pain"),
    (r"\b(hold|holding|hands?|embrace|warm)\b", "warm"),
    (r"\b(asleep|sleep|tonight|ceiling|night)\b", "night"),
    (r"\b(sun)\b", "light"),
    (r"\b(numb|colder|black|faint|headaches)\b", "dark"),
    (r"\b(irreversible|incurable)\b", "curse"),
    (r"\b(pill)\b", "pill"),
    (r"\b(pleasure)\b", "pleasure"),
]
WORD_RULES = [(re.compile(p, re.I), m) for p, m in WORD_RULES]

MOOD_ORDER = [
    (r"dream|drown", "dream"),
    (r"hold|hands?|embrace|warm", "warm"),
    (r"choke|pain|suffocat|cracked", "pain"),
    (r"asleep|sleep|tonight|ceiling", "night"),
    (r"numb|black|faint|headaches|colder", "dark"),
    (r"sun", "light"),
    (r"pill", "pill"),
    (r"irreversible|incurable", "curse"),
]
MOOD_ORDER = [(re.compile(p, re.I), m) for p, m in MOOD_ORDER]

GLITCH_WORDS = ("irreversible", "pill", "black", "faint", "mouthing", "repeating", "drown")


def word_mood(word: str, line_mood: str) -> str:
    for pattern, mood in WORD_RULES:
        if pattern.search(word):
            return mood
    return line_mood


def line_mood(text: str) -> str:
    for pattern, mood in MOOD_ORDER:
        if pattern.search(text):
            return mood
    return "neutral"


def is_glitch(text: str, start: float) -> bool:
    low = text.lower()
    if any(k in low for k in GLITCH_WORDS):
        return True
    return start >= 137.0


def norm(text: str) -> str:
    text = text.lower().replace("’", "'")
    return re.sub(r"[^a-z0-9' ]+", " ", text).strip()


def bilingual_pairs(cues) -> list[tuple[str, str]]:
    """双语 SRT -> [(english, chinese)]，跳过作词/作曲/[by 等头部行。"""
    pairs: list[tuple[str, str]] = []
    pending_en: str | None = None
    for cue in cues:
        text = re.sub(r"\s+", " ", cue.text).strip()
        if not text:
            continue
        has_han = bool(HAN.search(text))
        if not has_han:
            if pending_en is not None:
                pairs.append((pending_en, ""))
            pending_en = text
            continue
        if "作词" in text or "作曲" in text or "[by" in text or ":" in text and len(text) < 16:
            continue
        if pending_en is not None:
            pairs.append((pending_en, text))
            pending_en = None
    if pending_en is not None:
        pairs.append((pending_en, ""))
    return pairs


def build(show_srt: Path, bilingual: Path | None) -> dict:
    cues = parse_srt(show_srt.read_text(encoding="utf-8-sig"))
    if not cues:
        raise ValueError(f"字幕为空：{show_srt}")

    lines: list[dict] = []
    cue_rows: list[dict] = []
    current: dict | None = None
    for cue in cues:
        text = re.sub(r"\s+", " ", cue.text).strip()
        if not text:
            continue
        if current is None or not text.startswith(current["text"]):
            current = {"text": text, "start": cue.start, "end": cue.end}
            lines.append(current)
        else:
            current["text"] = text
            current["end"] = max(current["end"], cue.end)
        words = text.split()
        cue_rows.append({"s": cue.start, "e": cue.end, "l": len(lines) - 1, "k": len(words) - 1})

    translations: list[str] = [""] * len(lines)
    if bilingual and bilingual.is_file():
        pairs = bilingual_pairs(parse_srt(bilingual.read_text(encoding="utf-8-sig")))
        by_norm = {}
        for en, zh in pairs:
            by_norm.setdefault(norm(en), zh)
        for i, line in enumerate(lines):
            translations[i] = by_norm.get(norm(line["text"]), "")
            if not translations[i] and i < len(pairs):
                translations[i] = pairs[i][1]

    out_lines = []
    for i, line in enumerate(lines):
        text = line["text"]
        mood = line_mood(text)
        words = [{"w": w, "m": word_mood(w, mood)} for w in text.split()]
        out_lines.append({
            "i": i,
            "start": round(line["start"], 3),
            "end": round(line["end"], 3),
            "text": text,
            "translation": translations[i],
            "mood": mood,
            "glitch": is_glitch(text, line["start"]),
            "words": words,
        })

    return {
        "title": show_srt.stem,
        "duration": round(max(c.end for c in cues), 3),
        "lines": out_lines,
        "cues": [{"s": round(c["s"], 3), "e": round(c["e"], 3), "l": c["l"], "k": c["k"]} for c in cue_rows],
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="合成播放器 show.json")
    parser.add_argument("srt", help="逐词 progressive SRT")
    parser.add_argument("--bilingual", help="双语 SRT（英文行后跟中文翻译行）")
    parser.add_argument("-o", "--out", required=True, help="输出 show.json")
    args = parser.parse_args(argv)

    show = build(Path(args.srt), Path(args.bilingual) if args.bilingual else None)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(show, ensure_ascii=False, indent=1), encoding="utf-8")

    with_zh = sum(1 for line in show["lines"] if line["translation"])
    glitch = sum(1 for line in show["lines"] if line["glitch"])
    print(f"lines={len(show['lines'])} cues={len(show['cues'])} "
          f"translated={with_zh}/{len(show['lines'])} glitch_lines={glitch}")
    print(f"已写入：{out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())