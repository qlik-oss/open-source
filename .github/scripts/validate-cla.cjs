'use strict';

// Read-only CLA signature validation for pull requests.
//
// Everything is evaluated against the immutable snapshot identified by the
// event's base and head SHAs. Contributor file contents are never logged or
// echoed; all reported messages are fixed strings or derived from trusted,
// validated values.

const crypto = require('crypto');
const fs = require('fs');

const MAX_FILE_BYTES = 16 * 1024;
const MAX_COMPARE_FILES = 300;
const REGULAR_FILE_MODE = '100644';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const AGREEMENT_TEXT =
  'By introducing this file I hereby agree to the terms of the Qlik R&D Contributors License';
const DECLARATION_TEXT =
  'I furthermore declare that I am authorized and able to make this agreement.';

class SnapshotError extends Error {}

function md5(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

function gitBlobSha(bytes) {
  return crypto
    .createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
}

function decodeBase64Strict(value) {
  if (typeof value !== 'string') {
    throw new SnapshotError('Blob response did not contain base64 content.');
  }
  const compact = value.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new SnapshotError('Blob response contained invalid base64 content.');
  }
  return Buffer.from(compact, 'base64');
}

function decodeUtf8Strict(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return null;
  }
}

// Validates the signature file text. Returns fixed error messages that never
// include contributor-supplied content.
function validateSignatureContent(content, { author, claChecksum }) {
  const errors = [];
  const lines = content.split('\n').map(l => l.replace(/\r$/, ''));

  if (!/^\d{4}-\d{2}-\d{2}$/.test((lines[0] || '').trim())) {
    errors.push('The first line must be the signing date in YYYY-MM-DD format.');
  }

  if (!content.includes(AGREEMENT_TEXT)) {
    errors.push('The agreement text is missing or has been modified. Use the template from sign-cla.md exactly.');
  }

  const checksumMatch = content.match(/with MD5 checksum:\s*([a-f0-9]{32})/i);
  if (!checksumMatch) {
    errors.push('The MD5 checksum line is missing or malformed. It must read "with MD5 checksum: ' + claChecksum + '".');
  } else if (checksumMatch[1].toLowerCase() !== claChecksum) {
    errors.push('The MD5 checksum does not match cla-v1.0.md. Expected ' + claChecksum + '.');
  }

  if (!content.includes(DECLARATION_TEXT)) {
    errors.push('The declaration line is missing or modified: "' + DECLARATION_TEXT + '"');
  }

  const expectedUrl = 'https://github.com/' + author;
  const signedIndex = lines.findIndex(l => l.trim() === 'Signed,');
  if (signedIndex === -1) {
    errors.push('The "Signed," line is missing.');
  } else if ((lines[signedIndex + 1] ?? 'x').trim() !== '') {
    errors.push('There must be a blank line between "Signed," and your full legal name.');
  } else {
    const nameLine = (lines[signedIndex + 2] || '').trim();
    if (!nameLine || /^\[.*\]$/.test(nameLine) || /^https?:\/\//i.test(nameLine)) {
      errors.push('Your full legal name must appear on its own line after "Signed," and a blank line (replace the [name] placeholder).');
    } else if ((lines[signedIndex + 3] || '').trim() !== expectedUrl) {
      errors.push('The line immediately after your name must be ' + expectedUrl + '.');
    }
  }

  return errors;
}

async function findTreeEntry(github, owner, repo, treeSha, name) {
  const { data } = await github.rest.git.getTree({ owner, repo, tree_sha: treeSha });
  if (!data || data.truncated !== false || !Array.isArray(data.tree)) {
    throw new SnapshotError('Tree listing was incomplete or malformed.');
  }
  const matches = data.tree.filter(e => e && e.path === name);
  if (matches.length > 1) {
    throw new SnapshotError('Tree listing contained duplicate entries.');
  }
  return matches[0];
}

