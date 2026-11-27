"""Sort X Photo Saver files that no name rule could place, by comparing faces with the
already-sorted person folders. Runs locally; nothing is uploaded. Video frames are decoded
in memory through an ffmpeg pipe, never written to disk.

  python face_sort.py BASE                    # check accuracy on the sorted folders, write plan.json
  python face_sort.py BASE --apply            # move the files listed in plan.json
  python face_sort.py classify BASE FILE...   # one post's files in BASE: print {"folder": name or null}

Models, the feature cache and plan.json live in XPS_FACE_HOME. Its models/ folder holds the two
OpenCV zoo models: face_detection_yunet_2023mar.onnx and face_recognition_sface_2021dec.onnx.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
FACE_HOME = Path(os.environ.get('XPS_FACE_HOME', r'C:\Users\10072\Documents\Codex\face-sort'))
FFMPEG = os.environ.get('XPS_FFMPEG', r'C:\Users\10072\AppData\Local\Microsoft\WinGet\Packages'
                        r'\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.0.2-full_build\bin\ffmpeg.exe')
IDOLS = HERE.parent / 'idols.js'
CACHE = FACE_HOME / 'features-cache.npy.npz'
MULTIPLE = '여러명'
# Same pattern as video-host.cjs savedName: only files this extension made are touched.
SAVED = re.compile(r'^(@[A-Za-z0-9_]{1,32}|X)(?:_(.*?))?_(?:사진|영상)\d{2}(?:_\d{4}-\d{2}-\d{2})?_\d{1,24}'
                   r'(?: \(\d+\))?\.(jpg|png|webp|gif|mp4)$')
VIDEO = {'mp4', 'gif'}
MAX_SIDE = 1280
MIN_FACE = 60          # px on the resized image; smaller faces are too blurry to compare
TOP_K = 5              # a person's score is the mean of the K closest reference faces


def group_folders():
    """Group folders (블랙핑크, 에스파, ...) hold several people, so they cannot be references."""
    text = IDOLS.read_text(encoding='utf-8')
    names = set(re.findall(r"name: '([^']+)'", text))
    names |= set(re.findall(r"group: \['([^']+)'", text))
    return names | {MULTIPLE}


def read_image(path):
    data = np.fromfile(str(path), dtype=np.uint8)   # imread cannot open non-ASCII Windows paths
    return cv2.imdecode(data, cv2.IMREAD_COLOR)


def duration(path):
    probe = subprocess.run([FFMPEG, '-hide_banner', '-i', str(path)], capture_output=True, text=True,
                           encoding='utf-8', errors='replace')
    match = re.search(r'Duration: (\d+):(\d+):([\d.]+)', probe.stderr)
    return int(match[1]) * 3600 + int(match[2]) * 60 + float(match[3]) if match else 0


def video_frames(path, count=5):
    length = duration(path)
    points = [length * (i + 1) / (count + 1) for i in range(count)] if length > 0 else [0]
    for at in points:
        out = subprocess.run([FFMPEG, '-hide_banner', '-loglevel', 'error', '-ss', f'{at:.2f}', '-i', str(path),
                              '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'],
                             capture_output=True)
        if out.stdout:
            frame = cv2.imdecode(np.frombuffer(out.stdout, np.uint8), cv2.IMREAD_COLOR)
            if frame is not None:
                yield frame


class Faces:
    def __init__(self):
        self.detector = cv2.FaceDetectorYN.create(str(FACE_HOME / 'models/face_detection_yunet_2023mar.onnx'),
                                                  '', (320, 320), 0.85, 0.3, 50)
        self.recognizer = cv2.FaceRecognizerSF.create(
            str(FACE_HOME / 'models/face_recognition_sface_2021dec.onnx'), '')

    def features(self, image):
        """Unit-length feature for every face big enough to compare, largest first."""
        if image is None:
            return []
        scale = MAX_SIDE / max(image.shape[:2])
        if scale < 1:
            image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
        self.detector.setInputSize((image.shape[1], image.shape[0]))
        _, faces = self.detector.detect(image)
        if faces is None:
            return []
        result = []
        for face in sorted(faces, key=lambda f: -f[2] * f[3]):
            if min(face[2], face[3]) < MIN_FACE:
                continue
            feature = self.recognizer.feature(self.recognizer.alignCrop(image, face)).flatten()
            result.append(feature / np.linalg.norm(feature))
        return result


def file_features(faces, path, cache):
    key = f'{path}|{path.stat().st_mtime_ns}'
    if key not in cache:
        ext = path.suffix[1:].lower()
        frames = list(video_frames(path)) if ext in VIDEO else [read_image(path)]
        cache[key] = [faces.features(frame) for frame in frames]
    return cache[key]


def load_cache():
    if not CACHE.exists():
        return {}
    return np.load(CACHE, allow_pickle=True)['cache'].item()


def save_cache(cache):
    # Write then rename, so a second run at the same time never reads a half-written cache.
    temporary = CACHE.with_name(f'{CACHE.stem}.{os.getpid()}.tmp.npz')
    np.savez(temporary, cache=np.array(cache, dtype=object))
    os.replace(temporary, CACHE)


def read_folders(base, faces, cache):
    """(person, path, features) for files in person folders, and the loose files in base."""
    skip = group_folders()
    sorted_entries, loose = [], []
    for child in sorted(base.iterdir()):
        if child.is_dir() and child.name not in skip:
            for path in sorted(child.iterdir()):
                if path.is_file() and SAVED.match(path.name):
                    sorted_entries.append((child.name, path, file_features(faces, path, cache)))
        elif child.is_file() and SAVED.match(child.name):
            loose.append(child)
    return sorted_entries, loose


def score(feature, refs):
    """Per person: mean cosine similarity of the TOP_K closest reference faces."""
    return {person: float(np.sort(matrix @ feature)[-TOP_K:].mean()) for person, matrix in refs.items()}


def decide(per_frame, refs, threshold, margin):
    """One person for the file(s), MULTIPLE for clearly several, or None."""
    votes = Counter()
    frames_with_face = 0
    for faces_in_frame in per_frame:
        seen = set()
        for feature in faces_in_frame:
            ranked = sorted(score(feature, refs).items(), key=lambda item: -item[1])
            if len(ranked) < 2:
                continue
            (best, top), (_, second) = ranked[0], ranked[1]
            if top >= threshold and top - second >= margin:
                seen.add(best)
        if faces_in_frame:
            frames_with_face += 1
        votes.update(seen)
    if not votes:
        return None
    need = 1 if frames_with_face <= 2 else max(2, round(frames_with_face * 0.4))
    people = [person for person, count in votes.items() if count >= need]
    if len(people) > 1:
        return MULTIPLE
    return people[0] if people else None


def build_refs(entries, min_refs):
    """First face of each sorted file. Drop the 20% least typical faces per person (likely
    misfiled or a second person), then keep people with at least min_refs faces."""
    raw = defaultdict(list)
    for person, path, per_frame in entries:
        for faces_in_frame in per_frame:
            if faces_in_frame:
                raw[person].append((path, faces_in_frame[0]))
    refs, owners = {}, {}
    for person, items in raw.items():
        matrix = np.array([feature for _, feature in items])
        centre = matrix.mean(axis=0)
        typical = matrix @ (centre / np.linalg.norm(centre))
        keep = typical >= np.quantile(typical, 0.2) if len(items) >= 5 else np.ones(len(items), bool)
        if keep.sum() >= min_refs:
            refs[person] = matrix[keep]
            owners[person] = [path for (path, _), k in zip(items, keep) if k]
    return refs, owners


def check_accuracy(entries, refs, owners, threshold, margin):
    """Leave one file out: classify each sorted file against the other files' faces."""
    right = wrong = unsure = 0
    for person, path, per_frame in entries:
        if person not in refs:
            continue
        held = {p: (m if p != person else m[[o != path for o in owners[p]]]) for p, m in refs.items()}
        if len(held[person]) < TOP_K:
            continue
        guess = decide(per_frame, held, threshold, margin)
        if guess is None:
            unsure += 1
        elif guess == person:
            right += 1
        elif guess != MULTIPLE:
            wrong += 1
    return right, wrong, unsure


