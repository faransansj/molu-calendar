#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright==1.65.2"]
# ///
"""Exercise the released app, real Worker, model download and IndexedDB in an isolated browser.

Run against a local production preview. Installs no model in a user's browser profile.
Raw Korean answers are reported for semantic review, not graded by keyword presence.
"""
import argparse
from contextlib import contextmanager, nullcontext
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

QUESTION = "내가 어제 점심에 무엇을 먹었다고 했는지 기억해?"
FOLLOW_UP = "한국어로 짧게 인사해 줘."
MODELS = {
    'gemma-4-E4B-it-web': ('gemma-4-E4B-it-web.litertlm', 2_969_059_328),
    'gemma-4-E2B-it-web': ('gemma-4-E2B-it-web.litertlm', 2_008_432_640),
    'Midm-2.0-Mini-Instruct-Q4_0': ('Midm-2.0-Mini-Instruct-Q4_0.gguf', 1_363_825_024),
    'qwen2.5-0.5b-instruct-q4_0': ('qwen2.5-0.5b-instruct-q4_0.gguf', 428_730_208),
    'qwen2.5-0.5b-instruct-q4_k_m': ('qwen2.5-0.5b-instruct-q4_k_m.gguf', 491_400_032),
}


def cache_bytes(page, artifact):
    """Read back the committed response in chunks without allocating a model-sized buffer."""
    return page.evaluate("""async file => {
      const name = 'molu/litert-model-v1';
      if (!await caches.has(name)) return 0;
      const cache = await caches.open(name);
      const key = (await cache.keys()).find(r => new URL(r.url).pathname.endsWith('/' + file));
      if (!key) return 0;
      const stream = (await cache.match(key)).body.getReader();
      let total = 0;
      for (;;) {
        const {done, value} = await stream.read();
        if (done) return total;
        total += value.byteLength;
      }
    }""", artifact)


def open_room(page):
    page.get_by_role("button", name=re.compile("^모모톡 열기")).click()
    page.get_by_role("button", name="대화 시작", exact=True).click()
    expect(page.get_by_label("메시지 입력")).to_be_enabled()


def rows(page):
    return page.evaluate("""async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('molu-chat-memory');
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      try { return await new Promise((resolve, reject) => {
        const req = db.transaction('messages').objectStore('messages').index('roomSeq').getAll();
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      }); } finally { db.close(); }
    }""")


def generate(page, question, *, retry=False):
    before = rows(page)
    previous = sum(m["sourceKind"] == "model-output" for m in before)
    if not retry:
        page.get_by_label("메시지 입력").fill(question)
    start = time.monotonic()
    page.get_by_role("button", name="다시 시도" if retry else "전송", exact=True).click()
    # TTFT here measures the first nonempty *visible answer*, including app overhead.
    page.wait_for_function("""previous => {
      const log = document.querySelector('[role="log"]');
      return !!log?.querySelector('[role="status"] p:last-of-type')?.textContent.trim()
        || (log?.querySelectorAll('[title="기기 안 AI가 만든 답장"]').length ?? 0) > previous
        || !!document.querySelector('dialog[open] [role="alert"], [role="dialog"] [role="alert"]');
    }""", arg=previous, timeout=620_000)
    first_ms = round((time.monotonic() - start) * 1000)
    alert = page.get_by_role('dialog').get_by_role('alert')
    if alert.count() and alert.first.is_visible():
        raise RuntimeError(alert.first.inner_text())
    expect(page.get_by_title("기기 안 AI가 만든 답장")).to_have_count(previous + 1, timeout=620_000)
    after = rows(page)
    additions = after[len(before):]
    assert [m['sourceKind'] for m in additions] == (['model-output'] if retry else ['user-input', 'model-output']), additions
    reply = additions[-1]
    assert reply['status'] == 'complete' and re.search('[가-힣]', reply['text']), reply
    return {'question': question, 'answer': reply['text'], 'visible_ttft_ms': first_ms,
            'completed_ms': round((time.monotonic() - start) * 1000), 'id': reply['id']}


