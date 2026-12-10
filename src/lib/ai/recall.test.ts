import { expect, it } from "vitest";
import { chatMessagesWithReferences } from "./persona.ts";
import { parseWorkerRequest } from "./protocol.ts";
import { measurePrompt, momoPromptPlan } from "../chat/prompt.ts";
import type { PromptHistory } from "../chat/types.ts";
import { recallScope } from "./recall.ts";

const now = Date.parse("2026-11-30T15:10:00Z"); // Tuesday, KST
const history: PromptHistory[] = [
  {
    id: "q",
    status: "complete",
    sourceKind: "user-input",
    speakerType: "user",
    speakerId: "sensei",
    createdAt: now - 660_000,
    replyToMessageId: null,
    text: "내 색은 남색이야.",
  },
  {
    id: "a",
    status: "complete",
    sourceKind: "model-output",
    speakerType: "character",
    speakerId: "Yuuka",
    createdAt: now,
    replyToMessageId: "q",
    text: '저는 "<보라색>"이요.',
  },
];
it("does not offer an unrelated earlier lookup as an answer to a dated fact question", () => {
  const q = { ...history[0]!, createdAt: now };
  const a = history[1]!;
  const fact = "오늘 내 고양이 이름은 두부라고 했어.";
  const plan = momoPromptPlan({
    characterId: "Yuuka",
    engine: "wllama",
    now,
    text: "오늘 내가 알려 준 고양이 이름이 뭐야?",
    history: [
      { ...q, text: "저번에 내가 부탁한 거 기억나?" },
      a,
      { ...q, id: "q2", text: fact },
      { ...a, replyToMessageId: "q2" },
    ],
  });
  expect(plan.recall?.map((line) => line.content)).toEqual([fact]);
});
function setup(text: string, budget?: number) {
  const plan = momoPromptPlan({
    characterId: "Yuuka",
    history,
    now,
    engine: "wllama",
    text,
    ...(budget && { budget }),
  });
  const request = parseWorkerRequest({
    id: 1,
    action: "generate",
    maxTokens: 256,
    characterId: "Yuuka",
    messages: plan.messages,
    recall: plan.recall,
    historyDays: plan.historyDays,
  });
  if (request.action !== "generate") throw Error();
  const prompt = chatMessagesWithReferences(
    "Yuuka",
    request.messages,
    [],
    [],
    "wllama",
    request.historyDays,
    request.recall,
  )!;
  expect(measurePrompt(prompt, "wllama")).toMatchObject({
    promptChars: plan.promptChars,
    inputTokenBound: plan.inputTokenBound,
  });
  return { plan, prompt: prompt.at(-1)!.content };
}
it("selects the original utterance and its own KST date across midnight", () => {
  expect(setup("어제 내가 말한 색은 뭐였지?").prompt).toContain(
    '어제 · 선생님의 발언: "내 색은 남색이야."',
  );
  expect(setup("오늘 네가 말한 색은 뭐였지?").prompt).toContain(
    "오늘 · 유우카의 발언:",
  );
  for (const text of [
    "오늘 내가 말한 색은 뭐였지?",
    "어제 네가 말한 색은 뭐였지?",
  ]) {
    const { plan, prompt } = setup(text);
    expect(plan.recall).toEqual([]);
    expect(prompt).not.toMatch(/남색|보라색/);
  }
});
it("retains both dates and speakers for comparisons and drops over-budget quotes whole", () => {
  const text = "어제와 오늘 누가 무슨 색을 말했지?";
  const { plan } = setup(text);
  expect(plan.recall?.map(({ day, role }) => [day, role])).toEqual([
    [1, "user"],
    [0, "assistant"],
  ]);
  const limited = setup(text, plan.promptChars - 1).plan;
  expect(limited.recall?.map((q) => q.content)).toEqual([history[1]!.text]);
  expect(limited.promptChars).toBeLessThan(plan.promptChars);
});
it("distinguishes a past conversation from a schedule, new statement, or saved preference", () => {
  for (const question of [
    "오늘 일정이 뭐야?",
    "내가 좋아하는 꽃 기억나?",
    "오늘 내 고양이 이름은 두부라고 했어.",
  ])
    expect(recallScope("Yuuka", question, now)).toBeNull();
  expect(
    recallScope("Mutsuki", "지난주에 나랑 무슨 이야기를 나눴지?", now),
  ).toMatchObject({ minDay: 2, maxDay: 8 });
});
