#!/usr/bin/env python3
"""Reproduce Home's private pnpm backports from committed, reviewed Core sources, offline."""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
PATCHES = ROOT / 'patches'
BASE = '73788992aeb44b667b4e687586d69317c2432cee'
BEFORE_SECURITY = 'cccdb7fa3347a09fa1c2451981fe65e74896efda'
REVIEW = PATCHES / 'runtime-review.json'
BASES = json.loads((PATCHES / 'runtime-bases.json').read_text())

def digest(data):
    return sha256(data).hexdigest()

def tree(files):
    return digest(''.join(f'{p}\0{digest(data)}\n' for p, data in sorted(files.items())).encode())

def require(ok, message):
    if not ok:
        raise SystemExit(message)

def git(repo, *args):
    return subprocess.check_output(['git', '-C', repo, *args])

def compile_dist(root):
    subprocess.run(['node', ROOT/'node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json',
                    '--incremental', 'false'], cwd=root, check=True)
    dist = root/'dist'
    result = {file.relative_to(dist).as_posix(): file.read_bytes() for file in dist.rglob('*')
              if file.is_file() and file.name.endswith(('.js', '.d.ts'))}
    shutil.rmtree(dist)
    return result

def backport(repo, revision, name, tmp):
    prefix = 'packages/' + name
    root = tmp / prefix
    root.mkdir(parents=True)
    (root/'node_modules').symlink_to(repo/prefix/'node_modules', target_is_directory=True)
    if name == 'provenance-node':
        # Only the immutable, pre-change conformance fixture needs this type
        # declaration to reproduce its base. No evaluator is run or packaged.
        (root/'src').mkdir(exist_ok=True)
        local = root/'src/node_modules/@agenticprimitives'
        local.mkdir(parents=True)
        (local/'evaluation').symlink_to(repo/'packages/evaluation', target_is_directory=True)
    src = prefix + '/src'
    files = git(repo, 'ls-tree', '-r', '--name-only', BASE, src).decode().splitlines()
    for f in files + [prefix + '/tsconfig.json', prefix + '/tsconfig.build.json', prefix + '/package.json']:
        (tmp/f).parent.mkdir(parents=True, exist_ok=True)
        (tmp/f).write_bytes(git(repo, 'show', BASE + ':' + f))
    base = compile_dist(root)
    require(tree({p: data for p, data in base.items() if p.endswith('.js')}) == BASES[name]['originalJS'],
            'Rebuilt base differs from installed ' + name)
    require(tree({p: data for p, data in base.items() if p.endswith('.d.ts')}) == BASES[name]['originalTypes'],
            'Rebuilt declarations differ from installed ' + name)
    changes = git(repo, 'diff', '--no-renames', '--name-only', BEFORE_SECURITY, revision, '--', src).decode().splitlines()
    require(changes, 'No security changes for ' + name)
    for f in changes:
        require(re.fullmatch(re.escape(src) + r'/[a-zA-Z0-9_/-]+\.ts', f), 'Review unexpected path ' + f)
        dest = tmp/f
        reviewed = git(repo, 'show', revision + ':' + f)
        if dest.exists():
            parent = git(repo, 'show', BEFORE_SECURITY + ':' + f)
            if dest.read_bytes() != parent:
                # The pinned harness predates extraction of a browser-only subpath.
                # Merge just the security edits. Never revert or add unrelated refactors.
                (tmp/'parent').write_bytes(parent)
                (tmp/'reviewed').write_bytes(reviewed)
                reviewed = git(tmp, 'merge-file', '-p', dest, tmp/'parent', tmp/'reviewed')
        else:
            old = git(repo, 'ls-tree', BEFORE_SECURITY, '--', f)
            require(not old, 'Source absent from pinned package: ' + f)
            dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(reviewed)
    if name == 'provenance-node':
        shutil.rmtree(root/'src/node_modules')
    updated = compile_dist(root)
    require(base.keys() <= updated.keys(), 'Review removed runtime files for ' + name)
    work = tmp / ('delta-' + name)
    changed = []
    for path, data in sorted(updated.items()):
        if data == base.get(path):
            continue
        changed.append(path)
        # Packages ship maps but no sources. Disconnect stale map URLs on modified files.
        updated[path] = re.sub(rb'(?m)^//# sourceMappingURL=[^\n]*\n?$', b'', data)
        for side, content in [('a', base.get(path)), ('b', updated[path])]:
            if content is not None:
                out = work / side / 'dist' / path
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(content)
    manifests = {}
    if name in ('provenance', 'provenance-node'):
        # Reproduce the registry manifest from the base checkout. The hashes
        # in runtime-bases.json came from the original public archives.
        m = json.loads((root / 'package.json').read_text())
        m['scripts'] = m.pop('scripts')
        if name == 'provenance-node':
            deps = m['dependencies']
            for dep, version in [('evaluation','0.0.0-alpha.13'), ('provenance','0.0.0-alpha.7'), ('ontology','1.0.0-alpha.50')]:
                key = '@agenticprimitives/' + dep
                require(deps.pop(key) == 'workspace:*', 'Unexpected base dependency')
                deps[key] = version
        def serialize():
            return json.dumps(m, indent=2, ensure_ascii=False).encode()
        original = serialize()
        require(digest(original) == BASES[name]['manifest'], 'Published manifest differs for ' + name)
        desired = json.loads(git(repo, 'show', revision + ':' + prefix + '/package.json'))
        if name == 'provenance':
            m['exports']['./observations'] = desired['exports']['./observations']
        else:
            require('@agenticprimitives/evaluation' not in desired['dependencies'], 'Review dependency closure')
            del m['dependencies']['@agenticprimitives/evaluation']
        for side, content in [('a', original), ('b', serialize())]:
            (work/side).mkdir(parents=True, exist_ok=True)
            (work/side/'package.json').write_bytes(content)
        manifests['installedManifest'] = digest(serialize())
    patch = subprocess.run(['git', '-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-prefix',
                            '--no-ext-diff', '--no-textconv', '--no-color', '--diff-algorithm=myers',
                            '--abbrev=12', '--unified=2', 'a', 'b'], cwd=work, stdout=subprocess.PIPE)
    require(patch.returncode == 1, 'Could not generate diff for ' + name)
    js = {p: data for p, data in updated.items() if p.endswith('.js')}
    # Git's no-index form uses b/ twice for new files. pnpm requires a/ and b/.
    body = patch.stdout.replace(b'diff --git b/dist/', b'diff --git a/dist/')
    return body, dict(sourceFiles=changes, changedFiles=changed, originalJS=BASES[name]['originalJS'],
                              installedJS=tree(js), installedTypes=tree({p: data for p, data in updated.items() if p.endswith('.d.ts')}),
                              patchSHA256=digest(body), **manifests)

