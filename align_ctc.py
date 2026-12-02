#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""已知歌词 + CTC 强制对齐 -> 逐词时间 -> progressive SRT。

与 word_srt.py 的区别：word_srt.py 的时间来自 Whisper 的识别（字词识别错时
时间也会跟着错），这里改用声学模型对「已知歌词」做强制对齐，时间只由音频决定。

用法：
  python align_ctc.py LD90.mp3 --from-srt 参考.srt -o out/ctc.srt --json out/ctc.json
  python align_ctc.py song.mp3 --lyrics lyrics.txt -o song.srt
  python align_ctc.py song.mp3 --lyrics lyrics.txt --model facebook/hubert-large-ls960-ft

模型默认从本地 Hugging Face 缓存读取；缓存没有时才联网下载（国内可设
  set HF_ENDPOINT=https://hf-mirror.com
）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

from word_srt import (
    Cue,
    compare_cues,
    fmt_time,
    lyrics_from_progressive,
    parse_srt,
    validate,
    write_srt,
)

DIGITS = {
    "0": "ZERO", "1": "ONE", "2": "TWO", "3": "THREE", "4": "FOUR",
    "5": "FIVE", "6": "SIX", "7": "SEVEN", "8": "EIGHT", "9": "NINE",
}


def default_cache_root() -> Path:
    hub = os.environ.get("HF_HUB_CACHE")
    if hub:
        return Path(hub)
    home = os.environ.get("HF_HOME")
    root = Path(home) if home else Path.home() / ".cache" / "huggingface"
    return root / "hub"


def resolve_model_dir(repo_or_dir: str) -> str:
    """本地目录直接用；仓库名则在 HF 缓存里找一份完整的快照。"""
    p = Path(repo_or_dir)
    if p.is_dir():
        return str(p)
    cache_dir = default_cache_root() / ("models--" + repo_or_dir.replace("/", "--"))
    snaps = sorted((cache_dir / "snapshots").glob("*")) if (cache_dir / "snapshots").is_dir() else []

    def complete(snap: Path) -> bool:
        return (
            (snap / "config.json").is_file()
            and (snap / "vocab.json").is_file()
            and ((snap / "pytorch_model.bin").is_file() or (snap / "model.safetensors").is_file())
        )

    for snap in snaps:
        if complete(snap):
            return str(snap)
    raise FileNotFoundError(
        f"本地缓存里没有完整的 {repo_or_dir}（{cache_dir}）；"
        "先用 huggingface_hub 下载，或设 HF_ENDPOINT=https://hf-mirror.com 后重试"
    )


def decode_audio(path: Path, sampling_rate: int = 16000):
    from faster_whisper.audio import decode_audio as fw_decode

    return fw_decode(str(path), sampling_rate=sampling_rate)


def lyric_words(lines: list[str]) -> list[str]:
    """歌词行 -> 每个词一个 token（大写，去掉标点，数字转英文）。"""
    out: list[str] = []
    for line in lines:
        for raw in line.split():
            w = raw.upper().replace("’", "'").replace("`", "'")
            w = "".join(DIGITS.get(c, c) for c in w)
            w = re.sub(r"[^A-Z']", "", w)
            if w:
                out.append(w)
    return out


def build_targets(words: list[str], vocab: dict[str, int], delimiter_id: int):
    """返回 (target_ids, word_char_ranges)，word_char_ranges[i] = (start, end) 闭区间。"""
    kept: list[tuple[int, list[int]]] = []
    for i, word in enumerate(words):
        ids = [vocab[c] for c in word if c in vocab]
        if ids:
            kept.append((i, ids))
    target_ids: list[int] = []
    ranges: list[tuple[int, int] | None] = [None] * len(words)
    for k, (i, ids) in enumerate(kept):
        start = len(target_ids)
        target_ids.extend(ids)
        ranges[i] = (start, len(target_ids) - 1)
        if k != len(kept) - 1:
            target_ids.append(delimiter_id)
    return target_ids, ranges


