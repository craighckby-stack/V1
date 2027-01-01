import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';
function gh(p: string): string {
  return execSync(`curl -s -H "Authorization: Bearer ${process.env.GH_TOKEN_PROXY}" 'https://api.github.com/repos/craighckby-stack/V1/${p}'`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
async function main(): Promise<void> {
  const t = await resolveTargetToken();
  if (!t) { console.log('NO_TOKEN'); process.exit(1); }
  process.env.GH_TOKEN_PROXY = t;
  // all recent issues incl closed
  try {
    const all = JSON.parse(gh('issues?state=all&per_page=10&sort=created&direction=desc'));
    console.log('=== ISSUES (all states, newest 10) ===');
    for (const i of all) {
      console.log(`#${i.number} | ${i.state} | ${i.title.slice(0, 70)} | created=${i.created_at} | closed=${i.closed_at ?? '-'} | isPR=${!!i.pull_request}`);
    }
  } catch (e) { console.log('all-issues failed:', (e as Error).message); }
  // check-runs on main HEAD
  try {
    const cr = JSON.parse(gh('commits/ebb398c34/check-runs'));
    console.log('\n=== CHECK-RUNS on main HEAD ebb398c34 ===');
    for (const c of cr.check_runs ?? []) {
      console.log(`${c.name} | ${c.status}/${c.conclusion ?? '-'} | completed=${c.completed_at ?? '-'}`);
    }
    if (!(cr.check_runs ?? []).length) console.log('(none)');
  } catch (e) { console.log('check-runs failed:', (e as Error).message); }
  // any non-success runs in last 24h
  try {
    const runs = JSON.parse(gh('actions/runs?per_page=30'));
    console.log('\n=== NON-SUCCESS RUNS (of latest 30) ===');
    for (const r of runs.workflow_runs ?? []) {
      if (r.conclusion && r.conclusion !== 'success' && r.conclusion !== 'neutral') {
        console.log(`${r.created_at} | ${r.name} | ${r.event} | ${r.conclusion} | id=${r.id} | branch=${r.head_branch}`);
      }
    }
  } catch (e) { console.log('runs failed:', (e as Error).message); }
}
void main();
