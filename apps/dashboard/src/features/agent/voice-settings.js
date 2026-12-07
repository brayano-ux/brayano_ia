import { api } from "../../services/api.js";
import { getState } from "../../state/store.js";
import { $, showToast } from "../../utils/dom.js";

/**
 * Carte « Réponses en note vocale » de l'Agent IA : mode (jamais, en miroir d'un vocal, toujours), voix, et un
 * essai à écouter. Enregistré avec le reste du formulaire de l'agent.
 */

let voiceInfo = { available: true, included: true };
let previewUrl = null;

function locked() {
  return !voiceInfo.available || !voiceInfo.included;
}

function syncVoiceVisibility() {
  const off = $("#voice-mode").value === "off";
  $("#voice-gender").closest(".field").classList.toggle("is-off", off);
}

export function fillVoiceSettings(settings, voice) {
  voiceInfo = voice || { available: true, included: true };
  const mode = ["off", "mirror", "always"].includes(settings.voiceReplyMode) ? settings.voiceReplyMode : "off";
  $("#voice-mode").value = locked() ? "off" : mode;
  $("#voice-gender").value = settings.voiceGender === "male" ? "male" : "female";
  $("#voice-mode").disabled = locked();
  $("#voice-preview-btn").disabled = locked();
  const reason = !voiceInfo.included
    ? "Les réponses en note vocale ne sont pas incluses dans votre forfait actuel. Passez à un forfait supérieur depuis « Mon forfait »."
    : !voiceInfo.available
      ? "La voix n’est pas encore configurée sur le serveur. Contactez Brayano Service."
      : "";
  $("#voice-unavailable").classList.toggle("hidden", !reason);
  $("#voice-unavailable-text").textContent = reason;
  syncVoiceVisibility();
}

export function readVoiceSettings() {
  // Forfait sans vocal : on n'envoie pas le mode (le serveur le refuserait) ; la voix reste modifiable.
  return locked()
    ? { voiceGender: $("#voice-gender").value }
    : { voiceReplyMode: $("#voice-mode").value, voiceGender: $("#voice-gender").value };
}

export function voiceSnapshot() {
  return JSON.stringify([$("#voice-mode").value, $("#voice-gender").value]);
}

async function playPreview() {
  const text = $("#voice-sample").value.trim();
  if (!text) {
    showToast("Écrivez une phrase à faire lire.", "error");
    return;
  }
  const button = $("#voice-preview-btn");
  button.disabled = true;
  button.classList.add("is-loading");
  try {
    const audio = await api(`/organizations/${getState().organizationId}/ai-settings/voice-preview`, {
      method: "POST",
      body: JSON.stringify({ text, gender: $("#voice-gender").value }),
      responseType: "blob",
    });
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(audio);
    const player = $("#voice-preview-audio");
    player.src = previewUrl;
    player.classList.remove("hidden");
    // Safari (iPhone) ne lit pas l'OGG/Opus : le lecteur reste affiché, le téléphone du client, lui, le lira.
    await player.play().catch(() => showToast("Votre navigateur ne lit pas ce format. Sur WhatsApp, le vocal se lira normalement.", "info"));
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    button.disabled = locked();
    button.classList.remove("is-loading");
  }
}

export function initVoiceSettings() {
  $("#voice-mode").addEventListener("change", syncVoiceVisibility);
  $("#voice-preview-btn").addEventListener("click", () => void playPreview());
}
