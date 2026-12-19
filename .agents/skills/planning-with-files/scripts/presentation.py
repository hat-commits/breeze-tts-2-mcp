#!/usr/bin/env python3
"""Read-only, bounded briefing for a single planning-with-files plan (Python 3)."""
from __future__ import annotations

import argparse
import datetime as dt
import hmac
import hashlib
import json
import itertools
import io
import zipfile
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

MAX_FILE = 256 * 1024
MAX_ARTIFACTS = 40
CORE = ('task_plan.md', 'progress.md', 'findings.md')
RESOLVER = Path(__file__).with_name('resolve-plan-dir.sh')


def resolve(project: Path) -> Path:
    pin = os.environ.get('PWF_PLAN_ROOT', '')
    if pin:
        p = Path(pin)
        if not p.is_absolute() or not p.is_dir():
            raise ValueError('PWF_PLAN_ROOT must be an absolute existing directory.')
        project = p.resolve()
    else:
        project = project.resolve()
    def run(*args):
        result = subprocess.run(['sh', str(RESOLVER), *args], cwd=project,
                                text=True, capture_output=True, timeout=10, check=True)
        return result.stdout.strip()
    selected = run()
    if selected:
        plan = Path(selected).resolve()
        if not plan.is_relative_to(project):
            raise ValueError('Selected plan is outside the project.')
        return plan
    if os.environ.get('PLAN_ID'):
        raise ValueError('PLAN_ID did not resolve; no other plan was selected.')
    if run('--check-ambiguity') == 'PWF_PLAN_AMBIGUOUS_V1':
        raise ValueError('Multiple plans found. Set PLAN_ID to the intended plan.')
    return project


def read_file(directory: Path, name: str, dir_fd: int | None = None, *, include_bytes: bool = False) -> dict:
    result = {'name': name, 'state': 'missing', 'text': '', 'modified': None}
    try:
        # No path supplied by the browser reaches this function. Disallow links and
        # non-regular files, and use O_NOFOLLOW where available to close link races.
        path = directory / name
        if dir_fd is None and path.is_symlink():
            result['state'] = 'excluded (symbolic link)'
            return result
        if dir_fd is not None and stat.S_ISLNK(os.stat(name, dir_fd=dir_fd, follow_symlinks=False).st_mode):
            result['state'] = 'excluded (symbolic link)'
            return result
        fd = os.open(name if dir_fd is not None else path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0), dir_fd=dir_fd)
        with os.fdopen(fd, 'rb') as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode):
                result['state'] = 'excluded (not a regular file)'
                return result
            if st.st_size > MAX_FILE:
                result['state'] = 'excluded (over 256 KiB)'
                return result
            data = f.read(MAX_FILE + 1)
            if len(data) > MAX_FILE:
                result['state'] = 'excluded (over 256 KiB)'
                return result
            result.update(state='readable', text=data.decode('utf-8-sig'),
                          modified=dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc).isoformat())
            if include_bytes:
                result['bytes'] = data
    except FileNotFoundError:
        pass
    except (OSError, UnicodeError):
        result['state'] = 'unreadable or excluded'
    return result


def extract_plan(text: str) -> dict:
    """Conservative English-native overview; original document remains available."""
    # Strip comments and fenced code before interpreting headings or status.
    text = re.sub(r'<!--.*?-->', lambda m: re.sub(r'[^\n]', ' ', m.group()), text, flags=re.S)
    lines = []
    positions = []
    fence = None
    for line_no, line in enumerate(text.splitlines()):
        m = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
        if m:
            marker = m.group(1)
            if fence is None:
                fence = (marker[0], len(marker))
            elif marker[0] == fence[0] and len(marker) >= fence[1]:
                fence = None
            continue
        if fence is None:
            lines.append(line)
            positions.append(line_no)
    sections = {}
    section_positions = {}
    current = None
    phases = []
    phase = None
    for line_no, line in zip(positions, lines):
        h2 = re.match(r'^##\s+(.+?)\s*$', line)
        if h2:
            current = h2.group(1).strip().lower()
            sections.setdefault(current, [])
            section_positions.setdefault(current, []).append(line_no)
            phase = None
            continue
        if current is not None:
            sections[current].append(line)
        heading = re.match(r'^###\s+Phase\s+\d+\s*[:：]\s*(.+?)\s*$', line, re.I)
        if heading:
            phase = {'name': heading.group(1), 'statuses': [], 'open': False, 'source_line': line_no}
            phases.append(phase)
        elif re.match(r'^#{1,3}\s', line):
            phase = None
        if phase:
            status = re.match(r'^\s*(?:-\s+)?\*\*Status:\*\*\s*(\S+)', line, re.I)
            if status:
                phase['statuses'].append(status.group(1).lower())
            if re.match(r'^\s*[-*+]\s+\[ \]', line):
                phase['open'] = True
    for p in phases:
        states = p.pop('statuses')
        state = states[0] if len(states) == 1 and states[0] in ('pending', 'in_progress', 'complete') else 'unknown'
        p['recorded_status'] = state
        p['status'] = 'in_progress' if state == 'complete' and p['open'] else state
    def section(name):
        return '\n'.join(sections.get(name, [])).strip()
    title = next((m.group(1).strip() for line in lines
                  if (m := re.match(r'^#\s+(?:Task Plan:\s*)?(.+?)\s*$', line, re.I))), '')
    anchors = {name: values[0] for name, values in section_positions.items() if len(values) == 1}
    return {'title': title, 'goal': section('goal'), 'next': section('next step'),
            'current': section('current phase'), 'phases': phases, 'section_lines': anchors}


def progress_timeline(text: str) -> dict:
    """Summarize recognized journal entries in file order, never infer dates."""
    # Retain line offsets so timeline links point back to the exact source.
    text = re.sub(r'<!--.*?-->', lambda m: re.sub(r'[^\n]', ' ', m.group()), text, flags=re.S)
    groups = []
    session = None
    group = None
    fence = None
    actions = False
    session_notes_allowed = False
    omitted = False
    for line_no, line in enumerate(text.split('\n')):
        mark = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
        if mark:
            value = mark.group(1)
            if fence is None:
                fence = (value[0], len(value))
            elif value[0] == fence[0] and len(value) >= fence[1]:
                fence = None
            continue
        if fence is not None:
            continue
        session_heading = re.match(r'^##\s+(Session(?:\s*:.*|\s+.*)?|Planning session)\s*$', line, re.I)
        if session_heading:
            session = session_heading.group(1).strip()[:300]
            session_notes_allowed = session.lower() != 'planning session'
            group = None
            actions = False
            continue
        if re.match(r'^##\s+', line):
            session = None
            session_notes_allowed = False
            group = None
            actions = False
            continue
        if session and re.match(r'^###\s+Actions Taken\s*$', line, re.I):
            actions = True
            group = None
            continue
        phase = re.match(r'^###\s+(Phase\s+\d+\b.*?)\s*$', line, re.I)
        if phase:
            actions = False
            if len(groups) >= 100:
                omitted = True
                group = None
            else:
                group = {'session': session or 'Session not recorded', 'phase': phase.group(1)[:300],
                         'entries': [], 'truncated': False, 'source_line': line_no}
                groups.append(group)
            continue
        if re.match(r'^#{1,3}\s+', line):
            group = None
            actions = False
            continue
        entry = re.match(r'^\s*[-*+]\s+(.+?)\s*$', line)
        if entry and actions:
            # Each top-level action is a separate event; nested bullets stay
            # with it. The source order is not a timestamp or completion claim.
            if re.match(r'^[-*+]\s+', line):
                if len(groups) >= 100:
                    omitted = True
                    group = None
                    continue
                group = {'session': session, 'phase': 'Recorded action', 'entries': [],
                         'truncated': False, 'source_line': line_no}
                groups.append(group)
            elif group is None:
                continue
        elif entry and (group is not None or (session is not None and session_notes_allowed)):
            if group is None:
                if len(groups) >= 100:
                    omitted = True
                    continue
                group = {'session': session, 'phase': 'Session notes', 'entries': [],
                         'truncated': False, 'source_line': line_no}
                groups.append(group)
        else:
            continue
        value = entry.group(1)
        if len(group['entries']) < 8:
            group['entries'].append(value[:300])
            if len(value) > 300:
                group['truncated'] = True
        else:
            group['truncated'] = True
    # Plain Actions Taken logs have file order but no per-entry date or phase;
    # render them as a compact activity list rather than a time-shaped timeline.
    mode = 'actions' if groups and all(g['phase'] == 'Recorded action' for g in groups) else 'timeline'
    return {'groups': groups, 'omitted': omitted, 'mode': mode}


DOC_VIEWS = {'task_plan.md': 'Plan', 'progress.md': 'Progress', 'findings.md': 'Findings'}


def reference_index(documents: list) -> dict:
    """Index unique, literal headings and filenames in the three core documents.

    Fenced examples and HTML comments cannot define destinations. Ambiguous
    titles are omitted separately for each source document. This is a literal
    navigation aid, not an interpretation of the documents' meaning.
    """
    candidates = []
    for doc in documents[:3]:
        if doc['state'] != 'readable':
            continue
        view = DOC_VIEWS[doc['name']]
        prefix = view.lower()
        candidates.append((doc['name'], view, f'pwf-{prefix}-top', doc['name']))
        text = re.sub(r'<!--.*?-->', lambda m: re.sub(r'[^\n]', ' ', m.group()), doc['text'], flags=re.S)
        fence = None
        count = 0
        for line_no, line in enumerate(text.split('\n')):
            marker = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
            if marker:
                value = marker.group(1)
                if fence is None:
                    fence = (value[0], len(value))
                elif value[0] == fence[0] and len(value) >= fence[1]:
                    fence = None
                continue
            if fence:
                continue
            heading = re.match(r'^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$', line)
            if not heading:
                continue
            title = heading.group(1).strip()
            # Ignore generic, very short, markup-bearing or oversized labels.
            if not 8 <= len(title) <= 120 or re.search(r'[`<>\[\]*_]', title):
                continue
            if title.lower() in {'overview', 'summary', 'introduction', 'conclusion', 'session notes'}:
                continue
            if count >= 200:
                break
            count += 1
            anchor = f'pwf-{prefix}-line-{line_no}'
            candidates.append((doc['name'], view, anchor, title))
            phase = re.match(r'^(Phase\s+\d+)(?=\s*[:：]|\s*$)', title, re.I)
            if phase:
                candidates.append((doc['name'], view, anchor, phase.group(1)))
    result = {}
    for source in ('progress.md', 'findings.md'):
        matches = {}
        for filename, view, anchor, label in candidates:
            if filename == source:
                continue
            matches.setdefault(label.lower(), []).append((view, anchor, label))
        refs = []
        for entries in matches.values():
            unique = {(view, anchor) for view, anchor, _ in entries}
            if len(unique) == 1:
                view, anchor, label = entries[0]
                refs.append({'label': label, 'view': view, 'anchor': anchor})
        result[source] = sorted(refs, key=lambda r: (-len(r['label']), r['label'].lower()))
    return result


