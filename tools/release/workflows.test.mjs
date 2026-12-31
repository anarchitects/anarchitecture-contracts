import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import YAML from 'yaml';
import { releaseOptions } from './release.mjs';
import { releaseProjects } from './projects.mjs';

test('release input is an explicit project list and SemVer, never shell syntax or Nx globs', () => {
  assert.deepEqual(releaseOptions({}).projects, Object.keys(releaseProjects));
  assert.deepEqual(
    releaseOptions({ projects: 'auth-contracts, identity-contracts' }).projects,
    ['auth-contracts', 'identity-contracts'],
  );
  for (const projects of [
    '*',
    'contract-checks',
    'auth-contracts,',
    'auth-contracts,auth-contracts',
    '$(touch /tmp/unwanted)',
  ]) {
    assert.throws(() => releaseOptions({ projects }));
  }
  for (const specifier of [
    'latest',
    '--git-push',
    '1.0',
    '1.0.0; echo bad',
    '1.0.0\n',
  ]) {
    assert.throws(() => releaseOptions({ specifier }));
  }
  for (const specifier of [
    'patch',
    'minor',
    'major',
    'prepatch',
    'preminor',
    'premajor',
    'prerelease',
    '1.0.0-next.1',
  ])
    assert.equal(releaseOptions({ specifier }).specifier, specifier);
  assert.equal(releaseOptions({}).specifier, undefined);
});

test('first release permits only the exact 0.0.1 specifier or the automatic initial default', () => {
  for (const specifier of ['', '0.0.1'])
    assert.doesNotThrow(() =>
      releaseOptions({ 'first-release': true, specifier }),
    );
  for (const specifier of ['patch', 'minor', '0.1.0', '0.0.1-beta.0'])
    assert.throws(
      () => releaseOptions({ 'first-release': true, specifier }),
      /exactly 0.0.1/,
    );
});

const workflow = YAML.parse(
  readFileSync('.github/workflows/publish.yml', 'utf8'),
);

test('only protected main pushes can use the Nx write token, scoped to Nx steps', () => {
  const ci = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const trusted =
    "github.event_name == 'push' && github.ref == 'refs/heads/main' && github.ref_protected";
  assert.equal(ci.env.TRUSTED_PUSH, '${{ ' + trusted + ' }}');
  assert.equal(ci.env.NX_NO_CLOUD, 'true');
  assert.equal(ci.env.NX_COMMIT_SHA, '${{ github.sha }}');
  assert.equal(ci.env.NX_CLOUD_ACCESS_TOKEN, undefined);
  for (const job of Object.values(ci.jobs)) {
    assert.deepEqual(job.environment, {
      name: '${{ ' + trusted + " && 'nx-cloud-main' || 'ci-untrusted' }}",
      deployment: false,
    });
    assert.equal(job.env?.NX_CLOUD_ACCESS_TOKEN, undefined);
    const [checkout, verify] = job.steps;
    assert.match(checkout.uses, /^actions\/checkout@/);
    assert.equal(checkout.with.ref, undefined);
    assert.equal(verify.run, 'test "$(git rev-parse HEAD)" = "$NX_COMMIT_SHA"');
    for (const step of job.steps) {
      if (!step.run?.includes('yarn nx ')) {
        assert.equal(step.env?.NX_CLOUD_ACCESS_TOKEN, undefined);
        continue;
      }
      assert.equal(
        step.env.NX_CLOUD_ACCESS_TOKEN,
        "${{ env.TRUSTED_PUSH == 'true' && secrets.NX_CLOUD_ACCESS_TOKEN || '' }}",
      );
      assert.equal(
        step.env.NX_NO_CLOUD,
        "${{ github.event_name != 'pull_request' && (env.TRUSTED_PUSH != 'true' || !secrets.NX_CLOUD_ACCESS_TOKEN) }}",
      );
    }
  }
});

test('publication rebuilds without any Nx cache or CI write token', () => {
  assert.equal(workflow.env.NX_NO_CLOUD, 'true');
  assert.equal(workflow.env.NX_SKIP_NX_CACHE, 'true');
  assert.equal(workflow.env.NX_CLOUD_DISTRIBUTED_EXECUTION, 'false');
  assert.doesNotMatch(JSON.stringify(workflow), /NX_CLOUD_ACCESS_TOKEN/);
});

const resolveStep = workflow.jobs.publish.steps.find(
  (step) => step.id === 'release',
);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const resolveTag = new AsyncFunction(
  'github',
  'context',
  'core',
  'process',
  resolveStep.with.script,
);

