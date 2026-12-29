# -*- coding: utf-8 -*-
"""
Runtime de FALA → TEXTO (STT) do Estúdio Local — Whisper local em CPU para
transcrever o áudio de uma cena/trilha e gerar legendas SRT no Editor.

Chamado pela API como processo filho, UM processo por transcrição:
    <RUNTIME_PYTHON> -u runtime/estudio_stt.py <stt-job.json>

O modelo é carregado só durante a transcrição e o processo termina em seguida
(não entra no pool de modelos carregados).

Motor: transformers + torch (CPU, fp32) com um Whisper pequeno (ex.:
openai/whisper-base, ~290 MB, Apache-2.0) baixado pelo Hub de modelos para
MODELS_DIR/<modelId>/ (from_pretrained local_files_only=True — sem internet).

Job (JSON):
  { "modelDir": "...", "audioPath": "...wav|mp3|...", "language": "pt" }

Protocolo (stdout, JSON por linha):
  {"type":"progress","percent":0..100,"message":"..."}
  {"type":"log","message":"..."}
  {"type":"result","files":[],"meta":{"text":"...","srt":"...","cues":N,...}}
  {"type":"error","code":"...","message":"..."}
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import traceback
import warnings
import wave

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:  # noqa: BLE001
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
LIBS = os.environ.get("ESTUDIO_RUNTIME_LIBS") or os.path.join(HERE, "pylibs")
if os.path.isdir(LIBS) and LIBS not in sys.path:
    sys.path.insert(0, LIBS)
if HERE not in sys.path:
    sys.path.insert(0, HERE)

TARGET_SR = 16000


def emit(obj):
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:  # noqa: BLE001
        pass


def progress(percent, message):
    emit({"type": "progress", "percent": max(0, min(100, int(percent))), "message": message})


def log(message):
    emit({"type": "log", "message": str(message)})


class SttError(RuntimeError):
    def __init__(self, message, code="ENGINE_UNAVAILABLE"):
        super().__init__(message)
        self.code = code


def read_wav_mono(path):
    """Lê um WAV PCM e devolve (amostras float32 normalizadas, sample_rate, duração)."""
    import numpy as np

    with wave.open(path, "rb") as handle:
        channels = handle.getnchannels()
        sample_width = handle.getsampwidth()
        sample_rate = handle.getframerate()
        frames = handle.getnframes()
        raw = handle.readframes(frames)
    if sample_width == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sample_width == 1:
        data = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif sample_width == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise SttError("Formato de WAV não suportado (sample width %d)." % sample_width, "VALIDATION_ERROR")
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    duration = (len(data) / float(sample_rate)) if sample_rate else 0.0
    return data, sample_rate, duration


def resample_to_16k(data, sample_rate):
    import numpy as np

    if not sample_rate or int(sample_rate) == TARGET_SR or len(data) == 0:
        return data.astype(np.float32)
    target_len = max(1, int(round(len(data) * TARGET_SR / float(sample_rate))))
    x_old = np.linspace(0.0, 1.0, num=len(data), endpoint=False)
    x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
    return np.interp(x_new, x_old, data).astype(np.float32)


def load_audio(audio_path):
    """Carrega qualquer áudio suportado pelo ffmpeg em mono 16 kHz float32."""
    if not audio_path or not os.path.isfile(audio_path):
        raise SttError("Arquivo de áudio não encontrado: %s" % audio_path, "VALIDATION_ERROR")
    try:
        data, sample_rate, duration = read_wav_mono(audio_path)
        return resample_to_16k(data, sample_rate), duration
    except SttError:
        raise
    except Exception:  # noqa: BLE001
        pass
    ffmpeg = os.environ.get("ESTUDIO_FFMPEG") or "ffmpeg"
    tmp_path = os.path.join(tempfile.gettempdir(), "estudio-stt-%d.wav" % os.getpid())
    try:
        proc = subprocess.run(
            [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", audio_path, "-vn", "-ar", str(TARGET_SR), "-ac", "1", "-c:a", "pcm_s16le", tmp_path],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0 or not os.path.isfile(tmp_path):
            raise SttError("Não foi possível decodificar o áudio para transcrição: %s" % (proc.stderr or "")[:200], "VALIDATION_ERROR")
        data, _sr, duration = read_wav_mono(tmp_path)
        return resample_to_16k(data, TARGET_SR), duration
    finally:
        try:
            if os.path.isfile(tmp_path):
                os.remove(tmp_path)
        except Exception:  # noqa: BLE001
            pass


def fmt_srt_time(seconds):
    total_ms = int(round(max(0.0, float(seconds or 0.0)) * 1000))
    hours = total_ms // 3600000
    minutes = (total_ms % 3600000) // 60000
    secs = (total_ms % 60000) // 1000
    millis = total_ms % 1000
    return "%02d:%02d:%02d,%03d" % (hours, minutes, secs, millis)


def build_srt(chunks, full_text, audio_duration):
    """Converte os chunks do Whisper (timestamp início/fim + texto) em SRT."""
    cues = []
    for chunk in chunks or []:
        if not isinstance(chunk, dict):
            continue
        text = " ".join(str(chunk.get("text") or "").split()).strip()
        if not text:
            continue
        ts = chunk.get("timestamp")
        start = None
        end = None
        if isinstance(ts, (list, tuple)):
            if len(ts) > 0 and ts[0] is not None:
                start = float(ts[0])
            if len(ts) > 1 and ts[1] is not None:
                end = float(ts[1])
        if start is None:
            start = cues[-1][1] if cues else 0.0
        if end is None or end <= start:
            end = audio_duration if audio_duration and audio_duration > start else start + max(0.8, len(text) / 12.0)
        cues.append((max(0.0, start), max(start + 0.2, end), text))
    if not cues:
        text = " ".join(str(full_text or "").split()).strip()
        if text:
            end = audio_duration if audio_duration and audio_duration > 0.3 else max(2.0, len(text) / 12.0)
            cues.append((0.0, end, text))
    lines = []
    for index, (start, end, text) in enumerate(cues, start=1):
        lines.append("%d\n%s --> %s\n%s\n" % (index, fmt_srt_time(start), fmt_srt_time(end), text))
    return "\n".join(lines), len(cues)


def run(job):
    started = time.time()
    model_dir = job.get("modelDir")
    if not model_dir or not os.path.isdir(model_dir):
        raise SttError(
            "Os arquivos do modelo de transcrição não foram encontrados em %s. Instale o modelo no Hub de modelos." % model_dir,
            "MODEL_UNAVAILABLE",
        )
    if not os.path.isfile(os.path.join(model_dir, "config.json")):
        raise SttError("Pasta do modelo de transcrição sem config.json — instale pelo Hub.", "MODEL_UNAVAILABLE")
    audio_path = str(job.get("audioPath") or "")
    language = str(job.get("language") or "pt").strip().lower() or "pt"

    progress(5, "Carregando bibliotecas de transcrição…")
    import numpy as np  # noqa: F401
    import torch
    from transformers import pipeline

    try:
        torch.set_num_threads(max(1, min(8, (os.cpu_count() or 4) - 1)))
    except Exception:  # noqa: BLE001
        pass

    progress(10, "Lendo o áudio para transcrição…")
    audio, audio_duration = load_audio(audio_path)
    if len(audio) == 0:
        raise SttError("O áudio está vazio — não há o que transcrever.", "VALIDATION_ERROR")

    load_started = time.time()
    progress(18, "Carregando o modelo Whisper (CPU) — carregado só para esta transcrição…")
    warnings.filterwarnings("ignore")
    try:
        asr = pipeline(
            "automatic-speech-recognition",
            model=model_dir,
            tokenizer=model_dir,
            feature_extractor=model_dir,
            device=-1,
            torch_dtype=torch.float32,
        )
    except Exception as exc:  # noqa: BLE001
        raise SttError("Falha ao carregar o modelo de transcrição: %s" % str(exc)[:300], "MODEL_UNAVAILABLE")
    load_elapsed = time.time() - load_started
    log("Whisper carregado em %.1f s (%s, CPU) — áudio %.1f s" % (load_elapsed, os.path.basename(model_dir.rstrip("/\\")), audio_duration))

    progress(35, "Transcrevendo o áudio (%s)…" % ("%.1f s" % audio_duration if audio_duration else "…"))
    transcribe_started = time.time()
    try:
        output = asr(
            {"array": audio, "sampling_rate": TARGET_SR},
            return_timestamps=True,
            generate_kwargs={"language": language, "task": "transcribe"},
        )
    except Exception as exc:  # noqa: BLE001
        raise SttError("Falha na transcrição do áudio: %s" % str(exc)[:300], "ENGINE_UNAVAILABLE")
    elapsed = time.time() - transcribe_started

    text = " ".join(str((output or {}).get("text") or "").split()).strip()
    chunks = (output or {}).get("chunks") or []
    if not text and not chunks:
        raise SttError("O Whisper não reconheceu fala neste áudio.", "STT_INVALID_OUTPUT")
    duration = audio_duration or 0.0
    if chunks and isinstance(chunks[-1], dict):
        ts = chunks[-1].get("timestamp")
        if isinstance(ts, (list, tuple)) and len(ts) > 1 and ts[1] is not None:
            duration = max(duration, float(ts[1]))
    srt, cues = build_srt(chunks, text, duration)
    if not srt.strip():
        raise SttError("Não foi possível montar as legendas a partir da transcrição.", "STT_INVALID_OUTPUT")

    progress(95, "Legendas geradas — liberando o modelo de transcrição…")
    total = time.time() - started
    log("Transcrição concluída: %d trecho(s), %d caractere(s), áudio %.2f s em %.2f s" % (cues, len(text), duration, elapsed))
    return {
        "files": [],
        "meta": {
            "engine": "transformers",
            "task": "stt",
            "model": os.path.basename(model_dir.rstrip("/\\")),
            "language": language,
            "text": text,
            "srt": srt,
            "cues": cues,
            "chunks": len(chunks),
            "durationSec": round(duration, 3),
            "loadSec": round(load_elapsed, 2),
            "elapsedSec": round(elapsed, 2),
            "totalSec": round(total, 2),
        },
    }


def main():
    if len(sys.argv) < 2:
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Uso: estudio_stt.py <stt-job.json>"})
        return 2
    try:
        with open(sys.argv[1], "r", encoding="utf-8") as handle:
            job = json.load(handle)
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "VALIDATION_ERROR", "message": "Job de transcrição inválido: %s" % str(exc)[:200]})
        return 2
    try:
        outcome = run(job)
        emit({"type": "result", "files": outcome["files"], "meta": outcome["meta"]})
        return 0
    except SttError as exc:
        emit({"type": "error", "code": exc.code, "message": str(exc)[:600]})
        return 1
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Falha no runtime de transcrição: %s" % (str(exc)[:400] or exc.__class__.__name__)})
        return 1


if __name__ == "__main__":
    sys.exit(main() or 0)
