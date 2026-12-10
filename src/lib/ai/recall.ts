import { dateKey } from "../calendar/calendar.ts";
import type { ConversationMessage, QuoteReference } from "../chat/types.ts";

export type RecallLine = ConversationMessage & { day: number };
export function recallRole(
  ref: Pick<QuoteReference, "speakerType" | "speakerId" | "sourceKind">,
  characterId: string,
) {
  if (ref.speakerType === "user" && ref.sourceKind === "user-input")
    return "user";
  if (
    ref.speakerType === "character" &&
    ref.speakerId === characterId &&
    ref.sourceKind === "model-output"
  )
    return "assistant";
  return null;
}
type RecallScope = {
  day?: number;
  minDay?: number;
  maxDay?: number;
  speaker?: ConversationMessage["role"];
};

const pastSpeech =
  /(?:말|얘기|이야기|대화|부탁|약속|질문|대답|답|추천|제안)\s*(?:했|한|해\s*준|했던|드린|하셨|[을를]?\s*나[눴눈])|한\s*말|알려\s*(?:준|줬|주셨|드린)|(?:라|라고|다고)\s*(?:했|한)/;
const pastContext =
  /지난|저번|이전|전에|아까|오늘|어제|그[저]?께|그제|\d+\s*일\s*전/;
const relativeDate = /그저께|그제|어제|오늘|(\d+)\s*일\s*전|지난\s*주/g;

// A date on its own (e.g. today's schedule) is not a request for a transcript.
export function recallScope(
  characterId: string,
  text: string,
  now = Date.now(),
): RecallScope | null {
  // Enable this CPU layout only for personas with a passing paired
  // Firefox evaluation. Applying it globally regressed Arona's recall.
  if (characterId !== "Mutsuki" && characterId !== "Yuuka") return null;
  if (
    !pastSpeech.test(text) &&
    !(pastContext.test(text) && /기억|대화|발언|이야기|얘기/.test(text))
  )
    return null;
  // A new statement about the past is not itself a lookup.
  if (
    !/[?？]|(?:뭐|무엇|무슨|누가|언제|어디|어떤|기억나|기억해\s*$|알려\s*줘|말해\s*줘|찾아\s*줘|인용해\s*줘)/.test(
      text,
    )
  )
    return null;
  const scope: RecallScope = {};
  const dates = [...text.matchAll(relativeDate)];
  // For comparisons retain each dated line rather than silently picking the first date.
  const date = dates[0];
  if (date && dates.every((other) => other[0] === date[0])) {
    if (/지난/.test(date[0])) {
      const weekday = new Date(`${dateKey(now)}T00:00:00Z`).getUTCDay();
      scope.minDay = ((weekday + 6) % 7) + 1;
      scope.maxDay = scope.minDay + 6;
    } else {
      scope.day = date[1]
        ? Number(date[1])
        : date[0] === "오늘"
          ? 0
          : date[0] === "어제"
            ? 1
            : 2;
    }
  }
  // Only bind explicit speaking subjects, never a listener such as '나한테'.
  if (!/누가|누구/.test(text)) {
    const teacher = /내가|제가|선생님이/.test(text);
    const student = /네가|니가|너가|당신이/.test(text);
    if (teacher !== student) scope.speaker = teacher ? "user" : "assistant";
  }
  return scope;
}

export function inRecallScope(
  scope: RecallScope,
  day: number,
  role: ConversationMessage["role"],
) {
  return (
    (scope.day === undefined || scope.day === day) &&
    (scope.minDay === undefined || day >= scope.minDay) &&
    (scope.maxDay === undefined || day <= scope.maxDay) &&
    (scope.speaker === undefined || role === scope.speaker)
  );
}