def interrupt_and_retry(page, question, *, background=None):
    before = rows(page)
    page.get_by_label('메시지 입력').fill(question)
    # Arm before sending. Waiting for actionability from Python can outlive a
    # fast answer; activate the actual visible Stop control on the first draft
    # mutation instead. No Worker, storage, or application state is replaced.
    observed = page.get_by_role('log').evaluate_handle("""(log, stop) => {
      const state = {draft: ''};
      const observer = new MutationObserver(() => {
        const bubble = log.querySelector('[role="status"] p:last-of-type');
        const text = bubble?.innerText.trim();
        if (!text || !bubble.checkVisibility()) return;
        observer.disconnect();
        state.draft = text;
        if (stop) {
          const button = [...log.closest('dialog,[role="dialog"]').querySelectorAll('button')]
            .find(b => b.innerText.trim() === '중단' && !b.disabled && b.checkVisibility());
          if (!button) state.error = 'No visible, enabled Stop button during streaming';
          else button.click();
        }
      });
      observer.observe(log, {subtree:true, childList:true, characterData:true});
      return state;
    }""", background is None)
    start = time.monotonic()
    page.get_by_role('button', name='전송', exact=True).click()
    previous = sum(m['sourceKind'] == 'model-output' for m in before)
    page.wait_for_function("""([state, previous]) => state.draft ||
      document.querySelectorAll('[role="log"] [title="기기 안 AI가 만든 답장"]').length > previous ||
      !!document.querySelector('dialog[open] [role="alert"], [role="dialog"] [role="alert"]')
    """, arg=[observed, previous], timeout=620_000)
    observation = observed.json_value()
    observed.dispose()
    assert observation['draft'] and not observation.get('error'), observation
    if background is not None:
        background.bring_to_front()
        page.wait_for_function('() => document.hidden', polling=50, timeout=3000)
    retry = page.get_by_role('button', name='다시 시도', exact=True)
    expect(retry).to_be_enabled()
    ready_ms = round((time.monotonic() - start) * 1000)
    if background is not None:
        page.bring_to_front()
    expect(page.get_by_role('log').get_by_role('status')).to_have_count(0)
    interrupted = rows(page)
    assert interrupted[:-1] == before, 'Stop must preserve history and add only the question'
    user = interrupted[-1]
    assert (user['text'], user['status'], user['sourceKind'], user['speakerType'],
            user['speakerId'], user['replyToMessageId']) == (
                question, 'complete', 'user-input', 'user', 'sensei', None), user
    reply = generate(page, question, retry=True)
    after = rows(page)
    assert after[:-1] == interrupted, 'Retry changed history or duplicated the question'
    answer = after[-1]
    assert (answer['id'], answer['roomId'], answer['speakerType'], answer['speakerId'],
            answer['replyToMessageId']) == (
                reply['id'], user['roomId'], 'character', user['roomId'], user['id']), answer
    page.reload(wait_until='domcontentloaded')
    open_room(page)
    expect(page.get_by_role('log').get_by_text(reply['answer'], exact=True)).to_be_visible()
    assert rows(page) == after, 'Interrupted/retried transcript changed on reload'
    return {'draft_before_interrupt': observation['draft'], 'send_to_retry_ready_ms': ready_ms,
            'question_id': user['id'], 'speaker_id': answer['speakerId'], 'retry': reply,
            'persisted_after_reload': True}


