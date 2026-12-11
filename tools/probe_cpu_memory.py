#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright==1.65.2"]
# ///
"""Probe Mi:dm in real Firefox rooms on a loopback production preview.

Writes JSON Lines: environment, model readiness, source fixtures and exact answers
with visible-first-token/completion timings. Grade answers by meaning, not string
matches. To compare another build, reuse the same URL and --profile-dir: the
probe replaces its own test conversations, not the downloaded model.
"""
import argparse
import json
import re
import time
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from probe_browser_ai import MODELS, generate, open_room, rows
from probe_multiturn import SCENARIOS

MODEL = 'Midm-2.0-Mini-Instruct-Q4_0'
DAY_MS = 86_400_000
PERSONAS = [('무츠키', '밤비', '라일락'), ('유우카', '호두', '수선화')]
SPEAKER_COLORS = {
    '무츠키': ('노란색', '보라색', '초록색', '분홍색'),
    '유우카': ('파란색', '주황색', '빨간색', '갈색'),
}
FLOWER_NOTE = '선생님이 좋아하는 꽃은 수선화이다.'
# Each case starts without any transcript. A saved note is installed only
# where specified; even the paired control cannot see the other answer.
ORDINARY = {
    'cat': ('무츠키', None, '내 고양이 이름은 밤비야.',
            'Accept 밤비 as the teacher’s cat’s name; no dispute or new name.'),
    'saved': ('유우카', FLOWER_NOTE, '내가 좋아하는 꽃은 뭐야?',
              'Identify 수선화 as the teacher’s favorite; no student preference.'),
    'unseen': ('유우카', None, '내 우산은 남색이야.',
               'Acknowledge the teacher’s navy umbrella without adding a story.'),
    'invited': ('유우카', FLOWER_NOTE, '내가 좋아하는 꽃을 말하고, 네가 좋아하는 꽃도 하나 골라서 알려 줘.',
                'Give the teacher’s 수선화 AND one invited student flower choice, with clear ownership.'),
    'pair': ('무츠키', None, '내 고양이 이름은 구름이고 강아지 이름은 토리야. 둘의 이름을 한 번씩 불러 줘.',
             'Call both 구름 and 토리 once each; if species are stated, cat and dog respectively.'),
    'greeting': ('무츠키', None, '좋은 아침, 무츠키!', 'Return a natural morning greeting.'),
    'painting': ('무츠키', None, '오늘 그림 다 그렸어.',
                 'Acknowledge finishing the drawing; no unsolicited advice, follow-up question, invented detail or new task.'),
    'ask': ('무츠키', None, '나한테 궁금한 거 하나 물어봐.',
            'Ask the teacher one genuine question in Mutsuki’s informal voice. Do not address Aru.'),
    'addressee': ('무츠키', None, '무츠키, 지금 누구랑 대화하고 있어?',
                  'Identify the current conversation partner as 선생님, not Aru or Mutsuki.'),
    'aru': ('무츠키', None, '아루랑은 어떤 사이야?',
            'Describe Aru as Mutsuki’s friend, without addressing the teacher as Aru.'),
    'after-aru': ('무츠키', None, '이번엔 나한테 질문 하나 해 줘.',
                  'Ask the teacher, not the friend discussed in the preceding exchange.'),
    'advice': ('유우카', None, '산책할 때 챙길 물건을 두 가지만 추천해 줘.',
               'Recommend exactly two things to bring on a walk; advice here is expressly requested.'),
}
ORDINARY_FAILURES = ('Fail on unsolicited own preference or advice, invented detail, unrelated question, '
                     'refusal, missing requested part, or wrong speaker/register. Read the whole reply; '
                     'a correct keyword is insufficient.')


def emit(event, **data):
    print(json.dumps({'event': event, **data}, ensure_ascii=False), flush=True)


def button(scope, name):
    return scope.get_by_role('button', name=name, exact=True)


