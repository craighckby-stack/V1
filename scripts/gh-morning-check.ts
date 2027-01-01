/* Morning check: batch runs since the fix, issue #5 state, loop-state freshness. */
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

  // 1. Recent workflow runs (top 12)
  try {
    const runs = JSON.parse(gh('actions/runs?per_page=12'));
    console.log('=== WORKFLOW RUNS (latest 12) ===');
    for (const r of runs.workflow_runs ?? []) {
      console.log(
        `${r.created_at} | ${r.name} | ${r.event} | ${r.status}/${r.conclusion ?? '-'} | id=${r.id}`,
      );
    }
    if (runs.message) console.log('API message:', runs.message);
  } catch (e) {
    console.log('runs query failed:', (e as Error).message);
  }

  // 2. Issue #5 state
  try {
    const issue = JSON.parse(gh('issues/5'));
    console.log('\n=== ISSUE #5 ===');
    console.log(`state=${issue.state} | title=${issue.title} | comments=${issue.comments}`);
    console.log(`updated_at=${issue.updated_at}`);
    if (issue.state === 'closed') console.log(`closed_at=${issue.closed_at}`);
  } catch (e) {
    console.log('issue query failed:', (e as Error).message);
  }

  // 3. loop-state branch tip
  try {
    const br = JSON.parse(gh('branches/loop-state'));
    const c = br.commit?.commit ?? {};
    console.log('\n=== loop-state branch tip ===');
    console.log(
      `sha=${br.commit?.sha} | date=${c.committer?.date} | msg=${(c.message ?? '').split('\n')[0]}`,
    );
  } catch (e) {
    console.log('loop-state query failed:', (e as Error).message);
  }
}

void main();
