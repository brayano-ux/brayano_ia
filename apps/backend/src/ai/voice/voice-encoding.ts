import { spawn } from "node:child_process";

/**
 * Encode la voix en OGG/Opus mono, le seul format que WhatsApp affiche comme une vraie note vocale (onde, lecture
 * en un geste). Utilise ffmpeg (installé dans l'image Docker, voir apps/backend/Dockerfile).
 */

export interface EncodedVoiceNote {
  audio: Buffer;
  /** Durée affichée dans la bulle WhatsApp. */
  seconds: number;
}

const ENCODING_TIMEOUT_MS = 20_000;

type Encoder = (pcm: Buffer, sampleRate: number) => Promise<EncodedVoiceNote>;
let testEncoder: Encoder | null = null;

/** Réservé aux tests : remplace ffmpeg (absent de certaines machines de CI). null pour revenir au vrai encodage. */
export function setVoiceEncoderForTests(fake: Encoder | null) {
  testEncoder = fake;
}

export function pcmDurationSeconds(pcm: Buffer, sampleRate: number): number {
  return Math.max(1, Math.round(pcm.length / 2 / sampleRate));
}

export function encodeVoiceNote(pcm: Buffer, sampleRate: number): Promise<EncodedVoiceNote> {
  if (testEncoder) return testEncoder(pcm, sampleRate);
  const args = [
    "-hide_banner", "-loglevel", "error",
    "-f", "s16le", "-ar", String(sampleRate), "-ac", "1", "-i", "pipe:0",
    "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-ac", "1",
    "-f", "ogg", "pipe:1",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let errors = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Encodage de la note vocale trop long."));
    }, ENCODING_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { errors = `${errors}${chunk.toString()}`.slice(-500); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && chunks.length) resolve({ audio: Buffer.concat(chunks), seconds: pcmDurationSeconds(pcm, sampleRate) });
      else reject(new Error(`ffmpeg a échoué (code ${code}) : ${errors.trim().slice(0, 200)}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(pcm);
  });
}