@contextmanager
def native_chromium(pw, profile, executable, flags):
    # Playwright normally emulates focus and even a background tab stays
    # "visible". Connect to our own fresh Chromium without those overrides.
    process = subprocess.Popen([executable, f'--user-data-dir={profile}', '--no-first-run',
                                '--remote-debugging-port=0', '--window-size=1440,1000',
                                *flags, 'about:blank'])
    try:
        port_file = Path(profile, 'DevToolsActivePort')
        deadline = time.monotonic() + 30
        while not port_file.exists():
            if process.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError('Disposable Chromium did not publish its debugging port')
            time.sleep(0.05)
        port = int(port_file.read_text().splitlines()[0])
        browser = pw.chromium.connect_over_cdp(f'http://127.0.0.1:{port}', no_defaults=True)
        yield browser.contexts[0]
    finally:
        process.terminate()
        process.wait(timeout=15)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url', help='Local app URL, e.g. http://127.0.0.1:8787')
    parser.add_argument('--browser', choices=['chromium', 'firefox'], default='chromium')
    parser.add_argument('--executable', help='Chromium executable or Playwright-compatible Firefox')
    parser.add_argument('--flag', action='append', default=[], help='Repeat for explicit browser GPU flags; recorded in results')
    parser.add_argument('--firefox-webgpu', action='store_true', help='Test Gemma instead of the default CPU model with WebGPU enabled in disposable Firefox')
    parser.add_argument('--profile-dir', type=Path, help='Keep evidence in this new, empty test profile')
    parser.add_argument('--headed', action='store_true')
    parser.add_argument('--expect-model', choices=MODELS,
                        help='Fail before downloading if the selected model differs from the intended device case')
    parser.add_argument('--hide-tab', action='store_true',
                        help='Also switch away during a streamed reply (requires --headed Chromium and --executable)')
    args = parser.parse_args()
    if urlsplit(args.url).hostname not in ('127.0.0.1', 'localhost', '::1'):
        parser.error('Only loopback previews are supported.')
    if args.firefox_webgpu and args.browser != 'firefox':
        parser.error('--firefox-webgpu requires --browser firefox.')
    if args.hide_tab and not (args.browser == 'chromium' and args.headed and args.executable):
        parser.error('--hide-tab requires --browser chromium --headed --executable /path/to/chromium.')
    if args.profile_dir:
        args.profile_dir.mkdir(parents=True, exist_ok=True)
        if any(args.profile_dir.iterdir()):
            parser.error('--profile-dir must be empty; never use your personal profile.')
    report = {'browser': args.browser, 'flags': args.flag, 'answers': [], 'passed': False}
    firefox_prefs = {'dom.webgpu.enabled': True} if args.firefox_webgpu else {}
    if args.browser == 'firefox':
        report['firefox_user_prefs'] = firefox_prefs
    # Use a fresh disk-backed profile. Incognito quotas are not representative for a 2 GB artifact.
    profile_dir = nullcontext(str(args.profile_dir.resolve())) if args.profile_dir else TemporaryDirectory(prefix='molu-ai-')
    with profile_dir as profile, sync_playwright() as pw, (
        native_chromium(pw, profile, args.executable, args.flag) if args.hide_tab else
        getattr(pw, args.browser).launch_persistent_context(
            profile, executable_path=args.executable, headless=not args.headed,
            args=args.flag, viewport={'width': 1440, 'height': 1000},
            **({'firefox_user_prefs': firefox_prefs} if args.browser == 'firefox' else {}))
    ) as ctx:
        try:
            gets = []
            filenames = {filename for filename, _ in MODELS.values()}
            ctx.on('request', lambda r: gets.append(r.url) if r.method == 'GET' and urlsplit(r.url).path.rsplit('/', 1)[-1] in filenames else None)
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.set_default_timeout(30_000)
            report['browser_ua'] = page.evaluate('navigator.userAgent')
            page.goto(args.url, wait_until='domcontentloaded')
            report['cross_origin_isolated'] = page.evaluate('crossOriginIsolated')
            report['logical_cores'] = page.evaluate('navigator.hardwareConcurrency')
            report['gpu'] = page.evaluate("""async () => {
              const a = await navigator.gpu?.requestAdapter({powerPreference:'high-performance'});
              return a ? {vendor:a.info.vendor, architecture:a.info.architecture,
                description:a.info.description, fallback:a.info.isFallbackAdapter} : null;
            }""")
            page.get_by_role('button', name='설정 열기', exact=True).click()
            settings = page.get_by_role('dialog', name='MOLU 설정')
            picker = settings.locator('#ai-model')
            # The initial value precedes capability detection and can still
            # change to the CPU fallback while the picker is disabled.
            expect(picker).to_be_enabled(timeout=30_000)
            if args.firefox_webgpu:
                picker.select_option('gemma-4-E2B-it-web')
            model = picker.input_value()
            report['model'] = model
            if args.expect_model and model != args.expect_model:
                raise RuntimeError(f'Expected {args.expect_model}, but the device selected {model}')
            artifact, pinned_bytes = MODELS[model]
            start = time.monotonic()
            settings.get_by_role('button', name='모델 받기').click()
            page.wait_for_function("""() => {
              const section = document.querySelector('[aria-labelledby="ai-settings"]');
              return section && (section.textContent.includes('준비됨 ·') || section.querySelector('[role="alert"]') ||
                section.querySelector('[aria-label="알림 닫기"]'));
            }""", timeout=620_000)
            expect(settings.get_by_text('준비됨 · 이 탭에서 바로 답장해요', exact=True)).to_be_visible(timeout=1000)
            report['cold_prepare_ms'] = round((time.monotonic() - start) * 1000)
            report['committed_bytes'] = cache_bytes(page, artifact)
            assert report['committed_bytes'] == pinned_bytes, 'Incomplete cached model'
            settings.get_by_role('button', name='닫기', exact=True).click()
            open_room(page)
            report['answers'].append(generate(page, QUESTION))
            if artifact.endswith('.gguf'):
                # A warm in-memory prefix and a warm on-disk model after reload
                # are different latency cases. Record both.
                report['same_session_followup'] = generate(page, '아로나, 오늘 기분은 어때?')
            saved = rows(page)
            last = report.get('same_session_followup', report['answers'][0])
            assert saved and saved[-1]['id'] == last['id'] and saved[-1]['text'] == last['answer']
            report['cold_model_gets'] = len(gets)
            # A warm GET count of zero is only evidence if this browser observes cold Worker requests.
            if not gets:
                raise RuntimeError('No cold model GET observed; cannot verify warm-cache reuse.')
            page.reload(wait_until='domcontentloaded')
            open_room(page)
            assert rows(page) == saved, 'Transcript changed on reload'
            report['answers'].append(generate(page, FOLLOW_UP))
            report['warm_model_gets'] = len(gets) - report['cold_model_gets']
            assert report['warm_model_gets'] == 0, 'Unexpected model download on revisit'
            report['stop'] = interrupt_and_retry(page, '아로나, 별을 관찰하는 방법을 단계별로 자세히 알려 줘.')
            if args.hide_tab:
                background = ctx.new_page()
                page.bring_to_front()
                report['hide_tab'] = interrupt_and_retry(
                    page, '아로나, 맑은 밤하늘을 관찰한 하루를 여러 문장으로 묘사해 줘.', background=background)
                background.close()
            transcript = rows(page)
            assert len(gets) == report['cold_model_gets'], 'Unexpected model download on retry'
            page.get_by_role('button', name='MOLU 설정', exact=True).click()
            settings.get_by_role('button', name='모델 파일 삭제', exact=True).click()
            settings.get_by_role('group', name=re.compile('받아 둔 .*지울까요')).get_by_role('button', name='삭제').click()
            expect(settings.get_by_role('button', name='모델 받기')).to_be_visible()
            assert cache_bytes(page, artifact) == 0, 'Model deletion did not remove the artifact'
            assert rows(page) == transcript, 'Deleting the model changed the transcript'
            report['model_deletion'] = True
            report['passed'] = True
        except Exception as exc:
            report['error'] = str(exc)
            if 'page' in locals() and not page.is_closed():
                report['ui'] = page.locator('[aria-labelledby="ai-settings"], [role="alert"]').all_text_contents()
                report['observed_model_gets'] = len(gets)
                report['transcript'] = rows(page)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