def agent_reference_index(link_file: dict, documents: list) -> tuple:
    """Validate an agent-authored link map against exact current source lines."""
    if link_file['state'] == 'missing':
        return {}, []
    if link_file['state'] != 'readable':
        return {}, ['Agent link map is unreadable or excluded.']
    try:
        payload = json.loads(link_file['text'])
        if not isinstance(payload, dict) or payload.get('version') != 1 or not isinstance(payload.get('links'), list):
            raise ValueError('invalid envelope')
        links = payload['links']
        if len(links) > 100:
            raise ValueError('too many links')
    except (ValueError, TypeError, RecursionError):
        return {}, ['Agent link map is invalid; no suggested links were loaded.']
    docs = {d['name']: d for d in documents[:3] if d['state'] == 'readable'}
    lines_by_doc = {name: doc['text'].split('\n') for name, doc in docs.items()}
    visible = {}
    for name, doc in docs.items():
        masked = re.sub(r'<!--.*?-->', lambda m: re.sub(r'[^\n]', ' ', m.group()), doc['text'], flags=re.S)
        lines = masked.split('\n')
        fence = None
        valid = set()
        for n, line in enumerate(lines):
            marker = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
            if marker:
                value = marker.group(1)
                if fence is None:
                    fence = (value[0], len(value))
                elif value[0] == fence[0] and len(value) >= fence[1]:
                    fence = None
            elif fence is None and line == lines_by_doc[name][n]:
                valid.add(n)
        visible[name] = valid
    result = {}
    occupied = {}
    invalid = 0
    for entry in links:
        try:
            if not isinstance(entry, dict):
                raise ValueError()
            source, target = entry['source_file'], entry['target_file']
            sn, tn = entry['source_line'], entry['target_line']
            if source not in ('progress.md', 'findings.md') or target not in CORE or target == source:
                raise ValueError()
            if source not in docs or target not in docs or type(sn) is not int or type(tn) is not int or sn < 1 or tn < 1:
                raise ValueError()
            source_line, heading = lines_by_doc[source][sn-1], lines_by_doc[target][tn-1]
            quote = entry['text']
            if (sn-1 not in visible[source] or tn-1 not in visible[target]
                    or source_line != entry['source_line_text'] or heading != entry['target_heading']
                    or not re.match(r'^ {0,3}#{1,6}\s+\S', heading)
                    or re.match(r'^ {0,3}#{1,6}\s+', source_line)
                    or not isinstance(quote, str) or not 3 <= len(quote) <= 200
                    or quote.strip() != quote or any(c in quote for c in '`*[]<>')
                    or source_line.count(quote) != 1):
                raise ValueError()
            start = source_line.index(quote)
            end = start + len(quote)
            # Do not replace existing Markdown links, inline code or bare URLs.
            protected = r'\[[^\]]*\]\([^)]*\)|`[^`]*`|https?://\S+'
            if any(start < m.end() and end > m.start() for m in re.finditer(protected, source_line)):
                raise ValueError()
            key = (source, sn)
            if any(start < b and end > a for a, b in occupied.get(key, [])):
                raise ValueError()
            occupied.setdefault(key, []).append((start, end))
            view = DOC_VIEWS[target]
            result.setdefault(source, {}).setdefault(str(sn-1), []).append({
                'label': quote, 'view': view, 'anchor': f'pwf-{view.lower()}-line-{tn-1}',
                'kind': 'agent'})
        except (KeyError, TypeError, IndexError, ValueError):
            invalid += 1
    warnings = [f'{invalid} suggested link(s) were invalid or stale and were omitted.'] if invalid else []
    return result, warnings


def agent_summaries(summary_file: dict, documents: list, timeline: dict | None) -> dict:
    """Validate bounded agent summaries without treating source matches as truth."""
    state = summary_file['state']
    if state == 'missing':
        return {'state': 'missing', 'items': []}
    if state != 'readable':
        return {'state': 'unreadable', 'items': []}
    try:
        payload = json.loads(summary_file['text'])
        if (not isinstance(payload, dict) or type(payload.get('version')) is not int
                or payload['version'] != 1 or not isinstance(payload.get('items'), list)
                or len(payload['items']) > 30):
            raise ValueError()
    except (ValueError, TypeError, RecursionError):
        return {'state': 'invalid', 'items': []}
    docs = {d['name']: d for d in documents[:3] if d['state'] == 'readable'}
    cached_docs = {name: (doc['text'].split('\n'), hashlib.sha256(doc['text'].encode('utf-8')).hexdigest())
                   for name, doc in docs.items()}
    valid_categories = {'observation', 'limitation', 'failure', 'hypothesis', 'decision', 'next_action', 'conflict'}
    timeline_lines = {g['source_line'] + 1 for g in (timeline or {}).get('groups', []) if isinstance(g.get('source_line'), int)}
    result = []
    for item in payload['items']:
        try:
            if not isinstance(item, dict):
                raise ValueError()
            category, placement, text, sources = item['category'], item['placement'], item['text'], item['sources']
            if (category not in valid_categories or placement not in ('overview', 'timeline')
                    or not isinstance(text, str) or not text.strip() or text != text.strip()
                    or len(text) > (120 if placement == 'timeline' else 600)
                    or not isinstance(sources, list) or not 1 <= len(sources) <= 4):
                raise ValueError()
            line = item.get('timeline_line')
            if placement == 'timeline' and (type(line) is not int or line < 1):
                raise ValueError()
            if placement == 'overview' and line is not None:
                raise ValueError()
            refs, source_states, missing, stale = [], [], False, False
            for ref in sources:
                if not isinstance(ref, dict):
                    raise ValueError()
                name, start, quote, digest = ref['file'], ref['line'], ref['text'], ref['sha256']
                if (name not in CORE or type(start) is not int or start < 1 or not isinstance(quote, str)
                        or not 1 <= len(quote) <= 4000 or len(quote.split('\n')) > 12
                        or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)):
                    raise ValueError()
                cached = cached_docs.get(name)
                ref_state = 'current'
                if not cached:
                    missing = True
                    ref_state = 'unavailable'
                else:
                    doc_lines, current_digest = cached
                    count = len(quote.split('\n'))
                    actual = '\n'.join(doc_lines[start-1:start-1+count])
                    if start > len(doc_lines) or actual != quote or current_digest != digest:
                        stale = True
                        ref_state = 'stale'
                refs.append({'file': name, 'line': start, 'text': quote})
                source_states.append({'file': name, 'line': start, 'state': ref_state})
            if category == 'conflict' and len({(r['file'], r['line'], r['text']) for r in refs}) < 2:
                raise ValueError()
            timeline_stale = False
            if placement == 'timeline':
                if not any(r['file'] == 'progress.md' and r['line'] == line for r in refs):
                    raise ValueError()
                if line not in timeline_lines:
                    stale = True
                    timeline_stale = True
            status = 'unavailable' if missing else 'stale' if stale else 'current'
            # Withhold source-derived claims and quotes if any referenced file is stale or missing.
            result.append({'state': status, 'placement': placement, 'category': category,
                           'text': text if status == 'current' else '',
                           'sources': refs if status == 'current' else [],
                           'source_states': source_states, 'timeline_stale': timeline_stale,
                           'timeline_line': line if placement == 'timeline' else None})
        except (KeyError, ValueError, TypeError, IndexError):
            result.append({'state': 'invalid', 'placement': 'overview', 'category': '', 'text': '', 'sources': []})
    return {'state': 'loaded', 'items': result}


def validate_artifacts(paths):
    if len(paths) > 10:
        raise ValueError('At most 10 explicit artifacts may be selected.')
    checked = []
    for value in paths:
        path = Path(value)
        if (path.is_absolute() or not path.parts or any(p in ('.', '..') or p.startswith('.') for p in path.parts)
                or path.suffix.lower() != '.md'):
            raise ValueError('Artifacts must be project-relative, non-hidden Markdown paths without traversal.')
        checked.append(path)
    return checked


