# -*- coding: utf-8 -*-
"""
Runtime de ÁUDIO (narração TTS) do Estúdio Local — 100% local, em CPU.

Chamado pela API como processo filho:
    <RUNTIME_PYTHON> -u runtime/estudio_audio.py <audio-job.json>

Motor: Piper (ONNX, vozes medium 22 kHz do repositório rhasspy/piper-voices),
com bibliotecas isoladas em runtime/pylibs (piper-tts + onnxruntime do
interpretador) e vozes baixadas pelo Hub de modelos para
MODELS_DIR/<modelId>/voices/<voz>.onnx (+ .onnx.json).

Personalização da narração:
  - voz: faber | cadu | jeff | edresson (pt-BR) | tugao (pt-PT)
  - emoção: neutro | alegre | empolgado | serio | triste | calmo | suspense | sussurro
    (aplicada por ritmo, tom, expressividade/noise e dinâmica; intensidade 0.3–1.0)
  - velocidade (0.6–1.6×), tom em semitons (-6..+6), volume em dB (-12..+12)
  - pausa entre frases (ms; parágrafos respiram ~1,8×)
  - texto dividido em frases/parágrafos; progresso emitido por trecho

Protocolo (stdout, JSON por linha):
  {"type":"progress","percent":0..100,"message":"..."}
  {"type":"log","message":"..."}
  {"type":"result","files":[{path,mime,kind,durationSec,sampleRate}],"meta":{...}}
  {"type":"error","code":"...","message":"..."}
"""
import json
import os
import re
import sys
import time
import traceback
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

VOICES = {
    "faber": "voices/faber.onnx",
    "cadu": "voices/cadu.onnx",
    "jeff": "voices/jeff.onnx",
    "edresson": "voices/edresson.onnx",
    "tugao": "voices/tugao.onnx",
}

# Vozes pt-BR do Kokoro-82M (ONNX): Dora (feminina), Alex e Santa (masculinas).
KOKORO_VOICES = {
    "pf_dora": "voices/pf_dora.bin",
    "pm_alex": "voices/pm_alex.bin",
    "pm_santa": "voices/pm_santa.bin",
}
KOKORO_LANG = "pt-br"
KOKORO_STYLE_DIM = 256

# Presets de emoção (valores no pico da intensidade; misturados com o neutro pela intensidade).
EMOTIONS = {
    "neutro": {"rate": 1.00, "pitch": 0.0, "noise": 0.50, "noise_w": 0.333, "gain_db": 0.0, "pause": 1.00},
    "alegre": {"rate": 1.06, "pitch": 1.5, "noise": 0.65, "noise_w": 0.50, "gain_db": 1.0, "pause": 0.92},
    "empolgado": {"rate": 1.12, "pitch": 2.5, "noise": 0.78, "noise_w": 0.60, "gain_db": 2.0, "pause": 0.82},
    "serio": {"rate": 0.94, "pitch": -1.0, "noise": 0.35, "noise_w": 0.22, "gain_db": 0.5, "pause": 1.15},
    "triste": {"rate": 0.88, "pitch": -1.8, "noise": 0.30, "noise_w": 0.20, "gain_db": -1.5, "pause": 1.35},
    "calmo": {"rate": 0.92, "pitch": -0.4, "noise": 0.34, "noise_w": 0.24, "gain_db": -0.5, "pause": 1.25},
    "suspense": {"rate": 0.90, "pitch": -1.2, "noise": 0.40, "noise_w": 0.28, "gain_db": -0.5, "pause": 1.40},
    "sussurro": {"rate": 0.90, "pitch": -0.5, "noise": 0.45, "noise_w": 0.35, "gain_db": -4.5, "pause": 1.30},
}

NEUTRAL = EMOTIONS["neutro"]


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


class AudioError(RuntimeError):
    def __init__(self, message, code="ENGINE_UNAVAILABLE"):
        super().__init__(message)
        self.code = code


def clamp(value, low, high):
    return max(low, min(high, value))


