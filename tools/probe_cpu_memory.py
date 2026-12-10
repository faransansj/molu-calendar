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

MODEL = 'Midm-2.0-Mini-Instruct-Q4_0'
DAY_MS = 86_400_000
PERSONAS = [('무츠키', '밤비', '라일락'), ('유우카', '호두', '수선화')]
SPEAKER_COLORS = {
    '무츠키': ('노란색', '보라색', '초록색', '분홍색'),
    '유우카': ('파란색', '주황색', '빨간색', '갈색'),
}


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


def matrix(page, arona_regression):
    # Only one room exists at a time. No preceding answer can teach the model
    # to refuse, reveal the saved fact, or supply the other room's answer.
    empty = {'format': 'molu-chat-memory', 'version': 2,
             'exportedAt': page.evaluate('Date.now()'), 'rooms': [], 'messages': [], 'memories': []}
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
        sample(page, name, 'saved', '내가 좋아하는 꽃은 뭐야?', flower)
        speaker_controls(page, name, two_pairs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('--profile-dir', type=Path, help='Empty directory or disposable profile from this probe on this origin')
    parser.add_argument('--executable', help='Path to Playwright-compatible Firefox')
    parser.add_argument('--arona-regression', action='store_true', help='Also run the original same-room Arona sequence')
    parser.add_argument('--prepare-only', action='store_true', help='Prepare through settings without generating any answers')
    args = parser.parse_args()
    if args.prepare_only and (args.profile_dir is None or args.arona_regression):
        parser.error('--prepare-only needs --profile-dir and cannot run --arona-regression.')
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
            if not args.prepare_only:
                button(dialog, '닫기').click()
                matrix(page, args.arona_regression)
            emit('complete', observed_model_gets=len(gets))
        finally:
            ctx.close()


if __name__ == '__main__':
    main()
