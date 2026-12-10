#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["selenium==4.50.0"]
# ///
"""Real WebKitGTK regression: a pinned model must outlive the downloading page.

Run against a local production preview, with WebKitWebDriver on PATH and a
working display (or xvfb-run). The disposable automation session is intentional:
WebKit's ephemeral Cache Storage empties on reload even when disk profiles work.
"""
import argparse
from urllib.parse import urlsplit

from selenium import webdriver

MODEL = 'qwen2.5-0.5b-instruct-q4_0'
SIZE = 428_730_208


def call(browser, action, **payload):
    result = browser.execute_async_script('''
      const [request, done] = arguments;
      const worker = new Worker('/local-ai-worker.bundle.js?protocol=3');
      worker.onmessage = ({data}) => {
        if (data.done) { worker.terminate(); done(data); }
      };
      worker.onerror = e => { worker.terminate(); done({error: e.message}); };
      worker.postMessage(request);
    ''', {'id': 1, 'action': action, **payload})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    args = parser.parse_args()
    if urlsplit(args.url).hostname not in ('localhost', '127.0.0.1', '::1'):
        parser.error('Only loopback previews are supported.')
    with webdriver.WebKitGTK() as browser:
        browser.set_script_timeout(620)
        browser.get(args.url)
        cold = call(browser, 'download', modelId=MODEL)
        assert 'error' not in cold, cold
        browser.refresh()
        snapshot = call(browser, 'cache')
        assert snapshot['result']['bytes'][MODEL] == SIZE, snapshot
        warm = call(browser, 'load', mode='cache-only', modelId=MODEL)
        assert 'loadMs' in warm.get('result', {}), warm
        deleted = call(browser, 'delete', modelId=MODEL)
        assert deleted['result']['counts'][MODEL] == 0, deleted
        browser.refresh()
        missing = call(browser, 'load', mode='cache-only', modelId=MODEL)
        assert missing['error']['code'] == 'model_not_cached', missing
        print('PASS: pinned Qwen loaded after reload, absent after explicit deletion')


if __name__ == '__main__':
    main()
