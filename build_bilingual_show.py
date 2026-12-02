#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""双语 SRT -> show.json。

约定：每个英文歌词块后面紧跟一条中文翻译块；作词 / 作曲 / [by 等头部会被跳过。
生成的 show.json 可以直接交给 subtitle-player.mjs 播放。

用法：
  python build_bilingual_show.py song.srt -o songs/song/show.json \
      --title "Song" --duration 240 \
      --fx 54:glitch --fx 75:white --fx 97:chaos

--fx 是「歌曲绝对秒数:效果名」，可以重复多次；不写就全程 normal。
--shift 只平移歌词时间，不动 --fx（效果点通常按听歌/看 MV 的绝对时间给）。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

from build_show import line_mood, word_mood

HAN = re.compile(r"[㐀-鿿]")
FX_NAMES = {
    "normal", "intro", "faint", "glitch", "white",
    "chaos", "anim", "redwhite", "redchaos", "super",
}
GLITCH_FX = {"glitch", "chaos", "anim", "redwhite", "redchaos", "super"}


def parse_srt(path: Path):
    text = path.read_text(encoding="utf-8-sig").replace("\r\n", "\n")
    blocks = []
    for chunk in re.split(r"\n\s*\n", text.strip()):
        lines = chunk.split("\n")
        timing = next((i for i, line in enumerate(lines) if "-->" in line), None)
        if timing is None:
            continue
        match = re.match(
            r"\s*(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)",
            lines[timing],
        )
        if not match:
            continue
        start = (int(match.group(1)) * 3600 + int(match.group(2)) * 60
                 + int(match.group(3)) + int(match.group(4)) / 1000)
        end = (int(match.group(5)) * 3600 + int(match.group(6)) * 60
               + int(match.group(7)) + int(match.group(8)) / 1000)
        body = " ".join(lines[timing + 1:]).strip()
        if body:
            blocks.append((start, end, body))
    return blocks


def pair_bilingual(blocks):
    """英文块 -> 紧跟的中文块。返回 [(start, end, english, chinese)]。"""
    pairs = []
    pending = None
    for start, end, body in blocks:
        clean = re.sub(r"\s+", " ", body).strip()
        if not clean:
            continue
        if "作词" in clean or "作曲" in clean or clean.startswith("[by"):
            continue
        if HAN.search(clean):
            if pending:
                pairs.append((pending[0], pending[1], pending[2], clean))
                pending = None
            continue
        if pending:
            pairs.append((pending[0], pending[1], pending[2], ""))
        pending = (start, end, clean)
    if pending:
        pairs.append((pending[0], pending[1], pending[2], ""))
    return pairs


def parse_fx(values):
    timeline = []
    for item in values:
        t_text, sep, fx = item.partition(":")
        if not sep or fx not in FX_NAMES:
            raise SystemExit(f"--fx 格式应为 秒:效果名，有效效果：{', '.join(sorted(FX_NAMES))}")
        timeline.append({"t": round(float(t_text), 3), "fx": fx})
    timeline.sort(key=lambda seg: seg["t"])
    return timeline


def fx_for(t, timeline):
    fx = "normal"
    for seg in timeline:
        if t >= seg["t"]:
            fx = seg["fx"]
        else:
            break
    return fx


def main(argv=None):
    parser = argparse.ArgumentParser(description="双语 SRT -> show.json")
    parser.add_argument("srt", help="双语 SRT（英文行后跟中文行）")
    parser.add_argument("-o", "--out", required=True, help="输出 show.json")
    parser.add_argument("--title", default="", help="曲名")
    parser.add_argument("--duration", type=float, default=0.0, help="总时长（秒），默认取最后一句的结束时间")
    parser.add_argument("--shift", type=float, default=0.0, help="歌词整体平移秒数，正数表示推迟")
    parser.add_argument("--fx", action="append", default=[], metavar="秒:效果", help="分段演出，可重复")
    args = parser.parse_args(argv)

    srt = Path(args.srt)
    if not srt.is_file():
        raise SystemExit(f"找不到字幕：{srt}")

    timeline = parse_fx(args.fx)
    pairs = pair_bilingual(parse_srt(srt))
    if not pairs:
        raise SystemExit("没有解析到任何歌词，请检查 SRT 格式")

    lines = []
    cues = []
    for start, end, english, chinese in pairs:
        if end <= start:
            continue
        start = max(0.0, start + args.shift)
        end = max(start + 0.05, end + args.shift)
        mood = line_mood(english)
        words = [{"w": word, "m": word_mood(word, mood)} for word in english.split()]
        index = len(lines)
        fx = fx_for(start, timeline)
        lines.append({
            "i": index,
            "start": round(start, 3),
            "end": round(end, 3),
            "text": english,
            "translation": chinese,
            "mood": mood,
            "glitch": fx in GLITCH_FX,
            "fx": fx,
            "words": words,
        })
        step = (end - start) / max(1, len(words))
        for k in range(len(words)):
            cue_start = start + k * step
            cue_end = start + (k + 1) * step if k < len(words) - 1 else end
            cues.append({"s": round(cue_start, 3), "e": round(cue_end, 3), "l": index, "k": k})

    last_end = max((line["end"] for line in lines), default=0.0)
    show = {
        "title": args.title or srt.stem,
        "duration": round(args.duration or last_end, 3),
        "lines": lines,
        "cues": cues,
        "fxTimeline": timeline,
    }

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(show, ensure_ascii=False, indent=1), encoding="utf-8")

    print(f"lines={len(lines)} cues={len(cues)} "
          f"translated={sum(1 for line in lines if line['translation'])}")
    print("fx:", dict(Counter(line["fx"] for line in lines)))
    print(f"已写入：{out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