def align_words(audio, words, model_dir: str, threads: int = 0):
    import torch
    import torchaudio
    from transformers import AutoModelForCTC, AutoProcessor

    if threads:
        torch.set_num_threads(threads)

    started = time.time()
    print(f"加载对齐模型 {model_dir} …", file=sys.stderr, flush=True)
    processor = AutoProcessor.from_pretrained(model_dir, local_files_only=True)
    model = AutoModelForCTC.from_pretrained(model_dir, local_files_only=True).eval()
    print(f"模型就绪，用时 {time.time() - started:.1f}s", file=sys.stderr, flush=True)

    vocab = processor.tokenizer.get_vocab()
    delim = processor.tokenizer.convert_tokens_to_ids("|")
    target_ids, ranges = build_targets(words, vocab, delim)
    if not target_ids:
        raise ValueError("歌词里没有任何可以对齐的字符")

    inputs = processor(audio, sampling_rate=16000, return_tensors="pt")
    with torch.inference_mode():
        logits = model(inputs.input_values).logits
        log_probs = torch.log_softmax(logits.float(), dim=-1)

    targets = torch.tensor([target_ids], dtype=torch.int32)
    blank = processor.tokenizer.pad_token_id
    if blank is None:
        blank = 0
    alignments, _ = torchaudio.functional.forced_align(log_probs, targets, blank=blank)

    frames = log_probs.shape[1]
    audio_seconds = float(len(audio)) / 16000.0
    hop_seconds = audio_seconds / max(1, frames)

    path = alignments[0].to(torch.int64)
    scores = log_probs[0].gather(1, path.unsqueeze(1)).squeeze(1)
    spans = torchaudio.functional.merge_tokens(path, scores, blank=blank)

    # 逐个 token 对应到 target 序列
    char_span: list[tuple[float, float, float] | None] = [None] * len(target_ids)
    ptr = 0
    for span in spans:
        if ptr >= len(target_ids):
            break
        start_s = span.start * hop_seconds
        end_s = span.end * hop_seconds
        char_span[ptr] = (start_s, end_s, float(span.score))
        ptr += 1

    starts: list[float | None] = [None] * len(words)
    ends: list[float | None] = [None] * len(words)
    conf: list[float | None] = [None] * len(words)
    for i, rng in enumerate(ranges):
        if rng is None:
            continue
        a, b = rng
        sa = char_span[a]
        sb = char_span[b]
        if sa is None or sb is None:
            continue
        starts[i] = sa[0]
        ends[i] = sb[1]
        vals = [char_span[k][2] for k in range(a, b + 1) if char_span[k] is not None]
        conf[i] = sum(vals) / len(vals) if vals else None

    prev = -1.0
    for i in range(len(words)):
        if starts[i] is None:
            starts[i] = prev + 0.02 if prev >= 0 else 0.0
        if ends[i] is None or ends[i] <= starts[i]:
            ends[i] = starts[i] + 0.05
        if starts[i] < prev:
            starts[i] = prev
        prev = starts[i]

    info = {
        "frames": frames,
        "hop_seconds": hop_seconds,
        "spans": len(spans),
        "targets": len(target_ids),
        "mean_score": sum(c for c in conf if c is not None) / max(1, sum(1 for c in conf if c is not None)),
    }
    return starts, ends, conf, info


