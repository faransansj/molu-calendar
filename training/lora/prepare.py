#!/usr/bin/env python3
"""Offline pilot export from small, traceable game-table snapshots.

Game-sourced replies are never invented. The only authored replies are the opt-in
`--refusals` file, tagged `source: synthetic` so they are never mistaken for game text.
"""
import argparse
from collections import defaultdict
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'tools' / 'vendor'))
from select_examples import BROKEN, SENTENCE_END, clean
from vendor_story_lines import ALIAS, VARIANT, lines_in

PILOTS = {'Yuuka': (13010, '유우카'), 'CH0069': (10122, '미카'), 'Aris': (10015, '아리스')}
FIELDS = ('MessageGroupId', 'Id', 'CharacterId', 'MessageCondition', 'ConditionValue',
          'PreConditionGroupId', 'PreConditionFavorScheduleId', 'FavorScheduleId',
          'NextGroupId', 'MessageType', 'MessageKR')
SOURCE_URL = 'https://github.com/feilongproject/ba-data/blob/JP/DB/AcademyMessangerExcelTable.json'
STORY_REVISION = '0931751dfbf19c9523c6da09fe44baccb52fde04'
STORY_URL = f'https://github.com/feilongproject/ba-data/blob/{STORY_REVISION}/DB/ScenarioScriptExcelTable.json'
# `[s1] "말"` is a selectable teacher line, `[ns] "말"` a fixed one. Unquoted actions and
# (inner thoughts) are not heard by the student, so they never become a user turn.
TEACHER = re.compile(r'\[n?s(\d*)\]\s*"([^"\n]+)"')
CHOICE = re.compile(r'\[n?s\d*\]')
DIRECTIVE = re.compile(r'^(?:#|$)')
POLITE = re.compile(r'(?:요|니다|니까|세요|시죠|죠)[.!?…~]*(?:\s|$)')
STORY_MAX_CHARS = 200
STORY_MAX_SENTENCES = 4
STORY_LOOKAHEAD = 12


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def speaker(name):
    """`통신유우카`, `유우카 스탠딩` and masked aliases are the same student; `아리스NF` is not."""
    name = ALIAS.get(name.strip(), name.strip())
    return VARIANT.sub('', name.removeprefix('통신')).strip()


def story_snapshot(table, profiles):
    """Whole scenes in table order, only where a pilot answers a spoken teacher line."""
    rows = json.loads(table.read_text())['DataList']
    names = sorted({p['PersonalNameKr'] for p in json.loads(profiles.read_text())['DataList'] if p['PersonalNameKr']})
    scenes = defaultdict(list)
    for index, row in enumerate(rows):
        scenes[row['GroupId']].append({'index': index, 'SelectionGroup': row['SelectionGroup'], 'ScriptKr': row['ScriptKr']})
    characters = {key: {'name': name, 'scenes': {}} for key, (_, name) in PILOTS.items()}
    for group, items in sorted(scenes.items()):
        answering = set()
        for position, item in enumerate(items):
            if TEACHER.search(item['ScriptKr']):
                for later in items[position + 1:position + 1 + STORY_LOOKAHEAD]:
                    answering.update(speaker(who) for who, _ in lines_in(later['ScriptKr']))
        # Pure stage directives (#wait, #all;hide, emotes) never change extraction; keep the rest.
        kept = [item for item in items if next(story_events([item]), None)]
        for key, (_, name) in PILOTS.items():
            if name in answering:
                characters[key]['scenes'][str(group)] = kept
    return {
        'version': 1, 'source': STORY_URL, 'table_sha256': digest(table), 'profiles_sha256': digest(profiles),
        'student_names': names, 'characters': characters,
        'notice': 'JP branch Korean story scenes; fan research snapshot, not an official training license.',
    }


def story_events(items):
    """(kind, value, branch, index): teacher lines, one speaker line, or a narration/screen-text break."""
    for item in items:
        script, branch, index = item['ScriptKr'], item['SelectionGroup'], item['index']
        if CHOICE.search(script):
            yield 'teacher', {int(n or 0): text.strip() for n, text in TEACHER.findall(script)}, branch, index
        elif spoken := lines_in(script):
            for who, text in spoken:
                yield 'line', (speaker(who), text), branch, index
        elif not DIRECTIVE.match(script) or script.startswith(('#na;', '#st;', '#stm;')):
            yield 'break', None, branch, index


