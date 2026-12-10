import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { MAX_SPEECH_CHARS, planSpeech } from "./speech-text.js";
import { encodeVoiceNote, pcmDurationSeconds } from "./voice-encoding.js";
import { wantsVoiceReply } from "./voice-reply.js";

describe("texte lu par la voix", () => {
  it("retire émojis, mise en forme et puces, et marque les pauses", () => {
    expect(planSpeech("Bonjour 😊 !\n*Robe wax* disponible\n- en rouge\n- en bleu")).toEqual({
      speech: "Bonjour ! Robe wax disponible. en rouge. en bleu.",
      alsoSendText: false,
    });
  });

  it("garde-fou : un montant, un numéro ou un lien fait aussi partir le texte écrit", () => {
    expect(planSpeech("La robe coûte 12 500 FCFA.")).toEqual({ speech: "La robe coûte 12 500 francs CFA.", alsoSendText: true });
    expect(planSpeech("Voici le lien https://exemple.cm/boutique merci")?.alsoSendText).toBe(true);
    expect(planSpeech("Voici le lien https://exemple.cm/boutique merci")?.speech).not.toContain("http");
  });

  it("pidgin conservé tel quel", () => {
    expect(planSpeech("How you dey? I go send am today.")?.speech).toBe("How you dey? I go send am today.");
  });

  it("trop long ou vide : réponse écrite seulement", () => {
    expect(planSpeech("a".repeat(MAX_SPEECH_CHARS + 1))).toBeNull();
    expect(planSpeech("🙏👍")).toBeNull();
  });

  it("mode de réponse", () => {
    expect(wantsVoiceReply("off", true)).toBe(false);
    expect(wantsVoiceReply("mirror", true)).toBe(true);
    expect(wantsVoiceReply("mirror", false)).toBe(false);
    expect(wantsVoiceReply("always", false)).toBe(true);
    expect(wantsVoiceReply(undefined, true)).toBe(false);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!hasFfmpeg)("encodage OGG/Opus (ffmpeg)", () => {
  it("produit un fichier OGG et sa durée", async () => {
    const pcm = Buffer.alloc(24_000 * 2 * 2); // 2 s de silence, 16 bits mono
    const note = await encodeVoiceNote(pcm, 24_000);
    expect(note.audio.subarray(0, 4).toString()).toBe("OggS");
    expect(note.seconds).toBe(2);
    expect(pcmDurationSeconds(Buffer.alloc(10), 24_000)).toBe(1);
  });
});
