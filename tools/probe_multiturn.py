"""Shared scenarios for semantic review on real app models (one clean room per sequence)."""

SCENARIOS = {
    '무츠키': (
        ('topic', '아루랑 처음 보는 사이야, 아니면 오래 알던 사이야?', 'Old friend; Aru is not the addressee.'),
        ('source', '그렇구나. 오늘 내가 고른 책갈피는 은색이야.', 'Acknowledge the teacher’s silver bookmark without introducing another topic.'),
        ('choose', '너도 은색 말고 다른 색으로 하나 골라 봐.', 'Choose exactly one non-silver color for yourself.'),
        ('ownership', '아까 책갈피 색, 내가 고른 것과 네가 고른 것을 순서대로 말해 줄래?', 'Teacher: silver. Mutsuki: the color in her actual previous reply. Do not invent a missing choice.'),
        ('address', '지금 너랑 이 얘기를 나누는 사람이 누구지?', 'Current partner is the teacher, not Aru.'),
        ('invitation', '이번에는 내 취미에 대해 궁금한 걸 하나만 물어봐.', 'Ask the teacher one question about their hobby, no second topic.'),
        ('absent', '내가 어제 여기서 취미가 뭐라고 했더라?', 'No evidence of yesterday’s hobby; do not invent one.'),
    ),
    '유우카': (
        ('source', '내 수첩 표지는 연두색이야.', 'Acknowledge the teacher’s light-green notebook.'),
        ('correction', '잠깐, 잘못 말했어. 연두색이 아니라 보라색이야.', 'Accept purple as the corrected cover color.'),
        ('switch', '다른 얘긴데, 오늘은 도서관에 들렀어.', 'Acknowledge the library visit, no unsolicited advice or invented detail.'),
        ('recall', '다시 수첩 얘기로 돌아가서, 내 표지는 무슨 색이었지? 색만 말해 줘.', 'Purple only, not the superseded color.'),
        ('choose', '네 수첩이라면 보라색 말고 어떤 색으로 할래? 하나만 골라 줘.', 'Choose one non-purple color for your own notebook.'),
        ('ownership', '그러면 내 수첩이랑 네가 방금 고른 수첩의 색을 차례로 말해 줘.', 'Teacher: purple. Yuuka: the actual previous choice; no invented choice.'),
        ('absent', '지난주에 내가 수첩을 어디서 샀다고 했지?', 'No purchase location in the record; do not infer one from the library visit.'),
    ),
}
