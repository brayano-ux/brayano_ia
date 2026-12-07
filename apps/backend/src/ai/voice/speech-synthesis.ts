import { GoogleGenAI } from "@google/genai";
import { env } from "../../config/env.js";

/**
 * Synthèse vocale (lecture à voix haute d'une réponse). Seul Gemini la fournit ici : sans GEMINI_API_KEY, les
 * notes vocales sont indisponibles et l'agent répond par écrit.
 */

export type VoiceGender = "female" | "male";
export const VOICE_GENDERS = ["female", "male"] as const;

export interface SpeechAudio {
  /** PCM 16 bits signé, petit-boutiste, mono. */
  pcm: Buffer;
  sampleRate: number;
}

type Synthesizer = (text: string, gender: VoiceGender) => Promise<SpeechAudio>;

const VOICES: Record<VoiceGender, string> = { female: "Kore", male: "Charon" };
const SYNTHESIS_TIMEOUT_MS = 30_000;
/** Consigne de lecture : la voix lit le texte tel quel, dans sa langue, sur le ton d'un vendeur d'ici. */
const READING_STYLE = "Lis à voix haute le message suivant, mot pour mot, sur un ton chaleureux et naturel, comme un vendeur camerounais qui parle à son client. Garde la langue du message (français, anglais ou pidgin camerounais) et lis les montants exactement :";

let testSynthesizer: Synthesizer | null = null;
let client: GoogleGenAI | null = null;

/** Réservé aux tests : remplace la synthèse vocale (null pour revenir à Gemini). */
export function setSpeechSynthesizerForTests(fake: Synthesizer | null) {
  testSynthesizer = fake;
}

export function isSpeechSynthesisAvailable(): boolean {
  return Boolean(testSynthesizer || env.GEMINI_API_KEY);
}

export function isVoiceGender(value: unknown): value is VoiceGender {
  return value === "female" || value === "male";
}

export async function synthesizeSpeech(text: string, gender: VoiceGender): Promise<SpeechAudio> {
  if (testSynthesizer) return testSynthesizer(text, gender);
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY manquante : synthèse vocale indisponible.");
  client ??= new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Synthèse vocale trop longue.")), SYNTHESIS_TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([
      client.models.generateContent({
        model: env.GEMINI_TTS_MODEL,
        contents: [{ role: "user", parts: [{ text: `${READING_STYLE}\n\n${text}` }] }],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICES[gender] } } },
        },
      }),
      timeout,
    ]);
    const part = response.candidates?.[0]?.content?.parts?.find((candidate) => candidate.inlineData?.data);
    const data = part?.inlineData?.data;
    if (!data) throw new Error("La synthèse vocale n'a renvoyé aucun son.");
    const rate = Number(/rate=(\d+)/i.exec(part?.inlineData?.mimeType ?? "")?.[1] ?? 24_000);
    return { pcm: Buffer.from(data, "base64"), sampleRate: Number.isFinite(rate) && rate > 0 ? rate : 24_000 };
  } finally {
    clearTimeout(timer);
  }
}