test('publish resolves only a published, signed tag and signed commit to an immutable SHA', async () => {
  const outputs = {};
  const fixtures = {
    release: { published_at: '2026-10-13T00:00:00Z', draft: false },
    ref: { object: { type: 'tag', sha: 'a'.repeat(40) } },
    tag: {
      verification: { verified: true },
      object: { type: 'commit', sha: 'b'.repeat(40) },
    },
    commit: { verification: { verified: true } },
  };
  const github = {
    rest: {
      repos: { getReleaseByTag: async () => ({ data: fixtures.release }) },
      git: {
        getRef: async () => ({ data: fixtures.ref }),
        getTag: async () => ({ data: fixtures.tag }),
        getCommit: async () => ({ data: fixtures.commit }),
      },
    },
  };
  const execute = (tag = 'auth-contracts@0.1.0') =>
    resolveTag(
      github,
      { repo: { owner: 'anarchitects', repo: 'anarchitecture-contracts' } },
      {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
      },
      { env: { RELEASE_TAG: tag } },
    );
  await execute();
  assert.equal(outputs.sha, 'b'.repeat(40));
  assert.equal(outputs.project, 'auth-contracts');
  assert.equal(outputs['dist-tag'], 'latest');
  await execute('auth-contracts@0.1.0-next.1');
  assert.equal(outputs['dist-tag'], 'next');
  for (const tag of [
    'main',
    'contract-checks@1.0.0',
    'auth-contracts@01.0.0',
    'auth-contracts@0.1.0\n',
    'auth-contracts@$(echo bad)',
  ])
    await assert.rejects(execute(tag));
  fixtures.release.draft = true;
  await assert.rejects(execute(), /published/);
  fixtures.release.draft = false;
  fixtures.ref.object.type = 'commit';
  await assert.rejects(execute(), /annotated tag/);
  fixtures.ref.object.type = 'tag';
  fixtures.tag.verification.verified = false;
  await assert.rejects(execute(), /tag signature/);
  fixtures.tag.verification.verified = true;
  fixtures.commit.verification.verified = false;
  await assert.rejects(execute(), /commit signature/);
});

test('the standard Nx publisher is preceded by the explicit publication gate', () => {
  const steps = workflow.jobs.publish.steps;
  const gate = steps.findIndex((s) => s.run?.includes(':publication-check'));
  const publish = steps.findIndex((s) => s.run?.includes('nx release publish'));
  assert.ok(gate >= 0 && publish > gate);
  assert.equal(workflow.permissions['id-token'], 'write');
  for (const project of Object.keys(releaseProjects)) {
    const config = JSON.parse(
      readFileSync(
        `packages/${project.replace(/-contracts$/, '')}/project.json`,
        'utf8',
      ),
    );
    assert.equal(
      config.targets['nx-release-publish'].executor,
      '@nx/js:release-publish',
    );
  }
});

test('release credentials require protected main approval and follow validation', () => {
  const release = YAML.parse(
    readFileSync('.github/workflows/release.yml', 'utf8'),
  );
  const job = release.jobs.release;
  assert.equal(job.environment, 'shared-bot-release');
  assert.equal(
    job.if,
    "github.ref == 'refs/heads/main' && github.run_attempt == 1",
  );
  const steps = job.steps;
  const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with.token, undefined);
  assert.equal(
    steps.find((s) => s.name === 'Attach approved revision to local main').run,
    'git switch --force-create main "$GITHUB_SHA"',
  );
  const validate = steps.findIndex((s) => s.name === 'Validate workspace');
  const token = steps.findIndex((s) => s.id === 'app-token');
  const signing = steps.findIndex((s) =>
    s.uses?.startsWith('crazy-max/ghaction-import-gpg@'),
  );
  assert.ok(validate >= 0 && token > validate && signing > token);
  for (const i of [token, signing])
    assert.equal(steps[i].if, '${{ !inputs.dry_run }}');
  assert.equal(steps[token].with['permission-contents'], 'write');
  assert.equal(steps[signing].with.git_commit_gpgsign, true);
  assert.equal(steps[signing].with.git_tag_gpgsign, true);
  assert.equal(release.env.NX_NO_CLOUD, 'true');
});

test('immutable publication retains every functional verify target and all package tests', () => {
  const steps = workflow.jobs.publish.steps;
  const verification = steps.findIndex(
    (s) => s.name === 'Validate immutable contracts and packed consumers',
  );
  const gate = steps.findIndex((s) => s.run?.includes(':publication-check'));
  assert.ok(verification >= 0 && verification < gate);
  const command = steps[verification].run;
  const targets = /--targets\s+(\S+)/.exec(command)[1].split(',');
  const projects = /--projects\s+(\S+)/.exec(command)[1].split(',');
  const config = JSON.parse(
    readFileSync('tools/workspace/project.json', 'utf8'),
  );
  const functional = config.targets.verify.dependsOn.filter(
    (target) => !['format-check', 'lint'].includes(target),
  );
  assert.deepEqual(
    targets.toSorted(),
    [...new Set(functional.map((t) => t.replace(/^\^/, '')))].toSorted(),
  );
  assert.deepEqual(
    projects.toSorted(),
    ['contract-checks', ...Object.keys(releaseProjects)].toSorted(),
  );
  assert.deepEqual(workflow.on.release.types, ['published']);
  // Replay uses the reviewed workflow on main but still checks out the signed
  // tag's resolved SHA, never current main's package contents.
  assert.equal(
    steps.find((s) => s.uses?.startsWith('actions/checkout@')).with.ref,
    '${{ steps.release.outputs.sha }}',
  );
});