def to_float(value, default, low=None, high=None):
    try:
        number = float(value)
    except (TypeError, ValueError):
        number = float(default)
    if low is not None:
        number = max(low, number)
    if high is not None:
        number = min(high, number)
    return number


def split_text(text, max_chunk=320):
    """Divide o texto em parágrafos → frases → trechos, marcando fim de parágrafo."""
    pieces = []
    paragraphs = [part.strip() for part in re.split(r"\n+", text) if part.strip()]
    for paragraph in paragraphs:
        sentences = [s.strip() for s in re.split(r"(?<=[.!?…])\s+", paragraph) if s.strip()]
        for index, sentence in enumerate(sentences):
            is_paragraph_end = index == len(sentences) - 1
            if len(sentence) <= max_chunk:
                pieces.append((sentence, is_paragraph_end))
                continue
            # Frase longa: quebra por vírgula/dois-pontos/travessão ou força bruta.
            parts = [p.strip() for p in re.split(r"(?<=[,;:])\s+", sentence) if p.strip()]
            buffer = ""
            for part in parts:
                while len(part) > max_chunk:
                    if buffer:
                        pieces.append((buffer, False))
                        buffer = ""
                    pieces.append((part[:max_chunk], False))
                    part = part[max_chunk:].lstrip()
                candidate = (buffer + " " + part).strip() if buffer else part
                if len(candidate) > max_chunk and buffer:
                    pieces.append((buffer, False))
                    buffer = part
                else:
                    buffer = candidate
            if buffer:
                pieces.append((buffer, is_paragraph_end))
    return pieces


def resample(samples, factor):
    """Reamostra por `factor` (>1 = agudo/mais rápido). Usa scipy se disponível."""
    if abs(factor - 1.0) < 1e-4:
        return samples
    try:
        from fractions import Fraction

        from scipy.signal import resample_poly

        fraction = Fraction(float(factor)).limit_denominator(1000)
        if fraction.numerator <= 0 or fraction.denominator <= 0:
            return samples
        return resample_poly(samples, fraction.numerator, fraction.denominator).astype("float32")
    except Exception:  # noqa: BLE001
        import numpy as np

        n_out = max(1, int(round(len(samples) / factor)))
        x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
        x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
        return np.interp(x_new, x_old, samples).astype("float32")


def synthesize(job):
    pipeline = str(job.get("pipeline") or "piper").strip().lower()
    if pipeline == "kokoro":
        return synthesize_kokoro(job)
    if pipeline != "piper":
        raise AudioError("Pipeline de áudio \"%s\" não suportado (piper ou kokoro)." % pipeline, "ENGINE_UNAVAILABLE")
    return synthesize_piper(job)


