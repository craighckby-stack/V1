import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';
async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) { console.log('NO_TOKEN'); process.exit(1); }
  const runs = JSON.parse(execSync(
    `curl -s -H "Authorization: Bearer ${token}" 'https://api.github.com/repos/craighckby-stack/V1/actions/runs?per_page=3'`,
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ));
  for (const r of runs.workflow_runs ?? []) {
    console.log(`${r.id} | ${r.name} | ${r.event} | ${r.status}/${r.conclusion ?? '-'} | ${r.created_at} | sha=${r.head_sha?.slice(0, 9)}`);
  }
}
main();
