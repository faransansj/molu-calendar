import type { ChatMessage, ChatTranscript } from "./transcript.ts";
import type { Reference } from "./types.ts";
import type { EngineKind } from "../ai/models.ts";
import { inRecallScope, recallRole, recallScope } from "../ai/recall.ts";
import {
  MEMORY_CHAR_BUDGET,
  MEMORY_LIMIT,
  MESSAGE_SCAN_LIMIT,
  QUERY_MAX_LENGTH,
  rankMemories,
  selectExcerpts,
} from "./memory.ts";
import {
  completedExchanges,
  daysAgo,
  momoPromptPlan,
  momoSupportsAI,
  MOMO_HISTORY_TURNS,
} from "./prompt.ts";

export async function planChatPrompt(
  store: Pick<ChatTranscript, "memories" | "searchRoom" | "sourceMessage">,
  roomId: string,
  text: string,
  history: ChatMessage[],
  currentId: string,
  signal?: AbortSignal,
  engine: EngineKind = "litert",
) {
  signal?.throwIfAborted();
  if (!momoSupportsAI(roomId)) throw new Error("지원하지 않는 AI 캐릭터예요.");
  const query = text.slice(0, QUERY_MAX_LENGTH).trim();
  const rows = await store.memories(roomId);
  signal?.throwIfAborted();
  const now = Date.now();
  const scope = engine === "wllama" ? recallScope(roomId, text, now) : null;
  const quoteDay = scope
    ? (source: ChatMessage) => {
        const role = recallRole(source, roomId);
        if (!role) return null;
        const day = daysAgo(source.createdAt, now);
        return inRecallScope(scope, day, role) ? day : null;
      }
    : undefined;
  const excludedIds = new Set([currentId]);
  for (const row of rows) {
    if (
      row.roomId === roomId &&
      row.sourceMessageId &&
      (!row.enabled || (row.expiresAt !== null && row.expiresAt <= now))
    )
      excludedIds.add(row.sourceMessageId);
  }
  const candidates = rankMemories(rows, { roomId, query, now, excludedIds });
  const recentIds = new Set(
    completedExchanges(history, excludedIds)
      .slice(-MOMO_HISTORY_TURNS)
      .flatMap(({ question, answer }) => [question.id, answer.id]),
  );
  const memories: Reference[] = [];
  // Out-of-scope sources must not set the relevance floor or use up a slot.
  let floor = scope ? 0 : (candidates[0]?.score ?? 0) * 0.8;
  let slots = 0;
  let chars = 0;
  for (const {
    memory: { id, text, sourceMessageId },
    score,
  } of candidates) {
    if (slots >= MEMORY_LIMIT || score < floor) break;
    if (chars + text.length > MEMORY_CHAR_BUDGET) continue;
    if (scope && (!sourceMessageId || recentIds.has(sourceMessageId))) continue;
    if (!sourceMessageId) {
      memories.push({ id, text, kind: "user-confirmed" });
    } else {
      const source = await store.sourceMessage(roomId, sourceMessageId);
      signal?.throwIfAborted();
      if (source?.status === "complete") {
        const verbatim = source.text.includes(text);
        const day = quoteDay?.(source);
        if (scope && (!verbatim || day === null)) continue;
        memories.push({
          id: scope ? sourceMessageId : id,
          text,
          kind: verbatim ? "quote" : "edited-note",
          speakerType: source.speakerType,
          speakerId: source.speakerId,
          sourceKind: source.sourceKind,
          ...(day == null ? {} : { daysAgo: day }),
        });
        recentIds.add(sourceMessageId);
      } else if (scope) continue;
    }
    if (scope && !slots) floor = score * 0.8;
    slots++;
    chars += text.length;
  }
  const hits = await store.searchRoom(roomId, {
    query,
    limit: MESSAGE_SCAN_LIMIT,
  });
  signal?.throwIfAborted();
  const excerpts = selectExcerpts(hits, {
    currentId,
    recentIds,
    excludedIds,
    quoteDay,
  });
  const plan = momoPromptPlan({
    history,
    engine,
    text,
    characterId: roomId,
    excludedIds,
    memories,
    excerpts,
    now,
  });
  if (!plan.fits)
    throw new Error("질문이 문맥 예산을 초과했어요. 더 짧게 입력해 주세요.");
  return plan;
}
