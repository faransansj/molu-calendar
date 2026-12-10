import { QUERY_MAX_LENGTH, relevance } from "./memory.ts";
import {
  chatMessagesFor,
  chatMessagesWithReferences,
  EMPTY_RECALL,
  recallLineText,
  personaById,
  referencePrefix,
} from "../ai/persona.ts";
import { CPU_MODEL_CONTEXT, MODEL_CONTEXT } from "../ai/models.ts";
import {
  inRecallScope,
  recallRole,
  recallScope,
  type RecallLine,
} from "../ai/recall.ts";
import { DAY_MS, dateKey } from "../calendar/calendar.ts";
import type { EngineKind } from "../ai/models.ts";
import type {
  Reference,
  QuoteReference,
  PromptHistory,
  PromptMessage,
  ConversationMessage,
} from "./types.ts";
export const momoSupportsAI = (id: string) => !!personaById(id);

export const PROMPT_CHAR_BUDGET = 4_000;
// 3왕복 전 사실 회상을 위해 4왕복을 유지한다. 근거는 training/lora/runs/context-probe.
export const MOMO_HISTORY_TURNS = 4;
export const MOMO_MESSAGE_MAX = 2_000;

const contextTokens = { litert: MODEL_CONTEXT, wllama: CPU_MODEL_CONTEXT };
export const OUTPUT_RESERVE = 256;

// Pinned Gemma SentencePiece BPE model, SHA256 of its ModelProto (identical in the
// pinned E2B and E4B .litertlm files): e594c8a90eb08d8bda498ff4747977dc827ae0c3c56b5c0d41a605a22d02ef03.
// Identity normalization, no dummy prefix, byte fallback. These frequent corpus
// characters are NORMAL single-code-point pieces in that model. BPE merges can
// only decrease the initial cost. All other scalars cost at most their UTF-8
// bytes (space maps to the single ▁ piece). No tokenizer download at runtime.
const singlePieces = new Set(
  "·…⋯가각간감같개거걱건걸것게겠겨격경계고과관괜교구귀그금기긴길까께나난날내너네년노누느는늘니님다단담답당대댓더던데도동되된두드든들디따딱때또라락람랑래러런럼렇레려력로루르른를리린마만많말맞며면명모못무문물뭐미밀바반받발밝방배버번법변보부분불비사상새생샬서선설세소속수쉬스슨습시식신실심싶쓰아안않알야어언엄업없었에여역연예오와요용우운웃워원위유으은을음응의이인일임있자작잔잘잠장저적전절정제조존좀종좋주중줘즐지직진차찮책처청츠치칙친침카코키터테투트티파평폐표풀프하학한할합해했행허험헤헨호화회후흥히힘",
);

function tokenBound(text: string, engine: EngineKind) {
  let count = 0;
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    count +=
      cp < 0x80 || (engine === "litert" && singlePieces.has(char))
        ? 1
        : cp < 0x800
          ? 2
          : cp < 0x10000
            ? 3
            : 4;
  }
  return count;
}

// Text-only Jinja template from the pinned .litertlm (no tools/thinking).
// Charge every ASCII byte of the markers instead of assuming special tokens.
function turnTokens(
  role: PromptMessage["role"],
  content: string,
  engine: EngineKind,
) {
  // Charge the larger Mi:dm framing (three delimiters plus two newlines).
  if (engine === "wllama") return 5 + role.length + tokenBound(content, engine);
  return (
    "<|turn>\n<turn|>\n".length +
    (role === "assistant" ? "model" : role).length +
    tokenBound(content, engine)
  );
}

export function measurePrompt(
  messages: PromptMessage[],
  engine: EngineKind = "litert",
) {
  let promptChars = 0;
  let inputTokenBound =
    engine === "wllama"
      ? 3 + "assistant\n\n".length // BOS and the two Mi:dm assistant header delimiters.
      : "<bos><|turn>model\n".length;
  for (const { role, content } of messages) {
    promptChars += content.length;
    inputTokenBound += turnTokens(role, content, engine);
  }
  return {
    promptChars,
    inputTokenBound,
    fits:
      promptChars <= PROMPT_CHAR_BUDGET &&
      inputTokenBound + OUTPUT_RESERVE <= contextTokens[engine],
  };
}

export function completedExchanges(
  history: PromptHistory[],
  excludedIds?: ReadonlySet<string>,
) {
  const pairs = [];
  let user: PromptHistory | null = null;
  for (const message of history) {
    if (
      message.status !== "complete" ||
      !message.text.trim() ||
      message.text.length > MOMO_MESSAGE_MAX ||
      excludedIds?.has(message.id)
    ) {
      user = null;
      continue;
    }
    if (message.speakerType === "user" && message.sourceKind === "user-input") {
      user = message;
    } else {
      // Older v2 records have no reply ID. They must still be adjacent.
      if (
        user &&
        message.speakerType === "character" &&
        message.sourceKind === "model-output" &&
        (message.replyToMessageId === null ||
          message.replyToMessageId === user.id)
      ) {
        pairs.push({ question: user, answer: message });
      }
      user = null;
    }
  }
  return pairs;
}

