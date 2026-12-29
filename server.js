#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { URL } = require('node:url');

const pkg = require('./package.json');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_DIFF_BYTES = 2 * 1024 * 1024; // 2MB single file diff limit
const MAX_BUFFER = 20 * 1024 * 1024; // 20MB git output buffer

function parseArgs(argv) {
  const positional = [];
  let port = Number(process.env.PORT || 3456);
  let openBrowser = true;
  let explicitPath = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--port=')) {
      const p = Number(arg.slice('--port='.length));
      if (Number.isInteger(p) && p >= 0 && p <= 65535) port = p;
    } else if (arg === '--port' || arg === '-p') {
      const next = argv[++i];
      const p = Number(next);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) port = p;
    } else if (arg === '--open' || arg === '-o') {
      openBrowser = true;
    } else if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '--version' || arg === '-v') {
      console.log(pkg.version);
      process.exit(0);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          `branch-diff-viewer v${pkg.version}`,
          '轻量零依赖本地 Git 分支差异查看工具',
          '',
          'Usage:',
          '  branch-diff-viewer [repoOrFolderPath] [baseBranch] [targetBranch] [options]',
          '  bdv [repoOrFolderPath] [baseBranch] [targetBranch] [options]',
          '',
          'Options:',
          '  -p, --port <port>   指定监听端口 (默认: 3456，占用时自动切换空闲端口)',
          '  -o, --open          启动后自动打开浏览器 (默认开启)',
          '      --no-open       仅启动服务，不自动打开浏览器',
          '  -v, --version       查看版本号',
          '  -h, --help          查看帮助信息',
          '',
          'Examples:',
          '  npx branch-diff-viewer',
          '  npx branch-diff-viewer ./src main feat/demo -p 4000',
          '  bdv /path/to/repo --no-open',
        ].join('\n')
      );
      process.exit(0);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }

  if (positional[0]) explicitPath = true;

  return {
    initialPath: positional[0] ? path.resolve(positional[0]) : '',
    explicitPath,
    initialBase: positional[1] || '',
    initialTarget: positional[2] || '',
    port,
    openBrowser,
  };
}

const config = parseArgs(process.argv.slice(2));