def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('core', type=Path)
    parser.add_argument('--revision', help='New reviewed Core commit, only with --write')
    parser.add_argument('--write', action='store_true', help='Update patches and review metadata')
    args = parser.parse_args()
    repo = args.core.resolve()
    require(not args.revision or args.write, 'Use --write only after reviewing a new commit')
    revision = args.revision or json.loads(REVIEW.read_text())['revision']
    require(re.fullmatch('[a-f0-9]{40}', revision), 'Supply the full reviewed Core commit ID')
    git(repo, 'merge-base', '--is-ancestor', BEFORE_SECURITY, revision)
    compiler = json.loads((ROOT/'node_modules/typescript/package.json').read_text())['version']
    require(compiler == '5.7.3', 'Unexpected TypeScript version')
    metadata = dict(base=BASE, beforeSecurity=BEFORE_SECURITY, revision=revision, typescript=compiler, packages={})
    result = {}
    with TemporaryDirectory(prefix='.review-', dir=ROOT/'node_modules') as d:
        tmp = Path(d)
        (tmp/'node_modules').symlink_to(repo/'node_modules', target_is_directory=True)
        (tmp/'tsconfig.base.json').write_bytes(git(repo, 'show', BASE + ':tsconfig.base.json'))
        for name in BASES:
            if name == 'audit':
                continue
            patch, info = backport(repo, revision, name, tmp)
            result[name + '.patch'] = patch
            metadata['packages'][name] = info
            print(name, ', '.join(info['changedFiles']), flush=True)
    result[REVIEW.name] = (json.dumps(metadata, indent=2) + '\n').encode()
    for name, data in result.items():
        if args.write:
            (PATCHES/name).write_bytes(data)
        else:
            require((PATCHES/name).read_bytes() == data, 'Review mismatch in ' + name)
    print('Generated runtime patches' if args.write else 'Runtime patches reproduced exactly')

if __name__ == '__main__':
    main()