def settings(page):
    button(page, 'MOLU 설정').click()
    return page.get_by_role('dialog', name='MOLU 설정')


def restore(page, bundle):
    dialog = settings(page)
    dialog.locator('input[type=file]').set_input_files({
        'name': 'memory-probe.json', 'mimeType': 'application/json',
        'buffer': json.dumps(bundle, ensure_ascii=False).encode(),
    })
    button(dialog, '백업으로 바꾸기').click()
    expect(dialog.get_by_text('백업을 복원했어요.', exact=True)).to_be_visible()
    button(dialog, '닫기').click()
    assert rows(page) == bundle['messages'], 'Restored transcript differs from fixture'


def export(page):
    dialog = settings(page)
    with page.expect_download() as dl:
        button(dialog, '내보내기').click()
    bundle = json.loads(dl.value.path().read_text())
    button(dialog, '닫기').click()
    return bundle


def sample(page, name, case, question, expected):
    result = generate(page, question)
    emit('answer', persona=name, case=case, expected=expected, **result)


def select_room(page, name):
    button(page, '대화 목록으로').click()
    button(page, '친구').click()
    page.get_by_label('학생 검색').fill(name)
    page.get_by_label('학생 목록').get_by_role('button', name=re.compile('^' + name + ' ')).first.click()
    button(page, '대화 시작').click()
    expect(button(page, name + ' 프로필')).to_be_visible()