def unique_target(folder, name):
    stem, ext = os.path.splitext(name)
    stem = re.sub(r' \(\d+\)$', '', stem)
    for copy in range(1000):
        target = folder / (stem + (f' ({copy})' if copy else '') + ext)
        if not target.exists():
            return target
    raise RuntimeError('too many copies of ' + name)


def classify(base, names, min_refs, threshold, margin):
    """One post's files: every photo and video frame together decide a single folder."""
    files = [base / name for name in names]
    if not files or any(not SAVED.match(p.name) or p.parent != base or not p.is_file() for p in files):
        raise SystemExit('bad file')
    faces = Faces()
    cache = load_cache()
    sorted_entries, _ = read_folders(base, faces, cache)
    per_frame = [frame for path in files for frame in file_features(faces, path, cache)]
    save_cache(cache)
    refs, _ = build_refs(sorted_entries, min_refs)
    return decide(per_frame, refs, threshold, margin) if refs else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('base', type=Path)
    parser.add_argument('files', nargs='*')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--min-refs', type=int, default=10)
    parser.add_argument('--threshold', type=float, default=0.45)
    parser.add_argument('--margin', type=float, default=0.06)
    if sys.argv[1:2] == ['classify']:
        args = parser.parse_args(sys.argv[2:])
        folder = classify(args.base, args.files[:8], args.min_refs, args.threshold, args.margin)
        print(json.dumps({'folder': folder}, ensure_ascii=False))
        return
    args = parser.parse_args()
    plan_path = FACE_HOME / 'plan.json'

    if args.apply:
        plan = json.loads(plan_path.read_text(encoding='utf-8'))
        moved = 0
        for item in plan['moves']:
            source = args.base / item['file']
            if not source.is_file():
                continue
            target_dir = args.base / item['folder']
            target_dir.mkdir(exist_ok=True)
            target = unique_target(target_dir, source.name)
            shutil.copy2(source, target)            # copy, check, then remove: never lose a file
            if target.stat().st_size == source.stat().st_size:
                source.unlink()
                moved += 1
        print(json.dumps({'moved': moved}, ensure_ascii=False))
        return

    faces = Faces()
    cache = load_cache()
    sorted_entries, loose = read_folders(args.base, faces, cache)
    print(f'references read: {len(sorted_entries)} files', file=sys.stderr)
    loose_features = [(path, file_features(faces, path, cache)) for path in loose]
    save_cache(cache)

    refs, owners = build_refs(sorted_entries, args.min_refs)
    right, wrong, unsure = check_accuracy(sorted_entries, refs, owners, args.threshold, args.margin)
    moves = []
    for path, per_frame in loose_features:
        folder = decide(per_frame, refs, args.threshold, args.margin)
        if folder:
            moves.append({'file': path.name, 'folder': folder})
    plan = {'people': {p: len(m) for p, m in sorted(refs.items(), key=lambda i: -len(i[1]))},
            'check': {'right': right, 'wrong': wrong, 'unsure': unsure},
            'loose': len(loose), 'no_face': sum(1 for _, f in loose_features if not any(f)),
            'moves': moves, 'by_folder': dict(Counter(m['folder'] for m in moves).most_common())}
    plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding='utf-8')
    print(json.dumps({k: v for k, v in plan.items() if k != 'moves'}, ensure_ascii=False))


if __name__ == '__main__':
    main()