def story_reject(text, card, others):
    if BROKEN.search(text) or '<|' in text or not re.search('[가-힣]', text):
        return 'broken_or_non_korean'
    if len(text) > STORY_MAX_CHARS or len(SENTENCE_END.findall(text)) > STORY_MAX_SENTENCES:
        return 'longer_than_momotalk_rule'
    if card['register'] == '존댓말' and not POLITE.search(text):
        return 'not_polite_to_teacher'
    if any(re.search(rf'(?:^|[.!?…]\s*){re.escape(name)}(?:\s*(?:쨩|짱|선배|씨|양))?\s*[,.!?…]', text) for name in others):
        return 'addresses_another_student'
    return None


def extract_story(key, scenes, card, names):
    """Teacher line → the pilot's immediate answer in the same branch, plus her line just before it.

    The answer is every consecutive line she says on that branch (branch rows, then shared rows),
    ending at another speaker, narration or the next teacher line. Text is never trimmed.
    """
    name = PILOTS[key][1]
    others = [n for n in names if n != name and len(n) >= 2]
    samples, rejected = [], []
    for group, items in sorted(scenes.items(), key=lambda item: int(item[0])):
        events = list(story_events(items))
        for position, (kind, choices, _, teacher_index) in enumerate(events):
            if kind != 'teacher':
                continue
            before = events[position - 1] if position else None
            context = ([{'role': 'assistant', 'content': before[1][1]}], [[before[3]]]) \
                if before and before[0] == 'line' and before[1][0] == name and before[2] == 0 else ([], [])
            for choice, teacher in sorted(choices.items()):
                reply, rows = [], []
                for later_kind, value, branch, index in events[position + 1:]:
                    if later_kind == 'line' and branch not in (0, choice):
                        continue  # another choice's branch
                    if later_kind != 'line' or value[0] != name:
                        break
                    reply.append(value[1])
                    rows.append(index)
                if not reply:
                    continue
                text = ' '.join(reply)
                sample_id = f'{key}:story:{group}:{teacher_index}:{choice}'
                if reason := story_reject(text, card, others):
                    rejected.append({'id': sample_id, 'reason': reason})
                    continue
                samples.append({
                    'id': sample_id, 'character': key, 'episode': f'{key}:story:{group}', 'segment': int(group),
                    'source': 'story',
                    'messages': [*deepcopy(context[0]), {'role': 'user', 'content': teacher},
                                 {'role': 'assistant', 'content': text}],
                    'source_message_ids': [*deepcopy(context[1]), [teacher_index], rows], 'choices': [choice],
                })
    return samples, rejected


def unique_replies(samples):
    """Branch enumeration repeats one reply under different choices; keep its first sample only."""
    seen, kept = set(), []
    for sample in samples:
        reply = sample['messages'][-1]['content']
        if reply not in seen:
            seen.add(reply)
            kept.append(sample)
    return kept


def story_rank(sample, others):
    """Least scene-bound first: no other student named, no preceding line, fewer and shorter sentences."""
    text = sample['messages'][-1]['content']
    return (sum(name in text for name in others), len(sample['messages']) > 2,
            len(SENTENCE_END.findall(text)), len(text), sample['id'])


def cap_story(story, limit, others):
    """Keep the `limit` least scene-bound answers, in their original table order."""
    chosen = {s['id'] for s in sorted(story, key=lambda s: story_rank(s, others))[:limit]}
    return [s for s in story if s['id'] in chosen]


def synthetic_samples(key, entries):
    return [{'id': f'{key}:synthetic:{index}', 'character': key, 'episode': f'{key}:synthetic', 'segment': 0,
             'source': 'synthetic', 'messages': [{'role': 'user', 'content': entry['prompt']},
                                                 {'role': 'assistant', 'content': entry['reply']}],
             'source_message_ids': [[], []], 'choices': []} for index, entry in enumerate(entries)]


