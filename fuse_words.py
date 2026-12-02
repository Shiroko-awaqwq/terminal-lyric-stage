#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把多份逐词时间融合成一份 progressive SRT。

候选来源可以是：
  - word_srt.py 的输出（Whisper 词级时间 + 歌词锚定）
  - align_ctc.py 的输出（wav2vec2 / hubert 强制对齐）

每个候选 SRT 都是「一词一条」的 progressive 字幕，条数相同、顺序相同，
所以可以直接按条号逐词融合：开始时间取各候选的中位数，结束时间取中位数
但不超过下一个词的开始时间。文字一律用参考字幕里的累积文本。

用法：
  python fuse_words.py --ref 参考.srt \\
      --src out/ctc-w2v.srt --src out/ctc-hubert.srt \\
      --whisper-json out/large-v3.json \\
      -o out/fused.srt --json out/fused.json

融合规则：
  - 被 Whisper ASR 实际识别并锚定到的词，用 Whisper 的时间（长音、重复段落里
    它最可靠，CTC 容易被长音带偏）；
  - 其余词（ASR 没唱到的安静段等）用各 CTC 候选的中位数。
不给 --whisper-json 时退化为对所有候选取中位数。
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from pathlib import Path

from word_srt import (
    Cue,
    align_lyrics,
    compare_cues,
    fmt_time,
    lyrics_from_progressive,
    parse_srt,
    write_srt,
)


def load_cues(path: Path) -> list[Cue]:
    return parse_srt(path.read_text(encoding="utf-8-sig"))


# Whisper 锚点与 CTC 中位数相差超过这么多秒，说明锚到了重复段落里的
# 另一遍（同一句在后 20 多秒又唱一次），整词弃用、交给 CTC 兜底。
ANCHOR_TOLERANCE = 10.0


def fuse(sources: list[list[Cue]], ref: list[Cue],
         anchor_cues: list[Cue] | None = None,
         anchored: list[bool] | None = None,
         duration: float | None = None) -> list[Cue]:
    n = len(ref)
    for path, cues in sources:
        if len(cues) != n:
            raise ValueError(f"{path} 有 {len(cues)} 条，参考字幕有 {n} 条，无法逐词融合")
    if anchor_cues is not None and len(anchor_cues) != n:
        raise ValueError(f"Whisper 对齐有 {len(anchor_cues)} 条，参考字幕有 {n} 条")

    mid_starts = [statistics.median(cues[i].start for _, cues in sources) for i in range(n)]
    mid_ends = [statistics.median(cues[i].end for _, cues in sources) for i in range(n)]
    starts = list(mid_starts)
    ends = list(mid_ends)

    trusted: set[int] = set()
    if anchor_cues is not None and anchored is not None:
        for i in range(n):
            if not anchored[i]:
                continue
            if abs(anchor_cues[i].start - mid_starts[i]) > ANCHOR_TOLERANCE:
                continue
            trusted.add(i)
            starts[i] = anchor_cues[i].start
            ends[i] = anchor_cues[i].end

    # 行内：未锚定词的时间夹在相邻可信锚点之间，避免两个来源互相越界
    lines = lyrics_from_progressive(ref)
    counts = [len(line.split()) for line in lines]
    if sum(counts) == n:
        offset = 0
        for count in counts:
            a, b = offset, offset + count
            offset = b
            known = [i for i in range(a, b) if i in trusted]
            for i in range(a, b):
                if i in trusted:
                    continue
                lo = hi = None
                for k in known:
                    if k < i:
                        lo = starts[k] + 0.001
                    elif hi is None:
                        hi = starts[k] - 0.001
                if lo is not None and hi is not None and hi > lo:
                    starts[i] = min(max(starts[i], lo), hi)
                elif lo is not None:
                    starts[i] = max(starts[i], lo)

    # 全局单调：progressive 链的 start 只能前进，否则播放器会回跳到旧字幕
    prev = -1.0
    for i in range(n):
        s = max(starts[i], 0.0)
        if s < prev + 0.001:
            s = prev + 0.001
        starts[i] = s
        prev = s

    # 每条保持到下一个词/下一行接管，避免词间停顿导致字幕闪空
    for i in range(n):
        if i + 1 < n:
            ends[i] = starts[i + 1]
        else:
            ends[i] = max(ends[i], starts[i] + 0.005)

    # 最后一个词离结尾不远时，保持到音频结束前（长音不会提前消失）
    if duration:
        tail = duration - 0.2
        if 0.0 < tail - ends[-1] <= 8.0:
            ends[-1] = tail

    fuse.last_stats = {
        "trusted": len(trusted),
        "rejected": sum(1 for i in range(n) if anchored and anchored[i]) - len(trusted),
    }
    return [Cue(starts[i], ends[i], ref[i].text) for i in range(n)]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="融合多份逐词时间并输出 SRT")
    parser.add_argument("--ref", required=True, help="参考 progressive SRT（提供文字与条数）")
    parser.add_argument("--src", action="append", required=True,
                        help="候选 SRT（一词一条），可重复给多个")
    parser.add_argument("--whisper-json",
                        help="word_srt.py 输出的 JSON；被 ASR 锚定到的词优先用 Whisper 时间")
    parser.add_argument("-o", "--out", required=True, help="输出 SRT")
    parser.add_argument("--json", help="额外输出融合后的逐词 JSON")
    parser.add_argument("--compare", help="与另一份 SRT 对比开始时间，默认用 --ref")
    args = parser.parse_args(argv)

    ref_path = Path(args.ref)
    if not ref_path.is_file():
        print(f"找不到参考字幕：{ref_path}", file=sys.stderr)
        return 2
    ref = load_cues(ref_path)
    sources = []
    for s in args.src:
        p = Path(s)
        if not p.is_file():
            print(f"找不到候选字幕：{p}", file=sys.stderr)
            return 2
        sources.append((p, load_cues(p)))

    anchor_cues = anchored = duration = None
    if args.whisper_json:
        wp = Path(args.whisper_json)
        if not wp.is_file():
            print(f"找不到 Whisper JSON：{wp}", file=sys.stderr)
            return 2
        data = json.loads(wp.read_text(encoding="utf-8"))
        duration = float(data["duration"])
        anchor_cues, _, _, anchored = align_lyrics(
            lyrics_from_progressive(ref), data["words"], duration)

    cues = fuse(sources, ref, anchor_cues, anchored, duration)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    write_srt(cues, out_path)

    comparison = compare_cues(cues, ref)
    if args.compare:
        p = Path(args.compare)
        if p.is_file():
            comparison = compare_cues(cues, load_cues(p))

    if args.json:
        payload = {
            "sources": [str(p) for p, _ in sources],
            "cues": [{"start": c.start, "end": c.end, "text": c.text} for c in cues],
        }
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    stats = getattr(fuse, "last_stats", {"trusted": 0, "rejected": 0})
    print(
        f"融合 {len(sources)} 份候选，共 {len(cues)} 条；"
        f"采用 Whisper 锚点 {stats['trusted']} 条，"
        f"因跨段错锚丢弃 {stats['rejected']} 条"
    )
    if comparison:
        print(
            "与参考对比：匹配 {matched} 条，开始时间中位偏差 {median_abs:.3f}s，"
            "P90 {p90_abs:.3f}s，最大 {max_abs:.3f}s，中位有符号偏差 {median_signed:+.3f}s".format(**comparison)
        )
    print(f"已写入：{out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