// KST calendar days between a message and now; UTC-midnight keys keep DST-free arithmetic.
export function daysAgo(createdAt: number, now: number) {
  const day = (moment: number) => Date.parse(`${dateKey(moment)}T00:00:00Z`);
  return Math.max(0, Math.round((day(now) - day(createdAt)) / DAY_MS));
}

export function momoPromptPlan({
  history = [],
  text,
  characterId,
  excludedIds,
  memories = [],
  excerpts = [],
  budget = PROMPT_CHAR_BUDGET,
  turns = MOMO_HISTORY_TURNS,
  engine = "litert",
  now = Date.now(),
}: {
  history?: PromptHistory[];
  text: string;
  characterId: string;
  excludedIds?: ReadonlySet<string>;
  memories?: Reference[];
  excerpts?: QuoteReference[];
  budget?: number;
  turns?: number;
  engine?: EngineKind;
  now?: number;
}) {
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.length > MOMO_MESSAGE_MAX
  )
    throw new Error("메시지는 1~2,000자로 입력해 주세요.");
  if (
    !Number.isSafeInteger(budget) ||
    budget <= 0 ||
    budget > PROMPT_CHAR_BUDGET
  )
    throw new TypeError("문자 예산이 올바르지 않습니다.");
  if (!Array.isArray(memories) || !Array.isArray(excerpts))
    throw new TypeError("참고 자료는 배열이어야 합니다.");
  if (!Number.isInteger(turns) || turns < 1 || turns > MOMO_HISTORY_TURNS)
    throw new TypeError("최근 왕복 수가 올바르지 않습니다.");
  const current: ConversationMessage = { role: "user", content: text };
  const pairs = completedExchanges(history, excludedIds).slice(-turns);
  const scope = engine === "wllama" && recallScope(characterId, text, now);
  if (scope) {
    const messages = [current];
    const recall: RecallLine[] = [];
    const selectedMemories: QuoteReference[] = [];
    const selectedExcerpts: QuoteReference[] = [];
    const persona = personaById(characterId);
    if (!persona) throw new Error("지원하지 않는 AI 캐릭터예요.");
    const base = chatMessagesWithReferences(
      characterId,
      messages,
      [],
      [],
      engine,
      [],
      recall,
    )!;
    const initial = measurePrompt(base, engine);
    // Charge each escaped and labelled line exactly once. The first line
    // replaces the empty-result marker; subsequent lines add one newline.
    const fixedChars = initial.promptChars - EMPTY_RECALL.length;
    const fixedTokens =
      initial.inputTokenBound - tokenBound(EMPTY_RECALL, engine);
    let chars = 0,
      tokens = 0;
    const admit = (
      day: number,
      role: ConversationMessage["role"],
      content: string,
      fraction: number,
    ) => {
      if (!inRecallScope(scope, day, role)) return false;
      const line = recallLineText(persona.name, day, role, content);
      const nextChars = chars + (chars ? 1 : 0) + line.length;
      const nextTokens = tokens + (chars ? 1 : 0) + tokenBound(line, engine);
      if (
        nextChars > (budget - fixedChars) * fraction ||
        nextTokens >
          (contextTokens[engine] - OUTPUT_RESERVE - fixedTokens) * fraction
      )
        return false;
      chars = nextChars;
      tokens = nextTokens;
      return true;
    };
    for (const [candidates, selected] of [
      [memories, selectedMemories],
      [excerpts, selectedExcerpts],
    ] as const) {
      for (const ref of candidates) {
        if (ref.kind !== "quote" || ref.daysAgo === undefined) continue;
        const role = recallRole(ref, characterId);
        if (role && admit(ref.daysAgo, role, ref.text, 0.5)) selected.push(ref);
      }
    }
    const referenceChars = chars;
    // When a speaker made several statements on the requested day, an
    // unrelated earlier question can drown out the actual source in Mi:dm.
    // Apply the same relative relevance floor used for saved memories. Open
    // comparisons and untargeted history summaries retain all eligible lines.
    const scores = new Map<PromptHistory, number>();
    let best = 0;
    if (scope.speaker && scope.day !== undefined && pairs.length > 1) {
      const query = text.slice(0, QUERY_MAX_LENGTH).trim();
      for (const { question, answer } of pairs) {
        const msg = scope.speaker === "user" ? question : answer;
        if (
          recallRole(msg, characterId) !== scope.speaker ||
          daysAgo(msg.createdAt, now) !== scope.day
        )
          continue;
        const score = relevance(query, msg.text);
        scores.set(msg, score);
        best = Math.max(best, score);
      }
    }
    let droppedTurns = 0;
    for (let i = pairs.length - 1; i >= 0; i--) {
      const { question, answer } = pairs[i]!;
      const before = recall.length;
      for (const msg of [answer, question]) {
        if ((scores.get(msg) ?? best) < best * 0.8) continue;
        const role = recallRole(msg, characterId);
        if (!role) continue;
        const day = daysAgo(msg.createdAt, now);
        if (admit(day, role, msg.text, 1))
          recall.unshift({ day, role, content: msg.text });
      }
      if (before === recall.length) droppedTurns++;
    }
    const promptChars = fixedChars + (chars || EMPTY_RECALL.length);
    const inputTokenBound =
      fixedTokens + (tokens || tokenBound(EMPTY_RECALL, engine));
    return {
      messages,
      recall,
      historyDays: [],
      memories: selectedMemories,
      excerpts: selectedExcerpts,
      fixedChars: fixedChars - text.length,
      referenceChars,
      historyChars: chars - referenceChars,
      promptChars,
      inputTokenBound,
      droppedTurns,
      fits:
        promptChars <= budget &&
        inputTokenBound + OUTPUT_RESERVE <= contextTokens[engine],
    };
  }
  const base = chatMessagesFor(characterId, [current], engine);
  if (!base) throw new Error("지원하지 않는 AI 캐릭터예요.");
  const initial = measurePrompt(base, engine);
  const fixedChars = initial.promptChars - text.length;
  const availableChars = budget - initial.promptChars;
  const availableTokens =
    contextTokens[engine] - OUTPUT_RESERVE - initial.inputTokenBound;
  const days = pairs.map(({ question }) => daysAgo(question.createdAt, now));
  // The timeline names only the exchanges that fit, which are the newest k of
  // `pairs`. Reserve the longest of those variants while choosing references.
  const timelines = days.map((_, i) => days.slice(i)).concat([[]]);
  const selectedMemories: Reference[] = [];
  const selectedExcerpts: QuoteReference[] = [];
  function prefixSize() {
    let chars = 0;
    let tokens = 0;
    for (const timeline of timelines) {
      const prefix = referencePrefix(
        selectedMemories,
        selectedExcerpts,
        timeline,
        engine,
        text,
      );
      chars = Math.max(chars, prefix.length);
      tokens = Math.max(tokens, tokenBound(prefix, engine));
    }
    return { chars, tokens };
  }
  let { chars: refChars, tokens: refTokens } = prefixSize();
  // Count the entire rendered prefix, including escaped quotes and all headers.
  function select<T extends Reference>(candidates: T[], selected: T[]) {
    for (const item of candidates) {
      selected.push(item);
      const size = prefixSize();
      if (
        size.chars * 2 > availableChars ||
        size.tokens * 2 > availableTokens
      ) {
        selected.pop();
      } else {
        refChars = size.chars;
        refTokens = size.tokens;
      }
    }
  }
  select(memories, selectedMemories);
  select(excerpts, selectedExcerpts);
  const messages: ConversationMessage[] = [current];
  const historyDays: number[] = [];
  let historyChars = 0;
  let historyTokens = 0;
  for (let index = pairs.length - 1; index >= 0; index--) {
    const { question, answer } = pairs[index]!;
    const chars = question.text.length + answer.text.length;
    const tokens =
      turnTokens("user", question.text, engine) +
      turnTokens("assistant", answer.text, engine);
    if (
      historyChars + chars > availableChars - refChars ||
      historyTokens + tokens > availableTokens - refTokens
    )
      break;
    messages.unshift(
      { role: "user", content: question.text },
      { role: "assistant", content: answer.text },
    );
    historyDays.unshift(days[index]!);
    historyChars += chars;
    historyTokens += tokens;
  }
  const prefix = referencePrefix(
    selectedMemories,
    selectedExcerpts,
    historyDays,
    engine,
    text,
  );
  refChars = prefix.length;
  refTokens = tokenBound(prefix, engine);
  return {
    messages,
    memories: selectedMemories,
    excerpts: selectedExcerpts,
    historyDays,
    fixedChars,
    historyChars,
    referenceChars: refChars,
    promptChars: initial.promptChars + historyChars + refChars,
    inputTokenBound: initial.inputTokenBound + historyTokens + refTokens,
    droppedTurns: pairs.length - historyDays.length,
    fits: availableChars - refChars >= 0 && availableTokens - refTokens >= 0,
  };
}
