'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');

const { MAX_FILE_BYTES, gitBlobSha, run, validateCla } = require('./validate-cla.cjs');

const AUTHOR = 'example-user';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const ROOT_TREE = 'c'.repeat(40);
const DIR_TREE = 'd'.repeat(40);
const CLA_BYTES = Buffer.from('fixture CLA text\n');
const CLA_MD5 = crypto.createHash('md5').update(CLA_BYTES).digest('hex');
const SYNTHETIC_NAME = 'Synthetic Test Name';

function signature({ author = AUTHOR, checksum = CLA_MD5, name = SYNTHETIC_NAME } = {}) {
  return [
    '2026-01-01',
    '',
    'By introducing this file I hereby agree to the terms of the Qlik R&D Contributors License',
    'Agreement, version 1.0, with MD5 checksum: ' + checksum + '.',
    '',
    'I furthermore declare that I am authorized and able to make this agreement.',
    '',
    'Signed,',
    '',
    name,
    'https://github.com/' + author,
    ''
  ].join('\n');
}

function fakeGithub({ content = signature(), files, entry = {}, blob = {}, failOn } = {}) {
  const bytes = Buffer.from(content);
  const sha = gitBlobSha(bytes);
  const fileEntry = { path: AUTHOR + '.md', type: 'blob', mode: '100644', sha, size: bytes.length, ...entry };
  const calls = [];
  const respond = (name, data) => {
    calls.push(name);
    if (failOn === name) {
      const error = new Error('boom ' + SYNTHETIC_NAME);
      error.status = 500;
      throw error;
    }
    return { data };
  };
  return {
    calls,
    rest: {
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          assert.equal(basehead, BASE_SHA + '...' + HEAD_SHA);
          return respond('compare', {
            merge_base_commit: { sha: BASE_SHA },
            files: files || [{ filename: 'contributors/' + AUTHOR + '.md', status: 'added', sha }]
          });
        }
      },
      git: {
        getCommit: async ({ commit_sha }) => {
          assert.equal(commit_sha, HEAD_SHA);
          return respond('commit', { sha: HEAD_SHA, tree: { sha: ROOT_TREE } });
        },
        getTree: async ({ tree_sha }) => {
          if (tree_sha === ROOT_TREE) {
            return respond('rootTree', {
              truncated: false,
              tree: [{ path: 'contributors', type: 'tree', mode: '040000', sha: DIR_TREE }]
            });
          }
          assert.equal(tree_sha, DIR_TREE);
          return respond('dirTree', { truncated: false, tree: [fileEntry] });
        },
        getBlob: async ({ file_sha }) => {
          assert.equal(file_sha, fileEntry.sha);
          return respond('blob', {
            sha: fileEntry.sha,
            size: bytes.length,
            encoding: 'base64',
            content: bytes.toString('base64'),
            ...blob
          });
        }
      }
    }
  };
}

function context(login = AUTHOR) {
  return {
    repo: { owner: 'qlik-oss', repo: 'open-source' },
    payload: {
      pull_request: { user: { login }, base: { sha: BASE_SHA }, head: { sha: HEAD_SHA } }
    }
  };
}

function check(options, login) {
  return validateCla({ github: fakeGithub(options), context: context(login), claBytes: CLA_BYTES });
}

test('accepts a single valid regular file at contributors/<author>.md', async () => {
  const result = await check();
  assert.deepEqual(result, { ok: true, errors: [] });
});

test('rejects additional changed files', async () => {
  const github = fakeGithub();
  const sha = gitBlobSha(Buffer.from(signature()));
  github.rest.repos.compareCommitsWithBasehead = async () => ({
    data: {
      merge_base_commit: {},
      files: [
        { filename: 'contributors/' + AUTHOR + '.md', status: 'added', sha },
        { filename: 'README.md', status: 'modified', sha }
      ]
    }
  });
  const result = await validateCla({ github, context: context(), claBytes: CLA_BYTES });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /exactly one file/);
});

test('rejects a file named for a different user or a modified file', async () => {
  const sha = 'e'.repeat(40);
  for (const file of [
    { filename: 'contributors/someone-else.md', status: 'added', sha },
    { filename: 'contributors/' + AUTHOR + '.md', status: 'modified', sha },
    { filename: 'contributors/' + AUTHOR + '.md', status: 'renamed', previous_filename: 'x.md', sha }
  ]) {
    const result = await check({ files: [file] });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /newly added file/);
  }
});

test('rejects symlinks, submodules and executables', async () => {
  for (const entry of [
    { mode: '120000' },
    { mode: '160000', type: 'commit' },
    { mode: '100755' }
  ]) {
    const result = await check({ entry });
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /regular, non-executable file/);
  }
});

