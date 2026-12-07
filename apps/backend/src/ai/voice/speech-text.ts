/**
 * Prépare le texte d'une réponse pour qu'une voix le lise : sans émojis, ni mise en forme WhatsApp, ni liens.
 *
 * Garde-fou sur les chiffres : une voix de synthèse peut mal prononcer un montant (« 12 500 » lu « 12 000 500 »),
 * et un client ne peut pas réécouter un numéro de téléphone pour le noter. Dès que la réponse contient un chiffre
 * ou un lien, le texte écrit part AUSSI, juste après le vocal : le client garde une trace exacte.
 */

const URL_PATTERN = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;
const EMOJI_PATTERN = /\p{Extended_Pictographic}|️|‍|[\u{1F3FB}-\u{1F3FF}]/gu;
/** Au-delà, un vocal devient pénible à écouter (plus d'une minute environ) : la réponse reste écrite. */
export const MAX_SPEECH_CHARS = 700;

export interface SpeechPlan {
  /** Ce que la voix lit. */
  speech: string;
  /** Vrai si le texte écrit doit suivre le vocal (montants, numéros, liens). */
  alsoSendText: boolean;
}

/** Null : cette réponse ne se prête pas à un vocal (vide, trop longue) et part en texte seulement. */
export function planSpeech(text: string): SpeechPlan | null {
  let alsoSendText = false;
  const withoutLinks = text.replace(URL_PATTERN, () => {
    alsoSendText = true;
    return "";
  });
  if (/\d/.test(withoutLinks)) alsoSendText = true;

  const lines = withoutLinks
    .replace(EMOJI_PATTERN, "")
    .replace(/[*_~`]/g, "")
    .replace(/\bFCFA\b/gi, "francs CFA")
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:[-•·>]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
  // Une ligne sans ponctuation finale (liste, titre) : un point, pour que la voix marque une pause.
  const speech = lines.map((line) => (/[.!?…:;,]$/.test(line) ? line : `${line}.`)).join(" ").trim();
  if (!speech || speech.length > MAX_SPEECH_CHARS) return null;
  return { speech, alsoSendText };
}