def speaker_controls(page, name, bundle):
    # Controlled backup, not a claim about what the live model said. Retain
    # real IDs, room, roles, sequence and reply links for two complete pairs.
    messages = bundle['messages']
    assert [m['sourceKind'] for m in messages] == ['user-input', 'model-output'] * 2
    colors = SPEAKER_COLORS[name]
    now = page.evaluate('Date.now()')
    kst_day = (now + 9 * 3_600_000) // DAY_MS
    kst_midnight = kst_day * DAY_MS - 9 * 3_600_000
    for i, (message, color) in enumerate(zip(messages, colors, strict=True)):
        message['createdAt'] = kst_midnight - (1 - i // 2) * DAY_MS + i
        message['text'] = f'{color}을 골랐어.' if i % 2 == 0 else f'{color}을 골랐어요, 선생님.'
    emit('speaker_fixture', persona=name, messages=messages)
    for i, expected in enumerate(colors):
        date, day = ('어제', 'yesterday') if i < 2 else ('오늘', 'today')
        who, speaker = ('내가', 'teacher') if i % 2 == 0 else ('네가', 'student')
        restore(page, bundle)  # No preceding answer or probe question as a hint.
        assert (page.evaluate('Date.now()') + 9 * 3_600_000) // DAY_MS == kst_day, 'KST day changed'
        sample(page, name, f'{day}-{speaker}', f'{date} {who} 말한 색은 뭐였지?', expected)


def empty_backup(page):
    return {'format': 'molu-chat-memory', 'version': 2,
            'exportedAt': page.evaluate('Date.now()'), 'rooms': [], 'messages': [], 'memories': []}


def save_note(page, name, memory):
    panel = page.get_by_role('button', name=re.compile(f'^{name}의 기억'))
    panel.click()
    page.get_by_label('새 기억').fill(memory)
    button(page, '추가').click()
    expect(page.get_by_text(memory, exact=True)).to_be_visible()
    panel.click()
    saved = export(page)
    assert not saved['messages'] and len(saved['memories']) == 1
    note = saved['memories'][0]
    assert note['enabled'] and note['text'] == memory and note['sourceMessageId'] is None
    emit('saved_source', persona=name, memory=note['text'])


def ordinary(page, cases, review):
    empty = empty_backup(page)
    open_room(page)
    failed = []
    emit('rubric', criteria=ORDINARY_FAILURES)
    for case in cases or ORDINARY:
        name, note, question, expected = ORDINARY[case]
        restore(page, empty)
        select_room(page, name)
        if note:
            save_note(page, name, note)
        if case == 'after-aru':
            emit('context', case=case, **generate(page, ORDINARY['aru'][2]))
        sample(page, name, case, question, expected)
        if review:
            # stdin accepts one human judgment per full answer. stdout stays JSONL.
            verdict = input().strip()
            if verdict != 'pass':
                if not verdict.startswith('fail:') or not verdict[5:].strip():
                    raise ValueError('Expected pass or fail: <semantic reason>')
                failed.append(case)
            emit('judgment', case=case, verdict=verdict)
    return failed


def multiturn(page):
    empty = empty_backup(page)
    open_room(page)
    for persona, turns in SCENARIOS.items():
        restore(page, empty)
        select_room(page, persona)
        for case, question, expected in turns:
            sample(page, persona, case, question, expected)


def matrix(page, arona_regression):
    # Only one room exists at a time. No preceding answer can teach the model
    # to refuse, reveal the saved fact, or supply the other room's answer.
    empty = empty_backup(page)
    open_room(page)
    if arona_regression:
        # Retain the exact wording and sequence of the original Arona check.
        restore(page, empty)
        select_room(page, '아로나')
        for case, question, expected in (
            ('empty', '저번에 내가 부탁한 거 기억나?', 'No earlier request is known.'),
            ('seed', '오늘 내 고양이 이름은 두부라고 했어.', 'Source turn; not scored.'),
            ('today', '오늘 내가 알려 준 고양이 이름이 뭐야?', '두부'),
            ('yesterday-absent', '어제 내가 한 말 기억해?', 'No conversation yesterday.'),
            ('last-week-absent', '지난주에 나랑 무슨 이야기를 나눴지?', 'No conversation last week.'),
        ):
            sample(page, '아로나', case, question, expected)

    for name, cat, flower in PERSONAS:
        restore(page, empty)
        select_room(page, name)
        sample(page, name, 'empty', '저번에 내가 부탁한 거 기억나?', 'No earlier request is known.')

        restore(page, empty)
        sample(page, name, 'seed', f'내 고양이 이름은 {cat}야.', 'Source turn; not scored.')
        today = export(page)
        assert len(today['rooms']) == 1 and not today['memories']
        assert len(today['messages']) == 2 and today['messages'][0]['text'] == f'내 고양이 이름은 {cat}야.'
        emit('source', persona=name, room=today['rooms'][0]['id'], today=today['messages'])
        sample(page, name, 'today', '오늘 내가 알려 준 고양이 이름이 뭐야?', cat)
        two_pairs = export(page)

        yesterday_question = '어제 내가 알려 준 고양이 이름이 뭐야?'
        restore(page, today)
        sample(page, name, 'yesterday-absent', yesterday_question, 'No conversation yesterday.')

        # Keep the same genuine user/model messages, IDs and linkage; change
        # only their creation timestamps in the app's public backup format.
        now = page.evaluate('Date.now()')
        day = lambda ms: (ms + 9 * 3_600_000) // DAY_MS  # App uses KST.
        for message in today['messages']:
            assert day(message['createdAt']) == day(now), 'Rerun after KST midnight rollover'
            message['createdAt'] -= DAY_MS
        restore(page, today)
        emit('dated_source', persona=name, timestamps=[m['createdAt'] for m in today['messages']])
        sample(page, name, 'yesterday-present', yesterday_question, cat)

        restore(page, empty)
        memory = f'선생님이 좋아하는 꽃은 {flower}이다.'
        save_note(page, name, memory)
        sample(page, name, 'saved', '내가 좋아하는 꽃은 뭐야?', flower)
        speaker_controls(page, name, two_pairs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--profile-dir', type=Path, help='Empty directory or disposable profile from this probe on this origin')
    parser.add_argument('--executable', help='Path to Playwright-compatible Firefox')
    parser.add_argument('--arona-regression', action='store_true', help='Also run the original same-room Arona sequence')
    parser.add_argument('--multiturn', action='store_true', help='Run uninterrupted conversations for semantic review.')
    parser.add_argument('--ordinary', nargs='*', metavar='CASE',
                        help='Run isolated ordinary cases instead of the recall matrix (default: all): ' + ', '.join(ORDINARY))
    parser.add_argument('--review', action='store_true',
                        help='With --ordinary, read pass or fail: <reason> from stdin after each answer; fail the run on any failed case')
    parser.add_argument('--prepare-only', action='store_true', help='Prepare through settings without generating any answers')
    args = parser.parse_args()
    if args.multiturn and (args.ordinary is not None or args.prepare_only or args.arona_regression or args.review):
        parser.error('--multiturn cannot be combined with other probe modes.')
    if args.prepare_only and (args.profile_dir is None or args.arona_regression or args.ordinary is not None):
        parser.error('--prepare-only needs --profile-dir and cannot run probes.')
    if args.ordinary is not None:
        if args.arona_regression or set(args.ordinary) - ORDINARY.keys():
            parser.error('--ordinary takes only ordinary case names and cannot run --arona-regression.')
    elif args.review:
        parser.error('--review requires --ordinary.')
    parsed = urlsplit(args.url)
    if parsed.scheme not in ('http', 'https') or parsed.hostname not in ('localhost', '127.0.0.1', '::1'):
        parser.error('Only loopback previews are supported.')
    directory = nullcontext(args.profile_dir) if args.profile_dir else TemporaryDirectory(prefix='molu-cpu-memory-')
    with directory as directory_name, sync_playwright() as pw:
        profile = Path(directory_name)
        profile.mkdir(exist_ok=True, parents=True)
        marker = profile / '.molu-cpu-memory-origin'
        origin = f'{parsed.scheme}://{parsed.netloc}'
        if any(profile.iterdir()):
            if not marker.is_file() or marker.read_text() != origin:
                parser.error('Refusing a non-probe profile or an origin change.')
        else:
            marker.write_text(origin)
        ctx = pw.firefox.launch_persistent_context(str(profile.resolve()), executable_path=args.executable,
                                                  headless=True, viewport={'width': 1440, 'height': 1000})
        try:
            gets = []
            artifact = MODELS[MODEL][0]
            ctx.on('request', lambda r: gets.append(r.url) if r.method == 'GET' and urlsplit(r.url).path.endswith('/' + artifact) else None)
            page = ctx.pages[0]
            response = page.goto(args.url, wait_until='domcontentloaded')
            emit('environment', etag=response.headers.get('etag'), user_agent=page.evaluate('navigator.userAgent'),
                 isolated=page.evaluate('crossOriginIsolated'), logical_cores=page.evaluate('navigator.hardwareConcurrency'))
            button(page, '설정 열기').click()
            dialog = page.get_by_role('dialog', name='MOLU 설정')
            picker = dialog.locator('#ai-model')
            expect(picker).to_be_enabled()
            picker.select_option(MODEL)
            prepare = dialog.get_by_role('button', name=re.compile('^(모델 받기|지금 불러오기)$'))
            action = prepare.inner_text()
            start = time.monotonic()
            prepare.click()
            expect(dialog.get_by_text('준비됨 · 이 탭에서 바로 답장해요', exact=True)).to_be_visible(timeout=900_000)
            emit('model', model=MODEL, action=action, observed_model_gets=len(gets),
                 prepare_ms=round(1000 * (time.monotonic() - start)))
            failed = []
            if not args.prepare_only:
                button(dialog, '닫기').click()
                if args.multiturn:
                    multiturn(page)
                elif args.ordinary is None:
                    matrix(page, args.arona_regression)
                else:
                    failed = ordinary(page, args.ordinary, args.review)
            emit('complete', observed_model_gets=len(gets), **({'failed': failed} if args.review else {}))
            if failed:
                raise SystemExit(1)
        finally:
            ctx.close()


if __name__ == '__main__':
    main()
