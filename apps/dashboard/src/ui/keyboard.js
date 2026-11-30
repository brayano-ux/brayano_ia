/**
 * Clavier du téléphone ouvert : le site déclare `interactive-widget=resizes-content`, donc l'écran utile rétrécit et tout
 * ce qui est collé en bas (barre d'onglets, barre « Enregistrer / Annuler ») remonte au-dessus du clavier, en plein
 * milieu de ce qu'on est en train d'écrire. Pendant la saisie sur un écran tactile, `body.keyboard-open` les efface ;
 * ils reviennent dès que le champ perd le focus (clavier fermé).
 */
const TEXT_INPUT_TYPES = new Set(["text", "email", "number", "tel", "search", "url", "password", ""]);
const smallTouchScreen = window.matchMedia("(max-width: 1023px) and (pointer: coarse)");

function opensKeyboard(element) {
  if (!element || element.disabled || element.readOnly) return false;
  if (element.isContentEditable || element.tagName === "TEXTAREA") return true;
  return element.tagName === "INPUT" && TEXT_INPUT_TYPES.has((element.getAttribute("type") || "").toLowerCase());
}

function sync() {
  document.body.classList.toggle("keyboard-open", smallTouchScreen.matches && opensKeyboard(document.activeElement));
}

export function initKeyboardAwareness() {
  document.addEventListener("focusin", sync);
  // Le focus passe d'un champ à l'autre : on attend que le nouveau champ ait le focus avant de décider.
  document.addEventListener("focusout", () => window.setTimeout(sync, 0));
  smallTouchScreen.addEventListener?.("change", sync);
}