function execGit(cwd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd,
        maxBuffer: options.maxBuffer || MAX_BUFFER,
        encoding: 'utf8',
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const message = (stderr || err.message || 'git command failed').trim();
          const e = new Error(message);
          e.code = err.code;
          e.stdout = stdout;
          e.stderr = stderr;
          return reject(e);
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

function normalizePath(p) {
  return p.split(path.sep).join('/');
}

async function resolveRepo(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') {
    throw new Error('请输入有效的文件夹路径');
  }
  const abs = path.resolve(inputPath.trim().replace(/^~(?=$|\/|\\)/, os.homedir()));
  let stat;
  try {
    stat = await fs.promises.stat(abs);
  } catch {
    throw new Error(`路径不存在: ${abs}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`不是文件夹: ${abs}`);
  }

  let rootOut;
  try {
    const res = await execGit(abs, ['rev-parse', '--show-toplevel']);
    rootOut = res.stdout.trim();
  } catch {
    throw new Error(`该目录不是 Git 仓库（且不在任何 Git 仓库内）: ${abs}`);
  }

  const root = path.resolve(rootOut);
  const rel = path.relative(root, abs);
  const subpath = rel && rel !== '.' && !rel.startsWith('..') ? normalizePath(rel) : '';

  return { root, subpath, input: abs };
}

function getRangeExpr(base, target, mode) {
  return mode === 'double' ? `${base}..${target}` : `${base}...${target}`;
}

async function resolveCompareStartRef(root, base, target, mode) {
  if (mode === 'double') return base;
  try {
    const res = await execGit(root, ['merge-base', base, target]);
    const mb = res.stdout.trim();
    return mb || base;
  } catch {
    return base;
  }
}

async function getUntrackedFiles(root, subpath) {
  const pathArgs = subpath ? ['--', subpath] : [];
  try {
    const { stdout } = await execGit(root, ['ls-files', '--others', '--exclude-standard', ...pathArgs]);
    return stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function inspectUntrackedFile(root, relPath) {
  const abs = path.resolve(root, relPath);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    return { binary: false, additions: 0, lines: [] };
  }
  let buf;
  try {
    buf = await fs.promises.readFile(abs);
  } catch {
    return { binary: false, additions: 0, lines: [] };
  }
  const sample = buf.subarray(0, 8192);
  const isBinary = sample.includes(0);
  if (isBinary) {
    return { binary: true, additions: 0, lines: [] };
  }
  const truncated = buf.length > MAX_DIFF_BYTES;
  const text = (truncated ? buf.subarray(0, MAX_DIFF_BYTES) : buf).toString('utf8');
  if (!text.length) {
    return { binary: false, additions: 0, lines: [], truncated, raw: '' };
  }
  const split = text.split(/\r?\n/);
  if (text.endsWith('\n') && split[split.length - 1] === '') split.pop();
  return {
    binary: false,
    additions: split.length,
    lines: split,
    truncated,
    raw: text,
  };
}

function buildUntrackedDiffResult(relPath, info) {
  if (info.binary) {
    return {
      headers: [`new file mode 100644`, `Binary files /dev/null and b/${relPath} differ`],
      hunks: [],
      isBinary: true,
      truncated: false,
      raw: '',
    };
  }
  const lineCount = info.lines.length;
  const hunks = lineCount
    ? [
        {
          header: `@@ -0,0 +1,${lineCount} @@`,
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: lineCount,
          context: '',
          lines: info.lines.map((content, idx) => ({
            type: 'add',
            content,
            oldNum: null,
            newNum: idx + 1,
          })),
        },
      ]
    : [];
  const raw =
    `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n` +
    (lineCount ? `@@ -0,0 +1,${lineCount} @@\n` + info.lines.map((l) => `+${l}`).join('\n') + '\n' : '');
  return {
    headers: [`diff --git a/${relPath} b/${relPath}`, 'new file mode 100644'],
    hunks,
    isBinary: false,
    truncated: !!info.truncated,
    raw: raw.length <= 512 * 1024 ? raw : '',
  };
}

function assertSafeRef(ref, label) {
  if (!ref || typeof ref !== 'string' || !ref.trim()) {
    throw new Error(`请选择 ${label}`);
  }
  const trimmed = ref.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`非法的 ${label} 名称: ${trimmed}`);
  }
  return trimmed;
}

function sanitizeSubpath(subpath) {
  if (!subpath || typeof subpath !== 'string') return '';
  return subpath.trim().replace(/^[./\\]+/, '').replace(/\\+/g, '/').replace(/\/+$/, '');
}

async function getRepoInfo(inputPath) {
  const { root, subpath, input } = await resolveRepo(inputPath);

  const [currentRes, branchesRes, tagsRes] = await Promise.all([
    execGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ({ stdout: '' })),
    execGit(root, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)\t%(refname:short)\t%(objectname:short)\t%(committerdate:relative)\t%(subject)',
      'refs/heads',
      'refs/remotes',
    ]),
    execGit(root, [
      'for-each-ref',
      '--sort=-creatordate',
      '--count=50',
      '--format=%(refname:short)\t%(objectname:short)\t%(creatordate:relative)',
      'refs/tags',
    ]).catch(() => ({ stdout: '' })),
  ]);

  const currentBranch = currentRes.stdout.trim();
  const localBranches = [];
  const remoteBranches = [];

  for (const line of branchesRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [fullRef, name, hash, relativeDate, subject] = line.split('\t');
    if (fullRef.endsWith('/HEAD')) continue;
    const item = {
      name,
      fullRef,
      hash: hash || '',
      date: relativeDate || '',
      subject: subject || '',
      type: fullRef.startsWith('refs/remotes/') ? 'remote' : 'local',
    };
    if (item.type === 'local') localBranches.push(item);
    else remoteBranches.push(item);
  }

  const tags = [];
  for (const line of tagsRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name, hash, date] = line.split('\t');
    tags.push({ name, hash: hash || '', date: date || '', type: 'tag' });
  }

  return {
    root,
    name: path.basename(root),
    input,
    subpath,
    currentBranch,
    localBranches,
    remoteBranches,
    tags,
  };
}

function parseNameStatus(output) {
  const map = new Map();
  const files = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const rawStatus = parts[0] || 'M';
    const status = rawStatus[0];
    let oldPath = '';
    let filePath = '';

    if ((status === 'R' || status === 'C') && parts.length >= 3) {
      oldPath = parts[1];
      filePath = parts[2];
    } else if (parts.length >= 2) {
      filePath = parts[1];
      oldPath = filePath;
    } else {
      continue;
    }

    const entry = {
      path: filePath,
      oldPath: status === 'R' || status === 'C' ? oldPath : '',
      status,
      rawStatus,
      additions: 0,
      deletions: 0,
      binary: false,
    };
    files.push(entry);
    map.set(filePath, entry);
  }
  return { files, map };
}

function parseNumstat(output, fileMap) {
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [addStr, delStr, ...rest] = parts;
    const rawPath = rest.join('\t');

    let target = fileMap.get(rawPath);
    if (!target) {
      // Handle rename format like "dir/{old => new}/file" or "old => new"
      for (const [k, v] of fileMap.entries()) {
        if (rawPath.endsWith(k) || rawPath.includes(' => ') && rawPath.endsWith(path.basename(k))) {
          if (v.oldPath && rawPath.includes(' => ')) {
            target = v;
            break;
          }
        }
      }
    }

    const isBinary = addStr === '-' || delStr === '-';
    const additions = isBinary ? 0 : Number(addStr) || 0;
    const deletions = isBinary ? 0 : Number(delStr) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;

    if (target) {
      target.additions = additions;
      target.deletions = deletions;
      target.binary = isBinary;
    }
  }

  return { totalAdditions, totalDeletions };
}

function parseUnifiedDiff(raw) {
  const lines = raw.split(/\r?\n/);
  const hunks = [];
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;
  let isBinary = false;
  const headers = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[3]);
        currentHunk = {
          header: line,
          oldStart: Number(m[1]),
          oldLines: m[2] === undefined ? 1 : Number(m[2]),
          newStart: Number(m[3]),
          newLines: m[4] === undefined ? 1 : Number(m[4]),
          context: (m[5] || '').trim(),
          lines: [],
        };
        hunks.push(currentHunk);
        continue;
      }
    }

    if (!currentHunk) {
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        isBinary = true;
      }
      if (line) headers.push(line);
      continue;
    }

    if (line.startsWith('+')) {
      currentHunk.lines.push({
        type: 'add',
        content: line.slice(1),
        oldNum: null,
        newNum: newLine++,
      });
    } else if (line.startsWith('-')) {
      currentHunk.lines.push({
        type: 'del',
        content: line.slice(1),
        oldNum: oldLine++,
        newNum: null,
      });
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({
        type: 'context',
        content: line.slice(1),
        oldNum: oldLine++,
        newNum: newLine++,
      });
    } else if (line.startsWith('\\ No newline at end of file')) {
      currentHunk.lines.push({
        type: 'meta',
        content: line.slice(2),
        oldNum: null,
        newNum: null,
      });
    }
  }

  return { headers, hunks, isBinary };
}

async function listDirectory(dirParam) {
  const target = dirParam
    ? path.resolve(dirParam.trim().replace(/^~(?=$|\/|\\)/, os.homedir()))
    : os.homedir();

  let stat;
  try {
    stat = await fs.promises.stat(target);
  } catch {
    throw new Error(`目录不存在: ${target}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`不是目录: ${target}`);
  }

  const dirents = await fs.promises.readdir(target, { withFileTypes: true });
  const dirs = [];

  await Promise.all(
    dirents.map(async (d) => {
      if (!d.isDirectory()) return;
      if (d.name === 'node_modules' || d.name === '.git') return;
      const fullPath = path.join(target, d.name);
      let isRepo = false;
      try {
        await fs.promises.access(path.join(fullPath, '.git'));
        isRepo = true;
      } catch {
        isRepo = false;
      }
      dirs.push({ name: d.name, path: fullPath, isRepo, hidden: d.name.startsWith('.') });
    })
  );

  dirs.sort((a, b) => {
    if (a.isRepo !== b.isRepo) return a.isRepo ? -1 : 1;
    if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  const parent = path.dirname(target);
  let currentIsRepo = false;
  try {
    await execGit(target, ['rev-parse', '--show-toplevel']);
    currentIsRepo = true;
  } catch {
    currentIsRepo = false;
  }

  return {
    current: target,
    parent: parent !== target ? parent : null,
    currentIsRepo,
    dirs,
  };
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;

  if (pathname === '/api/info') {
    let initialPath = config.initialPath;
    if (!config.explicitPath) {
      try {
        await execGit(process.cwd(), ['rev-parse', '--show-toplevel']);
        initialPath = process.cwd();
      } catch {
        initialPath = '';
      }
    }
    return sendJson(res, 200, {
      version: pkg.version,
      initialPath,
      initialBase: config.initialBase,
      initialTarget: config.initialTarget,
      home: os.homedir(),
      platform: process.platform,
    });
  }

  if (pathname === '/api/browse') {
    const dir = urlObj.searchParams.get('dir') || '';
    const data = await listDirectory(dir);
    return sendJson(res, 200, data);
  }

  if (pathname === '/api/repo') {
    const repoPath = urlObj.searchParams.get('path') || '';
    const info = await getRepoInfo(repoPath);
    return sendJson(res, 200, info);
  }

  if (pathname === '/api/commits') {
    const repoPath = urlObj.searchParams.get('repo') || '';
    const refParam = (urlObj.searchParams.get('ref') || '').trim();
    const search = (urlObj.searchParams.get('search') || '').trim();
    const limitParam = Number(urlObj.searchParams.get('limit') || 60);
    const limit = Number.isInteger(limitParam) && limitParam >= 1 && limitParam <= 300 ? limitParam : 60;

    const { root } = await resolveRepo(repoPath);
    const args = ['log', `--max-count=${limit}`, '--format=%H\t%h\t%an\t%ar\t%D\t%s'];
    if (refParam === '__ALL__') {
      args.push('--all');
    } else if (refParam && !refParam.startsWith('-')) {
      args.push(refParam);
    }

    if (search) {
      // Allow searching directly by commit hash or message/author
      if (/^[0-9a-fA-F]{4,40}$/.test(search)) {
        try {
          const { stdout: verified } = await execGit(root, ['rev-parse', '--verify', `${search}^{commit}`]);
          const fullHash = verified.trim();
          const { stdout } = await execGit(root, ['show', '--no-patch', '--format=%H\t%h\t%an\t%ar\t%D\t%s', fullHash]);
          const line = stdout.trim();
          if (line) {
            const [hash, shortHash, author, date, refs, ...subjectParts] = line.split('\t');
            return sendJson(res, 200, {
              commits: [{ hash, shortHash, author: author || '', date: date || '', refs: refs || '', subject: subjectParts.join('\t') }],
            });
          }
        } catch {
          // Fall through to grep search
        }
      }
      args.push('-i', `--grep=${search}`);
    }

    const { stdout } = await execGit(root, args);
    const commits = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash, shortHash, author, date, refs, ...subjectParts] = line.split('\t');
      commits.push({
        hash,
        shortHash,
        author: author || '',
        date: date || '',
        refs: refs || '',
        subject: subjectParts.join('\t'),
      });
    }
    return sendJson(res, 200, { commits });
  }

  if (pathname === '/api/repo-dirs') {
    const repoPath = urlObj.searchParams.get('repo') || '';
    const relDir = sanitizeSubpath(urlObj.searchParams.get('dir') || '');
    const base = (urlObj.searchParams.get('base') || '').trim();
    const target = (urlObj.searchParams.get('target') || '').trim();
    const mode = urlObj.searchParams.get('mode') === 'double' ? 'double' : 'triple';
    const includeWorktree = urlObj.searchParams.get('includeWorktree') === '1';

    const { root } = await resolveRepo(repoPath);
    const absDir = path.resolve(root, relDir || '.');
    if (absDir !== root && !absDir.startsWith(root + path.sep)) {
      throw new Error('非法的子目录路径');
    }

    let stat;
    try {
      stat = await fs.promises.stat(absDir);
    } catch {
      throw new Error(`子目录不存在: ${relDir}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`不是目录: ${relDir}`);
    }

    const dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    const dirs = [];
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      if (d.name === '.git' || d.name === 'node_modules') continue;
      const childRel = relDir ? `${relDir}/${d.name}` : d.name;
      dirs.push({
        name: d.name,
        path: childRel,
        hidden: d.name.startsWith('.'),
        changeCount: 0,
      });
    }

    // Optional: count changed files per immediate child directory for quick navigation
    if (base && target && !base.startsWith('-') && !target.startsWith('-')) {
      try {
        const diffTarget = includeWorktree
          ? [await resolveCompareStartRef(root, base, target, mode)]
          : [getRangeExpr(base, target, mode)];
        const args = ['diff', '--name-only', '-M', ...diffTarget, ...(relDir ? ['--', relDir] : [])];
        const { stdout } = await execGit(root, args);
        const untracked = includeWorktree ? await getUntrackedFiles(root, relDir) : [];
        const allLines = [...stdout.split(/\r?\n/), ...untracked];
        const counts = new Map();
        const prefix = relDir ? `${relDir}/` : '';
        for (const line of allLines) {
          if (!line.trim()) continue;
          const rest = prefix ? (line.startsWith(prefix) ? line.slice(prefix.length) : '') : line;
          const slashIdx = rest.indexOf('/');
          if (slashIdx > 0) {
            const top = rest.slice(0, slashIdx);
            counts.set(top, (counts.get(top) || 0) + 1);
          }
        }
        for (const d of dirs) {
          d.changeCount = counts.get(d.name) || 0;
        }
      } catch {
        // Ignore git errors when only browsing folders
      }
    }

    dirs.sort((a, b) => {
      if ((a.changeCount > 0) !== (b.changeCount > 0)) return a.changeCount > 0 ? -1 : 1;
      if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    return sendJson(res, 200, {
      root,
      dir: relDir,
      dirs,
    });
  }

  if (pathname === '/api/compare') {
    const repoPath = urlObj.searchParams.get('repo') || '';
    const base = assertSafeRef(urlObj.searchParams.get('base'), 'Base 分支');
    const target = assertSafeRef(urlObj.searchParams.get('target'), 'Target 分支');
    const mode = urlObj.searchParams.get('mode') === 'double' ? 'double' : 'triple';
    const ignoreWs = urlObj.searchParams.get('ignoreWhitespace') === '1';
    const includeWorktree = urlObj.searchParams.get('includeWorktree') === '1';
    const subpath = sanitizeSubpath(urlObj.searchParams.get('subpath') || '');

    const { root } = await resolveRepo(repoPath);
    const diffExpr = includeWorktree
      ? await resolveCompareStartRef(root, base, target, mode)
      : getRangeExpr(base, target, mode);
    const pathArgs = subpath ? ['--', subpath] : [];
    const wsArgs = ignoreWs ? ['-w'] : [];

    const [nameStatusRes, numstatRes, mergeBaseRes, logRes, untrackedList] = await Promise.all([
      execGit(root, ['diff', '--name-status', '-M', ...wsArgs, diffExpr, ...pathArgs]),
      execGit(root, ['diff', '--numstat', '-M', ...wsArgs, diffExpr, ...pathArgs]),
      execGit(root, ['merge-base', base, target]).catch(() => ({ stdout: '' })),
      execGit(root, [
        'log',
        '--max-count=100',
        '--format=%H\t%h\t%an\t%ar\t%s',
        `${base}..${target}`,
        ...pathArgs,
      ]).catch(() => ({ stdout: '' })),
      includeWorktree ? getUntrackedFiles(root, subpath) : Promise.resolve([]),
    ]);

    const { files, map } = parseNameStatus(nameStatusRes.stdout);
    let { totalAdditions, totalDeletions } = parseNumstat(numstatRes.stdout, map);

    if (includeWorktree && untrackedList.length) {
      const untrackedEntries = await Promise.all(
        untrackedList
          .filter((p) => !map.has(p))
          .map(async (relPath) => {
            const info = await inspectUntrackedFile(root, relPath);
            return {
              path: relPath,
              oldPath: '',
              status: 'A',
              rawStatus: 'A',
              additions: info.additions,
              deletions: 0,
              binary: info.binary,
              untracked: true,
            };
          })
      );
      for (const entry of untrackedEntries) {
        totalAdditions += entry.additions;
        files.push(entry);
      }
      files.sort((a, b) => a.path.localeCompare(b.path));
    }

    const commits = [];
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash, shortHash, author, date, ...subjectParts] = line.split('\t');
      commits.push({
        hash,
        shortHash,
        author: author || '',
        date: date || '',
        subject: subjectParts.join('\t'),
      });
    }

    return sendJson(res, 200, {
      root,
      base,
      target,
      mode,
      subpath,
      ignoreWhitespace: ignoreWs,
      includeWorktree,
      mergeBase: mergeBaseRes.stdout.trim(),
      stats: {
        fileCount: files.length,
        additions: totalAdditions,
        deletions: totalDeletions,
        commitCount: commits.length,
      },
      files,
      commits,
    });
  }

  if (pathname === '/api/diff') {
    const repoPath = urlObj.searchParams.get('repo') || '';
    const base = assertSafeRef(urlObj.searchParams.get('base'), 'Base 分支');
    const target = assertSafeRef(urlObj.searchParams.get('target'), 'Target 分支');
    const file = urlObj.searchParams.get('file') || '';
    const oldFile = urlObj.searchParams.get('oldFile') || '';
    const mode = urlObj.searchParams.get('mode') === 'double' ? 'double' : 'triple';
    const ignoreWs = urlObj.searchParams.get('ignoreWhitespace') === '1';
    const includeWorktree = urlObj.searchParams.get('includeWorktree') === '1';
    const isUntracked = urlObj.searchParams.get('untracked') === '1';
    const contextParam = Number(urlObj.searchParams.get('context') ?? 3);
    const context = Number.isInteger(contextParam) && contextParam >= 0 && contextParam <= 1000 ? contextParam : 3;

    if (!file) throw new Error('缺少 file 参数');

    const { root } = await resolveRepo(repoPath);

    if (includeWorktree && isUntracked) {
      const info = await inspectUntrackedFile(root, file);
      const parsed = buildUntrackedDiffResult(file, info);
      return sendJson(res, 200, {
        file,
        oldFile: '',
        base,
        target,
        mode,
        untracked: true,
        ...parsed,
      });
    }

    const diffExpr = includeWorktree
      ? await resolveCompareStartRef(root, base, target, mode)
      : getRangeExpr(base, target, mode);
    const args = ['diff', '-M', `--unified=${context}`, ...(ignoreWs ? ['-w'] : []), diffExpr, '--'];
    if (oldFile && oldFile !== file) args.push(oldFile, file);
    else args.push(file);

    const { stdout } = await execGit(root, args);
    const truncated = Buffer.byteLength(stdout, 'utf8') > MAX_DIFF_BYTES;
    const raw = truncated ? stdout.slice(0, MAX_DIFF_BYTES) : stdout;
    const parsed = parseUnifiedDiff(raw);

    return sendJson(res, 200, {
      file,
      oldFile,
      base,
      target,
      mode,
      truncated,
      raw: raw.length <= 512 * 1024 ? raw : '',
      ...parsed,
    });
  }

  if (pathname === '/api/raw-diff') {
    const repoPath = urlObj.searchParams.get('repo') || '';
    const base = assertSafeRef(urlObj.searchParams.get('base'), 'Base 分支');
    const target = assertSafeRef(urlObj.searchParams.get('target'), 'Target 分支');
    const file = urlObj.searchParams.get('file') || '';
    const oldFile = urlObj.searchParams.get('oldFile') || '';
    const subpath = sanitizeSubpath(urlObj.searchParams.get('subpath') || '');
    const mode = urlObj.searchParams.get('mode') === 'double' ? 'double' : 'triple';
    const ignoreWs = urlObj.searchParams.get('ignoreWhitespace') === '1';
    const includeWorktree = urlObj.searchParams.get('includeWorktree') === '1';
    const isUntracked = urlObj.searchParams.get('untracked') === '1';

    const { root } = await resolveRepo(repoPath);
    if (includeWorktree && isUntracked && file) {
      const info = await inspectUntrackedFile(root, file);
      const parsed = buildUntrackedDiffResult(file, info);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(parsed.raw);
    }

    const diffExpr = includeWorktree
      ? await resolveCompareStartRef(root, base, target, mode)
      : getRangeExpr(base, target, mode);
    const args = ['diff', '-M', ...(ignoreWs ? ['-w'] : []), diffExpr, '--'];
    if (file) {
      if (oldFile && oldFile !== file) args.push(oldFile, file);
      else args.push(file);
    } else if (subpath) {
      args.push(subpath);
    }

    let { stdout } = await execGit(root, args);
    if (includeWorktree && !file) {
      const untrackedList = await getUntrackedFiles(root, subpath);
      for (const relPath of untrackedList) {
        const info = await inspectUntrackedFile(root, relPath);
        if (!info.binary) {
          stdout += (stdout && !stdout.endsWith('\n') ? '\n' : '') + buildUntrackedDiffResult(relPath, info).raw;
        }
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end(stdout);
  }

  return sendError(res, 404, `未知 API: ${pathname}`);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (urlObj.pathname.startsWith('/api/')) {
      return await handleApi(req, res, urlObj);
    }

    const safePath = urlObj.pathname === '/' ? '/index.html' : urlObj.pathname;
    const fullPath = path.join(PUBLIC_DIR, path.normalize(safePath));
    if (!fullPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    const data = await fs.promises.readFile(fullPath);
    const ext = path.extname(fullPath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch (err) {
    if (!res.headersSent) {
      sendError(res, 400, err.message || String(err));
    } else {
      res.end();
    }
  }
});

function openInBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, args, () => {});
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && config.port !== 0) {
    console.warn(`端口 ${config.port} 已被占用，正在自动分配空闲端口...`);
    server.listen(0, '127.0.0.1');
  } else {
    console.error('启动失败:', err.message);
    process.exit(1);
  }
});

server.listen(config.port, '127.0.0.1', () => {
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  console.log(`\n  Branch Diff Viewer 已启动`);
  console.log(`  本地地址: ${url}`);
  if (config.initialPath) {
    console.log(`  初始目录: ${config.initialPath}`);
  }
  console.log(`  按 Ctrl+C 停止服务\n`);

  if (config.openBrowser) {
    openInBrowser(url);
  }
});