def dump(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def snapshot(table, profiles):
    """Explicit IDs, not 'the variant with the most lines'. Keep raw Korean + graph fields."""
    by_id = {p['CharacterId']: p for p in json.loads(profiles.read_text())['DataList']}
    rows = json.loads(table.read_text())['DataList']
    characters = {}
    for key, (cid, name) in PILOTS.items():
        if by_id[cid]['PersonalNameKr'] != name:
            raise ValueError(f'{key}: profile ID/name mismatch')
        mine = [{field: row[field] for field in FIELDS} for row in rows if row['CharacterId'] == cid]
        if not mine:
            raise ValueError(f'{key}: no source rows')
        characters[key] = {'character_id': cid, 'name': name, 'rows': mine}
    return {
        'version': 1, 'source': SOURCE_URL, 'table_sha256': digest(table),
        'profiles_sha256': digest(profiles), 'characters': characters,
        'notice': 'JP branch Korean fields; fan research snapshot, not an official training license.',
    }


def extract(key, rows, branch_cap=64):
    """Enumerate real choice branches: one choice per Answer group per path, following that choice's actual edge.

    FavorRankUp starts an episode. FavorScheduleId / PreConditionFavorScheduleId
    split pre/post-story segments, but both stay in the SAME episode split.
    Never synthesize missing story dialogue or list alternative choices in one history:
    every path carries exactly one real choice per Answer group, and reaching the same
    assistant line through different choices yields separate samples (distinct IDs).
    """
    groups = defaultdict(list)
    ids = set()
    for row in rows:
        if row['Id'] in ids:
            raise ValueError(f'{key}: duplicate source ID {row["Id"]}')
        ids.add(row['Id'])
        groups[row['MessageGroupId']].append(row)
    for group in groups.values():
        group.sort(key=lambda row: row['Id'])
    roots = sorted(g for g, items in groups.items() if any(r['MessageCondition'] == 'FavorRankUp' for r in items))
    if not roots:
        raise ValueError(f'{key}: no episode boundaries')
    samples, rejected, seen, capped = [], [], set(), []
    for root in roots:
        expansions = 0
        # Each stack entry owns one path through the current story segment.
        stack = [(root, [], [], root, frozenset())]
        while stack:
            cursor, history, row_ids, segment, visited = stack.pop()
            if cursor in visited:
                raise ValueError(f'{key}: cycle at {cursor}')
            if cursor not in groups:
                raise ValueError(f'{key}: missing group {cursor}')
            if cursor != root and cursor in roots:
                emit(root, key, samples, rejected, seen, history, row_ids, segment)
                continue
            visited = visited | {cursor}
            items = groups[cursor]
            if any(r['PreConditionFavorScheduleId'] for r in items):
                emit(root, key, samples, rejected, seen, history, row_ids, segment)
                history, row_ids, segment = [], [], cursor
            conditions = {r['MessageCondition'] for r in items}
            if conditions == {'Answer'}:
                expansions += 1
                if expansions > branch_cap:
                    capped.append(cursor)
                    continue
                for item in items:
                    if item['MessageType'] != 'Text' or not clean(item['MessageKR']):
                        raise ValueError(f'{key}: non-text/empty answer {item["Id"]}')
                    branch_history = deepcopy(history) + [{'role': 'user', 'content': clean(item['MessageKR'])}]
                    branch_rows = deepcopy(row_ids) + [[item['Id']]]
                    if item['NextGroupId']:
                        stack.append((item['NextGroupId'], branch_history, branch_rows, segment, visited))
                    else:
                        emit(root, key, samples, rejected, seen, branch_history, branch_rows, segment)
                continue
            if conditions <= {'FavorRankUp', 'None', 'Feedback'}:
                role = 'assistant'
            else:
                raise ValueError(f'{key}: unsupported group {cursor}: {conditions}')
            if any(r['MessageType'] != 'Text' or not clean(r['MessageKR']) for r in items):
                raise ValueError(f'{key}: non-text/empty group {cursor}; needs manual review')
            text = clean(' '.join(r['MessageKR'] for r in items))
            source_ids = [r['Id'] for r in items]
            if history and history[-1]['role'] == role:
                if role == 'user':
                    raise ValueError(f'{key}: consecutive Answer groups at {cursor}')
                history[-1]['content'] += ' ' + text
                row_ids[-1].extend(source_ids)
            else:
                history.append({'role': role, 'content': text})
                row_ids.append(source_ids)
            next_ids = {r['NextGroupId'] for r in items}
            if len(next_ids) != 1:
                raise ValueError(f'{key}: ambiguous continuation {cursor}')
            cursor = next_ids.pop()
            if not cursor:
                emit(root, key, samples, rejected, seen, history, row_ids, segment)
                continue
            if any(r['FavorScheduleId'] for r in items):
                emit(root, key, samples, rejected, seen, history, row_ids, segment)
                history, row_ids, segment = [], [], cursor
            stack.append((cursor, history, row_ids, segment, visited))
    return samples, rejected, capped


def emit(root, key, samples, rejected, seen, history, row_ids, segment):
    """Emit every complete user→assistant prefix of one path. Content-identical paths are kept once."""
    for index in range(1, len(history)):
        if history[index]['role'] != 'assistant' or history[index - 1]['role'] != 'user':
            continue
        messages = deepcopy(history[:index + 1])
        signature = '\n'.join(f'{message["role"]}:{message["content"]}' for message in messages)
        if signature in seen:
            continue
        seen.add(signature)
        sources = deepcopy(row_ids[:index + 1])
        choices = [ids[0] for msg, ids in zip(messages, sources, strict=True) if msg['role'] == 'user']
        path_tag = hashlib.sha256(','.join(str(choice) for choice in choices).encode()).hexdigest()[:8] if choices else '0'
        sample_id = f'{key}:{root}:{row_ids[index][-1]}:{path_tag}'
        if any(BROKEN.search(message['content']) or '<|' in message['content'] for message in messages):
            rejected.append({'id': sample_id, 'reason': 'broken_jamo_or_special_token'})
            continue
        samples.append({
            'id': sample_id, 'character': key, 'episode': f'{key}:{root}',
            'segment': segment, 'source': 'momotalk', 'messages': messages,
            'source_message_ids': sources, 'choices': choices,
        })


def split_episodes(samples, seed=42):
    groups = defaultdict(list)
    for sample in samples:
        groups[sample['episode']].append(sample)
    if len(groups) < 3:
        raise ValueError('Need at least three usable episodes for a pilot split')
    held = min(groups, key=lambda key: hashlib.sha256(f'{seed}:{key}'.encode()).hexdigest())
    evaluation = groups[held]
    targets = {s['messages'][-1]['content'] for s in evaluation}
    train = [s for s in samples if s['episode'] != held
             and not any(m['role'] == 'assistant' and m['content'] in targets for m in s['messages'])]
    if not train or not evaluation:
        raise ValueError('Empty split after duplicate filtering')
    return train, evaluation


def prepare(source, story, output, cards, story_ratio=None, refusals=None):
    """MomoTalk episodes alone decide the held-out split, so evaluation stays the target domain.

    Story answers and opt-in synthetic refusals only extend training, never repeat a held-out
    reply, and never repeat a reply already in training. `story_ratio` caps story samples at
    that multiple of the deduplicated MomoTalk training count.
    """
    output.mkdir(parents=True, exist_ok=True)
    manifest = {'version': 3, 'source': source['source'], 'table_sha256': source['table_sha256'],
                'story_source': story['source'], 'story_table_sha256': story['table_sha256'],
                'persona_sha256': cards['persona_sha256'], 'seed': 42,
                'options': {'story_ratio': story_ratio,
                            'refusals_sha256': refusals['sha256'] if refusals else None},
                'characters': {}, 'files': {}}
    probes = {p['prompt'] for p in json.loads((HERE / 'probes.json').read_text(encoding='utf-8'))}
    dump(output / 'cards.json', cards)
    manifest['files']['cards.json'] = digest(output / 'cards.json')
    for key, (cid, name) in PILOTS.items():
        entry = source['characters'][key]
        if entry['character_id'] != cid or entry['name'] != name or any(r['CharacterId'] != cid for r in entry['rows']):
            raise ValueError(f'{key}: source character mismatch')
        if story['characters'][key]['name'] != name:
            raise ValueError(f'{key}: story character mismatch')
        samples, rejected, capped = extract(key, entry['rows'])
        momotalk, evaluation = split_episodes(samples)
        scenes, story_rejected = extract_story(key, story['characters'][key]['scenes'], cards['cards'][key],
                                               story['student_names'])
        targets = {s['messages'][-1]['content'] for s in evaluation}
        story_train = [s for s in scenes
                       if not any(m['role'] == 'assistant' and m['content'] in targets for m in s['messages'])]
        synthetic = synthetic_samples(key, refusals['characters'].get(key, [])) if refusals else []
        if leaked := [s['id'] for s in synthetic if s['messages'][0]['content'] in probes
                      or s['messages'][-1]['content'] in targets]:
            raise ValueError(f'{key}: synthetic samples repeat a probe or held-out reply: {leaked}')
        before = len(momotalk) + len(story_train)
        momotalk = unique_replies(momotalk)
        known = {s['messages'][-1]['content'] for s in momotalk}
        story_train = [s for s in unique_replies(story_train) if s['messages'][-1]['content'] not in known]
        duplicate_replies = before - len(momotalk) - len(story_train)
        story_available = len(story_train)
        if story_ratio is not None:
            others = [n for n in story['student_names'] if n != name and len(n) >= 2]
            story_train = cap_story(story_train, int(story_ratio * len(momotalk)), others)
        train = momotalk + story_train + synthetic
        for label, records in [('train', train), ('eval', evaluation)]:
            filename = f'{key}.{label}.jsonl'
            (output / filename).write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in records), encoding='utf-8')
            manifest['files'][filename] = digest(output / filename)
        manifest['characters'][key] = {
            'name': name, 'character_id': cid, 'train': len(train), 'eval': len(evaluation),
            'momotalk_train': len(momotalk), 'story_train': len(story_train), 'story_available': story_available,
            'synthetic_train': len(synthetic),
            'train_episodes': sorted({s['episode'] for s in train}),
            'eval_episodes': sorted({s['episode'] for s in evaluation}),
            'rejected': rejected, 'story_rejected': story_rejected,
            'eval_overlap_filtered': len(samples) - len(evaluation) - before + len(scenes),
            'duplicate_reply_filtered': duplicate_replies,
            'branch_cap_hit': capped,
        }
    dump(output / 'manifest.json', manifest)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=HERE / 'data')
    parser.add_argument('--source-table', type=Path, help='Optional full AcademyMessangerExcelTable.json to refresh snapshot')
    parser.add_argument('--story-table', type=Path,
                        help=f'Optional ScenarioScriptExcelTable.json at {STORY_REVISION} to refresh story_source.json')
    parser.add_argument('--profile-table', type=Path, help='Required with --source-table or --story-table')
    parser.add_argument('--story-ratio', type=float,
                        help='Cap story samples at this multiple of deduplicated MomoTalk training samples')
    parser.add_argument('--refusals', type=Path,
                        help='Opt-in authored refusal samples (JSON); tagged source=synthetic')
    args = parser.parse_args()
    if bool(args.source_table or args.story_table) != bool(args.profile_table):
        parser.error('--profile-table is required with, and only with, --source-table or --story-table')
    if args.story_ratio is not None and args.story_ratio < 0:
        parser.error('--story-ratio must be >= 0')
    source_path, story_path = HERE / 'source.json', HERE / 'story_source.json'
    if args.source_table:
        dump(source_path, snapshot(args.source_table, args.profile_table))
    if args.story_table:
        dump(story_path, story_snapshot(args.story_table, args.profile_table))
    source = json.loads(source_path.read_text(encoding='utf-8'))
    story = json.loads(story_path.read_text(encoding='utf-8'))
    cards = json.loads(subprocess.check_output(['node', str(HERE / 'export_cards.ts'), *PILOTS], text=True))
    refusals = None
    if args.refusals:
        refusals = {**json.loads(args.refusals.read_text(encoding='utf-8')), 'sha256': digest(args.refusals)}
    manifest = prepare(source, story, args.output, cards, args.story_ratio, refusals)
    for key, info in manifest['characters'].items():
        print(f'{key}: train={info["train"]} (momotalk {info["momotalk_train"]} + story {info["story_train"]}'
              f'/{info["story_available"]} + synthetic {info["synthetic_train"]}), eval={info["eval"]}, '
              f'duplicate replies={info["duplicate_reply_filtered"]}, '
              f'rejected={len(info["rejected"])}+{len(info["story_rejected"])}')
    print(f'Prepared: {args.output}')


if __name__ == '__main__':
    main()
