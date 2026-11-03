// "Bye Bailey" detection: only when the WHOLE utterance is a farewell addressed to Bailey (STT spelling variants allowed).
// "bye" inside a longer sentence never matches. The name is required so a stray whisper "Bye." doesn't end the session.
const NAME = String.raw`(?:hey |ok |okay )?(?:bailey|baily|bailee|bailie|baili|baylee|bayley|bayly|bailly|bali|bay lee|bae lee)`;
const BYE = String.raw`(?:ok |okay |alright |all right |well )?(?:bye bye|bye|goodbye|good bye|bye for now|good night|goodnight|night night|see you|see ya|see you later|later|that s all|thats all|that is all|that will be all|that ll be all)(?: for now| for today| then)?`;
const THANKS = String.raw`(?:thanks|thank you|thanks a lot)`;
const RE = new RegExp(`^(?:(?:${THANKS} )?${BYE} ${NAME}(?: ${THANKS})?|(?:${THANKS} )?${NAME} ${BYE}(?: ${THANKS})?|(?:${THANKS} )?${NAME} ${THANKS} ${BYE})$`);

export function normalizeFarewell(text: string): string {
  return text.toLowerCase().replace(/[’']/g, " ").replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/\bthat s\b/g, "that s").replace(/\bthat ll\b/g, "that ll");
}
export function isFarewell(text: string): boolean { return RE.test(normalizeFarewell(text)); }
export const FAREWELL_REPLY = "Bye for now.";
