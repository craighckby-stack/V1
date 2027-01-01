/* Latest-run deep check + open issues + loop-state export contents. */
import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';

function gh(path: string): string {
  return execSync(
    `curl -s -H "Authorization: Bearer ${process.env.GH_TOKEN_PROXY}" 'https://api.github.com/repos/craighckby-stack/V1/${path}'`,
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
}

async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) {
    console.log('NO_TOKEN');
    process.exit(1);
  }
  process.env.GH_TOKEN_PROXY = token;

  // 1. Latest loop-batch run detail
  try {
    const run = JSON.parse(gh('actions/runs/52630561631'));
    console.log('=== RUN 52630561631 ===');
    console.log(
      `${run.name} | ${run.event} | ${run.status}/${run.conclusion} | created=${run.created_at} | started=${run.run_started_at} | updated=${run.updated_at} | sha=${run.head_sha?.slice(0, 9)}`,
    );
    const jobs = JSON.parse(gh('actions/runs/52630561631/jobs'));
    for (const j of jobs.jobs ?? []) {
      console.log(`  job: ${j.name} | ${j.status}/${j.conclusion} | started=${j.started_at} | completed=${j.completed_at}`);
      for (const s of j.steps ?? []) {
        if (s.conclusion && s.conclusion !== 'success' && s.conclusion !== 'skipped') {
          console.log(`    step FAIL: ${s.name} | ${s.conclusion}`);
        }
      }
    }
  } catch (e) {
    console.log('run detail failed:', (e as Error).message);
  }

  // 2. Open issues
  try {
    const issues = JSON.parse(gh('issues?state=open&per_page=20&sort=created&direction=desc'));
    console.log('\n=== OPEN ISSUES ===');
    for (const i of issues) {
      console.log(`#${i.number} | ${i.title} | created=${i.created_at} | comments=${i.comments} | labels=${(i.labels ?? []).map((l: { name: string }) => l.name).join(',')}`);
    }
    if (issues.message) console.log('API message:', issues.message);
  } catch (e) {
    console.log('issues query failed:', (e as Error).message);
  }

  // 3. loop-state export commit contents
  try {
    const c = JSON.parse(gh('commits/752f021250244bbbc0b60eb1016489762dc2a1c5'));
    console.log('\n=== loop-state COMMIT 752f021 ===');
    console.log(`msg=${(c.commit?.message ?? '').split('\n')[0]} | files=${c.files?.length ?? 0}`);
    for (const f of c.files ?? []) {
      console.log(`  ${f.status} ${f.filename} +${f.additions}/-${f.deletions}`);
    }
  } catch (e) {
    console.log('commit query failed:', (e as Error).message);
  }
}

void main();
