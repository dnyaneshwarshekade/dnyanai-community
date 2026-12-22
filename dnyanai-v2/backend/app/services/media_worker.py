"""Disposable local decoder. Launched as a script with binary stdin and a private cwd."""

import io
import json
import os
import resource
import shutil
import subprocess
import sys
import wave

from PIL import Image, ImageChops, ImageOps, ImageStat

PIXELS = 16_000_000
SECONDS = 60
Image.MAX_IMAGE_PIXELS = PIXELS


def check(condition):
    if not condition:
        raise ValueError("Invalid or oversized media")


def ocr(image, notes):
    if not shutil.which("tesseract"):
        notes.add("Tesseract is unavailable. Image text was not read.")
        return ""
    data = io.BytesIO()
    image.save(data, "PNG")
    try:
        result = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", os.environ.get("DNYAN_OCR_LANG", "eng"), "--psm", "6"],
            input=data.getvalue(),
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=8,
            check=True,
        )
        return result.stdout.decode().strip()
    except (OSError, subprocess.SubprocessError, UnicodeError):
        notes.add("Some OCR failed. Check the installed language packs.")
        return ""


def visual(image, notes, previous=None):
    width, height = image.size
    check(0 < width * height <= PIXELS)
    image.thumbnail((1800, 1800))
    rgb = image.convert("RGB")
    small = rgb.resize((32, 32))
    red, green, blue = (round(c) for c in ImageStat.Stat(small).mean)
    brightness = round(ImageStat.Stat(small.convert("L")).mean[0] * 100 / 255)
    label = f"{width} × {height} px · mean color #{red:02x}{green:02x}{blue:02x} · brightness {brightness}%"
    if previous:
        diff = ImageStat.Stat(ImageChops.difference(previous, small))
        label += f" · mean pixel change {sum(diff.mean) / 3 / 255:.0%}"
    text = ocr(rgb, notes)
    return label + ("\n" + text if text else "\nNo readable text detected."), small


def pdf(data, notes):
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(data)
    check(0 < len(doc) <= 8)
    pages = []
    for i in range(len(doc)):
        page = doc[i]
        text = page.get_textpage().get_text_bounded().strip()
        if not text:
            width, height = page.get_size()
            check(min(width, height) > 0)
            bitmap = page.render(scale=min(2.5, 1800 / max(width, height)))
            text = ocr(bitmap.to_pil(), notes)
            if not text:
                notes.add(f"No readable text on page {i + 1}.")
        if text:
            pages.append([f"Page {i + 1}", text])
    return pages


def container(data):
    if data[4:8] == b"ftyp":
        return "mov"
    if data.startswith(b"\x1aE\xdf\xa3"):
        return "matroska"
    if data.startswith(b"OggS"):
        return "ogg"
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if data.startswith(b"ID3") or (len(data) > 2 and data[0] == 255 and data[1] & 224 == 224):
        return "mp3"
    raise ValueError("Unsupported file")


def clip(data, notes):
    import av

    parts = []
    samples = frames = 0
    previous = start = None
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    with av.open(io.BytesIO(data), format=container(data), options={"protocol_whitelist": "pipe"}) as media:
        video = next(iter(media.streams.video), None)
        audio = next(iter(media.streams.audio), None)
        check(video or audio)
        if video:
            check(0 < video.codec_context.width * video.codec_context.height <= 4096 * 2160)
        if media.duration is not None:
            check(media.duration <= SECONDS * av.time_base)
        tracks = [s for s in (video, audio) if s is not None]
        for stream in tracks:
            stream.codec_context.thread_count = 2
        with wave.open("speech.wav", "wb") as out:
            out.setparams((1, 2, 16000, 0, "NONE", "NONE"))
            for frame in media.decode(*tracks):
                if isinstance(frame, av.AudioFrame):
                    for pcm in resampler.resample(frame):
                        samples += pcm.samples
                        check(samples <= 16000 * SECONDS)
                        out.writeframesraw(bytes(pcm.planes[0])[: pcm.samples * 2])
                else:
                    frames += 1
                    check(frames <= 3600 and frame.time is not None)
                    if start is None:
                        start = frame.time
                    elapsed = frame.time - start
                    check(0 <= elapsed <= SECONDS)
                    if len(parts) < 6 and elapsed >= len(parts) * 10:
                        text, previous = visual(frame.to_image(), notes, previous)
                        parts.append([f"Frame at {elapsed:.1f}s", text])
    if parts:
        notes.add("Sampled at 10-second intervals. Brief changes may be missed.")
    return "video" if parts else "audio", parts, samples / 16000


def extract(data):
    notes = set()
    duration = 0
    if data.startswith(b"%PDF-"):
        kind, parts = "document", pdf(data, notes)
    elif data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")):
        with Image.open(io.BytesIO(data), formats=("PNG", "JPEG")) as image:
            check(image.width * image.height <= PIXELS and not getattr(image, "is_animated", False))
            text, _ = visual(ImageOps.exif_transpose(image), notes)
        kind, parts = "image", [["Image", text]]
    elif sys.argv[1] == "text":
        text = data.decode("utf-8-sig").strip()
        check(text and all(c.isprintable() or c in "\n\t\r" for c in text))
        kind, parts = "document", [["Text", text]]
    else:
        kind, parts, duration = clip(data, notes)
    if any(len(text) > 4000 for _, text in parts):
        notes.add("Long sections were limited to 4,000 characters.")
    return {
        "kind": kind,
        "parts": [[label, text[:4000]] for label, text in parts],
        "seconds": duration,
        "notes": sorted(notes),
    }


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024**2,) * 2)
    resource.setrlimit(resource.RLIMIT_CPU, (35, 36))
    resource.setrlimit(resource.RLIMIT_FSIZE, (4 * 1024**2,) * 2)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    print(json.dumps(extract(sys.stdin.buffer.read()), ensure_ascii=False))