def synthesize_piper(job):
    import numpy as np

    try:
        from piper_tts import PiperVoice, SynthesisConfig
    except Exception:  # noqa: BLE001
        from piper import PiperVoice, SynthesisConfig

    started = time.time()
    model_dir = job.get("modelDir")
    output_dir = job.get("outputDir")
    text = (job.get("text") or job.get("prompt") or "").strip()
    if not text:
        raise AudioError("O texto da narração está vazio.", "VALIDATION_ERROR")
    if not model_dir or not output_dir:
        raise AudioError("Job de áudio sem modelDir/outputDir.", "VALIDATION_ERROR")

    voice_id = str(job.get("voice") or "faber").strip().lower()
    if voice_id not in VOICES:
        raise AudioError(
            "Voz \"%s\" não existe (vozes: %s)." % (voice_id, ", ".join(VOICES.keys())),
            "VALIDATION_ERROR",
        )
    voice_file = os.path.join(model_dir, *VOICES[voice_id].split("/"))
    config_file = voice_file + ".json"
    if not os.path.isfile(voice_file) or not os.path.isfile(config_file):
        raise AudioError(
            "A voz \"%s\" não está instalada (%s). Instale o modelo de narração pelo Hub de modelos." % (voice_id, VOICES[voice_id]),
            "MODEL_UNAVAILABLE",
        )

    emotion_id = str(job.get("emotion") or "neutro").strip().lower()
    if emotion_id not in EMOTIONS:
        emotion_id = "neutro"
    intensity = clamp(to_float(job.get("emotionIntensity"), 0.7), 0.0, 1.0)
    speed = clamp(to_float(job.get("speed"), 1.0), 0.4, 2.5)
    user_pitch = clamp(to_float(job.get("pitch"), 0.0), -12.0, 12.0)
    user_volume_db = clamp(to_float(job.get("volume"), 0.0), -24.0, 24.0)
    sentence_pause_ms = clamp(to_float(job.get("sentencePauseMs"), 350.0), 0.0, 3000.0)

    preset = EMOTIONS[emotion_id]
    emo_rate = 1.0 + (preset["rate"] - 1.0) * intensity
    emo_pitch = preset["pitch"] * intensity
    emo_noise = NEUTRAL["noise"] + (preset["noise"] - NEUTRAL["noise"]) * intensity
    emo_noise_w = NEUTRAL["noise_w"] + (preset["noise_w"] - NEUTRAL["noise_w"]) * intensity
    emo_gain_db = preset["gain_db"] * intensity
    emo_pause = 1.0 + (preset["pause"] - 1.0) * intensity

    effective_speed = clamp(speed * emo_rate, 0.4, 2.5)
    pitch_semitones = clamp(user_pitch + emo_pitch, -8.0, 8.0)
    resample_factor = 2.0 ** (pitch_semitones / 12.0)
    length_scale = resample_factor / effective_speed

    pieces = split_text(text)
    if not pieces:
        raise AudioError("O texto da narração está vazio.", "VALIDATION_ERROR")

    progress(3, "Carregando a voz \"%s\" (Piper)…" % voice_id)
    load_started = time.time()
    voice = PiperVoice.load(voice_file, config_path=config_file)
    sample_rate = int(voice.config.sample_rate)
    load_elapsed = time.time() - load_started
    log(
        "Voz %s carregada em %.2f s (taxa %d Hz) · emoção %s (intensidade %.2f) · velocidade %.2f× · tom %+.1f st"
        % (voice_id, load_elapsed, sample_rate, emotion_id, intensity, effective_speed, pitch_semitones)
    )

    syn_config = SynthesisConfig(
        length_scale=length_scale,
        noise_scale=emo_noise,
        noise_w_scale=emo_noise_w,
        volume=1.0,
        normalize_audio=True,
        sentence_silence=0.0,
    )

    base_pause = sentence_pause_ms / 1000.0 * emo_pause
    chunks = []
    total = len(pieces)
    done = 0
    progress(8, "Sintetizando narração (0/%d trechos)…" % total)
    for sentence, is_paragraph_end in pieces:
        audio_parts = []
        for chunk in voice.synthesize(sentence, syn_config=syn_config):
            arr = getattr(chunk, "audio_float_array", None)
            if arr is None:
                arr = np.frombuffer(chunk.audio_int16_bytes, dtype=np.int16).astype("float32") / 32768.0
            audio_parts.append(np.asarray(arr, dtype="float32").reshape(-1))
        if audio_parts:
            chunks.append(np.concatenate(audio_parts))
        done += 1
        if done < total:
            pause_s = base_pause * (1.8 if is_paragraph_end else 1.0)
            if pause_s > 0:
                chunks.append(np.zeros(int(round(sample_rate * pause_s)), dtype="float32"))
            elif is_paragraph_end:
                chunks.append(np.zeros(int(round(sample_rate * 0.08)), dtype="float32"))
        percent = 8 + int(80 * done / max(1, total))
        progress(percent, "Sintetizando narração (%d/%d trechos)…" % (done, total))

    if not chunks:
        raise AudioError("A síntese não produziu áudio.", "ENGINE_UNAVAILABLE")

    progress(90, "Ajustando tom, volume e pausas finais…")
    samples = np.concatenate(chunks).astype("float32")
    samples = resample(samples, resample_factor)

    gain_db = user_volume_db + emo_gain_db
    if abs(gain_db) > 0.01:
        gain = 10.0 ** (gain_db / 20.0)
        samples = np.tanh(samples * gain / 0.98) * 0.98 if gain > 1.0 else samples * gain
    peak = float(np.max(np.abs(samples))) if samples.size else 0.0
    if peak > 0.995:
        samples = samples * (0.995 / peak)
    # Fade in/out curto para evitar estalos nas pontas.
    fade = min(len(samples) // 4, int(sample_rate * 0.008))
    if fade > 0:
        ramp = np.linspace(0.0, 1.0, fade, dtype="float32")
        samples[:fade] *= ramp
        samples[-fade:] *= ramp[::-1]

    progress(94, "Salvando o áudio…")
    os.makedirs(output_dir, exist_ok=True)
    out_path = os.path.join(output_dir, "result.wav")
    pcm = np.clip(samples, -1.0, 1.0)
    pcm16 = (pcm * 32767.0).astype(np.int16)
    with wave.open(out_path, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(pcm16.tobytes())

    duration_sec = round(len(pcm16) / float(sample_rate), 2)
    elapsed = time.time() - started
    log(
        "Narração concluída em %.2f s — %.2f s de áudio (%d trecho(s), voz %s, emoção %s, %.2f×)"
        % (elapsed, duration_sec, total, voice_id, emotion_id, effective_speed)
    )

    meta = {
        "engine": "piper",
        "voice": voice_id,
        "emotion": emotion_id,
        "emotionIntensity": round(intensity, 2),
        "speed": round(effective_speed, 2),
        "pitch": round(pitch_semitones, 2),
        "volume": round(user_volume_db, 1),
        "gainDb": round(gain_db, 2),
        "sentencePauseMs": int(round(sentence_pause_ms)),
        "durationSec": duration_sec,
        "sampleRate": sample_rate,
        "channels": 1,
        "chunks": total,
        "chars": len(text),
        "loadSec": round(load_elapsed, 2),
        "elapsedSec": round(elapsed, 2),
    }
    return {
        "files": [
            {
                "path": os.path.abspath(out_path),
                "mime": "audio/wav",
                "kind": "audio",
                "durationSec": duration_sec,
                "sampleRate": sample_rate,
            }
        ],
        "meta": meta,
    }


def synthesize_kokoro(job):
    """Narração com Kokoro-82M (ONNX, 24 kHz) — vozes pt-BR pf_dora/pm_alex/pm_santa.

    Cada voz vem como `voices/<voz>.bin` (float32 510×256, formato do export ONNX);
    o runtime monta um `voices.npz` temporário (formato que o kokoro-onnx espera)
    com estilo no shape (510, 1, 256). Emoção/velocidade/tom/volume/pausas usam a
    mesma lógica de prosódia do Piper; o tom é aplicado por reamostragem com
    compensação de duração (a velocidade do Kokoro é ajustada por `r`).
    """
    import numpy as np

    started = time.time()
    model_dir = job.get("modelDir")
    output_dir = job.get("outputDir")
    text = (job.get("text") or job.get("prompt") or "").strip()
    if not text:
        raise AudioError("O texto da narração está vazio.", "VALIDATION_ERROR")
    if not model_dir or not output_dir:
        raise AudioError("Job de áudio sem modelDir/outputDir.", "VALIDATION_ERROR")
    os.makedirs(output_dir, exist_ok=True)

    voice_id = str(job.get("voice") or "pf_dora").strip().lower()
    if voice_id not in KOKORO_VOICES:
        raise AudioError(
            "Voz \"%s\" não existe no Kokoro (vozes: %s)." % (voice_id, ", ".join(KOKORO_VOICES.keys())),
            "VALIDATION_ERROR",
        )
    model_path = os.path.join(model_dir, "model.onnx")
    voice_path = os.path.join(model_dir, *KOKORO_VOICES[voice_id].split("/"))
    if not os.path.isfile(model_path) or not os.path.isfile(voice_path):
        raise AudioError(
            "O modelo/voz do Kokoro não está instalado (model.onnx e %s). Instale o modelo de narração pelo Hub." % KOKORO_VOICES[voice_id],
            "MODEL_UNAVAILABLE",
        )

    emotion_id = str(job.get("emotion") or "neutro").strip().lower()
    if emotion_id not in EMOTIONS:
        emotion_id = "neutro"
    intensity = clamp(to_float(job.get("emotionIntensity"), 0.7), 0.0, 1.0)
    speed = clamp(to_float(job.get("speed"), 1.0), 0.4, 2.5)
    user_pitch = clamp(to_float(job.get("pitch"), 0.0), -12.0, 12.0)
    user_volume_db = clamp(to_float(job.get("volume"), 0.0), -24.0, 24.0)
    sentence_pause_ms = clamp(to_float(job.get("sentencePauseMs"), 300.0), 0.0, 3000.0)

    preset = EMOTIONS[emotion_id]
    emo_rate = 1.0 + (preset["rate"] - 1.0) * intensity
    emo_pitch = preset["pitch"] * intensity
    emo_gain_db = preset["gain_db"] * intensity
    emo_pause = 1.0 + (preset["pause"] - 1.0) * intensity

    effective_speed = clamp(speed * emo_rate, 0.5, 2.0)
    pitch_semitones = clamp(user_pitch + emo_pitch, -8.0, 8.0)
    resample_factor = 2.0 ** (pitch_semitones / 12.0)
    synth_speed = clamp(effective_speed * resample_factor, 0.5, 2.0)

    pieces = split_text(text)
    if not pieces:
        raise AudioError("O texto da narração está vazio.", "VALIDATION_ERROR")

    progress(3, "Carregando a voz Kokoro \"%s\"…" % voice_id)
    load_started = time.time()
    try:
        from kokoro_onnx import Kokoro
    except Exception as exc:  # noqa: BLE001
        raise AudioError("Biblioteca kokoro-onnx não disponível no runtime: %s" % str(exc)[:160], "ENGINE_UNAVAILABLE")

    # Monta o npz de vozes disponíveis (arquivos .bin são float32 510×256).
    voices = {}
    voices_dir = os.path.join(model_dir, "voices")
    if os.path.isdir(voices_dir):
        for name in sorted(os.listdir(voices_dir)):
            if not name.endswith(".bin"):
                continue
            key = name[:-4]
            arr = np.fromfile(os.path.join(voices_dir, name), dtype=np.float32)
            if arr.size and arr.size % KOKORO_STYLE_DIM == 0:
                voices[key] = arr.reshape(-1, 1, KOKORO_STYLE_DIM)
    if voice_id not in voices:
        raise AudioError("A voz \"%s\" não está instalada no Kokoro." % voice_id, "MODEL_UNAVAILABLE")
    voices_path = os.path.join(output_dir, "kokoro_voices.npz")
    np.savez(voices_path, **voices)
    kokoro = Kokoro(model_path, voices_path)
    load_elapsed = time.time() - load_started
    log(
        "Kokoro carregado em %.2f s · voz %s · emoção %s (intensidade %.2f) · velocidade %.2f× · tom %+.1f st"
        % (load_elapsed, voice_id, emotion_id, intensity, effective_speed, pitch_semitones)
    )

    base_pause = sentence_pause_ms / 1000.0 * emo_pause
    chunks = []
    sample_rate = 24000
    total = len(pieces)
    done = 0
    skipped = 0
    progress(8, "Sintetizando narração Kokoro (0/%d trechos)…" % total)
    for sentence, is_paragraph_end in pieces:
        try:
            audio, sr = kokoro.create(
                sentence,
                voice=voice_id,
                speed=synth_speed,
                lang=KOKORO_LANG,
                is_phonemes=False,
                trim=True,
                sentence_pause=0.0,
                clause_pause=0.0,
            )
        except TypeError:
            try:
                audio, sr = kokoro.create(sentence, voice=voice_id, speed=synth_speed, lang=KOKORO_LANG)
            except Exception as exc:  # noqa: BLE001
                skipped += 1
                log("Trecho ignorado (%s): %s" % (str(exc)[:100], sentence[:60]))
                done += 1
                continue
        except Exception as exc:  # noqa: BLE001
            skipped += 1
            log("Trecho ignorado (%s): %s" % (str(exc)[:100], sentence[:60]))
            done += 1
            continue
        sample_rate = int(sr)
        arr = np.asarray(audio, dtype="float32").reshape(-1)
        if arr.size:
            chunks.append(arr)
            if done < total - 1:
                pause_s = base_pause * (1.8 if is_paragraph_end else 1.0)
                if pause_s > 0:
                    chunks.append(np.zeros(int(round(sample_rate * pause_s)), dtype="float32"))
                elif is_paragraph_end:
                    chunks.append(np.zeros(int(round(sample_rate * 0.08)), dtype="float32"))
        done += 1
        percent = 8 + int(80 * done / max(1, total))
        progress(percent, "Sintetizando narração Kokoro (%d/%d trechos)…" % (done, total))

    if not chunks:
        raise AudioError("A síntese Kokoro não produziu áudio.", "ENGINE_UNAVAILABLE")

    progress(90, "Ajustando tom, volume e pausas finais…")
    samples = np.concatenate(chunks).astype("float32")
    samples = resample(samples, resample_factor)
    gain_db = user_volume_db + emo_gain_db
    if abs(gain_db) > 0.01:
        gain = 10.0 ** (gain_db / 20.0)
        samples = np.tanh(samples * gain / 0.98) * 0.98 if gain > 1.0 else samples * gain
    peak = float(np.max(np.abs(samples))) if samples.size else 0.0
    if peak > 0.995:
        samples = samples * 0.995 / peak
    fade = min(len(samples) // 4, int(sample_rate * 0.008))
    if fade > 0:
        ramp = np.linspace(0.0, 1.0, fade, dtype="float32")
        samples[:fade] *= ramp
        samples[-fade:] *= ramp[::-1]

    progress(94, "Salvando o áudio…")
    out_path = os.path.join(output_dir, "result.wav")
    pcm16 = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
    with wave.open(out_path, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(pcm16.tobytes())
    try:
        os.remove(voices_path)
    except OSError:
        pass

    duration_sec = round(len(pcm16) / float(sample_rate), 2)
    elapsed = time.time() - started
    log(
        "Narração Kokoro concluída em %.2f s — %.2f s de áudio (%d trecho(s), voz %s, emoção %s, %.2f×)"
        % (elapsed, duration_sec, total - skipped, voice_id, emotion_id, effective_speed)
    )
    meta = {
        "engine": "kokoro",
        "voice": voice_id,
        "emotion": emotion_id,
        "emotionIntensity": round(intensity, 2),
        "speed": round(effective_speed, 2),
        "pitch": round(pitch_semitones, 2),
        "volume": round(user_volume_db, 1),
        "gainDb": round(gain_db, 2),
        "sentencePauseMs": int(round(sentence_pause_ms)),
        "durationSec": duration_sec,
        "sampleRate": sample_rate,
        "channels": 1,
        "chunks": total - skipped,
        "chars": len(text),
        "loadSec": round(load_elapsed, 2),
        "elapsedSec": round(elapsed, 2),
    }
    return {
        "files": [
            {
                "path": os.path.abspath(out_path),
                "mime": "audio/wav",
                "kind": "audio",
                "durationSec": duration_sec,
                "sampleRate": sample_rate,
            }
        ],
        "meta": meta,
    }


def main():
    if len(sys.argv) < 2:
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Uso: estudio_audio.py <audio-job.json>"})
        return 2
    try:
        with open(sys.argv[1], "r", encoding="utf-8") as handle:
            job = json.load(handle)
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "VALIDATION_ERROR", "message": "Job de áudio inválido: %s" % str(exc)[:200]})
        return 2
    try:
        outcome = synthesize(job)
        emit({"type": "result", "files": outcome["files"], "meta": outcome["meta"]})
        return 0
    except AudioError as exc:
        emit({"type": "error", "code": exc.code, "message": str(exc)[:600]})
        return 1
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Falha no runtime de áudio: %s" % (str(exc)[:400] or exc.__class__.__name__)})
        return 1


if __name__ == "__main__":
    sys.exit(main() or 0)