// Reads the changed-file set and the signature file bytes from the immutable
// base...head snapshot. Throws SnapshotError when the snapshot cannot be
// inspected completely; returns { errors } for contributor-fixable problems.
async function inspectSnapshot({ github, owner, repo, baseSha, headSha, author }) {
  const expectedPath = 'contributors/' + author + '.md';

  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    owner, repo, basehead: baseSha + '...' + headSha
  });
  if (!comparison || !Array.isArray(comparison.files) || !comparison.merge_base_commit) {
    throw new SnapshotError('Comparison response was incomplete or malformed.');
  }
  // The compare API caps the file list; treat a capped list as incomplete.
  if (comparison.files.length >= MAX_COMPARE_FILES) {
    throw new SnapshotError('Comparison file list may be truncated.');
  }

  const files = comparison.files;
  if (files.length !== 1) {
    return {
      errors: [
        'This PR must change exactly one file (' + expectedPath + '), but it changes ' + files.length + ' files.'
      ]
    };
  }

  const [file] = files;
  if (!file || file.filename !== expectedPath || file.status !== 'added' || file.previous_filename) {
    return {
      errors: [
        'The only change must be a newly added file named ' + expectedPath +
        ' (matching your GitHub username exactly). Existing files must not be modified, renamed or deleted.'
      ]
    };
  }
  if (typeof file.sha !== 'string' || !SHA_PATTERN.test(file.sha)) {
    throw new SnapshotError('Comparison entry did not include a valid blob SHA.');
  }

  const { data: commit } = await github.rest.git.getCommit({ owner, repo, commit_sha: headSha });
  if (!commit || commit.sha !== headSha || !commit.tree || !SHA_PATTERN.test(commit.tree.sha || '')) {
    throw new SnapshotError('Head commit response was incomplete or malformed.');
  }

  const dirEntry = await findTreeEntry(github, owner, repo, commit.tree.sha, 'contributors');
  if (!dirEntry || dirEntry.type !== 'tree' || dirEntry.mode !== '040000' || !SHA_PATTERN.test(dirEntry.sha || '')) {
    throw new SnapshotError('The contributors directory was not found in the head commit.');
  }
  const fileEntry = await findTreeEntry(github, owner, repo, dirEntry.sha, author + '.md');
  if (!fileEntry) {
    throw new SnapshotError('The signature file was not found in the head commit tree.');
  }
  if (fileEntry.type !== 'blob' || fileEntry.mode !== REGULAR_FILE_MODE) {
    return {
      errors: [expectedPath + ' must be a regular, non-executable file (not a symlink, submodule or executable).']
    };
  }
  if (fileEntry.sha !== file.sha) {
    throw new SnapshotError('Changed-file SHA does not match the head commit tree.');
  }
  if (!Number.isInteger(fileEntry.size) || fileEntry.size < 0) {
    throw new SnapshotError('Tree entry did not include a valid size.');
  }
  if (fileEntry.size > MAX_FILE_BYTES) {
    return { errors: [expectedPath + ' is larger than the maximum allowed size of ' + MAX_FILE_BYTES + ' bytes.'] };
  }

  const { data: blob } = await github.rest.git.getBlob({ owner, repo, file_sha: fileEntry.sha });
  if (!blob || blob.sha !== fileEntry.sha || blob.encoding !== 'base64' || blob.size !== fileEntry.size) {
    throw new SnapshotError('Blob response was incomplete or used an unsupported encoding.');
  }
  const bytes = decodeBase64Strict(blob.content);
  if (bytes.length !== fileEntry.size || gitBlobSha(bytes) !== fileEntry.sha) {
    throw new SnapshotError('Blob content did not match its tree entry.');
  }

  return { errors: [], bytes };
}

async function validateCla({ github, context, claBytes }) {
  const pr = context.payload && context.payload.pull_request;
  const { owner, repo } = context.repo;
  const author = pr && pr.user && pr.user.login;
  const baseSha = pr && pr.base && pr.base.sha;
  const headSha = pr && pr.head && pr.head.sha;

  if (typeof author !== 'string' || !LOGIN_PATTERN.test(author)) {
    return { ok: false, errors: ['The PR author is not a regular GitHub user account.'] };
  }
  if (!SHA_PATTERN.test(baseSha || '') || !SHA_PATTERN.test(headSha || '')) {
    throw new SnapshotError('Event payload did not include valid base and head SHAs.');
  }

  const snapshot = await inspectSnapshot({ github, owner, repo, baseSha, headSha, author });
  if (snapshot.errors.length > 0) {
    return { ok: false, errors: snapshot.errors };
  }

  const content = decodeUtf8Strict(snapshot.bytes);
  if (content === null) {
    return { ok: false, errors: ['The signature file must be valid UTF-8 text.'] };
  }

  const errors = validateSignatureContent(content, { author, claChecksum: md5(claBytes) });
  return { ok: errors.length === 0, errors };
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
}

async function writeSummary(core, result) {
  const summary = core.summary;
  if (result.ok) {
    summary
      .addHeading('✅ CLA signature check passed', 2)
      .addRaw('The signature file format is valid. This automated check does not complete signing.', true)
      .addBreak()
      .addRaw(
        'Next step: email sign-cla@qlik.com with subject "CLA" using the template in the ' +
        '"Sending the Email" section of sign-cla.md. A Qlik R&amp;D member will verify and merge the PR.',
        true
      );
  } else {
    summary
      .addHeading('❌ CLA signature check failed', 2)
      .addRaw('Please fix the following and push an update to this PR:', true)
      .addList(result.errors.map(escapeHtml))
      .addRaw('See sign-cla.md for full instructions and the template.', true);
  }
  await summary.write();
}

async function run({ github, context, core, claPath }) {
  let result;
  try {
    const claBytes = fs.readFileSync(claPath);
    result = await validateCla({ github, context, claBytes });
  } catch (error) {
    const status = error && Number.isInteger(error.status) ? ' (HTTP ' + error.status + ')' : '';
    const reason = error instanceof SnapshotError ? error.message : 'Unexpected error' + status + '.';
    result = {
      ok: false,
      errors: ['The CLA check could not safely inspect this PR: ' + reason + ' A maintainer must review it manually.']
    };
  }

  await writeSummary(core, result);
  if (result.ok) {
    core.info('CLA signature file format is valid.');
  } else {
    core.setFailed('CLA validation failed with ' + result.errors.length + ' error(s). See the job summary.');
  }
  return result;
}

module.exports = {
  MAX_FILE_BYTES,
  SnapshotError,
  escapeHtml,
  gitBlobSha,
  inspectSnapshot,
  run,
  validateCla,
  validateSignatureContent
};