test('rejects oversized files without fetching the blob', async () => {
  const github = fakeGithub({ entry: { size: MAX_FILE_BYTES + 1 } });
  const result = await validateCla({ github, context: context(), claBytes: CLA_BYTES });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /maximum allowed size/);
  assert.ok(!github.calls.includes('blob'));
});

test('fails closed when snapshot data is inconsistent or incomplete', async () => {
  const cases = [
    { blob: { encoding: 'utf-8' } },
    { blob: { content: Buffer.from('tampered').toString('base64') } }
  ];
  for (const options of cases) {
    await assert.rejects(check(options));
  }

  const capped = fakeGithub({ files: Array.from({ length: 300 }, () => ({})) });
  await assert.rejects(validateCla({ github: capped, context: context(), claBytes: CLA_BYTES }));
});

test('rejects a changed-file SHA that does not match the tree before fetching the blob', async () => {
  const github = fakeGithub({ entry: { sha: 'f'.repeat(40) } });
  await assert.rejects(
    validateCla({ github, context: context(), claBytes: CLA_BYTES }),
    /Changed-file SHA does not match the head commit tree/
  );
  assert.ok(!github.calls.includes('blob'));
});

test('rejects a truncated tree even when it contains the expected entries', async () => {
  const github = fakeGithub();
  const getTree = github.rest.git.getTree;
  github.rest.git.getTree = async args => {
    const response = await getTree(args);
    response.data.truncated = true;
    return response;
  };
  await assert.rejects(
    validateCla({ github, context: context(), claBytes: CLA_BYTES }),
    /Tree listing was incomplete or malformed/
  );
});

test('rejects invalid event snapshot SHAs before making API calls', async () => {
  for (const field of ['base', 'head']) {
    const github = fakeGithub();
    const event = context();
    event.payload.pull_request[field].sha = 'invalid';
    await assert.rejects(
      validateCla({ github, context: event, claBytes: CLA_BYTES }),
      /Event payload did not include valid base and head SHAs/
    );
    assert.deepEqual(github.calls, []);
  }
});

test('rejects bot or malformed author logins', async () => {
  const result = await check({}, 'renovate[bot]');
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /regular GitHub user/);
});

test('reports content problems without echoing contributor content', async () => {
  const content = signature({ checksum: '0'.repeat(32), name: '[name]' }).replace('2026-01-01', 'Jan 1');
  const result = await check({ content });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 3);
  for (const error of result.errors) {
    assert.ok(!error.includes('Jan 1'));
    assert.ok(!error.includes('0'.repeat(32)));
  }
});

test('rejects a signature URL for a different user', async () => {
  const result = await check({ content: signature({ author: 'someone-else' }) });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /https:\/\/github\.com\/example-user/);
});

test('rejects missing agreement, declaration and signature lines', async () => {
  const cases = [
    ['By introducing this file I hereby agree to the terms of the Qlik R&D Contributors License', /agreement text is missing/],
    ['I furthermore declare that I am authorized and able to make this agreement.', /declaration line is missing/],
    ['Signed,', /"Signed," line is missing/]
  ];
  for (const [line, expectedError] of cases) {
    const result = await check({ content: signature().replace(line, '') });
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], expectedError);
  }
});

test('rejects invalid UTF-8 bytes', async () => {
  const content = Buffer.concat([Buffer.from(signature()), Buffer.from([0xff])]);
  const result = await check({ content });
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ['The signature file must be valid UTF-8 text.']);
});

function fakeCore() {
  const out = { raw: [], failed: null, info: [] };
  const summary = {
    addHeading: t => (out.raw.push(t), summary),
    addRaw: t => (out.raw.push(t), summary),
    addBreak: () => summary,
    addList: items => (out.raw.push(...items), summary),
    write: async () => summary
  };
  return {
    out,
    summary,
    setFailed: m => (out.failed = m),
    info: m => out.info.push(m)
  };
}

test('run writes a summary and fails the job on API errors without leaking details', async () => {
  const core = fakeCore();
  const claPath = path.join(__dirname, '..', '..', 'cla-v1.0.md');
  await run({ github: fakeGithub({ failOn: 'blob' }), context: context(), core, claPath });
  assert.match(core.out.failed, /failed/);
  const text = core.out.raw.join('\n');
  assert.match(text, /HTTP 500/);
  assert.ok(!text.includes(SYNTHETIC_NAME));
});

test('run reports success in the summary', async () => {
  const core = fakeCore();
  const claPath = path.join(require('node:os').tmpdir(), 'cla-fixture-' + process.pid + '.md');
  require('node:fs').writeFileSync(claPath, CLA_BYTES);
  try {
    await run({ github: fakeGithub(), context: context(), core, claPath });
  } finally {
    require('node:fs').unlinkSync(claPath);
  }
  assert.equal(core.out.failed, null);
  assert.match(core.out.raw.join('\n'), /passed/);
  assert.ok(!core.out.raw.join('\n').includes(SYNTHETIC_NAME));
});
