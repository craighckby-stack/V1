/* Post-fix validation: latest workflow runs + loop-mirror branch state. */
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

  // 1. Latest runs (all workflows)
  try {
    const runs = JSON.parse(gh('actions/runs?per_page=8'));
    for (const r of runs.workflow_runs ?? []) {
      console.log(
        `${r.id} | ${r.name} | ${r.event} | ${r.status}/${r.conclusion} | ${r.created_at} | sha=${r.head_sha?.slice(0, 9)}`,
      );
    }
  } catch (e) {
    console.log('runs list failed:', (e as Error).message);
  }

  // 2. loop-mirror branch: last commit + date (was it updated after the fix?)
  try {
    const br = JSON.parse(gh('branches/loop-mirror'));
    console.log(
      `loop-mirror: ${br.commit?.sha?.slice(0, 9)} | date=${br.commit?.commit?.committer?.date} | msg=${br.commit?.commit?.message?.slice(0, 60)}`,
    );
  } catch (e) {
    console.log('loop-mirror check failed:', (e as Error).message.slice(0, 120));
  }

  // 3. loop-state branch head
  try {
    const br = JSON.parse(gh('branches/loop-state'));
    console.log(
      `loop-state: ${br.commit?.sha?.slice(0, 9)} | date=${br.commit?.commit?.committer?.date} | msg=${br.commit?.commit?.message?.slice(0, 60)}`,
    );
  } catch (e) {
    console.log('loop-state check failed:', (e as Error).message.slice(0, 120));
  }
}

main().catch((e) => {
  console.error('FATAL', e instanceof Error ? e.message : e);
  process.exit(1);
});
