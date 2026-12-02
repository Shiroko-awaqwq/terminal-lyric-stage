#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用本地免费 ASR 生成逐词 progressive SRT。

流程：音频 -> faster-whisper（CTranslate2，本地运行，无需 API key）-> 词级时间戳
      -> 每条字幕只多露一个词的 progressive SRT。

两种用法：
  1) 纯识别：
       python word_srt.py LD90.mp3 -o LD90_words.srt
  2) 已知歌词（更贴合原文，时间仍来自 ASR）：
       python word_srt.py LD90.mp3 --from-srt 参考.srt -o LD90_words.srt
       python word_srt.py song.mp3 --lyrics lyrics.txt -o song.srt

首次运行会自动下载 Whisper 模型；国内网络可先设置：
  set HF_ENDPOINT=https://hf-mirror.com
  set HF_HUB_DISABLE_XET=1
"""

from __future__ import annotations

import argparse
import difflib
import json
import re
import statistics
import sys
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Cue:
    start: float
    end: float
    text: str


TIME_RE = re.compile(r"(\d{1,2}):(\d{2}):(\d{2})[,.]?(\d{1,3})")


def parse_time(value: str) -> float:
    m = TIME_RE.search(value)
    if not m:
        raise ValueError(f"无法解析时间戳：{value!r}")
    h, mi, se, ms = m.groups()
    return int(h) * 3600 + int(mi) * 60 + int(se) + int(ms.ljust(3, "0")) / 1000.0


def fmt_time(t: float) -> str:
    total_ms = int(round(max(0.0, t) * 1000))
    h, rem = divmod(total_ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def parse_srt(text: str) -> list[Cue]:
    cues: list[Cue] = []
    clean = text.replace("﻿", "").strip()
    for block in re.split(r"\r?\n\r?\n+", clean):
        lines = [ln.rstrip() for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        timing = next((i for i, ln in enumerate(lines) if "-->" in ln), None)
        if timing is None:
            continue
        left, right = lines[timing].split("-->", 1)
        body = "\n".join(lines[timing + 1:]).strip()
        if not body:
            continue
        cues.append(Cue(parse_time(left), parse_time(right), body))
    return cues


def lyrics_from_progressive(cues: list[Cue]) -> list[str]:
    """progressive SRT（逐词累积）-> 一句一行的歌词。"""
    lines: list[str] = []
    current: str | None = None
    for cue in cues:
        text = re.sub(r"\s+", " ", cue.text).strip()
        if not text:
            continue
        if current is None or not text.startswith(current):
            if current is not None:
                lines.append(current)
            current = text
        else:
            current = text
    if current:
        lines.append(current)
    return lines


def norm_word(word: str) -> str:
    word = word.lower().replace("’", "'").replace("`", "'")
    word = re.sub(r"[^0-9a-z']", "", word)
    return word.strip("'")


def transcribe(audio: Path, args: argparse.Namespace):
    from faster_whisper import WhisperModel

    started = time.time()
    print(f"加载模型 {args.model}（{args.device}/{args.compute_type}）…", file=sys.stderr)
    model = WhisperModel(
        args.model,
        device=args.device,
        compute_type=args.compute_type,
        cpu_threads=args.threads,
        download_root=args.download_root,
    )
    print(f"模型就绪，用时 {time.time() - started:.1f}s", file=sys.stderr)

    segments_iter, info = model.transcribe(
        str(audio),
        language=args.language or None,
        beam_size=args.beam_size,
        word_timestamps=True,
        vad_filter=args.vad,
        vad_parameters={"min_silence_duration_ms": 300},
        condition_on_previous_text=False,
        initial_prompt=args.prompt or None,
    )

    segments = []
    for seg in segments_iter:
        words = []
        for w in (seg.words or []):
            prob = w.probability if w.probability is not None else 0.0
            words.append({
                "start": float(w.start),
                "end": float(w.end),
                "word": w.word,
                "prob": float(prob),
            })
        segments.append({
            "start": float(seg.start),
            "end": float(seg.end),
            "text": seg.text,
            "words": words,
        })
        print(
            f"[{seg.start:6.1f} → {seg.end:6.1f}s / {info.duration:6.1f}s] "
            f"{seg.text.strip()}",
            file=sys.stderr, flush=True,
        )

    flat_words = [w for seg in segments for w in seg["words"]]
    return segments, flat_words, float(info.duration or 0.0), info.language


def cues_from_segments(segments, max_words: int, gap_split: float) -> list[Cue]:
    """纯识别模式：按 Whisper 段落累积；可选按长停顿或词数切句。"""
    cues: list[Cue] = []
    for seg in segments:
        words = seg.get("words") or []
        if not words:
            continue
        groups: list[list[dict]] = []
        current: list[dict] = []
        for w in words:
            if current and gap_split > 0 and w["start"] - current[-1]["end"] >= gap_split:
                groups.append(current)
                current = []
            if max_words and len(current) >= max_words:
                groups.append(current)
                current = []
            current.append(w)
        if current:
            groups.append(current)

        for group in groups:
            for i, w in enumerate(group):
                start = w["start"]
                end = group[i + 1]["start"] if i + 1 < len(group) else max(w["end"], start + 0.05)
                if end <= start:
                    end = start + 0.05
                text = " ".join(x["word"].strip() for x in group[:i + 1])
                cues.append(Cue(start, end, text))
    return cues


def align_lyrics(lines: list[str], words: list[dict], duration: float):
    """逐行 + 局部窗口 + 单调 cursor 的歌词对齐。

    每行只在 ASR 光标附近的小窗口内搜匹配，避免跨段错配（高频重复词
    LET/ME/YOUR/I 在全局 SequenceMatcher 里会交叉锚定到错误行）。匹配到的
    词直接用 Whisper 原始时间，零插值。整行未匹配的词 anchored=False，让
    上层融合脚本用 CTC 兜底。
    """
    tokens = [ln.split() for ln in lines]
    flat = [tok for toks in tokens for tok in toks]
    if not flat:
        raise ValueError("歌词为空")
    if not words:
        raise ValueError("ASR 没有返回任何词")

    asr_norm = [norm_word(w["word"]) for w in words]

    n = len(flat)
    starts: list[float | None] = [None] * n
    ends: list[float | None] = [None] * n
    anchored: list[bool] = [False] * n

    asr_cursor = 0  # 单调推进，绝不回退
    flat_idx = 0    # 当前行在 flat 里的起点，对齐阶段就需要用

    for li, toks in enumerate(tokens):
        lyr_norm = [norm_word(t) for t in toks]
        k = len(toks)
        if k == 0:
            continue

        # 搜索窗口：asr_cursor 附近，限制在 ±3 到 +25 之间
        search_start = max(0, asr_cursor - 3)
        search_end = min(len(asr_norm), asr_cursor + 25)
        if search_end <= search_start:
            # 光标已到 ASR 末尾，整行留空让融合兜底
            asr_cursor = len(words)
            continue

        window_norm = asr_norm[search_start:search_end]
        matcher = difflib.SequenceMatcher(a=window_norm, b=lyr_norm, autojunk=False)

        # 找覆盖 lyric 行最多的匹配块
        best_block = None
        best_size = 0
        for block in matcher.get_matching_blocks():
            if block.size > best_size:
                best_size = block.size
                best_block = block

        # 至少匹配 ceil(k/4) 个词才算成功（整行太短时放宽）
        threshold = max(2, (k + 3) // 4)
        if best_block and best_size >= threshold:
            abs_start = search_start + best_block.a  # ASR 侧绝对下标
            abs_end_asr = abs_start + best_block.size  # 只推进实际匹配到的 ASR 词数
            if abs_end_asr <= len(words):
                asr_cursor = abs_end_asr

            # 用匹配到的 ASR 词时间直接锚定（零插值）
            # best_block: ASR[abs_start : abs_start+best_block.size] <-> LYR[best_block.b : best_block.b+best_block.size]
            for ki in range(best_block.size):
                lyr_ki = best_block.b + ki  # 歌词侧本行内下标
                if lyr_ki >= k:
                    continue
                asr_idx = abs_start + ki
                if asr_idx < len(words):
                    starts[flat_idx + lyr_ki] = words[asr_idx]["start"]
                    ends[flat_idx + lyr_ki] = words[asr_idx]["end"]
                    anchored[flat_idx + lyr_ki] = True
            # 未匹配的歌词词保持 None/False，让后续线性插值或 CTC 兜底
        else:
            # 整行没匹配到，光标也可以试探性前移一个词（避免死循环）
            if asr_cursor < len(words):
                asr_cursor += 1

        flat_idx += k  # 下一行歌词的 flat 起点

    # 未锚定的词：在「相邻锚点之间」线性插值
    anchors = [j for j in range(n) if anchored[j]]
    if not anchors:
        # 全没锚定：均匀铺开（这种情况极少）
        t_a = words[0]["start"]
        t_b = words[-1]["end"]
        step = max(0.02, (t_b - t_a) / max(1, n))
        for j in range(n):
            if starts[j] is None:
                starts[j] = t_a + j * step
                ends[j] = starts[j] + step
    else:
        # 第一个锚点之前的词：用锚点时间向前匀铺
        first = anchors[0]
        t0 = starts[first]
        step = min(0.25, t0 / max(1, first)) if first else 0.0
        for j in range(first - 1, -1, -1):
            if starts[j] is None:
                s = max(0.0, t0 - (first - j) * step)
                starts[j] = s
                ends[j] = s + max(0.02, step * 0.8)

        # 最后一个锚点之后的词：延续最后结束时间
        last = anchors[-1]
        t1 = ends[last]
        for j in range(last + 1, n):
            if starts[j] is None:
                s = t1 + (j - last) * 0.25
                starts[j] = s
                ends[j] = s + 0.2

        # 相邻锚点之间的词：线性插值
        for i in range(len(anchors) - 1):
            a, b = anchors[i], anchors[i + 1]
            gap = b - a
            if gap <= 1:
                continue
            s0 = ends[a]
            s1 = starts[b]
            for k in range(1, gap):
                gi = a + k
                if starts[gi] is None:
                    s = s0 + (s1 - s0) * k / gap
                    starts[gi] = s
                    ends[gi] = s + max(0.02, (s1 - s0) / gap * 0.8)

    # 最终单调化 + 防重叠
    prev = -1.0
    for j in range(n):
        if starts[j] is None:
            starts[j] = prev + 0.05
        if ends[j] is None or ends[j] <= starts[j]:
            ends[j] = starts[j] + 0.05
        if starts[j] <= prev:
            starts[j] = prev + 0.001
            ends[j] = max(ends[j], starts[j] + 0.02)
        if duration:
            starts[j] = min(starts[j], duration)
            ends[j] = min(ends[j], duration + 0.5)
        prev = starts[j]

    # 组装 progressive cues
    cues: list[Cue] = []
    flat_idx = 0
    for toks in tokens:
        count = len(toks)
        for j in range(count):
            gi = flat_idx + j
            start = starts[gi]
            if j + 1 < count:
                end = starts[gi + 1]
                if end <= start:
                    end = start + 0.005
            else:
                end = ends[gi]
                nxt = flat_idx + count
                if nxt < len(starts):
                    end = min(end, starts[nxt])
                if end <= start:
                    end = start + 0.005
            cues.append(Cue(start, end, " ".join(toks[:j + 1])))
        flat_idx += count

    n_anchored = sum(anchored)
    n_asr_used = sum(1 for j in anchors for _ in [0])  # 被锚定的词对应的 ASR 下标数
    coverage = n_anchored / n
    asr_coverage = min(1.0, n_anchored / max(1, len(words)))
    return cues, coverage, asr_coverage, anchored


def apply_offset(cues: list[Cue], offset: float, duration: float) -> list[Cue]:
    if not offset:
        return cues
    shifted = []
    for cue in cues:
        start = max(0.0, cue.start + offset)
        end = max(start + 0.01, cue.end + offset)
        if duration:
            end = min(end, duration + 1.0)
        shifted.append(Cue(start, end, cue.text))
    return shifted


def validate(cues: list[Cue], duration: float) -> list[str]:
    problems = []
    prev_end = -1.0
    for i, cue in enumerate(cues):
        if cue.end <= cue.start:
            problems.append(f"第 {i + 1} 条结束不晚于开始")
        if cue.start < prev_end - 0.001:
            problems.append(f"第 {i + 1} 条与上一条重叠")
        if duration and cue.end > duration + 1.0:
            problems.append(f"第 {i + 1} 条超出音频时长")
        prev_end = max(prev_end, cue.end)
    return problems


def compare_cues(generated: list[Cue], reference: list[Cue]):
    a = [re.sub(r"\s+", " ", c.text).strip().lower() for c in generated]
    b = [re.sub(r"\s+", " ", c.text).strip().lower() for c in reference]
    matcher = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
    diffs = []
    for block in matcher.get_matching_blocks():
        for k in range(block.size):
            diffs.append(generated[block.a + k].start - reference[block.b + k].start)
    if not diffs:
        return None
    abs_diffs = sorted(abs(d) for d in diffs)
    n = len(abs_diffs)
    return {
        "matched": n,
        "median_abs": statistics.median(abs_diffs),
        "p90_abs": abs_diffs[min(n - 1, int(n * 0.9))],
        "max_abs": abs_diffs[-1],
        "median_signed": statistics.median(diffs),
    }


def write_srt(cues: list[Cue], path: Path) -> None:
    blocks = []
    for i, cue in enumerate(cues, 1):
        blocks.append(
            f"{i}\n{fmt_time(cue.start)} --> {fmt_time(cue.end)}\n{cue.text}\n"
        )
    path.write_text("\n".join(blocks), encoding="utf-8")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="用本地免费的 faster-whisper 生成逐词 progressive SRT",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("audio", help="音频文件（mp3/wav/m4a/flac 等）")
    parser.add_argument("-o", "--out", help="输出 SRT；默认与音频同名的 .word-aligned.srt")
    parser.add_argument("--model", default="large-v3",
                        help="模型名或本地目录（large-v3 / large-v3-turbo / medium / Systran/...）")
    parser.add_argument("--language", default=None, help="语言代码，如 en；默认自动识别")
    parser.add_argument("--device", default="cpu", help="cpu 或 cuda")
    parser.add_argument("--compute-type", default="int8", help="int8 / float16 / float32")
    parser.add_argument("--threads", type=int, default=0, help="CPU 线程数，0 = 自动")
    parser.add_argument("--beam-size", type=int, default=5, help="beam search 宽度")
    parser.add_argument("--vad", action="store_true", help="开启 VAD 人声检测；唱歌建议关闭（默认关闭）")
    parser.add_argument("--from-srt", help="从已有的 progressive SRT 提取歌词，再对到词级时间上")
    parser.add_argument("--lyrics", help="纯歌词文本，一行一句")
    parser.add_argument("--offset", type=float, default=0.0, help="整体平移秒数（负数 = 提前）")
    parser.add_argument("--max-words", type=int, default=0, help="纯识别模式下每句最多词数，0 = 按段落")
    parser.add_argument("--gap-split", type=float, default=0.6, help="纯识别模式下超过该停顿就切句（秒），0 = 不切")
    parser.add_argument("--prompt", help="给 Whisper 的 initial_prompt（可放歌词开头几行）")
    parser.add_argument("--download-root", help="模型下载目录；默认使用 Hugging Face 缓存")
    parser.add_argument("--json", help="额外输出 JSON（词级时间戳与段信息）")
    parser.add_argument("--compare", help="与另一份 SRT 对比开始时间；默认用 --from-srt")
    args = parser.parse_args(argv)

    audio = Path(args.audio)
    if not audio.is_file():
        print(f"找不到音频：{audio}", file=sys.stderr)
        return 2

    lines = None
    if args.from_srt and args.lyrics:
        print("--from-srt 与 --lyrics 只能选一个", file=sys.stderr)
        return 2
    if args.from_srt:
        ref_path = Path(args.from_srt)
        if not ref_path.is_file():
            print(f"找不到参考字幕：{ref_path}", file=sys.stderr)
            return 2
        reference_cues = parse_srt(ref_path.read_text(encoding="utf-8-sig"))
        lines = lyrics_from_progressive(reference_cues)
    elif args.lyrics:
        lyr_path = Path(args.lyrics)
        if not lyr_path.is_file():
            print(f"找不到歌词文件：{lyr_path}", file=sys.stderr)
            return 2
        lines = [ln.strip() for ln in lyr_path.read_text(encoding="utf-8-sig").splitlines() if ln.strip()]

    segments, words, duration, language = transcribe(audio, args)
    if not segments:
        print("没有识别到任何内容", file=sys.stderr)
        return 1

    coverage = asr_coverage = None
    anchored = None
    if lines:
        cues, coverage, asr_coverage, anchored = align_lyrics(lines, words, duration)
        mode = "歌词对齐"
    else:
        cues = cues_from_segments(segments, args.max_words, args.gap_split)
        mode = "纯识别"

    cues = apply_offset(cues, args.offset, duration)
    problems = validate(cues, duration)

    out_path = Path(args.out) if args.out else audio.with_suffix(".word-aligned.srt")
    write_srt(cues, out_path)

    compare_path = args.compare or args.from_srt
    comparison = None
    if compare_path:
        ref_path = Path(compare_path)
        if ref_path.is_file():
            comparison = compare_cues(cues, parse_srt(ref_path.read_text(encoding="utf-8-sig")))

    if args.json:
        payload = {
            "audio": str(audio),
            "model": args.model,
            "language": language,
            "duration": duration,
            "cues": [
                {"start": c.start, "end": c.end, "text": c.text,
                 "anchored": bool(anchored[i]) if anchored else None}
                for i, c in enumerate(cues)
            ],
            "segments": segments,
            "words": words,
        }
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"模式：{mode}；模型：{args.model}；语言：{language}")
    print(f"音频时长：{duration:.2f}s；字幕条数：{len(cues)}")
    if coverage is not None:
        print(f"歌词词对齐覆盖率：{coverage:.1%}；ASR 词被使用率：{asr_coverage:.1%}")
    if comparison:
        print(
            "与参考字幕对比：匹配 {matched} 条，开始时间中位偏差 {median_abs:.3f}s，"
            "P90 {p90_abs:.3f}s，最大 {max_abs:.3f}s，中位有符号偏差 {median_signed:+.3f}s".format(**comparison)
        )
    if problems:
        print(f"校验发现 {len(problems)} 个问题：")
        for p in problems[:10]:
            print("  - " + p)
        if len(problems) > 10:
            print(f"  … 另有 {len(problems) - 10} 条")
    else:
        print("校验通过：时间单调、无重叠、未超出音频")
    print(f"已写入：{out_path}")
    if args.json:
        print(f"词级 JSON：{args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