def build_cues(tokens_lines: list[list[str]], words: list[str], starts: list[float], ends: list[float]) -> list[Cue]:
    cues: list[Cue] = []
    idx = 0
    for toks in tokens_lines:
        count = len(toks)
        for j in range(count):
            gi = idx + j
            start = starts[gi]
            if j + 1 < count:
                end = starts[gi + 1]
                if end <= start:
                    end = start + 0.005
            else:
                end = ends[gi]
                if idx + count < len(starts):
                    end = min(end, starts[idx + count])
                if end <= start:
                    end = start + 0.005
            cues.append(Cue(start, end, " ".join(toks[: j + 1])))
        idx += count
    return cues


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="用 CTC 强制对齐已知歌词，生成逐词 progressive SRT",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("audio", help="音频文件（mp3/wav/m4a/flac 等）")
    parser.add_argument("-o", "--out", help="输出 SRT；默认与音频同名的 .ctc-aligned.srt")
    parser.add_argument("--from-srt", help="从 progressive SRT 提取歌词")
    parser.add_argument("--lyrics", help="纯歌词文本，一行一句")
    parser.add_argument("--model", default="facebook/wav2vec2-large-960h",
                        help="HF 仓库名或本地模型目录")
    parser.add_argument("--threads", type=int, default=0, help="torch CPU 线程数，0 = 默认")
    parser.add_argument("--offset", type=float, default=0.0, help="整体平移秒数（负数 = 提前）")
    parser.add_argument("--compare", help="与参考 SRT 对比开始时间")
    parser.add_argument("--json", help="额外输出逐词 JSON")
    args = parser.parse_args(argv)

    audio_path = Path(args.audio)
    if not audio_path.is_file():
        print(f"找不到音频：{audio_path}", file=sys.stderr)
        return 2
    if args.from_srt and args.lyrics:
        print("--from-srt 与 --lyrics 只能选一个", file=sys.stderr)
        return 2
    if not args.from_srt and not args.lyrics:
        print("需要 --from-srt 或 --lyrics 提供已知歌词", file=sys.stderr)
        return 2

    if args.from_srt:
        ref_path = Path(args.from_srt)
        if not ref_path.is_file():
            print(f"找不到参考字幕：{ref_path}", file=sys.stderr)
            return 2
        reference_cues = parse_srt(ref_path.read_text(encoding="utf-8-sig"))
        lines = lyrics_from_progressive(reference_cues)
    else:
        lyr_path = Path(args.lyrics)
        if not lyr_path.is_file():
            print(f"找不到歌词文件：{lyr_path}", file=sys.stderr)
            return 2
        lines = [ln.strip() for ln in lyr_path.read_text(encoding="utf-8-sig").splitlines() if ln.strip()]

    tokens_lines = [line.split() for line in lines]
    words = lyric_words(lines)
    if len(words) != sum(len(t) for t in tokens_lines):
        print("内部错误：歌词分词数量不一致", file=sys.stderr)
        return 2

    model_dir = resolve_model_dir(args.model)
    audio = decode_audio(audio_path)
    duration = float(len(audio)) / 16000.0
    print(f"音频时长：{duration:.2f}s；歌词词数：{len(words)}", file=sys.stderr, flush=True)

    starts, ends, conf, info = align_words(audio, words, model_dir, args.threads)
    if args.offset:
        starts = [max(0.0, s + args.offset) for s in starts]
        ends = [max(s + 0.01, e + args.offset) for s, e in zip(starts, ends)]

    cues = build_cues(tokens_lines, words, starts, ends)
    problems = validate(cues, duration)

    out_path = Path(args.out) if args.out else audio_path.with_suffix(".ctc-aligned.srt")
    write_srt(cues, out_path)

    comparison = None
    if args.compare:
        ref_path = Path(args.compare)
        if ref_path.is_file():
            comparison = compare_cues(cues, parse_srt(ref_path.read_text(encoding="utf-8-sig")))

    if args.json:
        payload = {
            "audio": str(audio_path),
            "model": model_dir,
            "duration": duration,
            "info": info,
            "words": [
                {"word": w, "start": s, "end": e, "score": c}
                for w, s, e, c in zip(words, starts, ends, conf)
            ],
            "cues": [{"start": c.start, "end": c.end, "text": c.text} for c in cues],
        }
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"模型：{Path(model_dir).parent.parent.name.split('--')[-1]}")
    print(f"字幕条数：{len(cues)}；平均 CTC 分数：{info['mean_score']:.3f}")
    if comparison:
        print(
            "与参考字幕对比：匹配 {matched} 条，开始时间中位偏差 {median_abs:.3f}s，"
            "P90 {p90_abs:.3f}s，最大 {max_abs:.3f}s，中位有符号偏差 {median_signed:+.3f}s".format(**comparison)
        )
    if problems:
        print(f"校验发现 {len(problems)} 个问题：")
        for p in problems[:10]:
            print("  - " + p)
    else:
        print("校验通过：时间单调、无重叠、未超出音频")
    print(f"已写入：{out_path}")
    if args.json:
        print(f"逐词 JSON：{args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