def markdown_archive(directory: Path, root: Path) -> bytes:
    """Archive the three core files as exact bytes or fail without partial output."""
    relative = directory.relative_to(root)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        for component in relative.parts:
            next_fd = os.open(component, flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        docs = [read_file(directory, name, fd, include_bytes=True) for name in CORE]
        unavailable = [f"{d['name']}: {d['state']}" for d in docs if d['state'] != 'readable']
        if unavailable:
            raise ValueError('Cannot export all three Markdown files. ' + '; '.join(unavailable))
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            for doc in docs:
                archive.writestr(doc['name'], doc['bytes'])
        return out.getvalue()
    finally:
        os.close(fd)


def collect(directory: Path, root: Path, artifacts=()) -> dict:
    # Open every component relative to an already-open directory. A rename or
    # symlink swap cannot redirect an in-flight read to another directory.
    relative = directory.relative_to(root)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        for component in relative.parts:
            next_fd = os.open(component, flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        docs = [read_file(directory, n, fd) for n in CORE]
        warnings = []
        if directory != root:
            with os.scandir(fd) as entries:
                scanned = list(itertools.islice(entries, 1001))
            if len(scanned) > 1000:
                warnings.append('Only the first 1,000 directory entries were inspected.')
            names = sorted(e.name for e in scanned[:1000]
                           if e.name.lower().endswith('.md') and e.name not in CORE and not e.name.startswith('.'))
            if len(names) > MAX_ARTIFACTS:
                warnings.append(f'Only the first {MAX_ARTIFACTS} additional Markdown artifacts are shown.')
            docs.extend(read_file(directory, n, fd) for n in names[:MAX_ARTIFACTS])
        else:
            warnings.append('Legacy root plan: additional project Markdown is not included automatically.')
        for artifact in artifacts:
            # Explicit artifacts have their own project-root-anchored traversal.
            artifact_fd = os.open(root, flags)
            try:
                for component in artifact.parts[:-1]:
                    next_fd = os.open(component, flags, dir_fd=artifact_fd)
                    os.close(artifact_fd)
                    artifact_fd = next_fd
                item = read_file(root, artifact.name, artifact_fd)
            except OSError:
                item = {'state': 'unreadable or excluded', 'text': '', 'modified': None}
            finally:
                os.close(artifact_fd)
            item['name'] = 'project/' + artifact.as_posix()
            docs.append(item)
        timeline = progress_timeline(docs[1]['text']) if docs[1]['state'] == 'readable' else None
        summaries = agent_summaries(read_file(directory, 'presentation-summary.json', fd), docs, timeline)
        ai_links, ai_warnings = agent_reference_index(read_file(directory, 'presentation-links.json', fd), docs)
        warnings.extend(ai_warnings)
        for doc in docs:
            if doc['state'] != 'readable':
                warnings.append(f"{doc['name']}: {doc['state']}.")
        return {'generated': dt.datetime.now(dt.timezone.utc).isoformat(),
                'location': str(relative) if directory != root else '.',
                'documents': docs, 'warnings': warnings,
                'plan': extract_plan(docs[0]['text']) if docs[0]['state'] == 'readable' else None,
                'timeline': timeline, 'agent_summaries': summaries,
                'references': reference_index(docs), 'agent_references': ai_links}
    finally:
        os.close(fd)


PAGE = r'''<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Planman · Research desk</title>
<style>
:root{color-scheme:light;--ink:#24332e;--muted:#5d6c65;--paper:#f5f6f1;--line:#dce4dc;--green:#346854;--white:#fff;--link:#245b48;--button-line:#c5d5c9;--subtle:#edf0eb;--badge-bg:#edf4ee;--badge-text:#315946;--warn-bg:#fff9ee;--warn-text:#7c4b11;--warn-badge:#fff1dc;--code-bg:#f3f5f1;--focus:#b16b27}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,-apple-system,sans-serif}a{color:var(--link)}button,input{font:inherit}button{cursor:pointer}button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid var(--focus);outline-offset:3px}.shell{max-width:1200px;margin:auto;padding:0 28px}header{background:var(--white);border-bottom:1px solid var(--line)}.top{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:20px 0}.brand{font-size:14px;letter-spacing:.14em;font-weight:800;color:var(--green)}.meta{font-size:13px;color:var(--muted)}.actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.btn{border:1px solid var(--button-line);background:var(--white);color:var(--ink);border-radius:8px;padding:9px 14px;text-decoration:none}.hero{padding:42px 0 24px}.eyebrow{font-size:12px;font-weight:700;letter-spacing:.15em;color:var(--green);text-transform:uppercase}h1{font-family:Georgia,serif;font-size:clamp(30px,4vw,46px);font-weight:500;line-height:1.16;margin:9px 0}h2{font-family:Georgia,serif;font-weight:500;font-size:25px;margin:0 0 16px}h3{font-size:17px;margin:20px 0 8px}.lead{max-width:850px;color:var(--muted);margin:0}.tabs{display:flex;gap:4px;overflow-x:auto;border-bottom:1px solid var(--line);margin-bottom:26px}.tabs button{border:0;border-bottom:3px solid transparent;background:none;padding:14px 16px;color:var(--muted)}.tabs button[aria-current=page]{border-color:var(--green);color:var(--ink);font-weight:700}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.card{background:var(--white);border:1px solid var(--line);border-radius:12px;padding:24px;min-width:0}.wide{grid-column:1/-1}.label{font-size:12px;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);font-weight:700}.value{font-size:20px;margin:8px 0 0}.phase{padding:12px 0;border-top:1px solid var(--subtle);display:flex;gap:12px;justify-content:space-between}.badge{font-size:12px;white-space:nowrap;background:var(--badge-bg);color:var(--badge-text);border-radius:20px;padding:4px 9px;align-self:start}.unknown{background:var(--warn-badge);color:var(--warn-text)}.muted{color:var(--muted)}.notice{border-left:3px solid #b67d36;background:var(--warn-bg);padding:12px 16px;margin-bottom:18px}.doc{overflow-wrap:anywhere}.doc pre{white-space:pre-wrap;background:var(--code-bg);border-radius:6px;padding:12px;overflow:auto}.doc code{font-family:ui-monospace,monospace}.doc p{margin:.6em 0}.doc ul{padding-left:24px}.doc li.task-item{list-style:none}.task-label{display:flex;align-items:baseline;gap:10px}.task-label input{flex:none;accent-color:var(--green);opacity:1}.task-label span{min-width:0}.doc table{border-collapse:collapse;display:block;max-width:100%;overflow-x:auto}.doc th,.doc td{border:1px solid var(--line);padding:8px;text-align:left;vertical-align:top}.source{font-size:13px;color:var(--muted);margin-bottom:20px}.document{border-top:1px solid var(--line);padding-top:22px;margin-top:22px}details summary{cursor:pointer;font-weight:600}.login{max-width:520px;margin:80px auto}.login input{padding:10px;width:100%;margin:12px 0;border:1px solid var(--button-line);background:var(--white);color:var(--ink);border-radius:6px}.hidden{display:none!important}footer{padding:35px 0;color:var(--muted);font-size:13px}@media(max-width:680px){.shell{padding:0 18px}.top{align-items:flex-start;flex-direction:column}.grid{grid-template-columns:1fr}.wide{grid-column:auto}.hero{padding-top:28px}.card{padding:18px}}@media print{.tabs,.actions,.login{display:none!important}.hidden{display:block!important}body{background:white}.card{break-inside:avoid}.shell{max-width:none}.hero{padding:20px 0}}
:root[data-theme="dark"]{color-scheme:dark;--ink:#e6eee8;--muted:#b5c7bd;--paper:#111b17;--line:#3b4c42;--green:#9bd4b3;--white:#1b2922;--link:#a5dbbd;--button-line:#657c6c;--subtle:#364b3f;--badge-bg:#294439;--badge-text:#d2efdd;--warn-bg:#3b3020;--warn-text:#ffe2a7;--warn-badge:#514027;--code-bg:#111d17;--focus:#ffd08b}
.agent-reference{text-decoration-style:dotted;text-decoration-thickness:2px}.timeline-intro{color:var(--muted);font-size:14px}.timeline-session{color:var(--muted);font-size:13px;font-weight:700}.timeline-truncated{font-size:13px;color:var(--muted)}
.overview-list{list-style:none;padding:0;margin:0 0 18px}.overview-list>li{padding:12px 0;border-top:1px solid var(--subtle);overflow-wrap:anywhere}.overview-list>li:first-child{border-top:0;padding-top:0}.overview-expand summary{font-weight:400;line-height:1.55}.overview-expand summary:focus-visible{outline:3px solid var(--focus);outline-offset:4px}.overview-expand .more{display:block;color:var(--link);font-size:13px;font-weight:700;margin-top:5px}.overview-expand[open] .preview-text{display:none}.overview-note{font-size:13px;color:var(--muted);margin:0 0 12px}.journal-dialog{width:min(720px,calc(100% - 32px));max-height:min(80vh,800px);padding:0;border:1px solid var(--line);border-radius:12px;background:var(--white);color:var(--ink);box-shadow:0 20px 70px #0006}.journal-dialog::backdrop{background:rgba(0,0,0,.65)}.journal-dialog-head{display:flex;justify-content:space-between;align-items:start;gap:16px;padding:22px 24px;border-bottom:1px solid var(--line)}.journal-dialog-head h2{margin:0}.journal-dialog-body{padding:22px 24px;overflow-wrap:anywhere}.journal-dialog-body .source{margin-bottom:12px}.journal-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:10px}.source-highlight{outline:2px solid var(--green);outline-offset:3px;background:var(--badge-bg);border-radius:4px;scroll-margin-top:24px}.highlight-notice{border:1px solid var(--green);background:var(--badge-bg);padding:12px 16px;border-radius:8px;margin-bottom:18px}.highlight-notice button{margin-left:12px}.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}@media(max-width:680px){.journal-dialog-head,.journal-dialog-body{padding:18px}}

/* The overview is a reading path, not a dashboard of equal-weight cards. */
.overview-layout{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(280px,1fr);gap:28px;align-items:start}
.overview-primary,.overview-secondary{min-width:0}.overview-layout .card{border:0;border-radius:0;background:transparent;padding:24px 0;border-top:1px solid var(--line)}
.overview-layout .card:first-child{padding-top:0;border-top:0}.overview-layout h2{font-family:system-ui,-apple-system,sans-serif;font-size:19px;font-weight:700;margin:0 0 10px}.overview-primary .next-card{background:var(--white);border:1px solid var(--line);border-radius:10px;padding:24px;margin-bottom:8px}.next-card h2{font-size:23px}.next-card .btn{margin-top:16px}.overview-layout .doc,.excerpt-content{max-width:72ch;overflow-wrap:anywhere}.overview-layout .doc p:first-child{margin-top:0}.overview-layout .overview-list>li{padding:0;border-top:1px solid var(--line)}.overview-layout .overview-list>li:first-child{border-top:1px solid var(--line)}.excerpt-disclosure summary,.phase-disclosure summary{padding:12px 2px;color:var(--link);font-weight:600}.excerpt-content{padding:0 2px 16px}.phase-disclosure{margin-top:12px}.phase-disclosure .phase:last-child{border-bottom:1px solid var(--line)}
@media(max-width:760px){.overview-layout{grid-template-columns:1fr;gap:12px}.overview-secondary .card:first-child{border-top:1px solid var(--line);padding-top:24px}.overview-primary .next-card{padding:20px}}

/* Research Desk: a quiet workspace, with a persistent section rail on larger screens. */
:root{--ink:#202b3c;--muted:#536278;--paper:#f3f5f9;--line:#d6deea;--green:#3a568d;--white:#fff;--link:#284b89;--button-line:#a8b7cc;--subtle:#e5eaf1;--badge-bg:#e7edf8;--badge-text:#274273;--warn-bg:#fff7eb;--warn-text:#684710;--warn-badge:#f9e9cc;--code-bg:#eef1f6;--focus:#a64e19;--rail:#e6ebf3}
:root[data-theme="dark"]{--ink:#e6ebf5;--muted:#b4c1d4;--paper:#101723;--line:#38475d;--green:#a7bef5;--white:#1b2636;--link:#b7ccff;--button-line:#7789a2;--subtle:#344257;--badge-bg:#293d59;--badge-text:#dce7ff;--warn-bg:#3b3022;--warn-text:#ffe1aa;--warn-badge:#514127;--code-bg:#131d2b;--focus:#ffcf86;--rail:#151f2d}
body{font-size:15px}header .shell{max-width:1440px}.top{padding:14px 0}.brand{letter-spacing:.08em}.desk-shell{max-width:1440px;margin:auto;display:grid;grid-template-columns:205px minmax(0,1fr);align-items:stretch;min-height:70vh}.desk-content{min-width:0;padding:0 38px 38px}.hero{padding:34px 0 28px}.desk-label{color:var(--muted);font-size:12px;font-weight:700}.hero h1{font:700 29px/1.2 system-ui,-apple-system,sans-serif;letter-spacing:-.02em;max-width:900px;margin:8px 0 10px}.tabs{background:var(--rail);border:0;border-right:1px solid var(--line);padding:30px 14px;display:flex;flex-direction:column;gap:4px;overflow:visible;margin:0}.tabs button{border:0;border-radius:6px;padding:11px 12px;text-align:left;color:var(--muted)}.tabs button[aria-current=page]{background:var(--white);color:var(--ink)}.tabs button:hover,.btn:hover{background:var(--subtle)}
.overview-layout{grid-template-columns:minmax(0,1fr) minmax(250px,310px);gap:18px}.overview-primary,.overview-secondary{display:grid;align-content:start;gap:16px}.overview-layout .card,.overview-layout .card:first-child,.overview-secondary .card:first-child,.overview-primary .next-card{background:var(--white);border:1px solid var(--line);border-radius:7px;padding:21px;margin:0}.overview-layout .current-card,.overview-layout .next-card{border-top:3px solid var(--green)}.overview-layout h2,.overview-layout .next-card h2{font-size:18px}.overview-layout .doc,.excerpt-content{max-width:72ch}.document h2,.card h2{font-family:system-ui,-apple-system,sans-serif;font-weight:700;font-size:20px}.document{margin-top:16px}.doc{max-width:88ch}.notice{border:1px solid var(--line);border-left:3px solid var(--warn-text)}.notice-dismiss{display:flex;width:100%;align-items:start;justify-content:space-between;gap:20px;color:var(--ink);text-align:left}.notice-hint{color:var(--warn-text);font-size:13px;font-weight:700;white-space:nowrap}.notice-dismiss:hover .notice-hint{text-decoration:underline}
@media(max-width:900px){.desk-shell{grid-template-columns:1fr}.tabs{flex-direction:row;overflow-x:auto;gap:4px;border-right:0;border-bottom:1px solid var(--line);padding:8px 18px}.tabs button{white-space:nowrap}.desk-content{padding:0 20px 28px}.overview-layout{grid-template-columns:1fr}.hero{padding:26px 0 22px}}
@media print{.desk-shell{display:block;min-height:0}.desk-content{padding:0}.overview-layout{display:block}.overview-layout .card{margin-bottom:12px}.desk-label{color:#526278}}

.overview-expand{min-width:0}.overview-expand .preview-text{margin:0 0 .6em}.overview-expand .more{display:inline-block;border:0;background:transparent;color:var(--link);padding:0;font:inherit;font-size:13px;font-weight:700;text-align:left}.overview-expand .more:hover{text-decoration:underline}.overview-expand [hidden]{display:none!important}
.plan-overview{margin-bottom:18px}.plan-overview h3{font-size:14px;color:var(--muted);margin:22px 0 8px}.plan-overview .doc{max-width:none}.plan-phases{list-style:none;margin:0 0 18px;padding:0}.plan-phases li{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-top:1px solid var(--line)}.plan-source-link{font-weight:600}.document-contents{border:1px solid var(--line);border-radius:7px;padding:12px 16px;margin:0 0 22px;max-width:72ch}.document-contents summary{color:var(--link)}.document-contents ol{padding-left:24px}.document-contents li{padding:4px 0;overflow-wrap:anywhere}

.summary-item[hidden]{display:none!important}.agent-summary .summary-item{padding:12px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}.summary-item p{margin:7px 0}.summary-label{font-weight:700;font-size:12px;color:var(--muted)}.summary-source-state{font-size:13px;color:var(--muted)}.source-jump-fallback{background:var(--warn-bg);color:var(--warn-text);padding:12px;border-radius:5px}.summary-invalid{color:var(--warn-text);background:var(--warn-bg);padding:10px;border-radius:4px}.summary-evidence summary,.source-jump{color:var(--link);font-size:13px;font-weight:700}.summary-source{margin-top:10px}.summary-source pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--code-bg);padding:10px;border-radius:5px;font-size:13px}.source-jump{border:0;background:none;padding:2px 0;text-align:left}.source-jump:hover{text-decoration:underline}

/* Let content determine its own rows; keep the briefing out of the narrow rail. */
.overview-layout{display:flex;flex-direction:column;gap:18px;align-items:stretch}
.overview-primary{grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}
.overview-primary .goal-card{grid-column:1/-1}.overview-secondary{grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}
.summary-grid{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start}
.agent-summary .summary-grid .summary-item{flex:1 1 300px;min-width:0;padding:14px;border:1px solid var(--line);border-radius:6px;background:var(--paper)}
@media(max-width:700px){.overview-primary,.overview-secondary{grid-template-columns:minmax(0,1fr)}.overview-primary .goal-card{grid-column:auto}}
@media print{.overview-layout{display:block}.overview-primary,.overview-secondary,.summary-grid{display:block}.agent-summary .summary-grid .summary-item{margin-bottom:10px;break-inside:avoid}}

.export-panel{padding-top:18px}.export-box{background:var(--white);border:1px solid var(--line);border-radius:7px;padding:20px}.export-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}.export-head h2{font:700 19px/1.3 system-ui,-apple-system,sans-serif;margin:0}.export-head p{margin:6px 0 14px;color:var(--muted)}.export-actions{display:flex;flex-wrap:wrap;gap:10px}.export-actions .btn{display:inline-block}.export-fallback{margin-top:16px}.export-fallback p{max-width:75ch}.export-fallback label{display:block;font-weight:600;margin-bottom:5px}.export-fallback textarea{display:block;width:100%;max-width:100%;resize:vertical;background:var(--paper);color:var(--ink);border:1px solid var(--button-line);padding:10px;margin-bottom:10px}.export-fallback textarea:focus-visible{outline:3px solid var(--focus);outline-offset:3px}@media print{.export-panel{display:none!important}}

/* A single ordered wire preserves source order without suggesting elapsed time. */
.timeline-wire{position:relative;list-style:none;padding:0;margin:24px 0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:48px;row-gap:16px;align-items:start}
.timeline-wire:before{content:"";position:absolute;left:50%;top:24px;bottom:24px;width:2px;transform:translateX(-50%);background:var(--button-line)}
.timeline-entry{position:relative;min-width:0;align-self:start}.timeline-entry:nth-child(even){margin-top:100px}
.timeline-entry:before{content:"";position:absolute;right:-30px;top:27px;width:12px;height:12px;border-radius:50%;background:var(--green);box-shadow:0 0 0 4px var(--white);z-index:1}.timeline-entry:nth-child(even):before{left:-30px;right:auto}
.timeline-card{position:relative;background:var(--paper);border:1px solid var(--line);border-radius:7px;padding:16px 18px;min-width:0;overflow-wrap:anywhere}
.timeline-card:before{content:"";position:absolute;width:24px;height:2px;right:-24px;top:32px;background:var(--button-line)}.timeline-entry:nth-child(even) .timeline-card:before{left:-24px;right:auto}
.timeline-card h3{margin:5px 0 8px;font-size:16px}.timeline-card ul{padding-left:20px;margin:8px 0 12px}.timeline-card li{margin:5px 0}.timeline-card .timeline-source{margin-top:4px}
.activity-jump{margin:0 0 12px}.activity-list{list-style:none;padding:0;margin:12px 0}.activity-entry{background:var(--paper);border:1px solid var(--line);border-radius:6px;padding:14px;margin:8px 0;overflow-wrap:anywhere}.activity-entry .activity-preview{margin:7px 0}.activity-entry .btn{margin-top:5px}.activity-all{margin-top:16px;border-top:1px solid var(--line);padding-top:12px}.activity-all>summary{color:var(--link)}
.findings-picker-label{display:block;font-size:13px;font-weight:700;margin:8px 0 4px}.findings-picker{display:block;width:min(100%,420px);padding:9px 10px;border:1px solid var(--button-line);border-radius:6px;background:var(--white);color:var(--ink)}.findings-excerpts{margin-top:8px}.finding-disclosure{border-top:1px solid var(--line);padding:10px 0}.finding-disclosure summary{font-weight:500;line-height:1.45;overflow-wrap:anywhere}.finding-excerpt-body{padding:8px 0 4px;overflow-wrap:anywhere}.finding-excerpt-body h4{font-size:13px;margin:8px 0}.finding-table-row{border-top:1px solid var(--subtle);padding:10px 0;display:grid;gap:6px}.finding-table-field{display:grid;grid-template-columns:minmax(92px,140px) minmax(0,1fr);gap:8px}.finding-table-label{font-size:12px;font-weight:700;color:var(--muted)}.finding-table-field>span:last-child{overflow-wrap:anywhere}
.phase-counts{margin:12px 0}.phase-count-summary{font-size:13px;font-weight:700;color:var(--muted);margin:0}.phase-count-note{font-size:13px;color:var(--muted);margin:4px 0}.agent-summary .summary-grid .summary-item.summary-conflict{border-color:var(--warn-text);background:var(--warn-bg)}.summary-conflict .summary-label{color:var(--warn-text)}
@media(max-width:760px){.timeline-wire{grid-template-columns:minmax(0,1fr);row-gap:16px}.timeline-wire:before{left:7px}.timeline-entry{padding-left:30px}.timeline-entry:nth-child(even){margin-top:0}.timeline-entry:before,.timeline-entry:nth-child(even):before{left:1px;right:auto}.timeline-card:before,.timeline-entry:nth-child(even) .timeline-card:before{left:-22px;right:auto;width:22px}}@media(max-width:540px){.finding-table-field{grid-template-columns:minmax(0,1fr);gap:2px}}
@media print{.timeline-wire{display:block}.timeline-wire:before,.timeline-card:before,.timeline-entry:before{display:none}.timeline-entry,.timeline-entry:nth-child(even){display:block;margin:0;padding:0}.timeline-card{margin-bottom:8px}}

@media print{:root[data-theme="dark"]{color-scheme:light;--ink:#24332e;--muted:#5d6c65;--paper:#f5f6f1;--line:#dce4dc;--green:#346854;--white:#fff;--link:#245b48;--badge-bg:#edf4ee;--badge-text:#315946;--warn-bg:#fff9ee;--warn-text:#7c4b11;--warn-badge:#fff1dc;--code-bg:#f3f5f1;--rail:#e6ebf3;--button-line:#a8b7cc;--subtle:#e5eaf1}.timeline-entry{break-inside:avoid}}

</style></head><body>
<div id="login" class="shell login hidden"><div class="brand">PLANMAN / RESEARCH DESK</div><h1>Open your workspace</h1><p>Enter the access key printed in the server log. Anyone with this key and preview access can read the selected files.</p><label for="key">Access key</label><input id="key" autocomplete="off"><button class="btn" id="connect">Open briefing</button><p id="login-error" role="status"></p></div>
<div id="app" class="hidden"><header><div class="shell top"><div><div class="brand">PLANMAN / RESEARCH DESK</div><div class="meta" id="location"></div></div><div class="actions"><span class="meta" id="security-state"></span><span class="meta" id="freshness" role="status" aria-atomic="true"></span><button class="btn" id="theme" type="button" aria-pressed="false">Dark mode</button><button class="btn" id="refresh">Refresh</button><button class="btn" id="export">Export snapshot</button><button class="btn" id="export-md">Export Markdown</button></div></div></header>
<section id="export-panel" class="shell export-panel" hidden tabindex="-1" aria-labelledby="export-title"><div class="export-box"><div class="export-head"><div><h2 id="export-title">Snapshot ready</h2><p>This file contains the full selected documents. Share it only with people you trust.</p></div><button type="button" class="btn" id="export-close">Close</button></div><div class="export-actions"><a class="btn" id="export-download" download="planman-briefing.html">Download snapshot</a><a class="btn" id="export-open" target="_blank" rel="noopener noreferrer">Open snapshot in a new tab</a></div><details class="export-fallback"><summary>If the preview blocks downloads or new tabs</summary><p>Select and copy the HTML below, then paste it into a local file named <code>planman-briefing.html</code>. The copy contains the same sensitive content as the snapshot.</p><label for="export-text">Snapshot HTML</label><textarea id="export-text" readonly spellcheck="false" rows="4"></textarea><button type="button" class="btn" id="export-select">Select snapshot HTML</button></details></div></section>
<section id="markdown-panel" class="shell export-panel" hidden tabindex="-1" aria-labelledby="markdown-title"><div class="export-box"><div class="export-head"><div><h2 id="markdown-title">Markdown files ready</h2><p>The ZIP contains task_plan.md, progress.md and findings.md. It may contain sensitive information.</p></div><button type="button" class="btn" id="markdown-close">Close</button></div><div class="export-actions"><a class="btn" id="markdown-download" download="planman-markdown.zip">Download Markdown ZIP</a></div><p class="muted">If your preview blocks downloads, right-click the link and choose Save link as.</p></div></section>
<main class="desk-shell"><nav class="tabs" aria-label="Report sections" id="nav"></nav><div class="desk-content"><div class="hero"><div class="desk-label">Planning session</div><h1 id="title">Project briefing</h1><p class="lead">A read-only view of the plan, progress and findings. The Markdown files remain the source of truth.</p></div><div id="warnings"></div><div id="views"></div></div></main><footer class="shell">Recorded information, not independent verification. Sources may contain untrusted content.</footer><dialog id="journal-dialog" class="journal-dialog" aria-labelledby="journal-title" aria-describedby="journal-context"><div class="journal-dialog-head"><h2 id="journal-title">Journal entry</h2><div class="journal-actions"><button type="button" class="btn" id="journal-show-source">Show in Progress</button><button type="button" class="btn" id="journal-close" aria-label="Close journal entry">Close</button></div></div><div class="journal-dialog-body"><p id="journal-context" class="source"></p><p id="journal-error" role="status"></p><div id="journal-content"></div></div></dialog></div>
<script>
'use strict';
const SNAPSHOT = __SNAPSHOT__;
const REQUIRE_KEY = __REQUIRE_KEY__;
let key = '', active = 'Overview', lastData = null, lastSignature = '';
const dismissedWarnings = new Set();
const $ = s => document.querySelector(s);
let themeChoice = null;
try{const saved=localStorage.getItem('planman-theme');if(saved==='light'||saved==='dark')themeChoice=saved}catch(_){}
function applyTheme(){const dark=(themeChoice || 'dark')==='dark';document.documentElement.dataset.theme=dark?'dark':'light';$('#theme').setAttribute('aria-pressed',String(dark));}
$('#theme').onclick=()=>{themeChoice=document.documentElement.dataset.theme==='dark'?'light':'dark';try{localStorage.setItem('planman-theme',themeChoice)}catch(_){}applyTheme()};
applyTheme();
function node(tag, text, cls){const e=document.createElement(tag); if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
let referenceMatchers = {}, agentReferences = {};
function prepareReferences(data){referenceMatchers={};agentReferences=data.agent_references||{};const bs=String.fromCharCode(92);for(const [source,refs] of Object.entries(data.references||{})){if(!refs.length)continue;const byLabel=new Map(refs.map(r=>[r.label.toLowerCase(),r]));const escaped=refs.map(r=>Array.from(r.label,ch=>('^$.*+?()[]{}|'.includes(ch)||ch===bs?bs:'')+ch).join(''));const boundary=bs+'p{L}'+bs+'p{N}_';referenceMatchers[source]={byLabel,regex:new RegExp('(^|[^'+boundary+'./])('+escaped.join('|')+')(?=$|[^'+boundary+'/])','giu')}}}
function referenceLink(label,ref){const a=node('a',label,'cross-reference');a.href='#'+ref.anchor;a.title=(ref.kind==='agent'?'Agent-suggested link to ':'Open ')+ref.view+' reference';if(ref.kind==='agent')a.classList.add('agent-reference');a.addEventListener('click',event=>{event.preventDefault();const dialog=$('#journal-dialog');if(dialog&&dialog.open){journalTrigger=null;dialog.close()}showTab(ref.view);const target=document.getElementById(ref.anchor);if(target){target.focus({preventScroll:true});target.scrollIntoView({block:'start'})}});return a}
function literalLinkedText(el,text,source){const matcher=referenceMatchers[source];if(!matcher){el.append(document.createTextNode(text));return}const re=matcher.regex;re.lastIndex=0;let offset=0,m;while((m=re.exec(text))){const start=m.index+m[1].length;el.append(document.createTextNode(text.slice(offset,start)));const ref=matcher.byLabel.get(m[2].toLowerCase());if(ref)el.append(referenceLink(m[2],ref));else el.append(document.createTextNode(m[2]));offset=start+m[2].length}el.append(document.createTextNode(text.slice(offset)))}
function linkedText(el,text,source,lineNo){const refs=(agentReferences[source]||{})[String(lineNo)]||[];const found=refs.map(ref=>({ref,at:text.indexOf(ref.label)})).filter(x=>x.at>=0).sort((a,b)=>a.at-b.at);let offset=0;for(const x of found){if(x.at<offset)continue;literalLinkedText(el,text.slice(offset,x.at),source);el.append(referenceLink(x.ref.label,x.ref));offset=x.at+x.ref.label.length}literalLinkedText(el,text.slice(offset),source)}
function inline(el,text,source,lineNo){ // Construct nodes only; existing links and code never become HTML.
  const re=/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g; let i=0,m;
  while((m=re.exec(text))){linkedText(el,text.slice(i,m.index),source,lineNo);if(m[1]){const a=node('a',m[1]);a.href=m[2];a.target='_blank';a.rel='noopener noreferrer';el.append(a)}else if(m[3]){const strong=node('strong');linkedText(strong,m[3],source,lineNo);el.append(strong)}else{const code=node('code',m[4]);const match=referenceMatchers[source];const ref=match&&/^(task_plan|progress|findings)\.md$/i.test(m[4])&&match.byLabel.get(m[4].toLowerCase());if(ref){const a=referenceLink('',ref);a.append(code);el.append(a)}else el.append(code)}i=re.lastIndex}linkedText(el,text.slice(i),source,lineNo);
}
function markSourceLine(el,primary,line){if(primary){el.id='pwf-'+primary+'-line-'+line;el.dataset.sourceLine=String(line);el.tabIndex=-1}return el}
function markdown(text,source,primary,lineOffset=0){const out=node('div',undefined,'doc'); let pre=null, list=null;const lines=text.split('\n');
 for(let i=0;i<lines.length;i++){const line=lines[i];if(/^\s*(```|~~~)/.test(line)){if(pre){pre=null}else{pre=node('pre');markSourceLine(pre,primary,i);out.append(pre)}list=null;continue}if(pre){pre.textContent+=line+'\n';continue}let m;
  if(line.includes('|') && i+1<lines.length && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i+1])){const cells=x=>x.trim().replace(/^\||\|$/g,'').split('|').map(c=>c.trim());const table=node('table'),thead=node('thead'),head=node('tr');markSourceLine(head,primary,i);for(const c of cells(line)){const th=node('th');th.scope='col';inline(th,c,source,i+lineOffset);head.append(th)}thead.append(head);table.append(thead);const body=node('tbody');i++;while(i+1<lines.length&&lines[i+1].includes('|')&&lines[i+1].trim()){const tr=node('tr');i++;markSourceLine(tr,primary,i);for(const c of cells(lines[i])){const td=node('td');inline(td,c,source,i+lineOffset);tr.append(td)}body.append(tr)}table.append(body);out.append(table);list=null;
  }else if((m=line.match(/^ {0,3}(#{1,6})\s+(.+)$/))){const h=node('h'+Math.min(m[1].length+2,6));markSourceLine(h,primary,i);inline(h,m[2]);out.append(h);list=null}else if((m=line.match(/^\s*[-*+]\s+(.+)$/))){if(!list){list=node('ul');out.append(list)}const li=node('li');markSourceLine(li,primary,i);const task=m[1].match(/^\[([ xX])\](?:\s+|$)(.*)$/);if(task){li.classList.add('task-item');const label=node('label',undefined,'task-label'),box=node('input'),content=node('span');box.type='checkbox';box.disabled=true;box.checked=task[1].toLowerCase()==='x';inline(content,task[2],source,i+lineOffset);label.append(box,content);li.append(label)}else inline(li,m[1],source,i+lineOffset);list.append(li)}else if(line.trim()){const p=node('p');markSourceLine(p,primary,i);inline(p,line,source,i+lineOffset);out.append(p);list=null}else list=null}return out}
function card(title){const e=node('section',undefined,'card');e.append(node('h2',title));return e}
function doc(data,name){return data.documents.find(d=>d.name===name)}
function excerpt(d,section,tail){if(!d||d.state!=='readable')return [];let lines=d.text.replace(/<!--[\s\S]*?-->/g,'').split('\n'), inside=!section, fence=false, found=[];
 for(const line of lines){if(/^\s*(```|~~~)/.test(line)){fence=!fence;continue}if(fence)continue;if(section&&/^##\s+/.test(line)){inside=line.replace(/^##\s+/,'').trim().toLowerCase()===section;continue}if(!inside)continue;const m=line.match(/^\s*[-*+]\s+(.+)$/);if(m&&!/^\*\*(status|started):\*\*/i.test(m[1])&&m[1].trim()!=='')found.push(m[1])}return tail?found.slice(-3):found.slice(0,3)}
function compactPreview(text,limit=220){
 const plain=text.replace(/\[([^\]]+)\]\((?:https?:\/\/[^\s)]+)\)/g,'$1').replace(/\*\*/g,'').replace(/`/g,'').replace(/\s+/g,' ').trim();
 if(plain.length<=limit)return {text:plain,total:plain.length,shown:plain.length,truncated:false};
 const sentenceWindow=plain.slice(0,Math.min(plain.length,Math.floor(limit*1.7)));
 let end=-1,match;const sentence=/[.!?](?=\s|$)/g;
 while((match=sentence.exec(sentenceWindow))){const prior=sentenceWindow.slice(Math.max(0,match.index-5),match.index+1).toLowerCase();if(/\b(?:e\.g|i\.e|mr|mrs|dr|vs|etc)\.$/.test(prior))continue;end=match.index+1;break}
 if(end<0){const clauseWindow=plain.slice(0,Math.min(plain.length,Math.floor(limit*1.4))),semicolon=clauseWindow.indexOf(';');if(semicolon>=Math.floor(limit*.55))end=semicolon+1}
 if(end<0){end=plain.slice(0,limit+1).lastIndexOf(' ');if(end<Math.floor(limit*.6))end=limit}
 return {text:plain.slice(0,end).trimEnd()+'…',total:plain.length,shown:end,truncated:true};
}
function findingsOverview(d){
 if(!d||d.state!=='readable')return {sections:[],selected:0};
 const text=d.text.replace(/<!--[\s\S]*?-->/g,m=>m.replace(/[^\n]/g,' ')),lines=text.split('\n'),sections=[];
 let section=null,fence=null,subheading='';
 const separator=/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
 const isFence=i=>/^ {0,3}(`{3,}|~{3,})/.test(lines[i]||'');
 const tableStart=i=>i+1<lines.length&&lines[i].includes('|')&&separator.test(lines[i+1]);
 const cells=line=>line.trim().replace(/^\||\|$/g,'').split('|').map(cell=>cell.trim());
 for(let i=0;i<lines.length;i++){
  const marker=lines[i].match(/^ {0,3}(`{3,}|~{3,})/);
  if(marker){if(!fence)fence=[marker[1][0],marker[1].length];else if(marker[1][0]===fence[0]&&marker[1].length>=fence[1])fence=null;continue}
  if(fence)continue;
  const heading=lines[i].match(/^ {0,3}##(?!#)\s+(.+?)\s*#*\s*$/);
  if(heading){section={title:heading[1].trim(),line:i,items:[]};sections.push(section);subheading='';continue}
  if(!section||!lines[i].trim())continue;
  const sub=lines[i].match(/^ {0,3}#{3,6}\s+(.+?)\s*#*\s*$/);
  if(sub){subheading=sub[1].trim();continue}
  const bullet=lines[i].match(/^\s*[-*+]\s+(.+?)\s*$/);
  if(bullet){if(!/^\*\*(status|started):\*\*/i.test(bullet[1]))section.items.push({type:'bullet',text:bullet[1].trim(),line:i,context:subheading});subheading='';continue}
  if(tableStart(i)){
   const headers=cells(lines[i]),rows=[];let j=i+2;
   while(j<lines.length&&lines[j].trim()&&lines[j].includes('|')&&!/^ {0,3}#{1,6}\s+/.test(lines[j])){rows.push({line:j,cells:cells(lines[j])});j++}
   section.items.push({type:'table',line:i,headers,rows,context:subheading});subheading='';i=j-1;continue;
  }
  if(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]))continue;
  const start=i,paragraph=[lines[i].trim()];let j=i+1;
  while(j<lines.length){const next=lines[j];if(!next.trim()||isFence(j)||/^ {0,3}##(?!#)\s+/.test(next)||/^ {0,3}#{3,6}\s+/.test(next)||/^\s*[-*+]\s+/.test(next)||tableStart(j))break;paragraph.push(next.trim());j++}
  section.items.push({type:'paragraph',text:paragraph.join(' '),line:start,context:subheading});subheading='';i=j-1;
 }
 const visible=sections.filter(s=>s.items.length);let selected=visible.findIndex(s=>s.title.toLowerCase()==='research findings');
 if(selected<0)selected=visible.findIndex(s=>s.title.toLowerCase()==='existing work and evidence');
 if(selected<0)selected=0;
 return {sections:visible,selected:Math.max(0,selected)};
}
function compactText(text,content,label='Read full entry'){
 const previewData=compactPreview(text);
 if(!previewData.truncated)return content();
 const container=node('div',undefined,'overview-expand'),count=node('p','Preview · '+previewData.shown+' of '+previewData.total+' characters','overview-note'),preview=node('p',previewData.text,'preview-text'),full=content(),more=node('button',label+' ('+previewData.total+' characters)','more');
 full.hidden=true;more.type='button';more.setAttribute('aria-expanded','false');more.onclick=()=>{const expanded=more.getAttribute('aria-expanded')==='true';preview.hidden=!expanded;count.hidden=expanded;full.hidden=expanded;more.setAttribute('aria-expanded',String(!expanded));more.textContent=expanded?'Show less':label+' ('+previewData.total+' characters)'};container.append(count,preview,full,more);return container;
}
function excerptCard(title,items,view,source){const c=card(title);if(items.length){c.append(node('p','Recorded excerpts, not a summary. Open an entry for its full text and context.','overview-note'));const ul=node('ul',undefined,'overview-list');items.forEach((item,index)=>{const li=node('li'),details=node('details',undefined,'excerpt-disclosure'),summary=node('summary','Recorded entry '+(index+1)),content=node('div',undefined,'excerpt-content');inline(content,item,source);details.append(summary,content);li.append(details);ul.append(li)});c.append(ul)}else c.append(node('p','No entries found in the expected section. See the source document.','muted'));const b=node('button','Open '+view,'btn');b.onclick=()=>showTab(view);c.append(b);return c}
function openSourceLine(view,line){showTab(view);const target=document.getElementById('pwf-'+view.toLowerCase()+'-line-'+line),root=$('#pwf-'+view.toLowerCase()+'-top'),destination=target||root;if(destination){destination.focus({preventScroll:true});destination.scrollIntoView({block:'start'})}}
function findingPreview(item){if(item.type==='table'){const row=item.rows[0],sample=row?item.headers.map((header,index)=>header+': '+(row.cells[index]||'')).join(' · '):'No data rows';return 'Table · '+item.rows.length+' '+(item.rows.length===1?'row':'rows')+' · '+compactPreview(sample,100).text}return (item.type==='bullet'?'Bullet · ':'Paragraph · ')+compactPreview(item.text,110).text}
function renderFindingItem(item,index){const details=node('details',undefined,'finding-disclosure'),summary=node('summary','Excerpt '+(index+1)+' · '+findingPreview(item)+' · line '+(item.line+1)),body=node('div',undefined,'finding-excerpt-body');details.append(summary);if(item.context)body.append(node('h4',item.context));
 if(item.type==='table'){const rows=item.rows.slice(0,3);for(const row of rows){const entry=node('div',undefined,'finding-table-row');item.headers.forEach((header,column)=>{const field=node('div',undefined,'finding-table-field'),label=node('span',header,'finding-table-label'),value=node('span');inline(value,row.cells[column]||'','findings.md',row.line);field.append(label,value);entry.append(field)});const jump=node('button','Open Findings · line '+(row.line+1),'source-jump');jump.type='button';jump.onclick=()=>openSourceLine('Findings',row.line);entry.append(jump);body.append(entry)}if(item.rows.length>rows.length)body.append(node('p','Showing '+rows.length+' of '+item.rows.length+' rows; open the source for the full table.','overview-note'));if(!rows.length){const jump=node('button','Open Findings · line '+(item.line+1),'source-jump');jump.type='button';jump.onclick=()=>openSourceLine('Findings',item.line);body.append(jump)}}
 else{const text=node('p');inline(text,item.text,'findings.md',item.line);body.append(text);const jump=node('button','Open Findings · line '+(item.line+1),'source-jump');jump.type='button';jump.onclick=()=>openSourceLine('Findings',item.line);body.append(jump)}
 details.append(body);return details}
function renderFindingsCard(d){const result=findingsOverview(d),section=card('Recorded findings');section.append(node('p','Choose a source section. Excerpts are recorded text, not an agent-authored summary.','overview-note'));
 if(!result.sections.length)section.append(node('p','No excerptable sections found. Open the full Findings document.','muted'));
 else{const label=node('label','Source section','findings-picker-label');label.htmlFor='findings-section';const picker=node('select',undefined,'findings-picker');picker.id='findings-section';picker.setAttribute('aria-label','Findings source section');result.sections.forEach((entry,index)=>{const option=node('option',entry.title);option.value=String(index);picker.append(option)});picker.value=String(result.selected);picker.disabled=result.sections.length<2;const source=node('p',undefined,'source'),items=node('div',undefined,'findings-excerpts');
  const showSelection=()=>{const selected=result.sections[Number(picker.value)]||result.sections[result.selected];source.textContent='From '+selected.title+' · recorded, not independently verified';items.replaceChildren();selected.items.slice(0,3).forEach((item,index)=>items.append(renderFindingItem(item,index)));if(selected.items.length>3)items.append(node('p','Showing the first 3 source excerpts. Open Findings for the rest.','overview-note'))};picker.onchange=showSelection;showSelection();section.append(label,picker,source,items)}
 const open=node('button','Open Findings','btn');open.type='button';open.onclick=()=>showTab('Findings');section.append(open);return section}

function renderDocument(d,view){const section=node('section',undefined,'card document');if(view){section.id='pwf-'+view.toLowerCase()+'-top';section.tabIndex=-1;}section.append(node('h2',d.name),node('div',d.state+(d.modified?' · modified '+d.modified:''),'source')); if(d.state==='readable'){const rendered=markdown(d.text,view?d.name:null,view?view.toLowerCase():null);if(view){const headings=[...rendered.querySelectorAll('h3[id],h4[id],h5[id],h6[id]')];if(headings.length){const toc=node('details',undefined,'document-contents'),summary=node('summary','Contents ('+headings.length+' sections)'),list=node('ol');toc.append(summary);for(const h of headings.slice(0,100)){const li=node('li'),label=h.textContent.trim(),a=node('a',label.length>160?label.slice(0,157)+'…':label);a.href='#'+h.id;a.onclick=event=>{event.preventDefault();h.focus({preventScroll:true});h.scrollIntoView({block:'start'})};li.append(a);list.append(li)}toc.append(list);if(headings.length>100)toc.append(node('p','Only the first 100 headings are listed. The complete document follows.','overview-note'));section.append(toc)}}section.append(rendered);const details=node('details');details.append(node('summary','Original text'));details.append(node('pre',d.text));section.append(details)}return section}
function journalEntry(text,start){const lines=text.split('\n');if(!Number.isInteger(start)||start<0||start>=lines.length)return '';const first=lines[start],heading=first.match(/^ {0,3}(#{1,6})\s/),bullet=first.match(/^(\s*)[-*+]\s/);let fence=null,comment=false,end=start+1;
 for(;end<lines.length;end++){const line=lines[end];let visible='',pos=0;while(pos<line.length){if(comment){const close=line.indexOf('-->',pos);if(close<0){pos=line.length;break}comment=false;pos=close+3}else{const open=line.indexOf('<!--',pos);if(open<0){visible+=line.slice(pos);break}visible+=line.slice(pos,open);comment=true;pos=open+4}}const mark=visible.match(/^ {0,3}(`{3,}|~{3,})/);if(mark){const value=mark[1];if(!fence)fence=[value[0],value.length];else if(value[0]===fence[0]&&value.length>=fence[1])fence=null;continue}if(fence)continue;const nextHeading=visible.match(/^ {0,3}(#{1,6})\s/);if(nextHeading&&(!heading||nextHeading[1].length<=heading[1].length))break;const nextBullet=visible.match(/^(\s*)[-*+]\s/);if(bullet&&nextBullet&&nextBullet[1].length<=bullet[1].length)break}
 return lines.slice(start,end).join('\n').trimEnd()}
let journalTrigger=null, currentJournal=null;
function openJournal(group,trigger){const progress=lastData&&doc(lastData,'progress.md');if(!progress||progress.state!=='readable')return;const text=journalEntry(progress.text,group.source_line);if(!text)return;const dialog=$('#journal-dialog');journalTrigger=trigger;currentJournal={start:group.source_line,end:group.source_line+text.split('\n').length};$('#journal-error').textContent='';$('#journal-context').textContent=group.session+' · '+group.phase+' · progress.md, line '+(group.source_line+1);$('#journal-content').replaceChildren(markdown(text,'progress.md',null,group.source_line));dialog.showModal();$('#journal-close').focus()}
function clearJournalHighlight(){document.querySelectorAll('.source-highlight').forEach(el=>el.classList.remove('source-highlight'));document.querySelectorAll('.journal-highlight-label').forEach(el=>el.remove());const notice=$('#journal-highlight-notice');if(notice){notice.hidden=true;notice.querySelector('[role=status]').textContent=''}}
$('#journal-show-source').onclick=()=>{const source=$('#pwf-progress-top');if(!source||!currentJournal)return;const targets=[...source.querySelectorAll('[data-source-line]')].filter(el=>{const n=Number(el.dataset.sourceLine);return n>=currentJournal.start&&n<currentJournal.end});if(!targets.length){$('#journal-error').textContent='The source entry could not be located in the current journal.';return}clearJournalHighlight();for(const target of targets)target.classList.add('source-highlight');const first=targets[0];const label=node('span','Highlighted journal entry. ','visually-hidden journal-highlight-label');first.prepend(label);const notice=$('#journal-highlight-notice');notice.hidden=false;notice.querySelector('[role=status]').textContent='Journal entry highlighted in Progress.';journalTrigger=null;$('#journal-dialog').close();showTab('Progress');first.focus({preventScroll:true});first.scrollIntoView({block:'center'})};
$('#journal-close').onclick=()=>$('#journal-dialog').close();$('#journal-dialog').addEventListener('close',()=>{if(journalTrigger&&journalTrigger.isConnected)journalTrigger.focus();journalTrigger=null});

function summaryEvidence(item){const details=node('details',undefined,'summary-evidence');details.append(node('summary','Show source passages'));for(const ref of item.sources){const block=node('div',undefined,'summary-source'),button=node('button','Open '+ref.file+' at line '+ref.line,'source-jump');button.type='button';button.onclick=()=>{const views={'task_plan.md':'Plan','progress.md':'Progress','findings.md':'Findings'},view=views[ref.file];showTab(view);const root=$('#pwf-'+view.toLowerCase()+'-top'),end=ref.line-1+ref.text.split('\n').length;const target=root&&[...root.querySelectorAll('[data-source-line]')].find(e=>{const n=Number(e.dataset.sourceLine);return n>=ref.line-1&&n<end});const dest=target||root;if(dest){if(!target){const old=root.querySelector('.source-jump-fallback');if(old)old.remove();const note=node('p','Exact line is not available in the rendered view. See Original text and line '+ref.line+'.','source-jump-fallback');note.tabIndex=-1;root.prepend(note);note.focus({preventScroll:true});note.scrollIntoView({block:'center'})}else{dest.focus({preventScroll:true});dest.scrollIntoView({block:'center'})}}};block.append(button,node('pre',ref.text));details.append(block)}return details}
function summaryItem(item){const conflict=item.category==='conflict',row=node('div',undefined,'summary-item'+(conflict?' summary-conflict':''));row.dataset.category=item.category;if(item.state!=='current'){row.append(node('p',(conflict?'Needs review item withheld: ':'Summary withheld: ')+item.state+'. The source must be reviewed before use.','summary-invalid'));for(const source of item.source_states||[])row.append(node('p',source.file+' · line '+source.line+' · '+source.state,'summary-source-state'));if(item.timeline_stale)row.append(node('p','The referenced timeline entry is unavailable or changed.','summary-source-state'));return row}const names={observation:'Observation',limitation:'Limitation',failure:'Failed or invalid run',hypothesis:'Hypothesis',decision:'Decision',next_action:'Next action',conflict:'Conflicting evidence'};const label=conflict?'Needs review · Conflicting evidence · Agent-authored':names[item.category]+' · Agent-authored';row.append(node('div',label,'summary-label'),node('p',item.text));row.append(summaryEvidence(item));return row}
function renderSummaries(bundle){if(!bundle||bundle.state==='missing')return null;const section=card('Agent-authored briefing');section.classList.add('agent-summary');section.append(node('p',SNAPSHOT?'Snapshot: passages were checked against the included files at export, not against later changes. Interpretations and conflicts require review.':'Derived from the recorded files. Matching passages do not verify the interpretation or resolve conflicts; review the sources and limitations.','overview-note'));if(bundle.state!=='loaded'){section.append(node('p','Summary artifact '+bundle.state+'; no summaries were loaded.','summary-invalid'));return section}const items=bundle.items.filter(item=>item.placement==='overview'||item.state!=='current'||item.category==='conflict');items.sort((a,b)=>(b.category==='conflict'?1:0)-(a.category==='conflict'?1:0));if(!items.length)section.append(node('p','No overview summaries available.','muted'));else{const grid=node('div',undefined,'summary-grid');for(const item of items)grid.append(summaryItem(item));section.append(grid)}return section}

function actionExcerpt(text,limit=180){const plain=text.replace(/\s+/g,' ').trim();if(plain.length<=limit)return {text:plain,truncated:false};let end=plain.slice(0,limit+1).lastIndexOf(' ');if(end<Math.floor(limit*.6))end=limit;return {text:plain.slice(0,end).trimEnd()+'…',truncated:true}}
function renderActionEntry(group,number,total,latest=false){const item=node('li',undefined,'activity-entry');if(latest){item.id='latest-action';item.tabIndex=-1}const line=Number.isInteger(group.source_line)?group.source_line+1:null,label='Action '+number+' of '+total+(group.session?' · '+group.session:'')+(line?' · progress.md, line '+line:'');item.append(node('div',label,'timeline-session'));const bundle=lastData&&lastData.agent_summaries;for(const summary of (bundle&&bundle.items||[])){if(summary.state==='current'&&summary.placement==='timeline'&&summary.category!=='conflict'&&summary.timeline_line===group.source_line+1)item.append(summaryItem(summary))}const text=group.entries&&group.entries.length?group.entries[0]:'No details recorded.',preview=actionExcerpt(text),content=node('p',undefined,'activity-preview');inline(content,preview.text,'progress.md',group.source_line);item.append(content);if(preview.truncated||group.truncated)item.append(node('p','Excerpt only. Open the full journal entry for context.','timeline-truncated'));if(group.entries&&group.entries.length>1){const extra=group.entries.length-1;item.append(node('p',extra+' additional journal detail'+(extra===1?' is':'s are')+' recorded in the full entry.','timeline-truncated'))}const button=node('button','Open full journal entry','btn activity-source');button.type='button';button.onclick=()=>openJournal(group,button);item.append(button);return item}
function renderActionLog(timeline){const groups=timeline.groups||[],count=groups.length,shownCount=timeline.omitted?'first '+count+' shown':String(count),section=card('Progress activity log');section.append(node('p',timeline.omitted?'Last actions shown first, in reverse source-file order. The view is capped at the first 100 recognized actions, so these may not be the latest actions in the full journal. No per-action dates or phase labels are inferred.':'Last actions in file order shown first; this order is reversed from the source file. The source records no per-action dates or phase labels. The complete journal follows below.','timeline-intro'));if(!count){section.append(node('p','No recorded actions found. See the journal below.','muted'));return section}const jump=node('button',timeline.omitted?'Jump to last shown action':'Jump to last action in file','btn activity-jump');jump.type='button';jump.onclick=()=>{const target=$('#latest-action');if(target){target.focus({preventScroll:true});target.scrollIntoView({block:'start'})}};section.append(jump);const recent=node('ol',undefined,'activity-list activity-recent');groups.slice(-5).reverse().forEach((group,index)=>recent.append(renderActionEntry(group,count-index,shownCount,index===0)));section.append(node('h3',timeline.omitted?'Last actions shown':'Last actions in file'),recent);const all=node('details',undefined,'activity-all'),summary=node('summary','Show all '+count+(timeline.omitted?' shown':'')+' actions in source-file order'),list=node('ol',undefined,'activity-list');groups.forEach((group,index)=>list.append(renderActionEntry(group,index+1,shownCount)));all.append(summary,list);section.append(all);if(timeline.omitted)section.append(node('p','Only the first 100 recognized actions are shown here; the complete journal remains below.','timeline-truncated'));return section}
function renderTimeline(timeline){if(timeline&&timeline.mode==='actions')return renderActionLog(timeline);const section=card('Progress timeline');section.append(node('p','Entries follow file order from top to bottom, not a time scale. Dates are not inferred. The complete journal follows below.','timeline-intro'));
 if(!timeline||!timeline.groups.length){section.append(node('p','No session or phase entries found in the expected format. See the journal below.','muted'));return section}
 const track=node('ol',undefined,'timeline-wire');timeline.groups.forEach((g,index)=>{const item=node('li',undefined,'timeline-entry'),content=node('div',undefined,'timeline-card');content.append(node('div','Entry '+(index+1)+' · '+g.session,'timeline-session'),node('h3',g.phase));const bundle=lastData&&lastData.agent_summaries;for(const summary of (bundle&&bundle.items||[])){if(summary.state==='current'&&summary.placement==='timeline'&&summary.category!=='conflict'&&summary.timeline_line===g.source_line+1)content.append(summaryItem(summary))}if(g.entries.length){const list=node('ul');for(const text of g.entries){const li=node('li');inline(li,text,'progress.md');list.append(li)}content.append(list)}else content.append(node('p','No details recorded.','muted'));if(g.truncated)content.append(node('p','Additional or shortened details are in the journal.','timeline-truncated'));if(Number.isInteger(g.source_line)){const button=node('button','Open journal entry','btn timeline-source');button.type='button';button.onclick=()=>openJournal(g,button);content.append(button)}item.append(content);track.append(item)});section.append(track);if(timeline.omitted)section.append(node('p','Additional timeline entries are in the journal.','timeline-truncated'));return section}

function phaseSummary(phases,currentText=''){if(!phases||!phases.length)return null;const counts={complete:0,in_progress:0,pending:0,unknown:0};for(const phase of phases)counts[Object.prototype.hasOwnProperty.call(counts,phase.status)?phase.status:'unknown']++;const labels=[['complete','complete'],['in_progress','in progress'],['pending','pending'],['unknown','unknown']].filter(([key])=>counts[key]>0).map(([key,label])=>counts[key]+' '+label);const summary=node('div',undefined,'phase-counts');summary.append(node('p','Phase status · '+labels.join(' · '),'phase-count-summary'));if(counts.in_progress>1)summary.append(node('p',counts.in_progress+' phases are shown as in progress; no single active phase is inferred.','phase-count-note'));if(typeof currentText==='string'&&/\bblocked\b/i.test(currentText))summary.append(node('p','The current-work text contains blocker language; phase labels remain as written and do not mean all activity is unblocked.','phase-count-note'));return summary}
function planHeadingLink(label,line){const target=Number.isInteger(line)&&document.getElementById('pwf-plan-line-'+line);if(!target||!/^H[3-6]$/.test(target.tagName))return node('span',label);const a=node('a',label);a.href='#'+target.id;a.onclick=event=>{event.preventDefault();target.focus({preventScroll:true});target.scrollIntoView({block:'start'})};return a}
function renderPlanOverview(plan){const section=card('Plan overview');section.classList.add('plan-overview');section.append(node('p','Recorded in task_plan.md. Status labels reflect the plan, not independent verification.','overview-note'));if(!plan){section.append(node('p','Plan details are unavailable. See the source below.','muted'));return section}const lines=plan.section_lines||{};if(plan.goal){const label=node('h3');label.append(planHeadingLink('Goal',lines.goal));section.append(label,compactText(plan.goal,()=>markdown(plan.goal),'Read full goal'))}if(plan.current){const label=node('h3');label.append(planHeadingLink('Current work',lines['current phase']));section.append(label,compactText(plan.current,()=>markdown(plan.current),'Read full current work'))}if(plan.phases.length)section.append(phaseSummary(plan.phases,plan.current));section.append(node('h3','Recorded phases'));if(!plan.phases.length)section.append(node('p','No native phase structure found. See the full plan below.','muted'));else{const list=node('ol',undefined,'plan-phases');for(const ph of plan.phases){const item=node('li'),label=ph.status.replace('_',' ')+(ph.recorded_status==='complete'&&ph.open?' (marked complete; unchecked items)':'');item.append(planHeadingLink(ph.name,ph.source_line),node('span',label,'badge '+(ph.status==='unknown'?'unknown':'')));list.append(item)}section.append(list)}const link=node('a','Read the full plan below','plan-source-link');link.href='#pwf-plan-top';section.append(link);return section}

function showTab(name){const warnings=$('#warnings');if(active==='Overview'&&name!=='Overview'){warnings.querySelectorAll('[data-warning]').forEach(e=>dismissedWarnings.add(e.dataset.warning));warnings.replaceChildren()}active=name;warnings.hidden=name!=='Overview';document.querySelectorAll('[data-view]').forEach(x=>x.classList.toggle('hidden',x.dataset.view!==name));document.querySelectorAll('[data-tab]').forEach(x=>x.setAttribute('aria-current',x.dataset.tab===name?'page':'false'))}
function addWarning(container,message){if(dismissedWarnings.has(message))return;const b=node('button',undefined,'notice notice-dismiss'),label=node('span',message),hint=node('span','Dismiss','notice-hint');b.type='button';b.dataset.warning=message;b.append(label,hint);b.onclick=()=>{const wasFocused=document.activeElement===b;dismissedWarnings.add(message);const next=b.nextElementSibling||b.previousElementSibling;b.remove();if(wasFocused)(next||document.querySelector('[data-tab="Overview"]'))?.focus()};container.append(b)}
function render(data){lastData=data;prepareReferences(data);$('#location').textContent='Selected plan: '+data.location;$('#title').textContent=(data.plan&&data.plan.title)||'Project briefing';
 const warnings=$('#warnings');warnings.replaceChildren();for(const w of data.warnings)addWarning(warnings,w);
 const aiCount=Object.values(data.agent_references||{}).reduce((total,lines)=>total+Object.values(lines).reduce((n,refs)=>n+refs.length,0),0);if(aiCount)addWarning(warnings,aiCount+' agent-suggested link(s) shown with dotted underlines. These are navigation suggestions, not verified claims.');
 const names=['Overview','Plan','Progress','Findings','Artifacts'],nav=$('#nav'),views=$('#views');nav.replaceChildren();views.replaceChildren();
 for(const name of names){const b=node('button',name);b.dataset.tab=name;b.onclick=()=>showTab(name);nav.append(b);const v=node('div');v.dataset.view=name;views.append(v)}
 const overview=views.querySelector('[data-view="Overview"]'),grid=node('div',undefined,'overview-layout'),p=data.plan;
 const primary=node('div',undefined,'overview-primary'),secondary=node('div',undefined,'overview-secondary');
 const next=card('Next step');next.classList.add('next-card');next.append(node('p','Recorded in task_plan.md','overview-note'));if(p&&p.next){if(compactPreview(p.next).truncated)next.append(node('p','Excerpt only. Open the full action for its context and limitations.','overview-note'));next.append(compactText(p.next,()=>markdown(p.next),'Read full next step'))}else next.append(node('p','Not recorded.','muted'));const openPlan=node('button','Open Plan','btn');openPlan.type='button';openPlan.onclick=()=>showTab('Plan');next.append(openPlan);primary.append(next);
 const goal=card('Goal');goal.classList.add('goal-card');goal.append(node('p','Recorded in task_plan.md','overview-note'));goal.append(p&&p.goal?compactText(p.goal,()=>markdown(p.goal),'Read full goal'):node('p','Not recorded.','muted'));primary.append(goal);
 const plan=card('Current work');plan.classList.add('current-card');if(p&&p.current){plan.append(node('p','Recorded current phase','overview-note'));plan.append(compactText(p.current,()=>markdown(p.current),'Read full current work'))}
 if(!p||!p.phases.length)plan.append(node('p','No native phase structure found. See the original plan.','muted'));
 else {plan.append(phaseSummary(p.phases,p.current));const details=node('details',undefined,'phase-disclosure');details.append(node('summary','Show recorded phases ('+p.phases.length+')'));for(const ph of p.phases){const row=node('div',undefined,'phase');row.append(node('span',ph.name));const label=ph.status.replace('_',' ')+(ph.recorded_status==='complete'&&ph.open?' (marked complete; unchecked items)':'');row.append(node('span',label,'badge '+(ph.status==='unknown'?'unknown':'')));details.append(row)}plan.append(details)}primary.prepend(plan);
 const authored=renderSummaries(data.agent_summaries);
 secondary.append(excerptCard('Recent progress entries',excerpt(doc(data,'progress.md'),null,true),'Progress','progress.md'));const findingsCard=renderFindingsCard(doc(data,'findings.md'));secondary.append(findingsCard);grid.append(primary);if(authored)grid.append(authored);grid.append(secondary);overview.append(grid);
 const progressView=views.querySelector('[data-view="Progress"]'),highlightNotice=node('div',undefined,'highlight-notice');highlightNotice.id='journal-highlight-notice';highlightNotice.hidden=true;const highlightStatus=node('span');highlightStatus.setAttribute('role','status');const clearHighlight=node('button','Clear highlight','btn');clearHighlight.type='button';clearHighlight.onclick=clearJournalHighlight;highlightNotice.append(highlightStatus,clearHighlight);progressView.append(highlightNotice,renderTimeline(data.timeline));
 for(const [view,filename] of [['Plan','task_plan.md'],['Progress','progress.md'],['Findings','findings.md']])views.querySelector('[data-view="'+view+'"]').append(renderDocument(doc(data,filename),view));
 views.querySelector('[data-view="Plan"]').prepend(renderPlanOverview(p));
 const artifacts=views.querySelector('[data-view="Artifacts"]');artifacts.append(node('p','Documents are shown as recorded. External links open separately.','muted'));for(const d of data.documents)artifacts.append(renderDocument(d));showTab(active)
}
function quarantineSummaries(){document.querySelectorAll('.summary-item').forEach(item=>{item.hidden=true});let banner=$('#summary-refresh-notice');if(!banner){banner=node('p','Source or summary changed. Agent-authored items are hidden until the view refreshes.','notice');banner.id='summary-refresh-notice';$('#views').prepend(banner)}}
async function load(){try{const response=await fetch('api/report',{headers:{'X-Planman-Key':key},cache:'no-store'});if(!response.ok)throw Error(response.status===401?'Access key not accepted.':'Read failed ('+response.status+').');const data=await response.json();const sig=JSON.stringify({...data,generated:''});if(sig!==lastSignature){if(lastData && ($('#views').contains(document.activeElement)||$('#journal-dialog').open)){if(JSON.stringify(lastData.agent_summaries)!==JSON.stringify(data.agent_summaries))quarantineSummaries();$('#freshness').textContent='Update available · finish reading or select Refresh';return}render(data);lastSignature=sig}$('#login').classList.add('hidden');$('#app').classList.remove('hidden');$('#freshness').textContent='Live · last read '+new Date(data.generated).toLocaleTimeString()}catch(e){if(lastData){$('#freshness').textContent='Read failed · showing last successful view';}else{$('#login').classList.remove('hidden');$('#login-error').textContent=e.message}}}
$('#connect').onclick=()=>{key=$('#key').value;load()};$('#key').addEventListener('keydown',e=>{if(e.key==='Enter')$('#connect').click()});$('#refresh').onclick=load;
let snapshotUrl = null, snapshotDownloadUrl = null, markdownUrl = null;
function closeExport(){if(snapshotUrl)URL.revokeObjectURL(snapshotUrl);if(snapshotDownloadUrl)URL.revokeObjectURL(snapshotDownloadUrl);snapshotUrl=null;snapshotDownloadUrl=null;$('#export-download').removeAttribute('href');$('#export-open').removeAttribute('href');$('#export-text').value='';$('#export-panel').hidden=true}
$('#export-close').onclick=()=>{closeExport();$('#export').focus()};
$('#export-select').onclick=()=>{const field=$('#export-text');field.focus();field.select()};
$('#export').onclick=async()=>{const button=$('#export');button.disabled=true;let viewUrl=null,downloadUrl=null;try{const r=await fetch('snapshot',{headers:{'X-Planman-Key':key},cache:'no-store'});if(!r.ok)throw Error('Snapshot could not be created ('+r.status+').');const text=await r.text();viewUrl=URL.createObjectURL(new Blob([text],{type:'text/html;charset=utf-8'}));downloadUrl=URL.createObjectURL(new Blob([text],{type:'application/octet-stream'}));if(snapshotUrl)URL.revokeObjectURL(snapshotUrl);if(snapshotDownloadUrl)URL.revokeObjectURL(snapshotDownloadUrl);snapshotUrl=viewUrl;snapshotDownloadUrl=downloadUrl;$('#export-download').href=downloadUrl;$('#export-open').href=viewUrl;$('#export-text').value=text;$('#export-panel').hidden=false;$('#export-panel').focus()}catch(e){if(viewUrl)URL.revokeObjectURL(viewUrl);if(downloadUrl)URL.revokeObjectURL(downloadUrl);$('#freshness').textContent=e.message}finally{button.disabled=false}};
function closeMarkdownExport(){if(markdownUrl)URL.revokeObjectURL(markdownUrl);markdownUrl=null;$('#markdown-download').removeAttribute('href');$('#markdown-panel').hidden=true}
$('#markdown-close').onclick=()=>{closeMarkdownExport();$('#export-md').focus()};
$('#export-md').onclick=async()=>{const button=$('#export-md');button.disabled=true;try{const r=await fetch('markdown.zip',{headers:{'X-Planman-Key':key},cache:'no-store'});if(!r.ok){const message=await r.text();throw Error(message||'Markdown export could not be created ('+r.status+').')}const data=await r.arrayBuffer(),url=URL.createObjectURL(new Blob([data],{type:'application/zip'}));if(markdownUrl)URL.revokeObjectURL(markdownUrl);markdownUrl=url;$('#markdown-download').href=url;$('#markdown-panel').hidden=false;$('#markdown-panel').focus()}catch(e){$('#freshness').textContent=e.message}finally{button.disabled=false}};
$('#security-state').textContent=SNAPSHOT?'Snapshot':(REQUIRE_KEY?'Access key on':'Access key off');
if(SNAPSHOT){render(SNAPSHOT);$('#app').classList.remove('hidden');$('#freshness').textContent='Snapshot · '+new Date(SNAPSHOT.generated).toLocaleString();$('#refresh').classList.add('hidden');$('#export').classList.add('hidden');$('#export-md').classList.add('hidden')}else{if(REQUIRE_KEY)$('#login').classList.remove('hidden');else load();setInterval(()=>{if(key||!REQUIRE_KEY)load()},5000)}
</script></body></html>'''


def page(snapshot=None, require_key=False):
    # Escaping '<' prevents a file containing </script> from escaping the data block.
    payload = json.dumps(snapshot, ensure_ascii=True).replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026')
    return PAGE.replace('__SNAPSHOT__', payload).replace('__REQUIRE_KEY__', 'true' if require_key else 'false').encode('utf-8')


def serve(directory: Path, root: Path, host: str, port: int, artifacts=(), require_key=False):
    token = secrets.token_urlsafe(24) if require_key else None
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # Never log access keys or document contents.
        def send(self, status, body, content_type, disposition=None):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            if disposition:
                self.send_header('Content-Disposition', disposition)
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://arena.ai https://*.arena.ai")
            self.end_headers()
            self.wfile.write(body)
        def do_GET(self):
            path = urlsplit(self.path).path
            if path == '/':
                return self.send(200, page(require_key=require_key), 'text/html; charset=utf-8')
            if path not in ('/api/report', '/snapshot', '/markdown.zip'):
                return self.send(404, b'Not found', 'text/plain')
            if token is not None and not hmac.compare_digest(self.headers.get('X-Planman-Key', '').encode('utf-8'), token.encode('ascii')):
                return self.send(401, b'Unauthorized', 'text/plain')
            try:
                if path == '/markdown.zip':
                    try:
                        archive = markdown_archive(directory, root)
                    except ValueError as e:
                        return self.send(409, str(e).encode('utf-8'), 'text/plain; charset=utf-8')
                    return self.send(200, archive, 'application/zip', 'attachment; filename="planman-markdown.zip"')
                data = collect(directory, root, artifacts)
                if path == '/snapshot':
                    return self.send(200, page(data), 'text/html; charset=utf-8')
                return self.send(200, json.dumps(data, ensure_ascii=True).encode(), 'application/json; charset=utf-8')
            except (OSError, ValueError):
                return self.send(503, b'Plan unavailable', 'text/plain')
    server = ThreadingHTTPServer((host, port), Handler)
    print(f'Planman briefing listening on {host}:{server.server_port}', flush=True)
    if token:
        print(f'Access key: {token}', flush=True)
        print('Read-only. Anyone with the access key and network access can read the selected files.', flush=True)
    else:
        print('Access key OFF: anyone who can reach this server can read and export the selected files.', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', type=Path, default=Path.cwd(), help='Project root (default: cwd)')
    parser.add_argument('--host', default='127.0.0.1', help='Bind address; use 0.0.0.0 only for a trusted preview')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--access-key', action='store_true', help='Require a randomly generated access key')
    parser.add_argument('--artifact', action='append', default=[], help='Additional project-relative Markdown file (repeat up to 10 times)')
    args = parser.parse_args()
    try:
        root = Path(os.environ.get('PWF_PLAN_ROOT') or args.project).resolve()
        directory = resolve(args.project)
        artifacts = validate_artifacts(args.artifact)
        if collect(directory, root, artifacts)['documents'][0]['state'] != 'readable':
            raise ValueError('Selected task_plan.md is missing, unreadable or excluded.')
        serve(directory, root, args.host, args.port, artifacts, args.access_key)
    except (ValueError, OSError, subprocess.SubprocessError) as e:
        print(f'Planman: {e}', file=sys.stderr)
        return 1
    return 0

if __name__ == '__main__':
    sys.exit(main())
